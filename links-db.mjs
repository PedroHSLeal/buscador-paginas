import { createReadStream, createWriteStream } from "node:fs";
import { readFile, rename, stat } from "node:fs/promises";
import { basename } from "node:path";
import { createInterface } from "node:readline";
import { once } from "node:events";

/**
 * Current on-disk format: JSON Lines. The first line is `{"version":3}`; every
 * other line is either a full entry, `{"key": ..., ...entry}`, or an update
 * that marks an entry converted, `{"key": ..., "processed": true|false}`.
 *
 * Lines are only ever appended while the program runs, so recording a result
 * costs one short write however large the database is. Compaction rewrites the
 * file with one full line per key, streaming, at the end of each stage.
 */
export const DB_VERSION = 3;

/** The previous format: one JSON object, read once to migrate it. */
const LEGACY_VERSION = 2;

/**
 * What the program keeps in memory per key, instead of the whole entry: the
 * fields it never reads (etag, error, httpStatus, fetchedAt...) stay on disk.
 * A saved page still waiting for conversion is its base url, a string, which
 * is all the convert stage needs.
 */
const PROCESSED = 1;
/** Saved, not converted, base url unknown in memory. Unreachable in practice: see markProcessed. */
const PENDING_NO_BASE = 2;
const FAILED = 3;
const SKIPPED = 4;

/** The database on disk is not a format this build understands. */
export class DatabaseVersionError extends Error {
  constructor(message) {
    super(message);
    this.name = "DatabaseVersionError";
    this.exitCode = 1;
  }
}

/**
 * A database with no file behind it: every update is kept in the index only.
 * `loadDatabase` returns one backed by a file.
 *
 * @returns {{index: Map<string, number|string>, path: string|null, out: import("node:fs").WriteStream|null, repeated: Map<string, number>}}
 */
export function emptyDatabase() {
  return { index: new Map(), path: null, out: null, repeated: new Map() };
}

/**
 * Builds a canonical entry. Every field is always present, so consumers never
 * have to distinguish "absent" from "null" — the ambiguity that made version 1's
 * `failed` list hold both bare strings and objects.
 *
 * @param {object} fields
 * @param {string} fields.url normalized URL, the identity of this entry
 * @param {"saved"|"failed"|"skipped"} fields.status `skipped` means robots.txt
 *   did not permit the fetch, which is not the same as a failure
 */
export function makeEntry({
  url,
  sourceUrl = url,
  redirectUrl = null,
  status,
  httpStatus = null,
  contentType = null,
  etag = null,
  lastModified = null,
  fetchedAt = null,
  error = null,
  processed = false,
}) {
  return {
    url,
    sourceUrl,
    redirectUrl,
    status,
    httpStatus,
    contentType,
    etag,
    lastModified,
    fetchedAt,
    error,
    processed,
  };
}

/**
 * Opens the database at `dbPath`, creating it if absent, and replays it into
 * the in-memory index. A `links-db.json` in the previous format beside it is
 * migrated once and kept as `links-db.json.v2.bak`.
 *
 * Refuses any other format. Silently accepting one would let a crawl write
 * current entries beside incompatible ones and corrupt both.
 *
 * @param {string} dbPath
 * @param {{legacyPath?: string}} [options]
 * @throws {DatabaseVersionError}
 */
export async function loadDatabase(dbPath, { legacyPath } = {}) {
  const db = { ...emptyDatabase(), path: dbPath };

  if (!(await exists(dbPath))) {
    if (legacyPath && await exists(legacyPath)) {
      await migrateLegacy(legacyPath, dbPath);
    } else {
      await writeLines(dbPath, [JSON.stringify({ version: DB_VERSION })]);
    }
  }

  let first = true;
  let broken = null;

  for await (const line of readLines(dbPath)) {
    if (first) {
      checkHeader(line, dbPath);
      first = false;
      continue;
    }
    if (!line.trim()) continue;

    // A line that does not parse is tolerated only as the very last one: that
    // is a write cut short by a crash. Anywhere else the file is corrupt.
    if (broken) throw corrupt(dbPath, broken);

    let record;
    try {
      record = JSON.parse(line);
    } catch (error) {
      broken = error;
      continue;
    }
    apply(db, record);
  }

  if (first) throw corrupt(dbPath, new Error("the file is empty"));

  db.out = appender(dbPath);
  return db;
}

