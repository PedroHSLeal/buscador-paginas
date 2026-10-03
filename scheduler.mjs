/**
 * Runs `worker` over targets with two independent limits: a global cap on
 * requests in flight, and at most one request at a time per host.
 *
 * This replaces a flat worker pool for crawling. A flat pool with concurrency 8
 * will happily put all eight requests on one host, which is the behaviour that
 * makes a crawler unwelcome. Grouping by host and serializing each group means
 * `--concurrency` buys parallelism across many hosts without ever hammering one.
 *
 * Hosts are served round-robin, so a slow host cannot starve the others and a
 * host with a long queue cannot monopolise the run.
 *
 * @template T, R
 * @param {Array<T & {url: string}>} targets
 * @param {object} options
 * @param {number} options.concurrency total requests in flight across all hosts
 * @param {number} options.perHostDelay minimum gap between requests to one host
 * @param {(target: T, index: number) => Promise<R>} options.worker
 * @param {(result: {ok: boolean, value?: R, error?: unknown}, target: T, index: number) => unknown} [options.onResult]
 *   invoked once per target, serialized so collectors cannot race. If it
 *   throws, nothing new starts, requests in flight finish unreported, and
 *   runHostAware rejects with that error
 * @param {(result: {ok: boolean, value?: R}) => number|null} [options.delayFromResult]
 *   lets a result raise the delay for its host, for example after reading
 *   Crawl-delay from robots.txt
 * @param {(result: {ok: boolean, value?: R}) => number|null} [options.cooldownFromResult]
 *   lets a result hold its host back once, for longer than the usual delay,
 *   for example when the server sent Retry-After. Unlike `delayFromResult` it
 *   does not change the delay for later requests
 * @param {(result: {ok: boolean, value?: R}, target: T) => (T & {url: string})|null} [options.followUp]
 *   returns a further target to run in place of reporting this result, for
 *   example the next hop of a redirect. It is queued under its own host, so it
 *   gets that host's serialization and delay, and `onResult` fires only for the
 *   last target in the chain, with the original index.
 * @param {(result: {ok: boolean, value?: R}) => boolean} [options.shouldDelay]
 *   return false when a result contacted nothing, so it does not reserve the
 *   host's rate-limit window
 * @param {() => number} [options.now]
 * @param {(ms: number, signal: AbortSignal) => Promise<void>} [options.sleep]
 *   resolves after `ms`, or early once `signal` aborts
 */
export async function runHostAware(targets, {
  concurrency,
  perHostDelay,
  worker,
  onResult,
  delayFromResult,
  cooldownFromResult,
  followUp,
  shouldDelay,
  now = Date.now,
  sleep = defaultSleep,
} = {}) {
  if (typeof worker !== "function") {
    throw new TypeError("runHostAware requires a worker function");
  }

  /** Pending work per host. */
  const queues = new Map();
  const hosts = [];
  /** Earliest time each host may be contacted again. */
  const readyAt = new Map();
  const busy = new Set();
  /** Per-host delay, raised when a result asks for more. */
  const delays = new Map();

  targets.forEach((target, index) => enqueue(target, index));

  let cursor = 0;
  let inFlight = 0;
  let remaining = targets.length;
  let collectorChain = Promise.resolve();
  let collectorFailed = false;
  let collectorError;
  let wake = null;

  while (remaining > 0) {
    // A failed collector usually means results can no longer be saved, so
    // stop starting work and only wait for what is already in flight.
    if (collectorFailed && inFlight === 0) break;

    while (inFlight < concurrency && !collectorFailed) {
      const host = nextEligibleHost();
      if (!host) break;

      start(host);
    }

    if (remaining === 0) break;

    // Nothing more can start: either the concurrency cap is reached, or every
    // idle host is still inside its delay window. Wait for whichever ends first.
    await waitForProgress();
  }

  await collectorChain;

  if (collectorFailed) throw collectorError;

  /**
   * Round-robin over hosts that are idle, off cooldown and still have work, so no
   * host is repeatedly preferred over another.
   */
  function nextEligibleHost() {
    const time = now();

    for (let step = 0; step < hosts.length; step++) {
      const host = hosts[(cursor + step) % hosts.length];

      if (busy.has(host)) continue;
      if (queues.get(host).length === 0) continue;
      if (readyAt.get(host) > time) continue;

      cursor = (cursor + step + 1) % hosts.length;
      return host;
    }

    return null;
  }

  function enqueue(target, index) {
    const host = hostOf(target.url, index);

    if (!queues.has(host)) {
      queues.set(host, []);
      hosts.push(host);
      readyAt.set(host, 0);
      delays.set(host, perHostDelay);
    }

    queues.get(host).push({ target, index });
  }

  function start(host) {
    const { target, index } = queues.get(host).shift();

    busy.add(host);
    inFlight++;

    void (async () => {
      let result;
      try {
        result = { ok: true, value: await worker(target, index) };
      } catch (error) {
        result = { ok: false, error };
      }

      const override = delayFromResult?.(result) ?? null;
      if (override !== null && override > delays.get(host)) delays.set(host, override);

      // Measured from completion, so a slow response does not also incur the
      // full delay on top of its own duration. A result that contacted nothing
      // added no load, so it does not reserve the window.
      if (shouldDelay?.(result) ?? true) {
        const cooldown = cooldownFromResult?.(result) ?? 0;
        readyAt.set(host, now() + Math.max(delays.get(host), cooldown));
      }

      busy.delete(host);
      inFlight--;

      const next = followUp?.(result, target) ?? null;
      if (next) {
        enqueue(next, index);
        wake?.();
        return;
      }

      remaining--;

      if (onResult) {
        collectorChain = collectorChain
          .then(() => (collectorFailed ? undefined : onResult(result, target, index)))
          .catch((error) => {
            collectorFailed = true;
            collectorError = error;
            wake?.();
          });
      }

      wake?.();
    })();
  }

  /**
   * Blocks until a request finishes or the soonest idle host's cooldown
   * expires, whichever comes first. Waiting only for completions would leave a
   * host whose window has opened idle for as long as some other host's slow
   * request takes, so one slow host would hold up all the others.
   */
  function waitForProgress() {
    // At the concurrency cap a freed host cannot start anyway, so only a
    // completion can unblock the loop.
    const soonest = inFlight < concurrency && !collectorFailed ? earliestReadyTime() : null;

    return new Promise((resolve) => {
      const timer = soonest === null ? null : new AbortController();

      const done = () => {
        if (wake === done) wake = null;
        timer?.abort();
        resolve();
      };

      wake = done;
      if (timer) sleep(Math.max(0, soonest - now()), timer.signal).then(done);
    });
  }

  function earliestReadyTime() {
    let soonest = null;

    for (const host of hosts) {
      if (queues.get(host).length === 0 || busy.has(host)) continue;

      const at = readyAt.get(host);
      if (soonest === null || at < soonest) soonest = at;
    }

    return soonest;
  }
}

/**
 * Keys by `host`, which includes the port, so two origins on one machine are
 * rate limited separately. An unparseable url becomes its own group rather than
 * aborting the run; the worker will report the failure.
 */
function hostOf(url, index) {
  try {
    return new URL(url).host;
  } catch {
    return `\u0000invalid:${index}`;
  }
}

/** Cancelled timers are cleared, so a finished run leaves none keeping the process alive. */
function defaultSleep(ms, signal) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}
