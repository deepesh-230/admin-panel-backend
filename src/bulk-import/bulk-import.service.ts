import {
  ForbiddenException,
  Injectable,
  BadRequestException,
} from '@nestjs/common';
import {
  CategoryType,
  CoverageFlag,
  Prisma,
  ProviderApprovalStatus,
  RoleName,
} from '@prisma/client';
import type { AuthUser } from '../common/decorators/current-user.decorator';
import {
  assertStateAccess,
  resolveScopedStateId,
} from '../common/utils/state-scope';
import { normalizeBusinessCode } from '../common/utils/business-code';
import { sanitizeCoverage } from '../common/coverage';
import { PlacesService } from '../places/places.service';
import { PrismaService } from '../prisma/prisma.service';
import type { BulkImportEntity, BulkImportResult } from './bulk-import.types';
import {
  isUuid,
  normalizeRow,
  parseBool,
  parseFloatSafe,
  parseIntSafe,
  pick,
  splitDelimited,
} from './bulk-import.utils';

const MAX_ROWS = 500;

const ENTITY_PERMISSION: Record<BulkImportEntity, string> = {
  categories: 'categories.write',
  subcategories: 'categories.write',
  keywords: 'categories.write',
  'service-providers': 'providers.write',
  'marketplace-products': 'marketplace.write',
  volunteers: 'volunteers.write',
  faqs: 'cms.write',
  blogs: 'cms.write',
  'job-alerts': 'cms.write',
  'useful-links': 'cms.write',
};

@Injectable()
export class BulkImportService {
  constructor(
    private prisma: PrismaService,
    private places: PlacesService,
  ) {}

  async import(
    entity: BulkImportEntity,
    rows: Record<string, string>[],
    dryRun: boolean,
    currentUser: AuthUser,
    context?: { categoryId?: string; subcategoryId?: string },
  ): Promise<BulkImportResult> {
    this.assertPermission(entity, currentUser);

    if (rows.length > MAX_ROWS) {
      throw new BadRequestException(`Maximum ${MAX_ROWS} rows per import`);
    }

    const result: BulkImportResult = {
      dryRun,
      total: rows.length,
      created: 0,
      skipped: 0,
      failed: 0,
      errors: [],
    };

    const categoryCache = new Map<string, string>();
    const subcategoryCache = new Map<string, string>();
    const stateCache = new Map<string, string>();
    const seen = new Set<string>();

    for (let i = 0; i < rows.length; i++) {
      const rowNum = i + 2; // header is row 1
      const row = normalizeRow(rows[i]);
      try {
        const outcome = await this.importRow(
          entity,
          row,
          dryRun,
          currentUser,
          context,
          categoryCache,
          subcategoryCache,
          stateCache,
          seen,
        );
        if (outcome === 'created') result.created += 1;
        else result.skipped += 1;
      } catch (err) {
        result.failed += 1;
        result.errors.push({
          row: rowNum,
          message: err instanceof Error ? err.message : 'Import failed',
          record: rows[i],
        });
      }
    }

    return result;
  }

  private assertPermission(entity: BulkImportEntity, user: AuthUser) {
    if (user.role === RoleName.ADMIN) return;
    const required = ENTITY_PERMISSION[entity];
    const perms: string[] = user.permissions || [];
    if (!perms.includes(required)) {
      throw new ForbiddenException(`Missing required permission: ${required}`);
    }
  }

