import { sanitizeHeaders } from "./headers.mjs";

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
 * @param {string} url
 * @param {object} options
 * @param {number} [options.timeout=30000] milliseconds before the request aborts
 * @param {number} [options.maxBytes=10485760] largest body to read
 * @param {string} [options.userAgent]
 * @returns {Promise<{ok: boolean, httpStatus: number|null, contentType: string|null,
 *   redirectUrl: string|null, headers: Record<string,string>|null, html: string|null,
 *   error: {name: string, message: string}|null}>}
 */
export async function fetchPage(url, { timeout = 30000, maxBytes = 10485760, userAgent } = {}) {
  let response;

  try {
    response = await request(url, { timeout, userAgent, accept: "text/html,application/xhtml+xml" });
  } catch (error) {
    // Covers DNS failures, refused connections and AbortSignal.timeout, which
    // surfaces as a TimeoutError.
    return outcome({ error: describe(error) });
  }

  const contentType = response.headers.get("content-type");
  const base = {
    httpStatus: response.status,
    contentType,
    redirectUrl: response.redirected ? response.url : null,
    headers: sanitizeHeaders(response.headers),
  };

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
    return outcome({ ...base, error: describe(error) });
  }

  if (bytes === TOO_LARGE) {
    return outcome({
      ...base,
      error: { name: "ResponseTooLarge", message: `body exceeds ${maxBytes} bytes` },
    });
  }

  return outcome({ ...base, ok: true, html: decodeHtml(bytes, contentType) });
}

/** One GET as every request of the crawler makes it: same redirects, timeout and user agent. */
export function request(url, { timeout, userAgent, accept }) {
  return fetch(url, {
    redirect: "follow",
    signal: AbortSignal.timeout(timeout),
    headers: { "user-agent": userAgent, accept },
  });
}

export const TOO_LARGE = Symbol("too-large");

/** Starting buffer when the server does not declare a length. */
const INITIAL_BUFFER = 64 * 1024;

/**
 * Reads the body as bytes while enforcing the size limit, so an unexpectedly
 * large response can never be buffered.
 *
 * The bytes go into one buffer, sized from `content-length` when the server
 * sends it and doubled as needed otherwise, so a body is held about once
 * instead of as a list of chunks plus their concatenation. `content-length` is
 * also a cheap early rejection, but it is absent on chunked responses, so the
 * streaming check is what actually guarantees the cap. Decoding waits until the
 * whole body is in, because the charset may only be declared inside it.
 *
 * @returns {Promise<Uint8Array | typeof TOO_LARGE>}
 */
export async function readCapped(response, maxBytes) {
  const declared = Number(response.headers.get("content-length"));
  if (declared > maxBytes) {
    await discard(response);
    return TOO_LARGE;
  }

  if (!response.body) return new Uint8Array(0);

  let buffer = new Uint8Array(declared > 0 ? declared : Math.min(INITIAL_BUFFER, maxBytes));
  let size = 0;

  for await (const chunk of response.body) {
    const needed = size + chunk.byteLength;
    // Breaking out of the async iteration cancels the stream.
    if (needed > maxBytes) return TOO_LARGE;

    if (needed > buffer.length) {
      const grown = new Uint8Array(Math.min(maxBytes, Math.max(needed, buffer.length * 2)));
      grown.set(buffer.subarray(0, size));
      buffer = grown;
    }
    buffer.set(chunk, size);
    size = needed;
  }

  return buffer.subarray(0, size);
}

/** How far into the body a <meta> charset declaration is looked for, as browsers do. */
const META_PRESCAN_BYTES = 1024;

/**
 * Decodes an HTML body the way a browser picks its encoding: byte order mark,
 * then the Content-Type charset, then a <meta> declaration near the top, then
 * UTF-8. Decoding everything as UTF-8 turned every accented letter on Latin-1
 * and windows-1252 pages into U+FFFD, a loss nothing later could undo.
 *
 * With nothing declared, bytes that are not valid UTF-8 are read as
 * windows-1252, the encoding undeclared legacy pages almost always use.
 *
 * @param {Uint8Array} bytes
 * @param {string|null} contentType
 * @returns {string}
 */
export function decodeHtml(bytes, contentType) {
  const declared = bomEncoding(bytes)
    ?? usableEncoding(charsetParam(contentType))
    ?? usableEncoding(metaCharset(bytes));

  if (declared) return new TextDecoder(declared).decode(bytes);

  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

function bomEncoding(bytes) {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return "utf-8";
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return "utf-16be";
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return "utf-16le";
  return null;
}

function charsetParam(contentType) {
  return contentType?.match(/;\s*charset\s*=\s*["']?([^"';\s]+)/i)?.[1] ?? null;
}

/**
 * Finds `<meta charset=...>` or the `http-equiv` Content-Type form in the first
 * kilobyte. Those bytes are read as Latin-1, which maps every byte to one
 * character, so the ASCII markup is found whatever the real encoding is.
 */
function metaCharset(bytes) {
  const head = Buffer.from(bytes.subarray(0, META_PRESCAN_BYTES)).toString("latin1");

  return head.match(/<meta[^>]+charset\s*=\s*["']?\s*([\w.:-]+)/i)?.[1] ?? null;
}

/**
 * Normalizes a label through TextDecoder, which knows every WHATWG alias
 * (latin1 and iso-8859-1 both mean windows-1252, as in browsers). A UTF-16
 * label inside the document itself is impossible, since the ASCII markup was
 * readable, so it means UTF-8, as the HTML standard says.
 */
function usableEncoding(label) {
  if (!label) return null;

  try {
    const encoding = new TextDecoder(label).encoding;
    return encoding.startsWith("utf-16") ? "utf-8" : encoding;
  } catch {
    return null;
  }
}

/** A missing content-type is accepted: rejecting it would drop pages that work. */
function isHtml(contentType) {
  if (!contentType) return true;

  return HTML_TYPES.has(contentType.split(";")[0].trim().toLowerCase());
}

export async function discard(response) {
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
    redirectUrl: null,
    headers: null,
    html: null,
    error: null,
    ...fields,
  };
}
