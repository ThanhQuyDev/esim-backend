import { queryReturning } from './partner-api.mappers';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import { PartnerStatusEnum, PartnerTypeEnum } from '../partners/partners.enum';
import {
  PartnerApiMode,
  generateApiKey,
  hashApiKey,
  isValidIpRule,
} from './partner-api-key';
import type { PartnerApiCaller } from './partner-api.types';

/** Live keys a partner may hold at once; test keys share the same cap. */
export const MAX_KEYS_PER_MODE = 5;

type KeyRow = {
  id: number;
  partnerId: number;
  name: string;
  mode: PartnerApiMode;
  prefix: string;
  lastFour: string;
  ipAllowlist: string[];
  lastUsedAt: Date | null;
  lastUsedIp: string | null;
  revokedAt: Date | null;
  createdAt: Date;
};

export type ResolvedKey = PartnerApiCaller & {
  ipAllowlist: string[];
  partnerStatus: string;
  partnerType: string;
  apiEnabled: boolean;
  revoked: boolean;
};

@Injectable()
export class PartnerApiKeysService {
  /** Hash → caller, for 30 s: every call would otherwise hit the database. */
  private readonly cache = new Map<
    string,
    { at: number; key: ResolvedKey | null }
  >();
  private readonly touched = new Map<number, number>();

  constructor(private readonly dataSource: DataSource) {}

  /** The partner's API access, as the portal's "Kết nối API" page opens with. */
  async access(partnerId: number) {
    const [row] = await this.dataSource.query(
      `SELECT "apiEnabled", "apiEnabledAt", "partnerType", status
         FROM partner WHERE id = $1`,
      [partnerId],
    );
    if (!row) throw new NotFoundException('Không tìm thấy đối tác.');
    return {
      enabled: Boolean(row.apiEnabled),
      enabledAt: row.apiEnabledAt ?? null,
      eligible: row.partnerType === PartnerTypeEnum.DISTRIBUTION,
    };
  }

  async list(partnerId: number) {
    const rows: KeyRow[] = await this.dataSource.query(
      `SELECT id, "partnerId", name, mode, prefix, "lastFour", "ipAllowlist",
              "lastUsedAt", "lastUsedIp", "revokedAt", "createdAt"
         FROM partner_api_key
        WHERE "partnerId" = $1
        ORDER BY "revokedAt" IS NOT NULL, id DESC`,
      [partnerId],
    );
    return rows.map((r) => this.view(r));
  }

  private view(r: KeyRow) {
    return {
      id: Number(r.id),
      name: r.name,
      mode: r.mode,
      // What the list shows: esk_live_AbCd…wxyz
      maskedKey: `${r.prefix}…${r.lastFour}`,
      ipAllowlist: r.ipAllowlist ?? [],
      lastUsedAt: r.lastUsedAt,
      lastUsedIp: r.lastUsedIp,
      revokedAt: r.revokedAt,
      createdAt: r.createdAt,
      active: !r.revokedAt,
    };
  }

  /** The full key is in this answer and nowhere else, ever. */
  async create(
    partnerId: number,
    userId: number,
    input: { name: string; mode: PartnerApiMode; ipAllowlist?: string[] },
  ) {
    const access = await this.access(partnerId);
    if (!access.eligible) {
      throw new ForbiddenException(
        'API chỉ dành cho đối tác phân phối mua eSIM bằng ví ký quỹ.',
      );
    }
    if (!access.enabled) {
      throw new ForbiddenException(
        'Tài khoản chưa được bật kết nối API. Vui lòng liên hệ esim.vn để được mở.',
      );
    }
    const [{ n }] = await this.dataSource.query(
      `SELECT count(*)::int AS n FROM partner_api_key
        WHERE "partnerId" = $1 AND mode = $2 AND "revokedAt" IS NULL`,
      [partnerId, input.mode],
    );
    if (Number(n) >= MAX_KEYS_PER_MODE) {
      throw new BadRequestException(
        `Mỗi tài khoản có tối đa ${MAX_KEYS_PER_MODE} key ${input.mode === 'live' ? 'thật' : 'thử nghiệm'} đang dùng. Hãy thu hồi key cũ trước.`,
      );
    }
    const ipAllowlist = this.cleanAllowlist(input.ipAllowlist);
    const generated = generateApiKey(input.mode);
    const [row] = await this.dataSource.query(
      `INSERT INTO partner_api_key
         ("partnerId", name, mode, prefix, "keyHash", "lastFour", "ipAllowlist", "createdByUserId")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id, "partnerId", name, mode, prefix, "lastFour", "ipAllowlist",
                 "lastUsedAt", "lastUsedIp", "revokedAt", "createdAt"`,
      [
        partnerId,
        input.name.trim().slice(0, 100),
        input.mode,
        generated.prefix,
        generated.hash,
        generated.lastFour,
        ipAllowlist,
        userId,
      ],
    );
    return { ...this.view(row), key: generated.key };
  }

