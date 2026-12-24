import {
  BufferSource,
  BufferTarget,
  EncodedAudioPacketSource,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  Input,
  MP4,
  MPEG_TS,
  Mp4OutputFormat,
  Output,
} from 'mediabunny';
import {createAvcNormalizer, MAX_BOUNDARY_DURATION_OVERFLOW, sameBytes, UnsupportedAvcError} from './avc-packets.js';
import {createAvcSplicer} from './avc-parameter-sets.js';
import {encodeVideoRange, readVideoEncodingSettings} from './encoding.js';
import {createMediaOutput} from './file-output.js';
import {segmentKey} from './playlist.js';
import {saveRecording} from './recording.js';
import {createRecordingDownload, RECORDING_DOWNLOAD_CONCURRENCY} from './recording-download.js';
import {RecordingTimeline, recordingTime} from './recording-timeline.js';
import {trimPrecise} from './smart-trim.js';
import {createStreamingMedia} from './streaming-media.js';
import {mediaStorageError} from './temporary-media.js';
import {deferred} from '../shared/deferred.js';
import {cleanUp} from '../shared/errors.js';
import {createProgressGate} from '../shared/progress-gate.js';

const STREAMING_FULL_ENCODE_CONCURRENCY = 4;
const EPSILON = 1e-6;

async function readTrackMetadata(track) {
  const [languageCode, name, disposition] = await Promise.all([
    track.getLanguageCode(),
    track.getName(),
    track.getDisposition(),
  ]);
  return {languageCode, name: name ?? undefined, disposition};
}

// Pack a small boundary window (a few seconds of packets) into an in-memory MP4
// so VideoSampleSink / VideoDecoder can decode it without touching OPFS.
async function buildMemoryInput(videoTrackInfo, videoPackets, audioTrackInfos = [], audioPacketsMap = new Map()) {
  const baseTime = videoPackets.reduce((min, packet) => Math.min(min, packet.timestamp), Infinity);
  const output = new Output({format: new Mp4OutputFormat({fastStart: false}), target: new BufferTarget()});
  const video = new EncodedVideoPacketSource(videoTrackInfo.codec);
  output.addVideoTrack(video, {...videoTrackInfo.metadata, rotation: videoTrackInfo.rotation});
  const audioSources = [];
  for (const info of audioTrackInfos) {
    const packets = audioPacketsMap.get(info.key) ?? [];
    if (!packets.length) continue;
    const source = new EncodedAudioPacketSource(info.codec);
    output.addAudioTrack(source, info.metadata);
    audioSources.push({source, info, packets});
  }
  await output.start();
  for (const packet of videoPackets) {
    await video.add(packet.clone({timestamp: recordingTime(packet.timestamp - baseTime)}), {
      decoderConfig: videoTrackInfo.decoderConfig,
    });
  }
  video.close();
  for (const {source, info, packets} of audioSources) {
    for (const packet of packets) {
      const shifted = recordingTime(packet.timestamp - baseTime);
      if (shifted < 0) continue;
      await source.add(packet.clone({timestamp: shifted}), {decoderConfig: info.decoderConfig});
    }
    source.close();
  }
  await output.finalize();
  return {
    baseTime,
    input: new Input({source: new BufferSource(output.target.buffer), formats: [MP4]}),
  };
}

// Inspect a prefetched tail fragment to see whether every video packet is already
// a keyframe (in which case no tail re-encode is needed regardless of cut point).
async function hasNonKeyFrames(mapData, segmentData, signal) {
  if (!segmentData) return true;
  const data = mapData ? new Uint8Array(mapData.byteLength + segmentData.byteLength) : segmentData;
  if (mapData) {
    data.set(mapData);
    data.set(segmentData, mapData.byteLength);
  }
  const input = new Input({source: new BufferSource(data), formats: [MP4, MPEG_TS]});
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track) return true;
    for await (const packet of new EncodedPacketSink(track).packets()) {
      signal?.throwIfAborted();
      if (((await track.determinePacketType(packet)) ?? packet.type) !== 'key') return true;
    }
    return false;
  } finally {
    input.dispose();
  }
}

