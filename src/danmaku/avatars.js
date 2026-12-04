import {createLimiter} from '../shared/concurrent.js';
import {createLruCache} from '../shared/lru-cache.js';
import {parseSafeUrl} from '../shared/url.js';
import {boundedFetch} from './archive.js';
import {capsuleFace, isCapsule} from './super-chat.js';

export function avatarUrl(value) {
  const url = parseSafeUrl(value);
  if (!url || !/^i\d+\.hdslb\.com$/.test(url.hostname) || !/^\/bfs\/(face|garb|baselabs)\//.test(url.pathname))
    return null;
  url.protocol = 'https:';
  url.search = url.hash = '';
  // CDN thumbnailing bounds decode work as well as retained bitmap size.
  url.pathname = url.pathname.split('@')[0] + '@192w_192h_1c.webp';
  return url.href;
}

// Optional resources never hold the media clock. Three downloads, a bounded
// queue/cache, static thumbnails and a failed-request cooldown per source.
export function createAvatarCache({signal, fetcher, metrics, size = 48, maxEntries = 128} = {}) {
  const controller = new AbortController();
  signal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  let closed = false,
    pinned = new Set();
  const limiter = createLimiter(3);
  const entries = createLruCache({
    maxEntries,
    canEvict: (key, value) => !pinned.has(key) && !value.pending,
    onEvict: (_, value) => value.image?.close(),
  });
  const close = () => {
    closed = true;
    controller.abort();
    limiter.clear();
    entries.clear(true);
  };
  signal.addEventListener(
    'abort',
    () => {
      if (!closed) close();
    },
    {once: true},
  );
  return {
    prefetch(events, retained = events) {
      if (closed || signal.aborted) return;
      pinned = new Set(
        retained
          .filter(isCapsule)
          .map(event => avatarUrl(capsuleFace(event)))
          .filter(Boolean),
      );
      for (const event of events.filter(isCapsule)) {
        const url = avatarUrl(capsuleFace(event));
        if (!url) continue;
        const old = entries.peek(url);
        if (old?.image || old?.pending || old?.retryAt > Date.now()) {
          if (old?.image) entries.get(url);
          continue;
        }
        if (!old && entries.size >= maxEntries) {
          entries.evict(1, 0);
          if (entries.size >= maxEntries) continue;
        }
        const entry = {pending: true};
        entries.set(url, entry);
        entry.promise = limiter
          .run(async () => {
            if (closed || signal.aborted) return;
            const finish = metrics?.start('avatarFetch');
            try {
              const timeout = AbortSignal.timeout(3000);
              const {bytes, response} = await boundedFetch(url, {
                signal: AbortSignal.any([signal, timeout]),
                fetcher,
                limit: 2 * 1024 * 1024,
                operation: 'avatarFetch',
                referrerPolicy: 'no-referrer',
              });
              const image = await createImageBitmap(
                new Blob([bytes], {type: response.headers.get('content-type') || 'image/webp'}),
                {resizeWidth: Math.ceil(size), resizeHeight: Math.ceil(size), resizeQuality: 'high'},
              );
              if (closed || signal.aborted || entries.peek(url) !== entry) image.close();
              else entry.image = image;
            } finally {
              finish?.();
            }
          })
          .catch(() => {
            if (!closed && !signal.aborted) {
              entry.retryAt = Date.now() + 60000;
              metrics?.add('avatarFailures');
            }
          })
          .finally(() => {
            entry.pending = false;
          });
      }
    },
    get(face) {
      return entries.get(avatarUrl(face))?.image ?? null;
    },
    async settled() {
      while (limiter.pending) await Promise.allSettled(entries.values().map(entry => entry.promise));
    },
    close,
  };
}
