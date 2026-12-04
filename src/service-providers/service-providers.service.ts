import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  CoverageFlag,
  Prisma,
  ProviderApprovalStatus,
  RoleName,
  BusinessVerificationStatus,
} from '@prisma/client';
import { providerChatCapability } from '../common/utils/chat-capability';
import type { AuthUser } from '../common/decorators/current-user.decorator';
import {
  assertStateAccess,
  parseStateIds,
  resolveScopedStateId,
  resolveScopedStateIds,
} from '../common/utils/state-scope';
import { sanitizeCoverage } from '../common/coverage';
import { haversineKm, boundingBox, isWithinRadius } from '../common/utils/geo';
import { PrismaService } from '../prisma/prisma.service';
import { PushService } from '../push/push.service';
import {
  AssignProviderAdminDto,
  CreateServiceProviderDto,
  ListServiceProvidersQueryDto,
  UpdateServiceProviderDto,
} from './dto/service-provider.dto';

const subcategorySelect = {
  id: true,
  name: true,
  code: true,
  categoryId: true,
} as const;

const providerSubcategoryInclude = {
  subcategory: { select: subcategorySelect },
} as const;

const providerInclude = {
  category: { select: { id: true, name: true } },
  subcategory: { select: subcategorySelect },
  subcategories: {
    include: providerSubcategoryInclude,
    orderBy: { createdAt: 'asc' as const },
  },
  state: { select: { id: true, name: true, code: true } },
  createdBy: {
    select: {
      id: true,
      name: true,
      email: true,
      isActive: true,
      role: { select: { name: true } },
    },
  },
  approvedBy: { select: { id: true, name: true, email: true } },
  claimUser: { select: { id: true, name: true, email: true } },
  admins: {
    include: {
      user: {
        select: {
          id: true,
          name: true,
          email: true,
          phone: true,
          isActive: true,
          role: { select: { name: true } },
        },
      },
    },
    orderBy: { createdAt: 'asc' as const },
  },
  _count: { select: { admins: true } },
} as const;

const providerListInclude = {
  category: { select: { id: true, name: true } },
  subcategory: { select: subcategorySelect },
  subcategories: {
    include: providerSubcategoryInclude,
    orderBy: { createdAt: 'asc' as const },
  },
  state: { select: { id: true, name: true, code: true } },
  createdBy: {
    select: {
      id: true,
      name: true,
      email: true,
      isActive: true,
      role: { select: { name: true } },
    },
  },
  approvedBy: { select: { id: true, name: true, email: true } },
  claimUser: { select: { id: true, name: true, email: true } },
  _count: { select: { admins: true } },
} as const;

type ProviderRow = Prisma.ServiceProviderGetPayload<{
  include: typeof providerInclude;
}>;
type ProviderListRow = Prisma.ServiceProviderGetPayload<{
  include: typeof providerListInclude;
}>;

@Injectable()
export class ServiceProvidersService {
  private readonly logger = new Logger(ServiceProvidersService.name);

  constructor(
    private prisma: PrismaService,
    private push: PushService,
  ) {}

  private sanitize(
    provider: ProviderRow | ProviderListRow,
    distanceKm?: number | null,
    opts?: { hidePrivateNotes?: boolean },
  ) {
    const linked =
      'subcategories' in provider
        ? provider.subcategories.map((link) => link.subcategory)
        : [];
    const primary = linked[0] ?? provider.subcategory ?? null;

    const createdByRole =
      provider.createdBy &&
      'role' in provider.createdBy &&
      provider.createdBy.role
        ? typeof provider.createdBy.role === 'string'
          ? provider.createdBy.role
          : provider.createdBy.role.name
        : null;
    const createdByActive =
      provider.createdBy && 'isActive' in provider.createdBy
        ? Boolean(provider.createdBy.isActive)
        : true;
    const adminPeers =
      'admins' in provider
        ? provider.admins.map((a) => ({
            isPrimary: a.isPrimary,
            user: {
              id: a.user.id,
              isActive: a.user.isActive,
              role: a.user.role.name,
            },
          }))
        : [];
    const chat = providerChatCapability(
      adminPeers,
      provider.createdBy
        ? {
            id: provider.createdBy.id,
            isActive: createdByActive,
            role: createdByRole,
          }
        : null,
    );

    return {
      id: provider.id,
      name: provider.name,
      categoryId: provider.categoryId,
      subcategoryId: primary?.id ?? provider.subcategoryId,
      subcategoryIds: linked.map((s) => s.id),
      description: provider.description,
      phone: provider.phone,
      landline: provider.landline,
      email: provider.email,
      website: provider.website,
      address: provider.address,
      city: provider.city,
      stateId: provider.stateId,
      coverageFlag: provider.coverageFlag,
      coverageStateId: provider.coverageStateId,
      coverageCity: provider.coverageCity,
      latitude: provider.latitude,
      longitude: provider.longitude,
      googlePlaceId: provider.googlePlaceId,
      about: provider.about,
      services: provider.services,
      coverPhotoUrl: provider.coverPhotoUrl,
      gallery: provider.gallery,
      isActive: provider.isActive,
      approvalStatus: provider.approvalStatus,
      rejectedReason: opts?.hidePrivateNotes ? null : provider.rejectedReason,
      businessVerificationStatus: provider.businessVerificationStatus,
      mcaId: provider.mcaId,
      din: provider.din,
      gstin: provider.gstin,
      nmcId: provider.nmcId,
      panId: provider.panId,
      verificationSubmittedAt: provider.verificationSubmittedAt,
      verificationNote: opts?.hidePrivateNotes ? null : provider.verificationNote,
      sponsorPlanId: provider.sponsorPlanId ?? null,
      sponsoredUntil: provider.sponsoredUntil ?? null,
      isSponsored: Boolean(
        provider.sponsoredUntil &&
        provider.sponsoredUntil.getTime() >= Date.now() &&
        provider.sponsorPlanId,
      ),
      averageRating: provider.averageRating ?? null,
      reviewCount: provider.reviewCount ?? 0,
      createdById: provider.createdById,
      creatorAssociated: provider.creatorAssociated,
      claimUserId: provider.claimUserId,
      claimUser: provider.claimUser
        ? {
            id: provider.claimUser.id,
            name: provider.claimUser.name,
            email: provider.claimUser.email,
          }
        : null,
      approvedById: provider.approvedById,
      approvedAt: provider.approvedAt,
      category: provider.category,
      subcategory: primary,
      subcategories: linked,
      state: provider.state,
      createdBy: provider.createdBy
        ? {
            id: provider.createdBy.id,
            name: provider.createdBy.name,
            email: provider.createdBy.email,
            isActive: createdByActive,
            role: createdByRole,
          }
        : null,
      approvedBy: provider.approvedBy,
      admins: ('admins' in provider ? provider.admins : []).map((a) => ({
        id: a.id,
        userId: a.userId,
        isPrimary: a.isPrimary,
        user: {
          id: a.user.id,
          name: a.user.name,
          email: a.user.email,
          phone: a.user.phone,
          isActive: a.user.isActive,
          role: a.user.role.name,
        },
        createdAt: a.createdAt,
      })),
      adminCount: provider._count.admins,
      chatEnabled: chat.chatEnabled,
      chatPeerId: chat.chatPeerId,
      enquiryOnlyReason: chat.enquiryOnlyReason,
      distanceKm: distanceKm ?? null,
      createdAt: provider.createdAt,
      updatedAt: provider.updatedAt,
    };
  }

  private normalizeSubcategoryIds(input: {
    subcategoryId?: string | null;
    subcategoryIds?: string[];
  }): string[] {
    if (input.subcategoryIds?.length) {
      return [...new Set(input.subcategoryIds.filter(Boolean))];
    }
    if (input.subcategoryId) {
      // Mobile may send comma-separated ids in the legacy field.
      return [
        ...new Set(
          String(input.subcategoryId)
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
        ),
      ];
    }
    return [];
  }

