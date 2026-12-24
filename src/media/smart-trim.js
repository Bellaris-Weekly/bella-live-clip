import {EncodedAudioPacketSource, EncodedPacketSink, EncodedVideoPacketSource} from 'mediabunny';
import {createMediaOutput} from './file-output.js';
import {encodeVideoRange, readVideoEncodingSettings} from './encoding.js';
import {createEncodeWorkerCache, ENCODE_CHUNK_SECONDS, encodeVideoRangeChunked} from './parallel-encoding.js';
import {createAvcNormalizer, MAX_BOUNDARY_DURATION_OVERFLOW, UnsupportedAvcError} from './avc-packets.js';
import {createAvcSplicer} from './avc-parameter-sets.js';
import {createProgressGate} from '../shared/progress-gate.js';

const verified = {verifyKeyPackets: true};
const EPSILON = 1e-6;

async function findIdrBefore(sink, normalizer, time, tick, signal) {
  let packet = await sink.getKeyPacket(time, verified);
  while (packet && !normalizer.isIdr(packet)) {
    signal?.throwIfAborted();
    packet = await sink.getKeyPacket(packet.timestamp - tick, verified);
  }
  return packet;
}

async function findIdrAtOrAfter(sink, normalizer, initial, time, tick, signal) {
  let packet = initial;
  while (packet && (packet.timestamp < time - tick / 2 || !normalizer.isIdr(packet))) {
    signal?.throwIfAborted();
    packet = await sink.getNextKeyPacket(packet, verified);
  }
  return packet;
}

// Recovery-point keyframes may belong to open GOPs. Only IDR frames close all
// references to the previous decoder configuration and permit a safe splice.
export async function planVideoCut(track, {start, end, normalizer, signal}) {
  const sink = new EncodedPacketSink(track),
    tick = 1 / (await track.getTimeResolution());
  const idrBefore = await findIdrBefore(sink, normalizer, start, tick, signal);
  const firstCandidate = idrBefore ?? (await sink.getFirstKeyPacket(verified));
  const first = await findIdrAtOrAfter(sink, normalizer, firstCandidate, start, tick, signal);
  const reachesEnd = end >= (await track.computeDuration()) - tick / 2;
  const last = reachesEnd ? undefined : await findIdrBefore(sink, normalizer, end, tick, signal);
  signal?.throwIfAborted();
  if (!first || first.timestamp >= end || (!reachesEnd && (!last || first.timestamp >= last.timestamp))) {
    return {headEnd: end, tailStart: end, first: null, last: null};
  }
  let headEnd = Math.max(start, first.timestamp);
  if (headEnd > start && !idrBefore) {
    // An offset track start (e.g. first keyframe at 0.023s with start=0) leaves
    // [start, first.timestamp) empty; skip head re-encoding instead of failing.
    const trackFirst = await sink.getFirstPacket(verified);
    if (trackFirst && trackFirst.timestamp >= first.timestamp - tick / 2) headEnd = start;
  }
  return {
    headEnd,
    tailStart: reachesEnd ? end : Math.min(end, last.timestamp),
    first,
    last,
  };
}

