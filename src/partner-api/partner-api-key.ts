import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';

/**
 * Keys look like `esk_live_<40 chars>` or `esk_test_<40 chars>`. The mode is
 * in the key so a partner (and their logs) can tell at a glance which one
 * spends money. Only the SHA-256 is stored: a key is random enough that a
 * slow hash adds nothing, and the lookup has to be by hash.
 */
export type PartnerApiMode = 'live' | 'test';

const ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const SECRET_LENGTH = 40;

export const API_KEY_PATTERN = /^esk_(live|test)_[A-Za-z0-9]{40}$/;

function randomString(length: number): string {
  // 256 is a multiple of neither 62 nor anything close: reject the top bytes
  // so every character is equally likely.
  const out: string[] = [];
  while (out.length < length) {
    for (const byte of randomBytes(length * 2)) {
      if (byte < 248 && out.length < length) {
        out.push(ALPHABET[byte % ALPHABET.length]);
      }
    }
  }
  return out.join('');
}

export function hashApiKey(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex');
}

export function generateApiKey(mode: PartnerApiMode): {
  key: string;
  prefix: string;
  lastFour: string;
  hash: string;
} {
  const secret = randomString(SECRET_LENGTH);
  const key = `esk_${mode}_${secret}`;
  return {
    key,
    // Enough to recognise a key in a list without being usable.
    prefix: `esk_${mode}_${secret.slice(0, 4)}`,
    lastFour: secret.slice(-4),
    hash: hashApiKey(key),
  };
}

export function apiKeyMode(key: string): PartnerApiMode | null {
  const match = API_KEY_PATTERN.exec(key);
  return match ? (match[1] as PartnerApiMode) : null;
}

/** `Authorization: Bearer <key>` or `X-API-Key: <key>`. */
export function readApiKey(headers: Record<string, unknown>): string | null {
  const auth = headers['authorization'];
  const value = Array.isArray(auth) ? auth[0] : auth;
  if (typeof value === 'string') {
    const m = /^Bearer\s+(\S+)$/i.exec(value.trim());
    if (m) return m[1];
  }
  const header = headers['x-api-key'];
  const raw = Array.isArray(header) ? header[0] : header;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
}

/** A webhook endpoint's signing secret: `whsec_<32 chars>`. */
export function generateWebhookSecret(): string {
  return `whsec_${randomString(32)}`;
}

/**
 * `X-Esim-Signature: t=<unix seconds>,v1=<hex>`, where v1 is
 * HMAC-SHA256(secret, `${t}.${rawBody}`). The timestamp is signed so an old
 * delivery cannot be replayed later with a valid signature.
 */
export function signWebhook(
  secret: string,
  rawBody: string,
  timestamp: number,
): string {
  const v1 = createHmac('sha256', secret)
    .update(`${timestamp}.${rawBody}`, 'utf8')
    .digest('hex');
  return `t=${timestamp},v1=${v1}`;
}

/** What a partner's server does with the header; also used by our tests. */
export function verifyWebhookSignature(
  secret: string,
  rawBody: string,
  header: string,
  toleranceSec = 300,
  nowSec = Math.floor(Date.now() / 1000),
): boolean {
  const parts = Object.fromEntries(
    header.split(',').map((p) => {
      const i = p.indexOf('=');
      return [p.slice(0, i).trim(), p.slice(i + 1).trim()];
    }),
  );
  const t = Number(parts.t);
  if (!Number.isFinite(t) || Math.abs(nowSec - t) > toleranceSec) return false;
  const expected = signWebhook(secret, rawBody, t).split('v1=')[1];
  const given = String(parts.v1 ?? '');
  if (given.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

/** Stable hash of a request body, to tell a replay from a different request. */
export function requestFingerprint(
  method: string,
  path: string,
  body: unknown,
) {
  return createHash('sha256')
    .update(`${method} ${path} ${stableJson(body ?? null)}`)
    .digest('hex');
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as object)
      .sort()
      .map(
        (k) =>
          `${JSON.stringify(k)}:${stableJson((value as Record<string, unknown>)[k])}`,
      )
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export function publicId(prefix: string): string {
  return `${prefix}_${randomString(24)}`;
}

/** An IPv4/IPv6 address, or an IPv4 CIDR range, from the allow-list box. */
export function ipMatches(ip: string, rule: string): boolean {
  const clean = ip.replace(/^::ffff:/, '');
  if (!rule.includes('/')) return clean === rule.replace(/^::ffff:/, '');
  const [base, bitsText] = rule.split('/');
  const bits = Number(bitsText);
  const toInt = (a: string) => {
    const parts = a.split('.').map(Number);
    if (parts.length !== 4 || parts.some((p) => !(p >= 0 && p <= 255))) {
      return null;
    }
    return (
      ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0
    );
  };
  const a = toInt(clean);
  const b = toInt(base);
  if (a == null || b == null || !(bits >= 0 && bits <= 32)) return false;
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (a & mask) === (b & mask);
}

export function isValidIpRule(rule: string): boolean {
  const v4 = /^(\d{1,3})(\.\d{1,3}){3}(\/\d{1,2})?$/;
  if (v4.test(rule)) {
    const [addr, bits] = rule.split('/');
    return (
      addr.split('.').every((p) => Number(p) <= 255) &&
      (bits === undefined || Number(bits) <= 32)
    );
  }
  // A plain IPv6 address; ranges only for IPv4, which is what servers use.
  return /^[0-9a-fA-F:]+$/.test(rule) && rule.includes(':');
}
