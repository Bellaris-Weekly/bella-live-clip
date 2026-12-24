import {EncodedPacketSink, InputVideoTrack, VideoSampleSink} from 'mediabunny';
import {bytesOf, sameBytes} from './avc-packets.js';
import {encodeVideoRange} from './encoding.js';
import {deferred} from '../shared/deferred.js';

// Some hardware encoders (AMD iGPU on Windows at 1440p: 1 -> 2 -> 3 sessions gave
// 54 -> 81 -> 85 fps) only saturate with several concurrent sessions, while Apple
// silicon and 1080p were already saturated by one. Long full re-encodes are split
// at source keyframes into chunks that independent decoder/encoder pairs process,
// and the worker count is chosen per device by measuring real throughput.
export const ENCODE_CHUNK_SECONDS = 8;
const MAX_WORKERS = 3;
const PROBE_GAIN = 1.25;
// Source packets queued for chunks; about 70 s of 28 Mbps 1440p.
const MAX_BUFFERED_BYTES = 256 * 1024 * 1024;
const CACHE_KEY = 'biliClip.encodeWorkers';
const CACHE_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const verified = {verifyKeyPackets: true};

let gpuName;
function readGpuName() {
  if (gpuName !== undefined) return gpuName;
  gpuName = 'unknown';
  try {
    const gl = new OffscreenCanvas(1, 1).getContext('webgl');
    const info = gl?.getExtension('WEBGL_debug_renderer_info');
    if (info) gpuName = String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL) || 'unknown');
    gl?.getExtension('WEBGL_lose_context')?.loseContext();
  } catch {
    // Without WebGL every such device shares one entry per resolution.
  }
  return gpuName;
}

function readCache(storage) {
  try {
    const value = JSON.parse(storage?.getItem(CACHE_KEY) ?? '{}');
    return value && typeof value === 'object' ? value : {};
  } catch {
    return {};
  }
}

// Per GPU and video format: {workers, fps} after a probe, or {sequential} when
// separate encoder sessions produced different parameter sets.
export function createEncodeWorkerCache({storage = globalThis.localStorage, now = Date.now, gpu = readGpuName} = {}) {
  const key = settings => `${gpu()}|${settings.width}x${settings.height}@${Math.round(settings.frameRate)}`;
  return {
    read(settings) {
      const entry = readCache(storage)[key(settings)];
      return entry && now() - entry.at < CACHE_TTL_MS ? entry : null;
    },
    write(settings, value) {
      try {
        const all = readCache(storage);
        all[key(settings)] = {...value, at: now()};
        storage?.setItem(CACHE_KEY, JSON.stringify(all));
      } catch {
        // Storage may be full or blocked; the next export probes again.
      }
    },
  };
}

/**
 * Re-encodes [start, end) of `track` in keyframe-aligned chunks and yields the
 * encoded packets in presentation order, like encodeVideoRange. The source is
 * read once, sequentially, so a forward-only streaming input works; each chunk
 * decodes from its own packet queue while the queue is still filling, so a
 * source without further keyframes degrades to one streaming chunk. Audio
 * iterators are read in lockstep and handed back through queues, so the muxer
 * never reads behind the video read position.
 */