async function* videoPackets(
  track,
  {start, end, settings, normalizer, plan, signal, stats, onProcessingStart, metrics},
) {
  const boundaries = [];
  try {
    for (const [from, to] of [
      [start, plan.headEnd],
      [plan.tailStart, end],
    ]) {
      if (to <= from) {
        boundaries.push(null);
        continue;
      }
      const iterator = encodeVideoRange(track, {start: from, end: to, origin: start, settings, signal, metrics});
      const boundary = {iterator};
      boundaries.push(boundary);
      boundary.next = await iterator.next();
      // A time interval need not contain a frame (offset track starts, gaps,
      // or sub-frame boundary rounding). Decode the complete selection before
      // deciding it is empty; a boundary seek alone cannot establish that.
      if (boundary.next.done) {
        throw new UnsupportedAvcError('边界区间没有独立可编码的画面', {
          spliceFallbackPath: 'smart',
          spliceBoundary: from === start ? 'head_empty' : 'tail_empty',
          spliceRangeStart: from,
          spliceRangeEnd: to,
        });
      }
      const value = boundary.next.value;
      boundary.normalizer = createAvcNormalizer(value.decoderConfig, value.packet);
      if (!boundary.normalizer.isIdr(value.packet)) throw new UnsupportedAvcError('边界编码没有生成独立关键帧');
    }
    const encoded = boundaries.filter(Boolean);
    const splicer = plan.first
      ? createAvcSplicer(
          normalizer.decoderConfig,
          encoded.map(item => item.normalizer.decoderConfig),
        )
      : null;
    async function* encode(boundary) {
      if (!boundary) return;
      const index = encoded.indexOf(boundary);
      while (!boundary.next.done) {
        signal?.throwIfAborted();
        let packet = boundary.normalizer.normalize(boundary.next.value.packet);
        if (splicer) packet = splicer.normalize(packet, index);
        stats.encodedFrames++;
        yield {packet, decoderConfig: splicer?.decoderConfig ?? boundary.normalizer.decoderConfig};
        boundary.next = await boundary.iterator.next();
      }
    }
    // Preparing both encoders may seek to the tail; resume forward HLS
    // lookahead only once the actual interleaved packet pump starts.
    onProcessingStart();
    yield* encode(boundaries[0]);
    if (plan.first) {
      const sink = new EncodedPacketSink(track);
      const lowerBound = Math.max(plan.headEnd, plan.first.timestamp);
      const hasTailBoundary = Boolean(plan.last);
      let clampedTailPacket = null;
      for await (const packet of sink.packets(plan.first, plan.last, verified)) {
        signal?.throwIfAborted();
        if (packet.timestamp < lowerBound - EPSILON) {
          throw new UnsupportedAvcError('关键帧之间存在跨边界画面引用', {
            spliceFallbackPath: 'smart',
            spliceBoundary: 'head',
            splicePacketTs: packet.timestamp,
            splicePacketDuration: packet.duration,
            spliceHeadEnd: lowerBound,
            spliceUpperBound: plan.tailStart,
          });
        }
        if (hasTailBoundary && packet.timestamp >= plan.tailStart - EPSILON) {
          throw new UnsupportedAvcError('关键帧之间存在跨边界画面引用', {
            spliceFallbackPath: 'smart',
            spliceBoundary: 'tail_ts',
            splicePacketTs: packet.timestamp,
            splicePacketDuration: packet.duration,
            spliceHeadEnd: lowerBound,
            spliceUpperBound: plan.tailStart,
          });
        }
        if (clampedTailPacket && packet.timestamp > clampedTailPacket.timestamp) {
          throw new UnsupportedAvcError('关键帧之间存在跨边界画面引用', {
            spliceFallbackPath: 'smart',
            spliceBoundary: 'tail_duration',
            splicePacketTs: clampedTailPacket.timestamp,
            splicePacketDuration: clampedTailPacket.duration,
            spliceHeadEnd: lowerBound,
            spliceUpperBound: plan.tailStart,
            spliceOverflowMs:
              Math.round((clampedTailPacket.timestamp + clampedTailPacket.duration - plan.tailStart) * 1e6) / 1e3,
            spliceIsLastPts: false,
          });
        }
        let duration = packet.duration;
        const overflow = packet.timestamp + packet.duration - plan.tailStart;
        if (hasTailBoundary && overflow > EPSILON) {
          // Fragmented MP4 (DASH) computes durations per moof, so the last
          // presentation-order frame before `plan.last` keeps its nominal trun
          // duration and may overshoot `plan.tailStart` by 1 timescale tick.
          if (clampedTailPacket || overflow > MAX_BOUNDARY_DURATION_OVERFLOW) {
            throw new UnsupportedAvcError('关键帧之间存在跨边界画面引用', {
              spliceFallbackPath: 'smart',
              spliceBoundary: 'tail_duration',
              splicePacketTs: packet.timestamp,
              splicePacketDuration: packet.duration,
              spliceHeadEnd: lowerBound,
              spliceUpperBound: plan.tailStart,
              spliceOverflowMs: Math.round(overflow * 1e6) / 1e3,
              spliceIsLastPts: !clampedTailPacket,
            });
          }
          clampedTailPacket = packet;
          duration = Math.max(0, plan.tailStart - packet.timestamp);
        }
        stats.copiedFrames++;
        yield {
          packet: normalizer.normalize(packet).clone({timestamp: packet.timestamp - start, duration}),
          decoderConfig: splicer.decoderConfig,
        };
      }
    }
    yield* encode(boundaries[1]);
  } finally {
    await Promise.allSettled(boundaries.filter(Boolean).map(boundary => boundary.iterator.return()));
  }
}

