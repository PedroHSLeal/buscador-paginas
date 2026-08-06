import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile, readdir, stat, utimes } from "node:fs/promises";
import { join } from "node:path";

import { runMigration } from "./migrate.mjs";
import { loadDatabase, readRawDatabase, DB_VERSION } from "./links-db.mjs";
import { workspacePaths, ensureWorkspace } from "./paths.mjs";
import { urlKey } from "./url.mjs";
import { withTempDir } from "./fixtures.mjs";

const silent = () => {};

/** Builds a version 1 workspace: no `version` field, saved/failed split. */
async function v1Workspace(dir, { saved = {}, failed = [], files = {} } = {}) {
  const paths = workspacePaths(join(dir, "ws"));
  await ensureWorkspace(paths);
  await writeFile(paths.db, JSON.stringify({ saved, failed }));

  for (const [uuid, html] of Object.entries(files)) {
    await writeFile(join(paths.saved, `${uuid}.html`), html);
  }

  return paths;
}

test("runMigration rewrites the database to the current version keyed by url hash", async () => {
  await withTempDir(async (dir) => {
    const paths = await v1Workspace(dir, {
      saved: {
        "uuid-1": {
          sourceUrl: "https://example.com/a",
          redirectUrl: null,
          processed: true,
          headers: { "content-type": "text/html", etag: 'W/"x"' },
        },
      },
      files: { "uuid-1": "<p>a</p>" },
    });

    await runMigration({ paths, dryRun: false, log: silent });

    const db = await loadDatabase(paths.db);
    const key = urlKey("https://example.com/a");

    assert.equal(db.version, DB_VERSION);
    assert.deepEqual(Object.keys(db.entries), [key]);
    assert.equal(db.entries[key].url, "https://example.com/a");
    assert.equal(db.entries[key].status, "saved");
    assert.equal(db.entries[key].processed, true);
    assert.equal(db.entries[key].contentType, "text/html");
    assert.equal(db.entries[key].etag, 'W/"x"');
  });
});

test("runMigration normalizes the stored url", async () => {
  await withTempDir(async (dir) => {
    const paths = await v1Workspace(dir, {
      saved: { "uuid-1": { sourceUrl: "HTTP://Example.COM:80/a#frag" } },
      files: { "uuid-1": "<p>a</p>" },
    });

    await runMigration({ paths, dryRun: false, log: silent });

    const db = await loadDatabase(paths.db);
    const key = urlKey("http://example.com/a");

    assert.ok(db.entries[key], "the entry must be keyed by the normalized url");
    assert.equal(db.entries[key].url, "http://example.com/a");
    assert.equal(db.entries[key].sourceUrl, "HTTP://Example.COM:80/a#frag");
  });
});

test("runMigration renames html artifacts to their url key", async () => {
  await withTempDir(async (dir) => {
    const paths = await v1Workspace(dir, {
      saved: { "uuid-1": { sourceUrl: "https://example.com/a" } },
      files: { "uuid-1": "<p>a</p>" },
    });
    const key = urlKey("https://example.com/a");

    await runMigration({ paths, dryRun: false, log: silent });

    assert.equal(await readFile(paths.savedFile(key), "utf8"), "<p>a</p>");
    await assert.rejects(() => readFile(join(paths.saved, "uuid-1.html"), "utf8"), /ENOENT/);
  });
});

test("runMigration moves headers out of the index into their own file", async () => {
  await withTempDir(async (dir) => {
    const paths = await v1Workspace(dir, {
      saved: {
        "uuid-1": {
          sourceUrl: "https://example.com/a",
          headers: { "content-type": "text/html", server: "nginx" },
        },
      },
      files: { "uuid-1": "<p>a</p>" },
    });
    const key = urlKey("https://example.com/a");

    await runMigration({ paths, dryRun: false, log: silent });

    const stored = JSON.parse(await readFile(paths.headersFile(key), "utf8"));
    assert.equal(stored.server, "nginx");

    const db = await loadDatabase(paths.db);
    assert.ok(!("headers" in db.entries[key]), "the index must not keep the full header set");
  });
});

