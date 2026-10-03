import { test } from "node:test";
import assert from "node:assert/strict";

import { isRetryable, requestedDelay, retryDelay, withRetry } from "./retry.mjs";

/** A successful fetchPage outcome. */
const ok = { ok: true, httpStatus: 200, headers: {}, error: null };

function failure(fields) {
  return { ok: false, httpStatus: null, headers: {}, error: null, ...fields };
}

test("isRetryable accepts a timeout", () => {
  assert.equal(isRetryable(failure({ error: { name: "TimeoutError", message: "x" } })), true);
});

test("isRetryable accepts a network level failure", () => {
  assert.equal(isRetryable(failure({ error: { name: "TypeError", message: "fetch failed" } })), true);
});

test("isRetryable accepts 429 and 5xx", () => {
  for (const status of [429, 500, 502, 503, 504]) {
    assert.equal(
      isRetryable(failure({ httpStatus: status, error: { name: "HttpError", message: "x" } })),
      true,
      `${status} must be retryable`,
    );
  }
});

test("isRetryable refuses other 4xx, which will not change on a retry", () => {
  for (const status of [400, 401, 403, 404, 410, 451]) {
    assert.equal(
      isRetryable(failure({ httpStatus: status, error: { name: "HttpError", message: "x" } })),
      false,
      `${status} must not be retried`,
    );
  }
});

test("isRetryable refuses a success", () => {
  assert.equal(isRetryable(ok), false);
});

test("isRetryable refuses permanent content problems", () => {
  for (const name of ["UnsupportedContentType", "ResponseTooLarge"]) {
    assert.equal(
      isRetryable(failure({ httpStatus: 200, error: { name, message: "x" } })),
      false,
      `${name} must not be retried`,
    );
  }
});

test("retryDelay grows exponentially with the attempt number", () => {
  const base = 100;
  const first = retryDelay(failure({}), 1, { baseDelay: base, jitter: () => 0 });
  const second = retryDelay(failure({}), 2, { baseDelay: base, jitter: () => 0 });
  const third = retryDelay(failure({}), 3, { baseDelay: base, jitter: () => 0 });

  assert.equal(first, 100);
  assert.equal(second, 200);
  assert.equal(third, 400);
});

test("retryDelay adds jitter so retries do not synchronize", () => {
  const base = 100;
  const none = retryDelay(failure({}), 1, { baseDelay: base, jitter: () => 0 });
  const half = retryDelay(failure({}), 1, { baseDelay: base, jitter: () => 0.5 });
  const full = retryDelay(failure({}), 1, { baseDelay: base, jitter: () => 1 });

  // Jitter only ever lengthens the wait, and by at most half the base delay, so
  // backoff stays predictable while retries spread out.
  assert.equal(none, base);
  assert.equal(full, base * 1.5);
  assert.ok(half > none && half < full, `expected ${none} < ${half} < ${full}`);
});

test("retryDelay honours Retry-After given in seconds", () => {
  const outcome = failure({ httpStatus: 429, headers: { "retry-after": "7" } });

  assert.equal(retryDelay(outcome, 1, { baseDelay: 100, jitter: () => 0 }), 7000);
});

test("retryDelay honours Retry-After given as an http date", () => {
  const when = new Date(Date.now() + 5000).toUTCString();
  const outcome = failure({ httpStatus: 503, headers: { "retry-after": when } });

  const delay = retryDelay(outcome, 1, { baseDelay: 100, jitter: () => 0 });

  assert.ok(delay > 3000 && delay <= 6000, `expected roughly 5000ms, got ${delay}`);
});

test("retryDelay ignores a Retry-After in the past", () => {
  const when = new Date(Date.now() - 60_000).toUTCString();
  const outcome = failure({ httpStatus: 503, headers: { "retry-after": when } });

  assert.equal(retryDelay(outcome, 1, { baseDelay: 100, jitter: () => 0 }), 100);
});

test("retryDelay ignores an unparseable Retry-After", () => {
  const outcome = failure({ httpStatus: 503, headers: { "retry-after": "soon please" } });

  assert.equal(retryDelay(outcome, 1, { baseDelay: 100, jitter: () => 0 }), 100);
});

test("retryDelay caps the wait so one host cannot stall the run", () => {
  const outcome = failure({ httpStatus: 429, headers: { "retry-after": "86400" } });

  const delay = retryDelay(outcome, 1, { baseDelay: 100, jitter: () => 0, maxDelay: 30000 });

  assert.equal(delay, 30000);
});

test("withRetry returns the first success without waiting", async () => {
  const slept = [];
  let calls = 0;

  const result = await withRetry(async () => { calls++; return ok; }, {
    maxRetries: 3,
    sleep: async (ms) => { slept.push(ms); },
  });

  assert.equal(result.ok, true);
  assert.equal(calls, 1);
  assert.deepEqual(slept, []);
});

