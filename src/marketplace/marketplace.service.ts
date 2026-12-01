import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  CoverageFlag,
  MarketplaceItemCondition,
  MarketplaceSaleStatus,
  Prisma,
  RoleName,
} from '@prisma/client';
import {
  productCoverageVisibilityWhere,
  sanitizeCoverage,
} from '../common/coverage';
import { productChatCapability } from '../common/utils/chat-capability';
import { boundingBox, haversineKm } from '../common/utils/geo';
import { PrismaService } from '../prisma/prisma.service';
import { PushService } from '../push/push.service';

const adminProductInclude = {
  createdBy: { select: { id: true, name: true, email: true } },
  approvedBy: { select: { id: true, name: true, email: true } },
  coverageState: { select: { id: true, name: true } },
} as const;

const publicProductInclude = {
  state: { select: { id: true, name: true } },
  coverageState: { select: { id: true, name: true } },
  createdBy: {
    select: {
      id: true,
      name: true,
      email: true,
      isActive: true,
      role: { select: { name: true } },
    },
  },
} as const;

export type MarketplaceListQuery = {
  search?: string;
  listingIntent?: string;
  condition?: string;
  minPrice?: number;
  maxPrice?: number;
  latitude?: number;
  longitude?: number;
  radius?: number;
  page?: number;
  limit?: number;
  isActive?: boolean;
  approvalStatus?: 'PENDING' | 'APPROVED' | 'REJECTED';
  saleStatus?: MarketplaceSaleStatus;
  /** Viewer's state. Used only to match product visibility, not the listing's own state. */
  stateId?: string;
  /** Viewer's city. Used only to match local product visibility. */
  city?: string;
  /** Optional extra filter: only this coverage flag. */
  coverageFlag?: string;
};

type MarketplaceWriteInput = {
  name?: string;
  actualPrice?: string | null;
  offerPrice?: string | null;
  phone?: string | null;
  listingIntent?: string;
  condition?: string | null;
  quantity?: number;
  sellerName?: string | null;
  description?: string | null;
  address?: string | null;
  color?: string | null;
  brand?: string | null;
  features?: string | null;
  location?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  gallery?: string[];
  isActive?: boolean;
  stateId?: string | null;
  approvalStatus?: 'PENDING' | 'APPROVED' | 'REJECTED';
  adminFlag?: 'READ' | 'ACTIVE' | 'DELETE';
  saleStatus?: MarketplaceSaleStatus;
  coverageFlag?: string | null;
  coverageStateId?: string | null;
  coverageCity?: string | null;
};

function normalizeCondition(
  value?: string | null,
): MarketplaceItemCondition | null | undefined {
  if (value === null) return null;
  if (!value?.trim()) return undefined;
  const key = value.trim().toUpperCase();
  if (key === 'NEW' || key === 'USED' || key === 'FREE') {
    return key;
  }
  return undefined;
}

