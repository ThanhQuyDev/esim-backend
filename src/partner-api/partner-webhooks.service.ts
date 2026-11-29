import { queryReturning } from './partner-api.mappers';
import {
  BadRequestException,
  HttpStatus,
  Injectable,
  Logger,
} from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { lookup } from 'dns/promises';
import { isIP } from 'net';
import { DataSource } from 'typeorm';
import { PartnerApiError } from './partner-api-error';
import {
  PartnerApiEventsService,
  eventEnvelope,
} from './partner-api-events.service';
import {
  PartnerApiMode,
  generateWebhookSecret,
  signWebhook,
} from './partner-api-key';
import { PARTNER_API_EVENT_TYPES } from './partner-api.types';

/** Minutes before attempt 2, 3, … ; 8 attempts over about 42 hours. */
export const RETRY_MINUTES = [1, 5, 30, 120, 300, 600, 1440];
export const MAX_ATTEMPTS = RETRY_MINUTES.length + 1;
/** Consecutive failed attempts before an endpoint is switched off. */
export const DISABLE_AFTER_FAILURES = 50;
export const MAX_ENDPOINTS_PER_MODE = 5;
const TIMEOUT_MS = 10_000;

/** Loopback, private, link-local, CGNAT and other ranges no partner lives on. */
export function isPrivateAddress(ip: string): boolean {
  const v = ip.replace(/^::ffff:/i, '');
  if (isIP(v) === 4) {
    const [a, b] = v.split('.').map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }
  const lower = v.toLowerCase();
  return (
    lower === '::1' ||
    lower === '::' ||
    lower.startsWith('fc') ||
    lower.startsWith('fd') ||
    lower.startsWith('fe80')
  );
}

/**
 * The URL a partner gives is fetched by our server, so it must not reach
 * anything inside our own network: https only, no bare IPs or ports other
 * than 443, and a host that resolves only to public addresses. Checked when
 * the endpoint is saved and again before every send (DNS can change).
 */
export async function assertPublicWebhookUrl(raw: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new BadRequestException('url không hợp lệ.');
  }
  // A developer's own machine, to test deliveries against a local receiver.
  // Never on a live server, whatever the variable says.
  if (
    process.env.NODE_ENV !== 'production' &&
    process.env.PARTNER_WEBHOOK_ALLOW_LOCAL === 'true'
  ) {
    return url;
  }
  if (url.protocol !== 'https:') {
    throw new BadRequestException('Webhook chỉ nhận địa chỉ https://.');
  }
  if (url.username || url.password) {
    throw new BadRequestException(
      'url không được chứa tên đăng nhập hay mật khẩu.',
    );
  }
  if (url.port && url.port !== '443') {
    throw new BadRequestException('Webhook chỉ gửi tới cổng 443.');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host)) {
    throw new BadRequestException(
      'Hãy dùng tên miền, không dùng địa chỉ IP trực tiếp.',
    );
  }
  if (/(^|\.)(localhost|local|internal|esim\.vn)$/i.test(host)) {
    throw new BadRequestException('Tên miền này không được dùng làm webhook.');
  }
  let addresses: { address: string }[];
  try {
    addresses = await lookup(host, { all: true });
  } catch {
    throw new BadRequestException(`Không phân giải được tên miền ${host}.`);
  }
  if (!addresses.length || addresses.some((a) => isPrivateAddress(a.address))) {
    throw new BadRequestException(
      'Tên miền trỏ tới địa chỉ nội bộ, không dùng được làm webhook.',
    );
  }
  return url;
}

type EndpointRow = {
  id: number;
  partnerId: number;
  mode: PartnerApiMode;
  url: string;
  secret: string;
  events: string[];
  description: string | null;
  isActive: boolean;
  failureStreak: number;
  disabledReason: string | null;
  createdAt: Date;
  updatedAt: Date;
};

@Injectable()
export class PartnerWebhooksService {
  private readonly logger = new Logger(PartnerWebhooksService.name);
  private running = false;

  constructor(
    private readonly dataSource: DataSource,
    private readonly events: PartnerApiEventsService,
  ) {}

  private view(r: EndpointRow, withSecret = false) {
    return {
      id: Number(r.id),
      mode: r.mode,
      url: r.url,
      events: r.events?.length ? r.events : ['*'],
      description: r.description,
      isActive: r.isActive,
      disabledReason: r.disabledReason,
      failureStreak: Number(r.failureStreak),
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      ...(withSecret ? { secret: r.secret } : {}),
    };
  }