test("withRetry retries a retryable failure and returns the eventual success", async () => {
  const slept = [];
  let calls = 0;

  const result = await withRetry(async () => {
    calls++;
    return calls < 3 ? failure({ httpStatus: 503, error: { name: "HttpError", message: "x" } }) : ok;
  }, {
    maxRetries: 3,
    baseDelay: 10,
    jitter: () => 0,
    sleep: async (ms) => { slept.push(ms); },
  });

  assert.equal(result.ok, true);
  assert.equal(calls, 3);
  assert.deepEqual(slept, [10, 20]);
});

test("withRetry gives up after maxRetries and returns the last failure", async () => {
  let calls = 0;

  const result = await withRetry(async () => {
    calls++;
    return failure({ httpStatus: 503, error: { name: "HttpError", message: "still down" } });
  }, {
    maxRetries: 2,
    baseDelay: 1,
    jitter: () => 0,
    sleep: async () => {},
  });

  assert.equal(result.ok, false);
  assert.equal(result.error.message, "still down");
  assert.equal(calls, 3, "one initial attempt plus two retries");
});

test("withRetry does not retry a permanent failure", async () => {
  let calls = 0;

  const result = await withRetry(async () => {
    calls++;
    return failure({ httpStatus: 404, error: { name: "HttpError", message: "gone" } });
  }, { maxRetries: 3, sleep: async () => {} });

  assert.equal(result.ok, false);
  assert.equal(calls, 1);
});

test("withRetry with retries disabled attempts exactly once", async () => {
  let calls = 0;

  await withRetry(async () => {
    calls++;
    return failure({ httpStatus: 503, error: { name: "HttpError", message: "x" } });
  }, { maxRetries: 0, sleep: async () => {} });

  assert.equal(calls, 1);
});

test("withRetry reports each retry so a slow host is visible", async () => {
  const logged = [];
  let calls = 0;

  await withRetry(async () => {
    calls++;
    return calls < 2 ? failure({ httpStatus: 503, error: { name: "HttpError", message: "x" } }) : ok;
  }, {
    maxRetries: 3,
    baseDelay: 1,
    jitter: () => 0,
    sleep: async () => {},
    log: (message) => logged.push(message),
  });

  assert.equal(logged.length, 1);
  assert.match(logged[0], /retry/i);
});

test("isRetryable accepts a body cut off after a 200 status", () => {
  assert.equal(
    isRetryable({ ok: false, httpStatus: 200, error: { name: "IncompleteBody", message: "TimeoutError: x" } }),
    true,
  );
});

test("retryDelay never waits less than the minimum delay", () => {
  const options = { baseDelay: 100, minDelay: 5000, jitter: () => 0 };

  assert.equal(retryDelay(failure({ httpStatus: 503 }), 1, options), 5000);
  assert.equal(
    retryDelay(failure({ httpStatus: 503, headers: { "retry-after": "1" } }), 1, options),
    5000,
    "a short Retry-After must not undercut the host's own rate limit",
  );
});

test("retryDelay applies the minimum even above the backoff cap", () => {
  const delay = retryDelay(failure({ httpStatus: 503 }), 10, {
    baseDelay: 1000, maxDelay: 30_000, minDelay: 45_000, jitter: () => 0,
  });

  assert.equal(delay, 45_000);
});

test("withRetry stops instead of retrying early when Retry-After exceeds the cap", async () => {
  let calls = 0;
  const waits = [];

  const outcome = await withRetry(async () => {
    calls++;
    return failure({ httpStatus: 503, headers: { "retry-after": "120" } });
  }, { maxRetries: 3, maxDelay: 30_000, sleep: async (ms) => { waits.push(ms); } });

  assert.equal(calls, 1, "retrying before the requested 120s would ignore the server");
  assert.deepEqual(waits, []);
  assert.equal(outcome.httpStatus, 503);
});

test("withRetry still honours a Retry-After within the cap", async () => {
  const waits = [];
  let calls = 0;

  await withRetry(async () => {
    calls++;
    return calls === 1 ? failure({ httpStatus: 429, headers: { "retry-after": "2" } }) : ok;
  }, { maxRetries: 3, maxDelay: 30_000, sleep: async (ms) => { waits.push(ms); } });

  assert.deepEqual(waits, [2000]);
});

test("requestedDelay reads Retry-After in milliseconds", () => {
  assert.equal(requestedDelay(failure({ headers: { "retry-after": "7" } })), 7000);
  assert.equal(requestedDelay(failure({ headers: {} })), null);
});
