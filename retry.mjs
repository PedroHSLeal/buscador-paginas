/** Failures that a later attempt cannot fix, whatever the status code. */
const PERMANENT_ERRORS = new Set(["UnsupportedContentType", "ResponseTooLarge"]);

/**
 * Failures that are transient whatever the status code. A body cut off by a
 * timeout or a dropped connection arrives with a 200 status, which on its own
 * would look settled.
 */
const TRANSIENT_ERRORS = new Set(["IncompleteBody"]);

const DEFAULT_BASE_DELAY = 1000;
const DEFAULT_MAX_DELAY = 30_000;

/**
 * Whether a fetch outcome is worth attempting again.
 *
 * Retries are limited to conditions that are plausibly transient: timeouts,
 * network failures, bodies cut off mid-transfer, 429 and 5xx. Any other 4xx is a settled answer, and
 * repeating the request would only add load for no chance of a different result.
 *
 * @param {{ok: boolean, httpStatus: number|null, error: {name: string}|null}} outcome
 */
export function isRetryable(outcome) {
  if (outcome.ok) return false;
  if (outcome.error && PERMANENT_ERRORS.has(outcome.error.name)) return false;
  if (outcome.error && TRANSIENT_ERRORS.has(outcome.error.name)) return true;

  const status = outcome.httpStatus;

  if (status === null) return true;
  if (status === 429) return true;

  return status >= 500;
}

/**
 * How long to wait before the next attempt.
 *
 * A server's own `Retry-After` outranks our backoff, since it states what the
 * operator wants. It is capped so a hostile or misconfigured value cannot stall
 * the whole run.
 *
 * `minDelay` is a floor applied after everything else. A retry is a request to
 * the same host, so it must never come sooner than that host's own rate limit
 * (the per-host delay or a robots.txt Crawl-delay) would allow.
 *
 * @param {object} outcome
 * @param {number} attempt 1 for the wait after the first failure
 * @param {{baseDelay?: number, maxDelay?: number, minDelay?: number,
 *   jitter?: () => number}} [options]
 * @returns {number} milliseconds
 */
export function retryDelay(outcome, attempt, {
  baseDelay = DEFAULT_BASE_DELAY,
  maxDelay = DEFAULT_MAX_DELAY,
  minDelay = 0,
  jitter = Math.random,
} = {}) {
  const requested = requestedDelay(outcome);
  if (requested !== null) return Math.max(minDelay, Math.min(requested, maxDelay));

  const exponential = baseDelay * 2 ** (attempt - 1);

  return Math.max(minDelay, Math.min(Math.round(exponential * (1 + jitter() * 0.5)), maxDelay));
}

/**
 * How long the server asked us to wait, from its `Retry-After` header.
 *
 * @param {{headers?: Record<string, string>|null}} outcome
 * @returns {number|null} milliseconds, or null when it asked for nothing usable
 */
export function requestedDelay(outcome) {
  return retryAfterMs(outcome.headers?.["retry-after"]);
}

/** Handles both forms RFC 9110 allows: delay-seconds and an HTTP-date. */
function retryAfterMs(value) {
  if (value === undefined || value === null) return null;

  const seconds = Number(value);
  if (Number.isFinite(seconds)) return seconds >= 0 ? seconds * 1000 : null;

  const when = Date.parse(value);
  if (Number.isNaN(when)) return null;

  const wait = when - Date.now();

  // A date already in the past means retry now, so fall back to normal backoff.
  return wait > 0 ? wait : null;
}

/**
 * Calls `attempt` until it succeeds or the retry budget runs out, returning the
 * last outcome either way. Never throws on its own.
 *
 * A `Retry-After` longer than `maxDelay` ends the retries instead of being cut
 * short: retrying sooner than the server asked is exactly what it asked us not
 * to do. The caller can read the request with `requestedDelay` and hold the
 * host back for that long.
 *
 * @template T
 * @param {() => Promise<T>} attempt
 * @param {object} options
 * @param {number} options.maxRetries retries after the first attempt; 0 disables
 * @param {number} [options.minDelay] shortest wait between attempts, see retryDelay
 * @param {(ms: number) => Promise<void>} [options.sleep]
 * @param {(message: string) => void} [options.log]
 */
export async function withRetry(attempt, {
  maxRetries,
  baseDelay,
  maxDelay,
  minDelay,
  jitter,
  sleep = defaultSleep,
  log,
} = {}) {
  let outcome = await attempt();

  for (let retry = 1; retry <= maxRetries; retry++) {
    if (!isRetryable(outcome)) return outcome;

    const requested = requestedDelay(outcome);
    const longestWait = Math.max(maxDelay ?? DEFAULT_MAX_DELAY, minDelay ?? 0);
    if (requested !== null && requested > longestWait) {
      log?.(`giving up: the server asked to wait ${requested}ms, longer than the ${longestWait}ms retry limit`);
      return outcome;
    }

    const delay = retryDelay(outcome, retry, { baseDelay, maxDelay, minDelay, jitter });

    log?.(
      `retry ${retry}/${maxRetries} in ${delay}ms after `
      + `${outcome.error?.name ?? "failure"}: ${outcome.error?.message ?? ""}`.trimEnd(),
    );

    await sleep(delay);
    outcome = await attempt();
  }

  return outcome;
}

function defaultSleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}
