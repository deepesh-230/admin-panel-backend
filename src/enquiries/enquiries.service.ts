import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { EnquiryStatus, Prisma, RoleName } from '@prisma/client';
import type { AuthUser } from '../common/decorators/current-user.decorator';
import { assignedStateIds } from '../common/utils/state-scope';
import { MailService } from '../mail/mail.service';
import { PrismaService } from '../prisma/prisma.service';
import { PushService } from '../push/push.service';
import { CreateEnquiryDto, UpdateEnquiryDto } from './dto/enquiry.dto';

const enquiryInclude = {
  provider: {
    select: {
      id: true,
      name: true,
      stateId: true,
      createdById: true,
      creatorAssociated: true,
    },
  },
  marketplaceProduct: { select: { id: true, name: true, createdById: true } },
  state: { select: { id: true, name: true, code: true } },
} as const;

@Injectable()
export class EnquiriesService {
  constructor(
    private prisma: PrismaService,
    private push: PushService,
    private mail: MailService,
  ) {}

  async findAll(
    currentUser: AuthUser,
    searchQuery?: string,
    kind?: string,
    status?: EnquiryStatus,
    page?: number,
    limit?: number,
    userType?: string,
    handling?: string,
  ) {
    const where: Prisma.EnquiryWhereInput = {
      AND: [await this.scopeWhere(currentUser)],
    };

    if (kind === 'PROVIDER') {
      (where.AND as Prisma.EnquiryWhereInput[]).push({
        OR: [
          { providerId: { not: null } },
          { kind: 'PROVIDER' },
          { kind: 'STATE_ADMIN', marketplaceProductId: null },
          { category: { contains: 'Provider', mode: 'insensitive' } },
        ],
      });
    } else if (kind === 'PRODUCT') {
      (where.AND as Prisma.EnquiryWhereInput[]).push({
        OR: [
          { marketplaceProductId: { not: null } },
          { kind: 'PRODUCT' },
          { category: { contains: 'Marketplace', mode: 'insensitive' } },
        ],
      });
    } else if (kind) {
      (where.AND as Prisma.EnquiryWhereInput[]).push({ kind });
    }

    if (handling === 'ADMIN_ONLY') {
      if (kind === 'PRODUCT') {
        (where.AND as Prisma.EnquiryWhereInput[]).push({
          OR: [
            { marketplaceProductId: null },
            { marketplaceProduct: { createdById: null } },
          ],
        });
      } else {
        (where.AND as Prisma.EnquiryWhereInput[]).push({
          OR: [
            { providerId: null },
            { kind: 'STATE_ADMIN' },
            { provider: { creatorAssociated: false } },
            { provider: { createdById: null } },
          ],
        });
      }
    } else if (handling === 'USER_HANDLED') {
      if (kind === 'PRODUCT') {
        (where.AND as Prisma.EnquiryWhereInput[]).push({
          marketplaceProductId: { not: null },
          marketplaceProduct: { createdById: { not: null } },
        });
      } else {
        (where.AND as Prisma.EnquiryWhereInput[]).push({
          providerId: { not: null },
          provider: { creatorAssociated: true },
        });
      }
    }

    if (userType && userType !== 'ALL') {
      (where.AND as Prisma.EnquiryWhereInput[]).push({
        kind: userType,
      });
    }

    if (status) {
      (where.AND as Prisma.EnquiryWhereInput[]).push({ status });
    }

    if (searchQuery) {
      (where.AND as Prisma.EnquiryWhereInput[]).push({
        OR: [
          { product: { contains: searchQuery, mode: 'insensitive' } },
          { name: { contains: searchQuery, mode: 'insensitive' } },
          { email: { contains: searchQuery, mode: 'insensitive' } },
          { phone: { contains: searchQuery, mode: 'insensitive' } },
          { message: { contains: searchQuery, mode: 'insensitive' } },
          { category: { contains: searchQuery, mode: 'insensitive' } },
        ],
      });
    }

    if (!page) {
      const rows = await this.prisma.enquiry.findMany({
        where,
        include: enquiryInclude,
        orderBy: { sNo: 'asc' },
      });
      return this.attachCreatedByUser(rows);
    }

    const take = Math.min(limit || 20, 100);
    const skip = (page - 1) * take;
    const [items, total] = await Promise.all([
      this.prisma.enquiry.findMany({
        where,
        include: enquiryInclude,
        orderBy: { sNo: 'asc' },
        skip,
        take,
      }),
      this.prisma.enquiry.count({ where }),
    ]);
    const enrichedItems = await this.attachCreatedByUser(items);
    return {
      items: enrichedItems,
      pagination: {
        page,
        limit: take,
        total,
        totalPages: Math.ceil(total / take) || 0,
      },
    };
  }

