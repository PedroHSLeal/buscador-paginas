import { test } from "node:test";
import assert from "node:assert/strict";

import { runHostAware } from "./scheduler.mjs";

/** Builds targets from urls, mirroring what the crawl stage passes in. */
function targets(...urls) {
  return urls.map(url => ({ url }));
}

test("runHostAware processes every target", async () => {
  const seen = [];

  await runHostAware(targets("https://a.com/1", "https://b.com/1", "https://a.com/2"), {
    concurrency: 4,
    perHostDelay: 0,
    worker: async ({ url }) => { seen.push(url); return url; },
  });

  assert.deepEqual(seen.sort(), ["https://a.com/1", "https://a.com/2", "https://b.com/1"]);
});

test("runHostAware calls onResult once per target with its outcome", async () => {
  const results = [];

  await runHostAware(targets("https://a.com/1", "https://a.com/2"), {
    concurrency: 2,
    perHostDelay: 0,
    worker: async ({ url }) => url,
    onResult: async (result, target) => { results.push([target.url, result.ok, result.value]); },
  });

  assert.deepEqual(results.sort(), [
    ["https://a.com/1", true, "https://a.com/1"],
    ["https://a.com/2", true, "https://a.com/2"],
  ]);
});

test("runHostAware never runs two requests against one host at once", async () => {
  const active = new Map();
  let maxPerHost = 0;

  const urls = Array.from({ length: 12 }, (_, i) => `https://one.com/${i}`);

  await runHostAware(targets(...urls), {
    concurrency: 8,
    perHostDelay: 0,
    worker: async ({ url }) => {
      const host = new URL(url).host;
      const now = (active.get(host) ?? 0) + 1;
      active.set(host, now);
      maxPerHost = Math.max(maxPerHost, now);
      await new Promise(resolve => setTimeout(resolve, 5));
      active.set(host, active.get(host) - 1);
    },
  });

  assert.equal(maxPerHost, 1, `expected one request per host at a time, saw ${maxPerHost}`);
});

test("runHostAware runs different hosts in parallel", async () => {
  let active = 0;
  let maxActive = 0;

  const urls = Array.from({ length: 6 }, (_, i) => `https://host${i}.com/a`);

  await runHostAware(targets(...urls), {
    concurrency: 6,
    perHostDelay: 0,
    worker: async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise(resolve => setTimeout(resolve, 20));
      active--;
    },
  });

  assert.ok(maxActive > 1, "distinct hosts must be able to overlap");
});

test("runHostAware respects the global concurrency cap across hosts", async () => {
  let active = 0;
  let maxActive = 0;

  const urls = Array.from({ length: 20 }, (_, i) => `https://host${i}.com/a`);

  await runHostAware(targets(...urls), {
    concurrency: 3,
    perHostDelay: 0,
    worker: async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise(resolve => setTimeout(resolve, 10));
      active--;
    },
  });

  assert.ok(maxActive <= 3, `expected at most 3 in flight, saw ${maxActive}`);
});

test("runHostAware waits the per-host delay between requests to one host", async () => {
  const times = [];

  await runHostAware(targets("https://a.com/1", "https://a.com/2", "https://a.com/3"), {
    concurrency: 4,
    perHostDelay: 60,
    worker: async () => { times.push(Date.now()); },
  });

  assert.equal(times.length, 3);
  for (let i = 1; i < times.length; i++) {
    const gap = times[i] - times[i - 1];
    assert.ok(gap >= 50, `gap ${i} was ${gap}ms, expected at least the 60ms delay`);
  }
});

test("runHostAware does not delay the first request to a host", async () => {
  const started = Date.now();

  await runHostAware(targets("https://a.com/1"), {
    concurrency: 2,
    perHostDelay: 500,
    worker: async () => {},
  });

  assert.ok(Date.now() - started < 400, "the first request to a host must not wait");
});