async function* audioPackets(track, {start, end, signal}) {
  const sink = new EncodedPacketSink(track),
    decoderConfig = await track.getDecoderConfig();
  const endTime = typeof end === 'function' ? end : () => end;
  let first = (await sink.getKeyPacket(start)) ?? (await sink.getFirstKeyPacket());
  if (first && first.timestamp + first.duration <= start) first = await sink.getNextKeyPacket(first);
  // AAC overlap-add needs the preceding packet to reconstruct the first audible
  // samples. Its negative PTS is represented by the MP4 edit list, not by silence.
  if (first) first = (await sink.getKeyPacket(first.timestamp - 1 / (await track.getTimeResolution()))) ?? first;
  if (!first) return;
  for await (const packet of sink.packets(first)) {
    signal?.throwIfAborted();
    const limit = endTime();
    if (packet.timestamp >= limit) break;
    yield {
      packet: packet.clone({
        timestamp: packet.timestamp - start,
        duration: Math.min(packet.duration, limit - packet.timestamp),
      }),
      decoderConfig,
    };
  }
}

async function trackMetadata(track) {
  const [languageCode, name, disposition] = await Promise.all([
    track.getLanguageCode(),
    track.getName(),
    track.getDisposition(),
  ]);
  return {languageCode, name: name ?? undefined, disposition};
}

async function muxAvcAacSession(
  videoTrack,
  audioTracks,
  {
    fileHandle,
    signal,
    metrics,
    start,
    end,
    onProgress,
    stats,
    videoIterator,
    audioIterators = [],
    audioStart = start,
    audioEnd = end,
  },
) {
  const session = await createMediaOutput({fileHandle, signal, metrics}),
    {output} = session;
  try {
    const video = new EncodedVideoPacketSource('avc');
    output.addVideoTrack(video, {...(await trackMetadata(videoTrack)), rotation: await videoTrack.getRotation()});
    const streams = [{source: video, isVideo: true, iterator: videoIterator}];
    for (const [index, audio] of audioTracks.entries()) {
      signal?.throwIfAborted();
      const source = new EncodedAudioPacketSource('aac');
      output.addAudioTrack(source, await trackMetadata(audio));
      streams.push({
        source,
        iterator: audioIterators[index] ?? audioPackets(audio, {start: audioStart, end: audioEnd, signal}),
      });
    }
    return await muxPackets(session, streams, {start, end, signal, onProgress, stats, metrics});
  } finally {
    await session.cancel();
  }
}

