import {test} from 'node:test';
import assert from 'node:assert/strict';
import {
  BufferSource,
  BufferTarget,
  EncodedPacket,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  Input,
  MP4,
  Mp4OutputFormat,
  Output,
  VideoSample,
  VideoSampleSink,
} from 'mediabunny';
import {readVideoEncodingSettings} from '../../../src/media/encoding.js';
import {createExportMetrics} from '../../../src/media/export-metrics.js';
import {encodeVideoRangeChunked} from '../../../src/media/parallel-encoding.js';
import {decoderConfig, frameBytes, webCodecs} from '../support/web-codecs.mjs';

const FPS = 30;

async function sourceTrack(t, seconds, gop = FPS) {
  const output = new Output({format: new Mp4OutputFormat(), target: new BufferTarget()});
  const video = new EncodedVideoPacketSource('avc');
  output.addVideoTrack(video);
  await output.start();
  for (let i = 0; i < seconds * FPS; i++)
    await video.add(new EncodedPacket(frameBytes, i % gop ? 'delta' : 'key', i / FPS, 1 / FPS), {decoderConfig});
  video.close();
  await output.finalize();
  const input = new Input({source: new BufferSource(output.target.buffer), formats: [MP4]});
  t.after(() => input.dispose());
  return input.getPrimaryVideoTrack();
}

// Decoding is mocked: each packet the chunk track hands out becomes one frame.
function packetFrames(t) {
  const decoders = [];
  t.mock.method(VideoSampleSink.prototype, 'samples', function (start = 0, end = Infinity) {
    const sink = new EncodedPacketSink(this._track),
      state = {closed: false};
    decoders.push(state);
    return (async function* () {
      try {
        const key = await sink.getKeyPacket(start, {verifyKeyPackets: true});
        assert.equal(key?.type, 'key', '每段从关键帧开始解码');
        for await (const packet of sink.packets(key)) {
          if (packet.timestamp >= end) break;
          yield new VideoSample(new Uint8Array(16 * 16 * 4), {
            format: 'RGBA',
            codedWidth: 16,
            codedHeight: 16,
            timestamp: packet.timestamp,
            duration: packet.duration,
          });
        }
      } finally {
        state.closed = true;
      }
    })();
  });
  return decoders;
}

// An encoder that makes progress in timer-driven batches, so sessions overlap.
function batchEncoders(t, onEncode = () => {}) {
  let maxActive = 0;
  const native = webCodecs(t, {
    hold: true,
    onEncode(encoder) {
      onEncode(encoder, native);
      maxActive = Math.max(maxActive, active());
      encoder.timer ??= setTimeout(() => {
        encoder.timer = null;
        encoder.drain();
      }, 1);
    },
  });
  const active = () => native.encoders.filter(encoder => encoder.state === 'configured').length;
  return Object.assign(native, {active, maxActive: () => maxActive});
}

function memoryCache(entry = null) {
  const writes = [];
  return {writes, read: () => entry, write: (settings, value) => writes.push(value)};
}

function audioItems(start, end) {
  const items = [];
  for (let time = 0; time < end - start; time += 0.02) items.push({packet: {timestamp: time}, decoderConfig: 'aac'});
  return items;
}

async function* fromArray(items) {
  yield* items;
}

// Consume like muxPackets: always take the stream whose next packet is earliest.
async function mux({video, audio}) {
  const streams = [video, ...audio].map(iterator => ({iterator, items: []}));
  for (const stream of streams) stream.next = await stream.iterator.next();
  while (streams.some(stream => !stream.next.done)) {
    const stream = streams
      .filter(item => !item.next.done)
      .reduce((a, b) => (a.next.value.packet.timestamp <= b.next.value.packet.timestamp ? a : b));
    stream.items.push(stream.next.value);
    stream.next = await stream.iterator.next();
  }
  await Promise.allSettled(streams.map(stream => stream.iterator.return?.()));
  return streams.map(stream => stream.items);
}

async function run(
  t,
  {seconds = 40, gop, start = 1.5, end = 37.2, cache, now, onEncode, metrics, maxBufferedBytes, audioFilter} = {},
) {
  const native = batchEncoders(t, onEncode);
  native.decoders = packetFrames(t);
  const track = await sourceTrack(t, seconds, gop);
  const settings = await readVideoEncodingSettings(track);
  const audio = audioItems(start, end).filter(audioFilter ?? (() => true));
  const pipeline = encodeVideoRangeChunked(track, {
    start,
    end: () => end,
    settings,
    cache,
    audio: [fromArray(audio)],
    probe: {warmupMs: 0, windowMs: 20},
    now: now?.(native),
    metrics,
    maxBufferedBytes,
  });
  return {native, audio, pipeline};
}

function assertContiguous(packets, start, end) {
  const first = Math.round(start * FPS),
    count = Math.ceil(end * FPS - 1e-6) - first;
  assert.equal(packets.length, count, '每帧只出现一次');
  packets.forEach(({packet}, i) => {
    assert.ok(Math.abs(packet.timestamp - i / FPS) < 1e-9, `第 ${i} 帧时间错位：${packet.timestamp}`);
  });
  const last = packets.at(-1).packet;
  assert.ok(Math.abs(last.timestamp + last.duration - (end - start)) < 1e-9, '末帧按选区终点截断');
  assert.equal(packets[0].packet.type, 'key');
  assert.ok(
    packets.every(item => item.decoderConfig === packets[0].decoderConfig),
    '全片共用一份解码配置',
  );
}

