// Preview seek timings, sent in batches so a run of key presses becomes one log line.
const BATCH = 10,
  WAIT_MS = 60000;

// Whether the browser expects to decode this stream in hardware (powerEfficient).
async function hardwareDecode(capabilities, {codec, width, height}) {
  if (!codec || !width || !capabilities?.decodingInfo) return undefined;
  try {
    const info = await capabilities.decodingInfo({
      type: 'media-source',
      video: {contentType: `video/mp4; codecs="${codec}"`, width, height, bitrate: 8e6, framerate: 60},
    });
    return info.powerEfficient;
  } catch {
    return undefined;
  }
}

export function createSeekTimings({
  report,
  capabilities = globalThis.navigator?.mediaCapabilities,
  cores = globalThis.navigator?.hardwareConcurrency,
  schedule = setTimeout,
  cancel = clearTimeout,
}) {
  let samples = [],
    timer = null;
  function flush() {
    cancel(timer);
    timer = null;
    const batch = samples;
    samples = [];
    const last = batch.at(-1),
      ms = batch.map(sample => sample.ms).sort((a, b) => a - b);
    void hardwareDecode(capabilities, last).then(powerEfficient =>
      report({
        count: batch.length,
        medianMs: ms[Math.floor(ms.length / 2)],
        maxMs: ms.at(-1),
        // Per seek, ms:distance:seconds into its fragment:b buffered / n downloaded / r new playlist.
        samples: batch
          .map(
            sample =>
              `${sample.ms}:${sample.distance.toFixed(1)}:${sample.intoFragment?.toFixed(1) ?? '-'}:${sample.reattached ? 'r' : sample.buffered ? 'b' : 'n'}`,
          )
          .join(' '),
        codec: last.codec ?? undefined,
        size: `${last.width}x${last.height}`,
        powerEfficient,
        cores,
      }),
    );
  }
  return {
    add(sample) {
      samples.push(sample);
      if (samples.length >= BATCH) flush();
      else timer ??= schedule(flush, WAIT_MS);
    },
  };
}
