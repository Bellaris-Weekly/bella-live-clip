import {Input, BlobSource, MP4, MPEG_TS, EncodedPacketSink} from 'mediabunny';
import {segmentKey, selectPlaylistRange} from './playlist.js';
import {recordingTime} from './recording-timeline.js';
import {createSegmentProbe} from './recording-download.js';
import {exportStreamingTrim} from './streaming-trim.js';
import {createTemporaryMedia, mediaStorageError} from './temporary-media.js';
import {LIVE_MISSING_RETRIES} from '../services/retry-request.js';
import {createExportMetrics} from './export-metrics.js';
import {annotate, cleanUp} from '../shared/errors.js';
import {createProgressGate} from '../shared/progress-gate.js';

const SELECTION_DOWNLOAD_CONCURRENCY = 8;

// Read the finalized MP4 track header from the same File that will be uploaded.
export async function readExportDimensions(file) {
  const input = new Input({source: new BlobSource(file), formats: [MP4]});
  try {
    const video = await input.getPrimaryVideoTrack();
    if (!video) return {};
    return {fileWidth: await video.getCodedWidth(), fileHeight: await video.getCodedHeight()};
  } finally {
    input.dispose();
  }
}

// Boundary probes use native packet times, never the HLS clock heuristic. A
// GOP may span any number of files; extend until a real random-access point is
// found, not a fixed "one extra segment" rule. Head and tail probes overlap.
async function extendPlan(group, plan, read, signal, streaming = false) {
  const first = group.segments.indexOf(plan.segments[0]);
  const last = group.segments.indexOf(plan.segments.at(-1));
  async function keys(index) {
    const segment = group.segments[index];
    const parts = group.map ? await Promise.all([read(group.map), read(segment)]) : [await read(segment)];
    const input = new Input({source: new BlobSource(new Blob(parts)), formats: [MP4, MPEG_TS]});
    try {
      const track = await input.getPrimaryVideoTrack();
      if (!track) throw new Error('录像没有可读取的画面。');
      const origin = await input.getFirstTimestamp(),
        result = [];
      for await (const packet of new EncodedPacketSink(track).packets()) {
        signal?.throwIfAborted();
        if (((await track.determinePacketType(packet)) ?? packet.type) === 'key')
          result.push(packet.timestamp - origin);
      }
      return result;
    } finally {
      input.dispose();
    }
  }
  async function findFrom() {
    let from = first;
    while (from > 0) {
      const times = await keys(from);
      if (times.some(time => time <= (from === first ? plan.start : Infinity))) break;
      from--;
    }
    return from;
  }
  if (streaming) return {segments: group.segments.slice(await findFrom()), map: group.map};
  const lastStart = plan.segments.slice(0, -1).reduce((sum, segment) => sum + segment.duration, 0);
  async function findTo() {
    let to = last;
    while (to < group.segments.length - 1) {
      const times = await keys(to);
      if (times.some(time => time >= (to === last ? plan.end - lastStart : -Infinity))) break;
      to++;
    }
    return to;
  }
  const [from, to] = await Promise.all([findFrom(), findTo()]);
  return {segments: group.segments.slice(from, to + 1), map: group.map};
}

// Translate within the selected segment, retaining native time between files.
// At an exact manifest boundary use the actual end, including duration drift.
function selectionTime(plan, entries, point, endBoundary) {
  let cursor = 0;
  for (const segment of plan.segments) {
    const next = cursor + segment.duration;
    if (point < next || (endBoundary && point <= next + 1e-6)) {
      const entry = entries.get(segmentKey(segment));
      if (!entry) {
        // An undecodable prefix was skipped. The first retained media starts at
        // zero; this follows the same contract as full-recording export.
        return 0;
      }
      if (endBoundary && Math.abs(point - next) <= 1e-6) return entry.end;
      return recordingTime(Math.min(entry.end, entry.start + point - cursor));
    }
    cursor = next;
  }
  return entries.get(segmentKey(plan.segments.at(-1)))?.end ?? 0;
}

