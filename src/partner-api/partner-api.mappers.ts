import { HttpStatus } from '@nestjs/common';
import { planRefundSupported } from '../partners/partner-purchase';
import { planPurchaseKind } from '../plans/plan-purchase-kind';
import { planValidityStart } from '../plans/plan-validity-start';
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
  destinationCountryCode?: string | null;
  region: {
    name: string | null;
    avatarUrl: string | null;
    countries: {
      name: string;
      flagUrl: string | null;
      countryCode?: string | null;
    }[];
  } | null;
  durationDays: number;
  dataMb: number;
  type: string | null;
  topUp: boolean;
  hasCallSms: boolean;
  tiktokAi: boolean;
  tiktokAiKnown: boolean;
  tiktokIos?: boolean;
  tiktokAndroid?: boolean;
  chatGpt?: boolean;
  purchaseKind?: 'topup' | 'addon' | 'none';
  activationDeadline?: string | null;
  availableStock?: number | null;
  isCheapest?: boolean;
  isKyc: boolean;
  hotSpot: boolean | null;
  hotSpotAllow?: string | null;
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

/**
 * A flag a partner can put in an <img>: ours, by country code, on the
 * storefront (the supplier's CDN never leaves), else the stored one made
 * absolute.
 */
export function flagUrlOf(
  flagUrl: string | null | undefined,
  countryCode: string | null | undefined,
  siteUrl = '',
): string | null {
  const base = siteUrl.replace(/\/+$/, '');
  if (countryCode && /^[A-Za-z]{2}$/.test(countryCode)) {
    return `${base}/flags/${countryCode.toUpperCase()}.svg`;
  }
  if (!flagUrl) return null;
  if (flagUrl.startsWith('/')) return `${base}${flagUrl}`;
  return /^https?:\/\/[^/]*(airalo|esimaccess|gadgetkorea|billionconnect|microesim)/i.test(
    flagUrl,
  )
    ? null
    : flagUrl;
}

