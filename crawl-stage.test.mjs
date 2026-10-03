import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { prepareTargets, runCrawlStage } from "./crawl-stage.mjs";
import { emptyDatabase, makeEntry, putEntry, loadDatabase } from "./links-db.mjs";
import { workspacePaths, ensureWorkspace } from "./paths.mjs";
import { urlKey } from "./url.mjs";
import { withTempDir, withServer, withRobots, TEST_USER_AGENT } from "./fixtures.mjs";

const silent = () => {};

function config(overrides = {}) {
  return {
    concurrency: 2,
    timeout: 2000,
    maxBytes: 65536,
    userAgent: TEST_USER_AGENT,
    checkpointEvery: 25,
    perHostDelay: 0,
    maxRetries: 0,
    ...overrides,
  };
}

async function workspace(dir) {
  const paths = workspacePaths(join(dir, "ws"));
  await ensureWorkspace(paths);
  return paths;
}

function target(url) {
  return { sourceUrl: url, url, key: urlKey(url) };
}

async function urlFile(dir, lines) {
  const path = join(dir, "urls.txt");
  await writeFile(path, lines.join("\n"));
  return path;
}

// --- prepareTargets ---------------------------------------------------------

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
    const file = await urlFile(dir, ["https://x.com/a", "https://X.com/a#one", "https://x.com/a?q=1"]);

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

test("prepareTargets fetches again a url left unfetched because robots.txt was unavailable", async () => {
  await withTempDir(async (dir) => {
    const db = emptyDatabase();
    putEntry(db, urlKey("https://x.com/a"), makeEntry({
      url: "https://x.com/a",
      status: "failed",
      error: { name: "RobotsUnavailable", message: "robots.txt unavailable: HTTP 503" },
    }));
    putEntry(db, urlKey("https://x.com/b"), makeEntry({
      url: "https://x.com/b",
      status: "failed",
      error: { name: "HttpError", message: "HTTP 500" },
    }));
    const file = await urlFile(dir, ["https://x.com/a", "https://x.com/b"]);

    const result = await prepareTargets(file, db);

    assert.deepEqual(result.targets.map(t => t.url), ["https://x.com/a"]);
    assert.equal(result.retried, 1);
    assert.equal(result.alreadyKnown, 1);
  });
});

test("prepareTargets reports a missing input file clearly", async () => {
  await assert.rejects(
    () => prepareTargets(join("no", "such", "file.txt"), emptyDatabase()),
    /file\.txt/,
  );
});

// --- runCrawlStage: saving --------------------------------------------------

test("runCrawlStage saves html and records a saved entry", async () => {
  await withTempDir(async (dir) => {
    const paths = await workspace(dir);
    const db = emptyDatabase();

    await withServer(withRobots((req, res) => {
      res.writeHead(200, { "content-type": "text/html", etag: 'W/"v1"' });
      res.end("<p>hello</p>");
    }), async (base) => {
      const url = `${base}/page`;
      const key = urlKey(url);

      const report = await runCrawlStage({
        targets: [target(url)], db, paths, config: config(), log: silent,
      });

      assert.deepEqual(report, { attempted: 1, saved: 1, failed: 0, skipped: 0 });
      assert.equal(await readFile(paths.savedFile(key), "utf8"), "<p>hello</p>");

      const entry = db.entries[key];
      assert.equal(entry.status, "saved");
      assert.equal(entry.httpStatus, 200);
      assert.equal(entry.etag, 'W/"v1"');
      assert.ok(entry.fetchedAt);
    });
  });
});

