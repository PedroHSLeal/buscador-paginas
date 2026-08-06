import { copyFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { indexedHeaderFields, sanitizeHeaders } from "./headers.mjs";
import {
  DB_VERSION,
  DatabaseVersionError,
  emptyDatabase,
  makeEntry,
  putEntry,
  readRawDatabase,
  saveDatabase,
} from "./links-db.mjs";
import { normalizeUrl, urlKey } from "./url.mjs";

/**
 * Upgrades a version 1 workspace to the current format.
 *
 * Version 1 kept a `saved` map keyed by random UUID plus a `failed` array whose
 * elements were sometimes bare URL strings and sometimes objects, and it stored
 * every response header inline — including session cookies. This converts all of
 * that to a single entries map keyed by a hash of the normalized URL, with
 * headers moved to their own sanitized files.
 *
 * Safe to re-run: it reports an already-current database as a no-op, and the
 * rename step treats "source gone, destination present" as already done, so a
 * crash between renaming files and writing the database resumes cleanly.
 *
 * @param {object} args
 * @param {ReturnType<import("./paths.mjs").workspacePaths>} args.paths
 * @param {boolean} args.dryRun report only, write nothing
 * @param {(message: string) => void} [args.log]
 */
export async function runMigration({ paths, dryRun, log = console.log }) {
  const report = {
    missing: false,
    alreadyCurrent: false,
    migrated: 0,
    unusable: 0,
    collisions: 0,
    missingArtifacts: 0,
    renamed: 0,
    backupPath: null,
  };

  const raw = await readRawDatabase(paths.db);

  if (raw === null) {
    report.missing = true;
    log(`no database at ${paths.db}; nothing to migrate.`);
    return report;
  }

  if (raw.version === DB_VERSION) {
    report.alreadyCurrent = true;
    log(`database is already at version ${DB_VERSION}; nothing to do.`);
    return report;
  }

  if (raw.version !== undefined) {
    throw new DatabaseVersionError(
      `cannot migrate a database with version ${raw.version}; this build understands version 1 and ${DB_VERSION}.`,
    );
  }

  const plan = await resolvePlan(planCandidates(raw, report), paths, report);

  if (dryRun) {
    log(describe(report, plan, { dryRun: true }));
    return report;
  }

  report.backupPath = paths.backupFile();
  await copyFile(paths.db, report.backupPath);

  const db = emptyDatabase();

  for (const item of plan) {
    // Renames happen before the database write. If the process dies here, a
    // re-run finds the destination already in place and carries on.
    report.renamed += await moveArtifact(join(paths.saved, `${item.uuid}.html`), paths.savedFile(item.key));
    report.renamed += await moveArtifact(join(paths.markdowned, `${item.uuid}.md`), paths.markdownFile(item.key));
    report.renamed += await moveArtifact(join(paths.extracted, `${item.uuid}.json`), paths.extractedFile(item.key));

    for (const loser of item.discard) {
      await rm(join(paths.saved, `${loser}.html`), { force: true });
      await rm(join(paths.markdowned, `${loser}.md`), { force: true });
      await rm(join(paths.extracted, `${loser}.json`), { force: true });
    }

    if (item.headers) {
      await writeFile(paths.headersFile(item.key), JSON.stringify(item.headers));
    }

    let entry = item.entry;

    // A saved entry with no HTML cannot be converted, so record it as failed
    // rather than leaving a permanently unconvertible "saved" row.
    if (entry.status === "saved" && !(await exists(paths.savedFile(item.key)))) {
      report.missingArtifacts++;
      entry = makeEntry({
        ...entry,
        status: "failed",
        processed: false,
        error: { name: "MissingArtifact", message: "no saved html found during migration" },
      });
    }

    putEntry(db, item.key, entry);
  }

  await saveDatabase(paths.db, db);

  log(describe(report, plan, { dryRun: false }));
  log(
    `The backup at ${report.backupPath} is a faithful copy of the old database and still `
    + `contains any cookies it held. Delete it once you have verified the migration.`,
  );

  return report;
}

/**
 * Groups every version 1 record by the key its URL hashes to, without touching
 * the filesystem. A key may end up with several candidates when the same URL was
 * crawled under more than one UUID; `resolvePlan` decides which one survives.
 */
function planCandidates(raw, report) {
  /** @type {Map<string, Array<{key: string, uuid: string|null, entry: object, headers: object|null}>>} */
  const byKey = new Map();

  for (const [uuid, data] of Object.entries(raw.saved ?? {})) {
    const url = normalizeUrl(data?.sourceUrl);
    if (!url) {
      report.unusable++;
      continue;
    }

    const key = urlKey(url);
    const { contentType, etag, lastModified } = indexedHeaderFields(data.headers);

    const candidate = {
      key,
      uuid,
      headers: sanitizeHeaders(data.headers),
      entry: makeEntry({
        url,
        sourceUrl: data.sourceUrl,
        redirectUrl: data.redirectUrl ?? null,
        status: "saved",
        contentType,
        etag,
        lastModified,
        processed: data.processed ?? false,
      }),
    };

    const existing = byKey.get(key);
    if (existing) {
      report.collisions++;
      existing.push(candidate);
    } else {
      byKey.set(key, [candidate]);
    }
  }

  for (const record of raw.failed ?? []) {
    const isString = typeof record === "string";
    const sourceUrl = isString ? record : record?.sourceUrl;
    const url = normalizeUrl(sourceUrl);

    if (!url) {
      report.unusable++;
      continue;
    }

    const key = urlKey(url);

    // A later success outranks an earlier failure.
    if (byKey.has(key)) continue;

    const rawHeaders = isString ? null : record.headers;
    const headers = sanitizeHeaders(rawHeaders);
    const { contentType, etag, lastModified } = indexedHeaderFields(rawHeaders);

    byKey.set(key, [{
      key,
      uuid: null,
      headers: Object.keys(headers).length > 0 ? headers : null,
      entry: makeEntry({
        url,
        sourceUrl,
        redirectUrl: isString ? null : record.redirectUrl ?? null,
        status: "failed",
        contentType,
        etag,
        lastModified,
        error: { name: "MigratedFailure", message: "failed before the migration; no status recorded" },
      }),
    }]);
  }

  return byKey;
}

/**
 * Picks the surviving candidate for each key by looking at the artifacts on disk.
 *
 * Iteration order of the version 1 `saved` map says nothing about which copy is
 * the good one, so a candidate that still has its HTML always beats one that does
 * not, and among those the most recently written file wins. Choosing by position
 * instead would let a stale copy overwrite a fresh one, or discard the only
 * surviving file.
 *
 * Runs for dry runs too, so the report matches what a real run would do.
 */
async function resolvePlan(byKey, paths, report) {
  const plan = [];

  for (const candidates of byKey.values()) {
    const ranked = [];

    for (const candidate of candidates) {
      const info = candidate.uuid
        ? await statOrNull(join(paths.saved, `${candidate.uuid}.html`))
        : null;
      ranked.push({ candidate, hasFile: info !== null, mtimeMs: info?.mtimeMs ?? -Infinity });
    }

    ranked.sort((a, b) => (b.hasFile - a.hasFile) || (b.mtimeMs - a.mtimeMs));

    const [winner, ...losers] = ranked;

    plan.push({
      ...winner.candidate,
      discard: losers.map(loser => loser.candidate.uuid).filter(Boolean),
    });
  }

  report.migrated = plan.length;

  return plan;
}

/**
 * Moves one artifact if it is still at its old path. When two UUIDs collided,
 * the newer file wins, so an existing destination is only overwritten if the
 * source is newer.
 *
 * @returns {Promise<number>} 1 if a file was moved, 0 otherwise
 */
async function moveArtifact(from, to) {
  if (from === to) return 0;

  const source = await statOrNull(from);
  if (!source) return 0;

  const destination = await statOrNull(to);
  if (destination && destination.mtimeMs >= source.mtimeMs) {
    await rm(from, { force: true });
    return 0;
  }

  await rename(from, to);
  return 1;
}

async function statOrNull(path) {
  try {
    return await stat(path);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function exists(path) {
  return (await statOrNull(path)) !== null;
}

function describe(report, plan, { dryRun }) {
  const saved = plan.filter(item => item.entry.status === "saved").length;
  const failed = plan.length - saved;
  const prefix = dryRun ? "dry run: would migrate" : "migrated";

  return [
    `${prefix} ${report.migrated} entries (${saved} saved, ${failed} failed)`,
    report.unusable ? `  skipped ${report.unusable} entries with an unusable url` : null,
    report.collisions ? `  resolved ${report.collisions} url collisions between duplicate crawls` : null,
    report.missingArtifacts ? `  ${report.missingArtifacts} saved entries had no html and were recorded as failed` : null,
  ].filter(Boolean).join("\n");
}
