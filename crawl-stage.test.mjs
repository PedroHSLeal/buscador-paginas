import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { prepareTargets, runCrawlStage } from "./crawl-stage.mjs";
import { emptyDatabase, makeEntry, putEntry, loadDatabase } from "./links-db.mjs";
import { workspacePaths, ensureWorkspace } from "./paths.mjs";
import { urlKey } from "./url.mjs";
import { withTempDir, withServer } from "./fixtures.mjs";

const silent = () => {};

function config(overrides = {}) {
  return {
    concurrency: 2,
    timeout: 2000,
    maxBytes: 65536,
    userAgent: "test-agent/1.0",
    checkpointEvery: 25,
    ...overrides,
  };
}

async function urlFile(dir, lines) {
  const path = join(dir, "urls.txt");
  await writeFile(path, lines.join("\n"));
  return path;
}

test("prepareTargets normalizes each url and derives its key", async () => {
  await withTempDir(async (dir) => {
    const file = await urlFile(dir, ["HTTP://Example.COM/a#frag"]);

    const result = await prepareTargets(file, emptyDatabase());

    assert.deepEqual(result.targets, [{
      sourceUrl: "HTTP://Example.COM/a#frag",
      url: "http://example.com/a",
      key: urlKey("http://example.com/a"),
    }]);
  });
});

test("prepareTargets ignores blank lines and surrounding whitespace", async () => {
  await withTempDir(async (dir) => {
    const file = await urlFile(dir, ["", "  https://x.com/a  ", "\t", "https://x.com/b"]);

    const result = await prepareTargets(file, emptyDatabase());

    assert.deepEqual(result.targets.map(t => t.url), ["https://x.com/a", "https://x.com/b"]);
  });
});

test("prepareTargets reports unusable lines instead of dropping them silently", async () => {
  await withTempDir(async (dir) => {
    const file = await urlFile(dir, ["https://x.com/a", "not a url", "ftp://x.com/b"]);

    const result = await prepareTargets(file, emptyDatabase());

    assert.deepEqual(result.targets.map(t => t.url), ["https://x.com/a"]);
    assert.deepEqual(result.unusable, ["not a url", "ftp://x.com/b"]);
  });
});

test("prepareTargets collapses urls that normalize to the same key", async () => {
  await withTempDir(async (dir) => {
    const file = await urlFile(dir, [
      "https://x.com/a",
      "https://X.com/a#one",
      "https://x.com/a?q=1",
    ]);

    const result = await prepareTargets(file, emptyDatabase());

    assert.deepEqual(result.targets.map(t => t.url), ["https://x.com/a", "https://x.com/a?q=1"]);
    assert.equal(result.duplicates, 1);
  });
});

test("prepareTargets skips urls already present in the database", async () => {
  await withTempDir(async (dir) => {
    const db = emptyDatabase();
    putEntry(db, urlKey("https://x.com/a"), makeEntry({ url: "https://x.com/a", status: "saved" }));
    putEntry(db, urlKey("https://x.com/b"), makeEntry({ url: "https://x.com/b", status: "failed" }));
    const file = await urlFile(dir, ["https://x.com/a", "https://x.com/b", "https://x.com/c"]);

    const result = await prepareTargets(file, db);

    assert.deepEqual(result.targets.map(t => t.url), ["https://x.com/c"]);
    assert.equal(result.alreadyKnown, 2);
  });
});

test("prepareTargets reports a missing input file clearly", async () => {
  await assert.rejects(
    () => prepareTargets(join("no", "such", "file.txt"), emptyDatabase()),
    /file\.txt/,
  );
});

test("runCrawlStage saves html and records a saved entry", async () => {
  await withTempDir(async (dir) => {
    const paths = workspacePaths(join(dir, "ws"));
    await ensureWorkspace(paths);
    const db = emptyDatabase();

    await withServer((req, res) => {
      res.writeHead(200, { "content-type": "text/html", etag: 'W/"v1"' });
      res.end("<p>hello</p>");
    }, async (base) => {
      const url = `${base}/page`;
      const key = urlKey(url);

      const report = await runCrawlStage({
        targets: [{ sourceUrl: url, url, key }],
        db,
        paths,
        config: config(),
        log: silent,
      });

      assert.deepEqual(report, { attempted: 1, saved: 1, failed: 0 });
      assert.equal(await readFile(paths.savedFile(key), "utf8"), "<p>hello</p>");

      const entry = db.entries[key];
      assert.equal(entry.status, "saved");
      assert.equal(entry.url, url);
      assert.equal(entry.httpStatus, 200);
      assert.equal(entry.etag, 'W/"v1"');
      assert.equal(entry.processed, false);
      assert.ok(entry.fetchedAt, "fetchedAt must be recorded");
    });
  });
});

test("runCrawlStage writes sanitized headers to their own file", async () => {
  await withTempDir(async (dir) => {
    const paths = workspacePaths(join(dir, "ws"));
    await ensureWorkspace(paths);
    const db = emptyDatabase();

    await withServer((req, res) => {
      res.writeHead(200, {
        "content-type": "text/html",
        "set-cookie": "session=topsecret",
        server: "test-server",
      });
      res.end("<p>x</p>");
    }, async (base) => {
      const url = `${base}/page`;
      const key = urlKey(url);

      await runCrawlStage({
        targets: [{ sourceUrl: url, url, key }],
        db,
        paths,
        config: config(),
        log: silent,
      });

      const stored = JSON.parse(await readFile(paths.headersFile(key), "utf8"));
      assert.equal(stored.server, "test-server");
      assert.ok(!("set-cookie" in stored));
      assert.ok(!JSON.stringify(stored).includes("topsecret"));
    });
  });
});

