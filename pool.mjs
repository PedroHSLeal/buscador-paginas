/**
 * Runs `worker` over `items` with bounded concurrency.
 *
 * Results are reported through `onResult`, which is invoked exactly once per
 * item and serialized through a single chain, so collectors can mutate shared
 * state (such as the links database) without racing each other.
 *
 * If `onResult` throws, no further items are started, the items already in
 * flight finish without being reported, and the pool rejects with that error.
 * A collector that fails is usually failing to persist (a full disk during a
 * checkpoint), and carrying on would do work that can no longer be saved.
 *
 * @template T, R
 * @param {T[]} items
 * @param {object} options
 * @param {number} [options.concurrency=8] maximum workers in flight
 * @param {(item: T, index: number) => Promise<R>} options.worker
 * @param {(result: {ok: boolean, value?: R, error?: unknown}, item: T, index: number) => unknown} [options.onResult]
 * @param {boolean} [options.collect=false] retain and return every result
 * @returns {Promise<Array<{ok: boolean, value?: R, error?: unknown}> | undefined>}
 *   the results when `collect` is set, otherwise undefined
 * @throws whatever `onResult` threw first
 */
export async function pool(items, { concurrency = 8, worker, onResult, collect = false } = {}) {
  if (typeof worker !== "function") {
    throw new TypeError("pool requires a worker function");
  }

  let cursor = 0;
  let collectorChain = Promise.resolve();
  let collectorFailed = false;
  let collectorError;
  const results = collect ? new Array(items.length) : null;

  async function run() {
    while (cursor < items.length && !collectorFailed) {
      const index = cursor++;
      const item = items[index];

      let result;
      try {
        result = { ok: true, value: await worker(item, index) };
      } catch (error) {
        result = { ok: false, error };
      }

      if (results) results[index] = result;

      if (onResult) {
        collectorChain = collectorChain
          .then(() => (collectorFailed ? undefined : onResult(result, item, index)))
          .catch((error) => {
            collectorFailed = true;
            collectorError = error;
          });
      }
    }
  }

  const laneCount = Math.max(1, Math.min(safeConcurrency(concurrency), items.length));
  await Promise.all(Array.from({ length: laneCount }, () => run()));
  await collectorChain;

  if (collectorFailed) throw collectorError;

  return results ?? undefined;
}

/**
 * Guards against a concurrency value that would produce zero lanes, which would
 * make the pool resolve immediately having processed nothing and report success.
 * Callers should validate their own input; this is the last line of defence.
 */
function safeConcurrency(concurrency) {
  if (!Number.isFinite(concurrency) || concurrency < 1) return 1;
  return Math.floor(concurrency);
}
