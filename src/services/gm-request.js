import {annotate} from '../shared/errors.js';

const RATE_LIMITED_MESSAGES = {
  '-352': 'B 站暂时限制了请求，请稍后再试。',
  '-412': 'B 站暂时限制了请求，请稍后再试。',
};

export function gmFetch(
  gmRequest,
  {
    method = 'GET',
    url,
    headers,
    data,
    anonymous = true,
    responseType,
    timeout = 45000,
    idleTimeout,
    gmTimeout,
    unrefTimeout = false,
    signal,
    onProgress,
    onError = () => new Error('网络请求失败'),
    onTimeout = onError,
    onAbort = onError,
  },
) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    let handle,
      idleTimer,
      lastLoaded = 0,
      settled = false;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(idleTimer);
      signal?.removeEventListener('abort', abort);
      callback(value);
    };
    const abortHandle = () => {
      try {
        handle?.abort?.();
      } catch {
        /* Already finished. */
      }
    };
    const abort = () => {
      finish(reject, signal.reason);
      abortHandle();
    };
    const expire = () => {
      finish(reject, onTimeout());
      abortHandle();
    };
    const armIdle = () => {
      if (!idleTimeout) return;
      clearTimeout(idleTimer);
      idleTimer = setTimeout(expire, idleTimeout);
      if (unrefTimeout) idleTimer.unref?.();
    };
    // Tampermonkey's anonymous fetch transport can ignore its native timeout option.
    const timer = setTimeout(expire, timeout);
    if (unrefTimeout) timer.unref?.();
    armIdle();
    signal?.addEventListener('abort', abort, {once: true});
    try {
      handle = gmRequest({
        method,
        url,
        headers,
        ...(data !== undefined ? {data} : {}),
        anonymous,
        ...(responseType !== undefined ? {responseType} : {}),
        ...(gmTimeout !== undefined ? {timeout: gmTimeout} : {}),
        ...(idleTimeout || onProgress
          ? {
              onprogress: event => {
                if (settled) return;
                const loaded = Number(event?.loaded);
                if (Number.isFinite(loaded) && loaded > lastLoaded) {
                  const delta = loaded - lastLoaded;
                  lastLoaded = loaded;
                  armIdle();
                  onProgress?.(delta);
                }
              },
            }
          : {}),
        onload: response => finish(resolve, response),
        onerror: () => finish(reject, onError()),
        ontimeout: () => finish(reject, onTimeout()),
        onabort: () => finish(reject, signal?.aborted ? signal.reason : onAbort()),
      });
    } catch (error) {
      finish(reject, error);
    }
  });
}

export function parseBiliJson(
  text,
  {
    messages = {},
    label = 'B 站',
    parseMessage = 'B 站没有返回接口数据，请刷新页面后重试。',
    emptyMessage,
    allowGuest,
  } = {},
) {
  let response;
  try {
    response = JSON.parse(text);
  } catch {
    throw annotate(new Error(parseMessage), {operation: 'parseJson'});
  }
  if (allowGuest?.(response)) return response.data;
  if (response.code !== 0) {
    const merged = {...RATE_LIMITED_MESSAGES, ...messages};
    const error = new Error(
      merged[response.code] || `${label}返回 ${response.code}：${response.message || '请求未成功'}`,
    );
    error.code = response.code;
    throw error;
  }
  if (emptyMessage && !response.data) throw new Error(emptyMessage);
  return response.data;
}