test("runMigration strips credential headers from the migrated data", async () => {
  await withTempDir(async (dir) => {
    const paths = await v1Workspace(dir, {
      saved: {
        "uuid-1": {
          sourceUrl: "https://example.com/a",
          headers: {
            "content-type": "text/html",
            "set-cookie": "__cf_bm=SUPERSECRET; HttpOnly",
          },
        },
      },
      failed: [
        { sourceUrl: "https://example.com/b", headers: { "set-cookie": "sid=ALSOSECRET" } },
      ],
      files: { "uuid-1": "<p>a</p>" },
    });

    await runMigration({ paths, dryRun: false, log: silent });

    const dbText = await readFile(paths.db, "utf8");
    assert.ok(!dbText.includes("SUPERSECRET"));
    assert.ok(!dbText.includes("ALSOSECRET"));

    for (const name of await readdir(paths.headers)) {
      const text = await readFile(join(paths.headers, name), "utf8");
      assert.ok(!text.includes("SUPERSECRET"), `${name} must not retain cookies`);
      assert.ok(!text.includes("ALSOSECRET"), `${name} must not retain cookies`);
      assert.ok(!text.includes("set-cookie"), `${name} must not retain set-cookie`);
    }
  });
});

test("runMigration keeps headers for failed entries as failure evidence", async () => {
  await withTempDir(async (dir) => {
    const paths = await v1Workspace(dir, {
      failed: [
        {
          sourceUrl: "https://example.com/b",
          headers: { "cf-mitigated": "challenge", server: "cloudflare" },
        },
      ],
    });
    const key = urlKey("https://example.com/b");

    await runMigration({ paths, dryRun: false, log: silent });

    const stored = JSON.parse(await readFile(paths.headersFile(key), "utf8"));
    assert.equal(stored["cf-mitigated"], "challenge");
  });
});

test("runMigration converts both failed entry shapes", async () => {
  await withTempDir(async (dir) => {
    const paths = await v1Workspace(dir, {
      failed: ["https://example.com/plain", { sourceUrl: "https://example.com/object" }],
    });

    await runMigration({ paths, dryRun: false, log: silent });

    const db = await loadDatabase(paths.db);

    for (const url of ["https://example.com/plain", "https://example.com/object"]) {
      const entry = db.entries[urlKey(url)];
      assert.ok(entry, `${url} must be migrated`);
      assert.equal(entry.status, "failed");
      assert.equal(entry.httpStatus, null);
      assert.equal(entry.url, url);
    }
  });
});

test("runMigration lets a later success outrank an earlier failure", async () => {
  await withTempDir(async (dir) => {
    const paths = await v1Workspace(dir, {
      saved: { "uuid-1": { sourceUrl: "https://example.com/a" } },
      failed: ["https://example.com/a"],
      files: { "uuid-1": "<p>a</p>" },
    });

    await runMigration({ paths, dryRun: false, log: silent });

    const db = await loadDatabase(paths.db);

    assert.equal(Object.keys(db.entries).length, 1);
    assert.equal(db.entries[urlKey("https://example.com/a")].status, "saved");
  });
});

test("runMigration keeps the newer file when two uuids collide on one url", async () => {
  await withTempDir(async (dir) => {
    const paths = await v1Workspace(dir, {
      saved: {
        "uuid-old": { sourceUrl: "https://example.com/a" },
        "uuid-new": { sourceUrl: "https://example.com/a" },
      },
      files: { "uuid-old": "<p>old</p>", "uuid-new": "<p>new</p>" },
    });
    const key = urlKey("https://example.com/a");
    const past = new Date(Date.now() - 60_000);
    await utimes(join(paths.saved, "uuid-old.html"), past, past);

    const report = await runMigration({ paths, dryRun: false, log: silent });

    assert.equal(report.collisions, 1);
    assert.equal(await readFile(paths.savedFile(key), "utf8"), "<p>new</p>");
    assert.equal((await readdir(paths.saved)).length, 1, "the losing artifact must be removed");
  });
});

