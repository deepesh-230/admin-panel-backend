import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpStatus,
  Param,
  Post,
  Res,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { RoleName } from '@prisma/client';
import { randomUUID } from 'crypto';
import type { Response } from 'express';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'fs';
import { diskStorage, memoryStorage } from 'multer';
import { extname, join } from 'path';
import type { AuthUser } from '../common/decorators/current-user.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { BulkImportService, importJobEvents } from './bulk-import.service';
import type { BulkImportEntity } from './bulk-import.types';
import { BULK_IMPORT_ENTITIES } from './bulk-import.types';
import { BulkImportDto } from './dto/bulk-import.dto';

/** Max single-shot upload: 500 MB. Chunked uploads have no effective limit. */
const DIRECT_UPLOAD_LIMIT = 500 * 1024 * 1024;
/** Each chunk sent by the client must be ≤ 10 MB. */
const CHUNK_MAX_SIZE = 10 * 1024 * 1024;

function ensureImportsDir() {
  const dir = join(process.cwd(), 'uploads', 'imports');
  mkdirSync(dir, { recursive: true });
  return dir;
}

function isCsvFile(name: string, mime: string) {
  return (
    name.toLowerCase().endsWith('.csv') ||
    mime === 'text/csv' ||
    mime === 'application/vnd.ms-excel'
  );
}

@Controller('bulk-import')
@Roles(RoleName.ADMIN, RoleName.STATE_ADMIN, RoleName.VOLUNTEER)
export class BulkImportController {
  constructor(private readonly bulkImportService: BulkImportService) {}

  @Get(':entity/template')
  getTemplate(@Param('entity') entity: BulkImportEntity) {
    if (!BULK_IMPORT_ENTITIES.includes(entity)) {
      return { columns: [], sample: [] };
    }
    return this.bulkImportService.getTemplate(entity);
  }

