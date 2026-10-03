import robotsParser from "robots-parser";

/** robots.txt files are small by design; anything larger is treated as unusable. */
const MAX_ROBOTS_BYTES = 512 * 1024;

/**
 * Longest Crawl-delay this crawler will wait between requests to one host.
 * Honouring an arbitrary value would let one host stall the run for days, and
 * crawling faster than asked is not an option, so a host asking for more than
 * this is not crawled at all.
 */
export const MAX_CRAWL_DELAY_MS = 60_000;

/**
 * Decides whether a URL may be fetched, according to each origin's robots.txt.
 *
 * robots.txt is fetched at most once per origin per run and held in memory only.
 * It is deliberately not persisted between runs: a cached "allowed" could
 * authorise a fetch that robots.txt now forbids, and being wrong here means
 * misbehaving towards someone else's server.
 *
 * @param {object} options
 * @param {string} options.userAgent sent when fetching robots.txt and matched
 *   against its User-agent groups
 * @param {number} options.timeout milliseconds before a robots.txt fetch aborts
 * @param {(message: string) => void} [options.log]
 */
export function createRobotsGate({ userAgent, timeout, log = console.log }) {
  /**
   * `parser` is null when robots.txt could not be read, which is a temporary
   * condition rather than an answer.
   * @type {Map<string, Promise<{parser: object|null, reason: string|null}>>}
   */
  const byOrigin = new Map();

  return {
    /**
     * @param {string} rawUrl
     * @returns {Promise<{allowed: boolean, crawlDelay: number|null, reason: string|null,
     *   fetched: boolean, unavailable: boolean}>} `fetched` is true only when this
     *   call had to request robots.txt, which lets the caller decide whether any
     *   load was added. `unavailable` marks a refusal because robots.txt could
     *   not be read, as opposed to robots.txt saying no, so the caller can try
     *   again on a later run instead of treating it as settled
     */
    async check(rawUrl) {
      let url;
      try {
        url = new URL(rawUrl);
      } catch {
        return deny("url could not be parsed", false);
      }

      const cached = byOrigin.has(url.origin);
      const { parser, reason } = await load(url.origin);
      const fetched = !cached;

      // No parser means robots.txt could not be read. Refusing is the only safe
      // reading: we have no permission to assume permission.
      if (!parser) return { ...deny(reason, fetched), unavailable: true };

      // robots-parser returns undefined for a url outside the robots.txt origin,
      // which must never be mistaken for permission.
      const allowed = parser.isAllowed(url.href, userAgent);
      if (allowed === undefined) {
        return deny("url does not belong to this robots.txt origin", fetched);
      }

      if (!allowed) return deny("disallowed by robots.txt", fetched);

      const crawlDelay = crawlDelayMs(parser.getCrawlDelay(userAgent));

      if (crawlDelay !== null && crawlDelay > MAX_CRAWL_DELAY_MS) {
        return deny(
          `robots.txt asks for a Crawl-delay of ${crawlDelay / 1000}s, `
          + `longer than the ${MAX_CRAWL_DELAY_MS / 1000}s this crawler will wait`,
          fetched,
        );
      }

      return {
        allowed: true,
        crawlDelay,
        reason: null,
        fetched,
        unavailable: false,
      };
    },
  };

  /** Memoized per origin, keyed before awaiting so concurrent checks share one fetch. */
  function load(origin) {
    let pending = byOrigin.get(origin);

    if (!pending) {
      pending = fetchRobots(origin);
      byOrigin.set(origin, pending);
    }

    return pending;
  }

  async function fetchRobots(origin) {
    const robotsUrl = `${origin}/robots.txt`;

    let response;
    try {
      response = await fetch(robotsUrl, {
        redirect: "follow",
        signal: AbortSignal.timeout(timeout),
        headers: { "user-agent": userAgent, accept: "text/plain" },
      });
    } catch (error) {
      log(`could not fetch ${robotsUrl} (${error.name}); skipping this host`);
      return { parser: null, reason: `could not fetch robots.txt: ${error.name}` };
    }

    // 404 and friends mean no restrictions were published, so everything is fair
    // game. A 5xx means the answer exists but is unavailable, which is not the
    // same as permission. 429 is the server asking us to slow down, so reading
    // it as "no restrictions" would answer that request by crawling freely; it
    // is unavailable too.
    if (response.status >= 400 && response.status < 500 && response.status !== 429) {
      await cancel(response);
      return { parser: robotsParser(robotsUrl, ""), reason: null };
    }

    if (!response.ok) {
      await cancel(response);
      log(`${robotsUrl} returned ${response.status}; skipping this host`);
      return { parser: null, reason: `robots.txt unavailable: HTTP ${response.status}` };
    }

    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > MAX_ROBOTS_BYTES) {
      await cancel(response);
      log(`${robotsUrl} is larger than ${MAX_ROBOTS_BYTES} bytes; skipping this host`);
      return { parser: null, reason: "robots.txt too large to trust" };
    }

    let text;
    try {
      text = await readCapped(response);
    } catch (error) {
      log(`could not read ${robotsUrl} (${error.message}); skipping this host`);
      return { parser: null, reason: `robots.txt unreadable: ${error.message}` };
    }

    return { parser: robotsParser(robotsUrl, text), reason: null };
  }
}

/** A missing, negative or non-numeric Crawl-delay means none was asked for. */
function crawlDelayMs(seconds) {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) return null;
  return Math.round(seconds * 1000);
}

async function readCapped(response) {
  if (!response.body) return "";

  const decoder = new TextDecoder();
  let total = 0;
  let text = "";

  for await (const chunk of response.body) {
    total += chunk.byteLength;
    if (total > MAX_ROBOTS_BYTES) throw new Error("robots.txt exceeds the size limit");
    text += decoder.decode(chunk, { stream: true });
  }

  return text + decoder.decode();
}

async function cancel(response) {
  try {
    await response.body?.cancel();
  } catch {
    // Already closed; nothing to do.
  }
}

function deny(reason, fetched = false) {
  return { allowed: false, crawlDelay: null, reason, fetched, unavailable: false };
}
