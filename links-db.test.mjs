import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  DB_VERSION,
  DatabaseVersionError,
  emptyDatabase,
  loadDatabase,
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
    "lastModified", "processed", "redirectUrl", "sourceUrl", "status", "unreadable", "url",
  ]);
  assert.equal(entry.url, "https://x.com/a");
  assert.equal(entry.sourceUrl, "https://x.com/a");
  assert.equal(entry.status, "saved");
  assert.equal(entry.processed, false);
  assert.equal(entry.unreadable, false);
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

test("loadDatabase refuses a database predating the current format", async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, "links-db.json");
    await writeFile(dbPath, JSON.stringify({ saved: { u1: { sourceUrl: "https://x.com/a" } }, failed: [] }));

    await assert.rejects(() => loadDatabase(dbPath), DatabaseVersionError);
    await assert.rejects(() => loadDatabase(dbPath), /cannot be read/);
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

test("loadDatabase refuses valid json that is not an object", async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, "links-db.json");

    for (const [text, found] of [["null", /null/], ["[]", /array/], ['"x"', /string/]]) {
      await writeFile(dbPath, text);

      await assert.rejects(() => loadDatabase(dbPath), /links-db\.json is not a database/);
      await assert.rejects(() => loadDatabase(dbPath), found);
    }
  });
});

test("loadDatabase refuses a current-version database without entries", async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, "links-db.json");

    for (const doc of [{ version: 2 }, { version: 2, entries: null }, { version: 2, entries: [] }]) {
      await writeFile(dbPath, JSON.stringify(doc));

      await assert.rejects(() => loadDatabase(dbPath), /links-db\.json is damaged: "entries"/);
    }
  });
});

test("saveDatabase leaves no temporary file behind", async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, "links-db.json");

    await saveDatabase(dbPath, emptyDatabase());

    assert.deepEqual(await readdir(dir), ["links-db.json"]);
  });
});

test("saveDatabase keeps concurrent saves from writing into one temporary file", {
  // Windows can refuse concurrent replacements of one file outright, which is
  // a different failure from the one this guards against.
  skip: process.platform === "win32" && "concurrent rename semantics differ on Windows",
}, async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, "links-db.json");
    const versions = Array.from({ length: 8 }, (_, i) => {
      const db = emptyDatabase();
      putEntry(db, `k${i}`, makeEntry({ url: `https://x.com/${i}`.padEnd(2000 * (i + 1), "x"), status: "saved" }));
      return db;
    });

    const results = await Promise.allSettled(versions.map(db => saveDatabase(dbPath, db)));

    // With a shared temporary file, one save renames it away from under the
    // others, which then fail.
    assert.deepEqual(results.filter(r => r.status === "rejected"), []);

    // Whichever save landed last, the file must be exactly one of them.
    const onDisk = await loadDatabase(dbPath);
    assert.ok(versions.some(db => JSON.stringify(db) === JSON.stringify(onDisk)));
    assert.deepEqual(await readdir(dir), ["links-db.json"]);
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

test("entriesToConvert leaves out pages already found unreadable", () => {
  const db = emptyDatabase();
  putEntry(db, "a", makeEntry({ url: "https://x.com/1", status: "saved", unreadable: true }));
  putEntry(db, "b", makeEntry({ url: "https://x.com/2", status: "saved" }));

  assert.deepEqual(entriesToConvert(db), [["b", "https://x.com/2"]]);
});

test("markProcessed marks a page with no article as unreadable", () => {
  const db = emptyDatabase();
  putEntry(db, "a", makeEntry({ url: "https://x.com/1", status: "saved" }));

  markProcessed(db, "a", false);

  assert.equal(db.entries.a.processed, false);
  assert.equal(db.entries.a.unreadable, true);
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
