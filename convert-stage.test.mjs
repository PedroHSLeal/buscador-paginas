import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";

import { runConvertStage } from "./convert-stage.mjs";
import { emptyDatabase, makeEntry, putEntry, loadDatabase } from "./links-db.mjs";
import { workspacePaths, ensureWorkspace } from "./paths.mjs";
import { withTempDir, readableHtml } from "./fixtures.mjs";

const silent = () => {};

function config(overrides = {}) {
  return { concurrency: 2, checkpointEvery: 25, ...overrides };
}

async function workspace(dir) {
  const paths = workspacePaths(join(dir, "ws"));
  await ensureWorkspace(paths);
  return paths;
}

test("runConvertStage writes markdown and extracted json for a readable page", async () => {
  await withTempDir(async (dir) => {
    const paths = await workspace(dir);
    const db = emptyDatabase();
    putEntry(db, "k1", makeEntry({ url: "https://example.com/a", status: "saved" }));
    await writeFile(paths.savedFile("k1"), readableHtml("My Article"));

    const report = await runConvertStage({ db, paths, config: config(), log: silent });

    assert.deepEqual(report, { attempted: 1, converted: 1, unreadable: 0, errors: 0 });

    const markdown = await readFile(paths.markdownFile("k1"), "utf8");
    assert.match(markdown, /Some long paragraph of meaningful content/);

    const extracted = JSON.parse(await readFile(paths.extractedFile("k1"), "utf8"));
    assert.equal(extracted.title, "My Article");

    assert.equal(db.entries.k1.processed, true);
  });
});

test("runConvertStage skips entries that are already processed", async () => {
  await withTempDir(async (dir) => {
    const paths = await workspace(dir);
    const db = emptyDatabase();
    putEntry(db, "k1", makeEntry({ url: "https://example.com/a", status: "saved", processed: true }));

    const report = await runConvertStage({ db, paths, config: config(), log: silent });

    assert.deepEqual(report, { attempted: 0, converted: 0, unreadable: 0, errors: 0 });
  });
});

test("runConvertStage ignores failed entries", async () => {
  await withTempDir(async (dir) => {
    const paths = await workspace(dir);
    const db = emptyDatabase();
    putEntry(db, "k1", makeEntry({ url: "https://example.com/a", status: "failed" }));

    const report = await runConvertStage({ db, paths, config: config(), log: silent });

    assert.deepEqual(report, { attempted: 0, converted: 0, unreadable: 0, errors: 0 });
  });
});

test("runConvertStage marks an unreadable page as attempted but not converted", async () => {
  await withTempDir(async (dir) => {
    const paths = await workspace(dir);
    const db = emptyDatabase();
    putEntry(db, "k1", makeEntry({ url: "https://example.com/a", status: "saved" }));
    await writeFile(paths.savedFile("k1"), "<html><body></body></html>");

    const report = await runConvertStage({ db, paths, config: config(), log: silent });

    assert.deepEqual(report, { attempted: 1, converted: 0, unreadable: 1, errors: 0 });
    assert.equal(db.entries.k1.processed, false);
    assert.equal(db.entries.k1.unreadable, true);
    await assert.rejects(() => readFile(paths.markdownFile("k1"), "utf8"), /ENOENT/);
  });
});

test("runConvertStage does not try an unreadable page again on the next run", async () => {
  await withTempDir(async (dir) => {
    const paths = await workspace(dir);
    const db = emptyDatabase();
    putEntry(db, "k1", makeEntry({ url: "https://example.com/a", status: "saved" }));
    await writeFile(paths.savedFile("k1"), "<html><body></body></html>");

    await runConvertStage({ db, paths, config: config(), log: silent });
    const second = await runConvertStage({ db, paths, config: config(), log: silent });

    assert.deepEqual(second, { attempted: 0, converted: 0, unreadable: 0, errors: 0 });
  });
});

test("runConvertStage logs the error when the saved html is missing", async () => {
  await withTempDir(async (dir) => {
    const paths = await workspace(dir);
    const db = emptyDatabase();
    putEntry(db, "k1", makeEntry({ url: "https://example.com/a", status: "saved" }));
    const logged = [];

    const report = await runConvertStage({
      db,
      paths,
      config: config(),
      log: (message) => logged.push(message),
    });

    assert.deepEqual(report, { attempted: 1, converted: 0, unreadable: 0, errors: 1 });
    assert.equal(db.entries.k1.processed, false);
    assert.equal(db.entries.k1.unreadable, false, "an i/o error says nothing about the page");
    assert.ok(
      logged.some(m => m.includes("k1")),
      `the failure must be reported, got ${JSON.stringify(logged)}`,
    );
  });
});

