import {test} from 'node:test';
import assert from 'node:assert/strict';
import {
  Output,
  BufferTarget,
  Mp4OutputFormat,
  EncodedVideoPacketSource,
  EncodedAudioPacketSource,
  EncodedPacket,
  Input,
  BufferSource,
  MP4,
  EncodedPacketSink,
} from 'mediabunny';
import {planVideoCut, trimPrecise} from '../../../src/media/smart-trim.js';
import {createAvcNormalizer} from '../../../src/media/avc-packets.js';
import {config} from '../support/synthetic-frame.mjs';

const decoderConfig = {...config, description: new Uint8Array(Buffer.from(config.description, 'base64'))};
async function fixture(withAudio = false) {
  const output = new Output({format: new Mp4OutputFormat({fastStart: false}), target: new BufferTarget()});
  const source = new EncodedVideoPacketSource('avc');
  output.addVideoTrack(source);
  const audio = withAudio && new EncodedAudioPacketSource('aac');
  if (audio) output.addAudioTrack(audio);
  await output.start();
  for (let i = 0; i < 300; i++) {
    const key = i % 60 === 0;
    await source.add(
      new EncodedPacket(new Uint8Array([0, 0, 0, 2, key ? 0x65 : 0x41, 0x88]), key ? 'key' : 'delta', i / 30, 1 / 30),
      {decoderConfig},
    );
  }
  if (audio) {
    for (let i = 0; i < 469; i++)
      await audio.add(
        new EncodedPacket(
          new Uint8Array([0x21, 0x10, 0x04, 0x60, 0x8c, 0x1c]),
          i % 2 ? 'delta' : 'key',
          (i * 1024) / 48000,
          1024 / 48000,
        ),
        {
          decoderConfig: {
            codec: 'mp4a.40.2',
            sampleRate: 48000,
            numberOfChannels: 2,
            description: new Uint8Array([0x11, 0x90]),
          },
        },
      );
    audio.close();
  }
  source.close();
  await output.finalize();
  return new Input({source: new BufferSource(output.target.buffer), formats: [MP4]});
}

for (const [start, end, headEnd, tailStart, middle] of [
  [0.125, 7.875, 2, 6, true],
  [2.1, 3.9, 3.9, 3.9, false],
  [2, 6, 2, 6, true],
  [1.25, 10, 2, 10, true],
]) {
  test(`裁剪规划按独立 GOP 边界而不是下载分片切割：${start}–${end}`, async () => {
    const input = await fixture();
    try {
      const track = await input.getPrimaryVideoTrack(),
        normalizer = createAvcNormalizer(await track.getDecoderConfig());
      const plan = await planVideoCut(track, {start, end, normalizer});
      assert.equal(plan.headEnd, headEnd);
      assert.equal(plan.tailStart, tailStart);
      assert.equal(Boolean(plan.first), middle);
    } finally {
      input.dispose();
    }
  });
}

test('音频预热从独立包开始，兼容关键包与依赖包交替的 AAC 轨道', async () => {
  const input = await fixture(true);
  try {
    const blob = await trimPrecise(input, {start: 2, end: 6});
    const actual = new Input({source: new BufferSource(await blob.arrayBuffer()), formats: [MP4]});
    try {
      const audio = await actual.getPrimaryAudioTrack(),
        first = await new EncodedPacketSink(audio).getFirstPacket();
      assert.equal(first.type, 'key');
      assert.ok(first.timestamp < 0, '预热包使用 MP4 编辑列表裁掉，不移动实际声音');
      assert.ok(Math.abs((await actual.computeDuration()) - 4) < 0.001);
    } finally {
      actual.dispose();
    }
  } finally {
    input.dispose();
  }
});

test('精确关键帧边界无需浏览器编码器，保持全部原始包并保留输入所有权', async () => {
  const input = await fixture();
  try {
    const events = [],
      blob = await trimPrecise(input, {
        start: 2,
        end: 6,
        onProgress: (progress, detail) => events.push({progress, ...detail}),
      });
    const actual = new Input({source: new BufferSource(await blob.arrayBuffer()), formats: [MP4]});
    try {
      assert.equal(await actual.computeDuration(), 4);
      const track = await actual.getPrimaryVideoTrack(),
        packets = [];
      for await (const packet of new EncodedPacketSink(track).packets()) packets.push(packet);
      assert.equal(packets.length, 120);
      assert.equal(packets[0].timestamp, 0);
      assert.equal(events.at(-1).copiedFrames, 120);
      assert.equal(events.at(-1).encodedFrames, 0);
      assert.ok(events.every((event, i) => !i || event.progress >= events[i - 1].progress));
      assert.equal(await input.computeDuration(), 10);
    } finally {
      actual.dispose();
    }
  } finally {
    input.dispose();
  }
});

