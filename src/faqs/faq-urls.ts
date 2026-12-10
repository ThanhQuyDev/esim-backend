/**
 * The pages a question shows on (vande-0612 #040). One question can sit on the
 * home page, a country page and a region page at once: `urls` holds them all,
 * and `url` keeps the first one for anything that still reads the single field.
 *
 * `urls` wins when both are sent; `url` alone (an older client) becomes a list
 * of one. Sending neither leaves the pages as they are (undefined).
 */
export function normalizeFaqUrls(
  urls?: (string | null | undefined)[] | null,
  url?: string | null,
): { urls: string[]; url: string | null } | undefined {
  let list: (string | null | undefined)[];
  if (urls !== undefined) list = urls ?? [];
  else if (url !== undefined) list = url ? [url] : [];
  else return undefined;

  const clean: string[] = [];
  for (const item of list) {
    const value = typeof item === 'string' ? item.trim() : '';
    if (value && !clean.includes(value)) clean.push(value);
  }
  return { urls: clean, url: clean[0] ?? null };
}