test("runCrawlStage records a failure with its error and writes no html", async () => {
  await withTempDir(async (dir) => {
    const paths = workspacePaths(join(dir, "ws"));
    await ensureWorkspace(paths);
    const db = emptyDatabase();

    await withServer((req, res) => {
      res.writeHead(500, { "content-type": "text/html" });
      res.end("<p>boom</p>");
    }, async (base) => {
      const url = `${base}/page`;
      const key = urlKey(url);

      const report = await runCrawlStage({
        targets: [{ sourceUrl: url, url, key }],
        db,
        paths,
        config: config(),
        log: silent,
      });

      assert.deepEqual(report, { attempted: 1, saved: 0, failed: 1 });
      assert.equal(db.entries[key].status, "failed");
      assert.equal(db.entries[key].error.name, "HttpError");
      assert.equal(db.entries[key].httpStatus, 500);
      await assert.rejects(() => readFile(paths.savedFile(key), "utf8"), /ENOENT/);
    });
  });
});

test("runCrawlStage keeps the redirect target on the entry", async () => {
  await withTempDir(async (dir) => {
    const paths = workspacePaths(join(dir, "ws"));
    await ensureWorkspace(paths);
    const db = emptyDatabase();

    await withServer((req, res) => {
      if (req.url === "/final") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<p>final</p>");
        return;
      }
      res.writeHead(302, { location: "/final" });
      res.end();
    }, async (base) => {
      const url = `${base}/start`;
      const key = urlKey(url);

      await runCrawlStage({
        targets: [{ sourceUrl: url, url, key }],
        db,
        paths,
        config: config(),
        log: silent,
      });

      assert.equal(db.entries[key].redirectUrl, `${base}/final`);
    });
  });
});

test("runCrawlStage isolates one failure from the rest of the batch", async () => {
  await withTempDir(async (dir) => {
    const paths = workspacePaths(join(dir, "ws"));
    await ensureWorkspace(paths);
    const db = emptyDatabase();

    await withServer((req, res) => {
      if (req.url === "/bad") {
        res.writeHead(404, { "content-type": "text/html" });
        res.end("no");
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<p>ok</p>");
    }, async (base) => {
      const targets = ["/a", "/bad", "/c"].map((path) => {
        const url = `${base}${path}`;
        return { sourceUrl: url, url, key: urlKey(url) };
      });

      const report = await runCrawlStage({ targets, db, paths, config: config(), log: silent });

      assert.deepEqual(report, { attempted: 3, saved: 2, failed: 1 });
    });
  });
});

test("runCrawlStage checkpoints the database during the run", async () => {
  await withTempDir(async (dir) => {
    const paths = workspacePaths(join(dir, "ws"));
    await ensureWorkspace(paths);
    const db = emptyDatabase();

    await withServer((req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<p>x</p>");
    }, async (base) => {
      const targets = ["/a", "/b", "/c", "/d"].map((path) => {
        const url = `${base}${path}`;
        return { sourceUrl: url, url, key: urlKey(url) };
      });

      await runCrawlStage({
        targets,
        db,
        paths,
        config: config({ checkpointEvery: 2 }),
        log: silent,
      });

      // Checkpoints happen mid-run, so the file must already hold entries even
      // though the caller has not saved yet.
      const onDisk = await loadDatabase(paths.db);
      assert.ok(Object.keys(onDisk.entries).length >= 2, "checkpoint must reach disk");
    });
  });
});

test("runCrawlStage handles an empty target list without touching the database", async () => {
  await withTempDir(async (dir) => {
    const paths = workspacePaths(join(dir, "ws"));
    await ensureWorkspace(paths);
    const db = emptyDatabase();

    const report = await runCrawlStage({
      targets: [],
      db,
      paths,
      config: config(),
      log: silent,
    });

    assert.deepEqual(report, { attempted: 0, saved: 0, failed: 0 });
    assert.deepEqual(db.entries, {});
  });
});

test("runCrawlStage never exceeds the configured concurrency", async () => {
  await withTempDir(async (dir) => {
    const paths = workspacePaths(join(dir, "ws"));
    await ensureWorkspace(paths);
    const db = emptyDatabase();
    let active = 0;
    let maxActive = 0;

    await withServer((req, res) => {
      active++;
      maxActive = Math.max(maxActive, active);
      setTimeout(() => {
        active--;
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<p>x</p>");
      }, 20);
    }, async (base) => {
      const targets = Array.from({ length: 10 }, (_, i) => {
        const url = `${base}/p${i}`;
        return { sourceUrl: url, url, key: urlKey(url) };
      });

      await runCrawlStage({ targets, db, paths, config: config({ concurrency: 3 }), log: silent });
    });

    assert.ok(maxActive <= 3, `expected at most 3 concurrent requests, saw ${maxActive}`);
  });
});
