import { HttpStatus, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { PartnerApiError } from './partner-api-error';
import { PartnerApiMode, publicId } from './partner-api-key';
import { decodeCursor, encodeCursor, pageLimit } from './partner-api.mappers';
import type { PartnerApiCaller } from './partner-api.types';

export type StoredEvent = {
  id: number;
  publicId: string;
  type: string;
  mode: PartnerApiMode;
  data: Record<string, unknown>;
  createdAt: Date;
};

/** The body a webhook carries and `GET /events` lists, the same in both. */
export function eventEnvelope(e: StoredEvent) {
  return {
    id: e.publicId,
    type: e.type,
    mode: e.mode,
    createdAt: e.createdAt,
    data: e.data,
  };
}

/**
 * Events are written once (the dedupe key is unique per partner and mode) and
 * fanned out to every active endpoint that wants them in the same statement,
 * so an event can neither be sent twice nor be stored without its deliveries.
 */
@Injectable()
export class PartnerApiEventsService {
  constructor(private readonly dataSource: DataSource) {}

  async emit(
    partnerId: number,
    mode: PartnerApiMode,
    type: string,
    dedupeKey: string,
    data: Record<string, unknown>,
    onlyEndpointId?: number,
  ): Promise<StoredEvent | null> {
    const rows = await this.dataSource.query(
      `WITH ev AS (
         INSERT INTO partner_api_event ("publicId", "partnerId", mode, type, "dedupeKey", data)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT ("partnerId", mode, "dedupeKey") DO NOTHING
         RETURNING id, "publicId", type, mode, data, "createdAt"
       ), fan AS (
         INSERT INTO partner_webhook_delivery ("eventId", "endpointId")
         SELECT ev.id, w.id FROM ev
           JOIN partner_webhook_endpoint w
             ON w."partnerId" = $2 AND w.mode = $3 AND w."isActive"
            AND ($7::int IS NULL OR w.id = $7)
            AND ($7::int IS NOT NULL OR cardinality(w.events) = 0
                 OR $4 = ANY(w.events) OR '*' = ANY(w.events))
         RETURNING id
       )
       SELECT ev.*, (SELECT count(*) FROM fan)::int AS deliveries FROM ev`,
      [
        publicId('evt'),
        partnerId,
        mode,
        type,
        dedupeKey.slice(0, 200),
        JSON.stringify(data),
        onlyEndpointId ?? null,
      ],
    );
    if (!rows.length) return null;
    const r = rows[0];
    return {
      id: Number(r.id),
      publicId: r.publicId,
      type: r.type,
      mode: r.mode,
      data: r.data,
      createdAt: r.createdAt,
    };
  }

  emitLive(
    partnerId: number,
    type: string,
    dedupeKey: string,
    data: Record<string, unknown>,
  ) {
    return this.emit(partnerId, 'live', type, dedupeKey, data);
  }

  /** Which of these dedupe keys already have an event. */
  async existing(
    partnerId: number,
    mode: PartnerApiMode,
    keys: string[],
  ): Promise<Set<string>> {
    if (!keys.length) return new Set();
    const rows: { dedupeKey: string }[] = await this.dataSource.query(
      `SELECT "dedupeKey" FROM partner_api_event
        WHERE "partnerId" = $1 AND mode = $2 AND "dedupeKey" = ANY($3::text[])`,
      [partnerId, mode, keys],
    );
    return new Set(rows.map((r) => r.dedupeKey));
  }

  /**
   * `GET /events`: oldest first after a cursor, so a partner without a
   * webhook can poll and never miss one.
   */
  async list(caller: PartnerApiCaller, q: Record<string, string | undefined>) {
    const limit = pageLimit(q.limit, 200, 50);
    let after = decodeCursor(q.cursor);
    if (after == null && q.after) {
      const [row] = await this.dataSource.query(
        `SELECT id FROM partner_api_event WHERE "publicId" = $1 AND "partnerId" = $2 AND mode = $3`,
        [q.after, caller.partnerId, caller.mode],
      );
      if (!row) {
        throw new PartnerApiError(
          HttpStatus.BAD_REQUEST,
          'invalid_cursor',
          `Không tìm thấy sự kiện ${q.after}.`,
        );
      }
      after = Number(row.id);
    }
    const rows: StoredEvent[] = await this.dataSource.query(
      `SELECT id, "publicId", type, mode, data, "createdAt"
         FROM partner_api_event
        WHERE "partnerId" = $1 AND mode = $2
          AND ($3::bigint IS NULL OR id > $3)
          AND ($4::text IS NULL OR type = $4)
          AND type <> 'webhook.test'
        ORDER BY id ASC
        LIMIT $5`,
      [caller.partnerId, caller.mode, after, q.type || null, limit + 1],
    );
    const hasMore = rows.length > limit;
    const slice = rows.slice(0, limit);
    return {
      data: slice.map(eventEnvelope),
      hasMore,
      // Kept even at the end: poll again later from the last one seen.
      nextCursor: slice.length
        ? encodeCursor(slice[slice.length - 1].id)
        : (q.cursor ?? null),
    };
  }

  async get(caller: PartnerApiCaller, eventId: string) {
    const [row] = await this.dataSource.query(
      `SELECT id, "publicId", type, mode, data, "createdAt"
         FROM partner_api_event
        WHERE "publicId" = $1 AND "partnerId" = $2 AND mode = $3`,
      [eventId, caller.partnerId, caller.mode],
    );
    if (!row) {
      throw new PartnerApiError(
        HttpStatus.NOT_FOUND,
        'event_not_found',
        `Không tìm thấy sự kiện ${eventId}.`,
      );
    }
    return eventEnvelope(row);
  }
}
