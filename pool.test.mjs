import { test } from "node:test";
import assert from "node:assert/strict";

import { pool } from "./pool.mjs";

test("pool processes all items and returns results in input order", async () => {
  const items = Array.from({ length: 20 }, (_, i) => i);

  const results = await pool(items, {
    concurrency: 5,
    worker: async (n) => n * 2,
    collect: true,
  });

  assert.equal(results.length, 20);
  assert.deepEqual(results.map(r => r.value), items.map(n => n * 2));
  assert.ok(results.every(r => r.ok));
});

test("pool never exceeds the concurrency limit", async () => {
  let active = 0;
  let maxActive = 0;
  const items = Array.from({ length: 30 }, (_, i) => i);

  await pool(items, {
    concurrency: 4,
    worker: async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise(resolve => setTimeout(resolve, 10));
      active--;
    },
  });

  assert.ok(maxActive <= 4, `expected at most 4 concurrent workers, got ${maxActive}`);
});

test("pool isolates worker errors instead of aborting the batch", async () => {
  const results = await pool([1, 2, 3], {
    concurrency: 2,
    collect: true,
    worker: async (n) => {
      if (n === 2) throw new Error("boom");
      return n;
    },
  });

  assert.equal(results[0].ok, true);
  assert.equal(results[0].value, 1);
  assert.equal(results[1].ok, false);
  assert.equal(results[1].error.message, "boom");
  assert.equal(results[2].ok, true);
  assert.equal(results[2].value, 3);
});

test("pool calls onResult once per item", async () => {
  const seen = [];

  await pool([1, 2, 3], {
    concurrency: 2,
    worker: async (n) => n,
    onResult: async (_result, item) => { seen.push(item); },
  });

  assert.deepEqual(seen.sort(), [1, 2, 3]);
});

test("pool handles empty input", async () => {
  const results = await pool([], { worker: async (n) => n, collect: true });

  assert.deepEqual(results, []);
});

test("pool processes every item even when concurrency is below 1", async () => {
  const seen = [];

  for (const concurrency of [0, -5, NaN]) {
    seen.length = 0;
    await pool([1, 2, 3], { concurrency, worker: async (n) => { seen.push(n); } });

    assert.deepEqual(
      seen.sort(),
      [1, 2, 3],
      `concurrency ${concurrency} must still process every item, got ${JSON.stringify(seen)}`,
    );
  }
});

test("pool throws immediately when worker is missing", async () => {
  await assert.rejects(() => pool([1, 2, 3], { concurrency: 2 }), /worker/);
});

test("pool does not retain results unless collect is requested", async () => {
  const results = await pool([1, 2, 3], { worker: async (n) => n });

  assert.equal(results, undefined);
});

test("pool passes the item and its index to the worker", async () => {
  const calls = [];

  await pool(["a", "b"], {
    concurrency: 1,
    worker: async (item, index) => { calls.push([item, index]); },
  });

  assert.deepEqual(calls, [["a", 0], ["b", 1]]);
});

test("pool rejects with the collector's error and starts nothing after it", async () => {
  const started = [];

  await assert.rejects(
    () => pool([1, 2, 3, 4, 5, 6], {
      concurrency: 1,
      worker: async (n) => {
        started.push(n);
        await new Promise(resolve => setTimeout(resolve, 5));
      },
      onResult: async (_result, item) => {
        if (item === 2) throw new Error("disk full");
      },
    }),
    /disk full/,
  );

  assert.ok(started.length < 6, `work kept starting after the collector failed: ${started}`);
});
