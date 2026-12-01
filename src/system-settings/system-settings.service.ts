import {
  BadRequestException,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ProviderSponsorshipStatus } from '@prisma/client';
import { MailService } from '../mail/mail.service';
import { PrismaService, shouldRunEnsureDdl } from '../prisma/prisma.service';
import { PushService } from '../push/push.service';
import {
  DEFAULT_SYSTEM_SETTINGS,
  SYSTEM_SETTING_KEYS,
} from './system-setting.defaults';

@Injectable()
export class SystemSettingsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SystemSettingsService.name);
  private lifecycleTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly push: PushService,
    private readonly mail: MailService,
  ) {}

  async onModuleInit() {
    if (shouldRunEnsureDdl()) await this.ensureDefaults();
    // Run once shortly after boot, then hourly.
    setTimeout(() => {
      void this.runJobAlertLifecycle().catch((err) => {
        this.logger.warn(
          `Job alert lifecycle skipped: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
      void this.runSubscriptionLifecycle().catch((err) => {
        this.logger.warn(
          `Subscription lifecycle skipped: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }, 15_000);
    this.lifecycleTimer = setInterval(
      () => {
        void this.runJobAlertLifecycle().catch((err) => {
          this.logger.warn(
            `Job alert lifecycle skipped: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
        void this.runSubscriptionLifecycle().catch((err) => {
          this.logger.warn(
            `Subscription lifecycle skipped: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      },
      60 * 60 * 1000,
    );
  }

  onModuleDestroy() {
    if (this.lifecycleTimer) clearInterval(this.lifecycleTimer);
  }

  async ensureDefaults() {
    for (const setting of DEFAULT_SYSTEM_SETTINGS) {
      await this.prisma.systemSetting.upsert({
        where: { key: setting.key },
        update: {
          label: setting.label,
          description: setting.description,
        },
        create: setting,
      });
    }
  }

  list() {
    return this.prisma.systemSetting.findMany({ orderBy: { key: 'asc' } });
  }

  async getNumber(key: string, fallback: number) {
    const row = await this.prisma.systemSetting.findUnique({ where: { key } });
    const parsed = Number(row?.value);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
  }

  async getValue(key: string, fallback = '') {
    const row = await this.prisma.systemSetting.findUnique({ where: { key } });
    const value = row?.value?.trim();
    return value || fallback;
  }

  async updateMany(updates: { key: string; value: string }[]) {
    if (!updates?.length) throw new BadRequestException('No settings provided');

    const allowed = new Set(DEFAULT_SYSTEM_SETTINGS.map((s) => s.key));
    for (const item of updates) {
      if (
        !allowed.has(
          item.key as (typeof DEFAULT_SYSTEM_SETTINGS)[number]['key'],
        )
      ) {
        throw new BadRequestException(`Unknown setting key: ${item.key}`);
      }
      if (item.key === SYSTEM_SETTING_KEYS.JOB_ALERT_RETENTION_MONTHS) {
        const months = Number(item.value);
        if (!Number.isInteger(months) || months < 0 || months > 60) {
          throw new BadRequestException(
            'Job alert retention months must be an integer between 0 and 60',
          );
        }
      }
      if (item.key === SYSTEM_SETTING_KEYS.SPONSORSHIP_PLANS_HEADER) {
        const text = String(item.value ?? '').trim();
        if (!text) {
          throw new BadRequestException(
            'Sponsorship plans header text is required',
          );
        }
        if (text.length > 1000) {
          throw new BadRequestException(
            'Sponsorship plans header must be at most 1000 characters',
          );
        }
      }
    }

    await this.prisma.$transaction(
      updates.map((item) => {
        const meta = DEFAULT_SYSTEM_SETTINGS.find((s) => s.key === item.key);
        return this.prisma.systemSetting.upsert({
          where: { key: item.key },
          create: {
            key: item.key,
            value: String(item.value).trim(),
            label: meta?.label,
            description: meta?.description,
          },
          update: { value: String(item.value).trim() },
        });
      }),
    );

    return this.list();
  }

  /**
   * 1) Deactivate job alerts whose closing date (endsAt) is past.
   * 2) Hard-delete deactivated alerts past retention months after closing date.
   */
  async runJobAlertLifecycle() {
    const now = new Date();
    const startOfToday = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate(),
    );

    const deactivated = await this.prisma.jobAlert.updateMany({
      where: {
        isActive: true,
        endsAt: { lt: startOfToday },
      },
      data: { isActive: false },
    });

    const retentionMonths = await this.getNumber(
      SYSTEM_SETTING_KEYS.JOB_ALERT_RETENTION_MONTHS,
      2,
    );
    const cutoff = new Date(startOfToday);
    cutoff.setMonth(cutoff.getMonth() - retentionMonths);

    const deleted = await this.prisma.jobAlert.deleteMany({
      where: {
        isActive: false,
        endsAt: { lt: cutoff },
      },
    });

    return {
      deactivated: deactivated.count,
      deleted: deleted.count,
      retentionMonths,
      cutoff: cutoff.toISOString(),
    };
  }

  /** Public/mobile visibility: active jobs, or closed jobs still within retention. */
  async listPublicJobAlerts() {
    const retentionMonths = await this.getNumber(
      SYSTEM_SETTING_KEYS.JOB_ALERT_RETENTION_MONTHS,
      2,
    );
    const now = new Date();
    const startOfToday = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate(),
    );
    const retentionStart = new Date(startOfToday);
    retentionStart.setMonth(retentionStart.getMonth() - retentionMonths);

    return this.prisma.jobAlert.findMany({
      where: {
        OR: [
          { isActive: true },
          {
            isActive: false,
            endsAt: { gte: retentionStart },
          },
        ],
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * Subscription expiry lifecycle:
   * 1. Expires past sponsorships and clears provider featured status if no other active plan exists.
   * 2. Sends push notification & email for expired sponsorships.
   * 3. Sends push notification & email for sponsorships expiring in 7 days.
   * 4. Sends push notification & email for sponsorships expiring tomorrow (1 day).
   */
  async runSubscriptionLifecycle() {
    const now = new Date();
    const results = {
      expiredProcessed: 0,
      reminders7DaysSent: 0,
      reminders1DaySent: 0,
    };

    // 1. Expire past subscriptions
    const expiredSponsorships = await this.prisma.providerSponsorship.findMany({
      where: {
        status: ProviderSponsorshipStatus.ACTIVE,
        validUntil: { lt: now },
      },
      include: {
        serviceProvider: {
          select: {
            id: true,
            name: true,
            createdById: true,
            createdBy: { select: { id: true, email: true, name: true } },
            admins: {
              where: { user: { isActive: true } },
              select: { user: { select: { id: true, email: true, name: true } } },
            },
          },
        },
      },
    });

    for (const sp of expiredSponsorships) {
      await this.prisma.providerSponsorship.update({
        where: { id: sp.id },
        data: { status: ProviderSponsorshipStatus.EXPIRED },
      });

      const biz = sp.serviceProvider;
      if (!biz) continue;

      const otherActive = await this.prisma.providerSponsorship.findFirst({
        where: {
          serviceProviderId: biz.id,
          status: ProviderSponsorshipStatus.ACTIVE,
          validUntil: { gte: now },
        },
      });

      if (!otherActive) {
        await this.prisma.serviceProvider.update({
          where: { id: biz.id },
          data: { sponsorPlanId: null, sponsoredUntil: null },
        });
      }

      const recipientIds: string[] = [];
      const recipientEmails: string[] = [];
      if (biz.createdBy?.id) {
        recipientIds.push(biz.createdBy.id);
        if (biz.createdBy.email) recipientEmails.push(biz.createdBy.email);
      }
      for (const a of biz.admins) {
        if (a.user?.id && !recipientIds.includes(a.user.id)) {
          recipientIds.push(a.user.id);
          if (a.user.email) recipientEmails.push(a.user.email);
        }
      }

      if (recipientIds.length > 0) {
        const alreadyNotified = await this.prisma.userBroadcast.findFirst({
          where: {
            userId: { in: recipientIds },
            title: { contains: 'Subscription Expired' },
            body: { contains: biz.name },
            createdAt: { gte: new Date(now.getTime() - 24 * 60 * 60 * 1000) },
          },
        });

        if (!alreadyNotified) {
          const title = `Subscription Expired · ${biz.name}`;
          const body = `Your featured listing subscription for "${biz.name}" has expired. Renew your plan to return to the top of search results.`;
          void this.push.notifyApproval(
            recipientIds,
            title,
            body,
            { providerId: biz.id, type: 'subscription_expired' },
            '/menu/sponsor',
          );
          for (const email of recipientEmails) {
            void this.mail.sendNotice(email, title, body);
          }
        }
      }

      results.expiredProcessed++;
    }

    // 2. Reminders for subscriptions expiring in 7 days (between 6d and 7d from now)
    const in6Days = new Date(now.getTime() + 6 * 24 * 60 * 60 * 1000);
    const in7Days = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);

    const expiringIn7Days = await this.prisma.providerSponsorship.findMany({
      where: {
        status: ProviderSponsorshipStatus.ACTIVE,
        validUntil: { gte: in6Days, lte: in7Days },
      },
      include: {
        serviceProvider: {
          select: {
            id: true,
            name: true,
            createdById: true,
            createdBy: { select: { id: true, email: true, name: true } },
            admins: {
              where: { user: { isActive: true } },
              select: { user: { select: { id: true, email: true, name: true } } },
            },
          },
        },
      },
    });

    for (const sp of expiringIn7Days) {
      const biz = sp.serviceProvider;
      if (!biz) continue;

      const recipientIds: string[] = [];
      const recipientEmails: string[] = [];
      if (biz.createdBy?.id) {
        recipientIds.push(biz.createdBy.id);
        if (biz.createdBy.email) recipientEmails.push(biz.createdBy.email);
      }
      for (const a of biz.admins) {
        if (a.user?.id && !recipientIds.includes(a.user.id)) {
          recipientIds.push(a.user.id);
          if (a.user.email) recipientEmails.push(a.user.email);
        }
      }

      if (recipientIds.length > 0) {
        const alreadyNotified = await this.prisma.userBroadcast.findFirst({
          where: {
            userId: { in: recipientIds },
            title: { contains: 'Expiring in 7 Days' },
            body: { contains: biz.name },
            createdAt: { gte: new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000) },
          },
        });

        if (!alreadyNotified) {
          const title = `Featured Listing Expiring in 7 Days · ${biz.name}`;
          const body = `Your featured subscription for "${biz.name}" will expire in 7 days. Tap here to renew and keep your top spot.`;
          void this.push.notifyApproval(
            recipientIds,
            title,
            body,
            { providerId: biz.id, type: 'subscription_expiring' },
            '/menu/sponsor',
          );
          for (const email of recipientEmails) {
            void this.mail.sendNotice(email, title, body);
          }
          results.reminders7DaysSent++;
        }
      }
    }

    // 3. Reminders for subscriptions expiring tomorrow (between now and 24 hours)
    const in24Hours = new Date(now.getTime() + 24 * 60 * 60 * 1000);

    const expiringIn1Day = await this.prisma.providerSponsorship.findMany({
      where: {
        status: ProviderSponsorshipStatus.ACTIVE,
        validUntil: { gte: now, lte: in24Hours },
      },
      include: {
        serviceProvider: {
          select: {
            id: true,
            name: true,
            createdById: true,
            createdBy: { select: { id: true, email: true, name: true } },
            admins: {
              where: { user: { isActive: true } },
              select: { user: { select: { id: true, email: true, name: true } } },
            },
          },
        },
      },
    });

    for (const sp of expiringIn1Day) {
      const biz = sp.serviceProvider;
      if (!biz) continue;

      const recipientIds: string[] = [];
      const recipientEmails: string[] = [];
      if (biz.createdBy?.id) {
        recipientIds.push(biz.createdBy.id);
        if (biz.createdBy.email) recipientEmails.push(biz.createdBy.email);
      }
      for (const a of biz.admins) {
        if (a.user?.id && !recipientIds.includes(a.user.id)) {
          recipientIds.push(a.user.id);
          if (a.user.email) recipientEmails.push(a.user.email);
        }
      }

      if (recipientIds.length > 0) {
        const alreadyNotified = await this.prisma.userBroadcast.findFirst({
          where: {
            userId: { in: recipientIds },
            title: { contains: 'Expiring Tomorrow' },
            body: { contains: biz.name },
            createdAt: { gte: new Date(now.getTime() - 24 * 60 * 60 * 1000) },
          },
        });

        if (!alreadyNotified) {
          const title = `Featured Listing Expiring Tomorrow · ${biz.name}`;
          const body = `Your featured subscription for "${biz.name}" expires tomorrow. Renew now to prevent losing your featured placement.`;
          void this.push.notifyApproval(
            recipientIds,
            title,
            body,
            { providerId: biz.id, type: 'subscription_expiring' },
            '/menu/sponsor',
          );
          for (const email of recipientEmails) {
            void this.mail.sendNotice(email, title, body);
          }
          results.reminders1DaySent++;
        }
      }
    }

    return results;
  }
}
