import { readFile, writeFile } from "node:fs/promises";
import { basename } from "node:path";

import { fetchPage } from "./crawl.mjs";
import { indexedHeaderFields } from "./headers.mjs";
import { hasEntry, makeEntry, putEntry, saveDatabase } from "./links-db.mjs";
import { pool } from "./pool.mjs";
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
 * Fetches every target, writing the HTML and headers, and records the outcome of
 * each in the database.
 *
 * The fetching and file writes run in parallel; database mutation and
 * checkpointing happen in the pool's serialized collector, so there is a single
 * writer.
 *
 * @returns {Promise<{attempted: number, saved: number, failed: number}>}
 */
export async function runCrawlStage({ targets, db, paths, config, log = console.log }) {
  const report = { attempted: 0, saved: 0, failed: 0 };

  await pool(targets, {
    concurrency: config.concurrency,

    worker: async ({ sourceUrl, url, key }) => {
      const outcome = await fetchPage(url, config);

      if (outcome.headers) {
        await writeFile(paths.headersFile(key), JSON.stringify(outcome.headers));
      }
      if (outcome.ok) {
        await writeFile(paths.savedFile(key), outcome.html);
      }

      return toEntry({ sourceUrl, url, outcome });
    },

    onResult: async (result, target) => {
      report.attempted++;

      const entry = result.ok
        ? result.value
        : failedEntry(target, { name: "StageError", message: String(result.error?.message ?? result.error) });

      if (!result.ok) log(`unexpected error for ${target.url}: ${result.error?.message ?? result.error}`);

      putEntry(db, target.key, entry);
      if (entry.status === "saved") report.saved++;
      else report.failed++;

      if (report.attempted % config.checkpointEvery === 0) {
        await saveDatabase(paths.db, db);
        log(`checkpoint: ${report.attempted}/${targets.length} urls fetched`);
      }
    },
  });

  return report;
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

function failedEntry({ sourceUrl, url }, error) {
  return makeEntry({
    url,
    sourceUrl,
    status: "failed",
    fetchedAt: new Date().toISOString(),
    error,
  });
}