  private async attachCreatedByUser<T extends { createdBy: string }>(items: T[]) {
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const userIds = Array.from(
      new Set(
        items
          .map((item) => item.createdBy?.trim())
          .filter((id): id is string => typeof id === 'string' && uuidRegex.test(id)),
      ),
    );
    if (!userIds.length) {
      return items.map((item) => ({ ...item, createdByUser: null }));
    }
    const users = await this.prisma.user.findMany({
      where: { id: { in: userIds } },
      select: {
        id: true,
        name: true,
        email: true,
        role: { select: { name: true } },
      },
    });
    const userMap = new Map(
      users.map((u) => [
        u.id,
        {
          id: u.id,
          name: u.name,
          email: u.email,
          role: u.role?.name ?? null,
        },
      ]),
    );
    return items.map((item) => ({
      ...item,
      createdByUser: userMap.get(item.createdBy?.trim()) ?? null,
    }));
  }

  async findOne(id: string, currentUser: AuthUser) {
    const enquiry = await this.prisma.enquiry.findUnique({
      where: { id },
      include: enquiryInclude,
    });
    if (!enquiry)
      throw new NotFoundException(`Enquiry with ID ${id} not found`);
    await this.assertCanAccess(currentUser, enquiry);
    const [enriched] = await this.attachCreatedByUser([enquiry]);
    return enriched;
  }

  async create(currentUser: AuthUser, data: CreateEnquiryDto) {
    const resolved = await this.resolveWriteFields(currentUser, data);
    const last = await this.prisma.enquiry.findFirst({
      orderBy: { sNo: 'desc' },
    });
    const nextSNo = (last?.sNo ?? 0) + 1;
    const created = await this.prisma.enquiry.create({
      data: {
        category: data.category,
        subCategory: data.subCategory,
        product: data.product,
        name: data.name,
        email: data.email,
        phone: data.phone,
        message: data.message,
        date: data.date,
        createdBy: data.createdBy,
        kind: resolved.kind,
        status: data.status ?? EnquiryStatus.NEW,
        providerId: resolved.providerId,
        stateId: resolved.stateId,
        marketplaceProductId: data.marketplaceProductId,
        sNo: nextSNo,
      },
      include: enquiryInclude,
    });

    if (resolved.providerId) {
      void this.prisma.serviceProvider
        .findUnique({
          where: { id: resolved.providerId },
          select: {
            id: true,
            name: true,
            createdBy: { select: { id: true } },
            admins: {
              select: { user: { select: { id: true, isActive: true } } },
            },
          },
        })
        .then((provider) => {
          if (!provider) return;
          const notifyUserIds: string[] = [];
          if (
            provider.createdBy?.id &&
            provider.createdBy.id !== currentUser.id
          ) {
            notifyUserIds.push(provider.createdBy.id);
          }
          for (const admin of provider.admins) {
            if (admin.user.isActive && admin.user.id !== currentUser.id) {
              notifyUserIds.push(admin.user.id);
            }
          }
          if (notifyUserIds.length > 0) {
            void this.push.sendToUserIds(notifyUserIds, {
              title: 'New enquiry received',
              body: `You have received a new enquiry for ${provider.name}.`,
              data: {
                url: `/menu/post-enquiries?productId=${provider.id}&kind=service&name=${encodeURIComponent(provider.name)}`,
              },
            });
          }
        });
    } else if (data.marketplaceProductId) {
      void this.prisma.marketplaceProduct
        .findUnique({
          where: { id: data.marketplaceProductId },
          select: { id: true, name: true, createdById: true },
        })
        .then((product) => {
          if (product?.createdById && product.createdById !== currentUser.id) {
            void this.push.sendToUserIds([product.createdById], {
              title: 'New product enquiry',
              body: `You have received a new enquiry for ${product.name}.`,
              data: {
                url: `/menu/post-enquiries?productId=${product.id}&kind=sale&name=${encodeURIComponent(product.name)}`,
              },
            });
          }
        });
    }

    return created;
  }

