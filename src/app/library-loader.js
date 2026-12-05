import {raceAbort} from '../shared/abortable-wait.js';
import {createLimiter} from '../shared/concurrent.js';

// Replays reach back 14 days, so any list up to that age is still worth showing at once.
const FRESH_FOR = 5 * 60 * 1000,
  KEEP_FOR = 14 * 24 * 60 * 60 * 1000;

// `store` shares finished lists between tabs: a recent one avoids the requests
// entirely, and an older one is shown at once while the list refreshes behind it.
// An old list drops its live entry: that stream has most likely ended since.
export function createLibraryLoader({
  api,
  schedules,
  backgroundEnrichment = false,
  onUpdate = () => {},
  store = null,
  now = Date.now,
}) {
  const cache = new Map();
  const requests = new Map();
  const controllers = new Set();

  function get(member) {
    const id = member.id;
    const current = cache.get(id);
    if (current && now() - current.time >= FRESH_FOR && current.ready) {
      const expired = {
        ...current,
        records: current.records.filter(record => !record.live),
        ready: false,
        stale: true,
      };
      cache.set(id, expired);
    }
    const existing = cache.get(id);
    if (!existing?.ready && !existing?.pending) {
      const saved = store?.read(id);
      const age = now() - saved?.time;
      if (Array.isArray(saved?.records) && age >= 0 && age < KEEP_FOR) {
        const stale = age >= FRESH_FOR;
        if (!existing || !stale || saved.time > (existing.time ?? 0)) {
          cache.set(id, {
            records: stale ? saved.records.filter(record => !record.live) : saved.records,
            failed: false,
            liveFailed: false,
            ready: !stale,
            stale,
            time: saved.time,
          });
        }
      }
    }
    return cache.get(id) || null;
  }

  function load(member, {refresh = false, signal} = {}) {
    const id = member.id;
    const cached = get(member);
    if (!refresh && cached?.ready) return raceAbort(Promise.resolve(cached), signal);

    let request = requests.get(id);
    if (refresh) request?.controller.abort();
    if (!request || refresh) {
      const controller = new AbortController();
      let resolveEarly, rejectEarly;
      const early = new Promise((resolve, reject) => {
        resolveEarly = resolve;
        rejectEarly = reject;
      });
      early.catch(() => {});
      const promise = (async () => {
        let records = cached?.records,
          liveFailed = false;
        if (refresh || !cached || cached.liveFailed || cached.stale) {
          const [history, current] = await Promise.all([
            api.history(member, controller.signal),
            api.current(member, controller.signal, {allowOffline: true}).catch(error => {
              controller.signal.throwIfAborted();
              if (error.name === 'AbortError') throw error;
              liveFailed = true;
              return null;
            }),
          ]);
          records = current ? [current, ...history.filter(record => record.key !== current.key)] : history;
        }
        controller.signal.throwIfAborted();
        const base = {records, failed: false, liveFailed, ready: false, pending: true, time: now()};
        if (backgroundEnrichment) cache.set(id, base);
        resolveEarly(base);
        const result = await schedules.enrich(records, {signal: controller.signal, refresh});
        controller.signal.throwIfAborted();
        const timestamp = now();
        const next = {
          records: result.records,
          failed: result.failed,
          liveFailed,
          ready: !result.failed && !liveFailed,
          time: timestamp,
        };
        cache.set(id, next);
        if (next.ready) store?.write(id, {time: timestamp, records: next.records});
        if (backgroundEnrichment) onUpdate(member, next);
        return next;
      })();
      promise.catch(rejectEarly);
      request = {promise, early, controller};
      requests.set(id, request);
      controllers.add(controller);
      const cleanup = () => {
        if (requests.get(id)?.promise === promise) requests.delete(id);
        controllers.delete(controller);
      };
      promise.then(cleanup, cleanup);
    }
    return raceAbort(backgroundEnrichment ? request.early : request.promise, signal);
  }

  function preload(member) {
    return load(member).catch(() => null);
  }

  function preloadAll(members, concurrency = 2) {
    const limit = createLimiter(concurrency);
    return Promise.all(
      members.map(member =>
        get(member)?.ready ? Promise.resolve(get(member)) : limit.run(() => requestComplete(member)),
      ),
    );
  }

  function requestComplete(member) {
    load(member).catch(() => null);
    return (requests.get(member.id)?.promise ?? Promise.resolve(get(member))).catch(() => null);
  }

  function abortAll() {
    controllers.forEach(controller => controller.abort());
  }

  return {load, preload, preloadAll, get, abortAll};
}
