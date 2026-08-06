import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  DB_VERSION,
  DatabaseVersionError,
  emptyDatabase,
  loadDatabase,
  readRawDatabase,
  saveDatabase,
  makeEntry,
  hasEntry,
  putEntry,
  entriesToConvert,
  markProcessed,
  countByStatus,
} from "./links-db.mjs";
import { withTempDir } from "./fixtures.mjs";

test("emptyDatabase is versioned and has no entries", () => {
  assert.deepEqual(emptyDatabase(), { version: DB_VERSION, entries: {} });
  assert.equal(DB_VERSION, 2);
});

test("makeEntry fills every field with an explicit default", () => {
  const entry = makeEntry({ url: "https://x.com/a", status: "saved" });

  assert.deepEqual(Object.keys(entry).sort(), [
    "contentType", "error", "etag", "fetchedAt", "httpStatus",
    "lastModified", "processed", "redirectUrl", "sourceUrl", "status", "url",
  ]);
  assert.equal(entry.url, "https://x.com/a");
  assert.equal(entry.sourceUrl, "https://x.com/a");
  assert.equal(entry.status, "saved");
  assert.equal(entry.processed, false);
  assert.equal(entry.error, null);
  assert.equal(entry.redirectUrl, null);
  assert.equal(entry.httpStatus, null);
});

test("makeEntry keeps a distinct sourceUrl for traceability", () => {
  const entry = makeEntry({
    url: "https://x.com/a",
    sourceUrl: "HTTP://X.com/a#frag",
    status: "saved",
  });

  assert.equal(entry.sourceUrl, "HTTP://X.com/a#frag");
});

test("loadDatabase creates a versioned database when none exists", async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, "links-db.json");

    const db = await loadDatabase(dbPath);

    assert.deepEqual(db, emptyDatabase());
    assert.deepEqual(JSON.parse(await readFile(dbPath, "utf8")), emptyDatabase());
  });
});

test("loadDatabase round-trips a saved database", async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, "links-db.json");
    const db = emptyDatabase();
    putEntry(db, "k1", makeEntry({ url: "https://x.com/a", status: "saved" }));

    await saveDatabase(dbPath, db);

    assert.deepEqual(await loadDatabase(dbPath), db);
  });
});

test("loadDatabase refuses a version 1 database and names the migrate command", async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, "links-db.json");
    await writeFile(dbPath, JSON.stringify({ saved: { u1: { sourceUrl: "https://x.com/a" } }, failed: [] }));

    await assert.rejects(() => loadDatabase(dbPath), DatabaseVersionError);
    await assert.rejects(() => loadDatabase(dbPath), /migrate/);
  });
});

test("loadDatabase refuses an unknown future version rather than guessing", async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, "links-db.json");
    await writeFile(dbPath, JSON.stringify({ version: 99, entries: {} }));

    await assert.rejects(() => loadDatabase(dbPath), DatabaseVersionError);
    await assert.rejects(() => loadDatabase(dbPath), /99/);
  });
});

test("loadDatabase reports a corrupt database clearly", async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, "links-db.json");
    await writeFile(dbPath, "{ not json");

    await assert.rejects(() => loadDatabase(dbPath), /links-db\.json/);
  });
});

test("saveDatabase leaves no temporary file behind", async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, "links-db.json");

    await saveDatabase(dbPath, emptyDatabase());

    await assert.rejects(() => readFile(`${dbPath}.tmp`, "utf8"), /ENOENT/);
  });
});

test("saveDatabase overwrites an existing database", async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, "links-db.json");
    await saveDatabase(dbPath, emptyDatabase());

    const db = emptyDatabase();
    putEntry(db, "k1", makeEntry({ url: "https://x.com/a", status: "saved" }));
    await saveDatabase(dbPath, db);

    assert.deepEqual(await loadDatabase(dbPath), db);
  });
});

test("readRawDatabase returns the parsed file without a version check", async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, "links-db.json");
    const v1 = { saved: { u1: { sourceUrl: "https://x.com/a" } }, failed: [] };
    await writeFile(dbPath, JSON.stringify(v1));

    assert.deepEqual(await readRawDatabase(dbPath), v1);
  });
});

test("readRawDatabase returns null when the file is absent", async () => {
  await withTempDir(async (dir) => {
    assert.equal(await readRawDatabase(join(dir, "nope.json")), null);
  });
});

test("hasEntry answers in constant time without scanning", () => {
  const db = emptyDatabase();
  putEntry(db, "k1", makeEntry({ url: "https://x.com/a", status: "saved" }));

  assert.equal(hasEntry(db, "k1"), true);
  assert.equal(hasEntry(db, "k2"), false);
});

test("entriesToConvert returns unprocessed saved entries only", () => {
  const db = emptyDatabase();
  putEntry(db, "a", makeEntry({ url: "https://x.com/1", status: "saved" }));
  putEntry(db, "b", makeEntry({ url: "https://x.com/2", status: "saved", processed: true }));
  putEntry(db, "c", makeEntry({ url: "https://x.com/3", status: "failed" }));

  assert.deepEqual(entriesToConvert(db), [["a", "https://x.com/1"]]);
});

test("entriesToConvert prefers the redirect target as the document base url", () => {
  const db = emptyDatabase();
  putEntry(db, "a", makeEntry({
    url: "https://x.com/1",
    redirectUrl: "https://x.com/1-final",
    status: "saved",
  }));

  assert.deepEqual(entriesToConvert(db), [["a", "https://x.com/1-final"]]);
});

test("markProcessed records the outcome and reports that the entry existed", () => {
  const db = emptyDatabase();
  putEntry(db, "a", makeEntry({ url: "https://x.com/1", status: "saved" }));

  assert.equal(markProcessed(db, "a", true), true);
  assert.equal(db.entries.a.processed, true);
});

test("markProcessed reports a missing entry instead of throwing", () => {
  const db = emptyDatabase();

  assert.equal(markProcessed(db, "ghost", true), false);
});

test("countByStatus counts saved, failed, skipped and converted entries", () => {
  const db = emptyDatabase();
  putEntry(db, "a", makeEntry({ url: "https://x.com/1", status: "saved", processed: true }));
  putEntry(db, "b", makeEntry({ url: "https://x.com/2", status: "saved" }));
  putEntry(db, "c", makeEntry({ url: "https://x.com/3", status: "failed" }));
  putEntry(db, "d", makeEntry({ url: "https://x.com/4", status: "skipped" }));

  assert.deepEqual(countByStatus(db), {
    total: 4, saved: 2, failed: 1, skipped: 1, processed: 1,
  });
});

test("entriesToConvert ignores entries skipped by robots.txt", () => {
  const db = emptyDatabase();
  putEntry(db, "a", makeEntry({ url: "https://x.com/1", status: "skipped" }));

  assert.deepEqual(entriesToConvert(db), []);
});
