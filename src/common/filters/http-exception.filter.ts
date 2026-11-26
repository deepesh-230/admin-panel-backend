import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Response } from 'express';

/** Multer attaches a `code` string to its errors – e.g. LIMIT_FILE_SIZE. */
interface MulterError extends Error {
  code?: string;
  field?: string;
}

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name);

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();

    const rawMessage =
      exception instanceof HttpException
        ? undefined
        : exception instanceof Error
          ? exception.message
          : String(exception);

    // ── Multer transport errors (file too large, too many files, …) ──────────
    const multerCode = (exception as MulterError)?.code;
    const isMulterError =
      typeof multerCode === 'string' && multerCode.startsWith('LIMIT_');

    if (isMulterError) {
      const friendlyMessage =
        multerCode === 'LIMIT_FILE_SIZE'
          ? 'The uploaded file is too large for a single request. Please use chunked upload (the browser will do this automatically for files > 20 MB).'
          : multerCode === 'LIMIT_UNEXPECTED_FILE'
            ? 'Unexpected form field. Use the "file" or "chunk" field name.'
            : `Upload rejected (${multerCode}). Check file size and type.`;

      if (!response.headersSent) {
        response.status(HttpStatus.PAYLOAD_TOO_LARGE).json({
          success: false,
          message: friendlyMessage,
          error: { code: multerCode },
        });
      }
      return;
    }

    const isPoolExhausted =
      typeof rawMessage === 'string' &&
      (rawMessage.includes('EMAXCONN') ||
        rawMessage.includes('max clients') ||
        rawMessage.includes('Too many database connections') ||
        rawMessage.includes('remaining connection slots'));

    const status =
      exception instanceof HttpException
        ? exception.getStatus()
        : isPoolExhausted
          ? HttpStatus.SERVICE_UNAVAILABLE
          : HttpStatus.INTERNAL_SERVER_ERROR;

    const exceptionResponse =
      exception instanceof HttpException ? exception.getResponse() : null;

    let message = isPoolExhausted
      ? 'Database is busy (connection pool exhausted). Retry in a moment.'
      : 'Internal server error';
    let code = isPoolExhausted ? 'DB_POOL_EXHAUSTED' : 'INTERNAL_ERROR';

    if (typeof exceptionResponse === 'string') {
      message = exceptionResponse;
    } else if (exceptionResponse && typeof exceptionResponse === 'object') {
      const body = exceptionResponse as Record<string, unknown>;
      if (Array.isArray(body.message)) {
        message = body.message.join(', ');
      } else if (typeof body.message === 'string') {
        message = body.message;
      }
      if (typeof body.error === 'string') {
        code = body.error.toUpperCase().replace(/\s+/g, '_');
      }
    } else if (exception instanceof Error && !isPoolExhausted) {
      message = exception.message;
    }

    if (!(exception instanceof HttpException)) {
      this.logger.error(rawMessage || message);
    }

    // Ensure CORS-friendly JSON even on unexpected DB/process failures.
    if (!response.headersSent) {
      response.status(status).json({
        success: false,
        message,
        error: { code },
      });
    }
  }
}