  async update(
    partnerId: number,
    keyId: number,
    input: { name?: string; ipAllowlist?: string[] },
  ) {
    const existing = await this.own(partnerId, keyId);
    if (existing.revokedAt) {
      throw new BadRequestException('Key đã bị thu hồi, không sửa được nữa.');
    }
    const [row] = await queryReturning(
      this.dataSource,
      `UPDATE partner_api_key
          SET name = COALESCE($3, name),
              "ipAllowlist" = COALESCE($4, "ipAllowlist")
        WHERE id = $1 AND "partnerId" = $2
        RETURNING id, "partnerId", name, mode, prefix, "lastFour", "ipAllowlist",
                  "lastUsedAt", "lastUsedIp", "revokedAt", "createdAt"`,
      [
        keyId,
        partnerId,
        input.name?.trim() ? input.name.trim().slice(0, 100) : null,
        input.ipAllowlist ? this.cleanAllowlist(input.ipAllowlist) : null,
      ],
    );
    this.cache.clear();
    return this.view(row);
  }

  async revoke(partnerId: number, keyId: number) {
    await this.own(partnerId, keyId);
    const [row] = await queryReturning(
      this.dataSource,
      `UPDATE partner_api_key SET "revokedAt" = COALESCE("revokedAt", now())
        WHERE id = $1 AND "partnerId" = $2
        RETURNING id, "partnerId", name, mode, prefix, "lastFour", "ipAllowlist",
                  "lastUsedAt", "lastUsedIp", "revokedAt", "createdAt"`,
      [keyId, partnerId],
    );
    // A revoked key stops on the next call, not 30 seconds later.
    this.cache.clear();
    return this.view(row);
  }

  /** Admin: switch the API on or off for a partner. Off revokes nothing. */
  async setEnabled(partnerId: number, enabled: boolean) {
    const rows = await queryReturning(
      this.dataSource,
      `UPDATE partner
          SET "apiEnabled" = $2,
              "apiEnabledAt" = CASE WHEN $2 THEN COALESCE("apiEnabledAt", now()) ELSE "apiEnabledAt" END
        WHERE id = $1
        RETURNING id, "apiEnabled", "apiEnabledAt"`,
      [partnerId, enabled],
    );
    if (!rows.length) throw new NotFoundException('Không tìm thấy đối tác.');
    this.cache.clear();
    return {
      enabled: Boolean(rows[0].apiEnabled),
      enabledAt: rows[0].apiEnabledAt,
    };
  }

  private async own(partnerId: number, keyId: number): Promise<KeyRow> {
    const [row] = await this.dataSource.query(
      `SELECT * FROM partner_api_key WHERE id = $1 AND "partnerId" = $2`,
      [keyId, partnerId],
    );
    if (!row) throw new NotFoundException('Không tìm thấy key này.');
    return row;
  }

  private cleanAllowlist(list?: string[]): string[] {
    const rules = [
      ...new Set((list ?? []).map((r) => String(r).trim()).filter(Boolean)),
    ];
    if (rules.length > 20) {
      throw new BadRequestException('Danh sách IP tối đa 20 dòng.');
    }
    const bad = rules.find((r) => !isValidIpRule(r));
    if (bad) {
      throw new BadRequestException(
        `"${bad}" không phải địa chỉ IP hợp lệ (ví dụ 203.0.113.10 hoặc 203.0.113.0/24).`,
      );
    }
    return rules;
  }

  /** The caller behind a key, or null for an unknown one. */
  async resolve(key: string): Promise<ResolvedKey | null> {
    const hash = hashApiKey(key);
    const hit = this.cache.get(hash);
    if (hit && Date.now() - hit.at < 30_000) return hit.key;
    const [row] = await this.dataSource.query(
      `SELECT k.id, k."partnerId", k.mode, k."ipAllowlist", k."revokedAt",
              p."userId", p.status, p."partnerType", p."apiEnabled",
              COALESCE(NULLIF(p."companyName", ''), p."contactName") AS "partnerName"
         FROM partner_api_key k
         JOIN partner p ON p.id = k."partnerId"
        WHERE k."keyHash" = $1`,
      [hash],
    );
    const resolved: ResolvedKey | null = row
      ? {
          keyId: Number(row.id),
          partnerId: Number(row.partnerId),
          userId: Number(row.userId),
          mode: row.mode,
          partnerName: row.partnerName ?? '',
          ipAllowlist: row.ipAllowlist ?? [],
          partnerStatus: row.status,
          partnerType: row.partnerType,
          apiEnabled: Boolean(row.apiEnabled),
          revoked: Boolean(row.revokedAt),
        }
      : null;
    if (this.cache.size > 2000) this.cache.clear();
    this.cache.set(hash, { at: Date.now(), key: resolved });
    return resolved;
  }

  isPartnerUsable(key: ResolvedKey): string | null {
    if (key.revoked) return 'key_revoked';
    if (key.partnerType !== PartnerTypeEnum.DISTRIBUTION)
      return 'api_not_enabled';
    if (!key.apiEnabled) return 'api_not_enabled';
    if (key.partnerStatus !== PartnerStatusEnum.ACTIVE)
      return 'account_inactive';
    return null;
  }

  /** "Lần dùng cuối" in the portal, written at most once a minute per key. */
  touch(keyId: number, ip: string) {
    const last = this.touched.get(keyId) ?? 0;
    if (Date.now() - last < 60_000) return;
    this.touched.set(keyId, Date.now());
    void this.dataSource
      .query(
        `UPDATE partner_api_key SET "lastUsedAt" = now(), "lastUsedIp" = $2 WHERE id = $1`,
        [keyId, ip.slice(0, 64)],
      )
      .catch(() => undefined);
  }
}