test("runHostAware lets a slow host not block a fast one", async () => {
  const order = [];

  await runHostAware(targets("https://slow.com/1", "https://slow.com/2", "https://fast.com/1"), {
    concurrency: 4,
    perHostDelay: 0,
    worker: async ({ url }) => {
      if (url.includes("slow")) await new Promise(resolve => setTimeout(resolve, 50));
      order.push(url);
    },
  });

  assert.equal(order[0], "https://fast.com/1", `fast host should finish first, got ${order}`);
});

test("runHostAware applies a per-target delay override from the worker", async () => {
  const times = [];

  await runHostAware(targets("https://a.com/1", "https://a.com/2"), {
    concurrency: 2,
    perHostDelay: 0,
    worker: async () => {
      times.push(Date.now());
      // Mimics robots.txt Crawl-delay discovered during the first request.
      return { nextDelay: 120 };
    },
    delayFromResult: (result) => result.value?.nextDelay ?? null,
  });

  assert.ok(times[1] - times[0] >= 100, `expected the override to apply, gap ${times[1] - times[0]}ms`);
});

test("runHostAware isolates a worker error and keeps going", async () => {
  const results = [];

  await runHostAware(targets("https://a.com/1", "https://b.com/1"), {
    concurrency: 2,
    perHostDelay: 0,
    worker: async ({ url }) => {
      if (url.includes("a.com")) throw new Error("boom");
      return "fine";
    },
    onResult: async (result, target) => { results.push([target.url, result.ok]); },
  });

  assert.deepEqual(results.sort(), [["https://a.com/1", false], ["https://b.com/1", true]]);
});

test("runHostAware surfaces the worker error on the result", async () => {
  let captured;

  await runHostAware(targets("https://a.com/1"), {
    concurrency: 1,
    perHostDelay: 0,
    worker: async () => { throw new Error("specific failure"); },
    onResult: async (result) => { captured = result; },
  });

  assert.equal(captured.ok, false);
  assert.equal(captured.error.message, "specific failure");
});

test("runHostAware serializes onResult so collectors do not race", async () => {
  let inside = 0;
  let overlapped = false;

  const urls = Array.from({ length: 10 }, (_, i) => `https://host${i}.com/a`);

  await runHostAware(targets(...urls), {
    concurrency: 5,
    perHostDelay: 0,
    worker: async () => {},
    onResult: async () => {
      inside++;
      if (inside > 1) overlapped = true;
      await new Promise(resolve => setTimeout(resolve, 2));
      inside--;
    },
  });

  assert.equal(overlapped, false, "onResult must never overlap");
});

test("runHostAware skips the delay for results that contacted nothing", async () => {
  const times = [];

  // A url refused before any request is made should not reserve the host's
  // rate-limit window, or a mostly-disallowed site crawls needlessly slowly.
  await runHostAware(targets("https://a.com/1", "https://a.com/2", "https://a.com/3"), {
    concurrency: 2,
    perHostDelay: 200,
    worker: async () => { times.push(Date.now()); return { contacted: false }; },
    shouldDelay: (result) => result.value?.contacted !== false,
  });

  assert.equal(times.length, 3);
  const total = times[2] - times[0];
  assert.ok(total < 150, `expected no waiting between skips, took ${total}ms`);
});

test("runHostAware still delays results that did contact the host", async () => {
  const times = [];

  await runHostAware(targets("https://a.com/1", "https://a.com/2"), {
    concurrency: 2,
    perHostDelay: 120,
    worker: async () => { times.push(Date.now()); return { contacted: true }; },
    shouldDelay: (result) => result.value?.contacted !== false,
  });

  assert.ok(times[1] - times[0] >= 100, `expected the delay to apply, gap ${times[1] - times[0]}ms`);
});

test("runHostAware handles an empty target list", async () => {
  await runHostAware([], { concurrency: 4, perHostDelay: 0, worker: async () => {} });
});

