import {raceAbort} from '../shared/abortable-wait.js';
import {measureMediaRequest} from '../shared/media-metrics.js';
import {isHttpsMediaUrl} from '../shared/url.js';
import {RequestError} from './retry-request.js';

const RESPONSE_TIMEOUT = 12000,
  BODY_IDLE_TIMEOUT = 15000,
  BODY_MAX_TIMEOUT = 180000,
  DISABLE_AFTER = 3,
  RETRY_DIRECT_AFTER = 60000;
const DEFINITIVE_CLIENT_STATUSES = new Set([404, 416]);

export const isMediaUrl = isHttpsMediaUrl;

function concatChunks(chunks, total) {
  if (chunks.length === 1 && chunks[0].byteOffset === 0 && chunks[0].byteLength === chunks[0].buffer.byteLength) {
    return chunks[0];
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

// Stills and fragments are many separate reads, so per-request overhead adds up.
// Anonymous page fetches skip the userscript manager's message channel, like the
// platform's own player; its CDN allows any origin.
// Dead connections fail on body-stall timeout instead of waiting a long fixed
// window, while slow steady transfers stay alive up to maxBodyTimeout.
// Definitive 404/416 responses surface directly without burning a fallback call
// or tripping the direct-read circuit breaker.
export function createMediaRequest({
  pageFetch,
  fallback,
  timeout = RESPONSE_TIMEOUT,
  bodyTimeout = BODY_IDLE_TIMEOUT,
  maxBodyTimeout = BODY_MAX_TIMEOUT,
  now = Date.now,
}) {
  let failures = 0,
    pausedUntil = 0;
  const direct = (url, {auth, needHeaders}) => {
    if (!pageFetch || auth || needHeaders || !isMediaUrl(url) || now() < pausedUntil) return false;
    return true;
  };
  async function readBody(response, type, {signal, armIdle, onProgress}) {
    if (typeof response.body?.getReader !== 'function') {
      return type === 'text' ? await response.text() : await response.arrayBuffer();
    }
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const {done, value} = await raceAbort(reader.read(), signal);
        if (done) break;
        if (value?.byteLength) {
          armIdle();
          chunks.push(value);
          total += value.byteLength;
          onProgress?.(value.byteLength);
        }
      }
    } catch (error) {
      await reader.cancel(error).catch(() => {});
      throw error;
    } finally {
      reader.releaseLock();
    }
    const merged = concatChunks(chunks, total);
    return type === 'text' ? new TextDecoder().decode(merged) : merged.buffer;
  }
  async function read(url, {type = 'text', range = null, signal, onProgress}) {
    const controller = new AbortController();
    const abort = () => controller.abort(signal.reason);
    signal?.addEventListener('abort', abort, {once: true});
    const expire = () => controller.abort(new RequestError('媒体直连超时。', {retryable: true}));
    let idleTimer = setTimeout(expire, timeout),
      totalTimer;
    const armIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(expire, bodyTimeout);
    };
    try {
      const response = await pageFetch(url, {
        mode: 'cors',
        credentials: 'omit',
        signal: controller.signal,
        headers: range ? {Range: `bytes=${range.offset}-${range.offset + range.length - 1}`} : {},
      });
      if (DEFINITIVE_CLIENT_STATUSES.has(response.status)) {
        void response.body?.cancel?.().catch(() => {});
        throw new RequestError(`请求失败（HTTP ${response.status}），请重新加载后重试。`, {
          status: response.status,
          retryable: false,
        });
      }
      if (!response.ok || (range && response.status !== 206)) {
        void response.body?.cancel?.().catch(() => {});
        const error = new Error(`媒体直连失败（HTTP ${response.status}）。`);
        error.status = response.status;
        throw error;
      }
      // A connection can stall part way through the body; renew the idle timer on every chunk.
      armIdle();
      totalTimer = setTimeout(expire, maxBodyTimeout);
      const data = await readBody(response, type, {signal: controller.signal, armIdle, onProgress});
      return {data, url: response.url || url};
    } catch (error) {
      if (controller.signal.aborted) throw controller.signal.reason;
      throw error;
    } finally {
      clearTimeout(idleTimer);
      clearTimeout(totalTimer);
      signal?.removeEventListener('abort', abort);
    }
  }
  const request = async (url, options = {}, readDirect = read, readFallback = fallback) => {
    if (!direct(url, options)) return readFallback(url, options);
    options.signal?.throwIfAborted();
    try {
      const result = await readDirect(url, options);
      failures = 0;
      return result;
    } catch (error) {
      if (options.signal?.aborted) throw options.signal.reason;
      if (error instanceof RequestError && DEFINITIVE_CLIENT_STATUSES.has(error.status)) throw error;
      try {
        const result = await readFallback(url, options);
        // Only count as a direct-transport failure when the fallback succeeded,
        // proving the origin was reachable and the direct path itself was blocked.
        if (++failures >= DISABLE_AFTER) {
          failures = 0;
          pausedUntil = now() + RETRY_DIRECT_AFTER;
        }
        return result;
      } catch (fallbackError) {
        if (options.signal?.aborted) throw options.signal.reason;
        throw fallbackError;
      }
    }
  };
  request.withMetrics = metrics => {
    const readDirect = measureMediaRequest(read, metrics),
      readFallback = measureMediaRequest(fallback, metrics);
    return (url, options) => request(url, options, readDirect, readFallback);
  };
  return request;
}
