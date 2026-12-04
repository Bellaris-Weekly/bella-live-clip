// Preserve input order, bound in-flight work, and settle siblings before returning
// an error so callers can safely release shared image/file resources.
export async function mapConcurrent(items, concurrency, task, signal) {
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal?.addEventListener('abort', abort, {once: true});
  if (signal?.aborted) abort();
  const results = new Array(items.length);
  let next = 0;
  try {
    await Promise.all(
      Array.from({length: Math.min(concurrency, items.length)}, async () => {
        try {
          while (!controller.signal.aborted && next < items.length) {
            const index = next++;
            results[index] = await task(items[index], index, controller.signal);
          }
        } catch (error) {
          controller.abort(error);
        }
      }),
    );
    controller.signal.throwIfAborted();
    return results;
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}

export function createLimiter(concurrency) {
  let active = 0;
  const queue = [];
  const next = () => {
    while (active < concurrency && queue.length) {
      active++;
      const {task, resolve, reject} = queue.shift();
      let result;
      try {
        result = Promise.resolve(task());
      } catch (error) {
        result = Promise.reject(error);
      }
      const done = () => {
        active--;
        next();
      };
      result.then(
        value => {
          done();
          resolve(value);
        },
        error => {
          done();
          reject(error);
        },
      );
    }
  };
  return {
    run(task) {
      return new Promise((resolve, reject) => {
        queue.push({task, resolve, reject});
        next();
      });
    },
    clear(reason) {
      while (queue.length) queue.shift().reject(reason);
    },
    get pending() {
      return active + queue.length;
    },
  };
}