function parseOfferPriceValue(price?: string | null): number | null {
  if (!price?.trim()) return null;
  const cleaned = price.replace(/[^0-9.]/g, '');
  if (!cleaned) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function applySoldFromQuantity(
  quantity: number,
  current?: { saleStatus?: MarketplaceSaleStatus; soldAt?: Date | null },
): Partial<{
  quantity: number;
  saleStatus: MarketplaceSaleStatus;
  soldAt: Date | null;
}> {
  if (quantity > 0) {
    return { quantity };
  }
  return {
    quantity: 0,
    saleStatus: MarketplaceSaleStatus.SOLD,
    soldAt: current?.soldAt ?? new Date(),
  };
}

@Injectable()
export class MarketplaceService {
  constructor(
    private prisma: PrismaService,
    private push: PushService,
  ) {}

  private buildPriceGeoWhere(
    query: MarketplaceListQuery,
    opts?: { /** Public browse: radius only constrains LOCAL listings. */
      radiusLocalOnly?: boolean },
  ): Prisma.MarketplaceProductWhereInput {
    const where: Prisma.MarketplaceProductWhereInput = {};
    const condition = normalizeCondition(query.condition);
    if (condition) where.condition = condition;

    // Prefer SQL on offerPriceValue when bounds are set (older nulls still excluded).
    if (query.minPrice != null || query.maxPrice != null) {
      const priceFilter: Prisma.FloatNullableFilter = { not: null };
      if (query.minPrice != null) priceFilter.gte = query.minPrice;
      if (query.maxPrice != null) priceFilter.lte = query.maxPrice;
      where.offerPriceValue = priceFilter;
    }

    // Geo bounding box here; haversine refines afterward.
    const hasGeo =
      query.latitude != null &&
      query.longitude != null &&
      query.radius != null &&
      query.radius > 0;
    if (hasGeo) {
      const box = boundingBox(query.latitude!, query.longitude!, query.radius!);
      const inBox: Prisma.MarketplaceProductWhereInput = {
        latitude: { gte: box.minLat, lte: box.maxLat, not: null },
        longitude: { gte: box.minLng, lte: box.maxLng, not: null },
      };
      if (opts?.radiusLocalOnly) {
        // Nationwide / statewide stay visible regardless of seller distance.
        where.OR = [
          { coverageFlag: CoverageFlag.NATIONAL },
          { coverageFlag: CoverageFlag.STATE },
          { coverageFlag: CoverageFlag.LOCAL, ...inBox },
        ];
      } else {
        Object.assign(where, inBox);
      }
    }
    return where;
  }

  private applyPriceFilter<
    T extends { offerPrice?: string | null; offerPriceValue?: number | null },
  >(rows: T[], query: MarketplaceListQuery): T[] {
    if (query.minPrice == null && query.maxPrice == null) return rows;
    return rows.filter((row) => {
      const value =
        row.offerPriceValue != null && Number.isFinite(row.offerPriceValue)
          ? row.offerPriceValue
          : parseOfferPriceValue(row.offerPrice);
      if (value == null) return false;
      if (query.minPrice != null && value < query.minPrice) return false;
      if (query.maxPrice != null && value > query.maxPrice) return false;
      return true;
    });
  }

  private async applyHaversineFilter<
    T extends {
      id: string;
      latitude: number | null;
      longitude: number | null;
      coverageFlag?: CoverageFlag | string | null;
    },
  >(
    rows: T[],
    query: MarketplaceListQuery,
    opts?: { radiusLocalOnly?: boolean },
  ): Promise<(T & { distanceKm?: number })[]> {
    const hasGeo =
      query.latitude != null &&
      query.longitude != null &&
      query.radius != null &&
      query.radius > 0;
    if (!hasGeo) return rows;
    const originLat = query.latitude!;
    const originLng = query.longitude!;
    const radiusKm = query.radius!;
    const localOnly = Boolean(opts?.radiusLocalOnly);

    const mapped = rows.map((row) => {
      const flag = String(row.coverageFlag || '').toUpperCase();
      const exemptFromRadius =
        localOnly &&
        (flag === CoverageFlag.NATIONAL || flag === CoverageFlag.STATE);

      if (row.latitude == null || row.longitude == null) {
        // Nationwide / statewide without seller coords still show; local needs coords.
        return exemptFromRadius ? { ...row } : null;
      }
      const distanceKm = haversineKm(
        originLat,
        originLng,
        row.latitude,
        row.longitude,
      );
      if (!exemptFromRadius && distanceKm > radiusKm) return null;
      return { ...row, distanceKm: Math.round(distanceKm * 100) / 100 };
    });

    return mapped
      .filter((row): row is T & { distanceKm?: number } => row != null)
      .sort((a, b) => {
        const da = a.distanceKm;
        const db = b.distanceKm;
        if (da == null && db == null) return 0;
        if (da == null) return -1;
        if (db == null) return 1;
        return da - db;
      });
  }

  /** Pin products from users with an active Get Featured sponsorship. */
  private async rankSponsoredCreatorsFirst<
    T extends {
      createdById?: string | null;
      distanceKm?: number;
      createdAt?: Date;
    },
  >(
    rows: T[],
  ): Promise<
    (T & { isSponsored?: boolean; sponsorPlanId?: string | null })[]
  > {
    if (!rows.length) return rows;
    const userIds = [
      ...new Set(
        rows
          .map((row) => row.createdById)
          .filter((id): id is string => Boolean(id)),
      ),
    ];
    if (!userIds.length) {
      return rows.map((row) => ({
        ...row,
        isSponsored: false,
        sponsorPlanId: null,
      }));
    }

    const now = new Date();
    const sponsoredProviders = await this.prisma.serviceProvider.findMany({
      where: {
        sponsoredUntil: { gte: now },
        sponsorPlanId: { not: null },
        OR: [
          { createdById: { in: userIds } },
          { claimUserId: { in: userIds } },
          { admins: { some: { userId: { in: userIds } } } },
        ],
      },
      select: {
        createdById: true,
        claimUserId: true,
        sponsorPlanId: true,
        admins: { select: { userId: true } },
      },
    });

    const tierRank = (planId: string | null | undefined) => {
      const code = (planId || '').toLowerCase();
      if (code === 'platinum') return 3;
      if (code === 'gold') return 2;
      if (code === 'silver') return 1;
      return 0;
    };
    const planForTier = (tier: number) =>
      tier >= 3 ? 'platinum' : tier === 2 ? 'gold' : tier === 1 ? 'silver' : null;

    const bestTierByUser = new Map<string, number>();
    const bump = (userId: string | null | undefined, planId: string | null) => {
      if (!userId) return;
      const tier = tierRank(planId);
      const prev = bestTierByUser.get(userId) ?? 0;
      if (tier > prev) bestTierByUser.set(userId, tier);
    };
    for (const provider of sponsoredProviders) {
      bump(provider.createdById, provider.sponsorPlanId);
      bump(provider.claimUserId, provider.sponsorPlanId);
      for (const admin of provider.admins) {
        bump(admin.userId, provider.sponsorPlanId);
      }
    }

    return rows
      .map((row, index) => {
        const tier = row.createdById
          ? bestTierByUser.get(row.createdById) ?? 0
          : 0;
        return { row, index, tier };
      })
      .sort((a, b) => {
        if (a.tier !== b.tier) return b.tier - a.tier;
        const da = a.row.distanceKm;
        const db = b.row.distanceKm;
        if (da != null && db != null && da !== db) return da - db;
        return a.index - b.index;
      })
      .map(({ row, tier }) => ({
        ...row,
        isSponsored: tier > 0,
        sponsorPlanId: planForTier(tier),
      }));
  }

  async listAdmin(query: MarketplaceListQuery = {}) {
    const where: Prisma.MarketplaceProductWhereInput = {
      deletedAt: null,
      adminFlag: { not: 'DELETE' },
      ...this.buildPriceGeoWhere(query),
    };
    const intent = query.listingIntent?.trim().toLowerCase();
    if (intent === 'buy' || intent === 'sell') {
      where.listingIntent = intent;
    }
    if (query.isActive != null) {
      where.isActive = query.isActive;
    }
    if (query.approvalStatus) {
      where.approvalStatus = query.approvalStatus;
    }
    if (query.saleStatus) {
      where.saleStatus = query.saleStatus;
    }
    const coverage = query.coverageFlag?.trim().toUpperCase();
    if (coverage === 'NATIONAL' || coverage === 'STATE' || coverage === 'LOCAL') {
      where.coverageFlag = coverage as CoverageFlag;
    }
    if (query.search?.trim()) {
      const q = query.search.trim();
      where.OR = [
        { name: { contains: q, mode: 'insensitive' } },
        { sellerName: { contains: q, mode: 'insensitive' } },
        { phone: { contains: q, mode: 'insensitive' } },
        { brand: { contains: q, mode: 'insensitive' } },
        { color: { contains: q, mode: 'insensitive' } },
        { description: { contains: q, mode: 'insensitive' } },
        { createdBy: { name: { contains: q, mode: 'insensitive' } } },
      ];
    }

    const hasGeo =
      query.latitude != null &&
      query.longitude != null &&
      query.radius != null &&
      query.radius > 0;

    const page = query.page && query.page >= 1 ? query.page : 1;
    const take = Math.min(query.limit || 20, 100);
    const skip = (page - 1) * take;

    // Admin list stays in newest-first order. Sponsorship ranking is for the public sale list.
    if (!hasGeo) {
      const candidates = await this.prisma.marketplaceProduct.findMany({
        where,
        include: adminProductInclude,
        orderBy: { createdAt: 'desc' },
      });
      const items = candidates.slice(skip, skip + take);
      return {
        items,
        pagination: {
          page,
          limit: take,
          total: candidates.length,
          totalPages: Math.ceil(candidates.length / take) || 0,
        },
      };
    }

    // Geo path still needs candidate load + haversine, then page in memory.
    const candidates = await this.prisma.marketplaceProduct.findMany({
      where,
      include: adminProductInclude,
      orderBy: { createdAt: 'desc' },
    });
    const filtered = await this.applyHaversineFilter(candidates, query);
    const items = filtered.slice(skip, skip + take);
    return {
      items,
      pagination: {
        page,
        limit: take,
        total: filtered.length,
        totalPages: Math.ceil(filtered.length / take) || 0,
      },
    };
  }

  async findAdmin(id: string) {
    const product = await this.prisma.marketplaceProduct.findUnique({
      where: { id },
      include: adminProductInclude,
    });
    if (!product) throw new NotFoundException('Product not found');
    return product;
  }

  private buildCreateData(
    data: MarketplaceWriteInput,
    extras?: {
      createdById?: string;
      sellerName?: string | null;
      stateId?: string;
    },
  ): Prisma.MarketplaceProductCreateInput {
    const intent = (data.listingIntent || 'sell').toLowerCase();
    const quantity = data.quantity ?? 1;
    const sold = applySoldFromQuantity(quantity);
    const offerPrice = data.offerPrice ?? undefined;
    const saleStatus =
      sold.saleStatus ??
      (data.approvalStatus === 'APPROVED'
        ? MarketplaceSaleStatus.PENDING_SALE
        : MarketplaceSaleStatus.NEWLY_ADDED);

    return {
      name: (data.name || '').trim(),
      actualPrice: data.actualPrice ?? undefined,
      offerPrice,
      previousOfferPrice: undefined,
      offerPriceValue: parseOfferPriceValue(offerPrice),
      phone: data.phone ?? undefined,
      listingIntent: intent === 'buy' ? 'buy' : 'sell',
      condition: normalizeCondition(data.condition) ?? undefined,
      quantity: sold.quantity ?? quantity,
      saleStatus,
      soldAt: sold.soldAt ?? undefined,
      sellerName: extras?.sellerName ?? data.sellerName ?? undefined,
      description: data.description ?? undefined,
      address: data.address ?? undefined,
      color: data.color ?? undefined,
      brand: data.brand ?? undefined,
      features: data.features ?? undefined,
      location: data.location ?? undefined,
      latitude: data.latitude ?? undefined,
      longitude: data.longitude ?? undefined,
      gallery: data.gallery || [],
      isActive: data.isActive ?? true,
      approvalStatus: data.approvalStatus ?? 'PENDING',
      adminFlag: data.adminFlag ?? 'ACTIVE',
      ...(extras?.createdById
        ? { createdBy: { connect: { id: extras.createdById } } }
        : {}),
      ...(extras?.stateId || data.stateId
        ? { state: { connect: { id: (extras?.stateId || data.stateId)! } } }
        : {}),
    };
  }

  private async resolveCoverage(data: {
    coverageFlag?: string | null;
    coverageStateId?: string | null;
    coverageCity?: string | null;
  }) {
    let coverage;
    try {
      coverage = sanitizeCoverage(data);
    } catch (e) {
      throw new BadRequestException(
        e instanceof Error ? e.message : 'Invalid coverage',
      );
    }
    if (coverage.coverageStateId) {
      const state = await this.prisma.state.findUnique({
        where: { id: coverage.coverageStateId },
        select: { id: true },
      });
      if (!state) throw new BadRequestException('Select a valid state');
    }
    return coverage;
  }

  private coverageCreate(coverage: {
    coverageFlag: 'NATIONAL' | 'STATE' | 'LOCAL';
    coverageStateId: string | null;
    coverageCity: string | null;
  }): Pick<
    Prisma.MarketplaceProductCreateInput,
    'coverageFlag' | 'coverageCity' | 'coverageState'
  > {
    return {
      coverageFlag: coverage.coverageFlag,
      coverageCity: coverage.coverageCity,
      ...(coverage.coverageStateId
        ? { coverageState: { connect: { id: coverage.coverageStateId } } }
        : {}),
    };
  }

  private coverageUpdate(
    coverage: {
      coverageFlag: 'NATIONAL' | 'STATE' | 'LOCAL';
      coverageStateId: string | null;
      coverageCity: string | null;
    },
    existingStateId?: string | null,
  ): Prisma.MarketplaceProductUpdateInput {
    const next: Prisma.MarketplaceProductUpdateInput = {
      coverageFlag: coverage.coverageFlag,
      coverageCity: coverage.coverageCity,
    };
    if (coverage.coverageStateId) {
      next.coverageState = { connect: { id: coverage.coverageStateId } };
    } else if (existingStateId) {
      next.coverageState = { disconnect: true };
    }
    return next;
  }

  async createAdmin(
    data: MarketplaceWriteInput & { name: string },
    currentUser?: { id: string },
  ) {
    const coverage = await this.resolveCoverage(data);
    const approvalStatus = data.approvalStatus ?? 'APPROVED';
    return this.prisma.marketplaceProduct.create({
      data: {
        ...this.buildCreateData({
          ...data,
          approvalStatus,
        }),
        ...(currentUser?.id
          ? {
              approvedBy: { connect: { id: currentUser.id } },
              approvedAt: new Date(),
            }
          : {}),
        ...this.coverageCreate(coverage),
      },
      include: adminProductInclude,
    });
  }

  async updateAdmin(
    id: string,
    data: MarketplaceWriteInput,
    currentUser?: { id: string },
  ) {
    const existing = await this.findAdmin(id);
    const payload = this.buildUpdatePayload(existing, data);
    if (data.approvalStatus !== undefined) {
      if (currentUser?.id) {
        payload.approvedBy = { connect: { id: currentUser.id } };
      }
      payload.approvedAt = new Date();
    }
    if (
      data.coverageFlag !== undefined ||
      data.coverageStateId !== undefined ||
      data.coverageCity !== undefined
    ) {
      const coverage = await this.resolveCoverage({
        coverageFlag: data.coverageFlag ?? existing.coverageFlag,
        coverageStateId:
          data.coverageStateId !== undefined
            ? data.coverageStateId
            : existing.coverageStateId,
        coverageCity:
          data.coverageCity !== undefined
            ? data.coverageCity
            : existing.coverageCity,
      });
      Object.assign(payload, this.coverageUpdate(coverage, existing.coverageStateId));
    }
    const updated = await this.prisma.marketplaceProduct.update({
      where: { id },
      data: payload,
      include: adminProductInclude,
    });

    const becameApproved =
      data.approvalStatus === 'APPROVED' &&
      existing.approvalStatus !== 'APPROVED';
    if (becameApproved && existing.createdById) {
      void this.push.notifyApproval(
        [existing.createdById],
        'Sale listing approved',
        `"${updated.name}" is now approved and visible in Sale.`,
        { productId: id },
        `/product/${id}`,
      );
    }

    return updated;
  }

  private buildUpdatePayload(
    existing: {
      offerPrice: string | null;
      saleStatus: MarketplaceSaleStatus;
      soldAt: Date | null;
      quantity: number;
      approvalStatus: string;
    },
    data: MarketplaceWriteInput,
  ): Prisma.MarketplaceProductUpdateInput {
    const payload: Prisma.MarketplaceProductUpdateInput = {};

    if (typeof data.name === 'string') payload.name = data.name.trim();
    if (data.actualPrice !== undefined) payload.actualPrice = data.actualPrice;
    if (data.phone !== undefined) payload.phone = data.phone;
    if (data.sellerName !== undefined) payload.sellerName = data.sellerName;
    if (data.description !== undefined) payload.description = data.description;
    if (data.address !== undefined) payload.address = data.address;
    if (data.color !== undefined) payload.color = data.color;
    if (data.brand !== undefined) payload.brand = data.brand;
    if (data.features !== undefined) payload.features = data.features;
    if (data.location !== undefined) payload.location = data.location;
    if (data.latitude !== undefined) payload.latitude = data.latitude;
    if (data.longitude !== undefined) payload.longitude = data.longitude;
    if (data.gallery !== undefined) payload.gallery = data.gallery;
    if (data.isActive !== undefined) payload.isActive = data.isActive;
    if (data.stateId !== undefined) {
      payload.state = data.stateId
        ? { connect: { id: data.stateId } }
        : { disconnect: true };
    }
    if (typeof data.listingIntent === 'string') {
      const intent = data.listingIntent.toLowerCase();
      payload.listingIntent = intent === 'buy' ? 'buy' : 'sell';
    }
    if ('condition' in data) {
      payload.condition =
        data.condition == null || data.condition === ''
          ? null
          : (normalizeCondition(String(data.condition)) ?? null);
    }

    if (data.offerPrice !== undefined) {
      const next = data.offerPrice;
      const prev = existing.offerPrice;
      if (next != null && prev != null && next.trim() !== prev.trim()) {
        const nextN = parseOfferPriceValue(next);
        const prevN = parseOfferPriceValue(prev);
        if (nextN != null && prevN != null && prevN > nextN) {
          payload.previousOfferPrice = prev;
        }
      }
      payload.offerPrice = next;
      payload.offerPriceValue = parseOfferPriceValue(next);
    }

    if (data.quantity !== undefined) {
      const sold = applySoldFromQuantity(data.quantity, existing);
      payload.quantity = sold.quantity;
      if (sold.saleStatus) payload.saleStatus = sold.saleStatus;
      if (sold.soldAt !== undefined) payload.soldAt = sold.soldAt;
    }

    if (data.approvalStatus !== undefined) {
      payload.approvalStatus = data.approvalStatus;
      if (
        data.approvalStatus === 'APPROVED' &&
        existing.saleStatus !== MarketplaceSaleStatus.SOLD &&
        data.saleStatus !== MarketplaceSaleStatus.SOLD &&
        data.quantity === undefined
      ) {
        payload.saleStatus = MarketplaceSaleStatus.PENDING_SALE;
      }
    }

    if (data.saleStatus !== undefined) {
      payload.saleStatus = data.saleStatus;
      if (data.saleStatus === MarketplaceSaleStatus.SOLD) {
        payload.soldAt = existing.soldAt ?? new Date();
        payload.quantity = 0;
      } else {
        payload.soldAt = null;
        if (data.quantity === undefined && existing.quantity === 0) {
          payload.quantity = 1;
        }
      }
    }

    if (data.adminFlag === 'DELETE') {
      payload.adminFlag = 'DELETE';
      payload.deletedAt = new Date();
    } else if (data.adminFlag) {
      payload.adminFlag = data.adminFlag;
      payload.deletedAt = null;
    }

    return payload;
  }

  async removeAdmin(id: string) {
    const existing = await this.findAdmin(id);
    if (existing.saleStatus === MarketplaceSaleStatus.SOLD) {
      this.assertSoldRetention(RoleName.ADMIN, existing.soldAt);
    }
    return this.prisma.marketplaceProduct.update({
      where: { id },
      data: { adminFlag: 'DELETE', deletedAt: new Date(), isActive: false },
    });
  }

  async listPublic(query: MarketplaceListQuery = {}) {
    const normalized: MarketplaceListQuery = {
      ...query,
      minPrice:
        query.minPrice != null && Number.isFinite(Number(query.minPrice))
          ? Number(query.minPrice)
          : undefined,
      maxPrice:
        query.maxPrice != null && Number.isFinite(Number(query.maxPrice))
          ? Number(query.maxPrice)
          : undefined,
      latitude:
        query.latitude != null && Number.isFinite(Number(query.latitude))
          ? Number(query.latitude)
          : undefined,
      longitude:
        query.longitude != null && Number.isFinite(Number(query.longitude))
          ? Number(query.longitude)
          : undefined,
      radius:
        query.radius != null && Number.isFinite(Number(query.radius))
          ? Number(query.radius)
          : undefined,
    };

    if (
      (normalized.latitude != null ||
        normalized.longitude != null ||
        normalized.radius != null) &&
      (normalized.latitude == null ||
        normalized.longitude == null ||
        normalized.radius == null)
    ) {
      throw new BadRequestException(
        'latitude, longitude, and radius are all required for nearby search',
      );
    }
    if (
      normalized.radius != null &&
      (normalized.radius < 0.1 || normalized.radius > 100)
    ) {
      throw new BadRequestException('radius must be between 0.1 and 100 km');
    }

    const where: Prisma.MarketplaceProductWhereInput = {
      isActive: true,
      deletedAt: null,
      adminFlag: { not: 'DELETE' },
      approvalStatus: 'APPROVED',
      saleStatus: {
        in: [
          MarketplaceSaleStatus.NEWLY_ADDED,
          MarketplaceSaleStatus.PENDING_SALE,
        ],
      },
      // Radius applies to LOCAL only; NATIONAL / STATE stay country / state-wide.
      ...this.buildPriceGeoWhere(normalized, { radiusLocalOnly: true }),
    };

    const intent = normalized.listingIntent?.trim().toLowerCase();
    if (intent === 'buy' || intent === 'sell') {
      where.listingIntent = intent;
    }
    const coverage = normalized.coverageFlag?.trim().toUpperCase();
    if (coverage === 'NATIONAL' || coverage === 'STATE' || coverage === 'LOCAL') {
      where.coverageFlag = coverage as CoverageFlag;
    }

    const hasGeo =
      normalized.latitude != null &&
      normalized.longitude != null &&
      normalized.radius != null &&
      normalized.radius > 0;

    const coverageVisibility = productCoverageVisibilityWhere({
      stateId: normalized.stateId,
      // When geo radius search is active, coordinates already constrain distance.
      // Do not restrict LOCAL products by city text match so wide radius covers surrounding areas.
      city: hasGeo ? undefined : normalized.city,
    });
    if (hasGeo && Array.isArray(coverageVisibility.OR)) {
      coverageVisibility.OR.push({
        coverageFlag: CoverageFlag.LOCAL,
      });
    }

    const and: Prisma.MarketplaceProductWhereInput[] = [coverageVisibility];
    if (normalized.search?.trim()) {
      const q = normalized.search.trim();
      and.push({
        OR: [
          { name: { contains: q, mode: 'insensitive' } },
          { address: { contains: q, mode: 'insensitive' } },
          { brand: { contains: q, mode: 'insensitive' } },
          { description: { contains: q, mode: 'insensitive' } },
        ],
      });
    }
    where.AND = and;

    const rows = await this.prisma.marketplaceProduct.findMany({
      where,
      include: {
        state: { select: { id: true, name: true } },
        coverageState: { select: { id: true, name: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
    const priced = this.applyPriceFilter(rows, normalized);
    const withDistance = await this.applyHaversineFilter(priced, normalized, {
      radiusLocalOnly: true,
    });
    return this.rankSponsoredCreatorsFirst(withDistance);
  }

  private withChatCapability<
    T extends { createdBy?: Parameters<typeof productChatCapability>[0] },
  >(product: T) {
    const capability = productChatCapability(product.createdBy ?? null);
    return {
      ...product,
      chatEnabled: capability.chatEnabled,
      chatPeerId: capability.chatPeerId,
      enquiryOnlyReason: capability.enquiryOnlyReason,
    };
  }

  async findPublic(id: string) {
    const product = await this.prisma.marketplaceProduct.findFirst({
      where: {
        id,
        isActive: true,
        deletedAt: null,
        adminFlag: { not: 'DELETE' },
        approvalStatus: 'APPROVED',
      },
      include: publicProductInclude,
    });
    if (!product) throw new NotFoundException('Product not found');
    return this.withChatCapability(product);
  }

  listForUser(userId: string) {
    return this.prisma.marketplaceProduct.findMany({
      where: {
        createdById: userId,
        deletedAt: null,
        adminFlag: { not: 'DELETE' },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async findForUser(userId: string, id: string) {
    const product = await this.prisma.marketplaceProduct.findFirst({
      where: {
        id,
        createdById: userId,
        deletedAt: null,
        adminFlag: { not: 'DELETE' },
      },
    });
    if (!product) throw new NotFoundException('Product not found');
    return product;
  }

  private isPrivilegedCreator(role?: string | null) {
    return role === RoleName.ADMIN || role === RoleName.STATE_ADMIN;
  }

  async createForUser(
    userId: string,
    sellerName: string | null | undefined,
    data: MarketplaceWriteInput & { name: string },
    creatorRole?: string | null,
  ) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { stateId: true },
    });
    const approvalStatus = this.isPrivilegedCreator(creatorRole)
      ? 'APPROVED'
      : data.approvalStatus;
    const coverage = await this.resolveCoverage({
      coverageFlag: data.coverageFlag,
      coverageStateId: data.coverageStateId || user?.stateId,
      coverageCity: data.coverageCity,
    });
    return this.prisma.marketplaceProduct.create({
      data: {
        ...this.buildCreateData(
          { ...data, approvalStatus },
          {
            createdById: userId,
            sellerName: sellerName || undefined,
            stateId: data.stateId || user?.stateId || undefined,
          },
        ),
        ...this.coverageCreate(coverage),
      },
    });
  }

  async updateForUser(
    userId: string,
    id: string,
    data: MarketplaceWriteInput,
    creatorRole?: string | null,
  ) {
    const existing = await this.findForUser(userId, id);
    const contentKeys: (keyof MarketplaceWriteInput)[] = [
      'name',
      'actualPrice',
      'offerPrice',
      'phone',
      'sellerName',
      'description',
      'address',
      'color',
      'brand',
      'features',
      'location',
      'latitude',
      'longitude',
      'gallery',
      'stateId',
      'listingIntent',
      'condition',
      'quantity',
      'saleStatus',
      'coverageFlag',
      'coverageStateId',
      'coverageCity',
    ];
    const contentChanged = contentKeys.some((key) => data[key] !== undefined);
    if (data.isActive !== undefined && !contentChanged) {
      return this.prisma.marketplaceProduct.update({
        where: { id },
        data: { isActive: Boolean(data.isActive) },
      });
    }
    const payload = this.buildUpdatePayload(existing, {
      ...data,
      // Admin/state-admin edits stay (or become) approved.
      ...(this.isPrivilegedCreator(creatorRole) && contentChanged
        ? { approvalStatus: 'APPROVED' as const }
        : {}),
    });
    if (
      data.coverageFlag !== undefined ||
      data.coverageStateId !== undefined ||
      data.coverageCity !== undefined
    ) {
      const coverage = await this.resolveCoverage({
        coverageFlag: data.coverageFlag ?? existing.coverageFlag,
        coverageStateId:
          data.coverageStateId !== undefined
            ? data.coverageStateId
            : existing.coverageStateId,
        coverageCity:
          data.coverageCity !== undefined
            ? data.coverageCity
            : existing.coverageCity,
      });
      Object.assign(payload, this.coverageUpdate(coverage, existing.coverageStateId));
    }
    return this.prisma.marketplaceProduct.update({
      where: { id },
      data: payload,
    });
  }

  async markSoldForUser(userId: string, id: string) {
    await this.findForUser(userId, id);
    return this.prisma.marketplaceProduct.update({
      where: { id },
      data: {
        saleStatus: MarketplaceSaleStatus.SOLD,
        soldAt: new Date(),
        quantity: 0,
      },
    });
  }

  private assertSoldRetention(role: RoleName | string, soldAt: Date | null) {
    if (!soldAt) {
      throw new ForbiddenException(
        'Only sold items can be deleted after the retention period',
      );
    }
    const days = role === RoleName.END_USER ? 30 : 180;
    const elapsedMs = Date.now() - soldAt.getTime();
    const requiredMs = days * 24 * 60 * 60 * 1000;
    if (elapsedMs < requiredMs) {
      throw new ForbiddenException(
        `Sold items can be deleted only after ${days} days`,
      );
    }
  }

  async removeForUser(userId: string, id: string, role: RoleName | string) {
    const existing = await this.findForUser(userId, id);
    if (existing.saleStatus !== MarketplaceSaleStatus.SOLD) {
      // Allow deleting non-sold own drafts immediately via soft-delete
      return this.prisma.marketplaceProduct.update({
        where: { id },
        data: { adminFlag: 'DELETE', deletedAt: new Date(), isActive: false },
      });
    }
    this.assertSoldRetention(role, existing.soldAt);
    return this.prisma.marketplaceProduct.update({
      where: { id },
      data: { adminFlag: 'DELETE', deletedAt: new Date(), isActive: false },
    });
  }
}
