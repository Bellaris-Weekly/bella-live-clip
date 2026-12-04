import {BufferSource, EncodedPacketSink, Input, MP4, VideoSampleSink} from 'mediabunny';
import {drawFitted} from '../shared/fit.js';
import {boxes} from './replay-clock.js';
import {openSubmissionMedia} from './remote-mp4.js';

// One request is worth more than a few kilobytes: latency dominates a still.
// Observed keyframes stay under this, so the opening usually arrives in one read.
const OPENING_BYTES = 480 * 1024,
  WIDTH = 320,
  HEIGHT = 180;

// Where the first sample of every track has ended, from a moof's run tables.
function firstSamplesEnd(view, moof) {
  let end = 0;
  for (const traf of boxes(view, moof.start, moof.end)) {
    if (traf.type !== 'traf') continue;
    const children = [...boxes(view, traf.start, traf.end)];
    const header = children.find(box => box.type === 'tfhd'),
      run = children.find(box => box.type === 'trun');
    if (!header || !run || header.end - header.start < 4 || run.end - run.start < 12) return null;
    if (!(view.getUint32(header.start) & 0x20000)) return null;
    const flags = view.getUint32(run.start) & 0xffffff;
    if (!(flags & 0x1) || !(flags & 0x200)) return null;
    let cursor = run.start + 12;
    const dataOffset = view.getInt32(run.start + 8);
    if (flags & 0x4) cursor += 4;
    if (flags & 0x100) cursor += 4;
    if (cursor + 4 > run.end) return null;
    end = Math.max(end, moof.offset + dataOffset + view.getUint32(cursor));
  }
  return end || null;
}

// How much of a fragment's start a picture needs, read from its headers alone.
// `pictureEnd` covers the first samples; `mediaEnd` closes their media box.
export function openingLayout(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pictureEnd = null;
  for (const box of boxes(view, 0, bytes.length, {allowTruncated: true})) {
    if (box.type === 'moof' && box.end <= bytes.length) pictureEnd = firstSamplesEnd(view, box);
    if (box.type === 'mdat') {
      const mediaEnd = box.end;
      return {pictureEnd: Math.min(pictureEnd ?? mediaEnd, mediaEnd), mediaEnd};
    }
  }
  return null;
}

async function readBytes(request, part, offset, length, signal) {
  const start = (part.range?.offset ?? 0) + offset;
  const {data} = await request(part.url, {type: 'arraybuffer', range: {offset: start, length}, signal});
  return new Uint8Array(data);
}

function join(...parts) {
  const result = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

function renderSampleCanvas(sample, width, height, makeCanvas = () => document.createElement('canvas')) {
  const canvas = makeCanvas();
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  drawFitted(
    context,
    (x, y, w, h) => sample.draw(context, x, y, w, h),
    sample.displayWidth,
    sample.displayHeight,
    width,
    height,
  );
  return canvas;
}

// A replay fragment opens on a keyframe. That one frame, a tenth of the
// fragment, yields a picture without a player or the rest of the download.
export async function readFragmentStill(
  request,
  {segment, map},
  {signal, makeCanvas = () => document.createElement('canvas')},
) {
  signal.throwIfAborted();
  const head = await readBytes(request, segment, 0, OPENING_BYTES, signal);
  const layout = openingLayout(head);
  if (!layout) throw new Error('分片开头不是标准的媒体结构。');
  const opening =
    layout.pictureEnd <= head.length
      ? head
      : join(head, await readBytes(request, segment, head.length, layout.pictureEnd - head.length, signal));
  // The demuxer needs its media box whole, but only ever reads the first sample.
  const fragment = new Uint8Array(layout.mediaEnd);
  fragment.set(opening.subarray(0, Math.min(opening.length, layout.mediaEnd)));
  const init = map ? await readBytes(request, map, 0, map.range?.length ?? OPENING_BYTES, signal) : null;
  signal.throwIfAborted();
  const input = new Input({source: new BufferSource(init ? join(init, fragment) : fragment), formats: [MP4]});
  let sample;
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track) throw new Error('分片没有画面。');
    const packet = await new EncodedPacketSink(track).getFirstPacket();
    if (!packet || ((await track.determinePacketType(packet)) ?? packet.type) !== 'key')
      throw new Error('分片不是从关键帧开始。');
    sample = await new VideoSampleSink(track).getSample(packet.timestamp);
    signal.throwIfAborted();
    if (!sample) throw new Error('分片没有可解码的画面。');
    return renderSampleCanvas(sample, WIDTH, HEIGHT, makeCanvas);
  } finally {
    sample?.close();
    input.dispose();
  }
}

export async function readSubmissionThumbnail(
  request,
  submission,
  time,
  signal,
  makeCanvas = () => document.createElement('canvas'),
) {
  signal.throwIfAborted();
  const media = openSubmissionMedia(request, submission, {signal, preview: true});
  let sample;
  try {
    const track = await media.videoInput.getPrimaryVideoTrack();
    if (!track) throw new Error('视频轨道为空');
    sample = await new VideoSampleSink(track).getSample(time);
    signal.throwIfAborted();
    if (!sample) throw new Error('该位置没有可解码的画面');
    return renderSampleCanvas(sample, 160, 90, makeCanvas);
  } finally {
    sample?.close();
    media.dispose();
  }
}