  private async importRow(
    entity: BulkImportEntity,
    row: Record<string, string>,
    dryRun: boolean,
    user: AuthUser,
    context: { categoryId?: string; subcategoryId?: string } | undefined,
    categoryCache: Map<string, string>,
    subcategoryCache: Map<string, string>,
    stateCache: Map<string, string>,
    seen: Set<string>,
  ): Promise<'created' | 'skipped'> {
    switch (entity) {
      case 'categories':
        return this.importCategory(row, dryRun, seen);
      case 'subcategories':
        return this.importSubcategory(
          row,
          dryRun,
          context,
          categoryCache,
          seen,
        );
      case 'keywords':
        return this.importKeyword(
          row,
          dryRun,
          context,
          categoryCache,
          subcategoryCache,
          seen,
        );
      case 'service-providers':
        return this.importServiceProvider(
          row,
          dryRun,
          user,
          categoryCache,
          subcategoryCache,
          stateCache,
          seen,
        );
      case 'marketplace-products':
        return this.importMarketplaceProduct(
          row,
          dryRun,
          user,
          stateCache,
          seen,
        );
      case 'volunteers':
        return this.importVolunteer(row, dryRun, seen);
      case 'faqs':
        return this.importCms('faq', row, dryRun, seen, ['title'], (r) => ({
          title: pick(r, 'title', 'question'),
          slug: pick(r, 'slug') || undefined,
          description:
            pick(r, 'description', 'answer', 'shortdescription') || undefined,
          isActive: parseBool(pick(r, 'isactive', 'active'), true),
        }));
      case 'blogs':
        return this.importCms('blog', row, dryRun, seen, ['title'], (r) => {
          const images = splitDelimited(
            pick(r, 'images', 'gallery') ||
              pick(r, 'image', 'imageurl', 'image_url'),
          );
          const additionalLinks = splitDelimited(
            pick(r, 'additionallinks', 'additional_links', 'links'),
          );
          return {
            title: pick(r, 'title'),
            shortDescription:
              pick(r, 'shortdescription', 'short_description') || undefined,
            description: pick(r, 'description') || undefined,
            image:
              images[0] ||
              pick(r, 'image', 'imageurl', 'image_url') ||
              undefined,
            images,
            additionalLinks,
            isActive: parseBool(pick(r, 'isactive', 'active'), true),
          };
        });
      case 'job-alerts':
        return this.importCms('jobAlert', row, dryRun, seen, ['title'], (r) => {
          const postDate = pick(r, 'postdate', 'post_date') || undefined;
          const lastDate = pick(r, 'lastdate', 'last_date') || undefined;
          const startsAt = postDate ? new Date(postDate) : undefined;
          const endsAt = lastDate ? new Date(lastDate) : undefined;
          return {
            title: pick(r, 'title'),
            description: pick(r, 'description') || undefined,
            postDate,
            lastDate,
            startsAt:
              startsAt && !Number.isNaN(startsAt.getTime())
                ? startsAt
                : undefined,
            endsAt:
              endsAt && !Number.isNaN(endsAt.getTime()) ? endsAt : undefined,
            isActive: parseBool(pick(r, 'isactive', 'active'), true),
          };
        });
      case 'useful-links':
        return this.importCms(
          'usefulLink',
          row,
          dryRun,
          seen,
          ['title', 'url'],
          (r) => ({
            title: pick(r, 'title'),
            url: pick(r, 'url', 'link'),
            isActive: parseBool(pick(r, 'isactive', 'active'), true),
          }),
        );
      default:
        throw new BadRequestException(`Unsupported entity: ${entity}`);
    }
  }

  private async importCategory(
    row: Record<string, string>,
    dryRun: boolean,
    seen: Set<string>,
  ): Promise<'created' | 'skipped'> {
    const name = pick(row, 'name', 'cat_desc', 'category');
    if (!name) throw new BadRequestException('name is required');

    const codeRaw = pick(row, 'code', 'category_id', 'cat_custom');
    const code = codeRaw
      ? normalizeBusinessCode(codeRaw, { required: false, field: 'code' })
      : null;
    const identity = `category\u0000${name.trim().toLowerCase()}`;
    if (seen.has(identity)) return 'skipped';
    const existing = await this.prisma.category.findFirst({
      where: {
        OR: [
          { name: { equals: name, mode: 'insensitive' } },
          ...(code ? [{ code }] : []),
        ],
      },
    });
    if (existing) {
      seen.add(identity);
      if (!dryRun && code && existing.code !== code) {
        await this.prisma.category.update({
          where: { id: existing.id },
          data: { code },
        });
      }
      return 'skipped';
    }

    const typeRaw = pick(row, 'type').toUpperCase();
    const type =
      typeRaw === 'CARE' || typeRaw === 'HOME'
        ? CategoryType.CARE
        : CategoryType.SERVICE;

    if (dryRun) {
      seen.add(identity);
      return 'created';
    }

    await this.prisma.category.create({
      data: {
        name,
        code: code || undefined,
        description: pick(row, 'description') || undefined,
        type,
        sortOrder: parseIntSafe(pick(row, 'sortorder', 'sort_order')),
        isActive: parseBool(pick(row, 'isactive', 'active'), true),
      },
    });
    seen.add(identity);
    return 'created';
  }

  private async resolveCategoryId(
    row: Record<string, string>,
    contextCategoryId: string | undefined,
    cache: Map<string, string>,
  ): Promise<string> {
    const raw =
      pick(row, 'categoryid', 'category_id') ||
      pick(row, 'category') ||
      pick(row, 'cat_custom') ||
      contextCategoryId ||
      '';
    if (!raw) throw new BadRequestException('category is required');
    if (isUuid(raw)) return raw;

    const key = raw.toLowerCase();
    if (cache.has(key)) return cache.get(key)!;

    const category = await this.prisma.category.findFirst({
      where: {
        OR: [
          { name: { equals: raw, mode: 'insensitive' } },
          { code: { equals: raw, mode: 'insensitive' } },
        ],
      },
    });
    if (!category) throw new BadRequestException(`Category not found: ${raw}`);
    cache.set(key, category.id);
    return category.id;
  }

