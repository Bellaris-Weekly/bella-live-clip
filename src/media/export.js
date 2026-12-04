import {measureMediaRequest} from '../shared/media-metrics.js';
import {Input, BlobSource, MP4, MPEG_TS, EncodedPacketSink, Conversion} from 'mediabunny';
import {segmentKey, selectPlaylistRange} from './playlist.js';
import {trimPrecise} from './smart-trim.js';
import {recordingTime} from './recording-timeline.js';
import {saveRecording} from './recording.js';
import {createMediaOutput} from './file-output.js';
import {createTemporaryMedia, mediaStorageError} from './temporary-media.js';
import {requestWithRetry, LIVE_MISSING_RETRIES} from '../services/retry-request.js';
import {createExportMetrics} from './export-metrics.js';
import {annotate, cleanUp, storageStep} from '../shared/errors.js';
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

// The caller owns the Input so HLS and Blob inputs use the same conversion path.
export async function convertInput(
  input,
  {
    start,
    end,
    precise = false,
    compositor,
    signal,
    onProgress = () => {},
    onProcessingStart = () => {},
    fileHandle,
    metrics,
  } = {},
) {
  signal?.throwIfAborted();
  if (precise || compositor)
    return trimPrecise(input, {start, end, signal, onProgress, onProcessingStart, fileHandle, compositor, metrics});
  const session = await createMediaOutput({fileHandle, signal, metrics}),
    {output} = session;
  let conversion, canceling, failure;
  const cancel = () => {
    if (conversion) canceling = conversion.cancel();
  };
  signal?.addEventListener('abort', cancel, {once: true});
  try {
    const options = {input, output, copy: {mode: 'forced'}, showWarnings: false};
    if (start !== undefined || end !== undefined) options.trim = {start, end};
    conversion = await Conversion.init(options);
    signal?.throwIfAborted();
    if (!conversion.isValid || conversion.discardedTracks.length) {
      throw new Error('这段录像无法保存为 MP4，已停止，以免丢失声音或画面。');
    }
    conversion.onProgress = onProgress;
    onProcessingStart();
    await conversion.execute();
    signal?.throwIfAborted();
    return await session.finish();
  } catch (error) {
    failure = signal?.aborted ? signal.reason : error;
    throw failure;
  } finally {
    signal?.removeEventListener('abort', cancel);
    await cleanUp(
      failure,
      () => canceling,
      () => session.cancel(failure),
    );
  }
}

