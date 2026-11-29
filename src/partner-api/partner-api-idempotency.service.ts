import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { PartnerApiError, toPartnerApiError } from './partner-api-error';
import { requestFingerprint } from './partner-api-key';
import type { PartnerApiCaller } from './partner-api.types';

export type IdempotentResult<T> = {
  status: number;
  body: T;
  replayed: boolean;
};

const UNKNOWN_OUTCOME = {
  error: {
    code: 'outcome_unknown',
    message:
      'Lần gọi trước với Idempotency-Key này bị lỗi giữa chừng nên chưa rõ đơn đã được tạo hay chưa. Hãy tra GET /orders?externalRef=… trước khi đặt lại bằng key mới.',
  },
};

/**
 * `Idempotency-Key` on the calls that spend money. A network timeout on the
 * partner's side must never buy twice: the same key with the same body gets
 * the first answer back, and the same key with another body is refused.
 *
 * A refusal (4xx) is forgotten, so the partner can fix the cause — top up the
 * wallet — and send the same key again. A crash (5xx) is not: money may have
 * moved, so the key answers "outcome unknown" instead of trying again.
 */
@Injectable()
export class PartnerApiIdempotencyService {
  constructor(private readonly dataSource: DataSource) {}

  async run<T>(
    caller: PartnerApiCaller,
    key: string | undefined,
    endpoint: string,
    body: unknown,
    successStatus: number,
    fn: () => Promise<T>,
  ): Promise<IdempotentResult<T>> {
    const clean = key?.trim();
    if (!clean) {
      return { status: successStatus, body: await fn(), replayed: false };
    }
    if (clean.length > 255) {
      throw new PartnerApiError(
        HttpStatus.BAD_REQUEST,
        'invalid_idempotency_key',
        'Idempotency-Key dài tối đa 255 ký tự.',
      );
    }
    const hash = requestFingerprint('POST', endpoint, body);
    const inserted = await this.dataSource.query(
      `INSERT INTO partner_api_idempotency ("partnerId", mode, key, endpoint, "requestHash")
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT ("partnerId", mode, key) DO NOTHING
       RETURNING id`,
      [caller.partnerId, caller.mode, clean, endpoint, hash],
    );

    if (!inserted.length) {
      const [prev] = await this.dataSource.query(
        `SELECT endpoint, "requestHash", "statusCode", "responseBody", "createdAt"
           FROM partner_api_idempotency
          WHERE "partnerId" = $1 AND mode = $2 AND key = $3`,
        [caller.partnerId, caller.mode, clean],
      );
      if (!prev) {
        // Deleted between the two queries (a refusal being forgotten): go again.
        return this.run(caller, key, endpoint, body, successStatus, fn);
      }
      if (prev.requestHash !== hash) {
        throw new PartnerApiError(
          HttpStatus.UNPROCESSABLE_ENTITY,
          'idempotency_key_reused',
          'Idempotency-Key này đã được dùng cho một yêu cầu khác. Mỗi đơn mới cần một key mới.',
        );
      }
      if (prev.statusCode == null) {
        const ageMs = Date.now() - new Date(prev.createdAt).getTime();
        if (ageMs < 5 * 60_000) {
          throw new PartnerApiError(
            HttpStatus.CONFLICT,
            'request_in_progress',
            'Yêu cầu với Idempotency-Key này đang được xử lý. Đợi vài giây rồi gọi lại.',
          );
        }
        throw new HttpException(UNKNOWN_OUTCOME.error, HttpStatus.CONFLICT);
      }
      return {
        status: Number(prev.statusCode),
        body: prev.responseBody as T,
        replayed: true,
      };
    }

    const id = inserted[0].id;
    try {
      const result = await fn();
      await this.dataSource.query(
        `UPDATE partner_api_idempotency SET "statusCode" = $2, "responseBody" = $3 WHERE id = $1`,
        [id, successStatus, JSON.stringify(result ?? null)],
      );
      return { status: successStatus, body: result, replayed: false };
    } catch (err) {
      const status = toPartnerApiError(err).status;
      if (status < 500) {
        await this.dataSource.query(
          `DELETE FROM partner_api_idempotency WHERE id = $1`,
          [id],
        );
      } else {
        await this.dataSource.query(
          `UPDATE partner_api_idempotency SET "statusCode" = 409, "responseBody" = $2 WHERE id = $1`,
          [id, JSON.stringify(UNKNOWN_OUTCOME)],
        );
      }
      throw err;
    }
  }
}