for (const codec of ['opus', 'mp3']) {
  test(`不把未支持的 ${codec} 音轨静默丢掉或输出时间偏移的重编码声音`, async () => {
    const input = {
      getTracks: async () => [
        {type: 'video', getCodec: async () => 'avc'},
        {type: 'audio', getCodec: async () => codec},
      ],
    };
    await assert.rejects(trimPrecise(input, {start: 0, end: 1}), /AAC/);
  });
}

test('轨道首帧存在正偏移且从 0 开始导出时，跳过空头部重编码并保持无损直拷', async () => {
  const output = new Output({format: new Mp4OutputFormat({fastStart: false}), target: new BufferTarget()});
  const source = new EncodedVideoPacketSource('avc');
  output.addVideoTrack(source);
  await output.start();
  const offset = 0.023;
  for (let i = 0; i < 120; i++) {
    const key = i % 60 === 0;
    await source.add(
      new EncodedPacket(
        new Uint8Array([0, 0, 0, 2, key ? 0x65 : 0x41, 0x88]),
        key ? 'key' : 'delta',
        offset + i / 30,
        1 / 30,
      ),
      {decoderConfig},
    );
  }
  source.close();
  await output.finalize();
  const input = new Input({source: new BufferSource(output.target.buffer), formats: [MP4]});
  try {
    const track = await input.getPrimaryVideoTrack();
    const normalizer = createAvcNormalizer(await track.getDecoderConfig());
    const plan = await planVideoCut(track, {start: 0, end: 4.1, normalizer});
    assert.equal(plan.headEnd, 0, '首帧之前无画面时不应规划头部重编码');
    assert.equal(plan.tailStart, 4.1);
    assert.ok(plan.first);
    const diagnostics = [],
      events = [];
    const blob = await trimPrecise(input, {
      start: 0,
      end: 4.1,
      onDiagnostic: detail => diagnostics.push(detail),
      onProgress: (progress, detail) => events.push({progress, ...detail}),
    });
    assert.deepEqual(diagnostics, []);
    assert.equal(events.at(-1).copiedFrames, 120);
    assert.equal(events.at(-1).encodedFrames, 0);
    const actual = new Input({source: new BufferSource(await blob.arrayBuffer()), formats: [MP4]});
    try {
      const actualTrack = await actual.getPrimaryVideoTrack();
      const packets = [];
      for await (const packet of new EncodedPacketSink(actualTrack).packets()) packets.push(packet);
      assert.equal(packets.length, 120);
      assert.ok(Math.abs(packets[0].timestamp - offset) < 0.001);
    } finally {
      actual.dispose();
    }
  } finally {
    input.dispose();
  }
});

test('DASH 分段 MP4 带 B 帧且末显示帧标称时长超出下一关键帧 1ms 时，裁剪时长而不回退重编码', async () => {
  // Build two fMP4 moofs (59 frames each at 1000Hz 60fps) with trailing B-frame
  // reordering so the max-PTS frame sits 2 packets before the end of moof 0 and
  // its trun duration (17ms) overshoots moof 1's IDR (16ms gap) by 1ms.
  const frameTime = index => Math.round((index * 1000) / 60) / 1000;
  const output = new Output({
    format: new Mp4OutputFormat({fastStart: 'fragmented', minimumFragmentDuration: 0.9}),
    target: new BufferTarget(),
  });
  const source = new EncodedVideoPacketSource('avc');
  output.addVideoTrack(source);
  await output.start();
  const idrData = new Uint8Array([0, 0, 0, 2, 0x65, 0x88]);
  const deltaData = new Uint8Array([0, 0, 0, 2, 0x41, 0x88]);
  for (let gop = 0; gop < 3; gop++) {
    const base = gop * 59;
    // Emit frames 0..55 in order, then reorder the last 3 frames as P(58), B(56), B(57).
    const order = [...Array.from({length: 56}, (_, i) => i), 58, 56, 57];
    for (const rel of order) {
      const idx = base + rel;
      const t = frameTime(idx);
      const dur = rel === 58 ? frameTime(idx) - frameTime(idx - 1) : frameTime(idx + 1) - t;
      const key = rel === 0;
      await source.add(new EncodedPacket(key ? idrData : deltaData, key ? 'key' : 'delta', t, dur), {decoderConfig});
    }
  }
  source.close();
  await output.finalize();
  const input = new Input({source: new BufferSource(output.target.buffer), formats: [MP4]});
  try {
    const track = await input.getPrimaryVideoTrack();
    const sink = new EncodedPacketSink(track);
    const firstKey = await sink.getFirstKeyPacket({verifyKeyPackets: true});
    const secondKey = await sink.getNextKeyPacket(firstKey, {verifyKeyPackets: true});
    const start = firstKey.timestamp;
    const end = secondKey.timestamp;
    const diagnostics = [],
      events = [];
    const blob = await trimPrecise(input, {
      start,
      end,
      onDiagnostic: detail => diagnostics.push(detail),
      onProgress: (progress, detail) => events.push({progress, ...detail}),
    });
    assert.deepEqual(diagnostics, [], '1ms 末帧标称时长溢出不应触发跨边界回退');
    assert.equal(events.at(-1).copiedFrames, 59);
    assert.equal(events.at(-1).encodedFrames, 0);
    const actual = new Input({source: new BufferSource(await blob.arrayBuffer()), formats: [MP4]});
    try {
      const actualTrack = await actual.getPrimaryVideoTrack();
      const packets = [];
      for await (const packet of new EncodedPacketSink(actualTrack).packets()) packets.push(packet);
      assert.equal(packets.length, 59);
      assert.ok(Math.abs((await actual.computeDuration()) - (end - start)) < 0.02);
    } finally {
      actual.dispose();
    }
  } finally {
    input.dispose();
  }
});