// Boundary probes use native packet times, never the HLS clock heuristic. A
// GOP may span any number of files; extend until a real random-access point is
// found, not a fixed "one extra segment" rule. Only boundary files are cached.
async function extendPlan(group, plan, read, signal, streaming = false) {
  const first = group.segments.indexOf(plan.segments[0]);
  const last = group.segments.indexOf(plan.segments.at(-1));
  let from = first,
    to = last;
  async function keys(index) {
    const segment = group.segments[index],
      parts = group.map ? [await read(group.map), await read(segment)] : [await read(segment)];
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
  while (from > 0) {
    const times = await keys(from);
    if (times.some(time => time <= (from === first ? plan.start : Infinity))) break;
    from--;
  }
  // A streaming export discovers its tail as packets arrive. Only the head's
  // decode dependency is a prerequisite for starting the pipeline.
  if (streaming) return {segments: group.segments.slice(from), map: group.map};
  const lastStart = plan.segments.slice(0, -1).reduce((sum, segment) => sum + segment.duration, 0);
  while (to < group.segments.length - 1) {
    const times = await keys(to);
    if (times.some(time => time >= (to === last ? plan.end - lastStart : -Infinity))) break;
    to++;
  }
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

// All modes reuse the recording packet timeline. Copy/precise cuts use a
// seekable temporary MP4; danmaku feeds a bounded intermediate stream straight
// into the decoder, compositor and final MP4 writer.
export async function exportSelection(
  api,
  record,
  groups,
  selection,
  {
    signal,
    precise = false,
    danmaku,
    onProgress = () => {},
    onSaved = () => {},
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
  const mediaApi = {request: measureMediaRequest(api, metrics)};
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
    let temporary,
      input,
      destination,
      preparedComments,
      preparedEmoteCatalog,
      preparedBlacklist,
      failure,
      saved = false;
    const entries = new Map(),
      cache = new Map();
    const {group} = plan,
      weight = plan.end - plan.start;
    async function read(segment) {
      const key = segmentKey(segment);
      if (cache.has(key)) return cache.get(key);
      resources.add(key);
      const response = await requestWithRetry(
        mediaApi,
        segment.url,
        {type: 'arraybuffer', range: segment.range, signal},
        {
          missingRetries,
          onRetry(state) {
            reconnecting = state ? 1 : 0;
            attempt = state?.attempt ?? 0;
            report();
          },
        },
      );
      signal?.throwIfAborted();
      const data = new Uint8Array(response.data);
      bytes += data.byteLength;
      metrics?.add('downloadedBytes', data.byteLength);
      downloaded.add(key);
      report();
      cache.set(key, data);
      // Map plus the two boundary probes. Long undecodable prefixes cannot
      // accumulate the whole selection in memory.
      for (const old of cache.keys()) {
        if (cache.size <= 3) break;
        if (old !== (group.map && segmentKey(group.map))) cache.delete(old);
      }
      return data;
    }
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
      if (!danmaku) temporary = await createTemporary({signal});
      signal?.throwIfAborted();
      let origin;
      if (danmaku) {
        message = '正在对齐弹幕';
        report();
        const finishOrigin = metrics?.start('originProbe');
        try {
          const {partOrigin, firstVideoDecodeTime} = await import('./replay-clock.js');
          const {streamOrigin} = await import('../danmaku/clock.js');
          const [first, init] = await Promise.all([
            read(group.firstSegment),
            group.firstMap ? read(group.firstMap) : null,
          ]);
          const probe = new Input({source: new BlobSource(new Blob(init ? [init, first] : [first])), formats: [MP4]});
          try {
            const track = await probe.getPrimaryVideoTrack();
            if (!track) throw new Error('首分片没有视频轨，无法对齐弹幕。');
            origin = partOrigin(group.part, firstVideoDecodeTime(first, track.id, await track.getTimeResolution()));
          } finally {
            probe.dispose();
          }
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
        expanded = await extendPlan(group, plan, read, signal, Boolean(danmaku));
      } finally {
        finishExtend?.();
      }
      if (!danmaku) for (const segment of expanded.segments) resources.add(segmentKey(segment));
      const savingApi = {
        async request(url, options) {
          const key = segmentKey({url, range: options.range});
          resources.add(key);
          let data = cache.get(key);
          if (data) {
            cache.delete(key);
            return {data};
          }
          const response = await mediaApi.request(url, options);
          bytes += response.data.byteLength;
          metrics?.add('downloadedBytes', response.data.byteLength);
          downloaded.add(key);
          return response;
        },
      };
      if (danmaku) {
        destination = await createFile({
          start: plan.offset + plan.start,
          end: plan.offset + plan.end,
          index,
          count: plans.length,
        });
        const {exportStreamingDanmaku} = await import('./streaming-export.js');
        const result = await exportStreamingDanmaku(savingApi, record, expanded, plan, {
          origin,
          adjustment: danmaku.adjustment,
          blacklist: await preparedBlacklist,
          preparedComments,
          preparedEmoteCatalog,
          createTemporary,
          fileHandle: destination.handle,
          metrics,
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
      const finishMedia = metrics?.start('mediaPrepare');
      metrics?.gauge('downloadConcurrency', SELECTION_DOWNLOAD_CONCURRENCY);
      try {
        await saveRecording(savingApi, [expanded], temporary.handle, {
          signal,
          concurrency: SELECTION_DOWNLOAD_CONCURRENCY,
          storageTarget: 'temporary',
          missingRetries,
          onSegment(entry) {
            entries.set(segmentKey(entry.segment), entry);
          },
          onProgress(state) {
            reconnecting = state.reconnecting;
            attempt = state.attempt;
            processing = Math.max(processing, (completedDuration + weight * 0.65 * state.progress) / totalDuration);
            progress = Math.max(progress, Math.min(0.99, processing));
            report();
          },
        });
      } finally {
        finishMedia?.();
      }
      cache.clear();
      signal?.throwIfAborted();
      const file = await storageStep('getFile', 'temporary', () => temporary.handle.getFile());
      input = new Input({source: new BlobSource(file), formats: [MP4]});
      const duration = await input.computeDuration();
      const start = Math.max(0, selectionTime(plan, entries, plan.start, false));
      const end = Math.min(duration, selectionTime(plan, entries, plan.end, true));
      if (end <= start) throw new Error('选区内没有可导出的音视频，请调整起止位置。');
      destination = await createFile({
        start: plan.offset + plan.start,
        end: plan.offset + plan.end,
        index,
        count: plans.length,
      });
      signal?.throwIfAborted();
      message = '正在裁剪';
      const result = await convertInput(input, {
        start,
        end,
        precise,
        signal,
        metrics,
        fileHandle: destination.handle,
        onProgress(value, detail) {
          if (detail?.message) message = detail.message;
          videoFrames = detail?.videoFrames ?? videoFrames;
          processedSeconds = detail?.processedSeconds ?? processedSeconds;
          processing = Math.max(processing, (completedDuration + weight * (0.65 + 0.35 * value)) / totalDuration);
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
      cache.clear();
      // A leftover temporary file is removed by a later export after a day.
      await cleanUp(
        failure,
        () => preparedComments?.catch(() => {}),
        () => preparedEmoteCatalog?.promise.catch(() => {}),
        () => preparedBlacklist?.catch(() => {}),
        () => input?.dispose(),
        () => (destination && !saved ? destination.remove() : undefined),
        () => temporary?.remove(),
      );
    }
  }
  progress = processing = 1;
  message = '已保存';
  report('complete');
  return outputs;
}
