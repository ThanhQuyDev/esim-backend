import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import type { PartnerApiRequest } from './partner-api.types';
import { PartnerApiRequestLogService } from './partner-api-request-log.service';

/**
 * An error the partner's code can branch on: `code` never changes once
 * documented, `message` is for a person and may be reworded.
 */
export class PartnerApiError extends HttpException {
  constructor(
    status: number,
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super({ code, message, details }, status);
  }
}

const STATUS_CODES: Record<number, string> = {
  400: 'bad_request',
  401: 'unauthorized',
  403: 'forbidden',
  404: 'not_found',
  409: 'conflict',
  422: 'validation_failed',
  429: 'rate_limited',
};

export type PartnerApiErrorBody = {
  error: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
  requestId: string | null;
};

/** The error body and status for anything thrown on a partner API route. */
export function toPartnerApiError(exception: unknown): {
  status: number;
  code: string;
  message: string;
  details?: Record<string, unknown>;
} {
  if (exception instanceof PartnerApiError) {
    return {
      status: exception.getStatus(),
      code: exception.code,
      message: exception.message,
      details: exception.details,
    };
  }
  if (exception instanceof HttpException) {
    const status = exception.getStatus();
    const body = exception.getResponse() as
      | string
      | { message?: unknown; errors?: Record<string, unknown> };
    if (
      status === HttpStatus.UNPROCESSABLE_ENTITY &&
      typeof body === 'object'
    ) {
      return {
        status,
        code: 'validation_failed',
        message:
          'Dữ liệu gửi lên không hợp lệ. Xem "details" để biết trường nào sai.',
        details: body.errors ?? undefined,
      };
    }
    const raw =
      typeof body === 'string'
        ? body
        : Array.isArray(body?.message)
          ? body.message.join('; ')
          : typeof body?.message === 'string'
            ? body.message
            : exception.message;
    // A supplier being down: the portal's own words for it ("Hệ thống đang
    // bị gián đoạn…") are written for the partner and name no supplier.
    if (status === HttpStatus.SERVICE_UNAVAILABLE && raw) {
      return { status, code: 'service_unavailable', message: raw };
    }
    if (status >= 500) {
      return {
        status,
        code: 'internal_error',
        message: 'Hệ thống esim.vn đang gặp lỗi. Vui lòng thử lại sau ít phút.',
      };
    }
    return {
      status,
      code: STATUS_CODES[status] ?? 'request_rejected',
      // A business refusal from the portal's own code ("Gói này chưa có giá
      // vốn…") is already written for the partner: pass it on.
      message: raw,
    };
  }
  return {
    status: HttpStatus.INTERNAL_SERVER_ERROR,
    code: 'internal_error',
    message: 'Hệ thống esim.vn đang gặp lỗi. Vui lòng thử lại sau ít phút.',
  };
}

@Catch()
export class PartnerApiExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger('PartnerApi');

  constructor(private readonly requestLog: PartnerApiRequestLogService) {}

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const req = ctx.getRequest<Request & PartnerApiRequest>();
    const res = ctx.getResponse<Response>();
    const err = toPartnerApiError(exception);
    if (err.status >= 500) {
      this.logger.error(
        `${req.method} ${req.originalUrl} ${req.partnerApiRequestId ?? ''}: ${(exception as Error)?.stack ?? exception}`,
      );
    }
    // A 400 business refusal is still "bad_request" by status; give the
    // common one its own code so code can branch without reading text.
    const code =
      err.code === 'bad_request' && /số dư|không đủ tiền/i.test(err.message)
        ? 'insufficient_balance'
        : err.code;
    const body: PartnerApiErrorBody = {
      error: {
        code,
        message: err.message,
        ...(err.details ? { details: err.details } : {}),
      },
      requestId: req.partnerApiRequestId ?? null,
    };
    void this.requestLog.record(req, err.status, code);
    if (!res.headersSent) res.status(err.status).json(body);
  }
}
