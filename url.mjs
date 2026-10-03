import { createHash } from "node:crypto";

const ALLOWED_PROTOCOLS = new Set(["http:", "https:"]);
const KEY_LENGTH = 32;

/**
 * Applies safe, syntax-level (RFC 3986) normalization to a URL.
 *
 * Deliberately does NOT strip trailing slashes from non-empty paths, nor sort or
 * prune query parameters: both can identify genuinely distinct resources, and
 * false deduplication silently loses pages.
 *
 * @param {unknown} raw
 * @returns {string | null} the normalized URL, or null if it is unusable
 */
export function normalizeUrl(raw) {
  if (typeof raw !== "string") return null;

  const trimmed = raw.trim();
  if (!trimmed) return null;

  let url;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }

  if (!ALLOWED_PROTOCOLS.has(url.protocol)) return null;

  // Credentials would end up in plain text in the database, which is careful
  // to strip them from response headers. Refuse the url rather than quietly
  // fetch something other than what was asked for.
  if (url.username || url.password) return null;

  // `URL` already lowercases the scheme and host, drops default ports, resolves
  // dot segments and turns an empty path into "/". The fragment is the one part
  // it preserves, so drop it explicitly.
  url.hash = "";

  return url.href;
}

/**
 * Content-addresses a normalized URL. 128 bits of SHA-256, hex encoded, which
 * makes collisions negligible at any realistic corpus size while keeping
 * filenames short.
 *
 * @param {string} normalizedUrl
 * @returns {string} 32 lowercase hex characters
 */
export function urlKey(normalizedUrl) {
  return createHash("sha256").update(normalizedUrl).digest("hex").slice(0, KEY_LENGTH);
}