export function encodeVideoRangeChunked(
  track,
  {
    start,
    end,
    settings,
    signal,
    metrics,
    audio = [],
    cache = createEncodeWorkerCache(),
    chunkSeconds = ENCODE_CHUNK_SECONDS,
    maxBufferedBytes = MAX_BUFFERED_BYTES,
    probe = {warmupMs: 1500, windowMs: 6000},
    now = () => performance.now(),
  },
) {
  const endTime = typeof end === 'function' ? end : () => end;
  const inner = new AbortController();
  const chunks = [],
    ready = [];
  let failure,
    changed = deferred(),
    running = 0,
    outputIndex = 0,
    encodedFrames = 0,
    starvations = 0,
    buffered = 0,
    dispatched = false,
    outputConfig;
  const wake = () => {
    changed.resolve();
    changed = deferred();
  };
  const wait = () => changed.promise;
  const stop = reason => {
    failure ??= reason;
    if (!inner.signal.aborted) inner.abort(reason);
    wake();
  };
  const onAbort = () => stop(signal.reason);
  signal?.addEventListener('abort', onAbort, {once: true});
  if (signal?.aborted) stop(signal.reason);

  const cached = cache.read(settings);
  let limit = Math.min(MAX_WORKERS, cached?.workers ?? 1);
  const probing = cached
    ? null
    : {level: 1, levelAt: now(), windowAt: null, windowFrames: 0, windowStarvations: 0, results: {}};
  metrics?.gauge('encodeWorkers', limit);

  function setLimit(value) {
    limit = value;
    metrics?.gauge('encodeWorkers', limit);
    schedule();
    wake();
  }

  // Throughput only counts while every allowed worker is busy and no decoder
  // waited for source data; otherwise it would measure the download.
  function observe() {
    if (!probing || probing.done) return;
    const time = now();
    if (
      running < limit ||
      time - probing.levelAt < probe.warmupMs ||
      (probing.windowAt !== null && starvations !== probing.windowStarvations)
    ) {
      probing.windowAt = null;
      return;
    }
    if (probing.windowAt === null) {
      Object.assign(probing, {windowAt: time, windowFrames: encodedFrames, windowStarvations: starvations});
      return;
    }
    const elapsed = time - probing.windowAt;
    if (elapsed < probe.windowMs) return;
    const {level, results} = probing;
    results[level] = Math.round(((encodedFrames - probing.windowFrames) * 10000) / elapsed) / 10;
    metrics?.gauge(`encodeFps${level}`, results[level]);
    if (results[level - 1] !== undefined && results[level] < results[level - 1] * PROBE_GAIN) {
      probing.done = true;
      setLimit(level - 1);
    } else if (level >= MAX_WORKERS) {
      probing.done = true;
    } else {
      Object.assign(probing, {level: level + 1, levelAt: time, windowAt: null});
      setLimit(level + 1);
      return;
    }
    cache.write(settings, {workers: limit, fps: results});
  }

  function release(bytes) {
    buffered -= bytes;
    metrics?.gauge('chunkQueueBytes', buffered);
    wake();
  }

  // Each chunk is exposed to Mediabunny as a track over its growing packet queue,
  // so decoding keeps Mediabunny's Chromium workarounds and exact timestamps.
  // Packets before the one being decoded are released as the decoder advances.
  function decodeChunk(chunk) {
    const positions = new Map();
    let dropped = 0;
    async function packetAt(index) {
      if (chunk.count && index >= dropped + chunk.packets.length && !chunk.closed) starvations++;
      while (!chunk.abandoned && index >= dropped + chunk.packets.length && !chunk.closed) await wait();
      if (chunk.abandoned || index >= dropped + chunk.packets.length) return null;
      const stale = Math.max(0, index - 1 - dropped);
      if (stale) {
        release(chunk.packets.splice(0, stale).reduce((sum, packet) => sum + packet.data.byteLength, 0));
        dropped += stale;
      }
      const packet = chunk.packets[index - dropped];
      positions.set(packet, index);
      return packet;
    }
    // A chunk's queue starts with its keyframe and is read in decode order only.
    const backing = Object.create(track._backing, {
      getFirstPacket: {value: () => packetAt(0)},
      getPacket: {value: () => packetAt(0)},
      getKeyPacket: {value: () => packetAt(0)},
      getNextKeyPacket: {value: async () => null},
      getNextPacket: {
        value(packet) {
          const index = positions.get(packet);
          positions.delete(packet);
          return packetAt(index + 1);
        },
      },
    });
    const samples = new VideoSampleSink(new InputVideoTrack({_disposed: false}, backing)).samples(chunk.from);
    return {
      next: () => samples.next(),
      async return() {
        // Wake a decoder pump blocked on this queue, then drop what it held.
        chunk.abandoned = true;
        release(chunk.packets.splice(0).reduce((sum, packet) => sum + packet.data.byteLength, 0));
        return samples.return();
      },
      [Symbol.asyncIterator]() {
        return this;
      },
    };
  }

  function schedule() {
    while (!failure && running < limit && ready.length) {
      const chunk = ready.shift();
      running++;
      void encodeChunk(chunk)
        .catch(stop)
        .finally(() => {
          running--;
          schedule();
          wake();
        });
    }
  }

  async function encodeChunk(chunk) {
    let config;
    // Every chunk shares the selection clock, so packets need no shifting.
    for await (const item of encodeVideoRange(null, {
      start: chunk.from,
      end: () => Math.min(chunk.to, endTime()),
      origin: start,
      settings,
      signal: inner.signal,
      metrics,
      samples: decodeChunk(chunk),
    })) {
      if (!chunk.out.length && item.packet.type !== 'key') throw new Error('分段编码没有以关键帧开始。');
      if (item.decoderConfig !== config) {
        config = item.decoderConfig;
        outputConfig ??= config;
        // One MP4 sample description serves every chunk.
        if (!sameBytes(bytesOf(outputConfig.description), bytesOf(config.description))) {
          cache.write(settings, {sequential: true});
          throw new Error('各段编码器参数不一致，已改回单路编码，请重新导出。');
        }
      }
      chunk.out.push({packet: item.packet, decoderConfig: outputConfig});
      encodedFrames++;
      observe();
      wake();
    }
    chunk.done = true;
  }

  async function open(from, base) {
    // Bound queued work: one chunk may fill while the workers encode.
    while (!failure && chunks.length > outputIndex + limit) await wait();
    inner.signal.throwIfAborted();
    const chunk = {from, base, to: Infinity, packets: [], count: 0, closed: false, out: [], done: false};
    chunks.push(chunk);
    ready.push(chunk);
    metrics?.add('encodeChunks');
    schedule();
    wake();
    return chunk;
  }

  async function push(chunk, packet) {
    while (!failure && chunk && !chunk.abandoned && buffered > maxBufferedBytes) await wait();
    inner.signal.throwIfAborted();
    if (!chunk || chunk.closed || chunk.abandoned) return;
    chunk.packets.push(packet);
    chunk.count++;
    buffered += packet.data.byteLength;
    metrics?.gauge('chunkQueueBytes', buffered);
    wake();
  }

  function close(chunk) {
    if (!chunk) return;
    chunk.closed = true;
    wake();
  }

  // Each audio packet is queued as soon as it is read and reading stays ahead of
  // the furthest video read, so the muxer never waits on audio that this loop
  // has not read while the loop itself waits for video output to drain.
  const audioStreams = audio.map(iterator => ({iterator, queue: [], last: -Infinity, ended: false, closed: false}));
  async function readAudio(stream) {
    const result = await stream.iterator.next();
    if (result.done) stream.ended = true;
    else {
      stream.queue.push(result.value);
      stream.last = result.value.packet.timestamp + start;
    }
    wake();
  }

  async function dispatch() {
    const sink = new EncodedPacketSink(track);
    const first = (await sink.getKeyPacket(start, verified)) ?? (await sink.getFirstKeyPacket(verified));
    const video = first ? sink.packets(first, undefined, verified) : null;
    try {
      let nextVideo = video ? await video.next() : {done: true},
        videoTime = -Infinity;
      for (const stream of audioStreams) await readAudio(stream);
      let current = first ? await open(start, first.timestamp) : null,
        overlap = null,
        final = false;
      // After the last chunk's following GOP is complete, only audio remains.
      const readingVideo = () => !nextVideo.done && !(final && !overlap);
      while (true) {
        inner.signal.throwIfAborted();
        const nextAudio = audioStreams
          .filter(stream => !stream.ended && !stream.closed)
          .reduce((a, b) => (a && a.last <= b.last ? a : b), null);
        if (!readingVideo() && !nextAudio) break;
        if (readingVideo()) videoTime = Math.max(videoTime, nextVideo.value.timestamp);
        if (nextAudio && (!readingVideo() || nextAudio.last <= videoTime)) {
          await readAudio(nextAudio);
          continue;
        }
        const packet = nextVideo.value,
          key = packet.type === 'key';
        // A chunk keeps receiving the following GOP: open-GOP leading frames
        // precede that keyframe in presentation order and decode in their chunk.
        if (key && overlap) {
          close(overlap);
          overlap = null;
        }
        if (
          !final &&
          key &&
          current.count &&
          (packet.timestamp >= current.base + chunkSeconds || packet.timestamp >= endTime())
        ) {
          overlap = current;
          if (packet.timestamp >= endTime()) final = true;
          else {
            overlap.to = packet.timestamp;
            current = await open(packet.timestamp, packet.timestamp);
          }
        }
        await push(overlap, packet);
        if (!final) await push(current, packet);
        if (readingVideo()) nextVideo = await video.next();
      }
      close(overlap);
      close(current);
    } finally {
      for (const stream of audioStreams) stream.ended = true;
      wake();
      await Promise.allSettled([video?.return(), ...audioStreams.map(stream => stream.iterator.return?.())]);
    }
  }

  void dispatch()
    .then(() => {
      dispatched = true;
      wake();
    })
    .catch(stop);

  async function* videoPackets() {
    let completed = false;
    try {
      for (let index = 0; ; index++) {
        while (!failure && index >= chunks.length && !dispatched) await wait();
        if (failure) throw failure;
        if (index >= chunks.length) break;
        outputIndex = index;
        wake();
        const chunk = chunks[index];
        let read = 0;
        while (true) {
          if (failure) throw failure;
          if (read < chunk.out.length) {
            const item = chunk.out[read];
            chunk.out[read++] = null;
            yield item;
          } else if (chunk.done) break;
          else await wait();
        }
        chunk.out = null;
      }
      completed = true;
    } finally {
      // Audio may still be draining after the last video packet; only an early
      // exit tears the pipeline down. Workers settle before the caller cleans up.
      if (!completed) await shutDown();
      signal?.removeEventListener('abort', onAbort);
    }
  }

  async function shutDown() {
    stop(new DOMException('分段编码已停止。', 'AbortError'));
    while (running) await wait();
  }

  // The muxer may return the iterator before its first next(), which never
  // enters the generator body; that early exit must still stop the workers.
  const video = videoPackets();
  let started = false;
  const videoIterator = {
    next(value) {
      started = true;
      return video.next(value);
    },
    async return(value) {
      if (!started) {
        await shutDown();
        signal?.removeEventListener('abort', onAbort);
      }
      return video.return(value);
    },
    [Symbol.asyncIterator]() {
      return this;
    },
  };

  const audioIterators = audioStreams.map(stream => ({
    async next() {
      while (!failure && !stream.queue.length && !stream.ended) await wait();
      if (failure) throw failure;
      if (stream.queue.length) return {value: stream.queue.shift(), done: false};
      return {value: undefined, done: true};
    },
    async return() {
      stream.closed = true;
      stream.queue.length = 0;
      wake();
      return {value: undefined, done: true};
    },
    [Symbol.asyncIterator]() {
      return this;
    },
  }));

  return {video: videoIterator, audio: audioIterators};
}