test('分段编码按顺序输出每一帧，音频随锁步读取原样交回', async t => {
  const cache = memoryCache({workers: 2});
  const {native, audio, pipeline} = await run(t, {cache});
  const [video, audioOut] = await mux(pipeline);
  assertContiguous(video, 1.5, 37.2);
  assert.deepEqual(audioOut, audio);
  assert.equal(native.maxActive(), 2, '按缓存的两路同时编码');
  assert.ok(native.encoders.length >= 5, '每段使用独立编码器');
  assert.ok(native.encoders.every(encoder => encoder.state === 'closed'));
  assert.ok(native.frames.every(frame => frame.closed));
  assert.ok(native.decoders.every(decoder => decoder.closed));
  assert.deepEqual(cache.writes, [], '已有缓存时不再探测');
});

test('吞吐随路数增长时逐级加到三路并记住', async t => {
  const cache = memoryCache();
  let time = 0;
  // Virtual clock: each frame costs 1 / active sessions, i.e. perfect scaling.
  const {native, pipeline} = await run(t, {cache, now: native => () => (time += 1 / Math.max(1, native.active()))});
  const [video] = await mux(pipeline);
  assertContiguous(video, 1.5, 37.2);
  assert.equal(native.maxActive(), 3);
  assert.equal(cache.writes.length, 1);
  assert.equal(cache.writes[0].workers, 3);
  assert.ok(cache.writes[0].fps[2] >= cache.writes[0].fps[1] * 1.25);
});

test('多开一路没有提速时退回单路并记住', async t => {
  const cache = memoryCache();
  let time = 0;
  const {native, pipeline} = await run(t, {cache, now: () => () => (time += 1)});
  const [video] = await mux(pipeline);
  assertContiguous(video, 1.5, 37.2);
  assert.equal(native.maxActive(), 2, '只试探过两路');
  assert.deepEqual(
    cache.writes.map(({workers}) => workers),
    [1],
  );
});

test('各段编码器参数集不一致时失败并改回单路，资源全部释放', async t => {
  const cache = memoryCache({workers: 2});
  const {native, pipeline} = await run(t, {
    cache,
    onEncode(encoder, native) {
      if (encoder !== native.encoders[1] || encoder.patched) return;
      encoder.patched = true;
      const output = encoder.callbacks.output;
      const description = new Uint8Array([...decoderConfig.description, 0]);
      encoder.callbacks.output = (chunk, meta) =>
        output(chunk, meta?.decoderConfig ? {decoderConfig: {...meta.decoderConfig, description}} : meta);
    },
  });
  await assert.rejects(mux(pipeline), /参数不一致/);
  assert.deepEqual(cache.writes, [{sequential: true}]);
  assert.ok(native.encoders.every(encoder => encoder.state === 'closed'));
  assert.ok(native.frames.every(frame => frame.closed));
  assert.ok(native.decoders.every(decoder => decoder.closed));
});

test('取消时立即停止所有分段并释放资源', async t => {
  const controller = new AbortController(),
    reason = new Error('用户取消');
  const native = batchEncoders(t, () => {
    if (native.encoders.length === 2 && !controller.signal.aborted) controller.abort(reason);
  });
  const created = packetFrames(t);
  const track = await sourceTrack(t, 40);
  const settings = await readVideoEncodingSettings(track);
  const pipeline = encodeVideoRangeChunked(track, {
    start: 0,
    end: 39,
    settings,
    signal: controller.signal,
    cache: memoryCache({workers: 2}),
  });
  await assert.rejects(mux({video: pipeline.video, audio: pipeline.audio}), error => error === reason);
  assert.ok(native.encoders.every(encoder => encoder.state === 'closed'));
  assert.ok(native.frames.every(frame => frame.closed));
  assert.ok(created.every(decoder => decoder.closed));
});

test('没有后续关键帧时退化为单段流式解码，排队数据受内存上限约束', async t => {
  const metrics = createExportMetrics(),
    cap = 64 * frameBytes.byteLength;
  const {native, pipeline} = await run(t, {
    gop: 40 * FPS,
    start: 0,
    end: 39,
    cache: memoryCache({workers: 3}),
    metrics,
    maxBufferedBytes: cap,
  });
  const [video] = await mux(pipeline);
  assertContiguous(video, 0, 39);
  const {counters, gauges} = metrics.snapshot();
  assert.equal(counters.encodeChunks, 1);
  assert.ok(gauges.chunkQueueBytes.peak <= cap + frameBytes.byteLength, `排队 ${gauges.chunkQueueBytes.peak}`);
  assert.equal(native.maxActive(), 1);
  assert.ok(native.decoders.every(decoder => decoder.closed));
});

for (const [name, audioFilter] of [
  ['音频提前结束', item => item.packet.timestamp < 4.5],
  ['音频中间长时间空缺', item => item.packet.timestamp < 3.5 || item.packet.timestamp > 28.5],
  ['音频晚于画面开始', item => item.packet.timestamp > 20.5],
])
  test(`${name}时单路分段编码不会互相等待卡死`, {timeout: 20000}, async t => {
    const {audio, pipeline} = await run(t, {cache: memoryCache({workers: 1}), audioFilter});
    const [video, audioOut] = await mux(pipeline);
    assertContiguous(video, 1.5, 37.2);
    assert.deepEqual(audioOut, audio);
  });

test('混流器在首次读取前就放弃时停止所有分段', async t => {
  const {native, pipeline} = await run(t, {cache: memoryCache({workers: 2})});
  await new Promise(resolve => setTimeout(resolve, 20));
  await pipeline.video.return();
  await Promise.all(pipeline.audio.map(iterator => iterator.return()));
  assert.ok(native.encoders.every(encoder => encoder.state === 'closed'));
  assert.ok(native.frames.every(frame => frame.closed));
  assert.ok(native.decoders.every(decoder => decoder.closed));
});
