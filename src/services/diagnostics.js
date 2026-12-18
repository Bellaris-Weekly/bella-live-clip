import {redactText} from '../shared/log-redaction.js';
import {performanceLog} from '../shared/performance-log.js';
import {gmFetch} from './gm-request.js';

const SOURCE = 'bella-live-clip';
const TRACE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const TRACE_STATUS = {
  completed: 'ok',
  stopped: 'ok',
  canceled: 'canceled',
  partial: 'partial',
  failed: 'failed',
};

const idle = Object.freeze({trace: null, stage() {}, progress() {}, observe() {}, note() {}, finish() {}, fail() {}});
function text(value, limit) {
  if (typeof value !== 'string') return undefined;
  return redactText(value.slice(0, 65536)).slice(0, limit);
}
const nonEmptyText = (value, limit, fallback) => {
  const safe = text(value, limit);
  return safe && safe.trim() ? safe : fallback;
};
const number = value => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);

function resolveTrace(value) {
  if (!value) return undefined;
  if (typeof value === 'object' && typeof value.next === 'function') return value.next();
  if (typeof value === 'string') {
    const traceId = text(value, 128);
    return traceId && TRACE_ID_PATTERN.test(traceId) ? {id: traceId} : undefined;
  }
  if (typeof value === 'object') {
    const traceId = text(value.id, 128);
    if (!traceId || !TRACE_ID_PATTERN.test(traceId)) return undefined;
    const seq = number(value.seq);
    const status = text(value.status, 32);
    return {
      id: traceId,
      ...(seq !== undefined ? {seq} : {}),
      ...(status ? {status} : {}),
    };
  }
  return undefined;
}

const fact = value =>
  typeof value === 'string' ? text(value, 256) : typeof value === 'boolean' ? value : number(value);

// One error as reported: its own annotations plus the browser's name/message.
function describe(error) {
  if (!error || typeof error !== 'object') return {message: text(String(error), 512)};
  const result = {name: text(error.name, 128), message: text(error.message, 512)};
  if (typeof error.status === 'number') result.status = error.status;
  if (error.code !== undefined) result.code = fact(error.code);
  for (const [key, value] of Object.entries(error.diagnostic ?? {}).slice(0, 16)) {
    const safe = fact(value);
    if (safe !== undefined && !(key in result)) result[key] = safe;
  }
  return result;
}

// A user-facing wrapper hides the browser's error; cleanup failures are kept
// beside the error that ended the operation instead of replacing it.
export function errorDetail(error) {
  if (!error || typeof error !== 'object') return undefined;
  const detail = describe(error),
    causes = [],
    seen = new Set([error]);
  for (let cause = error.cause; cause && causes.length < 3 && !seen.has(cause); cause = cause?.cause) {
    seen.add(cause);
    causes.push(describe(cause));
  }
  if (causes.length) detail.causes = causes;
  if (Array.isArray(error.suppressed) && error.suppressed.length)
    detail.suppressed = error.suppressed.slice(0, 3).map(describe);
  return detail;
}

function pageIdentity(value) {
  try {
    const url = new URL(value);
    if (!['www.bilibili.com', 'bilibili.com', 'live.bilibili.com', 'm.bilibili.com'].includes(url.hostname))
      return undefined;
    const part = url.searchParams.get('p');
    return `${url.origin}${url.pathname}${part && /^\d+$/.test(part) ? `?p=${part}` : ''}`.slice(0, 1024);
  } catch {
    return undefined;
  }
}

// Flat facts an operation adds about itself (template, target, request id…): primitives only, bounded.
function facts(values) {
  if (!values || typeof values !== 'object') return undefined;
  const result = {};
  for (const [key, value] of Object.entries(values).slice(0, 32)) {
    const safe = fact(value);
    if (safe !== undefined) result[text(key, 64)] = safe;
  }
  return Object.keys(result).length ? result : undefined;
}

function snapshot(details) {
  const record = details.record || {},
    selection = details.selection || {};
  return {
    page: pageIdentity(details.pageUrl),
    mode: text(details.mode, 32),
    record: {
      kind: text(record.kind || 'recording', 32),
      key: text(record.key, 128),
      room: number(record.room),
      bvid: text(record.bvid, 64),
      aid: number(record.aid),
      cid: number(record.cid),
      part: number(record.part),
      start: number(record.start),
      end: number(record.end),
      live: typeof record.live === 'boolean' ? record.live : undefined,
    },
    selection: {start: number(selection.start), end: number(selection.end)},
    estimatedBytes: number(details.estimatedBytes),
    facts: facts(details.facts),
  };
}

// Resolves the HTTP status, 0 when the network failed, or null when the request never went out.
// The timer is ours: some script managers ignore `timeout` and never call back, which would hold a
// sending slot forever and starve every later log.
const POST_TIMEOUT = 10000;
async function post(request, endpoint, body) {
  try {
    const result = await gmFetch(request, {
      method: 'POST',
      url: endpoint,
      headers: {'Content-Type': 'application/json'},
      data: body,
      timeout: POST_TIMEOUT,
      gmTimeout: 8000,
      unrefTimeout: true,
      onError: () => ({status: 0}),
      onAbort: () => ({status: null}),
    });
    return result.status;
  } catch (failure) {
    return failure && typeof failure === 'object' && 'status' in failure ? failure.status : null;
  }
}