test("runMigration keeps the newer file regardless of iteration order", async () => {
  await withTempDir(async (dir) => {
    // "uuid-b" is iterated last but is the OLDER artifact, so "uuid-a" must win.
    const paths = await v1Workspace(dir, {
      saved: {
        "uuid-a": { sourceUrl: "https://example.com/a" },
        "uuid-b": { sourceUrl: "https://example.com/a" },
      },
      files: { "uuid-a": "<p>keep-me</p>", "uuid-b": "<p>stale</p>" },
    });
    const key = urlKey("https://example.com/a");
    const past = new Date(Date.now() - 60_000);
    await utimes(join(paths.saved, "uuid-b.html"), past, past);

    const report = await runMigration({ paths, dryRun: false, log: silent });

    assert.equal(report.collisions, 1);
    assert.equal(await readFile(paths.savedFile(key), "utf8"), "<p>keep-me</p>");
    assert.equal((await readdir(paths.saved)).length, 1);
  });
});

test("runMigration prefers a collided uuid that still has its html file", async () => {
  await withTempDir(async (dir) => {
    // "uuid-gone" is iterated last but has no artifact at all.
    const paths = await v1Workspace(dir, {
      saved: {
        "uuid-here": { sourceUrl: "https://example.com/a" },
        "uuid-gone": { sourceUrl: "https://example.com/a" },
      },
      files: { "uuid-here": "<p>present</p>" },
    });
    const key = urlKey("https://example.com/a");

    const report = await runMigration({ paths, dryRun: false, log: silent });

    assert.equal(report.collisions, 1);
    assert.equal(await readFile(paths.savedFile(key), "utf8"), "<p>present</p>");
    assert.equal((await loadDatabase(paths.db)).entries[key].status, "saved");
  });
});

test("runMigration reports unusable urls instead of dropping them silently", async () => {
  await withTempDir(async (dir) => {
    const paths = await v1Workspace(dir, {
      saved: { "uuid-1": { sourceUrl: "not a url" }, "uuid-2": {} },
      failed: ["ftp://example.com/x"],
    });

    const report = await runMigration({ paths, dryRun: false, log: silent });

    assert.equal(report.unusable, 3);
    assert.deepEqual((await loadDatabase(paths.db)).entries, {});
  });
});

test("runMigration writes a timestamped backup of the original database", async () => {
  await withTempDir(async (dir) => {
    const paths = await v1Workspace(dir, {
      saved: { "uuid-1": { sourceUrl: "https://example.com/a" } },
      files: { "uuid-1": "<p>a</p>" },
    });
    const original = await readFile(paths.db, "utf8");

    const report = await runMigration({ paths, dryRun: false, log: silent });

    assert.match(report.backupPath, /links-db\.backup-.*\.json$/);
    assert.equal(await readFile(report.backupPath, "utf8"), original);
  });
});

test("runMigration warns that the backup still contains credentials", async () => {
  await withTempDir(async (dir) => {
    const paths = await v1Workspace(dir, {
      saved: { "uuid-1": { sourceUrl: "https://example.com/a", headers: { "set-cookie": "s=1" } } },
      files: { "uuid-1": "<p>a</p>" },
    });
    const logged = [];

    await runMigration({ paths, dryRun: false, log: (m) => logged.push(m) });

    const output = logged.join("\n");
    assert.match(output, /backup/i);
    assert.match(output, /delete/i);
  });
});

test("runMigration in dry-run mode writes nothing at all", async () => {
  await withTempDir(async (dir) => {
    const paths = await v1Workspace(dir, {
      saved: { "uuid-1": { sourceUrl: "https://example.com/a" } },
      failed: ["https://example.com/b"],
      files: { "uuid-1": "<p>a</p>" },
    });
    const before = await readFile(paths.db, "utf8");

    const report = await runMigration({ paths, dryRun: true, log: silent });

    assert.equal(report.migrated, 2);
    assert.equal(await readFile(paths.db, "utf8"), before, "the database must be untouched");
    assert.deepEqual(await readdir(paths.saved), ["uuid-1.html"], "files must not be renamed");
    assert.deepEqual(await readdir(paths.headers), [], "no headers must be written");
    assert.equal(report.backupPath, null);
  });
});