  private async resolveSubcategoryId(
    row: Record<string, string>,
    categoryId: string,
    contextSubcategoryId: string | undefined,
    cache: Map<string, string>,
  ): Promise<string | undefined> {
    const ids = await this.resolveSubcategoryIds(
      row,
      categoryId,
      contextSubcategoryId,
      cache,
    );
    return ids[0];
  }

  private async resolveSubcategoryIds(
    row: Record<string, string>,
    categoryId: string,
    contextSubcategoryId: string | undefined,
    cache: Map<string, string>,
  ): Promise<string[]> {
    const raw =
      pick(row, 'subcategoryid', 'subcategory_id') ||
      pick(row, 'subcategory') ||
      pick(row, 'subcat_custom') ||
      contextSubcategoryId ||
      '';
    const tokens = splitDelimited(raw);
    if (!tokens.length && contextSubcategoryId)
      tokens.push(contextSubcategoryId);
    if (!tokens.length) return [];

    const resolved: string[] = [];
    for (const token of tokens) {
      if (isUuid(token)) {
        const subcategory = await this.prisma.subcategory.findFirst({
          where: { id: token, categoryId },
        });
        if (!subcategory) {
          throw new BadRequestException(
            `Subcategory not found under category: ${token}`,
          );
        }
        resolved.push(subcategory.id);
        continue;
      }

      const key = `${categoryId}::${token.toLowerCase()}`;
      if (cache.has(key)) {
        resolved.push(cache.get(key)!);
        continue;
      }

      const subcategory = await this.prisma.subcategory.findFirst({
        where: {
          categoryId,
          OR: [
            { name: { equals: token, mode: 'insensitive' } },
            { code: { equals: token, mode: 'insensitive' } },
          ],
        },
      });
      if (!subcategory) {
        throw new BadRequestException(`Subcategory not found: ${token}`);
      }
      cache.set(key, subcategory.id);
      resolved.push(subcategory.id);
    }

    return [...new Set(resolved)];
  }

  private async resolveStateId(
    row: Record<string, string>,
    user: AuthUser,
    cache: Map<string, string>,
  ): Promise<string> {
    const raw = pick(row, 'stateid', 'state_id', 'state');
    const scoped = resolveScopedStateId(user, raw || undefined);
    if (!scoped) {
      throw new BadRequestException('state is required');
    }

    if (user.role === RoleName.STATE_ADMIN) {
      assertStateAccess(user, scoped);
      return scoped;
    }

    if (isUuid(scoped)) return scoped;

    const key = scoped.toLowerCase();
    if (cache.has(key)) return cache.get(key)!;

    const state = await this.prisma.state.findFirst({
      where: {
        OR: [
          { name: { equals: scoped, mode: 'insensitive' } },
          { code: { equals: scoped, mode: 'insensitive' } },
        ],
      },
    });
    if (!state) throw new BadRequestException(`State not found: ${scoped}`);
    cache.set(key, state.id);
    return state.id;
  }

  private async importSubcategory(
    row: Record<string, string>,
    dryRun: boolean,
    context: { categoryId?: string } | undefined,
    categoryCache: Map<string, string>,
    seen: Set<string>,
  ): Promise<'created' | 'skipped'> {
    const categoryId = await this.resolveCategoryId(
      row,
      context?.categoryId,
      categoryCache,
    );
    const name = pick(row, 'name', 'subcat_desc', 'subcategory');
    if (!name) throw new BadRequestException('name is required');

    const codeRaw = pick(row, 'code', 'subcategory_id', 'subcat_custom');
    const code = codeRaw
      ? normalizeBusinessCode(codeRaw, { required: false, field: 'code' })
      : null;
    const identity = `subcategory\u0000${categoryId}\u0000${name.trim().toLowerCase()}`;
    if (seen.has(identity)) return 'skipped';

    const existing = await this.prisma.subcategory.findFirst({
      where: {
        OR: [
          { categoryId, name: { equals: name, mode: 'insensitive' } },
          ...(code ? [{ code }] : []),
        ],
      },
    });
    if (existing) {
      seen.add(identity);
      if (!dryRun && code && existing.code !== code) {
        await this.prisma.subcategory.update({
          where: { id: existing.id },
          data: { code },
        });
      }
      return 'skipped';
    }

    if (dryRun) {
      seen.add(identity);
      return 'created';
    }

    await this.prisma.subcategory.create({
      data: {
        categoryId,
        name,
        code: code || undefined,
        description: pick(row, 'description') || undefined,
        sortOrder: parseIntSafe(pick(row, 'sortorder', 'sort_order')),
        isActive: parseBool(pick(row, 'isactive', 'active'), true),
      },
    });
    seen.add(identity);
    return 'created';
  }

