import { test } from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile, writeFile } from "node:fs/promises";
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
  closeDatabase,
  readEntries,
  entryState,
} from "./links-db.mjs";
import { withTempDir } from "./fixtures.mjs";

test("emptyDatabase has no entries and no file", () => {
  const db = emptyDatabase();

  assert.equal(db.index.size, 0);
  assert.equal(db.path, null);
  assert.equal(DB_VERSION, 3);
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

const lines = async (path) => (await readFile(path, "utf8")).trim().split("\n").map((l) => JSON.parse(l));

test("loadDatabase creates a database file that starts with its version", async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, "links-db.jsonl");

    const db = await loadDatabase(dbPath);
    await closeDatabase(db);

    assert.equal(db.index.size, 0);
    assert.deepEqual(await lines(dbPath), [{ version: DB_VERSION }]);
  });
});

test("loadDatabase replays what an earlier run appended", async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, "links-db.jsonl");
    const first = await loadDatabase(dbPath);
    putEntry(first, "a", makeEntry({ url: "https://x.com/1", status: "saved", httpStatus: 200 }));
    putEntry(first, "b", makeEntry({ url: "https://x.com/2", status: "saved" }));
    putEntry(first, "c", makeEntry({ url: "https://x.com/3", status: "failed" }));
    markProcessed(first, "a", true);
    await closeDatabase(first);

    const db = await loadDatabase(dbPath);
    await closeDatabase(db);

    assert.deepEqual(entryState(db, "a"), { status: "saved", processed: true });
    assert.deepEqual(entriesToConvert(db), [["b", "https://x.com/2"]]);
    assert.deepEqual(countByStatus(db), { total: 3, saved: 2, failed: 1, skipped: 0, processed: 1 });
    const entries = await readEntries(db);
    assert.equal(entries.a.httpStatus, 200);
    assert.equal(entries.a.processed, true);
  });
});

test("saveDatabase compacts the file to one full line per key", async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, "links-db.jsonl");
    const db = await loadDatabase(dbPath);
    putEntry(db, "a", makeEntry({ url: "https://x.com/1", status: "saved" }));
    putEntry(db, "b", makeEntry({ url: "https://x.com/2", status: "skipped" }));
    markProcessed(db, "a", false);
    markProcessed(db, "a", true);

    await saveDatabase(db);
    putEntry(db, "c", makeEntry({ url: "https://x.com/3", status: "failed" }));
    await closeDatabase(db);

    const onDisk = await lines(dbPath);
    assert.deepEqual(onDisk.map((l) => l.key ?? "header"), ["header", "a", "b", "c"]);
    assert.equal(onDisk[1].processed, true);
    assert.ok(!(await readdir(dir)).some((name) => name.endsWith(".tmp")));
  });
});

test("saveDatabase keeps only the latest line of a key written twice", async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, "links-db.jsonl");
    const db = await loadDatabase(dbPath);
    putEntry(db, "a", makeEntry({ url: "https://x.com/1", status: "failed" }));
    putEntry(db, "a", makeEntry({ url: "https://x.com/1", status: "saved" }));

    await saveDatabase(db);
    await closeDatabase(db);

    const onDisk = await lines(dbPath);
    assert.equal(onDisk.length, 2);
    assert.equal(onDisk[1].status, "saved");
  });
});

test("loadDatabase ignores a last line cut short by a crash", async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, "links-db.jsonl");
    await writeFile(dbPath, `{"version":${DB_VERSION}}\n{"key":"a","url":"https://x.com/1","status":"saved","processed":false}\n{"key":"b","url":"htt`);

    const db = await loadDatabase(dbPath);
    await closeDatabase(db);

    assert.equal(hasEntry(db, "a"), true);
    assert.equal(hasEntry(db, "b"), false);
  });
});

test("loadDatabase reports a corrupt line in the middle of the file", async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, "links-db.jsonl");
    await writeFile(dbPath, `{"version":${DB_VERSION}}\nnot json\n{"key":"a","url":"https://x.com/1","status":"saved"}\n`);

    await assert.rejects(() => loadDatabase(dbPath), /not valid JSON Lines/);
  });
});

test("loadDatabase refuses a file without a version line or with another version", async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, "links-db.jsonl");

    await writeFile(dbPath, `{"key":"a","url":"https://x.com/1","status":"saved"}\n`);
    await assert.rejects(() => loadDatabase(dbPath), DatabaseVersionError);

    await writeFile(dbPath, `{"version":99}\n`);
    await assert.rejects(() => loadDatabase(dbPath), /version 99/);
  });
});

test("loadDatabase migrates a version 2 links-db.json once and keeps it as a backup", async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, "links-db.jsonl");
    const legacyPath = join(dir, "links-db.json");
    await writeFile(legacyPath, JSON.stringify({
      version: 2,
      entries: {
        a: makeEntry({ url: "https://x.com/1", status: "saved", processed: true, etag: "W/\"1\"" }),
        b: makeEntry({ url: "https://x.com/2", status: "saved" }),
      },
    }));

    const db = await loadDatabase(dbPath, { legacyPath });
    const entries = await readEntries(db);
    await closeDatabase(db);

    assert.deepEqual(entriesToConvert(db), [["b", "https://x.com/2"]]);
    assert.equal(entries.a.etag, "W/\"1\"");
    assert.deepEqual((await readdir(dir)).sort(), ["links-db.json.v2.bak", "links-db.jsonl"]);
  });
});

test("loadDatabase refuses to migrate a database predating version 2", async () => {
  await withTempDir(async (dir) => {
    const legacyPath = join(dir, "links-db.json");
    await writeFile(legacyPath, JSON.stringify({ saved: [], failed: [] }));

    await assert.rejects(
      () => loadDatabase(join(dir, "links-db.jsonl"), { legacyPath }),
      DatabaseVersionError,
    );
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
  assert.deepEqual(entryState(db, "a"), { status: "saved", processed: true });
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