  /** Normalize optional business IDs from admin create/update. Empty string → null. */
  private normalizeBusinessIds(input: {
    mcaId?: string | null;
    din?: string | null;
    gstin?: string | null;
    nmcId?: string | null;
    panId?: string | null;
  }) {
    const mcaId =
      input.mcaId === undefined
        ? undefined
        : input.mcaId?.trim().toUpperCase() || null;
    const din =
      input.din === undefined
        ? undefined
        : input.din?.trim().toUpperCase() || null;
    const gstin =
      input.gstin === undefined
        ? undefined
        : input.gstin?.trim().toUpperCase() || null;
    const nmcId =
      input.nmcId === undefined
        ? undefined
        : input.nmcId?.trim().toUpperCase() || null;
    const panId =
      input.panId === undefined
        ? undefined
        : input.panId?.trim().toUpperCase() || null;

    if (
      gstin &&
      !/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/.test(gstin)
    ) {
      throw new BadRequestException('Invalid GSTIN format');
    }
    if (panId && !/^[A-Z]{5}[0-9]{4}[A-Z]{1}$/.test(panId)) {
      throw new BadRequestException('Invalid PAN format');
    }

    return { mcaId, din, gstin, nmcId, panId };
  }

  private businessVerificationPatch(
    ids: {
      mcaId?: string | null;
      din?: string | null;
      gstin?: string | null;
      nmcId?: string | null;
      panId?: string | null;
    },
    current?: {
      businessVerificationStatus?: BusinessVerificationStatus;
      mcaId?: string | null;
      din?: string | null;
      gstin?: string | null;
      nmcId?: string | null;
      panId?: string | null;
    },
  ) {
    const touched =
      ids.mcaId !== undefined ||
      ids.din !== undefined ||
      ids.gstin !== undefined ||
      ids.nmcId !== undefined ||
      ids.panId !== undefined;
    if (!touched) return {};

    const same = (next?: string | null, prev?: string | null) =>
      (next || null) === (prev || null);
    const idsChanged =
      (ids.mcaId !== undefined && !same(ids.mcaId, current?.mcaId)) ||
      (ids.din !== undefined && !same(ids.din, current?.din)) ||
      (ids.gstin !== undefined && !same(ids.gstin, current?.gstin)) ||
      (ids.nmcId !== undefined && !same(ids.nmcId, current?.nmcId)) ||
      (ids.panId !== undefined && !same(ids.panId, current?.panId));

    const hasAny = Boolean(
      ids.mcaId || ids.din || ids.gstin || ids.nmcId || ids.panId,
    );
    const currentStatus = current?.businessVerificationStatus;
    const patch: Prisma.ServiceProviderUncheckedUpdateInput = {
      mcaId: ids.mcaId,
      din: ids.din,
      gstin: ids.gstin,
      nmcId: ids.nmcId,
      panId: ids.panId,
    };

    // Saving the admin form resends the same IDs. Only a real ID change
    // should send a rejected or new verification back into review.
    if (
      hasAny &&
      idsChanged &&
      (!currentStatus ||
        currentStatus === BusinessVerificationStatus.NOT_INITIATED ||
        currentStatus === BusinessVerificationStatus.REJECTED)
    ) {
      patch.businessVerificationStatus = BusinessVerificationStatus.IN_PROGRESS;
      patch.verificationSubmittedAt = new Date();
      patch.verificationNote = null;
    } else if (
      !hasAny &&
      currentStatus === BusinessVerificationStatus.IN_PROGRESS
    ) {
      patch.businessVerificationStatus =
        BusinessVerificationStatus.NOT_INITIATED;
      patch.verificationSubmittedAt = null;
    }

    return patch;
  }

  private async assertCategoryLinks(
    categoryId: string,
    subcategoryIds: string[],
  ) {
    const category = await this.prisma.category.findUnique({
      where: { id: categoryId },
    });
    if (!category) throw new BadRequestException('Category not found');

    if (!subcategoryIds.length) return;

    const rows = await this.prisma.subcategory.findMany({
      where: { id: { in: subcategoryIds } },
      select: { id: true, categoryId: true },
    });
    if (rows.length !== subcategoryIds.length) {
      throw new BadRequestException('One or more subcategories were not found');
    }
    // Subcategories may span multiple categories when the form allows multi-category selection.
    // Primary categoryId is still stored on the provider row for listing/filtering.
  }

  private async syncProviderSubcategories(
    serviceProviderId: string,
    subcategoryIds: string[],
  ) {
    await this.prisma.serviceProviderSubcategory.deleteMany({
      where: {
        serviceProviderId,
        ...(subcategoryIds.length
          ? { subcategoryId: { notIn: subcategoryIds } }
          : {}),
      },
    });
    if (!subcategoryIds.length) return;
    await this.prisma.serviceProviderSubcategory.createMany({
      data: subcategoryIds.map((subcategoryId) => ({
        serviceProviderId,
        subcategoryId,
      })),
      skipDuplicates: true,
    });
  }

  private async assertProviderAdminAccess(
    currentUser: AuthUser,
    providerId: string,
  ) {
    if (currentUser.role !== RoleName.SERVICE_PROVIDER_ADMIN) return;

    const assignment = await this.prisma.serviceProviderAdmin.findUnique({
      where: {
        serviceProviderId_userId: {
          serviceProviderId: providerId,
          userId: currentUser.id,
        },
      },
    });
    if (!assignment) {
      throw new ForbiddenException(
        'You can only access providers you administer',
      );
    }
  }

  private async getScopedOrThrow(id: string, currentUser: AuthUser) {
    const provider = await this.prisma.serviceProvider.findUnique({
      where: { id },
      include: providerInclude,
    });
    if (!provider) throw new NotFoundException('Service provider not found');
    assertStateAccess(currentUser, provider.stateId);
    await this.assertProviderAdminAccess(currentUser, id);
    return provider;
  }

  private async resolveKeywordSubcategoryIds(term: string): Promise<string[]> {
    const keywords = await this.prisma.keyword.findMany({
      where: {
        isActive: true,
        term: { contains: term, mode: 'insensitive' },
      },
      select: { subcategoryId: true },
    });
    return [...new Set(keywords.map((k) => k.subcategoryId))];
  }