async function encodeBoundaryRange(videoTrackInfo, sourcePackets, {from, to, settings, signal, metrics}) {
  const {baseTime, input} = await buildMemoryInput(videoTrackInfo, sourcePackets);
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track) throw new UnsupportedAvcError('边界区间没有独立可编码的画面');
    const resolvedSettings = settings ?? (await readVideoEncodingSettings(track, {signal, metrics}));
    if (!resolvedSettings.canSplice) {
      throw new UnsupportedAvcError('浏览器无法编码与原片相同的 H.264 规格');
    }
    const packets = [];
    let decoderConfig = null;
    for await (const item of encodeVideoRange(track, {
      start: Math.max(0, from - baseTime),
      end: Math.max(0, to - baseTime),
      origin: Math.max(0, from - baseTime),
      settings: resolvedSettings,
      signal,
      metrics,
    })) {
      decoderConfig ??= item.decoderConfig;
      packets.push(item.packet);
    }
    if (!packets.length || !decoderConfig) throw new UnsupportedAvcError('边界区间没有独立可编码的画面');
    const normalizer = createAvcNormalizer(decoderConfig, packets[0]);
    if (!normalizer.isIdr(packets[0])) throw new UnsupportedAvcError('边界编码没有生成独立关键帧');
    return {settings: resolvedSettings, normalizer, packets};
  } finally {
    input.dispose();
  }
}

async function probeEncoderConfig(videoTrackInfo, sourcePackets, {signal, metrics}) {
  const {input} = await buildMemoryInput(videoTrackInfo, sourcePackets);
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track) throw new UnsupportedAvcError('录像缺少可用画面轨道');
    const settings = await readVideoEncodingSettings(track, {signal, metrics});
    if (!settings.canSplice) {
      throw new UnsupportedAvcError('浏览器无法编码与原片相同的 H.264 规格');
    }
    const duration = await track.computeDuration();
    const iterator = encodeVideoRange(track, {
      start: 0,
      end: Math.min(duration, 0.25),
      origin: 0,
      settings,
      signal,
      metrics,
    });
    try {
      const first = await iterator.next();
      if (first.done || !first.value?.decoderConfig) throw new UnsupportedAvcError('边界区间没有独立可编码的画面');
      const normalizer = createAvcNormalizer(first.value.decoderConfig, first.value.packet);
      if (!normalizer.isIdr(first.value.packet)) throw new UnsupportedAvcError('边界编码没有生成独立关键帧');
      return {settings, normalizer};
    } finally {
      await iterator.return();
    }
  } finally {
    input.dispose();
  }
}

function splitGops(packets, normalizer) {
  const gops = [];
  let current = null;
  for (const packet of packets) {
    if (normalizer.isIdr(packet)) {
      if (current) gops.push(current);
      current = {start: packet.timestamp, packets: [packet]};
    } else if (current) {
      current.packets.push(packet);
    }
  }
  if (current) gops.push(current);
  return gops;
}

// Fallback when smart splicing is impossible: reuse the bounded 64 MiB memory
// stream pipe for full re-encoding so local exports still use zero OPFS space.
async function fallbackStreamingFullEncode(
  api,
  expanded,
  plan,
  {
    destination,
    missingRetries,
    metrics,
    signal,
    onRead,
    onSegment,
    selectionStart,
    selectionEnd,
    onDownload,
    onProgress,
  },
) {
  const producerController = new AbortController();
  const ready = deferred();
  const cancel = () => {
    producerController.abort(signal.reason);
    ready.reject(signal.reason);
  };
  signal?.addEventListener('abort', cancel, {once: true});
  if (signal?.aborted) cancel();
  const media = createStreamingMedia({
    metrics,
    signal: producerController.signal,
    onCancel: () => producerController.abort(),
  });
  const firstIndex = expanded.segments.indexOf(plan.segments[0]);
  const lastIndex = expanded.segments.indexOf(plan.segments.at(-1));
  let downloadLimit = lastIndex + 1;
  let producer,
    start,
    end = Infinity,
    failure,
    stopping = false;
  try {
    producer = saveRecording(api, [expanded], media.handle, {
      signal: producerController.signal,
      fragmented: true,
      storageTarget: 'stream',
      missingRetries,
      concurrency: STREAMING_FULL_ENCODE_CONCURRENCY,
      downloadLimit: () => downloadLimit,
      metrics,
      onRead,
      onSegment(entry, tracks) {
        onSegment(entry);
        const index = expanded.segments.indexOf(entry.segment);
        if (start === undefined && index >= firstIndex) {
          start = selectionStart();
          ready.resolve(start);
        }
        if (index >= lastIndex) {
          end = selectionEnd();
          const boundary = tracks.some(
            track =>
              track.key.startsWith('video:') &&
              track.packets.some(
                packet => packet.type === 'key' && recordingTime(packet.timestamp + entry.sourceOffset) >= end,
              ),
          );
          downloadLimit = Math.min(expanded.segments.length, index + (boundary ? 1 : 2));
        }
      },
      onProgress: onDownload,
    });
    void producer
      .then(result => {
        start ??= selectionStart();
        end = Math.min(result.duration, selectionEnd());
        ready.resolve(start);
      })
      .catch(error => {
        failure = error;
        ready.reject(error);
        media.fail(error);
      });
    start = await ready.promise;
    const result = await trimPrecise(media.input, {
      start,
      end: () => {
        if (failure) throw failure;
        return end;
      },
      forceFullEncode: true,
      metrics,
      signal,
      fileHandle: destination.handle,
      onProgress,
    });
    if (failure) throw failure;
    if (!Number.isFinite(end) || end <= start) throw new Error('选区结束时间尚未确认，已停止导出。');
    return result;
  } finally {
    signal?.removeEventListener('abort', cancel);
    stopping = true;
    producerController.abort();
    await cleanUp(
      failure,
      () => media.close(),
      () => (stopping ? producer?.catch(() => {}) : undefined),
    );
  }
}

