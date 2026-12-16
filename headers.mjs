/**
 * Header names never written to disk that the substrings below do not already
 * catch. The version 1 database stored full header
 * sets for every entry, which meant thousands of live session cookies and
 * Cloudflare `__cf_bm` tokens sat in plaintext in a file, and was the main
 * reason that index reached 8.68 MB.
 */
const CREDENTIAL_HEADERS = new Set(["proxy-authenticate", "www-authenticate"]);

/**
 * Substrings that make a header name credential-bearing whatever its prefix.
 * They also cover the standard names: authorization, cookie, set-cookie,
 * set-cookie2 and proxy-authorization.
 *
 * An exact-name denylist is not enough in practice: real responses carry cookie
 * values under vendor names such as `x-middleware-request-cookie`, and tokens
 * under names such as `x-amz-authorization`. Matching on the name only — never on
 * the value — keeps headers like `vary: Cookie` and
 * `access-control-expose-headers: x-set-cookie`, which mention cookies without
 * containing one.
 */
const CREDENTIAL_NAME_PARTS = ["cookie", "authoriz"];

/**
 * Copies headers into a plain object with lowercased names, leaving out every
 * credential-bearing header, in one pass. Everything else is kept, so a failed
 * fetch can still be diagnosed from its response headers.
 *
 * @param {Headers | Record<string, string> | null | undefined} headers a fetch
 *   `Headers` instance or a plain object
 * @returns {Record<string, string>}
 */
export function sanitizeHeaders(headers) {
  const result = {};
  if (!headers) return result;

  const entries = headers instanceof Headers ? headers : Object.entries(headers);
  for (const [key, value] of entries) {
    const name = key.toLowerCase();
    if (!isCredentialHeader(name)) result[name] = value;
  }
  return result;
}

function isCredentialHeader(name) {
  return CREDENTIAL_HEADERS.has(name)
    || CREDENTIAL_NAME_PARTS.some(part => name.includes(part));
}

/**
 * Lifts the small set of header fields the database index keeps inline. The full
 * set lives in a per-entry file.
 *
 * @param {Record<string, string> | null | undefined} headers as returned by
 *   `sanitizeHeaders`, so names are already lowercase
 * @returns {{contentType: string|null, etag: string|null, lastModified: string|null}}
 */
export function indexedHeaderFields(headers) {
  return {
    contentType: headers?.["content-type"] ?? null,
    etag: headers?.etag ?? null,
    lastModified: headers?.["last-modified"] ?? null,
  };
}