  private async importKeyword(
    row: Record<string, string>,
    dryRun: boolean,
    context: { categoryId?: string; subcategoryId?: string } | undefined,
    categoryCache: Map<string, string>,
    subcategoryCache: Map<string, string>,
    seen: Set<string>,
  ): Promise<'created' | 'skipped'> {
    const categoryId = await this.resolveCategoryId(
      row,
      context?.categoryId,
      categoryCache,
    );
    const subcategoryId = await this.resolveSubcategoryId(
      row,
      categoryId,
      context?.subcategoryId,
      subcategoryCache,
    );
    if (!subcategoryId) {
      throw new BadRequestException('subcategory is required');
    }

    const term = pick(row, 'term', 'keyword');
    if (!term) throw new BadRequestException('term is required');
    const identity = `keyword\u0000${subcategoryId}\u0000${term.trim().toLowerCase()}`;
    if (seen.has(identity)) return 'skipped';

    const existing = await this.prisma.keyword.findFirst({
      where: {
        subcategoryId,
        term: { equals: term, mode: 'insensitive' },
      },
    });
    if (existing) {
      seen.add(identity);
      return 'skipped';
    }

    if (dryRun) {
      seen.add(identity);
      return 'created';
    }

    await this.prisma.keyword.create({
      data: {
        subcategoryId,
        term,
        isActive: parseBool(pick(row, 'isactive', 'active'), true),
      },
    });
    seen.add(identity);
    return 'created';
  }

  private async importServiceProvider(
    row: Record<string, string>,
    dryRun: boolean,
    user: AuthUser,
    categoryCache: Map<string, string>,
    subcategoryCache: Map<string, string>,
    stateCache: Map<string, string>,
    seen: Set<string>,
  ): Promise<'created' | 'skipped'> {
    const name = pick(row, 'name');
    if (!name) throw new BadRequestException('name is required');

    const categoryId = await this.resolveCategoryId(
      row,
      undefined,
      categoryCache,
    );
    const subcategoryIds = await this.resolveSubcategoryIds(
      row,
      categoryId,
      undefined,
      subcategoryCache,
    );
    const subcategoryId = subcategoryIds[0];
    const stateId = await this.resolveStateId(row, user, stateCache);

    const statusRaw = pick(
      row,
      'approvalstatus',
      'approval_status',
      'status',
    ).toUpperCase();
    let approvalStatus: ProviderApprovalStatus =
      ProviderApprovalStatus.APPROVED;
    if (statusRaw === 'PENDING' || statusRaw === 'PENDING_APPROVAL') {
      approvalStatus = ProviderApprovalStatus.PENDING_APPROVAL;
    } else if (statusRaw === 'REJECTED') {
      approvalStatus = ProviderApprovalStatus.REJECTED;
    }

    const address = pick(row, 'address') || undefined;
    const city = pick(row, 'city') || undefined;
    const identity = `provider\u0000${name.trim().toLowerCase()}\u0000${categoryId}\u0000${stateId}\u0000${(city || '').trim().toLowerCase()}`;
    if (seen.has(identity)) return 'skipped';

    // Same facility uploaded again must not create another row. Phone is not
    // part of the match: Excel often rewrites it as scientific notation.
    // Inactive listings still count. A provider removed with its owner's
    // account (turned off, email cleared) can be imported again.
    const existing = await this.prisma.serviceProvider.findFirst({
      where: {
        name: { equals: name, mode: 'insensitive' },
        categoryId,
        stateId,
        NOT: { isActive: false, email: null },
        ...(city
          ? { city: { equals: city, mode: 'insensitive' } }
          : { OR: [{ city: null }, { city: '' }] }),
      },
      select: { id: true },
    });
    if (existing) {
      seen.add(identity);
      return 'skipped';
    }

    if (dryRun) {
      seen.add(identity);
      return 'created';
    }
    let latitude = parseFloatSafe(pick(row, 'latitude', 'lat'));
    let longitude = parseFloatSafe(pick(row, 'longitude', 'lng', 'lon'));

    if (latitude == null || longitude == null) {
      const stateLabel = pick(row, 'state', 'statename', 'state_name');
      const geoQuery = [address, city, stateLabel, 'India']
        .filter(Boolean)
        .join(', ');
      if (geoQuery.length >= 3) {
        const geo = await this.places.geocode(geoQuery, {
          action: 'bulk_import',
        });
        if (geo) {
          latitude = latitude ?? geo.latitude;
          longitude = longitude ?? geo.longitude;
        }
      }
    }

    const provider = await this.prisma.serviceProvider.create({
      data: {
        name,
        categoryId,
        subcategoryId,
        stateId,
        description: pick(row, 'description') || undefined,
        phone: pick(row, 'phone') || undefined,
        landline:
          pick(
            row,
            'landline',
            'landline number',
            'landlinenumber',
            'landline_number',
          ) || undefined,
        email: pick(row, 'email') || undefined,
        website: pick(row, 'website') || undefined,
        address,
        city,
        latitude,
        longitude,
        googlePlaceId:
          pick(row, 'googleplaceid', 'google_place_id') || undefined,
        about: pick(row, 'about') || undefined,
        services: pick(row, 'services') || undefined,
        coverPhotoUrl:
          pick(row, 'coverphotourl', 'cover_photo_url', 'image') || undefined,
        isActive: parseBool(pick(row, 'isactive', 'active'), true),
        approvalStatus,
        createdById: user.id,
        approvedById:
          approvalStatus === ProviderApprovalStatus.APPROVED
            ? user.id
            : undefined,
        approvedAt:
          approvalStatus === ProviderApprovalStatus.APPROVED
            ? new Date()
            : undefined,
      },
    });

    if (subcategoryIds.length) {
      await this.prisma.serviceProviderSubcategory.createMany({
        data: subcategoryIds.map((id) => ({
          serviceProviderId: provider.id,
          subcategoryId: id,
        })),
        skipDuplicates: true,
      });
    }
    seen.add(identity);
    return 'created';
  }