  private async buildSearchWhere(
    query: ListServiceProvidersQueryDto,
    options?: {
      forceApprovedActive?: boolean;
      scopedStateId?: string;
      scopedStateIds?: string[];
      providerAdminUserId?: string;
      /** Admin list also matches creator, claimant, approver, and assigned admins. */
      matchRelatedUsers?: boolean;
      /** Public discovery: radius filters LOCAL listings only. */
      radiusLocalOnly?: boolean;
    },
  ): Promise<Prisma.ServiceProviderWhereInput> {
    const where: Prisma.ServiceProviderWhereInput = {};

    if (options?.providerAdminUserId) {
      where.admins = { some: { userId: options.providerAdminUserId } };
    } else if (query.adminUserId) {
      const and = Array.isArray(where.AND)
        ? where.AND
        : where.AND
          ? [where.AND]
          : [];
      and.push({
        OR: [
          { createdById: query.adminUserId },
          { admins: { some: { userId: query.adminUserId } } },
        ],
      });
      where.AND = and;
    }

    if (options?.forceApprovedActive) {
      where.approvalStatus = ProviderApprovalStatus.APPROVED;
      where.isActive = true;
    } else {
      if (query.approvalStatus) where.approvalStatus = query.approvalStatus;
      if (query.businessVerificationStatus) {
        where.businessVerificationStatus = query.businessVerificationStatus;
      }
      if (query.isActive === 'true') where.isActive = true;
      if (query.isActive === 'false') where.isActive = false;
    }

    const scopedIds =
      options?.scopedStateIds ??
      (options?.scopedStateId
        ? [options.scopedStateId]
        : parseStateIds(query.stateId));
    if (scopedIds.length) where.stateId = { in: scopedIds };
    if (query.coverageFlag) where.coverageFlag = query.coverageFlag;

    const and: Prisma.ServiceProviderWhereInput[] = Array.isArray(where.AND)
      ? [...where.AND]
      : where.AND
        ? [where.AND]
        : [];

    // Match primary category OR any linked subcategory under that category
    // so multi-category providers appear in every selected category.
    const categoryIds = parseStateIds(query.categoryId);
    if (categoryIds.length) {
      and.push({
        OR: [
          { categoryId: { in: categoryIds } },
          { subcategory: { categoryId: { in: categoryIds } } },
          {
            subcategories: {
              some: { subcategory: { categoryId: { in: categoryIds } } },
            },
          },
        ],
      });
    }
    if (query.categoryType === 'CARE' || query.categoryType === 'SERVICE') {
      and.push({
        OR: [
          { category: { type: query.categoryType } },
          {
            subcategory: { category: { type: query.categoryType } },
          },
          {
            subcategories: {
              some: { subcategory: { category: { type: query.categoryType } } },
            },
          },
        ],
      });
    }
    // Match any selected subcategory (primary or linked) — OR, not all-required.
    const subcategoryIds = parseStateIds(query.subcategoryId);
    if (subcategoryIds.length) {
      and.push({
        OR: [
          { subcategoryId: { in: subcategoryIds } },
          {
            subcategories: { some: { subcategoryId: { in: subcategoryIds } } },
          },
        ],
      });
    }
    if (and.length) where.AND = and;
    if (query.city?.trim()) {
      where.city = { contains: query.city.trim(), mode: 'insensitive' };
    }

    const searchTerm = query.search?.trim();
    const keywordTerm = query.keyword?.trim();
    const text = searchTerm || keywordTerm;

    if (text) {
      const keywordSubIds = await this.resolveKeywordSubcategoryIds(text);
      const or: Prisma.ServiceProviderWhereInput[] = [
        { name: { contains: text, mode: 'insensitive' } },
        { email: { contains: text, mode: 'insensitive' } },
        { phone: { contains: text, mode: 'insensitive' } },
        { city: { contains: text, mode: 'insensitive' } },
        { address: { contains: text, mode: 'insensitive' } },
        { description: { contains: text, mode: 'insensitive' } },
        { services: { contains: text, mode: 'insensitive' } },
        { about: { contains: text, mode: 'insensitive' } },
        { category: { name: { contains: text, mode: 'insensitive' } } },
        { subcategory: { name: { contains: text, mode: 'insensitive' } } },
        {
          subcategories: {
            some: {
              subcategory: { name: { contains: text, mode: 'insensitive' } },
            },
          },
        },
      ];
      if (options?.matchRelatedUsers) {
        const person: Prisma.UserWhereInput = {
          OR: [
            { email: { contains: text, mode: 'insensitive' } },
            { name: { contains: text, mode: 'insensitive' } },
          ],
        };
        or.push(
          { createdBy: person },
          { claimUser: person },
          { approvedBy: person },
          { admins: { some: { user: person } } },
        );
      }
      if (keywordSubIds.length) {
        or.push({ subcategoryId: { in: keywordSubIds } });
        or.push({
          subcategories: { some: { subcategoryId: { in: keywordSubIds } } },
        });
      }
      // If both search and keyword provided, also resolve keyword separately
      if (searchTerm && keywordTerm && keywordTerm !== searchTerm) {
        const extra = await this.resolveKeywordSubcategoryIds(keywordTerm);
        if (extra.length) {
          or.push({ subcategoryId: { in: extra } });
          or.push({
            subcategories: { some: { subcategoryId: { in: extra } } },
          });
        }
        or.push({
          subcategory: { name: { contains: keywordTerm, mode: 'insensitive' } },
        });
        or.push({
          subcategories: {
            some: {
              subcategory: {
                name: { contains: keywordTerm, mode: 'insensitive' },
              },
            },
          },
        });
      }
      where.OR = or;
    }

    const hasGeo =
      query.latitude != null &&
      query.longitude != null &&
      query.radius != null &&
      query.radius > 0;
    if (options?.radiusLocalOnly) {
      const box = hasGeo
        ? boundingBox(query.latitude!, query.longitude!, query.radius!)
        : null;
      const existing = Array.isArray(where.AND)
        ? where.AND
        : where.AND
          ? [where.AND]
          : [];
      where.AND = [...existing, this.publicCoverageWhere(query, box)];
    } else if (hasGeo) {
      where.latitude = { not: null };
      where.longitude = { not: null };
    }

    return where;
  }

  /** Nationwide and statewide ignore the radius. Local uses distance when box is present, else city fallback. */
  private publicCoverageWhere(
    query: ListServiceProvidersQueryDto,
    box: { minLat: number; maxLat: number; minLng: number; maxLng: number } | null,
  ): Prisma.ServiceProviderWhereInput {
    const stateId = query.viewerStateId?.trim();
    const city = query.viewerCity?.trim();
    const local: Prisma.ServiceProviderWhereInput = {
      coverageFlag: CoverageFlag.LOCAL,
      ...(box
        ? {
            latitude: { gte: box.minLat, lte: box.maxLat },
            longitude: { gte: box.minLng, lte: box.maxLng },
          }
        : {}),
    };
    // When geo bounding box is present, distance is already constrained by coordinates,
    // so do NOT additionally restrict by coverageCity text match.
    // Only require coverageCity text match when browsing without a geo radius.
    if (!box && city) {
      local.AND = [
        {
          OR: [
            { coverageCity: null },
            { coverageCity: '' },
            {
              coverageCity: { equals: city, mode: 'insensitive' },
              ...(stateId ? { coverageStateId: stateId } : {}),
            },
          ],
        },
      ];
    }
    return {
      OR: [
        { coverageFlag: CoverageFlag.NATIONAL },
        stateId
          ? { coverageFlag: CoverageFlag.STATE, coverageStateId: stateId }
          : { id: '__none__' },
        local,
      ],
    };
  }

  private providerCoverage(input: {
    coverageFlag?: string | null;
    coverageStateId?: string | null;
    coverageCity?: string | null;
    stateId: string;
    city?: string | null;
  }) {
    const flag = input.coverageFlag || CoverageFlag.LOCAL;
    const city = (input.coverageCity || input.city || '').trim();
    if (flag === CoverageFlag.LOCAL && !city) {
      return {
        coverageFlag: CoverageFlag.LOCAL,
        coverageStateId: input.coverageStateId || input.stateId,
        coverageCity: null as string | null,
      };
    }
    try {
      return sanitizeCoverage({
        coverageFlag: flag,
        coverageStateId:
          flag === CoverageFlag.NATIONAL
            ? null
            : input.coverageStateId || input.stateId,
        coverageCity:
          flag === CoverageFlag.LOCAL
            ? input.coverageCity || input.city || null
            : null,
      });
    } catch (error) {
      throw new BadRequestException(
        error instanceof Error ? error.message : 'Invalid coverage',
      );
    }
  }

