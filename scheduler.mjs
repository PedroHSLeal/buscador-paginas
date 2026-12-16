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
 * Pacing is per request, not per target. Each call of `worker` is one step that
 * makes at most one request, and reports it on `step`:
 *
 * - `step.contacted = false` when it made no request, so the host's window is
 *   not reserved (a url refused by a cached robots.txt adds no load).
 * - `step.hostDelay = ms` to raise the gap for this host from now on, for
 *   example after reading Crawl-delay from robots.txt.
 * - `step.again = ms` when the target needs another request: it goes back to
 *   the front of its host's queue, to run once the host's gap and `ms` have both
 *   passed. Its concurrency slot is freed while it waits, so a retry backing off
 *   for thirty seconds does not hold up other hosts. The step's return value is
 *   ignored.
 *
 * So the gap between any two requests to a host, whether a robots.txt fetch, a
 * page or a retry, is at least the host's delay.
 *
 * @template T, R
 * @param {Array<T & {url: string}>} targets
 * @param {object} options
 * @param {number} options.concurrency total requests in flight across all hosts
 * @param {number} options.perHostDelay minimum gap between requests to one host
 * @param {(target: T, step: Step) => Promise<R>} options.worker
 * @param {(result: {ok: boolean, value?: R, error?: unknown}, target: T) => unknown} [options.onResult]
 *   invoked once per target, when its last step is done, serialized so
 *   collectors cannot race
 *
 * @typedef {{contacted: boolean, hostDelay: number|null, again: number|null}} Step
 */
export async function runHostAware(targets, {
  concurrency,
  perHostDelay,
  worker,
  onResult,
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
    const time = Date.now();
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
      const step = { contacted: true, hostDelay: null, again: null };
      let result;
      try {
        result = { ok: true, value: await worker(target, step) };
      } catch (error) {
        result = { ok: false, error };
        step.again = null;
      }

      if (step.hostDelay > host.delay) host.delay = step.hostDelay;

      // Measured from completion, so a slow response does not also incur the
      // full delay on top of its own duration. A step that contacted nothing
      // added no load, so it does not reserve the window.
      const now = Date.now();
      if (step.contacted) host.readyAt = now + host.delay;
      if (step.again !== null) {
        host.readyAt = Math.max(host.readyAt, now + step.again);
        // Back to the front of its host's queue: the host's next request is
        // this target's, not a new one.
        host.queue[--host.next] = target;
      }

      host.busy = false;
      inFlight--;
      if (step.again === null) {
        if (host.next === host.queue.length) retire(host);
        remaining--;
      }

      if (onResult && step.again === null) {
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
      if (soonest !== null) return pause(Math.max(0, soonest - Date.now()));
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
