import {raceAbort} from '../shared/abortable-wait.js';
import {createLimiter} from '../shared/concurrent.js';
import {createLruCache} from '../shared/lru-cache.js';
import {boundedFetch, publicUrl} from './archive.js';
import {loadEmoteCatalog} from './emotes.js';

// Catalog and compressed bytes belong to the preview source, not a seek's
// decoders. Canceling one waiter must not cancel the next seek's download.
export function createPreviewEmoteCache(
  room,
  {signal, fetcher = fetch, maxBytes = 16 * 1024 * 1024, maxEntries = 128} = {},
) {
  const controller = new AbortController();
  signal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const entries = createLruCache({maxEntries, maxBytes, canEvict: (_, entry) => entry.size !== undefined});
  const limiter = createLimiter(3);
  let catalog;
  async function wait(promise, caller) {
    caller?.throwIfAborted();
    signal.throwIfAborted();
    const result = await raceAbort(promise, caller);
    signal.throwIfAborted();
    return result;
  }
  const clear = () => {
    limiter.clear(signal.reason);
    entries.clear();
    catalog = null;
  };
  signal.addEventListener('abort', clear, {once: true});
  return {
    catalog(caller) {
      signal.throwIfAborted();
      caller?.throwIfAborted();
      catalog ??= loadEmoteCatalog(room, {signal, fetcher}).catch(error => {
        catalog = null;
        throw error;
      });
      return wait(catalog, caller);
    },
    read(entry, caller) {
      signal.throwIfAborted();
      caller?.throwIfAborted();
      const key = entry.file;
      let own = entries.get(key);
      if (!own) {
        entries.evict(1, 0);
        if (entries.size >= maxEntries) throw new Error('弹幕表情缓存请求过多，请稍后重试。');
        own = {};
        own.promise = limiter
          .run(async () => {
            signal.throwIfAborted();
            const result = await boundedFetch(publicUrl(key.split('/').map(encodeURIComponent).join('/'), 'emotes/'), {
              signal,
              fetcher,
              limit: 2 * 1024 * 1024,
              operation: 'emoteFetch',
            });
            signal.throwIfAborted();
            if (entries.peek(key) !== own) return result;
            entries.evict(0, result.bytes.byteLength);
            if (result.bytes.byteLength > maxBytes) entries.delete(key);
            else {
              own.size = result.bytes.byteLength;
              entries.resize(key, own.size);
            }
            return result;
          })
          .catch(error => {
            if (entries.peek(key) === own) entries.delete(key);
            throw error;
          });
        entries.set(key, own);
      }
      return wait(own.promise, caller);
    },
    close() {
      controller.abort();
      clear();
    },
    discard(entry) {
      if (entries.peek(entry.file)?.size !== undefined) entries.delete(entry.file);
    },
  };
}