// All modes reuse the recording packet timeline and stream directly into the
// final MP4 without staging full clips in OPFS temporary storage.
export async function exportSelection(
  api,
  record,
  groups,
  selection,
  {
    signal,
    danmaku,
    onProgress = () => {},
    onSaved = () => {},
    onDiagnostic,
    createFile,
    createTemporary = createTemporaryMedia,
    metrics = createExportMetrics(),
    maxFiles = Infinity,
  } = {},
) {
  signal?.throwIfAborted();
  const parsed = {
    groups: groups
      .filter(group => selection.start < group.streamEnd - record.start)
      .map(group => ({...group, offset: group.start - record.start})),
  };
  let plans = parsed.groups.flatMap(group =>
    selectPlaylistRange({groups: [group]}, selection.start, selection.end).map(plan => ({...plan, group})),
  );
  // A selection edge a hair past a stream break must not need its own file.
  if (plans.length > maxFiles) plans = plans.filter(plan => plan.end - plan.start >= 0.1);
  if (!plans.length) throw new Error('选区中没有可用录像，请调整起止位置。');
  // Each plan is its own file. With fewer destinations than plans, later parts
  // would overwrite earlier ones, so refuse before downloading anything.
  if (plans.length > maxFiles) {
    throw annotate(new Error('选区跨越了录像中途的断流位置，需要保存为多个文件。请缩小选区，在断流处两侧分别导出。'), {
      operation: 'selectPlans',
      plans: plans.length,
    });
  }
  const missingRetries = record.live ? LIVE_MISSING_RETRIES : 0;
  const outputs = [],
    downloaded = new Set();
  let metricsAt = -Infinity,
    metricSnapshot;
  const totalDuration = plans.reduce((sum, plan) => sum + plan.end - plan.start, 0);
  let completedDuration = 0;
  const resources = new Set(
    plans.flatMap(plan => (plan.map ? [plan.map, ...plan.segments] : plan.segments)).map(segmentKey),
  );
  let bytes = 0,
    progress = 0,
    processing = 0,
    reconnecting = 0,
    attempt = 0,
    message,
    videoFrames = 0,
    processedSeconds = 0;
  const shouldReport = createProgressGate();
  let reportedProcessing = false,
    reportedVideo = false;
  function report(phase = 'preparing') {
    const force =
      phase === 'complete' || (!reportedProcessing && processing > 0) || (!reportedVideo && videoFrames > 0);
    if (!shouldReport(phase, message, reconnecting, attempt, force)) return;
    reportedProcessing ||= processing > 0;
    reportedVideo ||= videoFrames > 0;
    if (metrics && (phase === 'complete' || performance.now() - metricsAt >= 1000)) {
      metricSnapshot = metrics.snapshot();
      metricsAt = performance.now();
    }
    onProgress({
      progress,
      processing,
      bytes,
      downloaded: downloaded.size,
      count: resources.size,
      phase,
      reconnecting,
      attempt,
      message,
      videoFrames,
      processedSeconds,
      ...(metrics ? {metrics: metricSnapshot} : {}),
    });
  }
  report();
  const exportSignal = signal;
  for (const [index, plan] of plans.entries()) {
    const planController = new AbortController();
    const abortPlan = () => planController.abort(exportSignal.reason);
    exportSignal?.addEventListener('abort', abortPlan, {once: true});
    if (exportSignal?.aborted) abortPlan();
    const signal = planController.signal;
    let destination,
      preparedComments,
      preparedEmoteCatalog,
      preparedBlacklist,
      failure,
      saved = false;
    const entries = new Map();
    const {group} = plan,
      weight = plan.end - plan.start;
    const recordSegmentRead = (size, key) => {
      bytes += size;
      resources.add(key);
      downloaded.add(key);
    };
    const probe = createSegmentProbe(api, {
      signal,
      missingRetries,
      metrics,
      pinnedKey: group.map && segmentKey(group.map),
      onRead(size, key) {
        recordSegmentRead(size, key);
        report();
      },
      onRetry(state) {
        reconnecting = state ? 1 : 0;
        attempt = state?.attempt ?? 0;
        report();
      },
    });
    try {
      if (danmaku) {
        const [{prepareComments}, {loadEmoteCatalog}, {coerceDanmakuBlacklist, loadDanmakuBlacklist}] =
          await Promise.all([
            import('../danmaku/archive.js'),
            import('../danmaku/emotes.js'),
            import('../danmaku/blacklist.js'),
          ]);
        const finishArchive = metrics.start('archiveSetup');
        preparedComments = prepareComments(record, {signal}).finally(finishArchive);
        preparedBlacklist = danmaku.blacklist
          ? Promise.resolve(coerceDanmakuBlacklist(danmaku.blacklist))
          : loadDanmakuBlacklist({signal, cache: danmaku.blacklistCache});
        void preparedBlacklist.catch(() => {});
        const finishCatalog = metrics.start('emoteCatalog');
        const controller = new AbortController();
        preparedEmoteCatalog = {
          controller,
          promise: loadEmoteCatalog(record.room, {signal: AbortSignal.any([signal, controller.signal])}).finally(
            finishCatalog,
          ),
        };
        // A speculative catalog failure is retried on demand by the compositor.
        void preparedEmoteCatalog.promise.catch(() => {});
        // A failed archive must also stop the concurrent media download.
        void preparedComments.catch(error => planController.abort(error));
      }
      signal?.throwIfAborted();
      let origin;
      if (danmaku) {
        message = '正在对齐弹幕';
        report();
        const finishOrigin = metrics?.start('originProbe');
        try {
          const {probeGroupClock} = await import('./mp4-index.js');
          const {streamOrigin} = await import('../danmaku/clock.js');
          ({origin} = await probeGroupClock(group, probe.read, signal));
          // Prefer the archive's measured stream clock; the start-time estimate
          // (whole seconds, about ±3 s) only selects the epoch, else it is the fallback.
          const [{streamClock}, {metadata}] = await Promise.all([import('../danmaku/parquet.js'), preparedComments]);
          const measured = streamOrigin(streamClock(metadata), origin);
          metrics?.gauge('streamClock', measured === null ? 0 : 1);
          if (measured !== null) {
            metrics?.gauge('originEstimateErrorMs', Math.abs(origin - measured) * 1000);
            origin = measured;
          }
        } finally {
          finishOrigin?.();
        }
      }
      message = '正在整理录像';
      const finishExtend = metrics?.start('planExtend');
      let expanded;
      try {
        expanded = await extendPlan(group, plan, probe.read, signal, Boolean(danmaku));
      } finally {
        finishExtend?.();
      }
      if (!danmaku) for (const segment of expanded.segments) resources.add(segmentKey(segment));
      if (danmaku) {
        destination = await createFile({
          start: plan.offset + plan.start,
          end: plan.offset + plan.end,
          index,
          count: plans.length,
        });
        const {exportStreamingDanmaku} = await import('./streaming-export.js');
        const result = await exportStreamingDanmaku(api, record, expanded, plan, {
          origin,
          adjustment: danmaku.adjustment ?? 0,
          blacklist: await preparedBlacklist,
          preparedComments,
          preparedEmoteCatalog,
          createTemporary,
          fileHandle: destination.handle,
          metrics,
          prefetched: probe.cache,
          onRead: recordSegmentRead,
          signal,
          abort: error => planController.abort(error),
          onSegment: entry => entries.set(segmentKey(entry.segment), entry),
          selectionStart: () => Math.max(0, selectionTime(plan, entries, plan.start, false)),
          selectionEnd: () => selectionTime(plan, entries, plan.end, true),
          onDownload(state) {
            reconnecting = state.reconnecting;
            attempt = state.attempt;
            report(processing ? 'processing' : 'preparing');
          },
          onProgress(value, detail) {
            message = detail?.message ?? '正在重新编码并压制弹幕';
            videoFrames = detail?.videoFrames ?? videoFrames;
            processedSeconds = detail?.processedSeconds ?? processedSeconds;
            if (value !== 1) value = Math.min(0.99, processedSeconds / weight);
            processing = Math.max(processing, (completedDuration + weight * value) / totalDuration);
            progress = Math.min(0.99, processing);
            report('processing');
          },
        });
        saved = true;
        const output = {
          ...result,
          metrics: metrics.snapshot(),
          name: destination.name,
          start: plan.offset + plan.start,
          end: plan.offset + plan.end,
        };
        outputs.push(output);
        completedDuration += weight;
        onSaved(output);
        continue;
      }
      const result = await exportStreamingTrim(api, expanded, plan, {
        signal,
        concurrency: SELECTION_DOWNLOAD_CONCURRENCY,
        missingRetries,
        metrics,
        prefetched: probe.cache,
        onDiagnostic,
        createFile: async () => {
          destination ??= await createFile({
            start: plan.offset + plan.start,
            end: plan.offset + plan.end,
            index,
            count: plans.length,
          });
          return destination;
        },
        onRead: recordSegmentRead,
        onSegment: entry => entries.set(segmentKey(entry.segment), entry),
        selectionStart: () => Math.max(0, selectionTime(plan, entries, plan.start, false)),
        selectionEnd: () => selectionTime(plan, entries, plan.end, true),
        onDownload(state) {
          reconnecting = state.reconnecting;
          attempt = state.attempt;
          report(processing ? 'processing' : 'preparing');
        },
        onProgress(value, detail) {
          if (detail?.message) message = detail.message;
          videoFrames = detail?.videoFrames ?? videoFrames;
          processedSeconds = detail?.processedSeconds ?? processedSeconds;
          processing = Math.max(processing, (completedDuration + weight * value) / totalDuration);
          progress = Math.max(progress, Math.min(0.99, processing));
          report('processing');
        },
      });
      saved = true;
      const output = {...result, name: destination.name, start: plan.offset + plan.start, end: plan.offset + plan.end};
      outputs.push(output);
      completedDuration += weight;
      onSaved(output);
    } catch (error) {
      failure = signal?.aborted ? signal.reason : mediaStorageError(error);
      throw failure;
    } finally {
      exportSignal?.removeEventListener('abort', abortPlan);
      planController.abort();
      probe.cache.clear();
      await cleanUp(
        failure,
        () => preparedComments?.catch(() => {}),
        () => preparedEmoteCatalog?.promise.catch(() => {}),
        () => preparedBlacklist?.catch(() => {}),
        () => (destination && !saved ? destination.remove() : undefined),
      );
    }
  }
  progress = processing = 1;
  message = '已保存';
  report('complete');
  return outputs;
}
