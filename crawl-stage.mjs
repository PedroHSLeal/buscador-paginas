import { readFile, writeFile } from "node:fs/promises";
import { basename } from "node:path";

import { fetchPage } from "./crawl.mjs";
import { indexedHeaderFields } from "./headers.mjs";
import { hasEntry, makeEntry, putEntry, saveDatabase } from "./links-db.mjs";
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

    worker: async ({ sourceUrl, url, key }) => {
      const permission = await gate.check(url);

      if (!permission.allowed) {
        return {
          entry: skippedEntry({ sourceUrl, url }, permission.reason),
          crawlDelay: null,
          // Only the robots.txt fetch itself, if it happened here, touched the host.
          contacted: permission.fetched,
        };
      }

      const outcome = await withRetry(() => fetchPage(url, config), {
        maxRetries: config.maxRetries,
        baseDelay: config.retryBaseDelay,
        log: (message) => log(`${url}: ${message}`),
      });

      if (outcome.headers) {
        await writeFile(paths.headersFile(key), JSON.stringify(outcome.headers));
      }
      if (outcome.ok) {
        await writeFile(paths.savedFile(key), outcome.html);
      }

      return {
        entry: toEntry({ sourceUrl, url, outcome }),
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
      report.attempted++;

      const entry = result.ok
        ? result.value.entry
        : failedEntry(target, {
          name: "StageError",
          message: String(result.error?.message ?? result.error),
        });

      if (!result.ok) {
        log(`unexpected error for ${target.url}: ${result.error?.message ?? result.error}`);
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

function statusCounter(status) {
  if (status === "saved") return "saved";
  if (status === "skipped") return "skipped";
  return "failed";
}

function toEntry({ sourceUrl, url, outcome }) {
  const { contentType, etag, lastModified } = indexedHeaderFields(outcome.headers);

  return makeEntry({
    url,
    sourceUrl,
    redirectUrl: outcome.redirectUrl,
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
function skippedEntry({ sourceUrl, url }, reason) {
  return makeEntry({
    url,
    sourceUrl,
    status: "skipped",
    fetchedAt: new Date().toISOString(),
    error: { name: "RobotsDisallowed", message: reason ?? "not permitted by robots.txt" },
  });
}

function failedEntry({ sourceUrl, url }, error) {
  return makeEntry({
    url,
    sourceUrl,
    status: "failed",
    fetchedAt: new Date().toISOString(),
    error,
  });
}
