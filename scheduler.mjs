import { setTimeout as pause } from "node:timers/promises";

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
 * @param {(target: T) => Promise<R>} options.worker
 * @param {(result: {ok: boolean, value?: R, error?: unknown}, target: T) => unknown} [options.onResult]
 *   invoked once per target, serialized so collectors cannot race
 * @param {(result: {ok: boolean, value?: R}) => number|null} [options.delayFromResult]
 *   lets a result raise the delay for its host, for example after reading
 *   Crawl-delay from robots.txt
 * @param {(result: {ok: boolean, value?: R}) => boolean} [options.shouldDelay]
 *   return false when a result contacted nothing, so it does not reserve the
 *   host's rate-limit window
 * @param {() => number} [options.now]
 * @param {(ms: number) => Promise<void>} [options.sleep]
 */
export async function runHostAware(targets, {
  concurrency,
  perHostDelay,
  worker,
  onResult,
  delayFromResult,
  shouldDelay,
  now = Date.now,
  sleep = pause,
} = {}) {
  if (typeof worker !== "function") {
    throw new TypeError("runHostAware requires a worker function");
  }

  /**
   * One record per host. A host leaves the rotation once its queue is drained
   * and its last request is back, so scans only ever cover hosts with work.
   */
  let hosts = groupByHost(targets, perHostDelay);
  let finished = 0;
  let cursor = 0;
  let inFlight = 0;
  let remaining = targets.length;
  let collectorChain = Promise.resolve();
  let wake = null;

  while (remaining > 0) {
    while (inFlight < concurrency) {
      const host = nextEligibleHost();
      if (!host) break;
      start(host);
    }

    if (remaining === 0) break;

    // Nothing could start: either everything is in flight, or every idle host is
    // still inside its delay window. Wait for whichever comes first.
    await waitForProgress();
  }

  await collectorChain;

  /**
   * Round-robin over hosts that are idle, off cooldown and still have work, so no
   * host is repeatedly preferred over another.
   */
  function nextEligibleHost() {
    const time = now();
    for (let step = 0; step < hosts.length; step++) {
      const index = (cursor + step) % hosts.length;
      const host = hosts[index];
      if (host.busy || host.done || host.next === host.queue.length || host.readyAt > time) continue;

      cursor = (index + 1) % hosts.length;
      return host;
    }
    return null;
  }

  function start(host) {
    const target = host.queue[host.next];
    // The queue gives up its reference; the closure below holds the only one.
    host.queue[host.next++] = undefined;
    host.busy = true;
    inFlight++;

    void (async () => {
      let result;
      try {
        result = { ok: true, value: await worker(target) };
      } catch (error) {
        result = { ok: false, error };
      }

      const override = delayFromResult?.(result) ?? null;
      if (override !== null && override > host.delay) host.delay = override;

      // Measured from completion, so a slow response does not also incur the
      // full delay on top of its own duration. A result that contacted nothing
      // added no load, so it does not reserve the window.
      if (shouldDelay?.(result) ?? true) {
        host.readyAt = now() + host.delay;
      }

      host.busy = false;
      if (host.next === host.queue.length) retire(host);
      inFlight--;
      remaining--;

      if (onResult) {
        collectorChain = collectorChain
          .then(() => onResult(result, target))
          .catch(error => console.error("result collector failed:", error));
      }

      wake?.();
    })();
  }

  /**
   * Marks a host done, and drops done hosts from the rotation once they are
   * half of it, so removal stays cheap however many single-url hosts there are.
   */
  function retire(host) {
    host.done = true;
    host.queue = null;
    if (++finished * 2 < hosts.length) return;

    hosts = hosts.filter(h => !h.done);
    finished = 0;
    cursor = hosts.length ? cursor % hosts.length : 0;
  }

  /**
   * Blocks until a request finishes, or until the soonest host cooldown expires
   * when nothing is in flight. Without the timer the loop would deadlock while
   * every host waits out its delay.
   */
  function waitForProgress() {
    if (inFlight === 0) {
      const soonest = earliestReadyTime();
      if (soonest !== null) return sleep(Math.max(0, soonest - now()));
    }

    return new Promise((resolve) => {
      wake = () => {
        wake = null;
        resolve();
      };
    });
  }

  function earliestReadyTime() {
    let soonest = null;
    for (const host of hosts) {
      if (host.done || host.busy) continue;
      if (soonest === null || host.readyAt < soonest) soonest = host.readyAt;
    }
    return soonest;
  }
}

/**
 * Keys by `host`, which includes the port, so two origins on one machine are
 * rate limited separately. An unparseable url becomes its own group rather than
 * aborting the run; the worker will report the failure.
 */
function groupByHost(targets, delay) {
  const byName = new Map();
  let invalid = 0;

  for (const target of targets) {
    let name;
    try {
      name = new URL(target.url).host;
    } catch {
      name = `\u0000invalid:${invalid++}`;
    }

    let host = byName.get(name);
    if (!host) {
      host = { queue: [], next: 0, readyAt: 0, delay, busy: false, done: false };
      byName.set(name, host);
    }
    host.queue.push(target);
  }

  return [...byName.values()];
}
