import {
  Quality,
  canEncodeVideo,
  Output,
  NullTarget,
  MpegTsOutputFormat,
  VideoSampleSource,
  VideoSampleSink,
} from 'mediabunny';
import {createAbortableWait} from '../shared/abortable-wait.js';

// Estimate from a prefix so preparing an encoder never scans the entire recording.
const VIDEO_STATS_PACKETS = 120;
// Mediabunny 1.56.1 stops each add() once four frames are queued. Some hardware encoders
// (AMD iGPU on Windows at 1440p: 54 -> 69 fps) only reach full throughput with a deeper
// queue, so keep several add() calls in flight; Apple and 1080p devices were unaffected.
const ENCODER_ADDS_IN_FLIGHT = 12;

async function supportsConfig(config, signal) {
  signal?.throwIfAborted();
  if (typeof VideoEncoder === 'undefined') return false;
  try {
    return (await VideoEncoder.isConfigSupported(config)).supported;
  } catch {
    return false;
  } finally {
    signal?.throwIfAborted();
  }
}

export async function readVideoEncodingSettings(track, {signal, metrics} = {}) {
  const finish = metrics?.start('encoderSetup');
  try {
    signal?.throwIfAborted();
    const [width, height, displayWidth, displayHeight, stats, sourceDecoderConfig] = await Promise.all([
      track.getCodedWidth(),
      track.getCodedHeight(),
      track.getSquarePixelWidth(),
      track.getSquarePixelHeight(),
      track.computePacketStats(VIDEO_STATS_PACKETS),
      track.getDecoderConfig(),
    ]);
    signal?.throwIfAborted();
    const bitrate = Math.round(stats.averageBitrate),
      frameRate = stats.averagePacketRate;
    if (!(bitrate > 0 && Number.isFinite(bitrate) && frameRate > 0 && Number.isFinite(frameRate))) {
      throw new Error('这段录像缺少码率或帧率信息，暂时不能导出。');
    }
    const quality = new Quality({bitrate, bitrateMode: 'variable'});
    const options = {codec: 'avc', quality, latencyMode: 'quality'};
    const codec = sourceDecoderConfig?.codec.replace(/^avc3\./i, 'avc1.');
    const isAvc = /^avc1\.[\da-f]{6}$/i.test(codec ?? '');
    let canSplice = false;
    if (isAvc) {
      for (const hardwareAcceleration of ['prefer-hardware', 'no-preference']) {
        if (
          await supportsConfig(
            {
              codec,
              width,
              height,
              displayWidth,
              displayHeight,
              bitrate,
              framerate: frameRate,
              bitrateMode: 'variable',
              latencyMode: 'quality',
              hardwareAcceleration,
              avc: {format: 'avc'},
            },
            signal,
          )
        ) {
          Object.assign(options, {fullCodecString: codec, hardwareAcceleration});
          canSplice = true;
          break;
        }
      }
    }
    if (!canSplice) {
      const hardware = await canEncodeVideo('avc', {
        width,
        height,
        quality,
        latencyMode: 'quality',
        hardwareAcceleration: 'prefer-hardware',
      });
      signal?.throwIfAborted();
      options.hardwareAcceleration = hardware ? 'prefer-hardware' : 'no-preference';
    }
    // In pinned Mediabunny 1.56.1 this callback runs before support checks and configure.
    // Setting transform.frameRate or output-track frameRate would instead resample/snap timestamps.
    options.onEncoderConfig = config => {
      config.framerate = frameRate;
      metrics?.encoder(config);
    };
    return {width, height, bitrate, frameRate, sourceDecoderConfig, canSplice, encodingOptions: options};
  } finally {
    finish?.();
  }
}

