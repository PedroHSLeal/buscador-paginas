import { readFile, writeFile } from "node:fs/promises";
import { basename } from "node:path";

import { fetchPage } from "./crawl.mjs";
import { indexedHeaderFields } from "./headers.mjs";
import { hasEntry, makeEntry, putEntry } from "./links-db.mjs";
import { withRetry } from "./retry.mjs";
import { createRobotsGate } from "./robots.mjs";
import { runHostAware } from "./scheduler.mjs";
import { normalizeUrl, urlKey } from "./url.mjs";

/**
 * Reads the URL list and works out what actually needs fetching.
 *
 * @param {string} filePath
 * @param {object} db
 * @returns {Promise<{targets: Array<{sourceUrl: string, url: string, key: string}>,
 *   unusable: string[], duplicates: number, alreadyKnown: number}>}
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

  for (const line of content.split("\n")) {
    const sourceUrl = line.trim();
    if (!sourceUrl) continue;

    const normalized = normalizeUrl(sourceUrl);
    if (!normalized) {
      unusable.push(sourceUrl);
      continue;
    }

    // Most lines are already normalized. Reusing the line's string then lets
    // url and sourceUrl share one copy, in the targets and in the database.
    const url = normalized === sourceUrl ? sourceUrl : normalized;
    const key = urlKey(url);

    if (seen.has(key)) {
      duplicates++;
      continue;
    }
    seen.add(key);

    // O(1) per URL. The previous implementation rebuilt a list of every known
    // URL and scanned it, which was quadratic across a large run.
    if (hasEntry(db, key)) {
      alreadyKnown++;
      continue;
    }

    targets.push({ sourceUrl, url, key });
  }

  return { targets, unusable, duplicates, alreadyKnown };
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
 * Fetching and file writes happen in parallel across hosts; database updates
 * run in the scheduler's serialized collector, so there is a single writer, and
 * each one is appended to the database file as it happens.
 *
 * @returns {Promise<{attempted: number, saved: number, failed: number, skipped: number}>}
 */
export async function runCrawlStage({ targets, db, paths, config, log = console.log }) {
  const report = { attempted: 0, saved: 0, failed: 0, skipped: 0 };
  // Only the count, so the collector below does not keep the whole list alive.
  const total = targets.length;
  const gate = createRobotsGate({
    userAgent: config.userAgent,
    timeout: config.timeout,
    log,
  });

  // Urls left per origin, so an origin's robots.txt is dropped as soon as its
  // last url is recorded instead of being held for the whole run.
  const left = new Map();
  for (const { url } of targets) {
    const origin = originOf(url);
    left.set(origin, (left.get(origin) ?? 0) + 1);
  }

  await runHostAware(targets, {
    concurrency: config.concurrency,
    perHostDelay: config.perHostDelay,

    worker: async (target) => {
      const permission = await gate.check(target.url);

      if (!permission.allowed) {
        return {
          // Recorded as "skipped" rather than "failed": nothing went wrong, we
          // were simply not permitted to fetch it, and a report can tell "the
          // site said no" apart from "the site is broken".
          entry: entryFor(target, "skipped", {
            error: { name: "RobotsDisallowed", message: permission.reason ?? "not permitted by robots.txt" },
          }),
          crawlDelay: null,
          // Only the robots.txt fetch itself, if it happened here, touched the host.
          contacted: permission.fetched,
        };
      }

      const outcome = await withRetry(() => fetchPage(target.url, config), {
        maxRetries: config.maxRetries,
        baseDelay: config.retryBaseDelay,
        log: (message) => log(`${target.url}: ${message}`),
      });

      await Promise.all([
        outcome.headers && writeFile(paths.headersFile(target.key), JSON.stringify(outcome.headers)),
        outcome.ok && writeFile(paths.savedFile(target.key), outcome.html),
      ]);

      const { etag, lastModified } = indexedHeaderFields(outcome.headers);
      return {
        entry: entryFor(target, outcome.ok ? "saved" : "failed", {
          redirectUrl: outcome.redirectUrl,
          httpStatus: outcome.httpStatus,
          contentType: outcome.contentType,
          etag,
          lastModified,
          error: outcome.error,
        }),
        crawlDelay: permission.crawlDelay,
        contacted: true,
      };
    },

    // Lets robots.txt widen the gap for this host as soon as we learn about it.
    delayFromResult: (result) => result.value?.crawlDelay ?? null,

    // A url refused by robots.txt added no load, so it must not consume the
    // host's rate-limit window; otherwise a mostly-disallowed site crawls at the
    // rate limit for no reason.
    shouldDelay: (result) => result.value?.contacted !== false,

    onResult: async (result, target) => {
      let entry;
      if (result.ok) {
        entry = result.value.entry;
      } else {
        const message = String(result.error?.message ?? result.error);
        log(`unexpected error for ${target.url}: ${message}`);
        entry = entryFor(target, "failed", { error: { name: "StageError", message } });
      }

      putEntry(db, target.key, entry);
      report.attempted++;

      const origin = originOf(target.url);
      const count = left.get(origin) - 1;
      if (count > 0) {
        left.set(origin, count);
      } else {
        left.delete(origin);
        gate.forget(origin);
      }
      report[entry.status]++;

      if (report.attempted % PROGRESS_EVERY === 0) {
        log(`progress: ${report.attempted}/${total} urls processed`);
      }
    },
  });

  return report;
}

/** How often, in urls, progress is logged. */
const PROGRESS_EVERY = 100;

function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}

/** @param {"saved"|"failed"|"skipped"} status */
function entryFor({ sourceUrl, url }, status, fields = {}) {
  return makeEntry({ url, sourceUrl, status, fetchedAt: new Date().toISOString(), ...fields });
}