  // ─── Direct upload (≤ 500 MB in one request) ─────────────────────────────
  @Post('upload')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: diskStorage({
        destination: (_req, _file, cb) => cb(null, ensureImportsDir()),
        filename: (_req, file, cb) => {
          const ext = extname(file.originalname) || '.csv';
          cb(null, `${randomUUID()}${ext}`);
        },
      }),
      limits: { fileSize: DIRECT_UPLOAD_LIMIT },
      fileFilter: (_req, file, cb) => {
        if (!isCsvFile(file.originalname, file.mimetype)) {
          cb(new BadRequestException('Only CSV files (.csv) are allowed'), false);
          return;
        }
        cb(null, true);
      },
    }),
  )
  upload(
    @UploadedFile() file: Express.Multer.File,
    @Body('entity') entity: BulkImportEntity,
    @Body('dryRun') dryRun: string,
    @Body('categoryId') categoryId: string,
    @Body('subcategoryId') subcategoryId: string,
    @CurrentUser() user: AuthUser,
  ) {
    if (!file) throw new BadRequestException('CSV file is required');
    if (!BULK_IMPORT_ENTITIES.includes(entity))
      throw new BadRequestException(`Invalid entity: ${entity}`);

    return this.bulkImportService.createJob(entity, file, user, {
      dryRun: dryRun === 'true',
      categoryId,
      subcategoryId,
    });
  }

  // ─── Chunked upload ───────────────────────────────────────────────────────
  /**
   * POST /api/v1/bulk-import/upload-chunk
   *
   * Accepts one chunk at a time (≤ 10 MB). Fields:
   *   uploadId      – UUID created by the client for this upload session
   *   chunkIndex    – 0-based index of this chunk
   *   totalChunks   – total number of chunks the client will send
   *   entity        – BulkImportEntity
   *   dryRun        – 'true' | 'false'
   *   categoryId    – optional
   *   subcategoryId – optional
   *   fileName      – original filename (used only on chunk 0 to validate .csv)
   *
   * Returns:
   *   { received: chunkIndex }                      – when more chunks expected
   *   { jobId, ... }                                – when last chunk received
   */
  @Post('upload-chunk')
  @UseInterceptors(
    FileInterceptor('chunk', {
      storage: memoryStorage(),
      limits: { fileSize: CHUNK_MAX_SIZE },
    }),
  )
  async uploadChunk(
    @UploadedFile() chunk: Express.Multer.File,
    @Body('uploadId') uploadId: string,
    @Body('chunkIndex') chunkIndexStr: string,
    @Body('totalChunks') totalChunksStr: string,
    @Body('entity') entity: BulkImportEntity,
    @Body('dryRun') dryRun: string,
    @Body('categoryId') categoryId: string,
    @Body('subcategoryId') subcategoryId: string,
    @Body('fileName') fileName: string,
    @CurrentUser() user: AuthUser,
    @Res() res: Response,
  ) {
    if (!chunk?.buffer)
      throw new BadRequestException('chunk field is required');

    // ── validate fields ──
    if (!/^[0-9a-f-]{36}$/i.test(uploadId ?? ''))
      throw new BadRequestException('uploadId must be a valid UUID');

    const chunkIndex = parseInt(chunkIndexStr ?? '', 10);
    const totalChunks = parseInt(totalChunksStr ?? '', 10);

    if (!Number.isFinite(chunkIndex) || chunkIndex < 0)
      throw new BadRequestException('chunkIndex must be a non-negative integer');
    if (!Number.isFinite(totalChunks) || totalChunks < 1)
      throw new BadRequestException('totalChunks must be a positive integer');
    if (chunkIndex >= totalChunks)
      throw new BadRequestException('chunkIndex must be < totalChunks');

    // Validate entity & CSV on first chunk
    if (chunkIndex === 0) {
      if (!BULK_IMPORT_ENTITIES.includes(entity))
        throw new BadRequestException(`Invalid entity: ${entity}`);
      if (fileName && !fileName.toLowerCase().endsWith('.csv'))
        throw new BadRequestException('Only CSV files (.csv) are allowed');
    }

    // ── write chunk to temp file ──
    const importsDir = ensureImportsDir();
    const tempPath = join(importsDir, `${uploadId}.part`);

    if (chunkIndex === 0) {
      writeFileSync(tempPath, chunk.buffer);
    } else {
      if (!existsSync(tempPath))
        throw new BadRequestException(
          `Upload session ${uploadId} not found – did chunk 0 succeed?`,
        );
      appendFileSync(tempPath, chunk.buffer);
    }

    // ── if more chunks remain, acknowledge and wait ──
    if (chunkIndex < totalChunks - 1) {
      return res.status(HttpStatus.ACCEPTED).json({
        success: true,
        data: { received: chunkIndex, uploadId },
      });
    }

    // ── last chunk: rename to final CSV and start import job ──
    const finalPath = join(importsDir, `${uploadId}.csv`);
    renameSync(tempPath, finalPath);

    const fileSize = statSync(finalPath).size;
    const syntheticFile: Express.Multer.File = {
      fieldname: 'file',
      originalname: fileName || `${uploadId}.csv`,
      encoding: '7bit',
      mimetype: 'text/csv',
      path: finalPath,
      filename: `${uploadId}.csv`,
      destination: importsDir,
      size: fileSize,
      stream: null as any,
      buffer: null as any,
    };

    const job = await this.bulkImportService.createJob(
      entity,
      syntheticFile,
      user,
      {
        dryRun: dryRun === 'true',
        categoryId,
        subcategoryId,
      },
    );

    return res.status(HttpStatus.CREATED).json({ success: true, data: job });
  }

  // ─── Job status & downloads ───────────────────────────────────────────────
  @Get('jobs/:id')
  getJob(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.bulkImportService.getJob(id, user);
  }

  @Get('jobs/:id/events')
  async streamJobEvents(
    @Param('id') id: string,
    @CurrentUser() user: AuthUser,
    @Res() res: Response,
  ) {
    const job = await this.bulkImportService.getJob(id, user);

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    res.write(`data: ${JSON.stringify(job)}\n\n`);

    if (job.status === 'COMPLETED' || job.status === 'FAILED') {
      res.end();
      return;
    }

    const onProgress = (updatedJob: any) => {
      if (res.writableEnded) return;
      res.write(`data: ${JSON.stringify(updatedJob)}\n\n`);
      if (
        updatedJob.status === 'COMPLETED' ||
        updatedJob.status === 'FAILED'
      ) {
        cleanup();
        res.end();
      }
    };

    importJobEvents.on(`job:${id}`, onProgress);

    const heartbeat = setInterval(() => {
      if (res.writableEnded) {
        cleanup();
        return;
      }
      res.write(': keep-alive\n\n');
    }, 15000);

    const cleanup = () => {
      clearInterval(heartbeat);
      importJobEvents.off(`job:${id}`, onProgress);
    };

    res.on('close', cleanup);
  }

  @Get('jobs/:id/failed-csv')
  async downloadFailedCsv(
    @Param('id') id: string,
    @CurrentUser() user: AuthUser,
    @Res() res: Response,
  ) {
    const csv = await this.bulkImportService.getFailedRowsCsv(id, user);
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="failed-import-${id.slice(0, 8)}.csv"`,
    );
    res.send(csv);
  }

  @Post()
  import(@Body() dto: BulkImportDto, @CurrentUser() user: AuthUser) {
    return this.bulkImportService.import(
      dto.entity,
      dto.rows,
      dto.dryRun ?? false,
      user,
      { categoryId: dto.categoryId, subcategoryId: dto.subcategoryId },
    );
  }
}