  async update(id: string, currentUser: AuthUser, data: UpdateEnquiryDto) {
    const existing = await this.findOne(id, currentUser);
    const resolved = await this.resolveWriteFields(currentUser, {
      kind: data.kind ?? existing.kind,
      providerId:
        data.providerId !== undefined
          ? data.providerId
          : (existing.providerId ?? undefined),
      stateId:
        data.stateId !== undefined
          ? data.stateId
          : (existing.stateId ?? undefined),
    });

    const nextReply = data.reply?.trim();
    const repliedNow = Boolean(nextReply && nextReply !== existing.reply);

    const updated = await this.prisma.enquiry.update({
      where: { id },
      data: {
        ...(data.category !== undefined && { category: data.category }),
        ...(data.subCategory !== undefined && {
          subCategory: data.subCategory,
        }),
        ...(data.product !== undefined && { product: data.product }),
        ...(data.name !== undefined && { name: data.name }),
        ...(data.email !== undefined && { email: data.email }),
        ...(data.phone !== undefined && { phone: data.phone }),
        ...(data.message !== undefined && { message: data.message }),
        ...(data.reply !== undefined && { reply: data.reply }),
        ...(repliedNow && {
          repliedAt: new Date(),
          repliedBy: currentUser.email || currentUser.id,
          ...(data.status === undefined && existing.status === EnquiryStatus.NEW && { status: EnquiryStatus.CONTACTED }),
        }),
        ...(data.marketplaceProductId !== undefined && { marketplaceProductId: data.marketplaceProductId }),
        ...(data.date !== undefined && { date: data.date }),
        ...(data.createdBy !== undefined && { createdBy: data.createdBy }),
        ...(data.status !== undefined && { status: data.status }),
        kind: resolved.kind,
        providerId: resolved.providerId,
        stateId: resolved.stateId,
      },
      include: enquiryInclude,
    });

    if (repliedNow && nextReply) {
      const convId = this.getConversationId(updated);
      const userId = updated.createdBy?.trim();
      if (convId && userId) {
        void (async () => {
          try {
            const { getFirestore, FieldValue } = await import('firebase-admin/firestore');
            const db = getFirestore();
            await db.collection('conversations').doc(convId).collection('messages').add({
              text: nextReply,
              senderId: 'admin',
              senderName: currentUser.email || 'Admin / Support',
              createdAt: FieldValue.serverTimestamp(),
            });
            await db.collection('conversations').doc(convId).set(
              {
                type: 'enquiry',
                enquiryId: updated.id,
                enquiryStatus: updated.status,
                targetTitle: updated.product,
                providerId: updated.providerId || '',
                providerName: updated.product,
                productId: updated.marketplaceProductId || null,
                userId,
                userName: updated.name || 'User',
                peerId: 'admin',
                participantIds: FieldValue.arrayUnion(userId, 'admin'),
                status: 'active',
                initialMessage: updated.message || null,
                lastMessage: nextReply,
                lastMessageAt: FieldValue.serverTimestamp(),
                lastSenderId: 'admin',
                updatedAt: FieldValue.serverTimestamp(),
              },
              { merge: true },
            );
          } catch (err) {
            // Optional Firestore synchronization
          }
        })();
      }

      const senderId = updated.createdBy?.trim();
      if (senderId) {
        void this.push
          .notifyApproval(
            [senderId],
            `Reply to enquiry · ${updated.product}`,
            nextReply.slice(0, 180),
            { enquiryId: updated.id },
            '/menu/my-enquiries',
          )
          .catch(() => {});
      }
      if (updated.email) {
        void this.mail
          .sendEnquiryReply(updated.email, {
            userName: updated.name,
            productName: updated.product,
            originalMessage: updated.message,
            replyMessage: nextReply,
          })
          .catch(() => {});
      }
    } else if (data.status && data.status !== existing.status) {
      void this.notifySender(updated);
    }
    return updated;
  }