async function smartTrim(tracks, {start, end, signal, onProgress, onProcessingStart, fileHandle, metrics}) {
  const videos = tracks.filter(track => track.type === 'video'),
    audios = tracks.filter(track => track.type === 'audio');
  if (
    videos.length !== 1 ||
    tracks.length !== videos.length + audios.length ||
    (await videos[0].getCodec()) !== 'avc' ||
    (await Promise.all(audios.map(track => track.getCodec()))).some(codec => codec !== 'aac')
  ) {
    throw new UnsupportedAvcError('当前音视频格式不支持安全拼接');
  }
  const track = videos[0],
    settings = await readVideoEncodingSettings(track, {signal, metrics});
  const firstPacket = await new EncodedPacketSink(track).getFirstKeyPacket(verified);
  if (!firstPacket) throw new UnsupportedAvcError('录像缺少可用关键帧');
  const normalizer = createAvcNormalizer(settings.sourceDecoderConfig, firstPacket);
  const plan = await planVideoCut(track, {start, end, normalizer, signal});
  if (plan.first && (plan.headEnd > start || plan.tailStart < end) && !settings.canSplice) {
    throw new UnsupportedAvcError('浏览器无法编码与原片相同的 H.264 规格');
  }
  const stats = {strategy: 'smart', encodedFrames: 0, copiedFrames: 0, sourceBitrate: settings.bitrate};
  onProgress(0, {...stats, message: plan.first ? '仅编码头尾，中间保留原画' : '选区较短，按原码率编码'});
  return muxAvcAacSession(track, audios, {
    fileHandle,
    signal,
    metrics,
    start,
    end,
    onProgress,
    stats,
    videoIterator: videoPackets(track, {
      start,
      end,
      settings,
      normalizer,
      plan,
      signal,
      stats,
      onProcessingStart,
      metrics,
    }),
  });
}

async function muxPackets(session, streams, {start, end, signal, onProgress, stats, metrics}) {
  const {output} = session;
  const shouldReport = createProgressGate();
  let progress = 0,
    canceling;
  const cancel = () => {
    canceling ??= output.cancel();
    void canceling.catch(() => {});
  };
  signal?.addEventListener('abort', cancel, {once: true});
  try {
    signal?.throwIfAborted();
    await output.start();
    for (const stream of streams) {
      stream.next = await stream.iterator.next();
      if (stream.next.done)
        throw new Error(stream.isVideo ? '选区内没有画面，请调整选区。' : '选区内读不到声音，已停止，以免丢失音轨。');
    }
    while (streams.some(stream => !stream.next.done)) {
      signal?.throwIfAborted();
      // One pending packet per track preserves each track's decode order while
      // keeping audio/video reads near each other in the bounded source cache.
      const stream = streams
        .filter(item => !item.next.done)
        .reduce((a, b) => (a.next.value.packet.timestamp <= b.next.value.packet.timestamp ? a : b));
      const {packet, decoderConfig} = stream.next.value;
      // Prepare one successor while the current packet is being muxed/written.
      // The iterator still owns decode order; this never queues a whole clip.
      const next = stream.iterator.next();
      void next.catch(() => {});
      const finishMux = metrics?.start('muxAdd');
      try {
        await stream.source.add(packet, {decoderConfig});
      } finally {
        finishMux?.();
      }
      progress = Math.max(
        progress,
        Math.min(0.99, (packet.timestamp + packet.duration) / ((typeof end === 'function' ? end() : end) - start)),
      );
      stats.processedSeconds = Math.max(stats.processedSeconds ?? 0, packet.timestamp + packet.duration);
      if (stream.isVideo) stats.videoFrames = (stats.videoFrames ?? 0) + 1;
      // Audio preroll may report first; expose the first video frame even if
      // the next source read stalls before the normal reporting interval.
      if (shouldReport('processing') || (stream.isVideo && stats.videoFrames === 1)) onProgress(progress, stats);
      stream.next = await next;
      if (stream.next.done) stream.source.close();
    }
    for (const stream of streams) stream.source.close();
    if (typeof end === 'function' && (!Number.isFinite(end()) || end() <= start))
      throw new Error('选区结束时间尚未确认，已停止导出。');
    const result = await session.finish();
    onProgress(1, stats);
    return result;
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    throw error;
  } finally {
    signal?.removeEventListener('abort', cancel);
    await Promise.allSettled(streams.map(stream => stream.iterator.return()));
    // Cancellation is already the outcome; its own rejection is not.
    await canceling?.catch(() => {});
  }
}