test("runCrawlStage writes sanitized headers to their own file", async () => {
  await withTempDir(async (dir) => {
    const paths = await workspace(dir);
    const db = emptyDatabase();

    await withServer(withRobots((req, res) => {
      res.writeHead(200, {
        "content-type": "text/html",
        "set-cookie": "session=topsecret",
        server: "test-server",
      });
      res.end("<p>x</p>");
    }), async (base) => {
      const url = `${base}/page`;
      const key = urlKey(url);

      await runCrawlStage({ targets: [target(url)], db, paths, config: config(), log: silent });

      const stored = JSON.parse(await readFile(paths.headersFile(key), "utf8"));
      assert.equal(stored.server, "test-server");
      assert.ok(!JSON.stringify(stored).includes("topsecret"));
    });
  });
});

test("runCrawlStage records a failure with its error and writes no html", async () => {
  await withTempDir(async (dir) => {
    const paths = await workspace(dir);
    const db = emptyDatabase();

    await withServer(withRobots((req, res) => {
      res.writeHead(500, { "content-type": "text/html" });
      res.end("<p>boom</p>");
    }), async (base) => {
      const url = `${base}/page`;
      const key = urlKey(url);

      const report = await runCrawlStage({
        targets: [target(url)], db, paths, config: config(), log: silent,
      });

      assert.deepEqual(report, { attempted: 1, saved: 0, failed: 1, skipped: 0 });
      assert.equal(db.entries[key].status, "failed");
      assert.equal(db.entries[key].httpStatus, 500);
      await assert.rejects(() => readFile(paths.savedFile(key), "utf8"), /ENOENT/);
    });
  });
});

test("runCrawlStage keeps the redirect target on the entry", async () => {
  await withTempDir(async (dir) => {
    const paths = await workspace(dir);
    const db = emptyDatabase();

    await withServer(withRobots((req, res) => {
      if (req.url === "/final") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<p>final</p>");
        return;
      }
      res.writeHead(302, { location: "/final" });
      res.end();
    }), async (base) => {
      const url = `${base}/start`;

      await runCrawlStage({ targets: [target(url)], db, paths, config: config(), log: silent });

      assert.equal(db.entries[urlKey(url)].redirectUrl, `${base}/final`);
    });
  });
});