  getConversationId(enquiry: {
    id?: string;
    marketplaceProductId?: string | null;
    providerId?: string | null;
    createdBy?: string | null;
  }) {
    const userId = enquiry.createdBy?.trim();
    if (!userId) return null;
    if (enquiry.id?.trim()) {
      return `enq_${enquiry.id.trim()}_${userId}`;
    }
    if (enquiry.marketplaceProductId?.trim()) {
      return `prod_${enquiry.marketplaceProductId.trim()}_${userId}`;
    }
    if (enquiry.providerId?.trim()) {
      return `sp_${enquiry.providerId.trim()}_${userId}`;
    }
    return null;
  }

  getLegacyConversationId(enquiry: {
    marketplaceProductId?: string | null;
    providerId?: string | null;
    createdBy?: string | null;
  }) {
    const userId = enquiry.createdBy?.trim();
    if (!userId) return null;
    if (enquiry.marketplaceProductId?.trim()) {
      return `prod_${enquiry.marketplaceProductId.trim()}_${userId}`;
    }
    if (enquiry.providerId?.trim()) {
      return `sp_${enquiry.providerId.trim()}_${userId}`;
    }
    return null;
  }

  async getChat(id: string, currentUser: AuthUser) {
    const enquiry = await this.findOne(id, currentUser);
    const convId = this.getConversationId(enquiry);
    const legacyConvId = this.getLegacyConversationId(enquiry);
    const messages: Array<{
      id: string;
      text: string;
      senderId: string;
      senderName?: string;
      createdAt?: Date | string | null;
      isFromUser: boolean;
    }> = [];

    const userId = enquiry.createdBy?.trim();

    if (convId) {
      try {
        const { getFirestore } = await import('firebase-admin/firestore');
        const db = getFirestore();
        let snap = await db
          .collection('conversations')
          .doc(convId)
          .collection('messages')
          .orderBy('createdAt', 'asc')
          .get();

        if (snap.empty && legacyConvId) {
          snap = await db
            .collection('conversations')
            .doc(legacyConvId)
            .collection('messages')
            .orderBy('createdAt', 'asc')
            .get();
        }

        if (!snap.empty) {
          snap.forEach((d) => {
            const data = d.data();
            const senderId = data.senderId || '';
            const isFromUser = senderId === userId;
            let createdAt = null;
            if (data.createdAt) {
              createdAt =
                typeof data.createdAt.toDate === 'function'
                  ? data.createdAt.toDate()
                  : data.createdAt;
            }
            messages.push({
              id: d.id,
              text: data.text || '',
              senderId,
              senderName:
                data.senderName ||
                (isFromUser ? enquiry.name || 'User' : 'Admin / Support'),
              createdAt,
              isFromUser,
            });
          });
        }
      } catch (err) {
        // Fallback below
      }
    }

    const hasInitialQuery = messages.some(
      (m) => enquiry.message && m.text.trim() === enquiry.message.trim(),
    );
    if (!hasInitialQuery && enquiry.message) {
      messages.unshift({
        id: 'initial_query',
        text: enquiry.message,
        senderId: enquiry.createdBy || 'user',
        senderName: enquiry.name || 'User',
        createdAt: enquiry.createdAt,
        isFromUser: true,
      });
    }

    const hasInitialReply = messages.some(
      (m) => enquiry.reply && m.text.trim() === enquiry.reply.trim(),
    );
    if (!hasInitialReply && enquiry.reply) {
      const insertIdx = enquiry.message ? 1 : 0;
      messages.splice(insertIdx, 0, {
        id: 'initial_reply',
        text: enquiry.reply,
        senderId: 'admin',
        senderName: 'Admin / Support',
        createdAt: enquiry.repliedAt || enquiry.createdAt,
        isFromUser: false,
      });
    }

    return {
      conversationId: convId,
      messages,
    };
  }

  async remove(id: string, currentUser: AuthUser) {
    await this.findOne(id, currentUser);
    return this.prisma.enquiry.delete({ where: { id } });
  }