  private async importMarketplaceProduct(
    row: Record<string, string>,
    dryRun: boolean,
    user: AuthUser,
    stateCache: Map<string, string>,
    seen: Set<string>,
  ): Promise<'created' | 'skipped'> {
    const name = pick(row, 'name', 'product');
    if (!name) throw new BadRequestException('name is required');

    const listingIntent = this.parseListingIntent(
      pick(row, 'listingintent', 'listing_intent', 'intent'),
    );
    const condition = this.parseProductCondition(pick(row, 'condition'));
    const sellerName =
      pick(row, 'sellername', 'seller_name', 'seller') || undefined;
    const address = pick(row, 'address') || undefined;
    const coverage = await this.productCoverage(row, user, stateCache);

    // Same live listing: name + buy/sell + seller + address.
    // A deleted listing does not count, so the file can be imported again.
    const identity = [
      'product',
      name,
      listingIntent,
      sellerName || '',
      address || '',
    ]
      .map((part) => part.trim().toLowerCase())
      .join('\u0000');
    if (seen.has(identity)) return 'skipped';

    const existing = await this.prisma.marketplaceProduct.findFirst({
      where: {
        deletedAt: null,
        adminFlag: { not: 'DELETE' },
        name: { equals: name, mode: 'insensitive' },
        listingIntent,
        AND: [
          sellerName
            ? { sellerName: { equals: sellerName, mode: 'insensitive' } }
            : { OR: [{ sellerName: null }, { sellerName: '' }] },
          address
            ? { address: { equals: address, mode: 'insensitive' } }
            : { OR: [{ address: null }, { address: '' }] },
        ],
      },
      select: { id: true },
    });
    if (existing) {
      seen.add(identity);
      return 'skipped';
    }

    if (dryRun) {
      seen.add(identity);
      return 'created';
    }

    await this.prisma.marketplaceProduct.create({
      data: {
        name,
        actualPrice:
          pick(row, 'actualprice', 'actual_price', 'mrp') || undefined,
        offerPrice:
          pick(row, 'offerprice', 'offer_price', 'price') || undefined,
        phone: pick(row, 'phone') || undefined,
        listingIntent,
        condition,
        sellerName,
        description: pick(row, 'description') || undefined,
        address,
        color: pick(row, 'color') || undefined,
        brand: pick(row, 'brand') || undefined,
        features: pick(row, 'features') || undefined,
        location: pick(row, 'location') || undefined,
        isActive: parseBool(pick(row, 'isactive', 'active'), true),
        coverageFlag: coverage.coverageFlag,
        coverageCity: coverage.coverageCity,
        ...(coverage.coverageStateId
          ? { coverageState: { connect: { id: coverage.coverageStateId } } }
          : {}),
      },
    });
    seen.add(identity);
    return 'created';
  }

  private parseListingIntent(raw: string): 'buy' | 'sell' {
    const value = raw.trim().toLowerCase().replace(/[_-]+/g, ' ');
    if (!value || value === 'sell' || value === 'want to sell') return 'sell';
    if (value === 'buy' || value === 'want to buy') return 'buy';
    throw new BadRequestException('listingIntent must be sell or buy');
  }

  private parseProductCondition(
    raw: string,
  ): 'NEW' | 'USED' | 'FREE' | undefined {
    const value = raw.trim().toUpperCase();
    if (!value) return undefined;
    if (value === 'NEW' || value === 'USED' || value === 'FREE') return value;
    throw new BadRequestException('condition must be NEW, USED, or FREE');
  }

