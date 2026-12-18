// A long-lived Promise.race cancellation branch retains reactions from every
// completed frame. Keep only current waits; settlement removes their rejects.
export function createAbortableWait() {
  const pending = new Set();
  let stopped = false,
    reason;
  return {
    wait(task) {
      return new Promise((resolve, reject) => {
        if (stopped) reject(reason);
        else pending.add(reject);
        // Observe the task even after cancellation: a late rejection must not
        // become unhandled or replace the original cancellation reason.
        Promise.resolve(task).then(
          value => {
            pending.delete(reject);
            resolve(value);
          },
          error => {
            pending.delete(reject);
            reject(error);
          },
        );
      });
    },
    abort(error) {
      if (stopped) return;
      stopped = true;
      reason = error;
      for (const reject of pending) reject(reason);
      pending.clear();
    },
  };
}

export function sleep(ms, signal) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const clean = () => signal?.removeEventListener('abort', abort);
    const abort = () => {
      clearTimeout(timer);
      clean();
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      clean();
      resolve();
    }, ms);
    signal?.addEventListener('abort', abort, {once: true});
  });
}

export async function raceAbort(promise, signal, onAbort) {
  if (!signal) return promise;
  if (signal.aborted) {
    onAbort?.();
    throw signal.reason;
  }
  let abort;
  try {
    const result = await Promise.race([
      promise,
      new Promise((_, reject) => {
        abort = () => {
          onAbort?.();
          reject(signal.reason);
        };
        signal.addEventListener('abort', abort, {once: true});
      }),
    ]);
    signal.throwIfAborted();
    return result;
  } finally {
    signal.removeEventListener('abort', abort);
  }
}
