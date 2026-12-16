#!/usr/bin/env node

import { helpText, parseConfig, UsageError, versionText } from "./config.mjs";
import { prepareTargets, runCrawlStage } from "./crawl-stage.mjs";
import { runConvertStage } from "./convert-stage.mjs";
import { closeDatabase, countByStatus, loadDatabase, saveDatabase } from "./links-db.mjs";
import { ensureWorkspace, workspacePaths } from "./paths.mjs";

/*
 * Pipeline:
 *   1. Read the URL list, normalize each URL and drop the ones already known.
 *   2. Crawl stage: fetch in parallel, writing pages/saved/<key>.html and
 *      pages/headers/<key>.json.
 *   3. Convert stage: turn each unconverted saved page into Markdown and
 *      extracted-article JSON.
 *
 * The database is written only from the pools' serialized result collectors, so
 * there is exactly one writer. Each result is appended to links-db.jsonl as it
 * happens, and the file is compacted, atomically, at the end of each stage.
 */

await main();

async function main() {
  let config;

  try {
    config = parseConfig(process.argv.slice(2));
  } catch (error) {
    return fail(error, { withHelp: true });
  }

  if (config.help) {
    console.log(helpText());
    return;
  }

  if (config.version) {
    console.log(versionText());
    return;
  }

  try {
    const paths = workspacePaths(config.out);
    await ensureWorkspace(paths);

    await crawl(config, paths);
  } catch (error) {
    return fail(error, { withHelp: false });
  }
}

async function crawl(config, paths) {
  const db = await loadDatabase(paths.db, { legacyPath: paths.legacyDb });
  try {
    await crawlAndConvert(config, paths, db);
  } finally {
    await closeDatabase(db);
  }
}

async function crawlAndConvert(config, paths, db) {
  const crawled = await crawlNewUrls(config, paths, db);
  await saveDatabase(db);
  console.log(
    `crawl finished: ${crawled.saved} saved, ${crawled.failed} failed, `
    + `${crawled.skipped} skipped by robots.txt`,
  );

  const converted = await runConvertStage({ db, paths, config, log: console.log });
  await saveDatabase(db);
  console.log(`conversion finished: ${converted.converted} converted, ${converted.failed} unreadable`);

  const totals = countByStatus(db);
  console.log(
    `workspace totals: ${totals.total} urls, ${totals.saved} saved, `
    + `${totals.failed} failed, ${totals.skipped} skipped, ${totals.processed} converted`,
  );
}

/**
 * Prepares and crawls the new urls. A function of its own so the target list
 * can be freed when the crawl ends instead of living through conversion.
 */
async function crawlNewUrls(config, paths, db) {
  const { targets, unusable, duplicates, alreadyKnown } = await prepareTargets(config.file, db);

  console.log(
    `${targets.length} new urls to fetch `
    + `(${alreadyKnown} already known, ${duplicates} duplicates, ${unusable.length} unusable, `
    + `concurrency ${config.concurrency})`,
  );

  for (const line of unusable) {
    console.log(`  unusable url skipped: ${line}`);
  }

  return runCrawlStage({ targets, db, paths, config });
}

/**
 * Reports a failure as one clean line rather than an unhandled rejection dump,
 * and sets the exit code: 2 for a usage error, 1 for anything else.
 */
function fail(error, { withHelp }) {
  if (error instanceof UsageError) {
    console.error(`error: ${error.message}\n`);
    if (withHelp) console.error(helpText());
    process.exitCode = error.exitCode;
    return;
  }

  console.error(`error: ${error.message}`);
  process.exitCode = 1;
}