test('smartTrim 遇到真正跨边界帧或超限时长溢出时，仍触发回退并上报包级诊断信息', async () => {
  const idrData = new Uint8Array([0, 0, 0, 2, 0x65, 0x88]);
  const deltaData = new Uint8Array([0, 0, 0, 2, 0x41, 0x88]);
  const splitMoof = data => {
    let cursor = 0;
    while (cursor < data.length) {
      const size = new DataView(data.buffer, data.byteOffset + cursor).getUint32(0);
      if (new TextDecoder().decode(data.subarray(cursor + 4, cursor + 8)) === 'moof') {
        return [data.slice(0, cursor), data.slice(cursor)];
      }
      cursor += size;
    }
    throw new Error('Missing moof');
  };
  const makeFragment = async (startTs, corruptLast) => {
    const output = new Output({format: new Mp4OutputFormat({fastStart: 'fragmented'}), target: new BufferTarget()});
    const source = new EncodedVideoPacketSource('avc');
    output.addVideoTrack(source);
    await output.start();
    for (let i = 0; i < 30; i++) {
      let ts = startTs + i / 30;
      let dur = 1 / 30;
      if (corruptLast && i === 29) ({ts, dur} = corruptLast(ts, dur));
      await source.add(new EncodedPacket(i === 0 ? idrData : deltaData, i === 0 ? 'key' : 'delta', ts, dur), {
        decoderConfig,
      });
    }
    source.close();
    await output.finalize();
    return splitMoof(new Uint8Array(output.target.buffer));
  };
  for (const [label, corruptLast, expectedBoundary] of [
    ['跨尾边界 PTS', (ts, dur) => ({ts: ts + 0.05, dur}), 'tail_ts'],
    ['异常大幅 duration 溢出', (ts, dur) => ({ts, dur: dur + 0.1}), 'tail_duration'],
  ]) {
    const [init, moof0] = await makeFragment(0, corruptLast);
    const [, moof1] = await makeFragment(1, null);
    const combined = new Uint8Array(init.length + moof0.length + moof1.length);
    combined.set(init, 0);
    combined.set(moof0, init.length);
    combined.set(moof1, init.length + moof0.length);
    const input = new Input({source: new BufferSource(combined), formats: [MP4]});
    try {
      const track = await input.getPrimaryVideoTrack();
      const sink = new EncodedPacketSink(track);
      const firstKey = await sink.getFirstKeyPacket({verifyKeyPackets: true});
      const secondKey = await sink.getNextKeyPacket(firstKey, {verifyKeyPackets: true});
      const diagnostics = [];
      // Node lacks WebCodecs VideoDecoder so fallback full encode rejects after reporting diagnostics.
      await assert.rejects(
        trimPrecise(input, {
          start: firstKey.timestamp,
          end: secondKey.timestamp,
          onDiagnostic: detail => diagnostics.push(detail),
        }),
      );
      assert.equal(diagnostics.length, 1, `${label} 必须触发回退诊断`);
      assert.equal(diagnostics[0].spliceFallbackReason, '关键帧之间存在跨边界画面引用');
      assert.equal(diagnostics[0].spliceFallbackPath, 'smart');
      assert.equal(diagnostics[0].spliceBoundary, expectedBoundary);
      assert.equal(typeof diagnostics[0].splicePacketTs, 'number');
      assert.equal(typeof diagnostics[0].spliceUpperBound, 'number');
    } finally {
      input.dispose();
    }
  }
});
