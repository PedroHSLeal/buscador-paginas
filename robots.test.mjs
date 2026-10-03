import { test } from "node:test";
import assert from "node:assert/strict";

import { createRobotsGate } from "./robots.mjs";
import { withServer } from "./fixtures.mjs";

const UA = "testbot/1.0 (+https://example.com/bot)";

function gate(base, overrides = {}) {
  return createRobotsGate({
    userAgent: UA,
    timeout: 2000,
    log: () => {},
    ...overrides,
  });
}

test("createRobotsGate allows a path no rule forbids", async () => {
  await withServer((req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("User-agent: *\nDisallow: /private/\n");
  }, async (base) => {
    const decision = await gate(base).check(`${base}/public/page`);

    assert.equal(decision.allowed, true);
  });
});

test("createRobotsGate refuses a disallowed path", async () => {
  await withServer((req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("User-agent: *\nDisallow: /private/\n");
  }, async (base) => {
    const decision = await gate(base).check(`${base}/private/secret`);

    assert.equal(decision.allowed, false);
    assert.equal(decision.unavailable, false, "a refusal is an answer, not an outage");
    assert.match(decision.reason, /robots/i);
  });
});

test("createRobotsGate honours a group matching our product token", async () => {
  await withServer((req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("User-agent: *\nDisallow: /\n\nUser-agent: testbot\nDisallow: /nope/\n");
  }, async (base) => {
    const g = gate(base);

    assert.equal((await g.check(`${base}/anything`)).allowed, true);
    assert.equal((await g.check(`${base}/nope/x`)).allowed, false);
  });
});

test("createRobotsGate reads Crawl-delay in milliseconds", async () => {
  await withServer((req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("User-agent: *\nCrawl-delay: 3\n");
  }, async (base) => {
    const decision = await gate(base).check(`${base}/a`);

    assert.equal(decision.allowed, true);
    assert.equal(decision.crawlDelay, 3000);
  });
});

test("createRobotsGate refuses a host whose Crawl-delay is longer than it will wait", async () => {
  await withServer((req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("User-agent: *\nCrawl-delay: 86400\n");
  }, async (base) => {
    const decision = await gate(base).check(`${base}/a`);

    assert.equal(decision.allowed, false, "a day between requests would stall the whole run");
    assert.equal(decision.unavailable, false, "this is the site's answer, not an outage");
    assert.match(decision.reason, /Crawl-delay of 86400s/);
  });
});

test("createRobotsGate still honours a Crawl-delay at the limit", async () => {
  await withServer((req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("User-agent: *\nCrawl-delay: 60\n");
  }, async (base) => {
    const decision = await gate(base).check(`${base}/a`);

    assert.equal(decision.allowed, true);
    assert.equal(decision.crawlDelay, 60_000);
  });
});

test("createRobotsGate reports no crawl delay when robots.txt omits it", async () => {
  await withServer((req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("User-agent: *\nDisallow: /x\n");
  }, async (base) => {
    assert.equal((await gate(base).check(`${base}/a`)).crawlDelay, null);
  });
});

test("createRobotsGate allows everything when robots.txt is absent", async () => {
  await withServer((req, res) => {
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
  }, async (base) => {
    const decision = await gate(base).check(`${base}/anything`);

    assert.equal(decision.allowed, true);
  });
});

test("createRobotsGate skips a host whose robots.txt returns a server error", async () => {
  await withServer((req, res) => {
    res.writeHead(503, { "content-type": "text/plain" });
    res.end("unavailable");
  }, async (base) => {
    const decision = await gate(base).check(`${base}/anything`);

    assert.equal(decision.allowed, false, "an unreadable robots.txt must not mean open season");
    assert.equal(decision.unavailable, true);
    assert.match(decision.reason, /503|unavailable|could not/i);
  });
});

test("createRobotsGate treats a 429 on robots.txt as unavailable, not as permission", async () => {
  await withServer((req, res) => {
    res.writeHead(429, { "content-type": "text/plain", "retry-after": "60" });
    res.end("slow down");
  }, async (base) => {
    const decision = await gate(base).check(`${base}/anything`);

    assert.equal(decision.allowed, false, "a request to slow down is not permission to crawl");
    assert.equal(decision.unavailable, true);
    assert.match(decision.reason, /429/);
  });
});

test("createRobotsGate skips a host whose robots.txt times out", async () => {
  await withServer(() => {
    // Never responds.
  }, async (base) => {
    const decision = await gate(base, { timeout: 200 }).check(`${base}/anything`);

    assert.equal(decision.allowed, false);
    assert.equal(decision.unavailable, true);
  });
});

test("createRobotsGate skips a host that cannot be reached at all", async () => {
  const decision = await gate("http://127.0.0.1:1").check("http://127.0.0.1:1/a");

  assert.equal(decision.allowed, false);
  assert.equal(decision.unavailable, true);
});

test("createRobotsGate fetches robots.txt once per origin", async () => {
  let requests = 0;

  await withServer((req, res) => {
    if (req.url === "/robots.txt") requests++;
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("User-agent: *\nDisallow: /private/\n");
  }, async (base) => {
    const g = gate(base);

    await g.check(`${base}/a`);
    await g.check(`${base}/b`);
    await g.check(`${base}/private/c`);

    assert.equal(requests, 1, `expected one robots.txt fetch, saw ${requests}`);
  });
});

test("createRobotsGate does not stampede when checks race for one origin", async () => {
  let requests = 0;

  await withServer((req, res) => {
    if (req.url === "/robots.txt") requests++;
    setTimeout(() => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("User-agent: *\n");
    }, 50);
  }, async (base) => {
    const g = gate(base);

    await Promise.all([
      g.check(`${base}/a`),
      g.check(`${base}/b`),
      g.check(`${base}/c`),
    ]);

    assert.equal(requests, 1, `concurrent checks must share one fetch, saw ${requests}`);
  });
});

test("createRobotsGate keeps origins independent", async () => {
  await withServer((req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("User-agent: *\nDisallow: /\n");
  }, async (blocked) => {
    await withServer((req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("User-agent: *\n");
    }, async (open) => {
      const g = gate(blocked);

      assert.equal((await g.check(`${blocked}/a`)).allowed, false);
      assert.equal((await g.check(`${open}/a`)).allowed, true);
    });
  });
});

test("createRobotsGate identifies itself when fetching robots.txt", async () => {
  let seen;

  await withServer((req, res) => {
    seen = req.headers["user-agent"];
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("User-agent: *\n");
  }, async (base) => {
    await gate(base).check(`${base}/a`);
  });

  assert.equal(seen, UA);
});

test("createRobotsGate reports whether the decision required a network request", async () => {
  await withServer((req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("User-agent: *\nDisallow: /private/\n");
  }, async (base) => {
    const g = gate(base);

    // The first check pays for robots.txt; later checks for the same origin are
    // answered from memory, so they contact nobody.
    assert.equal((await g.check(`${base}/a`)).fetched, true);
    assert.equal((await g.check(`${base}/b`)).fetched, false);
    assert.equal((await g.check(`${base}/private/c`)).fetched, false);
  });
});

test("createRobotsGate refuses a url it cannot parse", async () => {
  const decision = await gate("http://127.0.0.1:1").check("not a url");

  assert.equal(decision.allowed, false);
});

test("createRobotsGate treats an oversized robots.txt as unreadable", async () => {
  await withServer((req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("#".repeat(2_000_000));
  }, async (base) => {
    const decision = await gate(base).check(`${base}/a`);

    assert.equal(decision.allowed, false);
  });
});