test("runMigration reports a database that is already current and changes nothing", async () => {
  await withTempDir(async (dir) => {
    const paths = workspacePaths(join(dir, "ws"));
    await ensureWorkspace(paths);
    await writeFile(paths.db, JSON.stringify({ version: DB_VERSION, entries: {} }));

    const report = await runMigration({ paths, dryRun: false, log: silent });

    assert.equal(report.alreadyCurrent, true);
    assert.equal(report.backupPath, null);
    assert.deepEqual(await readdir(paths.root), ["extracted", "headers", "links-db.json", "markdowned", "saved"]);
  });
});

test("runMigration is a no-op when run twice", async () => {
  await withTempDir(async (dir) => {
    const paths = await v1Workspace(dir, {
      saved: { "uuid-1": { sourceUrl: "https://example.com/a" } },
      files: { "uuid-1": "<p>a</p>" },
    });

    await runMigration({ paths, dryRun: false, log: silent });
    const after = await readFile(paths.db, "utf8");

    const second = await runMigration({ paths, dryRun: false, log: silent });

    assert.equal(second.alreadyCurrent, true);
    assert.equal(await readFile(paths.db, "utf8"), after);
  });
});

test("runMigration resumes when files were renamed but the database was not written", async () => {
  await withTempDir(async (dir) => {
    const key = urlKey("https://example.com/a");
    const paths = await v1Workspace(dir, {
      saved: { "uuid-1": { sourceUrl: "https://example.com/a" } },
    });
    // Simulates a crash after the rename but before the database write.
    await writeFile(paths.savedFile(key), "<p>a</p>");

    const report = await runMigration({ paths, dryRun: false, log: silent });

    assert.equal(report.migrated, 1);
    assert.equal(await readFile(paths.savedFile(key), "utf8"), "<p>a</p>");
    assert.equal((await loadDatabase(paths.db)).entries[key].status, "saved");
  });
});

test("runMigration refuses an unknown future version rather than guessing", async () => {
  await withTempDir(async (dir) => {
    const paths = workspacePaths(join(dir, "ws"));
    await ensureWorkspace(paths);
    await writeFile(paths.db, JSON.stringify({ version: 99, entries: {} }));

    await assert.rejects(() => runMigration({ paths, dryRun: false, log: silent }), /99/);
  });
});

test("runMigration reports an absent database without creating one", async () => {
  await withTempDir(async (dir) => {
    const paths = workspacePaths(join(dir, "ws"));
    await ensureWorkspace(paths);

    const report = await runMigration({ paths, dryRun: false, log: silent });

    assert.equal(report.missing, true);
    assert.equal(await readRawDatabase(paths.db), null);
  });
});

test("runMigration renames existing markdown and extracted artifacts too", async () => {
  await withTempDir(async (dir) => {
    const paths = await v1Workspace(dir, {
      saved: { "uuid-1": { sourceUrl: "https://example.com/a", processed: true } },
      files: { "uuid-1": "<p>a</p>" },
    });
    await writeFile(join(paths.markdowned, "uuid-1.md"), "# a");
    await writeFile(join(paths.extracted, "uuid-1.json"), '{"title":"a"}');
    const key = urlKey("https://example.com/a");

    await runMigration({ paths, dryRun: false, log: silent });

    assert.equal(await readFile(paths.markdownFile(key), "utf8"), "# a");
    assert.equal(await readFile(paths.extractedFile(key), "utf8"), '{"title":"a"}');
  });
});

test("runMigration records a saved entry whose html file is missing as failed", async () => {
  await withTempDir(async (dir) => {
    const paths = await v1Workspace(dir, {
      saved: { "uuid-1": { sourceUrl: "https://example.com/a" } },
    });

    const report = await runMigration({ paths, dryRun: false, log: silent });

    const entry = (await loadDatabase(paths.db)).entries[urlKey("https://example.com/a")];
    assert.equal(entry.status, "failed");
    assert.match(entry.error.name, /Missing/);
    assert.equal(report.missingArtifacts, 1);
  });
});
