import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { EnquiryStatus, Prisma, RoleName } from '@prisma/client';
import type { AuthUser } from '../common/decorators/current-user.decorator';
import { assignedStateIds } from '../common/utils/state-scope';
import { PrismaService } from '../prisma/prisma.service';
import { PushService } from '../push/push.service';
import { CreateEnquiryDto, UpdateEnquiryDto } from './dto/enquiry.dto';

const enquiryInclude = {
  provider: {
    select: { id: true, name: true, stateId: true, createdById: true },
  },
  marketplaceProduct: { select: { id: true, name: true, createdById: true } },
  state: { select: { id: true, name: true, code: true } },
} as const;

@Injectable()
export class EnquiriesService {
  constructor(
    private prisma: PrismaService,
    private push: PushService,
  ) {}

  async findAll(
    currentUser: AuthUser,
    searchQuery?: string,
    kind?: string,
    status?: EnquiryStatus,
    page?: number,
    limit?: number,
  ) {
    const where: Prisma.EnquiryWhereInput = {
      AND: [await this.scopeWhere(currentUser)],
    };

    if (kind) {
      (where.AND as Prisma.EnquiryWhereInput[]).push({ kind });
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
          { category: { contains: searchQuery, mode: 'insensitive' } },
        ],
      });
    }

    if (!page) {
      return this.prisma.enquiry.findMany({
        where,
        include: enquiryInclude,
        orderBy: { sNo: 'asc' },
      });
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
    return {
      items,
      pagination: {
        page,
        limit: take,
        total,
        totalPages: Math.ceil(total / take) || 0,
      },
    };
  }

  async findOne(id: string, currentUser: AuthUser) {
    const enquiry = await this.prisma.enquiry.findUnique({
      where: { id },
      include: enquiryInclude,
    });
    if (!enquiry)
      throw new NotFoundException(`Enquiry with ID ${id} not found`);
    await this.assertCanAccess(currentUser, enquiry);
    return enquiry;
  }

  async create(currentUser: AuthUser, data: CreateEnquiryDto) {
    const resolved = await this.resolveWriteFields(currentUser, data);
    const last = await this.prisma.enquiry.findFirst({
      orderBy: { sNo: 'desc' },
    });
    const nextSNo = (last?.sNo ?? 0) + 1;
    return this.prisma.enquiry.create({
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
        ...(data.date !== undefined && { date: data.date }),
        ...(data.createdBy !== undefined && { createdBy: data.createdBy }),
        ...(data.status !== undefined && { status: data.status }),
        kind: resolved.kind,
        providerId: resolved.providerId,
        stateId: resolved.stateId,
      },
      include: enquiryInclude,
    });
    if (data.status && data.status !== existing.status) {
      void this.notifySender(updated);
    }
    return updated;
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

    if (providerId) {
      const provider = await this.prisma.serviceProvider.findUnique({
        where: { id: providerId },
        select: {
          id: true,
          stateId: true,
          businessVerificationStatus: true,
        },
      });
      if (!provider) throw new NotFoundException('Service provider not found');
      stateId = provider.stateId;

      // Unverified businesses: enquiry goes to central/state admin, not provider admin.
      if (
        provider.businessVerificationStatus !== 'VERIFIED' &&
        currentUser.role !== RoleName.SERVICE_PROVIDER_ADMIN
      ) {
        if (kind === 'PROVIDER') kind = 'STATE_ADMIN';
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
        createdAt: true,
        marketplaceProductId: true,
        providerId: true,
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
}
