import {raceAbort} from '../shared/abortable-wait.js';

// Kept in step with bellaris-studio frontend/src/lib/uploadRoute.ts.
const CONNECT_TIMEOUT_MS = 1500;
const UPLOAD_TIMEOUT_MS = 1500;
const PROBE_BYTES = 256 * 1024;
const MAX_PROBE_LINES = 3;
async function probe(transport, request, timeout, signal) {
  const controller = new AbortController();
  const probeSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
  const timer = setTimeout(() => controller.abort(), timeout);
  const started = performance.now();
  try {
    const response = await raceAbort(transport.request({...request, signal: probeSignal}), probeSignal);
    if (response?.status !== 200) throw new Error('上传线路不可用');
    return Math.max(0.01, performance.now() - started);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
async function pickLine(lines, transport, signal) {
  if (signal?.aborted) return null;
  const candidates = Object.entries(lines).filter(([, host]) => /^[a-z0-9.-]+\.bilivideo\.com$/i.test(host));
  const reachable = await Promise.all(
    candidates.map(async ([line, host]) => {
      try {
        const cost = await probe(transport, {method: 'GET', url: `https://${host}/OK`}, CONNECT_TIMEOUT_MS, signal);
        return {line, host, cost};
      } catch {
        return null;
      }
    }),
  );
  const ranked = reachable.filter(row => row !== null).sort((a, b) => a.cost - b.cost);
  if (signal?.aborted || !ranked.length) return null;
  if (ranked.length === 1) return ranked[0].line;
  const body = new Blob([new Uint8Array(PROBE_BYTES)], {type: 'application/octet-stream'});
  let best = null;
  for (const candidate of ranked.slice(0, MAX_PROBE_LINES)) {
    if (signal?.aborted) return null;
    try {
      const cost = await probe(
        transport,
        {
          method: 'POST',
          url: `https://${candidate.host}/OK`,
          body,
          headers: {'Content-Type': 'application/octet-stream'},
        },
        UPLOAD_TIMEOUT_MS,
        signal,
      );
      if (!best || cost < best.cost) best = {line: candidate.line, cost};
    } catch {
      /* Keep reachable nodes as a fallback when POST is unsupported. */
    }
  }
  return signal?.aborted ? null : (best?.line ?? ranked[0].line);
}
export {pickLine};