  private async runSearch(
    query: ListServiceProvidersQueryDto,
    options?: {
      forceApprovedActive?: boolean;
      scopedStateId?: string;
      scopedStateIds?: string[];
      providerAdminUserId?: string;
      matchRelatedUsers?: boolean;
      /** Public discovery ranks active sponsorships first. Admin column sort must not. */
      preferSponsored?: boolean;
      /** Public discovery: radius filters LOCAL listings only. */
      radiusLocalOnly?: boolean;
    },
  ) {
    const page = query.page || 1;
    const limit = Math.min(query.limit || 20, 100);
    const skip = (page - 1) * limit;
    const where = await this.buildSearchWhere(query, options);

    const hasGeo =
      query.latitude != null &&
      query.longitude != null &&
      query.radius != null &&
      query.radius > 0;

    const allowedSort = new Set([
      'createdAt',
      'updatedAt',
      'name',
      'approvalStatus',
      'distance',
      'city',
      'isActive',
      'state',
      'category',
    ]);
    const sortBy = allowedSort.has(query.sortBy || '')
      ? query.sortBy!
      : 'createdAt';
    const sortOrder = query.sortOrder === 'asc' ? 'asc' : 'desc';
    const preferSponsored = Boolean(options?.preferSponsored);

    if (!hasGeo) {
      const secondaryOrder: Prisma.ServiceProviderOrderByWithRelationInput =
        sortBy === 'distance'
          ? { createdAt: sortOrder }
          : sortBy === 'state'
            ? { state: { name: sortOrder } }
            : sortBy === 'category'
              ? { category: { name: sortOrder } }
              : {
                  [sortBy]: sortOrder,
                };

      // When boosting subscribers, load then rank in memory so expired
      // sponsorships never outrank never-sponsored rows, and tiers apply.
      if (preferSponsored) {
        const candidates = await this.prisma.serviceProvider.findMany({
          where,
          include: providerListInclude,
          orderBy: [
            { sponsoredUntil: { sort: 'desc', nulls: 'last' } },
            secondaryOrder,
          ],
        });
        const nowMs = Date.now();
        const tierRank = (planId: string | null | undefined) => {
          const code = (planId || '').toLowerCase();
          if (code === 'platinum') return 3;
          if (code === 'gold') return 2;
          if (code === 'silver') return 1;
          return 0;
        };
        const ranked = candidates
          .map((row, index) => {
            const sponsored =
              row.sponsoredUntil != null &&
              row.sponsoredUntil.getTime() >= nowMs &&
              Boolean(row.sponsorPlanId);
            return {
              row,
              index,
              sponsored,
              tier: sponsored ? tierRank(row.sponsorPlanId) : 0,
            };
          })
          .sort((a, b) => {
            if (a.sponsored !== b.sponsored) return a.sponsored ? -1 : 1;
            if (a.tier !== b.tier) return b.tier - a.tier;
            return a.index - b.index;
          });
        const total = ranked.length;
        const pageRows = ranked.slice(skip, skip + limit).map((item) => item.row);
        return {
          items: pageRows.map((row) =>
            this.sanitize(row, undefined, { hidePrivateNotes: true }),
          ),
          pagination: {
            page,
            limit,
            total,
            totalPages: Math.ceil(total / limit) || 0,
          },
        };
      }

      const [rows, total] = await Promise.all([
        this.prisma.serviceProvider.findMany({
          where,
          include: providerListInclude,
          skip,
          take: limit,
          orderBy: [secondaryOrder],
        }),
        this.prisma.serviceProvider.count({ where }),
      ]);

      return {
        items: rows.map((row) =>
          this.sanitize(row, undefined, { hidePrivateNotes: true }),
        ),
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit) || 0,
        },
      };
    }

    const originLat = query.latitude!;
    const originLng = query.longitude!;
    const radiusKm = query.radius!;
    const radiusLocalOnly = Boolean(options?.radiusLocalOnly);
    const box = boundingBox(originLat, originLng, radiusKm);

    const geoWhere: Prisma.ServiceProviderWhereInput = radiusLocalOnly
      ? where
      : {
          ...where,
          latitude: { gte: box.minLat, lte: box.maxLat },
          longitude: { gte: box.minLng, lte: box.maxLng },
        };

    const candidates = await this.prisma.serviceProvider.findMany({
      where: geoWhere,
      select: {
        id: true,
        latitude: true,
        longitude: true,
        coverageFlag: true,
        name: true,
        city: true,
        approvalStatus: true,
        isActive: true,
        createdAt: true,
        updatedAt: true,
        sponsorPlanId: true,
        sponsoredUntil: true,
        state: { select: { name: true } },
        category: { select: { name: true } },
      },
    });

    const nowMs = Date.now();
    const tierRank = (planId: string | null | undefined) => {
      const code = (planId || '').toLowerCase();
      if (code === 'platinum') return 3;
      if (code === 'gold') return 2;
      if (code === 'silver') return 1;
      return 0;
    };

    const withDistance = candidates
      .map((row) => {
        const exempt =
          radiusLocalOnly &&
          (row.coverageFlag === CoverageFlag.NATIONAL ||
            row.coverageFlag === CoverageFlag.STATE);
        const sponsored =
          row.sponsoredUntil != null &&
          row.sponsoredUntil.getTime() >= nowMs &&
          Boolean(row.sponsorPlanId);
        if (row.latitude == null || row.longitude == null) {
          if (!exempt) return null;
          return {
            row,
            distanceKm: null as number | null,
            sponsored,
            tier: sponsored ? tierRank(row.sponsorPlanId) : 0,
          };
        }
        const distanceKm = haversineKm(
          originLat,
          originLng,
          row.latitude,
          row.longitude,
        );
        if (!exempt && distanceKm > radiusKm) return null;
        return {
          row,
          distanceKm,
          sponsored,
          tier: sponsored ? tierRank(row.sponsorPlanId) : 0,
        };
      })
      .filter((item): item is NonNullable<typeof item> => item != null);

    withDistance.sort((a, b) => {
      if (preferSponsored) {
        if (a.sponsored !== b.sponsored) return a.sponsored ? -1 : 1;
        if (a.tier !== b.tier) return b.tier - a.tier;
      }

      if (sortBy === 'name' || sortBy === 'city') {
        const av = String(a.row[sortBy] || '');
        const bv = String(b.row[sortBy] || '');
        const cmp = av.localeCompare(bv);
        return sortOrder === 'asc' ? cmp : -cmp;
      }
      if (sortBy === 'approvalStatus') {
        const cmp = a.row.approvalStatus.localeCompare(b.row.approvalStatus);
        return sortOrder === 'asc' ? cmp : -cmp;
      }
      if (sortBy === 'isActive') {
        const cmp = Number(a.row.isActive) - Number(b.row.isActive);
        return sortOrder === 'asc' ? cmp : -cmp;
      }
      if (sortBy === 'state') {
        const cmp = (a.row.state?.name || '').localeCompare(
          b.row.state?.name || '',
        );
        return sortOrder === 'asc' ? cmp : -cmp;
      }
      if (sortBy === 'category') {
        const cmp = (a.row.category?.name || '').localeCompare(
          b.row.category?.name || '',
        );
        return sortOrder === 'asc' ? cmp : -cmp;
      }
      if (sortBy === 'createdAt' || sortBy === 'updatedAt') {
        const av = a.row[sortBy].getTime();
        const bv = b.row[sortBy].getTime();
        return sortOrder === 'asc' ? av - bv : bv - av;
      }
      const ad = a.distanceKm;
      const bd = b.distanceKm;
      if (ad == null && bd == null) return 0;
      if (ad == null) return 1;
      if (bd == null) return -1;
      return sortOrder === 'asc' ? ad - bd : bd - ad;
    });

    const total = withDistance.length;
    const pageItems = withDistance.slice(skip, skip + limit);
    const pageIds = pageItems.map((item) => item.row.id);
    const distanceById = new Map(
      pageItems
        .filter((item) => item.distanceKm != null)
        .map((item) => [item.row.id, item.distanceKm as number]),
    );

    const rows = pageIds.length
      ? await this.prisma.serviceProvider.findMany({
          where: { id: { in: pageIds } },
          include: providerListInclude,
        })
      : [];
    const order = new Map(pageIds.map((id, index) => [id, index]));
    rows.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));

    return {
      items: rows.map((row) => {
        const distance = distanceById.get(row.id);
        return this.sanitize(
          row,
          distance == null ? undefined : Math.round(distance * 100) / 100,
          { hidePrivateNotes: true },
        );
      }),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit) || 0,
      },
    };
  }

  async findAll(currentUser: AuthUser, query: ListServiceProvidersQueryDto) {
    const scopedStateIds = resolveScopedStateIds(currentUser, query.stateId);
    const providerAdminUserId =
      currentUser.role === RoleName.SERVICE_PROVIDER_ADMIN
        ? currentUser.id
        : undefined;
    // Admin column sort must win. Sponsorship boost is for public discovery only.
    return this.runSearch(query, {
      scopedStateIds,
      providerAdminUserId,
      matchRelatedUsers: true,
      preferSponsored: false,
    });
  }

  /** Mobile/public discovery: approved + active only */
  async searchPublic(query: ListServiceProvidersQueryDto) {
    if (
      (query.latitude != null ||
        query.longitude != null ||
        query.radius != null) &&
      (query.latitude == null ||
        query.longitude == null ||
        query.radius == null)
    ) {
      throw new BadRequestException(
        'latitude, longitude, and radius are all required for nearby search',
      );
    }
    return this.runSearch(query, {
      forceApprovedActive: true,
      preferSponsored: true,
      radiusLocalOnly: true,
    });
  }

  async findOne(id: string, currentUser: AuthUser) {
    const provider = await this.getScopedOrThrow(id, currentUser);
    return this.sanitize(provider);
  }

  async findOnePublic(id: string) {
    const provider = await this.prisma.serviceProvider.findFirst({
      where: {
        id,
        approvalStatus: ProviderApprovalStatus.APPROVED,
        isActive: true,
      },
      include: providerInclude,
    });
    if (!provider) throw new NotFoundException('Service provider not found');
    return this.sanitize(provider, undefined, { hidePrivateNotes: true });
  }

  async create(dto: CreateServiceProviderDto, currentUser: AuthUser) {
    const stateId = resolveScopedStateId(currentUser, dto.stateId);
    if (!stateId) throw new BadRequestException('stateId is required');
    assertStateAccess(currentUser, stateId);

    const state = await this.prisma.state.findUnique({
      where: { id: stateId },
    });
    if (!state) throw new BadRequestException('State not found');

    await this.assertCategoryLinks(
      dto.categoryId,
      this.normalizeSubcategoryIds(dto),
    );

    const subcategoryIds = this.normalizeSubcategoryIds(dto);
    const primarySubcategoryId = subcategoryIds[0] ?? null;
    const bizIds = this.normalizeBusinessIds(dto);
    const hasBizIds = Boolean(
      bizIds.mcaId ||
      bizIds.din ||
      bizIds.gstin ||
      bizIds.nmcId ||
      bizIds.panId,
    );

    const approvalStatus =
      dto.approvalStatus ??
      (currentUser.role === RoleName.ADMIN ||
      currentUser.role === RoleName.STATE_ADMIN
        ? ProviderApprovalStatus.APPROVED
        : ProviderApprovalStatus.PENDING_APPROVAL);

    const provider = await this.prisma.serviceProvider.create({
      data: {
        name: dto.name.trim(),
        categoryId: dto.categoryId,
        subcategoryId: primarySubcategoryId,
        description: dto.description,
        phone: dto.phone,
        landline: dto.landline,
        email: dto.email,
        website: dto.website,
        address: dto.address,
        city: dto.city,
        stateId,
        ...this.providerCoverage({
          coverageFlag: dto.coverageFlag,
          coverageStateId: dto.coverageStateId,
          coverageCity: dto.coverageCity,
          stateId,
          city: dto.city,
        }),
        latitude: dto.latitude,
        longitude: dto.longitude,
        googlePlaceId: dto.googlePlaceId,
        about: dto.about,
        services: dto.services,
        coverPhotoUrl: dto.coverPhotoUrl,
        gallery: dto.gallery || [],
        isActive: dto.isActive ?? true,
        creatorAssociated: dto.creatorAssociated ?? true,
        approvalStatus,
        mcaId: bizIds.mcaId ?? null,
        din: bizIds.din ?? null,
        gstin: bizIds.gstin ?? null,
        nmcId: bizIds.nmcId ?? null,
        panId: bizIds.panId ?? null,
        businessVerificationStatus: hasBizIds
          ? BusinessVerificationStatus.IN_PROGRESS
          : BusinessVerificationStatus.NOT_INITIATED,
        verificationSubmittedAt: hasBizIds ? new Date() : undefined,
        createdById: currentUser.id,
        approvedById:
          approvalStatus === ProviderApprovalStatus.APPROVED
            ? currentUser.id
            : undefined,
        approvedAt:
          approvalStatus === ProviderApprovalStatus.APPROVED
            ? new Date()
            : undefined,
      },
      include: providerInclude,
    });

    await this.syncProviderSubcategories(provider.id, subcategoryIds);
    const refreshed = await this.prisma.serviceProvider.findUniqueOrThrow({
      where: { id: provider.id },
      include: providerInclude,
    });
    if (
      refreshed.approvalStatus === ProviderApprovalStatus.APPROVED &&
      refreshed.isActive
    ) {
      void this.notifyNearbyCategoryUsers(refreshed);
    }
    return this.sanitize(refreshed);
  }

  async update(
    id: string,
    dto: UpdateServiceProviderDto,
    currentUser: AuthUser,
  ) {
    const existing = await this.getScopedOrThrow(id, currentUser);

    if (currentUser.role === RoleName.SERVICE_PROVIDER_ADMIN) {
      if (dto.stateId !== undefined && dto.stateId !== existing.stateId) {
        throw new ForbiddenException(
          'Service provider admins cannot change state',
        );
      }
      if (dto.isActive !== undefined) {
        throw new ForbiddenException(
          'Service provider admins cannot change active status',
        );
      }
    }

    const nextCategoryId = dto.categoryId ?? existing.categoryId;
    const subcategoryTouched =
      dto.subcategoryIds !== undefined || dto.subcategoryId !== undefined;
    const nextSubcategoryIds = subcategoryTouched
      ? this.normalizeSubcategoryIds(dto)
      : existing.subcategories.map((l) => l.subcategoryId);
    await this.assertCategoryLinks(nextCategoryId, nextSubcategoryIds);

    let nextStateId = existing.stateId;
    if (dto.stateId) {
      assertStateAccess(currentUser, dto.stateId);
      const state = await this.prisma.state.findUnique({
        where: { id: dto.stateId },
      });
      if (!state) throw new BadRequestException('State not found');
      nextStateId = dto.stateId;
    }

    const primarySubcategoryId = subcategoryTouched
      ? (nextSubcategoryIds[0] ?? null)
      : undefined;

    const bizIds = this.normalizeBusinessIds(dto);
    const coverageTouched =
      dto.coverageFlag !== undefined ||
      dto.coverageStateId !== undefined ||
      dto.coverageCity !== undefined;

    const provider = await this.prisma.serviceProvider.update({
      where: { id },
      data: {
        name: dto.name?.trim(),
        categoryId: dto.categoryId,
        subcategoryId: primarySubcategoryId,
        description: dto.description,
        phone: dto.phone,
        landline: dto.landline,
        email: dto.email,
        website: dto.website,
        address: dto.address,
        city: dto.city,
        stateId: nextStateId,
        ...(coverageTouched
          ? this.providerCoverage({
              coverageFlag: dto.coverageFlag || existing.coverageFlag,
              coverageStateId:
                dto.coverageStateId === undefined
                  ? existing.coverageStateId
                  : dto.coverageStateId,
              coverageCity:
                dto.coverageCity === undefined
                  ? existing.coverageCity
                  : dto.coverageCity,
              stateId: nextStateId,
              city: dto.city === undefined ? existing.city : dto.city,
            })
          : {}),
        latitude: dto.latitude === undefined ? undefined : dto.latitude,
        longitude: dto.longitude === undefined ? undefined : dto.longitude,
        googlePlaceId:
          dto.googlePlaceId === undefined ? undefined : dto.googlePlaceId,
        about: dto.about,
        services: dto.services,
        coverPhotoUrl:
          dto.coverPhotoUrl === undefined ? undefined : dto.coverPhotoUrl,
        gallery: dto.gallery,
        isActive: dto.isActive,
        creatorAssociated: dto.creatorAssociated,
        ...this.businessVerificationPatch(bizIds, {
          businessVerificationStatus: existing.businessVerificationStatus,
          mcaId: existing.mcaId,
          din: existing.din,
          gstin: existing.gstin,
          nmcId: existing.nmcId,
          panId: existing.panId,
        }),
      },
      include: providerInclude,
    });

    if (subcategoryTouched) {
      await this.syncProviderSubcategories(id, nextSubcategoryIds);
    }

    const refreshed = await this.prisma.serviceProvider.findUniqueOrThrow({
      where: { id: provider.id },
      include: providerInclude,
    });
    return this.sanitize(refreshed);
  }

  async remove(id: string, currentUser: AuthUser) {
    await this.getScopedOrThrow(id, currentUser);
    await this.prisma.serviceProvider.delete({ where: { id } });
    return { id, deleted: true };
  }

  async approve(id: string, currentUser: AuthUser) {
    const existing = await this.getScopedOrThrow(id, currentUser);
    const claimAccepted = Boolean(
      existing.claimUserId && existing.creatorAssociated === false,
    );
    const provider = await this.prisma.serviceProvider.update({
      where: { id },
      data: {
        approvalStatus: ProviderApprovalStatus.APPROVED,
        approvedById: currentUser.id,
        approvedAt: new Date(),
        rejectedReason: null,
        isActive: true,
        // Listing approval is independent of business-ID verification.
        ...(claimAccepted
          ? {
              creatorAssociated: true,
              createdById: existing.claimUserId,
            }
          : {}),
      },
      include: providerInclude,
    });

    if (claimAccepted && existing.claimUserId) {
      await this.associateClaimant(id, existing.claimUserId);
    } else if (existing.creatorAssociated !== false && existing.createdById) {
      await this.associateClaimant(id, existing.createdById);
    }

    const recipientIds = [
      existing.createdById,
      existing.claimUserId,
      ...existing.admins.map((admin) => admin.userId),
    ].filter((uid): uid is string => Boolean(uid));
    void this.push.notifyApproval(
      recipientIds,
      'Service provider approved',
      `"${provider.name}" is now live on Divyaang Disha.`,
      { providerId: id },
      `/provider/${id}`,
    );

    if (existing.approvalStatus !== ProviderApprovalStatus.APPROVED) {
      void this.notifyNearbyCategoryUsers(provider);
    }

    return this.sanitize(provider);
  }

  /**
   * Tell app users whose profile categories match this listing, and whose
   * saved radius covers its location, that a provider was added nearby.
   */
  private async notifyNearbyCategoryUsers(provider: {
    id: string;
    name: string;
    categoryId: string;
    latitude: number | null;
    longitude: number | null;
    isActive: boolean;
    approvalStatus: ProviderApprovalStatus;
    createdById: string | null;
    category?: { name: string } | null;
    subcategories?: { subcategory: { categoryId: string } }[];
  }) {
    if (
      provider.approvalStatus !== ProviderApprovalStatus.APPROVED ||
      !provider.isActive ||
      provider.latitude == null ||
      provider.longitude == null
    ) {
      return;
    }

    const categoryIds = [
      ...new Set(
        [
          provider.categoryId,
          ...(provider.subcategories || []).map(
            (link) => link.subcategory.categoryId,
          ),
        ].filter(Boolean),
      ),
    ];
    if (!categoryIds.length) return;

    try {
      const box = boundingBox(provider.latitude, provider.longitude, 100);
      const users = await this.prisma.user.findMany({
        where: {
          isActive: true,
          latitude: { gte: box.minLat, lte: box.maxLat },
          longitude: { gte: box.minLng, lte: box.maxLng },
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
            {
              disabilityCategories: {
                some: { categoryId: { in: categoryIds } },
              },
            },
            {
              disabilities: {
                some: { subcategory: { categoryId: { in: categoryIds } } },
              },
            },
          ],
        },
        select: { id: true, latitude: true, longitude: true, km: true },
      });

      const recipientIds = users
        .filter((user) => {
          if (user.id === provider.createdById) return false;
          if (user.latitude == null || user.longitude == null) return false;
          const radiusKm = user.km != null && user.km > 0 ? user.km : 1;
          return isWithinRadius(
            user.latitude,
            user.longitude,
            provider.latitude,
            provider.longitude,
            radiusKm,
          );
        })
        .map((user) => user.id);

      if (!recipientIds.length) return;

      const categoryName = provider.category?.name?.trim();
      const body = categoryName
        ? `"${provider.name}" (${categoryName}) has been added near your location and matches your category.`
        : `"${provider.name}" has been added near your location and matches your category.`;

      await this.push.notifyApproval(
        recipientIds,
        'Service provider added near you',
        body,
        { providerId: provider.id },
        `/provider/${provider.id}`,
      );
    } catch (error) {
      this.logger.error(
        `Nearby provider notify failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** Link a claimant as the primary manager and, for end users, the provider-admin role. */
  private async associateClaimant(providerId: string, claimUserId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: claimUserId },
      include: { role: true },
    });
    if (user?.role.name === RoleName.END_USER) {
      const spaRole = await this.prisma.role.findUnique({
        where: { name: RoleName.SERVICE_PROVIDER_ADMIN },
      });
      if (spaRole) {
        await this.prisma.user.update({
          where: { id: claimUserId },
          data: { roleId: spaRole.id },
        });
      }
    }

    await this.prisma.serviceProviderAdmin.updateMany({
      where: { serviceProviderId: providerId, userId: { not: claimUserId } },
      data: { isPrimary: false },
    });
    await this.prisma.serviceProviderAdmin.upsert({
      where: {
        serviceProviderId_userId: {
          serviceProviderId: providerId,
          userId: claimUserId,
        },
      },
      create: {
        serviceProviderId: providerId,
        userId: claimUserId,
        isPrimary: true,
      },
      update: { isPrimary: true },
    });
  }

  /** Mark business IDs as verified (separate from listing approval). */
  async verifyBusiness(id: string, currentUser: AuthUser) {
    const existing = await this.getScopedOrThrow(id, currentUser);
    const hasBusinessIds = Boolean(
      existing.mcaId ||
        existing.din ||
        existing.gstin ||
        existing.nmcId ||
        existing.panId,
    );
    if (!hasBusinessIds) {
      throw new BadRequestException(
        'Business details (MCA / DIN / GSTIN / NMC / PAN) are required to verify',
      );
    }
    if (
      existing.businessVerificationStatus === BusinessVerificationStatus.VERIFIED
    ) {
      throw new BadRequestException('Business is already verified');
    }

    const claimAccepted = Boolean(
      existing.claimUserId && existing.creatorAssociated === false,
    );
    const provider = await this.prisma.serviceProvider.update({
      where: { id },
      data: {
        businessVerificationStatus: BusinessVerificationStatus.VERIFIED,
        verificationNote: null,
        ...(claimAccepted
          ? {
              creatorAssociated: true,
              createdById: existing.claimUserId,
            }
          : {}),
      },
      include: providerInclude,
    });

    if (claimAccepted && existing.claimUserId) {
      await this.associateClaimant(id, existing.claimUserId);
    } else if (existing.creatorAssociated !== false && existing.createdById) {
      await this.associateClaimant(id, existing.createdById);
    }

    const recipientIds = [
      existing.createdById,
      existing.claimUserId,
      ...existing.admins.map((admin) => admin.userId),
    ].filter((uid): uid is string => Boolean(uid));
    void this.push.notifyApproval(
      recipientIds,
      claimAccepted ? 'Business claim approved' : 'Business verified',
      claimAccepted
        ? `"${provider.name}" is verified. You can now manage this business.`
        : `"${provider.name}" business details were verified.`,
      { providerId: id },
      `/provider/${id}`,
    );

    return this.sanitize(provider);
  }

  async reject(id: string, reason: string, currentUser: AuthUser) {
    const existing = await this.getScopedOrThrow(id, currentUser);
    const note = reason.trim();
    const provider = await this.prisma.serviceProvider.update({
      where: { id },
      data: {
        approvalStatus: ProviderApprovalStatus.REJECTED,
        rejectedReason: note,
        approvedById: currentUser.id,
        approvedAt: new Date(),
        isActive: false,
        ...(existing.businessVerificationStatus ===
          BusinessVerificationStatus.IN_PROGRESS ||
        existing.businessVerificationStatus ===
          BusinessVerificationStatus.VERIFIED
          ? {
              businessVerificationStatus: BusinessVerificationStatus.REJECTED,
              verificationNote: note,
            }
          : {}),
      },
      include: providerInclude,
    });
    return this.sanitize(provider);
  }

  async rejectBusinessVerification(
    id: string,
    reason: string,
    currentUser: AuthUser,
  ) {
    const existing = await this.getScopedOrThrow(id, currentUser);
    if (
      existing.businessVerificationStatus !==
        BusinessVerificationStatus.IN_PROGRESS &&
      existing.businessVerificationStatus !==
        BusinessVerificationStatus.VERIFIED
    ) {
      throw new BadRequestException(
        'No business verification submission to reject',
      );
    }
    const provider = await this.prisma.serviceProvider.update({
      where: { id },
      data: {
        businessVerificationStatus: BusinessVerificationStatus.REJECTED,
        verificationNote: reason.trim(),
        claimUserId: null,
      },
      include: providerInclude,
    });
    return this.sanitize(provider);
  }

  async listAdmins(id: string, currentUser: AuthUser) {
    const provider = await this.getScopedOrThrow(id, currentUser);
    return this.sanitize(provider).admins;
  }

  async assignAdmin(
    id: string,
    dto: AssignProviderAdminDto,
    currentUser: AuthUser,
  ) {
    const provider = await this.getScopedOrThrow(id, currentUser);
    if (provider.approvalStatus !== ProviderApprovalStatus.APPROVED) {
      throw new BadRequestException(
        'Cannot assign an admin to a service provider that is not approved',
      );
    }

    const user = await this.prisma.user.findUnique({
      where: { id: dto.userId },
      include: { role: true },
    });
    if (!user) throw new NotFoundException('User not found');
    if (!user.isActive)
      throw new BadRequestException('Cannot assign an inactive user');

    const spaRole = await this.prisma.role.findUnique({
      where: { name: RoleName.SERVICE_PROVIDER_ADMIN },
    });
    if (!spaRole)
      throw new BadRequestException(
        'SERVICE_PROVIDER_ADMIN role is not configured',
      );

    if (user.role.name !== RoleName.SERVICE_PROVIDER_ADMIN) {
      await this.prisma.user.update({
        where: { id: user.id },
        data: { roleId: spaRole.id },
      });
    }

    if (dto.isPrimary) {
      await this.prisma.serviceProviderAdmin.updateMany({
        where: { serviceProviderId: id },
        data: { isPrimary: false },
      });
    }

    try {
      await this.prisma.serviceProviderAdmin.create({
        data: {
          serviceProviderId: id,
          userId: dto.userId,
          isPrimary: dto.isPrimary ?? false,
        },
      });
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        throw new ConflictException(
          'User is already an admin of this provider',
        );
      }
      throw err;
    }

    return this.listAdmins(id, currentUser);
  }

  async removeAdmin(id: string, userId: string, currentUser: AuthUser) {
    await this.getScopedOrThrow(id, currentUser);
    const assignment = await this.prisma.serviceProviderAdmin.findUnique({
      where: {
        serviceProviderId_userId: {
          serviceProviderId: id,
          userId,
        },
      },
    });
    if (!assignment)
      throw new NotFoundException('Provider admin assignment not found');

    await this.prisma.serviceProviderAdmin.delete({
      where: { id: assignment.id },
    });
    return { serviceProviderId: id, userId, deleted: true };
  }

  /** Providers the user created or is assigned to administer. */
  listForUser(userId: string) {
    return this.prisma.serviceProvider
      .findMany({
        where: {
          OR: [{ createdById: userId }, { admins: { some: { userId } } }],
        },
        include: providerInclude,
        orderBy: [
          { sponsoredUntil: { sort: 'desc', nulls: 'last' } },
          { createdAt: 'desc' },
        ],
      })
      .then((rows) => rows.map((row) => this.sanitize(row)));
  }

  private async assertUserOwnsProvider(userId: string, providerId: string) {
    const provider = await this.prisma.serviceProvider.findFirst({
      where: {
        id: providerId,
        OR: [{ createdById: userId }, { admins: { some: { userId } } }],
      },
      include: providerInclude,
    });
    if (!provider) throw new NotFoundException('Service provider not found');
    return provider;
  }

  async findOneForUser(userId: string, id: string) {
    const provider = await this.assertUserOwnsProvider(userId, id);
    return this.sanitize(provider);
  }

  async listEnquiriesForUser(userId: string, providerId: string) {
    const provider = await this.assertUserOwnsProvider(userId, providerId);
    if (provider.creatorAssociated === false) return [];
    const rows = await this.prisma.enquiry.findMany({
      where: { providerId },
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
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      email: row.email,
      phone: row.phone,
      message: row.message,
      date: row.date,
      status: row.status,
      createdBy: row.createdBy,
      createdAt: row.createdAt,
    }));
  }

  private async resolveStateIdForUser(
    userId: string,
    stateId?: string,
    locationLabel?: string,
    city?: string,
  ) {
    if (stateId) {
      const state = await this.prisma.state.findFirst({
        where: { id: stateId, isActive: true },
      });
      if (!state) throw new BadRequestException('State not found');
      return state.id;
    }

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { stateId: true },
    });
    if (user?.stateId) return user.stateId;

    const haystack = `${locationLabel || ''} ${city || ''}`.toLowerCase();
    if (haystack.trim()) {
      const states = await this.prisma.state.findMany({
        where: { isActive: true },
        select: { id: true, name: true, code: true },
      });
      const match = states.find(
        (s) =>
          haystack.includes(s.name.toLowerCase()) ||
          (s.code && haystack.includes(s.code.toLowerCase())),
      );
      if (match) return match.id;
    }

    throw new BadRequestException(
      'Could not determine state. Update your profile state or include a clear state in the location.',
    );
  }

  private isPrivilegedCreator(role?: string | null) {
    return role === RoleName.ADMIN || role === RoleName.STATE_ADMIN;
  }

  async createForUser(
    userId: string,
    data: {
      name: string;
      categoryId: string;
      subcategoryId?: string;
      subcategoryIds?: string[];
      description?: string;
      phone?: string;
      landline?: string;
      email?: string;
      address?: string;
      city?: string;
      stateId?: string;
      coverageFlag?: string | null;
      coverageStateId?: string | null;
      coverageCity?: string | null;
      latitude?: number;
      longitude?: number;
      googlePlaceId?: string;
      about?: string;
      services?: string;
      coverPhotoUrl?: string;
      gallery?: string[];
      locationLabel?: string;
      associated?: boolean;
    },
    creatorRole?: string | null,
  ) {
    const subcategoryIds = this.normalizeSubcategoryIds(data);
    await this.assertCategoryLinks(data.categoryId, subcategoryIds);
    const resolvedStateId = await this.resolveStateIdForUser(
      userId,
      data.stateId,
      data.locationLabel,
      data.city,
    );

    const autoApprove = this.isPrivilegedCreator(creatorRole);
    const approvalStatus = autoApprove
      ? ProviderApprovalStatus.APPROVED
      : ProviderApprovalStatus.PENDING_APPROVAL;

    const provider = await this.prisma.serviceProvider.create({
      data: {
        name: data.name.trim(),
        categoryId: data.categoryId,
        subcategoryId: subcategoryIds[0] ?? null,
        description: data.description?.trim() || null,
        phone: data.phone?.trim() || null,
        landline: data.landline?.trim() || null,
        email: data.email?.trim().toLowerCase() || null,
        address: data.address?.trim() || null,
        city: data.city?.trim() || null,
        stateId: resolvedStateId,
        ...(resolvedStateId
          ? this.providerCoverage({
              coverageFlag: data.coverageFlag,
              coverageStateId: data.coverageStateId,
              coverageCity: data.coverageCity,
              stateId: resolvedStateId,
              city: data.city,
            })
          : {}),
        latitude: data.latitude,
        longitude: data.longitude,
        googlePlaceId: data.googlePlaceId?.trim() || null,
        about: data.about?.trim() || null,
        services: data.services?.trim() || null,
        coverPhotoUrl: data.coverPhotoUrl?.trim() || null,
        gallery: data.gallery || [],
        isActive: true,
        approvalStatus,
        createdById: userId,
        creatorAssociated: data.associated !== false,
        approvedById: autoApprove ? userId : undefined,
        approvedAt: autoApprove ? new Date() : undefined,
      },
      include: providerInclude,
    });

    await this.syncProviderSubcategories(provider.id, subcategoryIds);
    const refreshed = await this.prisma.serviceProvider.findUniqueOrThrow({
      where: { id: provider.id },
      include: providerInclude,
    });
    if (
      refreshed.approvalStatus === ProviderApprovalStatus.APPROVED &&
      refreshed.isActive
    ) {
      void this.notifyNearbyCategoryUsers(refreshed);
    }
    return this.sanitize(refreshed);
  }

  async updateForUser(
    userId: string,
    id: string,
    data: {
      name?: string;
      categoryId?: string;
      subcategoryId?: string | null;
      subcategoryIds?: string[];
      description?: string;
      phone?: string;
      landline?: string;
      email?: string;
      address?: string;
      city?: string;
      stateId?: string;
      coverageFlag?: string | null;
      coverageStateId?: string | null;
      coverageCity?: string | null;
      latitude?: number;
      longitude?: number;
      googlePlaceId?: string;
      about?: string;
      services?: string;
      coverPhotoUrl?: string | null;
      gallery?: string[];
      locationLabel?: string;
      isActive?: boolean;
    },
    creatorRole?: string | null,
  ) {
    const existing = await this.assertUserOwnsProvider(userId, id);

    const contentKeys = [
      'name',
      'categoryId',
      'subcategoryId',
      'subcategoryIds',
      'description',
      'phone',
      'landline',
      'email',
      'address',
      'city',
      'stateId',
      'coverageFlag',
      'coverageStateId',
      'coverageCity',
      'latitude',
      'longitude',
      'googlePlaceId',
      'about',
      'services',
      'coverPhotoUrl',
      'gallery',
      'locationLabel',
    ] as const;
    const contentChanged = contentKeys.some((key) => data[key] !== undefined);
    const onlyActiveToggle = data.isActive !== undefined && !contentChanged;

    if (onlyActiveToggle) {
      const provider = await this.prisma.serviceProvider.update({
        where: { id },
        data: { isActive: Boolean(data.isActive) },
        include: providerInclude,
      });
      return this.sanitize(provider);
    }

    const nextCategoryId = data.categoryId ?? existing.categoryId;
    const subcategoryTouched =
      data.subcategoryIds !== undefined || data.subcategoryId !== undefined;
    const nextSubcategoryIds = subcategoryTouched
      ? this.normalizeSubcategoryIds(data)
      : existing.subcategories.map((l) => l.subcategoryId);
    await this.assertCategoryLinks(nextCategoryId, nextSubcategoryIds);

    let nextStateId = existing.stateId;
    if (
      data.stateId !== undefined ||
      data.locationLabel !== undefined ||
      data.city !== undefined
    ) {
      nextStateId = await this.resolveStateIdForUser(
        userId,
        data.stateId || existing.stateId,
        data.locationLabel,
        data.city,
      );
    }

    const provider = await this.prisma.serviceProvider.update({
      where: { id },
      data: {
        ...(data.name !== undefined && { name: data.name.trim() }),
        ...(data.categoryId !== undefined && { categoryId: data.categoryId }),
        ...(subcategoryTouched && {
          subcategoryId: nextSubcategoryIds[0] ?? null,
        }),
        ...(data.description !== undefined && {
          description: data.description.trim() || null,
        }),
        ...(data.phone !== undefined && { phone: data.phone.trim() || null }),
        ...(data.landline !== undefined && {
          landline: data.landline.trim() || null,
        }),
        ...(data.email !== undefined && {
          email: data.email.trim().toLowerCase() || null,
        }),
        ...(data.address !== undefined && {
          address: data.address.trim() || null,
        }),
        ...(data.city !== undefined && { city: data.city.trim() || null }),
        stateId: nextStateId,
        ...(data.coverageFlag !== undefined ||
        data.coverageStateId !== undefined ||
        data.coverageCity !== undefined
          ? this.providerCoverage({
              coverageFlag: data.coverageFlag || existing.coverageFlag,
              coverageStateId:
                data.coverageStateId === undefined
                  ? existing.coverageStateId
                  : data.coverageStateId,
              coverageCity:
                data.coverageCity === undefined
                  ? existing.coverageCity
                  : data.coverageCity,
              stateId: nextStateId,
              city: data.city === undefined ? existing.city : data.city,
            })
          : {}),
        ...(data.latitude !== undefined && { latitude: data.latitude }),
        ...(data.longitude !== undefined && { longitude: data.longitude }),
        ...(data.googlePlaceId !== undefined && {
          googlePlaceId: data.googlePlaceId.trim() || null,
        }),
        ...(data.about !== undefined && { about: data.about.trim() || null }),
        ...(data.services !== undefined && {
          services: data.services.trim() || null,
        }),
        ...(data.coverPhotoUrl !== undefined && {
          coverPhotoUrl: data.coverPhotoUrl?.trim() || null,
        }),
        ...(data.gallery !== undefined && { gallery: data.gallery }),
        // Keep listing approval across edits so approved providers stay live.
        // Privileged creators stay/get approved; rejected listings re-enter review.
        ...(this.isPrivilegedCreator(creatorRole)
          ? {
              approvalStatus: ProviderApprovalStatus.APPROVED,
              approvedById: userId,
              approvedAt: new Date(),
              rejectedReason: null,
            }
          : existing.approvalStatus === ProviderApprovalStatus.REJECTED
            ? {
                approvalStatus: ProviderApprovalStatus.PENDING_APPROVAL,
                approvedById: null,
                approvedAt: null,
                rejectedReason: null,
              }
            : {}),
        ...(data.isActive !== undefined && { isActive: Boolean(data.isActive) }),
      },
      include: providerInclude,
    });

    if (subcategoryTouched) {
      await this.syncProviderSubcategories(id, nextSubcategoryIds);
    }

    const refreshed = await this.prisma.serviceProvider.findUniqueOrThrow({
      where: { id: provider.id },
      include: providerInclude,
    });
    return this.sanitize(refreshed);
  }

  async removeForUser(userId: string, id: string) {
    await this.assertUserOwnsProvider(userId, id);
    await this.prisma.serviceProvider.delete({ where: { id } });
    return { id, deleted: true };
  }

  async submitBusinessVerificationForUser(
    userId: string,
    id: string,
    data: {
      mcaId?: string;
      din?: string;
      gstin?: string;
      nmcId?: string;
      panId?: string;
    },
  ) {
    const existing = await this.assertUserOwnsProvider(userId, id);
    if (
      existing.businessVerificationStatus ===
      BusinessVerificationStatus.VERIFIED
    ) {
      throw new BadRequestException('Business is already verified');
    }

    const mcaId = data.mcaId?.trim().toUpperCase() || null;
    const din = data.din?.trim().toUpperCase() || null;
    const gstin = data.gstin?.trim().toUpperCase() || null;
    const nmcId = data.nmcId?.trim().toUpperCase() || null;
    const panId = data.panId?.trim().toUpperCase() || null;

    if (!mcaId && !din && !gstin && !nmcId && !panId) {
      throw new BadRequestException(
        'Provide at least one of MCA ID, DIN, GSTIN, NMC ID, or PAN',
      );
    }

    if (
      gstin &&
      !/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/.test(gstin)
    ) {
      throw new BadRequestException('Invalid GSTIN format');
    }
    if (panId && !/^[A-Z]{5}[0-9]{4}[A-Z]{1}$/.test(panId)) {
      throw new BadRequestException('Invalid PAN format');
    }

    const provider = await this.prisma.serviceProvider.update({
      where: { id },
      data: {
        mcaId,
        din,
        gstin,
        nmcId,
        panId,
        creatorAssociated: true,
        businessVerificationStatus: BusinessVerificationStatus.IN_PROGRESS,
        verificationSubmittedAt: new Date(),
        verificationNote: null,
        // Do not change listing approval — biz verification is a separate review.
      },
      include: providerInclude,
    });

    return this.sanitize(provider);
  }

  /** Ask to manage a business that is not associated with anyone. */
  async claimForUser(
    userId: string,
    id: string,
    data: {
      mcaId?: string;
      din?: string;
      gstin?: string;
      nmcId?: string;
      panId?: string;
    },
  ) {
    const existing = await this.prisma.serviceProvider.findUnique({
      where: { id },
    });
    if (!existing) throw new NotFoundException('Service provider not found');
    if (existing.creatorAssociated !== false) {
      throw new BadRequestException(
        'This business is already associated with someone',
      );
    }
    if (
      existing.businessVerificationStatus ===
      BusinessVerificationStatus.VERIFIED
    ) {
      throw new BadRequestException('Business is already verified');
    }
    if (
      existing.businessVerificationStatus ===
        BusinessVerificationStatus.IN_PROGRESS &&
      existing.claimUserId &&
      existing.claimUserId !== userId
    ) {
      throw new ConflictException(
        'Someone has already submitted a claim for this business',
      );
    }

    const mcaId = data.mcaId?.trim().toUpperCase() || null;
    const din = data.din?.trim().toUpperCase() || null;
    const gstin = data.gstin?.trim().toUpperCase() || null;
    const nmcId = data.nmcId?.trim().toUpperCase() || null;
    const panId = data.panId?.trim().toUpperCase() || null;

    if (!mcaId && !din && !gstin && !nmcId && !panId) {
      throw new BadRequestException(
        'Provide at least one of MCA ID, DIN, GSTIN, NMC ID, or PAN',
      );
    }
    if (
      gstin &&
      !/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/.test(gstin)
    ) {
      throw new BadRequestException('Invalid GSTIN format');
    }
    if (panId && !/^[A-Z]{5}[0-9]{4}[A-Z]{1}$/.test(panId)) {
      throw new BadRequestException('Invalid PAN format');
    }

    const provider = await this.prisma.serviceProvider.update({
      where: { id },
      data: {
        mcaId,
        din,
        gstin,
        nmcId,
        panId,
        claimUserId: userId,
        businessVerificationStatus: BusinessVerificationStatus.IN_PROGRESS,
        verificationSubmittedAt: new Date(),
        verificationNote: null,
      },
      include: providerInclude,
    });
    return this.sanitize(provider);
  }
}
