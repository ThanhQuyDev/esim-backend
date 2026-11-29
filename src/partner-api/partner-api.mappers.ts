import { HttpStatus } from '@nestjs/common';
import { PartnerApiError } from './partner-api-error';

/**
 * The shapes the documentation promises. Everything leaving the partner API
 * goes through one of these, so a new column on a plan or an order never
 * reaches a partner's code (or a supplier's name reaches their customer) by
 * accident.
 */

type CataloguePlan = {
  id: number;
  name: string;
  slug: string;
  destinationName: string | null;
  destinationFlagUrl: string | null;
  region: {
    name: string | null;
    avatarUrl: string | null;
    countries: { name: string; flagUrl: string | null }[];
  } | null;
  durationDays: number;
  dataMb: number;
  type: string | null;
  topUp: boolean;
  hasCallSms: boolean;
  tiktokAi: boolean;
  tiktokAiKnown: boolean;
  isKyc: boolean;
  hotSpot: boolean | null;
  throttleSpeed: string | null;
  sms: number | null;
  call: number | null;
  refundable: boolean;
  isAbleMultidate: boolean;
  suggestedRetailVnd: number;
  unitPriceUsd: number;
  suggestedRetailUsd: number;
  apn: string | null;
  validityStart?: string | null;
  speed: string | null;
  operatorName: string | null;
  dailyResetPolicy: string | null;
  dailyResetUtcOffset: number | null;
  listPriceVnd: number;
  unitPriceVnd: number;
  purchasable: boolean;
};

export function isUnlimitedType(type: string | null | undefined): boolean {
  return /unlimited/i.test(String(type ?? ''));
}

export function apiPlan(p: CataloguePlan) {
  return {
    id: p.id,
    code: p.slug,
    name: p.name,
    coverage: p.region ? 'region' : 'country',
    destination: p.region
      ? null
      : { name: p.destinationName, flagUrl: p.destinationFlagUrl },
    region: p.region
      ? {
          name: p.region.name,
          imageUrl: p.region.avatarUrl,
          countries: p.region.countries,
        }
      : null,
    dataMb: p.dataMb,
    isUnlimited: isUnlimitedType(p.type),
    planType: p.type,
    durationDays: p.durationDays,
    /** A day pass: the partner picks 1–365 days at order time. */
    isDayPass: p.isAbleMultidate,
    supportsTopup: p.topUp,
    hasCallSms: p.hasCallSms,
    sms: p.sms,
    call: p.call,
    kycRequired: p.isKyc,
    hotspot: p.hotSpot,
    speed: p.speed,
    throttleSpeed: p.throttleSpeed,
    network: p.operatorName,
    apn: p.apn,
    validityStart: p.validityStart ?? null,
    dailyReset: p.dailyResetPolicy
      ? { policy: p.dailyResetPolicy, utcOffset: p.dailyResetUtcOffset }
      : null,
    tiktokAndAi: p.tiktokAiKnown ? p.tiktokAi : null,
    refundable: p.refundable,
    price: {
      agentVnd: p.unitPriceVnd,
      suggestedRetailVnd: p.suggestedRetailVnd,
      listVnd: p.listPriceVnd,
      agentUsd: p.unitPriceUsd,
      suggestedRetailUsd: p.suggestedRetailUsd,
    },
    purchasable: p.purchasable,
  };
}

/** `?limit=` within 1–max, 50 by default. */
export function pageLimit(value: unknown, max = 200, fallback = 50): number {
  const n = Math.trunc(Number(value));
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(n, max);
}

/** Cursors are opaque to the partner: a row id, base64url. */
export function encodeCursor(id: number | string): string {
  return Buffer.from(`c:${id}`).toString('base64url');
}

export function decodeCursor(cursor: unknown): number | null {
  if (cursor == null || cursor === '') return null;
  try {
    const text = Buffer.from(String(cursor), 'base64url').toString('utf8');
    const m = /^c:(\d+)$/.exec(text);
    if (m) return Number(m[1]);
  } catch {
    // fall through
  }
  throw new PartnerApiError(
    HttpStatus.BAD_REQUEST,
    'invalid_cursor',
    'Giá trị "cursor" không hợp lệ. Hãy dùng đúng "nextCursor" của lần gọi trước.',
  );
}

/** `YYYY-MM-DD` or a full ISO date-time, else a 400. */
export function parseDate(value: unknown, name: string): string | null {
  if (value == null || value === '') return null;
  const text = String(value);
  const d = new Date(
    /^\d{4}-\d{2}-\d{2}$/.test(text) ? `${text}T00:00:00+07:00` : text,
  );
  if (Number.isNaN(d.getTime())) {
    throw new PartnerApiError(
      HttpStatus.BAD_REQUEST,
      'invalid_date',
      `"${name}" phải có dạng YYYY-MM-DD hoặc ISO 8601.`,
    );
  }
  return d.toISOString();
}

/** `to=2026-11-30` means the whole of that day, Vietnam time. */
export function parseDateEnd(value: unknown, name: string): string | null {
  if (value == null || value === '') return null;
  const text = String(value);
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    const d = new Date(`${text}T00:00:00+07:00`);
    if (Number.isNaN(d.getTime())) return parseDate(value, name);
    return new Date(d.getTime() + 86_400_000).toISOString();
  }
  return parseDate(value, name);
}

export function lpaOf(
  smdp: string | null | undefined,
  code: string | null | undefined,
  lpa?: string | null,
): string | null {
  if (lpa) return lpa;
  return smdp && code ? `LPA:1$${smdp}$${code}` : null;
}

export function installLinks(lpa: string | null, appleUrl?: string | null) {
  return {
    appleInstallUrl:
      appleUrl ||
      (lpa
        ? `https://esimsetup.apple.com/esim_qrcode_provisioning?carddata=${lpa}`
        : null),
    androidInstallUrl: lpa
      ? `https://esimsetup.android.com/esim_qrcode_provisioning?carddata=${lpa}`
      : null,
  };
}

/**
 * `UPDATE … RETURNING` through TypeORM's postgres driver answers
 * `[rows, affectedCount]`, not the rows as a SELECT or INSERT does.
 */
export async function queryReturning<T = any>(
  ds: { query: (sql: string, params?: unknown[]) => Promise<unknown> },
  sql: string,
  params?: unknown[],
): Promise<T[]> {
  const r = await ds.query(sql, params);
  if (
    Array.isArray(r) &&
    r.length === 2 &&
    Array.isArray(r[0]) &&
    typeof r[1] === 'number'
  ) {
    return r[0] as T[];
  }
  return r as T[];
}

/** The standard plan names ("Japan - Total 5 GB - 7 days"), by plan id. */
export async function standardPlanNames(
  ds: { query: (sql: string, params?: unknown[]) => Promise<unknown> },
  ids: number[],
): Promise<Map<number, string>> {
  if (!ids.length) return new Map();
  const rows = (await ds.query(
    `SELECT id, COALESCE(NULLIF("standardName", ''), name) AS name
       FROM plan WHERE id = ANY($1::int[])`,
    [ids],
  )) as { id: number; name: string }[];
  return new Map(rows.map((r) => [Number(r.id), r.name]));
}
