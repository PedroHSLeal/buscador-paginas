/**
 * Header names never written to disk. The version 1 database stored full header
 * sets for every entry, which meant thousands of live session cookies and
 * Cloudflare `__cf_bm` tokens sat in plaintext in a file, and was the main
 * reason that index reached 8.68 MB.
 */
const CREDENTIAL_HEADERS = new Set([
  "authorization",
  "cookie",
  "proxy-authenticate",
  "proxy-authorization",
  "set-cookie",
  "set-cookie2",
  "www-authenticate",
]);

/**
 * Flattens a `Headers` instance into a plain object with lowercased keys.
 *
 * @param {Headers} headers
 * @returns {Record<string, string>}
 */
export function headersToObject(headers) {
  const result = {};

  for (const [key, value] of headers.entries()) {
    result[key.toLowerCase()] = value;
  }

  return result;
}

/**
 * Returns a copy with credential-bearing headers removed. Everything else is
 * kept, so a failed fetch can still be diagnosed from its response headers.
 *
 * @param {Record<string, string> | null | undefined} headers
 * @returns {Record<string, string>}
 */
export function sanitizeHeaders(headers) {
  if (!headers) return {};

  const result = {};

  for (const [key, value] of Object.entries(headers)) {
    const name = key.toLowerCase();
    if (!CREDENTIAL_HEADERS.has(name)) result[name] = value;
  }

  return result;
}

/**
 * Lifts the small set of header fields the database index keeps inline. The full
 * set lives in a per-entry file; these are the ones needed for reporting and for
 * the conditional revalidation planned in a later slice.
 *
 * @param {Record<string, string> | null | undefined} headers
 * @returns {{contentType: string|null, etag: string|null, lastModified: string|null}}
 */
export function indexedHeaderFields(headers) {
  const lookup = (name) => {
    if (!headers) return null;

    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === name) return value;
    }

    return null;
  };

  return {
    contentType: lookup("content-type"),
    etag: lookup("etag"),
    lastModified: lookup("last-modified"),
  };
}
