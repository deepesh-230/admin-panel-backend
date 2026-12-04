import { EventEmitter } from 'events';
import {
  appendFileSync,
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  writeFileSync,
} from 'fs';
import { join } from 'path';
import {
  ForbiddenException,
  Injectable,
  BadRequestException,
  NotFoundException,
} from '@nestjs/common';
import {
  CategoryType,
  CoverageFlag,
  ImportJobStatus,
  MarketplaceApprovalStatus,
  MarketplaceSaleStatus,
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
  countCsvRows,
  forEachCsvRow,
  isUuid,
  normalizeRow,
  parseBool,
  parseCsvLine,
  parseFloatSafe,
  parseIntSafe,
  pick,
  splitDelimited,
} from './bulk-import.utils';

// ─── Base64 image sanitizer ───────────────────────────────────────────────────
// When a CSV cell contains an embedded data URI (data:image/...;base64,...)
// we write it to disk once and return a hosted URL instead.  Identical images
// are deduplicated via a cache so a 10 000-row file with the same photo for
// every row only writes one file and stores one tiny URL per row.
const _base64Cache = new Map<string, string>(); // base64 prefix → hosted URL

export const importJobEvents = new EventEmitter();
importJobEvents.setMaxListeners(200);

async function resolveImageField(
  value: string | undefined,
): Promise<string | undefined> {
  if (!value) return undefined;

  // Plain URL – nothing to do
  if (!value.startsWith('data:')) return value;

  // Parse   data:<mime>;base64,<data>
  const match = value.match(/^data:(image\/\w+);base64,(.+)$/s);
  if (!match) return undefined; // malformed – discard

  const [, mime, b64] = match;
  const ext = mime.split('/')[1]?.replace('jpeg', 'jpg') || 'jpg';

  // Use first 64 chars of base64 as a cheap cache key (identical images share
  // the same prefix almost certainly if the full string is the same)
  const cacheKey = b64.slice(0, 64) + b64.length;
  if (_base64Cache.has(cacheKey)) return _base64Cache.get(cacheKey)!;

  const { existsSync, mkdirSync, writeFileSync } = await import('fs');
  const { join } = await import('path');
  const { createHash } = await import('crypto');

  const buffer = Buffer.from(b64, 'base64');
  const hash = createHash('md5').update(buffer).digest('hex');
  const filename = `${hash}.${ext}`;

  const uploadsDir = process.env.UPLOAD_DIR || join(process.cwd(), 'uploads');
  const providersDir = join(uploadsDir, 'providers');
  mkdirSync(providersDir, { recursive: true });

  const filePath = join(providersDir, filename);

  if (!existsSync(filePath)) {
    try {
      writeFileSync(filePath, buffer);
    } catch {
      // If write fails (e.g. disk full) skip the photo rather than crashing
      return undefined;
    }
  }

  const hostedUrl = `/uploads/providers/${filename}`;
  _base64Cache.set(cacheKey, hostedUrl);
  return hostedUrl;
}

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

function suggestFixForError(error: string, raw: Record<string, string>): string {
  const err = (error || '').toLowerCase();
  const stateVal = (raw.state || '').trim().toLowerCase();
  const cityVal = (raw.city || '').trim().toLowerCase();
  const addrVal = (raw.address || '').trim().toLowerCase();

  if (err.includes('state not found')) {
    if (stateVal.includes('jammu')) {
      return 'Change state to "Jammu and Kashmir"';
    }
    if (stateVal.includes('pondicherry')) {
      return 'Change state to "Puducherry"';
    }
    if (stateVal.includes('dadra') || stateVal.includes('daman')) {
      return 'Change state to "Dadra and Nagar Haveli and Daman and Diu"';
    }
    if (stateVal.includes('orissa')) {
      return 'Change state to "Odisha"';
    }
    if (stateVal.includes('uttaranchal')) {
      return 'Change state to "Uttarakhand"';
    }
    if (cityVal.includes('goa') || addrVal.includes('goa')) {
      return 'Change state to "Goa"';
    }
    return `State "${raw.state || ''}" not recognized; replace with standard Indian State name`;
  }

  if (err.includes('state is required')) {
    if (!raw.address || raw.address.replace(/[,\s]/g, '').length === 0) {
      return 'Row has no address or location; delete this row or enter valid address & state';
    }
    return 'State is blank; enter a valid Indian state (e.g. Maharashtra, Delhi, Gujarat)';
  }

  if (err.includes('name is required')) {
    return 'Enter the business or provider name';
  }

  if (err.includes('category not found') || err.includes('category is required')) {
    return 'Enter valid category name(s) or code(s) (e.g. HOS or HOS, BB)';
  }

  if (err.includes('subcategory not found')) {
    return 'Enter a valid subcategory code matching this category';
  }

  if (err.includes('phone')) {
    return 'Enter a valid 10-digit mobile number';
  }

  return 'Review and correct the marked field according to the template';
}