  private async productCoverage(
    row: Record<string, string>,
    user: AuthUser,
    stateCache: Map<string, string>,
  ) {
    const raw = pick(
      row,
      'visibility',
      'coverage',
      'coverageflag',
      'coverage_flag',
    );
    const coverageFlag = this.parseProductVisibility(raw);
    const stateName = pick(
      row,
      'state',
      'coveragestate',
      'coverage_state',
    );
    const city = pick(row, 'city', 'coveragecity', 'coverage_city');
    let coverageStateId: string | null = null;
    if (coverageFlag !== CoverageFlag.NATIONAL) {
      if (!stateName) {
        throw new BadRequestException(
          'state is required for Statewide and Local visibility',
        );
      }
      coverageStateId = await this.lookupStateId(stateName, stateCache);
      if (user.role === RoleName.STATE_ADMIN) {
        assertStateAccess(user, coverageStateId);
      }
    }
    try {
      return sanitizeCoverage({
        coverageFlag,
        coverageStateId,
        coverageCity: city || null,
      });
    } catch (err) {
      throw new BadRequestException(
        err instanceof Error ? err.message : 'Invalid visibility',
      );
    }
  }

  private parseProductVisibility(raw: string): CoverageFlag {
    const value = raw.trim().toLowerCase();
    if (
      !value ||
      value === 'nationwide' ||
      value === 'national' ||
      value === 'red'
    ) {
      return CoverageFlag.NATIONAL;
    }
    if (value === 'statewide' || value === 'state' || value === 'orange') {
      return CoverageFlag.STATE;
    }
    if (value === 'local' || value === 'green') {
      return CoverageFlag.LOCAL;
    }
    throw new BadRequestException(
      'visibility must be Nationwide, Statewide, or Local',
    );
  }

  private async lookupStateId(
    nameOrId: string,
    cache: Map<string, string>,
  ): Promise<string> {
    if (isUuid(nameOrId)) return nameOrId;
    const key = nameOrId.toLowerCase();
    const cached = cache.get(key);
    if (cached) return cached;
    const state = await this.prisma.state.findFirst({
      where: {
        OR: [
          { name: { equals: nameOrId, mode: 'insensitive' } },
          { code: { equals: nameOrId, mode: 'insensitive' } },
        ],
      },
    });
    if (!state) throw new BadRequestException(`State not found: ${nameOrId}`);
    cache.set(key, state.id);
    return state.id;
  }

  private async importVolunteer(
    row: Record<string, string>,
    dryRun: boolean,
    seen: Set<string>,
  ): Promise<'created' | 'skipped'> {
    const name = pick(row, 'name');
    if (!name) throw new BadRequestException('name is required');

    const email = pick(row, 'email') || undefined;
    const location = pick(row, 'location') || undefined;
    const identity = `volunteer\u0000${name.trim().toLowerCase()}\u0000${(email || location || '').trim().toLowerCase()}`;
    if (seen.has(identity)) return 'skipped';
    const existing = await this.prisma.volunteer.findFirst({
      where: {
        name: { equals: name, mode: 'insensitive' },
        ...(email
          ? { email: { equals: email, mode: 'insensitive' } }
          : location
            ? { location: { equals: location, mode: 'insensitive' } }
            : {}),
      },
      select: { id: true },
    });
    if (existing) {
      seen.add(identity);
      return 'skipped';
    }

    if (dryRun) {
      seen.add(identity);
      return 'created';
    }

    await this.prisma.volunteer.create({
      data: {
        name,
        email,
        phone: pick(row, 'phone') || undefined,
        location,
        isActive: parseBool(pick(row, 'isactive', 'active'), true),
      },
    });
    seen.add(identity);
    return 'created';
  }

  private async importCms(
    model: 'faq' | 'blog' | 'jobAlert' | 'usefulLink',
    row: Record<string, string>,
    dryRun: boolean,
    seen: Set<string>,
    requiredFields: string[],
    build: (row: Record<string, string>) => Record<string, unknown>,
  ): Promise<'created' | 'skipped'> {
    for (const field of requiredFields) {
      if (!pick(row, field)) {
        throw new BadRequestException(`${field} is required`);
      }
    }

    const data = build(row);
    const identity = this.cmsIdentity(model, data);
    if (seen.has(identity)) return 'skipped';
    if (await this.cmsRowExists(model, data)) {
      seen.add(identity);
      return 'skipped';
    }

    if (dryRun) {
      seen.add(identity);
      return 'created';
    }

    switch (model) {
      case 'faq':
        await this.prisma.faq.create({ data: data as Prisma.FaqCreateInput });
        break;
      case 'blog':
        await this.prisma.blog.create({ data: data as Prisma.BlogCreateInput });
        break;
      case 'jobAlert':
        await this.prisma.jobAlert.create({
          data: data as Prisma.JobAlertCreateInput,
        });
        break;
      case 'usefulLink':
        await this.prisma.usefulLink.create({
          data: data as Prisma.UsefulLinkCreateInput,
        });
        break;
    }
    seen.add(identity);
    return 'created';
  }