  private async scopeWhere(
    currentUser: AuthUser,
  ): Promise<Prisma.EnquiryWhereInput> {
    if (currentUser.role === RoleName.ADMIN) return {};

    if (currentUser.role === RoleName.STATE_ADMIN) {
      const ids = assignedStateIds(currentUser);
      // State pool + listings this user previously owned (after role conversion).
      const ownership: Prisma.EnquiryWhereInput[] = [
        { marketplaceProduct: { createdById: currentUser.id } },
        { provider: { createdById: currentUser.id } },
      ];
      if (!ids.length) {
        return { OR: ownership };
      }
      return {
        OR: [{ stateId: { in: ids } }, ...ownership],
      };
    }

    if (currentUser.role === RoleName.SERVICE_PROVIDER_ADMIN) {
      const ids = await this.assignedProviderIds(currentUser.id);
      return { providerId: { in: ids } };
    }

    if (currentUser.role === RoleName.VOLUNTEER) {
      return { kind: 'USER' };
    }

    return { id: { in: [] } };
  }

  private async assertCanAccess(
    currentUser: AuthUser,
    enquiry: {
      kind: string;
      providerId: string | null;
      stateId: string | null;
      provider?: { createdById: string | null } | null;
      marketplaceProduct?: { createdById: string | null } | null;
    },
  ) {
    if (currentUser.role === RoleName.ADMIN) return;

    if (currentUser.role === RoleName.STATE_ADMIN) {
      const ids = assignedStateIds(currentUser);
      if (enquiry.stateId && ids.includes(enquiry.stateId)) return;
      if (enquiry.marketplaceProduct?.createdById === currentUser.id) return;
      if (enquiry.provider?.createdById === currentUser.id) return;
      throw new ForbiddenException(
        'You can only access enquiries in your assigned state or for your listings',
      );
    }

    if (currentUser.role === RoleName.SERVICE_PROVIDER_ADMIN) {
      const ids = await this.assignedProviderIds(currentUser.id);
      if (!enquiry.providerId || !ids.includes(enquiry.providerId)) {
        throw new ForbiddenException(
          'You can only access enquiries for your assigned providers',
        );
      }
      return;
    }

    if (currentUser.role === RoleName.VOLUNTEER) {
      if (enquiry.kind !== 'USER') {
        throw new ForbiddenException(
          'Volunteers can only access user enquiries',
        );
      }
      return;
    }

    throw new ForbiddenException('You cannot access this enquiry');
  }

  private async assignedProviderIds(userId: string): Promise<string[]> {
    const rows = await this.prisma.serviceProviderAdmin.findMany({
      where: { userId },
      select: { serviceProviderId: true },
    });
    const ids = rows.map((r) => r.serviceProviderId);
    return ids.length ? ids : ['__none__'];
  }

  private async resolveWriteFields(
    currentUser: AuthUser,
    data: {
      kind?: string;
      providerId?: string | null;
      stateId?: string | null;
      marketplaceProductId?: string | null;
    },
  ) {
    let kind = data.kind || 'USER';
    let providerId = data.providerId || null;
    let stateId = data.stateId || null;

    if (currentUser.role === RoleName.VOLUNTEER) {
      kind = 'USER';
      providerId = null;
    }

    if (currentUser.role === RoleName.STATE_ADMIN) {
      const ids = assignedStateIds(currentUser);
      if (stateId && ids.includes(stateId)) {
        // keep requested assigned state
      } else {
        stateId = ids[0] ?? null;
      }
    }

    if (currentUser.role === RoleName.SERVICE_PROVIDER_ADMIN) {
      const ids = await this.assignedProviderIds(currentUser.id);
      const usable = ids.filter((id) => id !== '__none__');
      if (!usable.length) {
        throw new ForbiddenException(
          'No providers are assigned to this account',
        );
      }
      if (!providerId) {
        if (usable.length === 1) providerId = usable[0];
        else
          throw new ForbiddenException('Select one of your assigned providers');
      }
      if (!usable.includes(providerId)) {
        throw new ForbiddenException(
          'You can only attach enquiries to your assigned providers',
        );
      }
    }

    if (data.marketplaceProductId) {
      const prod = await this.prisma.marketplaceProduct.findUnique({
        where: { id: data.marketplaceProductId },
        select: { id: true, stateId: true, createdById: true },
      });
      if (prod) {
        stateId = prod.stateId;
        kind = 'PRODUCT';
      }
    }

    if (providerId) {
      const provider = await this.prisma.serviceProvider.findUnique({
        where: { id: providerId },
        select: {
          id: true,
          stateId: true,
          creatorAssociated: true,
          businessVerificationStatus: true,
        },
      });
      if (!provider) throw new NotFoundException('Service provider not found');
      stateId = provider.stateId;

      // Unassociated businesses: enquiry goes to central/state admin, not provider admin.
      kind = 'PROVIDER';
      if (
        provider.creatorAssociated === false &&
        currentUser.role !== RoleName.SERVICE_PROVIDER_ADMIN
      ) {
        providerId = null;
      }
    }

    return { kind, providerId, stateId };
  }

