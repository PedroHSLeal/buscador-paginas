import { randomBytes } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename } from "node:path";

/** Current on-disk format. Older databases are rejected rather than upgraded. */
export const DB_VERSION = 2;

/** The database on disk is not a format this build understands. */
export class DatabaseVersionError extends Error {
  constructor(message) {
    super(message);
    this.name = "DatabaseVersionError";
    this.exitCode = 1;
  }
}

const MISSING = Symbol("missing");

/** @returns {{version: number, entries: Record<string, object>}} */
export function emptyDatabase() {
  return { version: DB_VERSION, entries: {} };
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
 * @param {boolean} [fields.unreadable] the saved page was converted and no
 *   article could be extracted from it. Extraction is deterministic, so it is
 *   not attempted again. Absent in databases written before it existed, which
 *   reads as false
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
  unreadable = false,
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
    unreadable,
  };
}

/**
 * Loads the database, creating an empty one if the file does not exist.
 *
 * Refuses to open any format other than the current one. Silently accepting an
 * older database would let a crawl write current entries beside incompatible ones
 * and corrupt both. There is no migration path: point `--out` at a fresh
 * directory, or delete the old workspace and crawl again.
 *
 * @param {string} dbPath
 * @throws {DatabaseVersionError}
 */
export async function loadDatabase(dbPath) {
  const raw = await readRawDatabase(dbPath);

  if (raw === MISSING) {
    const db = emptyDatabase();
    await saveDatabase(dbPath, db);
    return db;
  }

  // Valid JSON is not necessarily a database: `null`, an array or a string
  // would otherwise crash on the first property access with a TypeError that
  // names nothing.
  if (!isPlainObject(raw)) {
    throw new Error(
      `${basename(dbPath)} is not a database: expected a JSON object, found ${describeJson(raw)}.`,
    );
  }

  if (raw.version === undefined) {
    throw new DatabaseVersionError(
      `${basename(dbPath)} predates the current format and cannot be read. `
      + `Point --out at a new directory, or delete the workspace to start over.`,
    );
  }

  if (raw.version !== DB_VERSION) {
    throw new DatabaseVersionError(
      `${basename(dbPath)} has version ${raw.version}, but this build understands version ${DB_VERSION}.`,
    );
  }

  if (!isPlainObject(raw.entries)) {
    throw new Error(
      `${basename(dbPath)} is damaged: "entries" should be an object, found ${describeJson(raw.entries)}.`,
    );
  }

  return raw;
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function describeJson(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  if (value === undefined) return "nothing";
  return `a ${typeof value}`;
}

/**
 * Reads and parses the database file with no version check, so `loadDatabase` can
 * inspect the version before deciding whether to accept it.
 *
 * @param {string} dbPath
 * @returns {Promise<unknown>} the parsed JSON, or MISSING when there is no file.
 *   A sentinel rather than null, because a file containing `null` is damaged,
 *   not absent, and must not be replaced with an empty database.
 */
async function readRawDatabase(dbPath) {
  let text;
  try {
    text = await readFile(dbPath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return MISSING;
    throw error;
  }

  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${basename(dbPath)} is not valid JSON: ${error.message}`);
  }
}

/**
 * Writes the database atomically: a full write to a temporary file followed by a
 * rename, so an interrupted run can never leave a half-written index. `rename`
 * replaces the destination on both POSIX and Windows.
 *
 * The temporary name is unique per save. A fixed name let two runs on the same
 * workspace write into one file at once, and the rename could then publish a
 * mixture of both.
 *
 * @param {string} dbPath
 * @param {object} db
 */
export async function saveDatabase(dbPath, db) {
  const tmpPath = `${dbPath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;

  try {
    await writeFile(tmpPath, JSON.stringify(db));
    await rename(tmpPath, dbPath);
  } catch (error) {
    await rm(tmpPath, { force: true });
    throw error;
  }
}

/** @returns {boolean} whether this URL has already been seen, saved or failed */
export function hasEntry(db, key) {
  return Object.hasOwn(db.entries, key);
}

/**
 * Whether a known URL should still be fetched on this run. An entry recorded
 * because robots.txt could not be read says nothing about the page itself: the
 * host was down or unreachable, and nothing was requested. Treating it as
 * settled would lose the whole host for good after one bad moment.
 *
 * @returns {boolean}
 */
export function isAwaitingRobots(db, key) {
  const entry = db.entries[key];
  return entry?.status === "failed" && entry.error?.name === "RobotsUnavailable";
}

export function putEntry(db, key, entry) {
  db.entries[key] = entry;
}

/**
 * Saved pages that still need converting, paired with the URL to use as the
 * document base. The redirect target wins so relative links in a redirected page
 * resolve against where the page actually came from.
 *
 * @returns {Array<[string, string]>} `[key, baseUrl]` pairs
 */
export function entriesToConvert(db) {
  return Object.entries(db.entries)
    .filter(([, entry]) => entry.status === "saved" && !entry.processed && !entry.unreadable)
    .map(([key, entry]) => [key, entry.redirectUrl ?? entry.url]);
}

/**
 * Records the result of extracting a page. `processed: false` means the page
 * was read and held no article, so it is marked unreadable and left out of
 * later runs. A conversion that failed for some other reason, such as an I/O
 * error, should not be recorded at all, so the next run tries again.
 *
 * @returns {boolean} false if no such entry exists, so the caller can report the
 *   inconsistency rather than throwing inside a result collector
 */
export function markProcessed(db, key, processed) {
  const entry = db.entries[key];
  if (!entry) return false;

  entry.processed = processed;
  entry.unreadable = !processed;
  return true;
}

export function countByStatus(db) {
  const counts = { total: 0, saved: 0, failed: 0, skipped: 0, processed: 0 };

  for (const entry of Object.values(db.entries)) {
    counts.total++;
    if (entry.status === "saved") counts.saved++;
    if (entry.status === "failed") counts.failed++;
    if (entry.status === "skipped") counts.skipped++;
    if (entry.processed) counts.processed++;
  }

  return counts;
}