  private cmsIdentity(
    model: 'faq' | 'blog' | 'jobAlert' | 'usefulLink',
    data: Record<string, unknown>,
  ): string {
    if (model === 'usefulLink') {
      return `useful-link\u0000${String(data.url || '').trim().toLowerCase()}`;
    }
    const title = String(data.title || '').trim().toLowerCase();
    if (model === 'jobAlert') {
      return `job-alert\u0000${title}\u0000${String(data.postDate || '').trim()}`;
    }
    return `${model}\u0000${title}`;
  }

  private async cmsRowExists(
    model: 'faq' | 'blog' | 'jobAlert' | 'usefulLink',
    data: Record<string, unknown>,
  ) {
    const title = String(data.title || '').trim();
    if (model === 'faq') {
      const row = await this.prisma.faq.findFirst({
        where: { title: { equals: title, mode: 'insensitive' } },
        select: { id: true },
      });
      return !!row;
    }
    if (model === 'blog') {
      const row = await this.prisma.blog.findFirst({
        where: { title: { equals: title, mode: 'insensitive' } },
        select: { id: true },
      });
      return !!row;
    }
    if (model === 'jobAlert') {
      const postDate = data.postDate ? String(data.postDate) : undefined;
      const row = await this.prisma.jobAlert.findFirst({
        where: {
          deletedAt: null,
          adminFlag: { not: 'DELETE' },
          title: { equals: title, mode: 'insensitive' },
          ...(postDate ? { postDate } : {}),
        },
        select: { id: true },
      });
      return !!row;
    }
    const url = String(data.url || '').trim();
    const row = await this.prisma.usefulLink.findFirst({
      where: { url: { equals: url, mode: 'insensitive' } },
      select: { id: true },
    });
    return !!row;
  }

  getTemplate(entity: BulkImportEntity): {
    columns: string[];
    sample: string[];
    samples: string[][];
  } {
    const templates: Record<
      BulkImportEntity,
      { columns: string[]; sample: string[] }
    > = {
      categories: {
        columns: [
          'name',
          'code',
          'description',
          'type',
          'sortOrder',
          'isActive',
        ],
        sample: [
          'Physiotherapy',
          'PHY',
          'Rehab services',
          'SERVICE',
          '0',
          'true',
        ],
      },
      subcategories: {
        columns: [
          'category',
          'name',
          'code',
          'description',
          'sortOrder',
          'isActive',
        ],
        sample: [
          'Physiotherapy',
          'Pediatric PT',
          'PHY_PED_PHY',
          '',
          '0',
          'true',
        ],
      },
      keywords: {
        columns: ['category', 'subcategory', 'term', 'isActive'],
        sample: ['Physiotherapy', 'Pediatric PT', 'child therapy', 'true'],
      },
      'service-providers': {
        columns: [
          'name',
          'category',
          'subcategory',
          'state',
          'city',
          'address',
          'phone',
          'landline',
          'email',
          'website',
          'description',
          'latitude',
          'longitude',
          'coverPhotoUrl',
          'isActive',
          'approvalStatus',
        ],
        sample: [
          'ABC Clinic',
          'Physiotherapy',
          'Pediatric PT, Geriatric PT',
          'Maharashtra',
          'Mumbai',
          '123 Main St',
          '9876543210',
          '02212345678',
          'info@abc.com',
          'https://abc.com',
          'Full-service clinic',
          '19.076',
          '72.877',
          '',
          'true',
          'APPROVED',
        ],
      },
      'marketplace-products': {
        columns: [
          'name',
          'actualPrice',
          'offerPrice',
          'phone',
          'listingIntent',
          'condition',
          'sellerName',
          'description',
          'address',
          'brand',
          'visibility',
          'state',
          'city',
          'isActive',
        ],
        sample: [
          'Wheelchair',
          '15000',
          '12000',
          '9876543210',
          'sell',
          'USED',
          'John Doe',
          'Lightweight wheelchair',
          'Pune',
          'XYZ',
          'Statewide',
          'Maharashtra',
          '',
          'true',
        ],
      },
      volunteers: {
        columns: ['name', 'email', 'phone', 'location', 'isActive'],
        sample: ['Jane Doe', 'jane@example.com', '9876543210', 'Delhi', 'true'],
      },
      faqs: {
        columns: ['title', 'slug', 'description', 'isActive'],
        sample: [
          'Is the app free to use?',
          'is-the-app-free-to-use',
          '<p>Yes. <strong>Divyaang Disha</strong> is free.</p>',
          'true',
        ],
      },
      blogs: {
        columns: [
          'title',
          'shortDescription',
          'description',
          'image',
          'images',
          'additionalLinks',
          'isActive',
        ],
        sample: [
          'Awareness day',
          'Short summary',
          '<p>Full article with <a href="https://example.com">a link</a>.</p>',
          '',
          'https://example.com/a.jpg|https://example.com/b.jpg',
          'https://example.gov.in|https://example.org/help',
          'true',
        ],
      },
      'job-alerts': {
        columns: ['title', 'description', 'postDate', 'lastDate', 'isActive'],
        sample: [
          'Hiring therapist',
          'Full-time role',
          '2026-01-01',
          '2026-02-01',
          'true',
        ],
      },
      'useful-links': {
        columns: ['title', 'url', 'isActive'],
        sample: ['Government portal', 'https://example.gov.in', 'true'],
      },
    };
    const base = templates[entity];
    const samples = TEMPLATE_SAMPLES[entity] ?? [base.sample];
    return { columns: base.columns, sample: samples[0], samples };
  }
}