// Whether a background log is worth one retry.
async function transfer(request, endpoint, body) {
  const status = await post(request, endpoint, body);
  return status === 0 || status === 429 || status >= 500;
}

export function createDiagnosticReporter({
  endpoint = '',
  source = SOURCE,
  request,
  version = '0.0.0',
  userAgent = '',
  online = () => globalThis.navigator?.onLine !== false,
  id = () => crypto.randomUUID(),
  wait = ms => new Promise(resolve => setTimeout(resolve, ms)),
  now = () => performance.now(),
  clock = () => new Date().toISOString(),
  every = (fn, ms) => setInterval(fn, ms),
  cancelTimer = timer => clearInterval(timer),
  visibility = () => globalThis.document?.visibilityState ?? 'unknown',
} = {}) {
  const eventSource = text(source, 64) || SOURCE;
  let pending = 0,
    dropped = 0;
  const queue = [];
  async function send(item) {
    try {
      if (await transfer(request, endpoint, item.body)) {
        await wait(1000);
        if (online()) await transfer(request, endpoint, item.body);
      }
    } catch {
      /* Logging never fails the operation. */
    } finally {
      pending--;
      pump();
    }
  }
  function pump() {
    while (pending < 2 && queue.length) {
      pending++;
      void send(queue.shift());
    }
  }
  function enqueue(item) {
    if (!online()) {
      dropped++;
      return;
    }
    // A delayed heartbeat is superseded by a newer snapshot or a terminal event for the same trace.
    const obsolete = item.traceId ? queue.findIndex(old => old.traceId === item.traceId && old.periodic) : -1;
    if (obsolete >= 0) queue.splice(obsolete, 1);
    if (queue.length >= 32) {
      const expendable = queue.findIndex(old => old.periodic);
      if (item.periodic && expendable < 0) {
        dropped++;
        return;
      }
      queue.splice(Math.max(0, expendable), 1);
      dropped++;
    }
    queue.push(item);
    pump();
  }
  return {
    canFeedback: Boolean(endpoint) && typeof request === 'function',
    // User-written feedback, sent at once rather than queued so the sheet can say whether it arrived.
    async feedback(kind, message, details = {}) {
      if (!endpoint || typeof request !== 'function' || !['issue', 'suggestion'].includes(kind)) return 'failed';
      const trace = resolveTrace(details.trace);
      const body = JSON.stringify({
        id: id(),
        source: eventSource,
        event: `feedback_${kind}`,
        level: 'info',
        version,
        message: text(message.trim(), 4096),
        context: {
          ...snapshot(details),
          ...(details.record ? {} : {record: undefined}),
          ...(trace ? {trace} : {}),
          user: text(details.user, 64),
          browser: text(userAgent, 512),
          clientAt: clock(),
        },
      });
      const status = await post(request, endpoint, body);
      return status >= 200 && status < 300 ? 'sent' : status === 429 ? 'rate_limited' : 'failed';
    },
    // One discrete user action or check; joins an active trace when details.trace is passed.
    event(action, details = {}, message = '') {
      if (!endpoint || typeof request !== 'function') return;
      try {
        const trace = resolveTrace(details.trace);
        const body = JSON.stringify({
          id: id(),
          source: eventSource,
          event: text(action, 64),
          level: details.level === 'error' ? 'error' : details.level === 'warn' ? 'warn' : 'info',
          version,
          message: nonEmptyText(message, 1024, '运行记录'),
          context: {
            ...snapshot(details),
            ...(trace ? {trace} : {}),
            browser: text(userAgent, 512),
            clientAt: clock(),
          },
        });
        if (new TextEncoder().encode(body).byteLength <= 65536)
          enqueue({body, traceId: trace?.id ?? null, periodic: false});
      } catch {
        /* Logging never fails the operation. */
      }
    },
    begin(action, details = {}) {
      if (!endpoint || typeof request !== 'function') return idle;
      const eventAction = text(action, 64) || 'operation';
      const context = {...snapshot(details), stage: 'starting'};
      const traceId = id(),
        started = now();
      const exporting = eventAction === 'export' || eventAction === 'recording_download';
      let finished = false,
        sequence = 0,
        timer,
        provider,
        latestMetrics;
      let lastAdvance = started,
        lastProgress = started,
        signature;
      let nextHeartbeat = started + 10000;
      const traceRef = {
        id: traceId,
        next(status) {
          const seq = ++sequence;
          return status ? {id: traceId, seq, status} : {id: traceId, seq};
        },
      };
      function stage(value) {
        const next = text(value, 64);
        if (finished || !next || next === context.stage) return;
        context.stage = next;
        lastAdvance = now();
        publish('stage', `阶段：${next}`);
      }
      function publish(outcome, message, error, periodic = false) {
        try {
          const time = now();
          const elapsedMs = Math.max(0, time - started);
          let metrics = latestMetrics;
          try {
            metrics = provider?.snapshot() ?? metrics;
          } catch {
            /* Keep the last snapshot. */
          }
          const performance = performanceLog(metrics);
          const processed = ['completed', 'stopped', 'partial'].includes(outcome)
            ? (context.result?.mediaSeconds ?? context.progress?.processedSeconds)
            : context.progress?.processedSeconds;
          const processingMs = performance?.elapsedMs;
          const runtime = {
            visibility: visibility(),
            noAdvanceMs: Math.max(0, time - lastAdvance),
            lastProgressMs: Math.max(0, time - lastProgress),
            timerDelayMs: periodic ? Math.max(0, time - nextHeartbeat) : 0,
            droppedLogs: dropped,
            hardwareConcurrency: number(globalThis.navigator?.hardwareConcurrency),
            deviceMemoryGiB: number(globalThis.navigator?.deviceMemory),
          };
          const heap = globalThis.performance?.memory;
          if (heap) runtime.jsHeapBytes = number(heap.usedJSHeapSize);
          const payload = {
            id: id(),
            source: eventSource,
            event: `${eventAction}_${outcome}`,
            level: outcome === 'failed' ? 'error' : ['stalled', 'partial'].includes(outcome) ? 'warn' : 'info',
            version,
            message: nonEmptyText(message, 4096, '运行记录'),
            context: {
              ...context,
              action: eventAction,
              outcome,
              trace: traceRef.next(TRACE_STATUS[outcome]),
              clientAt: clock(),
              elapsedMs,
              browser: text(userAgent, 512),
              runtime,
              metrics: performance,
              throughput:
                processingMs > 0
                  ? {
                      realtime: processed === undefined ? undefined : processed / (processingMs / 1000),
                      fps:
                        performance.counters.videoFrames === undefined
                          ? undefined
                          : performance.counters.videoFrames / (processingMs / 1000),
                    }
                  : undefined,
              ...(error
                ? {errorName: text(error.name, 128), error: errorDetail(error), stack: text(error.stack, 8192)}
                : {}),
            },
          };
          let body = JSON.stringify(payload);
          if (new TextEncoder().encode(body).byteLength > 65536) {
            payload.context.stack = undefined;
            payload.context.truncated = true;
            payload.message = payload.message.slice(0, 1024).trim() || '运行记录';
            body = JSON.stringify(payload);
          }
          if (new TextEncoder().encode(body).byteLength <= 65536) enqueue({body, traceId, periodic});
        } catch {
          /* No recursive diagnostics or user-facing logging errors. */
        }
      }
      function complete(outcome, message, error) {
        if (finished) return;
        finished = true;
        if (timer !== undefined) cancelTimer(timer);
        publish(outcome, message, error);
      }
      publish('started', exporting ? '导出开始' : '操作开始');
      if (exporting) {
        timer = every(() => {
          if (finished) return;
          const stalled = context.stage !== 'select_destination' && now() - lastAdvance >= 30000;
          publish(stalled ? 'stalled' : 'progress', stalled ? '导出进度暂未推进' : '导出运行中', undefined, true);
          nextHeartbeat = now() + 10000;
        }, 10000);
        timer?.unref?.();
      }
      return {
        trace: traceRef,
        stage,
        observe(metrics) {
          provider = metrics;
        },
        // Facts learnt along the way; the next published event carries them.
        note(values) {
          const added = facts(values);
          if (!finished && added) context.facts = {...context.facts, ...added};
        },
        progress(value) {
          if (finished) return;
          const next = [value.progress, value.bytes, value.written, value.videoFrames, value.processedSeconds].join(
            ':',
          );
          if (next !== signature) {
            signature = next;
            lastAdvance = now();
          }
          lastProgress = now();
          if (value.metrics) latestMetrics = value.metrics;
          context.progress = {
            fraction: number(value.progress),
            bytes: number(value.bytes),
            written: number(value.written),
            estimatedBytes: number(value.estimatedBytes),
            attempt: number(value.attempt),
            downloaded: number(value.downloaded),
            count: number(value.count),
            reconnecting: number(value.reconnecting),
            videoFrames: number(value.videoFrames),
            processedSeconds: number(value.processedSeconds),
            message: text(value.message, 256),
          };
          stage(value.phase);
        },
        finish(result = {}) {
          if (finished) return;
          context.result = {
            files: number(result.files),
            writtenBytes: number(result.writtenBytes),
            mediaSeconds: number(result.mediaSeconds),
          };
          const outcome = ['canceled', 'stopped', 'partial'].includes(result.status) ? result.status : 'completed';
          const messages = {
            completed: '操作完成',
            stopped: '已停止并保存',
            partial: result.error?.message || '已保存部分内容',
            canceled: '操作已取消',
          };
          complete(outcome, messages[outcome], outcome === 'partial' ? result.error : undefined);
        },
        fail(error, signal) {
          if (signal?.aborted || error?.name === 'AbortError') complete('canceled', '操作已取消');
          else complete('failed', error?.message || String(error), error);
        },
      };
    },
  };
}