async function encodeSelection(
  tracks,
  {start, end, signal, onProgress, onProcessingStart, fileHandle, compositor, metrics},
) {
  const videos = tracks.filter(track => track.type === 'video'),
    audios = tracks.filter(track => track.type === 'audio');
  if (videos.length !== 1 || tracks.length !== videos.length + audios.length) {
    throw new Error('这段录像的音视频轨道无法识别，暂时不能导出。');
  }
  if ((await Promise.all(audios.map(track => track.getCodec()))).some(codec => codec !== 'aac')) {
    throw new Error('这段录像的音频不是 AAC，暂时不能导出。');
  }
  const track = videos[0];
  if (!(await track.canDecode())) throw new Error('当前浏览器无法解码这段录像，请更新浏览器。');
  const settings = await readVideoEncodingSettings(track, {signal, metrics});
  const cache = createEncodeWorkerCache();
  // Danmaku composition shares one canvas, so only plain re-encodes are chunked.
  const chunked =
    !compositor &&
    !cache.read(settings)?.sequential &&
    (typeof end === 'function' || end - start >= 3 * ENCODE_CHUNK_SECONDS);
  const pipeline = chunked
    ? encodeVideoRangeChunked(track, {
        start,
        end,
        settings,
        signal,
        metrics,
        cache,
        audio: audios.map(audio => audioPackets(audio, {start, end, signal})),
      })
    : {video: encodeVideoRange(track, {start, end, origin: start, signal, compositor, metrics, settings})};
  onProcessingStart();
  return muxAvcAacSession(track, audios, {
    fileHandle,
    signal,
    metrics,
    start,
    end,
    onProgress,
    stats: {strategy: 'full'},
    videoIterator: pipeline.video,
    audioIterators: pipeline.audio,
  });
}

export async function trimPrecise(
  input,
  {
    start = 0,
    end,
    signal,
    onProgress = () => {},
    onProcessingStart = () => {},
    onDiagnostic,
    fileHandle,
    compositor,
    forceFullEncode = false,
    metrics,
  } = {},
) {
  signal?.throwIfAborted();
  end ??= await input.computeDuration();
  return trimPreciseTracks(await input.getTracks(), {
    start,
    end,
    signal,
    onProgress,
    onProcessingStart,
    onDiagnostic,
    fileHandle,
    compositor,
    forceFullEncode,
    metrics,
  });
}

export async function trimPreciseTracks(
  tracks,
  {
    start = 0,
    end,
    signal,
    onProgress = () => {},
    onProcessingStart = () => {},
    onDiagnostic,
    fileHandle,
    compositor,
    forceFullEncode = false,
    metrics,
  } = {},
) {
  signal?.throwIfAborted();
  if (compositor || forceFullEncode) {
    if (compositor) onProgress(0, {strategy: 'full', message: '正在重新编码并压制弹幕'});
    return encodeSelection(tracks, {
      start,
      end,
      signal,
      onProgress,
      onProcessingStart,
      fileHandle,
      compositor,
      metrics,
    });
  }
  try {
    return await smartTrim(tracks, {start, end, signal, onProgress, onProcessingStart, fileHandle, metrics});
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    if (!(error instanceof UnsupportedAvcError)) throw error;
    onDiagnostic?.({spliceFallbackReason: error.message, ...error.diagnostic});
    onProgress(0, {strategy: 'full', message: '当前素材无法安全拼接，已改为按原码率整段编码'});
    return encodeSelection(tracks, {start, end, signal, onProgress, onProcessingStart, fileHandle, metrics});
  }
}