const TEMPLATE_SAMPLES: Partial<Record<BulkImportEntity, string[][]>> = {
  'marketplace-products': [
    [
      'Dummy Import Nationwide Wheelchair',
      '15000',
      '12000',
      '9876543210',
      'sell',
      'USED',
      'Ravi Kumar',
      'Lightweight folding wheelchair in working condition',
      '12 MG Road, Pune, Maharashtra',
      'Karma',
      'Nationwide',
      '',
      '',
      'true',
    ],
    [
      'Dummy Import Statewide Walking Stick',
      '800',
      '650',
      '9876543211',
      'sell',
      'NEW',
      'Anita Shah',
      'Adjustable aluminium walking stick',
      '45 Station Road, Ahmedabad, Gujarat',
      'Ottobock',
      'Statewide',
      'Gujarat',
      '',
      'true',
    ],
    [
      'Dummy Import Local Crutches',
      '2000',
      '1500',
      '9876543212',
      'buy',
      'USED',
      'Meera Nair',
      'Looking for a pair of underarm crutches',
      '8 Beach Road, Chennai, Tamil Nadu',
      '',
      'Local',
      'Tamil Nadu',
      'Chennai',
      'true',
    ],
    [
      'Dummy Import Statewide Hearing Aid',
      '25000',
      '18000',
      '9876543213',
      'sell',
      'FREE',
      'Suresh Patel',
      'Donating a used behind-the-ear hearing aid',
      '22 Civil Lines, Jaipur, Rajasthan',
      'Siemens',
      'Statewide',
      'Rajasthan',
      '',
      'true',
    ],
  ],
  'service-providers': [
    [
      'City Care Ambulance',
      'Ambulance Services',
      'Private Ambulance Services',
      'Telangana',
      'Hyderabad',
      '12 Banjara Hills, Road No 10',
      '9876500001',
      '04040123456',
      'citycare@example.com',
      'https://citycare.example',
      '24x7 private ambulance with trained staff',
      '17.4156',
      '78.4347',
      '',
      'true',
      'APPROVED',
    ],
    [
      'LimbFit Centre',
      'Artificial Limbs (Prosthesis & Orthosis)',
      'Lower Limb Prosthesis (Legs & Feet)',
      'Andhra Pradesh',
      'Vijayawada',
      '45 MG Road, Benz Circle',
      '9876500002',
      '08662456789',
      'limbfit@example.com',
      'https://limbfit.example',
      'Lower limb prosthesis fitting and follow-up',
      '16.5062',
      '80.6480',
      '',
      'true',
      'APPROVED',
    ],
    [
      'Spectrum Autism Hub',
      'Autism Centers',
      'ASD  - Autism Spectrum Disorder',
      'Delhi',
      'New Delhi',
      '8 Green Park Extension',
      '9876500003',
      '01145678901',
      'spectrum@example.com',
      '',
      'Early support for autism spectrum disorder',
      '28.5594',
      '77.2031',
      '',
      'true',
      'PENDING_APPROVAL',
    ],
    [
      'LifeLine Blood Centre',
      'Blood Banks',
      'Red Cross Centres, Government Blood Banks',
      'Maharashtra',
      'Mumbai',
      '22 Dadar West',
      '9876500004',
      '02226543210',
      'lifeline@example.com',
      'https://lifeline.example',
      'Blood collection and component storage',
      '19.0178',
      '72.8478',
      '',
      'true',
      'APPROVED',
    ],
    [
      'Smile Kids Dental',
      'Dental Clinics',
      'Pediatric Dentistry',
      'Karnataka',
      'Bengaluru',
      '90 Indiranagar 100 Feet Road',
      '9876500005',
      '08041234567',
      'smilekids@example.com',
      '',
      'Pediatric dental care for children',
      '12.9784',
      '77.6408',
      '',
      'true',
      'APPROVED',
    ],
    [
      'StepRight Orthotics',
      'Calipers & shoes',
      'Splints',
      'Tamil Nadu',
      'Chennai',
      '15 T Nagar',
      '9876500006',
      '',
      'stepright@example.com',
      '',
      'Custom splints and calipers',
      '13.0418',
      '80.2341',
      '',
      'false',
      'REJECTED',
    ],
  ],
};
