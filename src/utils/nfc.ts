import { ArgumentMetadata, Injectable, PipeTransform } from '@nestjs/common';

/**
 * Vietnamese text comes in two Unicode forms that look the same: one code
 * point per letter ("ổ", NFC) or a letter plus combining marks ("o" + "̂" +
 * "̉", NFD — Unikey's "Unicode tổ hợp", macOS, some phones). Compared as bytes
 * they never match, so "Mông Cổ" typed in one form found nothing stored in the
 * other (vande-0612 #032). Everything is compared in NFC.
 */
export const nfc = (s: string): string => s.normalize('NFC');

/**
 * A search box's words as compared: NFC, single spaces, none at the ends —
 * phone keyboards add a space after a suggested word, and "mông cổ " found
 * nothing either (vande-0612 #032).
 */
export const searchTerm = (s: string): string =>
  nfc(s).replace(/\s+/g, ' ').trim();

export function deepNfc<T>(value: T): T {
  if (typeof value === 'string') return nfc(value) as T;
  if (Array.isArray(value)) return value.map((v) => deepNfc(v)) as T;
  if (
    value &&
    typeof value === 'object' &&
    Object.getPrototypeOf(value) === Object.prototype
  ) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = deepNfc(v);
    return out as T;
  }
  return value;
}

/**
 * Every query string in NFC before validation, so each search in the API gets
 * the customer's words in the form the database is compared in. Only the
 * query: bodies may carry passwords, whose bytes must stay as typed.
 */
@Injectable()
export class NfcQueryPipe implements PipeTransform {
  transform(value: unknown, metadata: ArgumentMetadata): unknown {
    return metadata.type === 'query' ? deepNfc(value) : value;
  }
}
