import {
  CanActivate,
  ExecutionContext,
  HttpStatus,
  Injectable,
  SetMetadata,
  createParamDecorator,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { randomUUID } from 'crypto';
import type { Request, Response } from 'express';
import { clientIp } from '../tickets/ticket-spam-guard';
import { PartnerApiError } from './partner-api-error';
import { apiKeyMode, ipMatches, readApiKey } from './partner-api-key';
import { PartnerApiKeysService } from './partner-api-keys.service';
import { PartnerApiRateLimiter, RateBucket } from './partner-api-rate-limit';
import type { PartnerApiCaller, PartnerApiRequest } from './partner-api.types';

export const RATE_BUCKET = 'partnerApiRateBucket';
/** Put a route in a stricter rate-limit bucket than `default`. */
export const PartnerApiRate = (bucket: RateBucket) =>
  SetMetadata(RATE_BUCKET, bucket);

export const PartnerApiCallerParam = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): PartnerApiCaller =>
    ctx.switchToHttp().getRequest<PartnerApiRequest>().partnerApi!,
);

const REFUSALS: Record<string, [number, string]> = {
  key_revoked: [
    HttpStatus.UNAUTHORIZED,
    'API key này đã bị thu hồi. Hãy tạo key mới trong Cổng đối tác.',
  ],
  api_not_enabled: [
    HttpStatus.FORBIDDEN,
    'Tài khoản chưa được bật kết nối API. Vui lòng liên hệ esim.vn.',
  ],
  account_inactive: [
    HttpStatus.FORBIDDEN,
    'Tài khoản đối tác đang tạm khóa hoặc chưa được duyệt.',
  ],
};

@Injectable()
export class PartnerApiKeyGuard implements CanActivate {
  private readonly limiter = new PartnerApiRateLimiter();

  constructor(
    private readonly keys: PartnerApiKeysService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context
      .switchToHttp()
      .getRequest<Request & PartnerApiRequest>();
    const res = context.switchToHttp().getResponse<Response>();
    req.partnerApiStartedAt = Date.now();
    req.partnerApiRequestId = `req_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
    res.setHeader('X-Request-Id', req.partnerApiRequestId);

    const key = readApiKey(req.headers as Record<string, unknown>);
    if (!key) {
      throw new PartnerApiError(
        HttpStatus.UNAUTHORIZED,
        'missing_api_key',
        'Thiếu API key. Gửi key trong header "Authorization: Bearer <key>".',
      );
    }
    if (!apiKeyMode(key)) {
      throw new PartnerApiError(
        HttpStatus.UNAUTHORIZED,
        'invalid_api_key',
        'API key không đúng định dạng.',
      );
    }
    const resolved = await this.keys.resolve(key);
    if (!resolved) {
      throw new PartnerApiError(
        HttpStatus.UNAUTHORIZED,
        'invalid_api_key',
        'API key không tồn tại.',
      );
    }
    const refusal = this.keys.isPartnerUsable(resolved);
    if (refusal) {
      const [status, message] = REFUSALS[refusal];
      throw new PartnerApiError(status, refusal, message);
    }

    const ip = clientIp(req);
    if (
      resolved.ipAllowlist.length &&
      !resolved.ipAllowlist.some((rule) => ipMatches(ip, rule))
    ) {
      throw new PartnerApiError(
        HttpStatus.FORBIDDEN,
        'ip_not_allowed',
        `Địa chỉ IP ${ip} không nằm trong danh sách IP được phép của key này.`,
      );
    }

    req.partnerApi = {
      partnerId: resolved.partnerId,
      userId: resolved.userId,
      keyId: resolved.keyId,
      mode: resolved.mode,
      partnerName: resolved.partnerName,
    };
    res.setHeader('X-Esim-Mode', resolved.mode);

    const buckets: RateBucket[] = ['default'];
    const extra = this.reflector.get<RateBucket | undefined>(
      RATE_BUCKET,
      context.getHandler(),
    );
    if (extra && extra !== 'default') buckets.push(extra);
    for (const bucket of buckets) {
      const r = this.limiter.hit(resolved.keyId, bucket);
      res.setHeader('X-RateLimit-Limit', String(r.limit));
      res.setHeader('X-RateLimit-Remaining', String(r.remaining));
      res.setHeader('X-RateLimit-Reset', String(r.resetSec));
      if (!r.allowed) {
        res.setHeader('Retry-After', String(r.resetSec));
        throw new PartnerApiError(
          HttpStatus.TOO_MANY_REQUESTS,
          'rate_limited',
          `Gọi quá nhanh: tối đa ${r.limit} lần mỗi phút cho nhóm này. Thử lại sau ${r.resetSec} giây.`,
        );
      }
    }

    this.keys.touch(resolved.keyId, ip);
    return true;
  }
}
