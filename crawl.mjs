import { headersToObject, sanitizeHeaders } from "./headers.mjs";

/** Content types worth handing to the article extractor. */
const HTML_TYPES = new Set(["text/html", "application/xhtml+xml"]);

/**
 * Fetches one page. Performs a single request and makes no decisions about
 * persistence, so retry and rate-limiting logic can wrap it later without
 * touching the storage layer.
 *
 * Never throws: every failure mode is reported in the returned record, with the
 * underlying error preserved. The previous implementation caught errors and
 * discarded them, which left failed URLs with no explanation.
 *
 * Redirects are reported, not followed: `location` holds the absolute target.
 * Following them here would let a request reach a host that robots.txt and the
 * per-host rate limit never saw, so the caller schedules each hop itself.
 *
 * @param {string} url
 * @param {object} options
 * @param {number} [options.timeout=30000] milliseconds before the request aborts
 * @param {number} [options.maxBytes=10485760] largest body to read
 * @param {string} [options.userAgent]
 * @returns {Promise<{ok: boolean, httpStatus: number|null, contentType: string|null,
 *   location: string|null, headers: Record<string,string>|null, html: string|null,
 *   error: {name: string, message: string}|null}>}
 */
export async function fetchPage(url, { timeout = 30000, maxBytes = 10485760, userAgent } = {}) {
  let response;

  try {
    response = await fetch(url, {
      redirect: "manual",
      signal: AbortSignal.timeout(timeout),
      headers: {
        "user-agent": userAgent,
        accept: "text/html,application/xhtml+xml",
      },
    });
  } catch (error) {
    // Covers DNS failures, refused connections and AbortSignal.timeout, which
    // surfaces as a TimeoutError.
    return outcome({ error: describe(error) });
  }

  const contentType = response.headers.get("content-type");
  const base = {
    httpStatus: response.status,
    contentType,
    headers: sanitizeHeaders(headersToObject(response.headers)),
  };

  const location = isRedirect(response.status) ? response.headers.get("location") : null;
  if (location !== null) {
    await discard(response);

    let target;
    try {
      target = new URL(location, url).href;
    } catch {
      return outcome({
        ...base,
        error: { name: "InvalidRedirect", message: `cannot resolve redirect location ${location}` },
      });
    }

    return outcome({
      ...base,
      location: target,
      error: { name: "Redirect", message: `HTTP ${response.status} to ${target}` },
    });
  }

  if (!response.ok) {
    await discard(response);
    return outcome({
      ...base,
      error: { name: "HttpError", message: `HTTP ${response.status} ${response.statusText}`.trim() },
    });
  }

  if (!isHtml(contentType)) {
    await discard(response);
    return outcome({
      ...base,
      error: {
        name: "UnsupportedContentType",
        message: `expected html, got ${contentType}`,
      },
    });
  }

  let bytes;
  try {
    bytes = await readCapped(response, maxBytes);
  } catch (error) {
    // The status line arrived but the body did not: a timeout or a dropped
    // connection mid-transfer. The status alone would make this look like a
    // settled answer, so name it for what it is and let the retry policy see it.
    const { name, message } = describe(error);
    return outcome({ ...base, error: { name: "IncompleteBody", message: `${name}: ${message}` } });
  }

  if (bytes === TOO_LARGE) {
    return outcome({
      ...base,
      error: { name: "ResponseTooLarge", message: `body exceeds ${maxBytes} bytes` },
    });
  }

  return outcome({ ...base, ok: true, html: decodeHtml(bytes, contentType) });
}

const TOO_LARGE = Symbol("too-large");

/**
 * Reads the body while enforcing the size limit, so an unexpectedly large
 * response can never be buffered whole.
 *
 * `content-length` is checked first as a cheap rejection, but it is absent on
 * chunked responses, so the streaming limit is what actually guarantees the cap.
 *
 * @returns {Promise<Uint8Array|typeof TOO_LARGE>} the raw bytes, still undecoded
 */
async function readCapped(response, maxBytes) {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await discard(response);
    return TOO_LARGE;
  }

  if (!response.body) return new Uint8Array(0);

  const chunks = [];
  let total = 0;

  for await (const chunk of response.body) {
    total += chunk.byteLength;
    if (total > maxBytes) {
      // Breaking out of the async iteration cancels the stream.
      return TOO_LARGE;
    }
    chunks.push(chunk);
  }

  return Buffer.concat(chunks, total);
}

/** How far into the document a `<meta charset>` is looked for, as browsers do. */
const META_SNIFF_BYTES = 1024;

/**
 * Decodes an HTML body using the encoding it was actually sent in.
 *
 * Assuming UTF-8 garbles every page served in another encoding, and the
 * damage is permanent because the decoded text is what gets saved. The order of
 * precedence follows the HTML standard: a byte order mark, then the charset in
 * the Content-Type header, then a `<meta>` declaration near the top of the
 * document, and finally UTF-8.
 *
 * @param {Uint8Array} bytes
 * @param {string|null} contentType
 * @returns {string}
 */
export function decodeHtml(bytes, contentType) {
  const label = bomEncoding(bytes)
    ?? charsetFromContentType(contentType)
    ?? charsetFromMeta(bytes);

  return new TextDecoder(label ?? "utf-8").decode(bytes);
}

function bomEncoding(bytes) {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return "utf-8";
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return "utf-16be";
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return "utf-16le";
  return null;
}

function charsetFromContentType(contentType) {
  const match = /;\s*charset\s*=\s*"?([^";\s]+)/i.exec(contentType ?? "");
  return match && isKnownEncoding(match[1]) ? match[1] : null;
}

/**
 * Covers both `<meta charset="...">` and the older
 * `<meta http-equiv="Content-Type" content="text/html; charset=...">`.
 */
function charsetFromMeta(bytes) {
  const head = Buffer.from(bytes.subarray(0, META_SNIFF_BYTES)).toString("latin1");
  const match = /<meta[^>]*?charset\s*=\s*["']?\s*([\w.:-]+)/i.exec(head);
  if (!match || !isKnownEncoding(match[1])) return null;

  // The standard treats a UTF-16 meta declaration as UTF-8: a document whose
  // meta tag is readable as ASCII cannot really be UTF-16.
  return /^utf-?16/i.test(match[1]) ? "utf-8" : match[1];
}

function isKnownEncoding(label) {
  try {
    new TextDecoder(label);
    return true;
  } catch {
    return false;
  }
}

function isRedirect(status) {
  return [301, 302, 303, 307, 308].includes(status);
}

/** A missing content-type is accepted: rejecting it would drop pages that work. */
function isHtml(contentType) {
  if (!contentType) return true;

  return HTML_TYPES.has(contentType.split(";")[0].trim().toLowerCase());
}

async function discard(response) {
  try {
    await response.body?.cancel();
  } catch {
    // The body may already be closed; nothing useful to do.
  }
}

function describe(error) {
  return { name: error?.name ?? "Error", message: error?.message ?? String(error) };
}

function outcome(fields) {
  return {
    ok: false,
    httpStatus: null,
    contentType: null,
    location: null,
    headers: null,
    html: null,
    error: null,
    ...fields,
  };
}
