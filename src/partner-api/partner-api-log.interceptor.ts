import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { HTTP_CODE_METADATA } from '@nestjs/common/constants';
import type { Response } from 'express';
import { Observable } from 'rxjs';
import { tap } from 'rxjs/operators';
import { PartnerApiRequestLogService } from './partner-api-request-log.service';
import type { PartnerApiRequest } from './partner-api.types';

/** Logs the calls that succeed; `PartnerApiExceptionFilter` logs the rest. */
@Injectable()
export class PartnerApiLogInterceptor implements NestInterceptor {
  constructor(private readonly requestLog: PartnerApiRequestLogService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const http = context.switchToHttp();
    const req = http.getRequest<
      PartnerApiRequest & {
        method: string;
        headers: Record<string, string | string[] | undefined>;
      }
    >();
    const res = http.getResponse<Response>();
    // The status is written to the response after this runs; `@HttpCode`
    // says what it will be.
    const declared = Reflect.getMetadata(
      HTTP_CODE_METADATA,
      context.getHandler(),
    ) as number | undefined;
    return next.handle().pipe(
      tap(() => {
        void this.requestLog.record(req, declared ?? res.statusCode);
      }),
    );
  }
}
