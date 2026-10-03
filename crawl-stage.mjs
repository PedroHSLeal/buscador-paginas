import { readFile, writeFile } from "node:fs/promises";
import { basename } from "node:path";

import { fetchPage } from "./crawl.mjs";
import { indexedHeaderFields } from "./headers.mjs";
import { hasEntry, isAwaitingRobots, makeEntry, putEntry, saveDatabase } from "./links-db.mjs";
import { requestedDelay, withRetry } from "./retry.mjs";
import { createRobotsGate } from "./robots.mjs";
import { runHostAware } from "./scheduler.mjs";
import { normalizeUrl, urlKey } from "./url.mjs";

/** Redirect hops followed before giving up, the same limit browsers use. */
export const MAX_REDIRECTS = 10;

/**
 * Longest a server's Retry-After can hold its host back. Generous enough to
 * honour any plausible request, while a hostile or broken value cannot stall a
 * run indefinitely.
 */
export const MAX_HOST_COOLDOWN = 60 * 60 * 1000;

/**
 * Reads the URL list and works out what actually needs fetching.
 *
 * @param {string} filePath
 * @param {object} db
 * @returns {Promise<{targets: Array<{sourceUrl: string, url: string, key: string}>,
 *   unusable: string[], duplicates: number, alreadyKnown: number, retried: number}>}
 *   `retried` counts known URLs fetched again because robots.txt was
 *   unavailable last time; they are included in `targets`
 */
export async function prepareTargets(filePath, db) {
  let content;
  try {
    content = await readFile(filePath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") {
      throw new Error(`cannot read url list ${basename(filePath)}: no such file`);
    }
    throw error;
  }

  const targets = [];
  const unusable = [];
  const seen = new Set();
  let duplicates = 0;
  let alreadyKnown = 0;
  let retried = 0;

  for (const line of content.split("\n")) {
    const sourceUrl = line.trim();
    if (!sourceUrl) continue;

    const url = normalizeUrl(sourceUrl);
    if (!url) {
      unusable.push(sourceUrl);
      continue;
    }

    const key = urlKey(url);

    if (seen.has(key)) {
      duplicates++;
      continue;
    }
    seen.add(key);

    // O(1) per URL. The previous implementation rebuilt a list of every known
    // URL and scanned it, which was quadratic across a large run.
    if (isAwaitingRobots(db, key)) {
      retried++;
    } else if (hasEntry(db, key)) {
      alreadyKnown++;
      continue;
    }

    targets.push({ sourceUrl, url, key });
  }

  return { targets, unusable, duplicates, alreadyKnown, retried };
}

/**
 * Fetches every target politely and records the outcome of each.
 *
 * Three policies apply in order, and each can stop a request before it is made:
 *   1. robots.txt for the URL's origin must permit it, and must be readable.
 *   2. Only one request at a time per host, spaced by the larger of
 *      `--per-host-delay` and any Crawl-delay robots.txt asks for.
 *   3. Transient failures are retried with backoff, honouring Retry-After.
 *
 * A redirect is not followed inside the request. Each hop goes back through the
 * scheduler as its own target, so all three policies apply to the host it
 * lands on, not only to the host the URL list named.
 *
 * Fetching and file writes happen in parallel across hosts; database mutation and
 * checkpointing run in the scheduler's serialized collector, so there is a single
 * writer.
 *
 * @returns {Promise<{attempted: number, saved: number, failed: number, skipped: number}>}
 */