// `samples` replaces decoding `track` when the caller already decodes the frames.
export async function* encodeVideoRange(
  track,
  {start, end, origin = 0, settings, signal, compositor, metrics, samples: decoded},
) {
  settings ??= await readVideoEncodingSettings(track, {signal, metrics});
  signal?.throwIfAborted();
  const packets = [];
  let decoderConfig, canceling;
  // Once the encoder exists, add() hands the frame to VideoEncoder.encode() synchronously
  // before its first await, so overlapping calls keep submission order.
  const inFlight = new Set();
  const settled = () => Promise.race(inFlight);
  // A streaming discard target avoids retaining a second movie or a whole-file sample table.
  const output = new Output({format: new MpegTsOutputFormat(), target: new NullTarget()});
  const source = new VideoSampleSource({
    ...settings.encodingOptions,
    onEncodedPacket(packet, metadata) {
      metrics?.firstPacket();
      metrics?.add('encodedPackets');
      metrics?.add('encodedBytes', packet.data.byteLength);
      decoderConfig = metadata?.decoderConfig ?? decoderConfig;
      packets.push({packet, decoderConfig});
    },
  });
  output.addVideoTrack(source);
  const endTime = typeof end === 'function' ? end : () => end;
  const samples = decoded ?? new VideoSampleSink(track).samples(start, typeof end === 'function' ? Infinity : end);
  const waits = createAbortableWait();
  const stop = reason => {
    waits.abort(reason);
    // The sink's return closes queued decoded frames and wakes a blocked next().
    canceling ??= Promise.all([samples.return(), output.cancel()]);
    void canceling.catch(() => {});
  };
  const cancel = () => stop(signal.reason);
  signal?.addEventListener('abort', cancel, {once: true});
  try {
    await output.start();
    let first = true,
      encoderReady = false;
    while (true) {
      const finishRead = metrics?.start('sampleWait');
      let next;
      try {
        next = await samples.next();
      } finally {
        finishRead?.();
      }
      if (next.done) break;
      const sample = next.value;
      let rendered,
        submitted = false;
      const close = () => {
        if (rendered && rendered !== sample) rendered.close();
        sample.close();
      };
      try {
        signal?.throwIfAborted();
        const clippedStart = Math.max(start, sample.timestamp);
        const limit = endTime();
        if (sample.timestamp >= limit) break;
        const clippedEnd = Math.min(limit, sample.timestamp + sample.duration);
        if (clippedEnd <= clippedStart) continue;
        metrics?.add('videoFrames');
        const finishPreparation = metrics?.start('danmakuPrepare');
        try {
          const preparation = compositor?.prepare?.(clippedStart);
          if (preparation) await waits.wait(preparation);
        } finally {
          finishPreparation?.();
        }
        const finishRender = metrics?.start('render');
        try {
          rendered = compositor?.render(sample, clippedStart);
        } finally {
          finishRender?.();
        }
        metrics?.firstFrame();
        const frame = rendered ?? sample;
        frame.setTimestamp(clippedStart - origin);
        frame.setDuration(clippedEnd - clippedStart);
        // VideoSample(canvas) constructs a VideoFrame snapshot in Mediabunny 1.56.1, so
        // rendering the next frame on the same canvas cannot alter queued frames.
        // encodeSubmit is the time the frame loop waits for room in the encoder.
        const finishEncode = metrics?.start('encodeSubmit');
        try {
          // The first add() configures the encoder; later calls must not race it.
          while (inFlight.size >= (encoderReady ? ENCODER_ADDS_IN_FLIGHT : 1)) await settled();
        } finally {
          finishEncode?.();
        }
        while (packets.length) {
          signal?.throwIfAborted();
          yield packets.shift();
        }
        signal?.throwIfAborted();
        const adding = (async () => {
          try {
            await waits.wait(source.add(frame, first ? {keyFrame: true} : undefined));
            encoderReady = true;
          } finally {
            close();
          }
        })();
        submitted = true;
        const tracked = adding.finally(() => inFlight.delete(tracked));
        inFlight.add(tracked);
        // Wake a blocked decoder read if encoding fails during the overlap.
        void tracked.catch(stop);
        first = false;
      } finally {
        if (!submitted) close();
      }
    }
    await Promise.all(inFlight);
    while (packets.length) {
      signal?.throwIfAborted();
      yield packets.shift();
    }
    signal?.throwIfAborted();
    const finishFlush = metrics?.start('encoderFlush');
    try {
      await output.finalize();
    } finally {
      finishFlush?.();
    }
    while (packets.length) {
      signal?.throwIfAborted();
      yield packets.shift();
    }
  } catch (error) {
    stop(error);
    if (signal?.aborted) throw signal.reason;
    throw error;
  } finally {
    signal?.removeEventListener('abort', cancel);
    if (output.state !== 'finalized' && output.state !== 'canceled')
      stop(new DOMException('编码已停止。', 'AbortError'));
    await samples.return();
    if (canceling) await canceling;
    await Promise.allSettled(inFlight);
    packets.length = 0;
  }
}