test("runCrawlStage isolates one failure from the rest of the batch", async () => {
  await withTempDir(async (dir) => {
    const paths = await workspace(dir);
    const db = emptyDatabase();

    await withServer(withRobots((req, res) => {
      if (req.url === "/bad") {
        res.writeHead(404, { "content-type": "text/html" });
        res.end("no");
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<p>ok</p>");
    }), async (base) => {
      const targets = ["/a", "/bad", "/c"].map(p => target(`${base}${p}`));

      const report = await runCrawlStage({ targets, db, paths, config: config(), log: silent });

      assert.deepEqual(report, { attempted: 3, saved: 2, failed: 1, skipped: 0 });
    });
  });
});

test("runCrawlStage checkpoints the database during the run", async () => {
  await withTempDir(async (dir) => {
    const paths = await workspace(dir);
    const db = emptyDatabase();

    await withServer(withRobots((req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<p>x</p>");
    }), async (base) => {
      const targets = ["/a", "/b", "/c", "/d"].map(p => target(`${base}${p}`));

      await runCrawlStage({
        targets, db, paths, config: config({ checkpointEvery: 2 }), log: silent,
      });

      const onDisk = await loadDatabase(paths.db);
      assert.ok(Object.keys(onDisk.entries).length >= 2, "checkpoint must reach disk");
    });
  });
});

test("runCrawlStage handles an empty target list without touching the database", async () => {
  await withTempDir(async (dir) => {
    const paths = await workspace(dir);
    const db = emptyDatabase();

    const report = await runCrawlStage({
      targets: [], db, paths, config: config(), log: silent,
    });

    assert.deepEqual(report, { attempted: 0, saved: 0, failed: 0, skipped: 0 });
    assert.deepEqual(db.entries, {});
  });
});

// --- runCrawlStage: robots.txt ---------------------------------------------

test("runCrawlStage skips a url robots.txt disallows and never requests it", async () => {
  await withTempDir(async (dir) => {
    const paths = await workspace(dir);
    const db = emptyDatabase();
    const requested = [];

    await withServer((req, res) => {
      requested.push(req.url);
      if (req.url === "/robots.txt") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("User-agent: *\nDisallow: /private/\n");
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<p>x</p>");
    }, async (base) => {
      const url = `${base}/private/secret`;
      const key = urlKey(url);

      const report = await runCrawlStage({
        targets: [target(url)], db, paths, config: config(), log: silent,
      });

      assert.deepEqual(report, { attempted: 1, saved: 0, failed: 0, skipped: 1 });
      assert.equal(db.entries[key].status, "skipped");
      assert.equal(db.entries[key].error.name, "RobotsDisallowed");
      assert.ok(
        !requested.includes("/private/secret"),
        `a disallowed url must never be requested, saw ${JSON.stringify(requested)}`,
      );
    });
  });
});

test("runCrawlStage crawls what robots.txt permits in the same batch", async () => {
  await withTempDir(async (dir) => {
    const paths = await workspace(dir);
    const db = emptyDatabase();

    await withServer((req, res) => {
      if (req.url === "/robots.txt") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("User-agent: *\nDisallow: /private/\n");
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<p>x</p>");
    }, async (base) => {
      const targets = [`${base}/ok`, `${base}/private/no`, `${base}/also-ok`].map(target);

      const report = await runCrawlStage({ targets, db, paths, config: config(), log: silent });

      assert.deepEqual(report, { attempted: 3, saved: 2, failed: 0, skipped: 1 });
    });
  });
});

test("runCrawlStage skips a host whose robots.txt is unavailable", async () => {
  await withTempDir(async (dir) => {
    const paths = await workspace(dir);
    const db = emptyDatabase();
    const requested = [];

    await withServer((req, res) => {
      requested.push(req.url);
      if (req.url === "/robots.txt") {
        res.writeHead(503, { "content-type": "text/plain" });
        res.end("down");
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<p>x</p>");
    }, async (base) => {
      const url = `${base}/a`;
      const report = await runCrawlStage({
        targets: [target(url)], db, paths, config: config(), log: silent,
      });

      assert.deepEqual(report, { attempted: 1, saved: 0, failed: 1, skipped: 0 });
      assert.equal(db.entries[urlKey(url)].error.name, "RobotsUnavailable");
      assert.ok(!requested.includes("/a"), "must not crawl a host with an unreadable robots.txt");
    });
  });
});

test("runCrawlStage fetches robots.txt once for a host with many urls", async () => {
  await withTempDir(async (dir) => {
    const paths = await workspace(dir);
    const db = emptyDatabase();
    let robotsRequests = 0;

    await withServer((req, res) => {
      if (req.url === "/robots.txt") {
        robotsRequests++;
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("User-agent: *\n");
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<p>x</p>");
    }, async (base) => {
      const targets = ["/a", "/b", "/c", "/d", "/e"].map(p => target(`${base}${p}`));

      await runCrawlStage({ targets, db, paths, config: config({ concurrency: 4 }), log: silent });

      assert.equal(robotsRequests, 1, `expected one robots.txt fetch, saw ${robotsRequests}`);
    });
  });
});

test("runCrawlStage obeys a Crawl-delay longer than the configured delay", async () => {
  await withTempDir(async (dir) => {
    const paths = await workspace(dir);
    const db = emptyDatabase();
    const times = [];

    await withServer((req, res) => {
      if (req.url === "/robots.txt") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("User-agent: *\nCrawl-delay: 0.2\n");
        return;
      }
      times.push(Date.now());
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<p>x</p>");
    }, async (base) => {
      const targets = ["/a", "/b"].map(p => target(`${base}${p}`));

      await runCrawlStage({
        targets, db, paths, config: config({ perHostDelay: 0, concurrency: 4 }), log: silent,
      });

      assert.equal(times.length, 2);
      const gap = times[1] - times[0];
      assert.ok(gap >= 150, `expected the 200ms Crawl-delay to apply, gap was ${gap}ms`);
    });
  });
});

// --- runCrawlStage: politeness and retry -----------------------------------

test("runCrawlStage does not spend the per-host delay on urls robots.txt refused", async () => {
  await withTempDir(async (dir) => {
    const paths = await workspace(dir);
    const db = emptyDatabase();

    await withServer((req, res) => {
      if (req.url === "/robots.txt") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("User-agent: *\nDisallow: /private/\n");
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<p>x</p>");
    }, async (base) => {
      // Six refusals would cost six delays if skipping reserved the host window.
      const targets = Array.from({ length: 6 }, (_, i) => target(`${base}/private/${i}`));
      const started = Date.now();

      const report = await runCrawlStage({
        targets, db, paths, config: config({ perHostDelay: 300, concurrency: 4 }), log: silent,
      });

      const elapsed = Date.now() - started;
      assert.equal(report.skipped, 6);
      assert.ok(elapsed < 900, `refusals must not pay the rate limit, took ${elapsed}ms`);
    });
  });
});

test("runCrawlStage still rate limits the requests it does make", async () => {
  await withTempDir(async (dir) => {
    const paths = await workspace(dir);
    const db = emptyDatabase();
    const times = [];

    await withServer((req, res) => {
      if (req.url === "/robots.txt") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("User-agent: *\n");
        return;
      }
      times.push(Date.now());
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<p>x</p>");
    }, async (base) => {
      const targets = ["/a", "/b", "/c"].map(p => target(`${base}${p}`));

      await runCrawlStage({
        targets, db, paths, config: config({ perHostDelay: 150, concurrency: 4 }), log: silent,
      });

      assert.equal(times.length, 3);
      for (let i = 1; i < times.length; i++) {
        const gap = times[i] - times[i - 1];
        assert.ok(gap >= 120, `gap ${i} was ${gap}ms, expected the 150ms delay`);
      }
    });
  });
});

test("runCrawlStage never issues two concurrent requests to one host", async () => {

  await withTempDir(async (dir) => {
    const paths = await workspace(dir);
    const db = emptyDatabase();
    let active = 0;
    let maxActive = 0;

    await withServer(withRobots((req, res) => {
      active++;
      maxActive = Math.max(maxActive, active);
      setTimeout(() => {
        active--;
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<p>x</p>");
      }, 15);
    }), async (base) => {
      const targets = Array.from({ length: 8 }, (_, i) => target(`${base}/p${i}`));

      await runCrawlStage({ targets, db, paths, config: config({ concurrency: 8 }), log: silent });
    });

    assert.equal(maxActive, 1, `expected one request per host at a time, saw ${maxActive}`);
  });
});

test("runCrawlStage retries a transient failure and records the eventual success", async () => {
  await withTempDir(async (dir) => {
    const paths = await workspace(dir);
    const db = emptyDatabase();
    let attempts = 0;

    await withServer(withRobots((req, res) => {
      attempts++;
      if (attempts < 3) {
        res.writeHead(503, { "content-type": "text/html" });
        res.end("down");
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<p>finally</p>");
    }), async (base) => {
      const url = `${base}/flaky`;

      const report = await runCrawlStage({
        targets: [target(url)],
        db,
        paths,
        config: config({ maxRetries: 3, retryBaseDelay: 1 }),
        log: silent,
      });

      assert.deepEqual(report, { attempted: 1, saved: 1, failed: 0, skipped: 0 });
      assert.equal(attempts, 3);
      assert.equal(await readFile(paths.savedFile(urlKey(url)), "utf8"), "<p>finally</p>");
    });
  });
});

test("runCrawlStage does not retry a 404", async () => {
  await withTempDir(async (dir) => {
    const paths = await workspace(dir);
    const db = emptyDatabase();
    let attempts = 0;

    await withServer(withRobots((req, res) => {
      attempts++;
      res.writeHead(404, { "content-type": "text/html" });
      res.end("gone");
    }), async (base) => {
      await runCrawlStage({
        targets: [target(`${base}/missing`)],
        db,
        paths,
        config: config({ maxRetries: 3, retryBaseDelay: 1 }),
        log: silent,
      });

      assert.equal(attempts, 1, "a 404 will not change, so it must not be retried");
    });
  });
});

test("runCrawlStage gives up after the retry budget and records the failure", async () => {
  await withTempDir(async (dir) => {
    const paths = await workspace(dir);
    const db = emptyDatabase();
    let attempts = 0;

    await withServer(withRobots((req, res) => {
      attempts++;
      res.writeHead(503, { "content-type": "text/html" });
      res.end("down");
    }), async (base) => {
      const url = `${base}/always-down`;

      const report = await runCrawlStage({
        targets: [target(url)],
        db,
        paths,
        config: config({ maxRetries: 2, retryBaseDelay: 1 }),
        log: silent,
      });

      assert.deepEqual(report, { attempted: 1, saved: 0, failed: 1, skipped: 0 });
      assert.equal(attempts, 3, "one attempt plus two retries");
      assert.equal(db.entries[urlKey(url)].httpStatus, 503);
    });
  });
});

// --- runCrawlStage: redirects ------------------------------------------------

test("runCrawlStage checks robots.txt on the host a redirect leads to", async () => {
  await withTempDir(async (dir) => {
    const paths = await workspace(dir);
    const db = emptyDatabase();
    const requestedOnB = [];

    await withServer((req, res) => {
      requestedOnB.push(req.url);
      if (req.url === "/robots.txt") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("User-agent: *\nDisallow: /private/\n");
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<p>x</p>");
    }, async (hostB) => {
      await withServer(withRobots((req, res) => {
        res.writeHead(301, { location: `${hostB}/private/page` });
        res.end();
      }), async (hostA) => {
        const url = `${hostA}/start`;

        const report = await runCrawlStage({
          targets: [target(url)], db, paths, config: config(), log: silent,
        });

        const entry = db.entries[urlKey(url)];
        assert.deepEqual(report, { attempted: 1, saved: 0, failed: 0, skipped: 1 });
        assert.equal(entry.status, "skipped");
        assert.equal(entry.url, url, "the entry keeps the url from the list as its identity");
        assert.equal(entry.redirectUrl, `${hostB}/private/page`);
        assert.ok(
          !requestedOnB.includes("/private/page"),
          `a redirect must not reach a disallowed url, saw ${JSON.stringify(requestedOnB)}`,
        );
      });
    });
  });
});

test("runCrawlStage rate limits the host redirects lead to", async () => {
  await withTempDir(async (dir) => {
    const paths = await workspace(dir);
    const db = emptyDatabase();
    const times = [];

    await withServer(withRobots((req, res) => {
      times.push(Date.now());
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<p>x</p>");
    }), async (hostB) => {
      await withServer(withRobots((req, res) => {
        res.writeHead(302, { location: `${hostB}${req.url}` });
        res.end();
      }), async (hostA) => {
        // Three hosts' worth of urls that all funnel into hostB.
        const targets = ["/a", "/b", "/c"].map(p => target(`${hostA}${p}`));

        const report = await runCrawlStage({
          targets, db, paths, config: config({ perHostDelay: 150, concurrency: 8 }), log: silent,
        });

        assert.equal(report.saved, 3);
        assert.equal(times.length, 3);
        for (let i = 1; i < times.length; i++) {
          const gap = times[i] - times[i - 1];
          assert.ok(gap >= 120, `redirected request ${i} came ${gap}ms after the last, expected 150ms`);
        }
      });
    });
  });
});

test("runCrawlStage gives up on a redirect loop", async () => {
  await withTempDir(async (dir) => {
    const paths = await workspace(dir);
    const db = emptyDatabase();

    await withServer(withRobots((req, res) => {
      res.writeHead(302, { location: req.url === "/a" ? "/b" : "/a" });
      res.end();
    }), async (base) => {
      const url = `${base}/a`;

      const report = await runCrawlStage({
        targets: [target(url)], db, paths, config: config(), log: silent,
      });

      assert.deepEqual(report, { attempted: 1, saved: 0, failed: 1, skipped: 0 });
      assert.equal(db.entries[urlKey(url)].error.name, "TooManyRedirects");
    });
  });
});

test("runCrawlStage retries a page whose body was cut off", async () => {
  await withTempDir(async (dir) => {
    const paths = await workspace(dir);
    const db = emptyDatabase();
    let attempts = 0;

    await withServer(withRobots((req, res) => {
      attempts++;
      res.writeHead(200, { "content-type": "text/html" });
      if (attempts === 1) {
        res.write("<p>partial");
        res.destroy();
        return;
      }
      res.end("<p>whole</p>");
    }), async (base) => {
      const url = `${base}/page`;

      const report = await runCrawlStage({
        targets: [target(url)], db, paths,
        config: config({ maxRetries: 2, retryBaseDelay: 1 }),
        log: silent,
      });

      assert.equal(attempts, 2);
      assert.equal(report.saved, 1);
      assert.equal(await readFile(paths.savedFile(urlKey(url)), "utf8"), "<p>whole</p>");
    });
  });
});

test("runCrawlStage waits the robots.txt Crawl-delay before retrying", async () => {
  await withTempDir(async (dir) => {
    const paths = await workspace(dir);
    const db = emptyDatabase();
    const times = [];

    await withServer((req, res) => {
      if (req.url === "/robots.txt") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("User-agent: *\nCrawl-delay: 0.3\n");
        return;
      }
      times.push(Date.now());
      res.writeHead(times.length === 1 ? 503 : 200, { "content-type": "text/html" });
      res.end("<p>x</p>");
    }, async (base) => {
      await runCrawlStage({
        targets: [target(`${base}/flaky`)],
        db,
        paths,
        config: config({ maxRetries: 2, retryBaseDelay: 1 }),
        log: silent,
      });

      assert.equal(times.length, 2);
      const gap = times[1] - times[0];
      assert.ok(gap >= 250, `the retry came ${gap}ms after the failure, inside the 300ms Crawl-delay`);
    });
  });
});

test("runCrawlStage holds the host back for the Retry-After of a final failure", async () => {
  await withTempDir(async (dir) => {
    const paths = await workspace(dir);
    const db = emptyDatabase();
    const times = [];

    await withServer(withRobots((req, res) => {
      times.push(Date.now());
      if (req.url === "/busy") {
        res.writeHead(429, { "content-type": "text/html", "retry-after": "1" });
        res.end("slow down");
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<p>x</p>");
    }), async (base) => {
      await runCrawlStage({
        targets: [target(`${base}/busy`), target(`${base}/next`)],
        db,
        paths,
        config: config({ maxRetries: 0 }),
        log: silent,
      });

      assert.equal(times.length, 2);
      const gap = times[1] - times[0];
      assert.ok(gap >= 900, `the next request came ${gap}ms later, inside the 1s Retry-After`);
    });
  });
});

test("runCrawlStage fails when a checkpoint cannot be saved", async () => {
  await withTempDir(async (dir) => {
    const paths = await workspace(dir);
    // A database path whose directory does not exist makes every save fail.
    const broken = { ...paths, db: join(dir, "missing", "links-db.json") };

    await withServer(withRobots((req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<p>x</p>");
    }), async (base) => {
      const targets = ["/a", "/b", "/c"].map(p => target(`${base}${p}`));

      await assert.rejects(
        () => runCrawlStage({
          targets, db: emptyDatabase(), paths: broken, config: config({ checkpointEvery: 1 }), log: silent,
        }),
        /ENOENT/,
      );
    });
  });
});