/** `siteUrl`: the storefront, for the flags' absolute links. */
export function apiPlan(p: CataloguePlan, siteUrl = '') {
  return {
    id: p.id,
    code: p.slug,
    name: p.name,
    coverage: p.region ? 'region' : 'country',
    destination: p.region
      ? null
      : {
          name: p.destinationName,
          countryCode: p.destinationCountryCode ?? null,
          flagUrl: flagUrlOf(
            p.destinationFlagUrl,
            p.destinationCountryCode,
            siteUrl,
          ),
        },
    region: p.region
      ? {
          name: p.region.name,
          imageUrl: p.region.avatarUrl,
          countries: p.region.countries.map((c) => ({
            name: c.name,
            countryCode: c.countryCode ?? null,
            flagUrl: flagUrlOf(c.flagUrl, c.countryCode, siteUrl),
          })),
        }
      : null,
    dataMb: p.dataMb,
    isUnlimited: isUnlimitedType(p.type),
    planType: p.type,
    durationDays: p.durationDays,
    /** A day pass: the partner picks 1–365 days at order time. */
    isDayPass: p.isAbleMultidate,
    supportsTopup: p.topUp,
    /**
     * What buying more on this eSIM does: "topup" renews the plan, "addon"
     * adds data inside the same validity, "none" when it cannot be done.
     */
    topupKind: p.purchaseKind ?? (p.topUp ? 'topup' : 'none'),
    hasCallSms: p.hasCallSms,
    sms: p.sms,
    call: p.call,
    kycRequired: p.isKyc,
    hotspot: p.hotSpot,
    /** The hotspot allowance as the supplier states it, "10GB/ngày". */
    hotspotAllowance: p.hotSpotAllow ?? null,
    speed: p.speed,
    throttleSpeed: p.throttleSpeed,
    network: p.operatorName,
    apn: p.apn,
    validityStart: p.validityStart ?? null,
    dailyReset: p.dailyResetPolicy
      ? { policy: p.dailyResetPolicy, utcOffset: p.dailyResetUtcOffset }
      : null,
    tiktokAndAi: p.tiktokAiKnown ? p.tiktokAi : null,
    /** The same answer per app and platform; all null when nobody knows. */
    appSupport: p.tiktokAiKnown
      ? {
          tiktokIos: Boolean(p.tiktokIos),
          tiktokAndroid: Boolean(p.tiktokAndroid),
          chatGpt: Boolean(p.chatGpt),
        }
      : { tiktokIos: null, tiktokAndroid: null, chatGpt: null },
    /** Activate the eSIM by this date (yyyy-mm-dd, Vietnam), if known. */
    activationDeadline: p.activationDeadline ?? null,
    /** eSIMs left, for plans sold from stock; null when issued on demand. */
    stockAvailable: p.availableStock ?? null,
    isCheapest: Boolean(p.isCheapest),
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

/**
 * The plan columns an eSIM read selects, with `p` the plan and `d` / `r` its
 * destination / region (joined by {@link ESIM_PLAN_JOINS}). Supplier columns
 * are read only to apply the refund / topup rules; they never leave.
 */
export const ESIM_PLAN_COLUMNS = `p.name AS "planName", p."standardName", p.type AS "planType",
              p.slug AS "planCode", p.provider, p."operatorName",
              p."dataMb", p."durationDays", COALESCE(p."topUp", false) AS "topUp",
              p."isAddOn", p."accelerationSupport", p.apn AS "planApn",
              p.call, p.sms, p.speed, p."fupSpeed", p."isKyc", p."hotSpot",
              p."hotSpotAllow", p."isLocalInventory", p."isDomesticEsim",
              p."refundableOverride", p."supplierActiveType",
              p."supplierActivationPolicy", p."dailyResetPolicy",
              p."dailyResetUtcOffset",
              COALESCE(d."titleVi", d.name, r."titleVi", r.name) AS "destinationName",
              d."countryCode" AS "destinationCountryCode",
              (p."regionId" IS NOT NULL) AS "isRegion"`;

/** The destination / region of the plan joined as `p`. */
export const ESIM_PLAN_JOINS = `LEFT JOIN destination d ON d.id = p."destinationId"
         LEFT JOIN region r ON r.id = p."regionId"`;

/** The plan an eSIM was sold on, from a row with {@link ESIM_PLAN_COLUMNS}. */
export function esimPlanView(e: Record<string, any>) {
  const num = (v: unknown) => (v == null ? null : Number(v));
  const known = e.planId != null && e.planCode != null;
  // The plan's refund and "tính ngày từ" rules read these columns.
  const policy = {
    provider: e.provider,
    name: e.planName,
    operatorName: e.operatorName,
    isLocalInventory: e.isLocalInventory,
    isDomesticEsim: e.isDomesticEsim,
    refundableOverride: e.refundableOverride,
    supplierActiveType:
      e.supplierActiveType == null ? null : Number(e.supplierActiveType),
    supplierActivationPolicy: e.supplierActivationPolicy,
  };
  return {
    id: num(e.planId),
    code: (e.planCode as string) ?? null,
    name: e.standardName || e.planName || null,
    coverage: known ? (e.isRegion ? 'region' : 'country') : null,
    destination: e.destinationName
      ? {
          name: e.destinationName as string,
          countryCode: (e.destinationCountryCode as string) || null,
        }
      : null,
    planType: (e.planType as string) ?? null,
    dataMb: num(e.dataMb),
    isUnlimited: isUnlimitedType(e.planType),
    durationDays:
      e.periodNum != null ? Number(e.periodNum) : num(e.durationDays),
    supportsTopup: Boolean(e.topUp),
    topupKind: known
      ? planPurchaseKind({
          provider: e.provider,
          topUp: e.topUp,
          isAddOn: e.isAddOn,
          accelerationSupport: num(e.accelerationSupport),
          apn: e.planApn,
        })
      : 'none',
    network: (e.operatorName as string) ?? null,
    speed: (e.speed as string) ?? null,
    throttleSpeed: (e.fupSpeed as string) ?? null,
    sms: num(e.sms),
    call: num(e.call),
    kycRequired: Boolean(e.isKyc),
    hotspot: e.hotSpot == null ? null : Boolean(e.hotSpot),
    hotspotAllowance: (e.hotSpotAllow as string) ?? null,
    validityStart: known ? planValidityStart(policy) : null,
    dailyReset: e.dailyResetPolicy
      ? {
          policy: e.dailyResetPolicy as string,
          utcOffset: num(e.dailyResetUtcOffset),
        }
      : null,
    refundable: known ? planRefundSupported(policy) : false,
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