  async list(partnerId: number, mode?: PartnerApiMode) {
    const rows: EndpointRow[] = await this.dataSource.query(
      `SELECT * FROM partner_webhook_endpoint
        WHERE "partnerId" = $1 AND ($2::text IS NULL OR mode = $2)
        ORDER BY id`,
      [partnerId, mode ?? null],
    );
    return rows.map((r) => this.view(r));
  }

  async get(partnerId: number, id: number, mode?: PartnerApiMode) {
    return this.view(await this.own(partnerId, id, mode));
  }

  /** The signing secret is in this answer, and in "Xem secret" in the portal. */
  async create(
    partnerId: number,
    mode: PartnerApiMode,
    input: { url: string; events?: string[]; description?: string },
  ) {
    await assertPublicWebhookUrl(input.url);
    const [{ n }] = await this.dataSource.query(
      `SELECT count(*)::int AS n FROM partner_webhook_endpoint WHERE "partnerId" = $1 AND mode = $2`,
      [partnerId, mode],
    );
    if (Number(n) >= MAX_ENDPOINTS_PER_MODE) {
      throw new BadRequestException(
        `Tối đa ${MAX_ENDPOINTS_PER_MODE} địa chỉ webhook cho mỗi môi trường.`,
      );
    }
    const [row] = await this.dataSource.query(
      `INSERT INTO partner_webhook_endpoint ("partnerId", mode, url, secret, events, description)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [
        partnerId,
        mode,
        input.url,
        generateWebhookSecret(),
        this.cleanEvents(input.events),
        input.description ?? null,
      ],
    );
    return this.view(row, true);
  }

  async update(
    partnerId: number,
    id: number,
    input: {
      url?: string;
      events?: string[];
      description?: string;
      isActive?: boolean;
    },
    mode?: PartnerApiMode,
  ) {
    await this.own(partnerId, id, mode);
    if (input.url) await assertPublicWebhookUrl(input.url);
    const [row] = await queryReturning(
      this.dataSource,
      `UPDATE partner_webhook_endpoint
          SET url = COALESCE($3, url),
              events = COALESCE($4, events),
              description = COALESCE($5, description),
              "isActive" = COALESCE($6, "isActive"),
              -- Switched back on by the partner: start counting afresh.
              "failureStreak" = CASE WHEN $6 IS TRUE THEN 0 ELSE "failureStreak" END,
              "disabledReason" = CASE WHEN $6 IS TRUE THEN NULL ELSE "disabledReason" END,
              "updatedAt" = now()
        WHERE id = $1 AND "partnerId" = $2
        RETURNING *`,
      [
        id,
        partnerId,
        input.url ?? null,
        input.events ? this.cleanEvents(input.events) : null,
        input.description ?? null,
        input.isActive ?? null,
      ],
    );
    return this.view(row);
  }

  async remove(partnerId: number, id: number, mode?: PartnerApiMode) {
    await this.own(partnerId, id, mode);
    await this.dataSource.query(
      `DELETE FROM partner_webhook_endpoint WHERE id = $1 AND "partnerId" = $2`,
      [id, partnerId],
    );
    return { id, deleted: true };
  }

  async rotateSecret(partnerId: number, id: number, mode?: PartnerApiMode) {
    await this.own(partnerId, id, mode);
    const [row] = await queryReturning(
      this.dataSource,
      `UPDATE partner_webhook_endpoint SET secret = $3, "updatedAt" = now()
        WHERE id = $1 AND "partnerId" = $2 RETURNING *`,
      [id, partnerId, generateWebhookSecret()],
    );
    return this.view(row, true);
  }

  async revealSecret(partnerId: number, id: number) {
    const row = await this.own(partnerId, id);
    return { id: Number(row.id), secret: row.secret };
  }

  /** Sends a `webhook.test` event now and answers with what the server said. */
  async sendTest(partnerId: number, id: number, mode?: PartnerApiMode) {
    const endpoint = await this.own(partnerId, id, mode);
    const event = await this.events.emit(
      partnerId,
      endpoint.mode,
      'webhook.test',
      `webhook.test:${id}:${Date.now()}:${Math.random()}`,
      {
        message:
          'Đây là sự kiện thử từ esim.vn. Máy chủ của bạn đã nhận được webhook.',
      },
      id,
    );
    const [delivery] = await this.dataSource.query(
      `SELECT id FROM partner_webhook_delivery WHERE "eventId" = $1 AND "endpointId" = $2`,
      [event!.id, id],
    );
    // A test is not retried: the partner is looking at the answer.
    await this.dataSource.query(
      `UPDATE partner_webhook_delivery SET "nextAttemptAt" = NULL WHERE id = $1`,
      [delivery.id],
    );
    const result = await this.attempt(Number(delivery.id), { final: true });
    return { eventId: event!.publicId, ...result };
  }

  async deliveries(
    partnerId: number,
    id: number,
    opts: { limit?: number; status?: string } = {},
    mode?: PartnerApiMode,
  ) {
    await this.own(partnerId, id, mode);
    const limit = Math.min(Math.max(Number(opts.limit) || 50, 1), 200);
    const rows = await this.dataSource.query(
      `SELECT d.id, d.status, d.attempts, d."nextAttemptAt", d."lastStatusCode",
              d."lastError", d."lastResponseBody", d."lastAttemptAt", d."deliveredAt",
              d."createdAt", e."publicId" AS "eventId", e.type AS "eventType"
         FROM partner_webhook_delivery d
         JOIN partner_api_event e ON e.id = d."eventId"
        WHERE d."endpointId" = $1 AND ($2::text IS NULL OR d.status = $2)
        ORDER BY d.id DESC
        LIMIT $3`,
      [id, opts.status || null, limit],
    );
    return {
      data: rows.map((r: Record<string, any>) => ({
        id: Number(r.id),
        eventId: r.eventId,
        eventType: r.eventType,
        status: r.status,
        attempts: Number(r.attempts),
        nextAttemptAt: r.nextAttemptAt,
        lastStatusCode:
          r.lastStatusCode == null ? null : Number(r.lastStatusCode),
        lastError: r.lastError,
        lastResponseBody: r.lastResponseBody,
        lastAttemptAt: r.lastAttemptAt,
        deliveredAt: r.deliveredAt,
        createdAt: r.createdAt,
      })),
    };
  }

  async redeliver(
    partnerId: number,
    endpointId: number,
    deliveryId: number,
    mode?: PartnerApiMode,
  ) {
    await this.own(partnerId, endpointId, mode);
    const rows = await queryReturning(
      this.dataSource,
      `UPDATE partner_webhook_delivery
          SET status = 'pending', attempts = 0, "nextAttemptAt" = now()
        WHERE id = $1 AND "endpointId" = $2
        RETURNING id`,
      [deliveryId, endpointId],
    );
    if (!rows.length) {
      throw new PartnerApiError(
        HttpStatus.NOT_FOUND,
        'delivery_not_found',
        'Không tìm thấy lần gửi này.',
      );
    }
    return this.attempt(deliveryId);
  }

  private cleanEvents(events?: string[]): string[] {
    const list = [...new Set((events ?? []).map(String))];
    if (!list.length || list.includes('*')) return [];
    const known = new Set<string>(PARTNER_API_EVENT_TYPES);
    const bad = list.find((e) => !known.has(e));
    if (bad) throw new BadRequestException(`Sự kiện "${bad}" không tồn tại.`);
    return list;
  }

  private async own(
    partnerId: number,
    id: number,
    mode?: PartnerApiMode,
  ): Promise<EndpointRow> {
    const [row] = await this.dataSource.query(
      `SELECT * FROM partner_webhook_endpoint
        WHERE id = $1 AND "partnerId" = $2 AND ($3::text IS NULL OR mode = $3)`,
      [id, partnerId, mode ?? null],
    );
    if (!row) {
      throw new PartnerApiError(
        HttpStatus.NOT_FOUND,
        'webhook_not_found',
        'Không tìm thấy webhook này.',
      );
    }
    return row;
  }

  // ------------------------------------------------------------ dispatcher

  @Interval(10_000)
  async dispatchDue(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      // Claim a batch: moving nextAttemptAt ahead means a second process (or
      // a slow previous tick) does not pick the same rows.
      const claimed: { id: string }[] = await queryReturning(
        this.dataSource,
        `UPDATE partner_webhook_delivery d
            SET "nextAttemptAt" = now() + interval '2 minutes'
          WHERE d.id IN (
            SELECT id FROM partner_webhook_delivery
             WHERE status = 'pending' AND "nextAttemptAt" <= now()
             ORDER BY "nextAttemptAt"
             LIMIT 25
             FOR UPDATE SKIP LOCKED)
          RETURNING d.id`,
      );
      await Promise.all(claimed.map((c) => this.attempt(Number(c.id))));
    } catch (err) {
      this.logger.error(`dispatchDue: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  /** One attempt at one delivery. Never throws. */
  async attempt(
    deliveryId: number,
    opts: { final?: boolean } = {},
  ): Promise<{
    delivered: boolean;
    statusCode: number | null;
    error: string | null;
    durationMs: number;
  }> {
    const started = Date.now();
    const [row] = await this.dataSource.query(
      `SELECT d.id, d.attempts, w.id AS "endpointId", w.url, w.secret, w."isActive",
              e.id AS "eventDbId", e."publicId", e.type, e.mode, e.data, e."createdAt"
         FROM partner_webhook_delivery d
         JOIN partner_webhook_endpoint w ON w.id = d."endpointId"
         JOIN partner_api_event e ON e.id = d."eventId"
        WHERE d.id = $1`,
      [deliveryId],
    );
    if (!row)
      return {
        delivered: false,
        statusCode: null,
        error: 'not found',
        durationMs: 0,
      };
    if (!row.isActive && !opts.final) {
      await this.dataSource.query(
        `UPDATE partner_webhook_delivery SET status = 'failed', "lastError" = 'Webhook đang tắt', "nextAttemptAt" = NULL WHERE id = $1`,
        [deliveryId],
      );
      return {
        delivered: false,
        statusCode: null,
        error: 'Webhook đang tắt',
        durationMs: 0,
      };
    }

    const body = JSON.stringify(
      eventEnvelope({
        id: row.eventDbId,
        publicId: row.publicId,
        type: row.type,
        mode: row.mode,
        data: row.data,
        createdAt: row.createdAt,
      }),
    );
    const timestamp = Math.floor(Date.now() / 1000);
    let statusCode: number | null = null;
    let error: string | null = null;
    let responseText: string | null = null;
    try {
      await assertPublicWebhookUrl(row.url);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
      try {
        const res = await fetch(row.url, {
          method: 'POST',
          redirect: 'manual',
          signal: controller.signal,
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': 'esim.vn-webhooks/1.0',
            'X-Esim-Event': row.type,
            'X-Esim-Event-Id': row.publicId,
            'X-Esim-Delivery': String(deliveryId),
            'X-Esim-Signature': signWebhook(row.secret, body, timestamp),
          },
          body,
        });
        statusCode = res.status;
        responseText = (await res.text().catch(() => '')).slice(0, 1000);
        if (statusCode < 200 || statusCode >= 300) {
          error =
            statusCode >= 300 && statusCode < 400
              ? `Máy chủ trả ${statusCode} (chuyển hướng không được theo)`
              : `Máy chủ trả ${statusCode}`;
        }
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      const e = err as Error;
      error =
        e.name === 'AbortError'
          ? `Quá ${TIMEOUT_MS / 1000} giây không phản hồi`
          : (e.message || 'Không kết nối được').slice(0, 500);
    }

    const delivered = error == null;
    const attempts = Number(row.attempts) + 1;
    const giveUp = !delivered && (opts.final || attempts >= MAX_ATTEMPTS);
    const nextMinutes = RETRY_MINUTES[attempts - 1] ?? null;
    await this.dataSource.query(
      `UPDATE partner_webhook_delivery
          SET attempts = $2,
              status = $3::text,
              "lastStatusCode" = $4,
              "lastError" = $5,
              "lastResponseBody" = $6,
              "lastAttemptAt" = now(),
              "deliveredAt" = CASE WHEN $3::text = 'succeeded' THEN now() ELSE NULL END,
              "nextAttemptAt" = CASE WHEN $3::text = 'pending' THEN now() + ($7::int * interval '1 minute') ELSE NULL END
        WHERE id = $1`,
      [
        deliveryId,
        attempts,
        delivered ? 'succeeded' : giveUp ? 'failed' : 'pending',
        statusCode,
        error,
        responseText,
        nextMinutes ?? 0,
      ],
    );
    if (row.type !== 'webhook.test') {
      await this.dataSource.query(
        `UPDATE partner_webhook_endpoint
            SET "failureStreak" = CASE WHEN $2 THEN 0 ELSE "failureStreak" + 1 END,
                "isActive" = CASE WHEN NOT $2 AND "failureStreak" + 1 >= $3::int THEN false ELSE "isActive" END,
                "disabledReason" = CASE WHEN NOT $2 AND "failureStreak" + 1 >= $3::int
                  THEN 'Tự tắt sau ' || $3::text || ' lần gửi lỗi liên tiếp. Sửa máy chủ rồi bật lại.'
                  ELSE "disabledReason" END
          WHERE id = $1`,
        [row.endpointId, delivered, DISABLE_AFTER_FAILURES],
      );
    }
    return { delivered, statusCode, error, durationMs: Date.now() - started };
  }
}