function getRawValue(raw: Record<string, string>, col: string): string {
  if (raw[col] !== undefined && raw[col] !== null) {
    return String(raw[col]);
  }
  const target = col.trim().toLowerCase();
  for (const [k, v] of Object.entries(raw)) {
    if (k.trim().toLowerCase() === target) {
      return v !== undefined && v !== null ? String(v) : '';
    }
  }
  return '';
}

@Injectable()
export class BulkImportService {
  constructor(
    private prisma: PrismaService,
    private places: PlacesService,
  ) {}

  async createJob(
    entity: BulkImportEntity,
    file: Express.Multer.File,
    currentUser: AuthUser,
    context?: { categoryId?: string; subcategoryId?: string; dryRun?: boolean },
  ) {
    this.assertPermission(entity, currentUser);

    const job = await this.prisma.importJob.create({
      data: {
        entity,
        fileName: file.originalname,
        filePath: file.path,
        status: ImportJobStatus.PENDING,
        createdById: currentUser.id,
      },
    });

    void this.processJob(job.id, currentUser, context);

    return job;
  }

  async processJob(
    jobId: string,
    currentUser: AuthUser,
    context?: { categoryId?: string; subcategoryId?: string; dryRun?: boolean },
  ) {
    const job = await this.prisma.importJob.findUnique({
      where: { id: jobId },
    });
    if (!job || !job.filePath) return;

    const actualTotalRows = await countCsvRows(job.filePath).catch(() => 0);

    const started = await this.prisma.importJob.update({
      where: { id: jobId },
      data: {
        status: ImportJobStatus.PROCESSING,
        ...(actualTotalRows > 0 ? { totalRows: actualTotalRows } : {}),
      },
    });
    importJobEvents.emit(`job:${jobId}`, started);

    const categoryCache = new Map<string, string>();
    const subcategoryCache = new Map<string, string>();
    const stateCache = new Map<string, string>();
    const seen = new Set<string>();

    let total = 0;
    let successCount = 0;
    let skippedCount = 0;
    let failedCount = 0;
    const errors: {
      row: number;
      error: string;
      raw?: Record<string, string>;
    }[] = [];

    const dryRun = Boolean(context?.dryRun);
    const entity = job.entity as BulkImportEntity;
    const template = this.getTemplate(entity);
    const templateCols = template?.columns || [];
    const failedCsvPath = join(
      process.cwd(),
      'uploads',
      'imports',
      `${jobId}-failed.csv`,
    );
    let failedHeaders: string[] = [];
    let failedFileInitialized = false;

    let lastProgressUpdate = Date.now();

    try {
      await forEachCsvRow(
        job.filePath,
        async (rawRow, rowNumber) => {
          total++;
          const row = normalizeRow(rawRow);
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
            if (outcome === 'created') successCount++;
            else skippedCount++;
          } catch (err) {
            failedCount++;
            const errMsg = err instanceof Error ? err.message : String(err);
            if (errors.length < 500) {
              errors.push({
                row: rowNumber,
                error: errMsg,
                raw: rawRow,
              });
            }

            try {
              if (!failedFileInitialized) {
                if (failedHeaders.length === 0) {
                  failedHeaders = [
                    ...templateCols,
                    'Failure Reason',
                    'Suggested Fix',
                  ];
                }
                const headerLine =
                  failedHeaders
                    .map((h) => `"${h.replace(/"/g, '""')}"`)
                    .join(',') + '\n';
                writeFileSync(failedCsvPath, headerLine, 'utf8');
                failedFileInitialized = true;
              }

              const rowValues = failedHeaders.map((h) => {
                if (h === 'Failure Reason') {
                  return `"${errMsg.replace(/"/g, '""')}"`;
                }
                if (h === 'Suggested Fix') {
                  return `"${suggestFixForError(errMsg, rawRow).replace(/"/g, '""')}"`;
                }
                const val = getRawValue(rawRow, h);
                return `"${val.replace(/"/g, '""')}"`;
              });
              appendFileSync(failedCsvPath, rowValues.join(',') + '\n', 'utf8');
            } catch {
              // Non-critical file write failure
            }
          }

          const now = Date.now();
          if (now - lastProgressUpdate > 1000 || total % 500 === 0) {
            lastProgressUpdate = now;
            const updated = await this.prisma.importJob.update({
              where: { id: jobId },
              data: {
                processedRows: total,
                successCount,
                skippedCount,
                failedCount,
                errors: errors as unknown as Prisma.InputJsonValue,
              },
            });
            importJobEvents.emit(`job:${jobId}`, updated);
          }
        },
        (detectedHeaders) => {
          const clean = detectedHeaders.filter((h) => {
            const l = h.toLowerCase().trim();
            return (
              l !== 'failure reason' &&
              l !== 'suggested fix' &&
              l !== 'failure_reason' &&
              l !== 'suggested_fix'
            );
          });
          failedHeaders = clean.length > 0 ? clean : [...templateCols];
          failedHeaders.push('Failure Reason');
          failedHeaders.push('Suggested Fix');
        },
      );

      const completed = await this.prisma.importJob.update({
        where: { id: jobId },
        data: {
          status: ImportJobStatus.COMPLETED,
          totalRows: actualTotalRows || total,
          processedRows: total,
          successCount,
          skippedCount,
          failedCount,
          errors: errors as unknown as Prisma.InputJsonValue,
          completedAt: new Date(),
        },
      });
      importJobEvents.emit(`job:${jobId}`, completed);
    } catch (err) {
      const failed = await this.prisma.importJob.update({
        where: { id: jobId },
        data: {
          status: ImportJobStatus.FAILED,
          errors: [
            {
              row: 0,
              error:
                err instanceof Error ? err.message : 'Job failed unexpectedly',
            },
          ],
          completedAt: new Date(),
        },
      });
      importJobEvents.emit(`job:${jobId}`, failed);
    }
  }

  async getJob(id: string, currentUser: AuthUser) {
    const job = await this.prisma.importJob.findUnique({
      where: { id },
    });
    if (!job) throw new NotFoundException('Import job not found');
    this.assertPermission(job.entity as BulkImportEntity, currentUser);
    return job;
  }

  async getFailedRowsCsv(id: string, currentUser: AuthUser): Promise<string> {
    const job = await this.prisma.importJob.findUnique({ where: { id } });
    if (!job) throw new NotFoundException('Import job not found');
    this.assertPermission(job.entity as BulkImportEntity, currentUser);

    const failedCsvPath = join(
      process.cwd(),
      'uploads',
      'imports',
      `${id}-failed.csv`,
    );
    if (existsSync(failedCsvPath)) {
      try {
        const content = readFileSync(failedCsvPath, 'utf8');
        if (content.trim()) return content;
      } catch {
        // Fallback below
      }
    }

    const errors =
      (job.errors as {
        row: number;
        error: string;
        raw?: Record<string, string>;
      }[]) || [];
    if (!errors.length) return '';

    // Determine the exact upload column layout:
    // 1. Try reading the uploaded file's header row if available on disk
    let uploadCols: string[] = [];
    if (job.filePath && existsSync(job.filePath)) {
      try {
        const fd = openSync(job.filePath, 'r');
        const buf = Buffer.alloc(8192);
        const bytesRead = readSync(fd, buf, 0, 8192, 0);
        closeSync(fd);
        const firstLine = buf
          .toString('utf8', 0, bytesRead)
          .split(/\r?\n/)[0]
          ?.trim();
        if (firstLine) {
          uploadCols = parseCsvLine(firstLine).map((h) =>
            h.trim().replace(/^\uFEFF/, ''),
          );
        }
      } catch {
        // Fallback below
      }
    }

    // 2. If uploaded headers couldn't be read, use the entity's official template columns
    const entity = job.entity as BulkImportEntity;
    const template = this.getTemplate(entity);
    const templateCols = template?.columns || [];

    const baseCols = uploadCols.length > 0 ? uploadCols : templateCols;

    const cleanHeaders = baseCols.filter((h) => {
      const l = h.toLowerCase().trim();
      return (
        l !== 'failure reason' &&
        l !== 'suggested fix' &&
        l !== 'failure_reason' &&
        l !== 'suggested_fix'
      );
    });

    const sample = errors.find((e) => e.raw)?.raw || {};
    const existingLower = new Set(
      cleanHeaders.map((c) => c.toLowerCase().trim()),
    );
    for (const key of Object.keys(sample)) {
      const l = key.toLowerCase().trim();
      if (
        !existingLower.has(l) &&
        l !== 'failure reason' &&
        l !== 'suggested fix' &&
        l !== 'failure_reason' &&
        l !== 'suggested_fix'
      ) {
        cleanHeaders.push(key);
        existingLower.add(l);
      }
    }

    // Place the fix-related columns at the very end
    cleanHeaders.push('Failure Reason');
    cleanHeaders.push('Suggested Fix');

    const lines = [
      cleanHeaders.map((h) => `"${h.replace(/"/g, '""')}"`).join(','),
    ];
    for (const e of errors) {
      if (!e.raw) continue;
      const raw = e.raw;
      const row = cleanHeaders.map((h) => {
        if (h === 'Failure Reason') {
          return `"${(e.error || '').replace(/"/g, '""')}"`;
        }
        if (h === 'Suggested Fix') {
          return `"${suggestFixForError(e.error || '', raw).replace(/"/g, '""')}"`;
        }
        const val = getRawValue(raw, h);
        return `"${val.replace(/"/g, '""')}"`;
      });
      lines.push(row.join(','));
    }
    return lines.join('\n');
  }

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
        return this.importCategory(row, dryRun, user, seen);
      case 'subcategories':
        return this.importSubcategory(
          row,
          dryRun,
          user,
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
    user: AuthUser,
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
        image:
          pick(row, 'image', 'icon', 'imageurl', 'image_url') || undefined,
        type,
        sortOrder: parseIntSafe(pick(row, 'sortorder', 'sort_order')),
        isActive: parseBool(pick(row, 'isactive', 'active'), true),
        createdById: user.id,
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
    const ids = await this.resolveCategoryIds(row, contextCategoryId, cache);
    return ids[0];
  }

  private async resolveCategoryIds(
    row: Record<string, string>,
    contextCategoryId: string | undefined,
    cache: Map<string, string>,
  ): Promise<string[]> {
    const raw =
      pick(row, 'categoryid', 'category_id') ||
      pick(row, 'category') ||
      pick(row, 'cat_custom') ||
      contextCategoryId ||
      '';
    const tokens = splitDelimited(raw);
    if (!tokens.length) throw new BadRequestException('category is required');

    const resolved: string[] = [];
    for (const token of tokens) {
      if (isUuid(token)) {
        resolved.push(token);
        continue;
      }

      const key = token.toLowerCase();
      if (cache.has(key)) {
        resolved.push(cache.get(key)!);
        continue;
      }

      const category = await this.prisma.category.findFirst({
        where: {
          OR: [
            { name: { equals: token, mode: 'insensitive' } },
            { code: { equals: token, mode: 'insensitive' } },
          ],
        },
      });
      if (!category) throw new BadRequestException(`Category not found: ${token}`);
      cache.set(key, category.id);
      resolved.push(category.id);
    }

    return [...new Set(resolved)];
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
    categoryIdOrIds: string | string[],
    contextSubcategoryId: string | undefined,
    cache: Map<string, string>,
  ): Promise<string[]> {
    const categoryIds = Array.isArray(categoryIdOrIds)
      ? categoryIdOrIds
      : [categoryIdOrIds];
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

    const scopeKey = categoryIds.join(',');
    const resolved: string[] = [];
    for (const token of tokens) {
      if (isUuid(token)) {
        const subcategory = await this.prisma.subcategory.findFirst({
          where: { id: token, categoryId: { in: categoryIds } },
        });
        if (!subcategory) {
          throw new BadRequestException(
            `Subcategory not found under category: ${token}`,
          );
        }
        resolved.push(subcategory.id);
        continue;
      }

      const key = `${scopeKey}::${token.toLowerCase()}`;
      if (cache.has(key)) {
        resolved.push(cache.get(key)!);
        continue;
      }

      const subcategory = await this.prisma.subcategory.findFirst({
        where: {
          categoryId: { in: categoryIds },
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

    const normalized = scoped.replace(/&/g, 'and').replace(/\s+/g, ' ').trim();
    const STATE_ALIASES: Record<string, string> = {
      pondicherry: 'Puducherry',
      'dadra and nagar haveli': 'Dadra and Nagar Haveli and Daman and Diu',
      'daman and diu': 'Dadra and Nagar Haveli and Daman and Diu',
      'daman & diu': 'Dadra and Nagar Haveli and Daman and Diu',
      orissa: 'Odisha',
      uttaranchal: 'Uttarakhand',
    };
    const searchTarget = STATE_ALIASES[normalized.toLowerCase()] || normalized;

    const state = await this.prisma.state.findFirst({
      where: {
        OR: [
          { name: { equals: scoped, mode: 'insensitive' } },
          { name: { equals: searchTarget, mode: 'insensitive' } },
          { code: { equals: scoped, mode: 'insensitive' } },
          { code: { equals: searchTarget, mode: 'insensitive' } },
        ],
      },
    });

    if (!state) {
      const cityVal = (row.city || '').toLowerCase();
      const addrVal = (row.address || '').toLowerCase();
      if (cityVal.includes('goa') || addrVal.includes('goa')) {
        const goaState = await this.prisma.state.findFirst({
          where: { name: { equals: 'Goa', mode: 'insensitive' } },
        });
        if (goaState) {
          cache.set(key, goaState.id);
          return goaState.id;
        }
      }
      throw new BadRequestException(`State not found: ${scoped}`);
    }
    cache.set(key, state.id);
    return state.id;
  }

  private async importSubcategory(
    row: Record<string, string>,
    dryRun: boolean,
    user: AuthUser,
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
        createdById: user.id,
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
    const name = pick(row, 'name').replace(/\\+$/, '').trim();
    if (!name) throw new BadRequestException('name is required');

    const categoryIds = await this.resolveCategoryIds(
      row,
      undefined,
      categoryCache,
    );
    const categoryId = categoryIds[0];
    const subcategoryIds = await this.resolveSubcategoryIds(
      row,
      categoryIds,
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
    const city = pick(row, 'city').replace(/\\+$/, '').trim() || undefined;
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

    const gallery = splitDelimited(
      pick(row, 'gallery', 'images', 'photos'),
    );
    const visibilityRaw = pick(
      row,
      'visibility',
      'coverageflag',
      'coverage_flag',
    ).toUpperCase();
    let coverageFlag: CoverageFlag = CoverageFlag.LOCAL;
    if (visibilityRaw === 'NATIONAL' || visibilityRaw === 'NATIONWIDE') {
      coverageFlag = CoverageFlag.NATIONAL;
    } else if (visibilityRaw === 'STATE' || visibilityRaw === 'STATEWIDE') {
      coverageFlag = CoverageFlag.STATE;
    }
    const coverageCity = pick(row, 'coveragecity', 'coverage_city') || city;
    const coverageStateRaw = pick(row, 'coveragestate', 'coverage_state');
    const coverageStateId = coverageStateRaw
      ? await this.resolveStateId({ state: coverageStateRaw }, user, stateCache)
      : stateId;

    const gstin = pick(row, 'gstin', 'gst') || undefined;
    const panId = pick(row, 'panid', 'pan_id', 'pan') || undefined;
    const mcaId = pick(row, 'mcaid', 'mca_id', 'mca') || undefined;
    const din = pick(row, 'din') || undefined;
    const nmcId = pick(row, 'nmcid', 'nmc_id', 'nmc') || undefined;

    const provider = await this.prisma.serviceProvider.create({
      data: {
        name,
        categoryId,
        subcategoryId,
        stateId,
        coverageFlag,
        coverageStateId:
          coverageFlag === CoverageFlag.NATIONAL ? null : coverageStateId,
        coverageCity: coverageFlag === CoverageFlag.LOCAL ? coverageCity : null,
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
        coverPhotoUrl: await resolveImageField(
          pick(row, 'coverphotourl', 'cover_photo_url', 'image') || undefined,
        ),
        gallery,
        gstin,
        panId,
        mcaId,
        din,
        nmcId,
        isActive: parseBool(pick(row, 'isactive', 'active'), true),
        creatorAssociated: parseBool(
          pick(row, 'creatorassociated', 'creator_associated', 'associated'),
          false,
        ),
        approvalStatus,
        createdById: user.id,
        approvedById: user.id,
        approvedAt: new Date(),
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

    const quantity = parseIntSafe(pick(row, 'quantity', 'qty'), 1);
    const saleStatusRaw = pick(row, 'salestatus', 'sale_status').toUpperCase();
    let saleStatus: MarketplaceSaleStatus = MarketplaceSaleStatus.NEWLY_ADDED;
    if (saleStatusRaw === 'PENDING_SALE' || saleStatusRaw === 'PENDING') {
      saleStatus = MarketplaceSaleStatus.PENDING_SALE;
    } else if (saleStatusRaw === 'SOLD') {
      saleStatus = MarketplaceSaleStatus.SOLD;
    }
    const gallery = splitDelimited(pick(row, 'gallery', 'images', 'image'));
    const latitude = parseFloatSafe(pick(row, 'latitude', 'lat'));
    const longitude = parseFloatSafe(pick(row, 'longitude', 'lng', 'lon'));
    const statusRaw = pick(
      row,
      'approvalstatus',
      'approval_status',
      'status',
    ).toUpperCase();
    let approvalStatus: MarketplaceApprovalStatus =
      MarketplaceApprovalStatus.APPROVED;
    if (statusRaw === 'PENDING') {
      approvalStatus = MarketplaceApprovalStatus.PENDING;
    } else if (statusRaw === 'REJECTED') {
      approvalStatus = MarketplaceApprovalStatus.REJECTED;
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
        brand: pick(row, 'brand') || undefined,
        color: pick(row, 'color') || undefined,
        features: pick(row, 'features') || undefined,
        quantity,
        saleStatus,
        gallery,
        latitude,
        longitude,
        location: pick(row, 'location') || address || undefined,
        isActive: parseBool(pick(row, 'isactive', 'active'), true),
        coverageFlag: coverage.coverageFlag,
        coverageCity: coverage.coverageCity,
        approvalStatus,
        createdBy: { connect: { id: user.id } },
        approvedBy: { connect: { id: user.id } },
        approvedAt: new Date(),
        ...(coverage.coverageStateId
          ? { coverageState: { connect: { id: coverage.coverageStateId } } }
          : {}),
        ...(coverage.coverageStateId
          ? { state: { connect: { id: coverage.coverageStateId } } }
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
    const name = pick(row, 'name').replace(/\\+$/, '').trim();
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
          'image',
          'type',
          'sortOrder',
          'isActive',
        ],
        sample: [
          'Ambulance Services',
          'AMB',
          '24/7 emergency and non-emergency medical patient transport',
          'https://example.com/icons/ambulance.png',
          'SERVICE',
          '1',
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
          'Ambulance Services',
          'Private Ambulance Services',
          'AMB_PVT_AMB',
          'Private medical ambulance operators with ICU capabilities',
          '1',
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
          'about',
          'services',
          'latitude',
          'longitude',
          'coverPhotoUrl',
          'gallery',
          'visibility',
          'coverageState',
          'coverageCity',
          'gstin',
          'panId',
          'mcaId',
          'din',
          'nmcId',
          'googlePlaceId',
          'isActive',
          'approvalStatus',
        ],
        sample: [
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
          '24x7 private ambulance with trained medical staff',
          'Established in 2018 providing premier emergency medical transportation',
          'Emergency Ambulance, Oxygen Support, ICU on Wheels',
          '17.4156',
          '78.4347',
          'https://example.com/cover.jpg',
          'https://example.com/gallery1.jpg, https://example.com/gallery2.jpg',
          'Local',
          'Telangana',
          'Hyderabad',
          '36AAPFU0939F1ZV',
          'ABCDE1234F',
          'U85110TG2018PTC123456',
          '01234567',
          'NMC987654',
          'ChIJwe1EZjDG5zsRaYxSdYFMnQ4',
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
          'color',
          'features',
          'quantity',
          'saleStatus',
          'visibility',
          'state',
          'city',
          'latitude',
          'longitude',
          'gallery',
          'isActive',
          'approvalStatus',
        ],
        sample: [
          'Foldable Electric Wheelchair',
          '45000',
          '38000',
          '9876543210',
          'sell',
          'USED',
          'Rahul Sharma',
          'Lightweight motorized wheelchair with joystick control and 20km battery range',
          '12 MG Road, Pune, Maharashtra',
          'Karma',
          'Black',
          'Foldable, Dual motor, Lithium battery, Joystick controller',
          '1',
          'PENDING_SALE',
          'Statewide',
          'Maharashtra',
          'Pune',
          '18.5204',
          '73.8567',
          'https://example.com/wheelchair1.jpg, https://example.com/wheelchair2.jpg',
          'true',
          'APPROVED',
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
  categories: [
    [
      'Ambulance Services',
      'AMB',
      '24/7 emergency and non-emergency medical patient transport',
      'https://example.com/icons/ambulance.png',
      'SERVICE',
      '1',
      'true',
    ],
    [
      'Artificial Limbs (Prosthesis & Orthosis)',
      'AL',
      'Orthotics and prosthetics design, fabrication, and fitting',
      'https://example.com/icons/artificial-limbs.png',
      'SERVICE',
      '2',
      'true',
    ],
    [
      'Autism Centers',
      'AUT',
      'Assessment and early therapy centers for children with ASD',
      'https://example.com/icons/autism.png',
      'SERVICE',
      '3',
      'true',
    ],
    [
      'Physiotherapy',
      'PHY',
      'Comprehensive rehabilitation and physical recovery services',
      'https://example.com/icons/physiotherapy.png',
      'SERVICE',
      '4',
      'true',
    ],
    [
      'Special Education Care',
      'SEC',
      'Adaptive learning support and sensory education for children',
      'https://example.com/icons/special-edu.png',
      'CARE',
      '5',
      'true',
    ],
  ],
  subcategories: [
    [
      'Ambulance Services',
      'Private Ambulance Services',
      'AMB_PVT_AMB',
      'Private medical ambulance operators with ICU capabilities',
      '1',
      'true',
    ],
    [
      'Ambulance Services',
      'Government Ambulance (108/102)',
      'AMB_GOV_AMB',
      'Government and emergency emergency response ambulance services',
      '2',
      'true',
    ],
    [
      'Artificial Limbs (Prosthesis & Orthosis)',
      'Lower Limb Prosthesis (Legs & Feet)',
      'AL_LOW_LIMB',
      'Transfemoral and transtibial prosthetic limbs and dynamic feet',
      '1',
      'true',
    ],
    [
      'Artificial Limbs (Prosthesis & Orthosis)',
      'Upper Limb Prosthesis (Arms & Hands)',
      'AL_UPP_LIMB',
      'Myoelectric and mechanical prosthetic hands, arms, and hooks',
      '2',
      'true',
    ],
    [
      'Physiotherapy',
      'Pediatric Physiotherapy',
      'PHY_PED_PT',
      'Specialized therapy for developmental delays and cerebral palsy',
      '1',
      'true',
    ],
    [
      'Physiotherapy',
      'Neuro Physiotherapy',
      'PHY_NEU_PT',
      'Rehabilitation for stroke, spinal injury, and neuro conditions',
      '2',
      'true',
    ],
  ],
  'marketplace-products': [
    [
      'Foldable Electric Wheelchair',
      '45000',
      '38000',
      '9876543210',
      'sell',
      'USED',
      'Ravi Kumar',
      'Lightweight folding wheelchair in working condition with joystick controller',
      '12 MG Road, Pune, Maharashtra',
      'Karma',
      'Black',
      'Foldable, Dual motor, Lithium battery, Joystick controller',
      '1',
      'PENDING_SALE',
      'Nationwide',
      'Maharashtra',
      'Pune',
      '18.5204',
      '73.8567',
      'https://example.com/wheelchair1.jpg, https://example.com/wheelchair2.jpg',
      'true',
      'APPROVED',
    ],
    [
      'Adjustable Aluminium Walking Stick',
      '800',
      '650',
      '9876543211',
      'sell',
      'NEW',
      'Anita Shah',
      'Adjustable aluminium walking stick with rubber tip',
      '45 Station Road, Ahmedabad, Gujarat',
      'Ottobock',
      'Silver',
      'Height adjustable, Ergonomic grip, Anti-slip base',
      '5',
      'NEWLY_ADDED',
      'Statewide',
      'Gujarat',
      'Ahmedabad',
      '23.0225',
      '72.5714',
      'https://example.com/stick1.jpg',
      'true',
      'APPROVED',
    ],
    [
      'Underarm Crutches Pair',
      '2000',
      '1500',
      '9876543212',
      'buy',
      'USED',
      'Meera Nair',
      'Looking for a sturdy pair of adult underarm crutches',
      '8 Beach Road, Chennai, Tamil Nadu',
      'Tynor',
      'Grey',
      'Padded armrests, Lightweight',
      '1',
      'NEWLY_ADDED',
      'Local',
      'Tamil Nadu',
      'Chennai',
      '13.0827',
      '80.2707',
      '',
      'true',
      'APPROVED',
    ],
    [
      'Digital Hearing Aid (BTE)',
      '25000',
      '18000',
      '9876543213',
      'sell',
      'FREE',
      'Suresh Patel',
      'Donating a gently used behind-the-ear digital hearing aid',
      '22 Civil Lines, Jaipur, Rajasthan',
      'Siemens',
      'Beige',
      'Noise reduction, Digital channels, Volume control',
      '1',
      'PENDING_SALE',
      'Statewide',
      'Rajasthan',
      'Jaipur',
      '26.9124',
      '75.7873',
      'https://example.com/hearingaid.jpg',
      'true',
      'APPROVED',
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
      '24x7 private ambulance with trained medical staff',
      'Established in 2018 providing premier emergency medical transportation',
      'Emergency Ambulance, Oxygen Support, ICU on Wheels',
      '17.4156',
      '78.4347',
      'https://example.com/cover1.jpg',
      'https://example.com/gallery1.jpg, https://example.com/gallery2.jpg',
      'Local',
      'Telangana',
      'Hyderabad',
      '36AAPFU0939F1ZV',
      'ABCDE1234F',
      'U85110TG2018PTC123456',
      '01234567',
      'NMC987654',
      'ChIJwe1EZjDG5zsRaYxSdYFMnQ4',
      'true',
      'APPROVED',
    ],
    [
      'LimbFit Rehabilitation Centre',
      'Artificial Limbs (Prosthesis & Orthosis)',
      'Lower Limb Prosthesis (Legs & Feet)',
      'Andhra Pradesh',
      'Vijayawada',
      '45 MG Road, Benz Circle',
      '9876500002',
      '08662456789',
      'limbfit@example.com',
      'https://limbfit.example',
      'Lower limb prosthesis fitting, rehabilitation, and follow-up',
      'Dedicated orthotic and prosthetic facility with ISO certification',
      'Prosthetic Assessment, Custom Socket Fabrication, Gait Training',
      '16.5062',
      '80.6480',
      'https://example.com/cover2.jpg',
      'https://example.com/gallery3.jpg',
      'State',
      'Andhra Pradesh',
      'Vijayawada',
      '37AAPFU0939F1ZV',
      'BCDEF2345G',
      'U85110AP2019PTC234567',
      '02345678',
      'NMC876543',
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
      'Child development and sensory integration therapy center',
      'Occupational Therapy, Speech Therapy, Behavioral Therapy',
      '28.5594',
      '77.2031',
      '',
      '',
      'Local',
      'Delhi',
      'New Delhi',
      '',
      '',
      '',
      '',
      '',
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
      'Blood collection, testing, and component storage',
      'Licensed 24/7 blood bank serving regional hospitals',
      'Whole Blood, Platelets, Fresh Frozen Plasma',
      '19.0178',
      '72.8478',
      '',
      '',
      'State',
      'Maharashtra',
      'Mumbai',
      '27AAPFU0939F1ZV',
      'CDEFG3456H',
      'U85110MH2016PTC345678',
      '03456789',
      '',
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
      'Specialized pediatric dental care for children with special needs',
      'Gentle pediatric dentistry with accessible sensory-friendly clinics',
      'Preventive Dental Care, Cavity Treatment, Orthodontics',
      '12.9784',
      '77.6408',
      '',
      '',
      'Local',
      'Karnataka',
      'Bengaluru',
      '',
      '',
      '',
      '',
      '',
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
      'Custom splints, orthopedic shoes, and calipers',
      'Handcrafted orthopedic footwear and assistive devices',
      'Custom Calipers, Orthopedic Shoes, Hand Splints',
      '13.0418',
      '80.2341',
      '',
      '',
      'Local',
      'Tamil Nadu',
      'Chennai',
      '',
      '',
      '',
      '',
      '',
      '',
      'false',
      'REJECTED',
    ],
  ],
};