/**
 * Rewrites the file with one full line per key, reading and writing line by
 * line so the database is never held as one string, then reopens it for
 * appending. Atomic: written to a temporary file and renamed over the old one.
 * A database with no file behind it has nothing to compact.
 */
export async function saveDatabase(db) {
  if (!db.path) return;

  await closeOut(db);

  const tmpPath = `${db.path}.tmp`;
  const out = createWriteStream(tmpPath);
  const skip = new Map(db.repeated);

  await write(out, JSON.stringify({ version: DB_VERSION }));
  let first = true;
  for await (const line of readLines(db.path)) {
    if (first) { first = false; continue; }

    const record = parseOrNull(line);
    if (!record || !isFullEntry(record)) continue;

    // Earlier lines for a key that was written again are superseded.
    const pending = skip.get(record.key);
    if (pending) {
      skip.set(record.key, pending - 1);
      continue;
    }

    record.processed = db.index.get(record.key) === PROCESSED;
    await write(out, JSON.stringify(record));
  }
  out.end();
  await once(out, "close");

  await rename(tmpPath, db.path);
  db.repeated.clear();
  db.out = appender(db.path);
}

/** Flushes and closes the file. Call once the database is no longer needed. */
export async function closeDatabase(db) {
  await closeOut(db);
}

/**
 * Every entry, complete, as stored on disk with updates applied. For reports
 * and tests: it reads the whole file into one object, which the program
 * itself never does.
 *
 * @returns {Promise<Record<string, object>>}
 */
export async function readEntries(db) {
  if (!db.path) throw new Error("this database has no file behind it");
  await flushOut(db);

  const entries = {};
  let first = true;
  for await (const line of readLines(db.path)) {
    if (first) { first = false; continue; }
    const record = parseOrNull(line);
    if (!record) continue;

    const { key, ...fields } = record;
    if (isFullEntry(record)) entries[key] = fields;
    else if (entries[key]) entries[key].processed = record.processed;
  }
  return entries;
}

/** @returns {boolean} whether this URL has already been seen, saved or failed */
export function hasEntry(db, key) {
  return db.index.has(key);
}

export function putEntry(db, key, entry) {
  if (db.index.has(key)) db.repeated.set(key, (db.repeated.get(key) ?? 0) + 1);
  db.index.set(key, stateOf(entry));
  db.out?.write(`${JSON.stringify({ key, ...entry })}\n`);
}

/**
 * Saved pages that still need converting, paired with the URL to use as the
 * document base. The redirect target wins so relative links in a redirected page
 * resolve against where the page actually came from.
 *
 * @returns {Array<[string, string]>} `[key, baseUrl]` pairs
 */
export function entriesToConvert(db) {
  const result = [];
  for (const [key, state] of db.index) {
    if (typeof state === "string") result.push([key, state]);
  }
  return result;
}

/**
 * Records whether a saved page was converted. An unconverted page keeps its
 * base url in memory so the next run retries it.
 *
 * Only pending pages reach this from the convert stage. Marking a converted
 * page unconverted is still recorded on disk, but its base url is no longer in
 * memory, so it is retried from the next run rather than this one.
 *
 * @returns {boolean} false if no such entry exists, so the caller can report the
 *   inconsistency rather than throwing inside a result collector
 */
export function markProcessed(db, key, processed) {
  const state = db.index.get(key);
  if (state === undefined) return false;

  if (processed) db.index.set(key, PROCESSED);
  else if (state === PROCESSED) db.index.set(key, PENDING_NO_BASE);

  db.out?.write(`${JSON.stringify({ key, processed })}\n`);
  return true;
}

/** @returns {{status: "saved"|"failed"|"skipped", processed: boolean} | undefined} */
export function entryState(db, key) {
  const state = db.index.get(key);
  if (state === undefined) return undefined;
  if (state === FAILED) return { status: "failed", processed: false };
  if (state === SKIPPED) return { status: "skipped", processed: false };
  return { status: "saved", processed: state === PROCESSED };
}

