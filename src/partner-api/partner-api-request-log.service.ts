import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { DataSource } from 'typeorm';
import { clientIp } from '../tickets/ticket-spam-guard';
import type { PartnerApiRequest } from './partner-api.types';

type LoggableRequest = PartnerApiRequest & {
  method: string;
  originalUrl?: string;
  url?: string;
  headers: Record<string, string | string[] | undefined>;
  ip?: string;
};

/** "Nhật ký gọi API" in the portal: one row per call, kept 30 days. */
@Injectable()
export class PartnerApiRequestLogService {
  private readonly logger = new Logger(PartnerApiRequestLogService.name);

  constructor(private readonly dataSource: DataSource) {}

  async record(
    req: LoggableRequest,
    statusCode: number,
    errorCode: string | null = null,
  ): Promise<void> {
    const caller = req.partnerApi;
    // A call with no valid key belongs to no partner: nothing to show anyone.
    if (!caller) return;
    try {
      const path = String(req.originalUrl ?? req.url ?? '').split('?')[0];
      await this.dataSource.query(
        `INSERT INTO partner_api_request_log
           ("partnerId", "apiKeyId", mode, method, path, "statusCode",
            "errorCode", "durationMs", ip, "requestId")
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          caller.partnerId,
          caller.keyId,
          caller.mode,
          req.method,
          path.slice(0, 300),
          statusCode,
          errorCode,
          Math.max(0, Date.now() - (req.partnerApiStartedAt ?? Date.now())),
          clientIp(req).slice(0, 64),
          req.partnerApiRequestId ?? '',
        ],
      );
    } catch (err) {
      this.logger.warn(`request log: ${(err as Error).message}`);
    }
  }

  async list(
    partnerId: number,
    opts: { limit?: number; onlyErrors?: boolean } = {},
  ) {
    const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
    const rows = await this.dataSource.query(
      `SELECT l.id, l.mode, l.method, l.path, l."statusCode", l."errorCode",
              l."durationMs", l.ip, l."requestId", l."createdAt",
              k.name AS "keyName", k.prefix AS "keyPrefix"
         FROM partner_api_request_log l
         LEFT JOIN partner_api_key k ON k.id = l."apiKeyId"
        WHERE l."partnerId" = $1 ${opts.onlyErrors ? 'AND l."statusCode" >= 400' : ''}
        ORDER BY l.id DESC
        LIMIT $2`,
      [partnerId, limit],
    );
    return rows.map((r: Record<string, unknown>) => ({
      id: Number(r.id),
      mode: r.mode,
      method: r.method,
      path: r.path,
      statusCode: Number(r.statusCode),
      errorCode: r.errorCode ?? null,
      durationMs: Number(r.durationMs),
      ip: r.ip ?? null,
      requestId: r.requestId,
      keyName: r.keyName ?? null,
      keyPrefix: r.keyPrefix ?? null,
      createdAt: r.createdAt,
    }));
  }

  @Cron(CronExpression.EVERY_DAY_AT_3AM)
  async prune(): Promise<void> {
    try {
      await this.dataSource.query(
        `DELETE FROM partner_api_request_log WHERE "createdAt" < now() - interval '30 days'`,
      );
      await this.dataSource.query(
        `DELETE FROM partner_api_idempotency WHERE "createdAt" < now() - interval '7 days'`,
      );
    } catch (err) {
      this.logger.warn(`prune: ${(err as Error).message}`);
    }
  }
}