test("runConvertStage reports a queued key with no database entry instead of throwing", async () => {
  await withTempDir(async (dir) => {
    const paths = await workspace(dir);
    const db = emptyDatabase();
    await writeFile(paths.savedFile("ghost"), readableHtml());
    const logged = [];

    // A queued key with no matching entry previously threw a TypeError inside
    // the pool's collector, taking down the checkpoint chain with it.
    const report = await runConvertStage({
      db,
      paths,
      config: config(),
      log: (message) => logged.push(message),
      queue: [["ghost", "https://example.com/ghost"]],
    });

    // The conversion itself succeeds; there is simply no entry to record it on.
    assert.deepEqual(report, { attempted: 1, converted: 1, unreadable: 0, errors: 0 });
    assert.ok(
      logged.some(m => m.includes("ghost") && /no database entry/i.test(m)),
      `a vanished entry must be reported, got ${JSON.stringify(logged)}`,
    );
  });
});

test("runConvertStage tries a page that hit an error again on the next run", async () => {
  await withTempDir(async (dir) => {
    const paths = await workspace(dir);
    const db = emptyDatabase();
    putEntry(db, "k1", makeEntry({ url: "https://example.com/a", status: "saved" }));

    const first = await runConvertStage({ db, paths, config: config(), log: silent });
    await writeFile(paths.savedFile("k1"), readableHtml());
    const second = await runConvertStage({ db, paths, config: config(), log: silent });

    assert.equal(first.errors, 1);
    assert.deepEqual(second, { attempted: 1, converted: 1, unreadable: 0, errors: 0 });
  });
});

test("runConvertStage isolates one failure from the rest of the batch", async () => {
  await withTempDir(async (dir) => {
    const paths = await workspace(dir);
    const db = emptyDatabase();
    for (const key of ["a", "b", "c"]) {
      putEntry(db, key, makeEntry({ url: `https://example.com/${key}`, status: "saved" }));
    }
    await writeFile(paths.savedFile("a"), readableHtml("A"));
    await writeFile(paths.savedFile("c"), readableHtml("C"));
    // "b" has no file at all.

    const report = await runConvertStage({ db, paths, config: config(), log: silent });

    assert.deepEqual(report, { attempted: 3, converted: 2, unreadable: 0, errors: 1 });
    assert.equal(db.entries.a.processed, true);
    assert.equal(db.entries.b.processed, false);
    assert.equal(db.entries.c.processed, true);
  });
});

test("runConvertStage checkpoints the database during the run", async () => {
  await withTempDir(async (dir) => {
    const paths = await workspace(dir);
    const db = emptyDatabase();
    for (const key of ["a", "b", "c", "d"]) {
      putEntry(db, key, makeEntry({ url: `https://example.com/${key}`, status: "saved" }));
      await writeFile(paths.savedFile(key), readableHtml(key));
    }

    await runConvertStage({ db, paths, config: config({ checkpointEvery: 2 }), log: silent });

    const onDisk = await loadDatabase(paths.db);
    assert.ok(
      Object.values(onDisk.entries).some(e => e.processed),
      "checkpoint must reach disk",
    );
  });
});

test("runConvertStage resolves relative links against the redirect target", async () => {
  await withTempDir(async (dir) => {
    const paths = await workspace(dir);
    const db = emptyDatabase();
    putEntry(db, "k1", makeEntry({
      url: "https://example.com/old",
      redirectUrl: "https://cdn.example.org/new/",
      status: "saved",
    }));
    const paragraph = "Meaningful sentence about the topic at hand. ".repeat(40);
    await writeFile(
      paths.savedFile("k1"),
      `<html><head><title>T</title></head><body><article><h1>T</h1>`
      + `<p>${paragraph}<a href="rel.html">link</a></p></article></body></html>`,
    );

    await runConvertStage({ db, paths, config: config(), log: silent });

    const markdown = await readFile(paths.markdownFile("k1"), "utf8");
    assert.match(markdown, /cdn\.example\.org\/new\/rel\.html/);
  });
});

test("runConvertStage handles an empty queue", async () => {
  await withTempDir(async (dir) => {
    const paths = await workspace(dir);

    const report = await runConvertStage({
      db: emptyDatabase(),
      paths,
      config: config(),
      log: silent,
    });

    assert.deepEqual(report, { attempted: 0, converted: 0, unreadable: 0, errors: 0 });
  });
});

test("runConvertStage fails when a checkpoint cannot be saved", async () => {
  await withTempDir(async (dir) => {
    const paths = await workspace(dir);
    const db = emptyDatabase();
    putEntry(db, "k1", makeEntry({ url: "https://example.com/a", status: "saved" }));
    await writeFile(paths.savedFile("k1"), readableHtml());
    const broken = { ...paths, db: join(dir, "missing", "links-db.json") };

    await assert.rejects(
      () => runConvertStage({ db, paths: broken, config: config({ checkpointEvery: 1 }), log: silent }),
      /ENOENT/,
    );
  });
});