export function countByStatus(db) {
  const counts = { total: 0, saved: 0, failed: 0, skipped: 0, processed: 0 };
  for (const state of db.index.values()) {
    counts.total++;
    if (state === FAILED) counts.failed++;
    else if (state === SKIPPED) counts.skipped++;
    else counts.saved++;
    if (state === PROCESSED) counts.processed++;
  }
  return counts;
}

function stateOf(entry) {
  if (entry.status === "failed") return FAILED;
  if (entry.status === "skipped") return SKIPPED;
  return entry.processed ? PROCESSED : entry.redirectUrl ?? entry.url;
}

function apply(db, record) {
  if (typeof record?.key !== "string") return;

  if (isFullEntry(record)) {
    const { key, ...entry } = record;
    if (db.index.has(key)) db.repeated.set(key, (db.repeated.get(key) ?? 0) + 1);
    db.index.set(key, stateOf(entry));
    return;
  }

  const state = db.index.get(record.key);
  if (state === undefined) return;
  if (record.processed) db.index.set(record.key, PROCESSED);
  else if (state === PROCESSED) db.index.set(record.key, PENDING_NO_BASE);
}

function isFullEntry(record) {
  return typeof record.status === "string";
}

function checkHeader(line, dbPath) {
  const header = parseOrNull(line);
  if (header?.version === DB_VERSION) return;

  throw new DatabaseVersionError(
    header?.version === undefined
      ? `${basename(dbPath)} does not start with a version line and cannot be read. `
        + `Point --out at a new directory, or delete the workspace to start over.`
      : `${basename(dbPath)} has version ${header.version}, but this build understands version ${DB_VERSION}.`,
  );
}

/**
 * Converts a version 2 `links-db.json` into the line format. Reading it whole
 * is unavoidable, since it is one JSON value, but it happens once.
 */
async function migrateLegacy(legacyPath, dbPath) {
  let raw;
  try {
    raw = JSON.parse(await readFile(legacyPath, "utf8"));
  } catch (error) {
    throw new Error(`${basename(legacyPath)} is not valid JSON: ${error.message}`);
  }

  if (raw.version === undefined) {
    throw new DatabaseVersionError(
      `${basename(legacyPath)} predates the current format and cannot be read. `
      + `Point --out at a new directory, or delete the workspace to start over.`,
    );
  }
  if (raw.version !== LEGACY_VERSION) {
    throw new DatabaseVersionError(
      `${basename(legacyPath)} has version ${raw.version}, but this build understands version ${LEGACY_VERSION} for migration.`,
    );
  }

  const lines = [JSON.stringify({ version: DB_VERSION })];
  for (const [key, entry] of Object.entries(raw.entries ?? {})) {
    lines.push(JSON.stringify({ key, ...entry }));
  }
  await writeLines(dbPath, lines);
  await rename(legacyPath, `${legacyPath}.v2.bak`);
}

/** Writes a whole new file atomically: temporary file, then rename. */
async function writeLines(path, lines) {
  const tmpPath = `${path}.tmp`;
  const out = createWriteStream(tmpPath);
  for (const line of lines) await write(out, line);
  out.end();
  await once(out, "close");
  await rename(tmpPath, path);
}

/** Writes one line, waiting when the stream asks for it so writes cannot pile up. */
async function write(out, line) {
  if (!out.write(`${line}\n`)) await once(out, "drain");
}

function appender(path) {
  return createWriteStream(path, { flags: "a" });
}

async function flushOut(db) {
  if (!db.out) return;
  // An empty write calls back once everything before it is handed to the OS.
  await new Promise((resolve, reject) => db.out.write("", (error) => (error ? reject(error) : resolve())));
}

async function closeOut(db) {
  if (!db.out) return;
  const out = db.out;
  db.out = null;
  out.end();
  await once(out, "close");
}

function readLines(path) {
  return createInterface({ input: createReadStream(path, "utf8"), crlfDelay: Infinity });
}

function parseOrNull(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function corrupt(dbPath, error) {
  return new Error(`${basename(dbPath)} is not valid JSON Lines: ${error.message}`);
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}
