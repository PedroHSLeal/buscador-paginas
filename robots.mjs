import robotsParser from "robots-parser";

import { discard, readCapped, request, TOO_LARGE } from "./crawl.mjs";

/** robots.txt files are small by design; anything larger is treated as unusable. */
const MAX_ROBOTS_BYTES = 512 * 1024;

/**
 * Decides whether a URL may be fetched, according to each origin's robots.txt.
 *
 * robots.txt is fetched at most once per origin per run and held in memory only,
 * until the caller forgets the origin.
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
  /** @type {Map<string, Promise<{parser: object|null, reason: string|null}>>} */
  const byOrigin = new Map();

  return {
    /**
     * Drops what is held for an origin. The caller does this once the origin
     * has no urls left, so a run over many sites holds only the parsed
     * robots.txt of those still being crawled.
     *
     * @param {string} origin
     */
    forget(origin) {
      byOrigin.delete(origin);
    },

    /**
     * @param {string} rawUrl
     * @returns {Promise<{allowed: boolean, crawlDelay: number|null, reason: string|null,
     *   fetched: boolean}>} `fetched` is true only when this call had to request
     *   robots.txt, which lets the caller decide whether any load was added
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
      if (!parser) return deny(reason, fetched);

      // robots-parser returns undefined for a url outside the robots.txt origin,
      // which must never be mistaken for permission.
      const allowed = parser.isAllowed(url.href, userAgent);
      if (allowed === undefined) {
        return deny("url does not belong to this robots.txt origin", fetched);
      }

      if (!allowed) return deny("disallowed by robots.txt", fetched);

      const seconds = parser.getCrawlDelay(userAgent);

      return {
        allowed: true,
        crawlDelay: typeof seconds === "number" ? Math.round(seconds * 1000) : null,
        reason: null,
        fetched,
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
      response = await request(robotsUrl, { timeout, userAgent, accept: "text/plain" });
    } catch (error) {
      log(`could not fetch ${robotsUrl} (${error.name}); skipping this host`);
      return { parser: null, reason: `could not fetch robots.txt: ${error.name}` };
    }

    // 404 and friends mean no restrictions were published, so everything is fair
    // game. A 5xx means the answer exists but is unavailable, which is not the
    // same as permission.
    if (response.status >= 400 && response.status < 500) {
      await discard(response);
      return { parser: robotsParser(robotsUrl, ""), reason: null };
    }

    if (!response.ok) {
      await discard(response);
      log(`${robotsUrl} returned ${response.status}; skipping this host`);
      return { parser: null, reason: `robots.txt unavailable: HTTP ${response.status}` };
    }

    let bytes;
    try {
      bytes = await readCapped(response, MAX_ROBOTS_BYTES);
    } catch (error) {
      log(`could not read ${robotsUrl} (${error.message}); skipping this host`);
      return { parser: null, reason: `robots.txt unreadable: ${error.message}` };
    }

    if (bytes === TOO_LARGE) {
      log(`${robotsUrl} is larger than ${MAX_ROBOTS_BYTES} bytes; skipping this host`);
      return { parser: null, reason: "robots.txt too large to trust" };
    }

    return { parser: robotsParser(robotsUrl, new TextDecoder().decode(bytes)), reason: null };
  }
}

function deny(reason, fetched) {
  return { allowed: false, crawlDelay: null, reason, fetched };
}
