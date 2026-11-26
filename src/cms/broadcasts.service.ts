import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import {
  AdminLifecycleFlag,
  BroadcastContentType,
  CoverageFlag,
  RoleName,
} from '@prisma/client';
import { PushService } from '../push/push.service';
import { PrismaService } from '../prisma/prisma.service';

export type BroadcastResult = {
  recipientCount: number;
  broadcastAt: Date;
  message: string;
  push?: { successCount: number; failureCount: number; skipped: boolean };
};

@Injectable()
export class BroadcastsService {
  private readonly logger = new Logger(BroadcastsService.name);

  constructor(
    private prisma: PrismaService,
    private push: PushService,
  ) {}

  private async notifyAppUsers(params: {
    contentType: BroadcastContentType;
    jobAlertId?: string;
    usefulLinkId?: string;
    eventId?: string;
    title: string;
    body?: string;
    url?: string;
    recipientUserIds?: string[];
  }): Promise<BroadcastResult> {
    const userIds =
      params.recipientUserIds !== undefined
        ? params.recipientUserIds
        : (
            await this.prisma.user.findMany({
              where: {
                isActive: true,
                role: {
                  name: {
                    in: [
                      RoleName.END_USER,
                      RoleName.VOLUNTEER,
                      RoleName.SERVICE_PROVIDER_ADMIN,
                    ],
                  },
                },
              },
              select: { id: true },
            })
          ).map((user) => user.id);

    const broadcastAt = new Date();

    if (userIds.length > 0) {
      await this.prisma.userBroadcast.createMany({
        data: userIds.map((userId) => ({
          userId,
          contentType: params.contentType,
          jobAlertId: params.jobAlertId,
          usefulLinkId: params.usefulLinkId,
          eventId: params.eventId,
          title: params.title,
          body: params.body,
          url: params.url,
        })),
      });
    }

    let push: BroadcastResult['push'];
    if (userIds.length > 0) {
      try {
        push = await this.push.sendToUserIds(userIds, {
          title: params.title,
          body: params.body,
          data: {
            contentType: params.contentType,
            ...(params.jobAlertId ? { jobAlertId: params.jobAlertId } : {}),
            ...(params.usefulLinkId
              ? { usefulLinkId: params.usefulLinkId }
              : {}),
            ...(params.eventId ? { eventId: params.eventId } : {}),
            ...(params.url ? { url: params.url } : {}),
          },
        });
      } catch (error) {
        this.logger.error(
          `Push fan-out failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        push = { successCount: 0, failureCount: 0, skipped: true };
      }
    }

    this.logger.log(
      `Broadcast ${params.contentType} → recipients=${userIds.length}` +
        (push
          ? ` push success=${push.successCount} fail=${push.failureCount} skipped=${push.skipped}`
          : ' push=n/a'),
    );

    return {
      recipientCount: userIds.length,
      broadcastAt,
      message:
        userIds.length > 0
          ? `Broadcast sent to ${userIds.length} app user(s)`
          : 'No active app users to notify',
      push,
    };
  }

  async broadcastUsefulLink(id: string) {
    const link = await this.prisma.usefulLink.findUnique({ where: { id } });
    if (!link) throw new BadRequestException('Useful link not found');
    if (!link.isActive) {
      throw new BadRequestException('Cannot broadcast an inactive useful link');
    }

    const result = await this.notifyAppUsers({
      contentType: BroadcastContentType.USEFUL_LINK,
      usefulLinkId: link.id,
      title: link.title,
      url: link.url,
    });

    const updated = await this.prisma.usefulLink.update({
      where: { id },
      data: { broadcastAt: result.broadcastAt },
    });

    return { ...updated, ...result };
  }

  async broadcastJobAlert(id: string) {
    const alert = await this.prisma.jobAlert.findUnique({ where: { id } });
    if (!alert) throw new BadRequestException('Job alert not found');
    if (!alert.isActive) {
      throw new BadRequestException('Cannot broadcast an inactive job alert');
    }

    const result = await this.notifyAppUsers({
      contentType: BroadcastContentType.JOB_ALERT,
      jobAlertId: alert.id,
      title: alert.title,
      body: alert.description ?? undefined,
    });

    const updated = await this.prisma.jobAlert.update({
      where: { id },
      data: { broadcastAt: result.broadcastAt },
    });

    return { ...updated, ...result };
  }

  async broadcastEvent(id: string) {
    const event = await this.prisma.event.findUnique({
      where: { id },
      include: { coverageState: { select: { id: true, name: true } } },
    });
    if (!event) throw new BadRequestException('Event not found');
    if (
      !event.isActive ||
      event.deletedAt ||
      event.adminFlag === AdminLifecycleFlag.DELETE
    ) {
      throw new BadRequestException(
        'Cannot broadcast an inactive or deleted event',
      );
    }

    let recipientUserIds: string[] | undefined;
    if (event.coverageFlag === CoverageFlag.STATE && event.coverageStateId) {
      const stateUsers = await this.prisma.user.findMany({
        where: {
          isActive: true,
          role: {
            name: {
              in: [
                RoleName.END_USER,
                RoleName.VOLUNTEER,
                RoleName.SERVICE_PROVIDER_ADMIN,
              ],
            },
          },
          OR: [
            { stateId: event.coverageStateId },
            { userStates: { some: { stateId: event.coverageStateId } } },
          ],
        },
        select: { id: true },
      });
      if (stateUsers.length > 0) {
        recipientUserIds = stateUsers.map((u) => u.id);
      }
    } else if (
      event.coverageFlag === CoverageFlag.LOCAL &&
      (event.coverageCity || event.coverageStateId)
    ) {
      const localUsers = await this.prisma.user.findMany({
        where: {
          isActive: true,
          role: {
            name: {
              in: [
                RoleName.END_USER,
                RoleName.VOLUNTEER,
                RoleName.SERVICE_PROVIDER_ADMIN,
              ],
            },
          },
          OR: [
            ...(event.coverageCity
              ? [
                  {
                    city: {
                      equals: event.coverageCity,
                      mode: 'insensitive' as const,
                    },
                  },
                ]
              : []),
            ...(event.coverageStateId
              ? [
                  { stateId: event.coverageStateId },
                  { userStates: { some: { stateId: event.coverageStateId } } },
                ]
              : []),
          ],
        },
        select: { id: true },
      });
      if (localUsers.length > 0) {
        recipientUserIds = localUsers.map((u) => u.id);
      }
    }

    const dateStr = event.startsAt
      ? new Date(event.startsAt).toLocaleDateString('en-IN', {
          day: '2-digit',
          month: 'short',
          year: 'numeric',
        })
      : '';
    const locationStr =
      event.location || event.coverageCity || event.coverageState?.name || '';
    const bodyParts = [
      dateStr ? `Date: ${dateStr}` : '',
      locationStr ? `Venue: ${locationStr}` : '',
      event.description ? event.description.slice(0, 100) : '',
    ].filter(Boolean);

    const result = await this.notifyAppUsers({
      contentType: BroadcastContentType.EVENT,
      eventId: event.id,
      title: `New Event: ${event.title}`,
      body: bodyParts.join(' • ') || undefined,
      url: event.registrationLink || undefined,
      recipientUserIds,
    });

    const updated = await this.prisma.event.update({
      where: { id },
      data: { broadcastAt: result.broadcastAt },
    });

    return { ...updated, ...result };
  }

  listForUser(userId: string) {
    return this.prisma.userBroadcast.findMany({
      where: { userId },
      include: {
        jobAlert: true,
        usefulLink: true,
        event: {
          select: {
            id: true,
            title: true,
            description: true,
            location: true,
            startsAt: true,
            endsAt: true,
            registrationLink: true,
            contactInfo: true,
            coverageFlag: true,
            coverageCity: true,
            coverageState: { select: { id: true, name: true } },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
  }

  async markRead(userId: string, id: string) {
    const row = await this.prisma.userBroadcast.findFirst({
      where: { id, userId },
    });
    if (!row) throw new BadRequestException('Broadcast not found');

    return this.prisma.userBroadcast.update({
      where: { id },
      data: { readAt: new Date() },
    });
  }

  async markAllRead(userId: string) {
    const result = await this.prisma.userBroadcast.updateMany({
      where: { userId, readAt: null },
      data: { readAt: new Date() },
    });
    return { updated: result.count };
  }

  async removeForUser(userId: string, id: string) {
    const result = await this.prisma.userBroadcast.deleteMany({
      where: { id, userId },
    });
    return { success: true, count: result.count };
  }

  async clearAllForUser(userId: string) {
    const result = await this.prisma.userBroadcast.deleteMany({
      where: { userId },
    });
    return { success: true, count: result.count };
  }
}