  /** Enquiries this user submitted from the app. Status follows the admin update. */
  async listSentByUser(userId: string) {
    const rows = await this.prisma.enquiry.findMany({
      where: {
        createdBy: userId,
        deletedAt: null,
        adminFlag: { not: 'DELETE' },
      },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        status: true,
        product: true,
        name: true,
        email: true,
        phone: true,
        message: true,
        reply: true,
        repliedAt: true,
        createdAt: true,
        marketplaceProductId: true,
        providerId: true,
        createdBy: true,
      },
    });
    return rows.map((row) => ({
      id: row.id,
      kind: row.marketplaceProductId ? 'sale' : 'service',
      status: row.status,
      targetId: row.marketplaceProductId || row.providerId || '',
      targetTitle: row.product,
      name: row.name || '',
      phone: row.phone || '',
      email: row.email,
      message: row.message || '',
      reply: row.reply ?? null,
      repliedAt: row.repliedAt ? row.repliedAt.toISOString() : null,
      createdBy: row.createdBy,
      createdAt: row.createdAt,
    }));
  }

  /** Enquiries received on a product this user listed. */
  async listForProductOwner(userId: string, productId: string) {
    const product = await this.prisma.marketplaceProduct.findFirst({
      where: { id: productId, createdById: userId, deletedAt: null },
      select: { id: true },
    });
    if (!product) throw new NotFoundException('Product not found');
    return this.prisma.enquiry.findMany({
      where: {
        marketplaceProductId: productId,
        deletedAt: null,
        adminFlag: { not: 'DELETE' },
      },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        name: true,
        email: true,
        phone: true,
        message: true,
        date: true,
        status: true,
        createdBy: true,
        createdAt: true,
      },
    });
  }

  /** The listing owner marks an enquiry contacted or closed. The sender is told. */
  async setStatusForProductOwner(
    userId: string,
    productId: string,
    enquiryId: string,
    status: EnquiryStatus,
  ) {
    const product = await this.prisma.marketplaceProduct.findFirst({
      where: { id: productId, createdById: userId, deletedAt: null },
      select: { id: true },
    });
    if (!product) throw new NotFoundException('Product not found');
    return this.setStatusOnListing(enquiryId, status, {
      marketplaceProductId: productId,
    });
  }

  async setStatusForProviderOwner(
    userId: string,
    providerId: string,
    enquiryId: string,
    status: EnquiryStatus,
  ) {
    const provider = await this.prisma.serviceProvider.findFirst({
      where: {
        id: providerId,
        creatorAssociated: { not: false },
        OR: [{ createdById: userId }, { admins: { some: { userId } } }],
      },
      select: { id: true },
    });
    if (!provider) throw new NotFoundException('Service provider not found');
    return this.setStatusOnListing(enquiryId, status, { providerId });
  }

  private async setStatusOnListing(
    enquiryId: string,
    status: EnquiryStatus,
    scope: { marketplaceProductId: string } | { providerId: string },
  ) {
    const enquiry = await this.prisma.enquiry.findFirst({
      where: {
        id: enquiryId,
        deletedAt: null,
        adminFlag: { not: 'DELETE' },
        ...scope,
      },
    });
    if (!enquiry) throw new NotFoundException('Enquiry not found');
    if (enquiry.status === status) {
      return { id: enquiry.id, status: enquiry.status };
    }
    const updated = await this.prisma.enquiry.update({
      where: { id: enquiry.id },
      data: { status },
    });
    void this.notifySender(updated);
    return { id: updated.id, status: updated.status };
  }

  private async notifySender(enquiry: {
    id: string;
    createdBy: string | null;
    product: string;
    status: EnquiryStatus;
  }) {
    const userId = enquiry.createdBy?.trim();
    if (!userId) return;
    const sender = await this.prisma.user.findFirst({
      where: { id: userId, isActive: true },
      select: { id: true },
    });
    if (!sender) return;
    const label =
      enquiry.status === EnquiryStatus.CONTACTED
        ? 'Contacted'
        : enquiry.status === EnquiryStatus.CLOSED
          ? 'Closed'
          : 'New';
    void this.push.notifyApproval(
      [sender.id],
      'Enquiry update',
      `Your enquiry about ${enquiry.product} is now ${label}.`,
      { enquiryId: enquiry.id },
      '/menu/my-enquiries',
    );
  }

  async ensureEnquiryChat(userId: string, enquiryId: string) {
    const enquiry = await this.prisma.enquiry.findFirst({
      where: {
        id: enquiryId,
        deletedAt: null,
        adminFlag: { not: 'DELETE' },
      },
      include: {
        provider: {
          select: {
            id: true,
            name: true,
            createdById: true,
            admins: { select: { userId: true } },
          },
        },
        marketplaceProduct: {
          select: { id: true, name: true, createdById: true },
        },
      },
    });
    if (!enquiry) throw new NotFoundException('Enquiry not found');

    const customerId = enquiry.createdBy?.trim();
    if (!customerId) {
      return { conversationId: null };
    }

    const isCustomer = customerId === userId;
    const isProviderOwner =
      enquiry.provider?.createdById === userId ||
      enquiry.provider?.admins?.some((a) => a.userId === userId);
    const isProductOwner = enquiry.marketplaceProduct?.createdById === userId;

    if (!isCustomer && !isProviderOwner && !isProductOwner) {
      throw new NotFoundException('Enquiry not found');
    }

    const convId = `enq_${enquiry.id}_${customerId}`;
    const participants = Array.from(
      new Set([customerId, userId, 'admin'].filter(Boolean)),
    );

    try {
      const { getFirestore, FieldValue } = await import('firebase-admin/firestore');
      const db = getFirestore();
      const docRef = db.collection('conversations').doc(convId);

      await docRef.set(
        {
          type: 'enquiry',
          enquiryId: enquiry.id,
          enquiryStatus: enquiry.status,
          targetTitle: enquiry.product,
          providerId: enquiry.providerId || '',
          providerName: enquiry.product,
          productId: enquiry.marketplaceProductId || null,
          userId: customerId,
          userName: enquiry.name || 'User',
          peerId: 'admin',
          participantIds: FieldValue.arrayUnion(...participants),
          status: 'active',
          initialMessage: enquiry.message || null,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
      );

      const msgsRef = docRef.collection('messages');
      const existingMsgs = await msgsRef.limit(1).get();
      if (existingMsgs.empty) {
        if (enquiry.message?.trim()) {
          await msgsRef.add({
            text: enquiry.message.trim(),
            senderId: customerId,
            senderName: enquiry.name || 'User',
            createdAt: enquiry.createdAt,
          });
        }
        if (enquiry.reply?.trim()) {
          await msgsRef.add({
            text: enquiry.reply.trim(),
            senderId: 'admin',
            senderName: 'Admin / Support',
            createdAt: enquiry.repliedAt || FieldValue.serverTimestamp(),
          });
        }
        await docRef.set(
          {
            lastMessage: enquiry.reply?.trim() || enquiry.message?.trim() || '',
            lastMessageAt:
              enquiry.repliedAt || enquiry.createdAt || FieldValue.serverTimestamp(),
            lastSenderId: enquiry.reply?.trim() ? 'admin' : customerId,
          },
          { merge: true },
        );
      }
    } catch {
      // Optional Firestore sync
    }

    return { conversationId: convId };
  }
}