test("runHostAware treats an unparseable url as its own host without crashing", async () => {
  const seen = [];

  await runHostAware(targets("not a url", "https://a.com/1"), {
    concurrency: 2,
    perHostDelay: 0,
    worker: async ({ url }) => { seen.push(url); },
  });

  assert.deepEqual(seen.sort(), ["https://a.com/1", "not a url"]);
});

test("runHostAware requires a worker", async () => {
  await assert.rejects(
    () => runHostAware(targets("https://a.com/1"), { concurrency: 1, perHostDelay: 0 }),
    /worker/,
  );
});

test("runHostAware groups by host, so ports and schemes separate correctly", async () => {
  const active = new Map();
  let maxSameHost = 0;

  // Same hostname, different ports: independent origins, may overlap.
  await runHostAware(targets("https://a.com:8080/1", "https://a.com:9090/1"), {
    concurrency: 2,
    perHostDelay: 0,
    worker: async ({ url }) => {
      const host = new URL(url).host;
      active.set(host, (active.get(host) ?? 0) + 1);
      maxSameHost = Math.max(maxSameHost, active.get(host));
      await new Promise(resolve => setTimeout(resolve, 10));
      active.set(host, active.get(host) - 1);
    },
  });

  assert.equal(maxSameHost, 1);
  assert.equal(active.size, 2, "different ports must be tracked as different hosts");
});

test("runHostAware starts a host whose delay has passed while another host is still busy", async () => {
  const started = Date.now();
  const startedAt = {};

  // b.com's second request is due 50ms in, long before slow.com finishes.
  await runHostAware(targets("https://slow.com/1", "https://b.com/1", "https://b.com/2"), {
    concurrency: 4,
    perHostDelay: 50,
    worker: async ({ url }) => {
      startedAt[url] = Date.now() - started;
      if (url.includes("slow")) await new Promise(resolve => setTimeout(resolve, 600));
    },
  });

  assert.ok(
    startedAt["https://b.com/2"] < 400,
    `b.com/2 waited on slow.com, starting at ${startedAt["https://b.com/2"]}ms`,
  );
});

test("runHostAware runs a follow-up under its own host and reports only the last step", async () => {
  const seen = [];
  const reported = [];

  await runHostAware(targets("https://a.com/1"), {
    concurrency: 2,
    perHostDelay: 0,
    worker: async ({ url }) => { seen.push(url); return url; },
    followUp: (result, target) => (target.url === "https://a.com/1" ? { url: "https://b.com/1" } : null),
    onResult: async (result, target, index) => { reported.push([target.url, index]); },
  });

  assert.deepEqual(seen, ["https://a.com/1", "https://b.com/1"]);
  assert.deepEqual(reported, [["https://b.com/1", 0]]);
});

test("runHostAware holds a host back for a one-off cooldown", async () => {
  const times = [];

  await runHostAware(targets("https://a.com/1", "https://a.com/2", "https://a.com/3"), {
    concurrency: 2,
    perHostDelay: 0,
    worker: async () => { times.push(Date.now()); return { cooldown: times.length === 1 ? 150 : null }; },
    cooldownFromResult: (result) => result.value?.cooldown ?? null,
  });

  assert.ok(times[1] - times[0] >= 120, `expected the cooldown, gap ${times[1] - times[0]}ms`);
  assert.ok(times[2] - times[1] < 100, `the cooldown must not persist, gap ${times[2] - times[1]}ms`);
});

test("runHostAware rejects with the collector's error and starts nothing after it", async () => {
  const started = [];
  const urls = Array.from({ length: 6 }, (_, i) => `https://a.com/${i}`);

  await assert.rejects(
    () => runHostAware(targets(...urls), {
      concurrency: 1,
      perHostDelay: 10,
      worker: async ({ url }) => { started.push(url); },
      onResult: async (_result, target) => {
        if (target.url.endsWith("/1")) throw new Error("disk full");
      },
    }),
    /disk full/,
  );

  assert.ok(started.length < 6, `work kept starting after the collector failed: ${started}`);
});