export async function runCrawlStage({ targets, db, paths, config, log = console.log, robots }) {
  const report = { attempted: 0, saved: 0, failed: 0, skipped: 0 };
  const gate = robots ?? createRobotsGate({
    userAgent: config.userAgent,
    timeout: config.timeout,
    log,
  });

  await runHostAware(targets, {
    concurrency: config.concurrency,
    perHostDelay: config.perHostDelay,

    worker: async (target) => {
      const { url, key } = target;
      const permission = await gate.check(url);

      if (!permission.allowed) {
        return {
          // An unreadable robots.txt is an outage, not an answer: record it as
          // a failure the next run will retry, not as a refusal.
          entry: permission.unavailable
            ? failedEntry(target, { name: "RobotsUnavailable", message: permission.reason })
            : skippedEntry(target, permission.reason),
          crawlDelay: null,
          // Only the robots.txt fetch itself, if it happened here, touched the host.
          contacted: permission.fetched,
        };
      }

      const outcome = await withRetry(() => fetchPage(url, config), {
        maxRetries: config.maxRetries,
        baseDelay: config.retryBaseDelay,
        // A retry is another request to this host, so it waits at least as long
        // as the scheduler would make any other request wait.
        minDelay: Math.max(config.perHostDelay ?? 0, permission.crawlDelay ?? 0),
        log: (message) => log(`${url}: ${message}`),
      });

      if (outcome.location) {
        return {
          ...redirectStep(target, outcome),
          crawlDelay: permission.crawlDelay,
          contacted: true,
        };
      }

      if (outcome.headers) {
        await writeFile(paths.headersFile(key), JSON.stringify(outcome.headers));
      }
      if (outcome.ok) {
        await writeFile(paths.savedFile(key), outcome.html);
      }

      return {
        entry: toEntry(target, outcome),
        crawlDelay: permission.crawlDelay,
        contacted: true,
        // A failure the server asked us to wait on keeps the rest of this
        // host's urls waiting too, not only the retries of this one.
        cooldown: outcome.ok ? null : hostCooldown(outcome),
      };
    },

    // A redirect continues as a new target under the host it points to.
    followUp: (result) => result.value?.next ?? null,

    // Lets robots.txt widen the gap for this host as soon as we learn about it.
    delayFromResult: (result) => result.value?.crawlDelay ?? null,

    cooldownFromResult: (result) => result.value?.cooldown ?? null,

    // A url refused by robots.txt added no load, so it must not consume the
    // host's rate-limit window; otherwise a mostly-disallowed site crawls at the
    // rate limit for no reason.
    shouldDelay: (result) => result.value?.contacted !== false,

    onResult: async (result, target) => {
      report.attempted++;

      const entry = result.ok
        ? result.value.entry
        : failedEntry(target, {
          name: "StageError",
          message: String(result.error?.message ?? result.error),
        });

      if (!result.ok) {
        log(`unexpected error for ${entryUrlOf(target)}: ${result.error?.message ?? result.error}`);
      }

      putEntry(db, target.key, entry);
      report[statusCounter(entry.status)]++;

      if (report.attempted % config.checkpointEvery === 0) {
        await saveDatabase(paths.db, db);
        log(`checkpoint: ${report.attempted}/${targets.length} urls processed`);
      }
    },
  });

  return report;
}

function hostCooldown(outcome) {
  const requested = requestedDelay(outcome);
  return requested === null ? null : Math.min(requested, MAX_HOST_COOLDOWN);
}

function statusCounter(status) {
  if (status === "saved") return "saved";
  if (status === "skipped") return "skipped";
  return "failed";
}

/**
 * Turns a redirect into the next hop to schedule, or into a failed entry when
 * the chain is too long or points somewhere this crawler cannot fetch.
 *
 * A hop keeps the original entry's identity: `entryUrl` and `key` stay those of
 * the URL from the list, while `url` moves to the hop being fetched.
 */
function redirectStep(target, outcome) {
  const hops = (target.hops ?? 0) + 1;
  const next = normalizeUrl(outcome.location);

  if (!next) {
    return {
      entry: toEntry(target, {
        ...outcome,
        error: { name: "UnsupportedRedirect", message: `redirect to unsupported url ${outcome.location}` },
      }),
    };
  }

  if (hops > MAX_REDIRECTS) {
    return {
      entry: toEntry(target, {
        ...outcome,
        error: { name: "TooManyRedirects", message: `more than ${MAX_REDIRECTS} redirects` },
      }),
    };
  }

  return {
    next: { ...target, entryUrl: entryUrlOf(target), url: next, hops },
  };
}

/** The normalized URL from the list, which identifies the entry across hops. */
function entryUrlOf(target) {
  return target.entryUrl ?? target.url;
}

/** Where the entry's content actually came from, when that differs from its url. */
function redirectUrlOf(target) {
  return target.entryUrl ? target.url : null;
}

function toEntry(target, outcome) {
  const { contentType, etag, lastModified } = indexedHeaderFields(outcome.headers);

  return makeEntry({
    url: entryUrlOf(target),
    sourceUrl: target.sourceUrl,
    redirectUrl: redirectUrlOf(target),
    status: outcome.ok ? "saved" : "failed",
    httpStatus: outcome.httpStatus,
    contentType: outcome.contentType ?? contentType,
    etag,
    lastModified,
    fetchedAt: new Date().toISOString(),
    error: outcome.error,
  });
}

/**
 * Recorded as "skipped" rather than "failed": nothing went wrong, we were simply
 * not permitted to fetch it. Keeping it distinct means a report can tell
 * "the site said no" apart from "the site is broken".
 */
function skippedEntry(target, reason) {
  return makeEntry({
    url: entryUrlOf(target),
    sourceUrl: target.sourceUrl,
    redirectUrl: redirectUrlOf(target),
    status: "skipped",
    fetchedAt: new Date().toISOString(),
    error: {
      name: "RobotsDisallowed",
      message: target.entryUrl
        ? `redirect to ${target.url}: ${reason ?? "not permitted by robots.txt"}`
        : reason ?? "not permitted by robots.txt",
    },
  });
}

function failedEntry(target, error) {
  return makeEntry({
    url: entryUrlOf(target),
    sourceUrl: target.sourceUrl,
    redirectUrl: redirectUrlOf(target),
    status: "failed",
    fetchedAt: new Date().toISOString(),
    error,
  });
}