// Stream HLS fragments directly into the final MP4 with zero OPFS temporary files:
// head/tail boundaries are re-encoded in memory (a few MiB), while the middle
// 99% is copied packet-by-packet one closed GOP at a time.
export async function exportStreamingTrim(
  api,
  expanded,
  plan,
  {
    signal,
    missingRetries = 0,
    concurrency = RECORDING_DOWNLOAD_CONCURRENCY,
    metrics,
    prefetched,
    createFile,
    onRead = () => {},
    onSegment = () => {},
    selectionStart,
    selectionEnd,
    onProgress = () => {},
    onDownload = () => {},
    onDiagnostic,
  },
) {
  signal?.throwIfAborted();
  let destination = null;
  const openDestination = async () => {
    destination ??= await createFile();
    signal?.throwIfAborted();
    return destination;
  };
  const runSmartStream = async () => {
    const firstIndex = expanded.segments.indexOf(plan.segments[0]);
    const lastIndex = expanded.segments.indexOf(plan.segments.at(-1));
    const planDuration = plan.segments.reduce((sum, segment) => sum + segment.duration, 0);
    const tailReachesGroupEnd = lastIndex === expanded.segments.length - 1 && plan.end >= planDuration - EPSILON;
    const prefetchedMap = expanded.map ? prefetched?.get(segmentKey(expanded.map)) : null;
    const prefetchedTail = prefetched?.get(segmentKey(expanded.segments[lastIndex]));
    const tailMayNeedEncode = !tailReachesGroupEnd && (await hasNonKeyFrames(prefetchedMap, prefetchedTail, signal));

    const download = createRecordingDownload(api, [expanded], {
      signal,
      concurrency,
      metrics,
      prefetched,
      missingRetries,
      onRead,
      onRetry: state => onDownload({reconnecting: state.count, attempt: state.attempt}),
    });
    const timeline = new RecordingTimeline();
    const trackInfos = new Map();
    let videoInfo = null;
    const audioInfos = [];
    let sourceNormalizer = null;
    let mapData = null;
    let session = null;
    let videoSource = null;
    const audioSources = new Map();
    let splicer = null;
    let encoderSettings = null;
    let encoderDescription = null;
    let outputVideoConfig = null;
    let start = null;
    let headEnd = null;
    let startedOutput = false;
    let headVideoPackets = [];
    let pendingGop = [];
    const audioQueues = new Map();
    const audioPreroll = new Map();
    const shouldReport = createProgressGate();
    const stats = {
      strategy: 'smart',
      encodedFrames: 0,
      copiedFrames: 0,
      videoFrames: 0,
      processedSeconds: 0,
    };
    const totalWeight = Math.max(EPSILON, plan.end - plan.start);
    let currentInput = null;
    let failure;

    const writePacket = async (source, packet, decoderConfig, isVideo) => {
      const finishMux = metrics?.start('muxAdd');
      try {
        await source.add(packet, {decoderConfig});
      } finally {
        finishMux?.();
      }
      if (isVideo) stats.videoFrames++;
      stats.processedSeconds = Math.max(stats.processedSeconds, packet.timestamp + packet.duration);
    };

    const flushAudioUpTo = async (limitTime, clipEnd = null) => {
      for (const info of audioInfos) {
        const source = audioSources.get(info.key);
        const queue = audioQueues.get(info.key);
        while (queue.length && queue[0].timestamp <= limitTime + EPSILON) {
          signal?.throwIfAborted();
          const packet = queue.shift();
          if (clipEnd !== null && packet.timestamp >= clipEnd) continue;
          const duration = clipEnd !== null ? Math.min(packet.duration, clipEnd - packet.timestamp) : packet.duration;
          await writePacket(
            source,
            packet.clone({timestamp: recordingTime(packet.timestamp - start), duration}),
            info.decoderConfig,
            false,
          );
        }
      }
    };

    const emitProgress = (fraction, message, force = false) => {
      const clamped = Math.min(0.99, Math.max(0, fraction));
      if (force || shouldReport('processing', message)) {
        onProgress(clamped, {...stats, ...(message ? {message} : {})});
      }
    };

    const startOutputSession = async (headEncoded, message) => {
      const dest = await openDestination();
      session = await createMediaOutput({fileHandle: dest.handle, signal, metrics});
      videoSource = new EncodedVideoPacketSource('avc');
      session.output.addVideoTrack(videoSource, {...videoInfo.metadata, rotation: videoInfo.rotation});
      for (const info of audioInfos) {
        const source = new EncodedAudioPacketSource('aac');
        session.output.addAudioTrack(source, info.metadata);
        audioSources.set(info.key, source);
      }
      await session.output.start();
      startedOutput = true;
      emitProgress(0, message, true);

      // Prepare AAC preroll: keep one audio packet immediately preceding `start`
      // so the MP4 edit list reconstructs the first audible samples accurately.
      for (const info of audioInfos) {
        const queue = audioQueues.get(info.key);
        let preroll = audioPreroll.get(info.key) ?? null;
        while (queue.length && queue[0].timestamp + queue[0].duration <= start) {
          preroll = queue.shift();
        }
        if (queue.length && queue[0].timestamp < start) {
          // Packet already overlaps `start`; keep one preceding frame if available.
          if (preroll) queue.unshift(preroll);
        } else if (preroll) {
          queue.unshift(preroll);
        }
        audioPreroll.delete(info.key);
      }

      if (headEncoded?.packets.length) {
        for (const raw of headEncoded.packets) {
          signal?.throwIfAborted();
          let packet = headEncoded.normalizer.normalize(raw);
          if (splicer) packet = splicer.normalize(packet, 0);
          stats.encodedFrames++;
          await writePacket(videoSource, packet, outputVideoConfig, true);
        }
        await flushAudioUpTo(headEnd);
        emitProgress((headEnd - start) / totalWeight, undefined, stats.videoFrames === 1);
      }
    };

    const flushMiddleGop = async (gopPackets, nextGopStart, progressEnd = nextGopStart) => {
      let lastPtsIndex = -1;
      if (nextGopStart !== null) {
        let maxPts = -Infinity;
        for (let index = 0; index < gopPackets.length; index++) {
          if (gopPackets[index].timestamp >= maxPts) {
            maxPts = gopPackets[index].timestamp;
            lastPtsIndex = index;
          }
        }
      }
      for (let index = 0; index < gopPackets.length; index++) {
        const raw = gopPackets[index];
        signal?.throwIfAborted();
        if (raw.timestamp < headEnd - EPSILON) {
          throw new UnsupportedAvcError('关键帧之间存在跨边界画面引用', {
            spliceFallbackPath: 'streaming',
            spliceBoundary: 'head',
            splicePacketTs: raw.timestamp,
            splicePacketDuration: raw.duration,
            spliceHeadEnd: headEnd,
            spliceUpperBound: nextGopStart ?? progressEnd,
          });
        }
        let duration = raw.duration;
        if (nextGopStart !== null) {
          if (raw.timestamp >= nextGopStart - EPSILON) {
            throw new UnsupportedAvcError('关键帧之间存在跨边界画面引用', {
              spliceFallbackPath: 'streaming',
              spliceBoundary: 'tail_ts',
              splicePacketTs: raw.timestamp,
              splicePacketDuration: raw.duration,
              spliceHeadEnd: headEnd,
              spliceUpperBound: nextGopStart,
            });
          }
          // Per-segment demuxing cannot see the next segment's first IDR, so
          // the GOP's last presentation-order frame keeps an estimated/nominal
          // duration that may overshoot `nextGopStart` by ~1ms on 1000Hz/60fps
          // streams. Clamp only that final presentation frame within a bounded
          // margin; reject any other overflow as a real boundary violation.
          const overflow = raw.timestamp + raw.duration - nextGopStart;
          if (overflow > EPSILON) {
            if (index !== lastPtsIndex || overflow > MAX_BOUNDARY_DURATION_OVERFLOW) {
              throw new UnsupportedAvcError('关键帧之间存在跨边界画面引用', {
                spliceFallbackPath: 'streaming',
                spliceBoundary: 'tail_duration',
                splicePacketTs: raw.timestamp,
                splicePacketDuration: raw.duration,
                spliceHeadEnd: headEnd,
                spliceUpperBound: nextGopStart,
                spliceOverflowMs: Math.round(overflow * 1e6) / 1e3,
                spliceIsLastPts: index === lastPtsIndex,
              });
            }
            duration = recordingTime(Math.max(0, nextGopStart - raw.timestamp));
          }
        }
        const normalized = sourceNormalizer
          .normalize(raw)
          .clone({timestamp: recordingTime(raw.timestamp - start), duration});
        stats.copiedFrames++;
        await writePacket(videoSource, normalized, outputVideoConfig, true);
      }
      await flushAudioUpTo(progressEnd);
      emitProgress((progressEnd - start) / totalWeight);
    };

    try {
      for await (const item of download.segments()) {
        signal?.throwIfAborted();
        if (item.index === 0 && expanded.map) {
          mapData = await download.readMap(expanded.map);
        }
        const data = mapData ? new Uint8Array(mapData.byteLength + item.data.byteLength) : item.data;
        if (mapData) {
          data.set(mapData);
          data.set(item.data, mapData.byteLength);
        }
        currentInput = new Input({source: new BufferSource(data), formats: [MP4, MPEG_TS]});
        const segmentTracks = [];
        let sourceStart = Infinity,
          sourceEnd = -Infinity;
        for (const track of await currentInput.getTracks()) {
          const key = `${track.type}:${track.number}`;
          const codec = await track.getCodec();
          if (!['video', 'audio'].includes(track.type)) {
            throw new UnsupportedAvcError('当前音视频格式不支持安全拼接');
          }
          if (track.type === 'video' && codec !== 'avc') {
            throw new UnsupportedAvcError('当前音视频格式不支持安全拼接');
          }
          if (track.type === 'audio' && codec !== 'aac') {
            throw new Error('这段录像的音频不是 AAC，暂时不能导出。');
          }
          const decoderConfig = await track.getDecoderConfig();
          let info = trackInfos.get(key);
          if (!info) {
            if (startedOutput) throw new Error('录像中途音视频结构发生变化，无法保存到同一个 MP4。');
            info = {
              key,
              type: track.type,
              codec,
              decoderConfig,
              needsKey: true,
              metadata: await readTrackMetadata(track),
              rotation: track.type === 'video' ? await track.getRotation() : 0,
            };
            trackInfos.set(key, info);
            if (track.type === 'video') {
              if (videoInfo) throw new UnsupportedAvcError('当前音视频格式不支持安全拼接');
              videoInfo = info;
            } else {
              audioInfos.push(info);
              audioQueues.set(key, []);
            }
          }
          if (info.codec !== codec) throw new Error('录像中途音视频结构发生变化，无法保存到同一个 MP4。');
          const packets = [];
          for await (const original of new EncodedPacketSink(track).packets()) {
            download.signal.throwIfAborted();
            sourceStart = Math.min(sourceStart, original.timestamp);
            sourceEnd = Math.max(sourceEnd, original.timestamp + original.duration);
            const type = (await track.determinePacketType(original)) ?? original.type;
            const packet = type === original.type ? original : original.clone({type});
            if (info.needsKey) {
              if (packet.type !== 'key') continue;
              info.needsKey = false;
            }
            packets.push(packet);
          }
          segmentTracks.push({key, type: track.type, packets, info, config: decoderConfig});
        }
        currentInput.dispose();
        currentInput = null;

        if (!segmentTracks.some(track => track.packets.length)) {
          continue;
        }
        const offset = timeline.append(segmentTracks, false);
        onSegment({
          segment: item.segment,
          sourceOffset: offset,
          start: recordingTime(sourceStart + offset),
          end: recordingTime(sourceEnd + offset),
        });
        if (start === null && item.index >= firstIndex) {
          start = Math.max(0, selectionStart());
        }

        // Collect shifted audio packets first; keep at most one preceding packet before `start`.
        for (const track of segmentTracks) {
          if (track.type !== 'audio') continue;
          const queue = audioQueues.get(track.key);
          for (const packet of track.packets) {
            const shifted = packet.clone({timestamp: recordingTime(packet.timestamp + offset)});
            if (!startedOutput && start !== null && shifted.timestamp + shifted.duration <= start) {
              audioPreroll.set(track.key, shifted);
            } else {
              queue.push(shifted);
            }
          }
        }

        const videoTrack = segmentTracks.find(track => track.type === 'video');
        if (!videoTrack?.packets.length) continue;
        const shiftedVideoPackets = videoTrack.packets.map(raw =>
          raw.clone({timestamp: recordingTime(raw.timestamp + offset)}),
        );

        for (let packetIndex = 0; packetIndex < shiftedVideoPackets.length; packetIndex++) {
          const packet = shiftedVideoPackets[packetIndex];
          signal?.throwIfAborted();
          if (!sourceNormalizer) {
            sourceNormalizer = createAvcNormalizer(videoInfo.decoderConfig, packet);
          }
          const isIdr = sourceNormalizer.isIdr(packet);

          if (!startedOutput) {
            if (start !== null && isIdr && packet.timestamp >= start - EPSILON && item.index < lastIndex) {
              headEnd = Math.max(start, packet.timestamp);
              const headNeedsEncode =
                headEnd > start + EPSILON &&
                headVideoPackets.some(itemPacket => itemPacket.timestamp + itemPacket.duration > start + EPSILON);
              let headEncoded = null;
              const statsSample = [...headVideoPackets, ...shiftedVideoPackets.slice(packetIndex)];
              if (headNeedsEncode) {
                headEncoded = await encodeBoundaryRange(videoInfo, statsSample, {
                  from: start,
                  to: headEnd,
                  signal,
                  metrics,
                });
                encoderSettings = headEncoded.settings;
                encoderDescription = headEncoded.normalizer.decoderConfig.description;
                splicer = createAvcSplicer(sourceNormalizer.decoderConfig, [headEncoded.normalizer.decoderConfig]);
                outputVideoConfig = splicer.decoderConfig;
              } else if (tailMayNeedEncode) {
                const probed = await probeEncoderConfig(videoInfo, statsSample, {signal, metrics});
                encoderSettings = probed.settings;
                encoderDescription = probed.normalizer.decoderConfig.description;
                splicer = createAvcSplicer(sourceNormalizer.decoderConfig, [probed.normalizer.decoderConfig]);
                outputVideoConfig = splicer.decoderConfig;
              } else {
                outputVideoConfig = sourceNormalizer.decoderConfig;
              }
              await startOutputSession(headEncoded, '仅编码头尾，中间保留原画');
              headVideoPackets = [];
              pendingGop = [packet];
              continue;
            }
            headVideoPackets.push(packet);
            continue;
          }

          // Already streaming middle packets: validate every packet early and flush
          // completed closed GOPs strictly before the tail segment window.
          sourceNormalizer.normalize(packet);
          if (isIdr && pendingGop.length && item.index < lastIndex) {
            await flushMiddleGop(pendingGop, packet.timestamp);
            pendingGop = [packet];
          } else {
            pendingGop.push(packet);
          }
        }
      }

      signal?.throwIfAborted();
      if (!videoInfo || !sourceNormalizer) throw new Error('这段录像缺少关键帧，无法导出。');
      start ??= Math.max(0, selectionStart());
      const end = Math.min(timeline.end, selectionEnd());
      if (end <= start) throw new Error('选区内没有可导出的音视频，请调整起止位置。');

      // Short selection: all segments fit before a single middle GOP was flushed.
      // Trim directly in memory with zero OPFS usage.
      if (!startedOutput) {
        const dest = await openDestination();
        for (const info of audioInfos) {
          const preroll = audioPreroll.get(info.key);
          if (preroll) audioQueues.get(info.key).unshift(preroll);
        }
        const {baseTime, input} = await buildMemoryInput(videoInfo, headVideoPackets, audioInfos, audioQueues);
        try {
          return await trimPrecise(input, {
            start: Math.max(0, start - baseTime),
            end: Math.max(0, end - baseTime),
            signal,
            metrics,
            fileHandle: dest.handle,
            onDiagnostic,
            onProgress(value, detail) {
              onProgress(Math.min(0.99, value), detail);
            },
          });
        } finally {
          input.dispose();
        }
      }

      // Finalize buffered tail GOPs: flush any complete GOP strictly before `end`,
      // then copy or re-encode only the final GOP crossing `end`.
      const tailGops = splitGops(pendingGop, sourceNormalizer);
      const reachesEnd = end >= timeline.end - EPSILON;
      let tailToEncode = null;
      for (let i = 0; i < tailGops.length; i++) {
        const gop = tailGops[i];
        if (gop.start >= end - EPSILON) break;
        const nextGop = tailGops[i + 1];
        const gopMaxEnd = gop.packets.reduce((max, p) => Math.max(max, p.timestamp + p.duration), gop.start);
        if (nextGop && nextGop.start <= end + EPSILON) {
          await flushMiddleGop(gop.packets, nextGop.start);
          continue;
        }
        if (reachesEnd || (!nextGop && gopMaxEnd <= end + EPSILON)) {
          await flushMiddleGop(gop.packets, null, Math.max(gopMaxEnd, end));
          continue;
        }
        // This final GOP straddles `end` and needs frame-exact tail re-encoding.
        tailToEncode = {
          start: gop.start,
          packets: nextGop ? [...gop.packets, nextGop.packets[0]] : gop.packets,
        };
        break;
      }

      if (tailToEncode) {
        if (!splicer) {
          throw new UnsupportedAvcError('尾端边界需要编码器参数集');
        }
        const tailEncoded = await encodeBoundaryRange(videoInfo, tailToEncode.packets, {
          from: tailToEncode.start,
          to: end,
          settings: encoderSettings,
          signal,
          metrics,
        });
        if (!sameBytes(tailEncoded.normalizer.decoderConfig.description, encoderDescription)) {
          throw new UnsupportedAvcError('头尾编码器参数集不一致，无法安全拼接');
        }
        const shift = tailToEncode.start - start;
        for (const raw of tailEncoded.packets) {
          signal?.throwIfAborted();
          const packet = splicer
            .normalize(tailEncoded.normalizer.normalize(raw), 0)
            .clone({timestamp: recordingTime(raw.timestamp + shift)});
          stats.encodedFrames++;
          await writePacket(videoSource, packet, outputVideoConfig, true);
        }
      }

      await flushAudioUpTo(end, end);
      videoSource.close();
      for (const source of audioSources.values()) source.close();
      const result = await session.finish();
      onProgress(1, stats);
      return result;
    } catch (error) {
      failure = signal?.aborted ? signal.reason : error;
      throw failure;
    } finally {
      await cleanUp(
        failure,
        () => download.close(),
        () => currentInput?.dispose(),
        () => session?.cancel(failure),
      );
    }
  };

  try {
    return await runSmartStream();
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    if (!(error instanceof UnsupportedAvcError)) throw mediaStorageError(error);
    onDiagnostic?.({spliceFallbackReason: error.message, ...error.diagnostic});
    onProgress(0, {strategy: 'full', message: '当前素材无法安全拼接，已改为按原码率整段编码'});
    const dest = await openDestination();
    try {
      return await fallbackStreamingFullEncode(api, expanded, plan, {
        destination: dest,
        missingRetries,
        metrics,
        signal,
        onRead,
        onSegment,
        selectionStart,
        selectionEnd,
        onDownload,
        onProgress,
      });
    } catch (fallbackError) {
      if (signal?.aborted) throw signal.reason;
      throw mediaStorageError(fallbackError);
    }
  }
}
