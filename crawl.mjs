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
    response = await fetch(url, {
      redirect: "follow",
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
    redirectUrl: response.redirected ? response.url : null,
    headers: sanitizeHeaders(headersToObject(response.headers)),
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

  let html;
  try {
    html = await readCapped(response, maxBytes);
  } catch (error) {
    return outcome({ ...base, error: describe(error) });
  }

  if (html === TOO_LARGE) {
    return outcome({
      ...base,
      error: { name: "ResponseTooLarge", message: `body exceeds ${maxBytes} bytes` },
    });
  }

  return outcome({ ...base, ok: true, html });
}

const TOO_LARGE = Symbol("too-large");

/**
 * Reads the body while enforcing the size limit, so an unexpectedly large
 * response can never be buffered into a string.
 *
 * `content-length` is checked first as a cheap rejection, but it is absent on
 * chunked responses, so the streaming limit is what actually guarantees the cap.
 */
async function readCapped(response, maxBytes) {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await discard(response);
    return TOO_LARGE;
  }

  if (!response.body) return "";

  const decoder = new TextDecoder();
  let total = 0;
  let text = "";

  for await (const chunk of response.body) {
    total += chunk.byteLength;
    if (total > maxBytes) {
      // Breaking out of the async iteration cancels the stream.
      return TOO_LARGE;
    }
    // `stream: true` keeps multi-byte characters split across chunks intact.
    text += decoder.decode(chunk, { stream: true });
  }

  return text + decoder.decode();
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
    redirectUrl: null,
    headers: null,
    html: null,
    error: null,
    ...fields,
  };
}
