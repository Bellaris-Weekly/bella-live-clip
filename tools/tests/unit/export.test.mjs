import {createExportMetrics} from '../../../src/media/export-metrics.js';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {
  Output,
  BufferTarget,
  Mp4OutputFormat,
  MpegTsOutputFormat,
  EncodedVideoPacketSource,
  EncodedAudioPacketSource,
  EncodedPacket,
  EncodedPacketSink,
  Input,
  BlobSource,
  MP4,
} from 'mediabunny';
import {exportSelection} from '../support/clip-export.mjs';
import {saveRecording} from '../../../src/media/recording.js';
import {avccUnits} from '../../../src/media/avc-packets.js';
import {RequestError} from '../../../src/services/retry-request.js';
import {config, frame} from '../support/synthetic-frame.mjs';

const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return {promise, resolve, reject};
};
const videoConfig = {...config, description: new Uint8Array(Buffer.from(config.description, 'base64'))};
const videoFrame = new Uint8Array(Buffer.from(frame, 'base64'));
// One stereo AAC-LC silent packet generated with FFmpeg; no downloaded media.
const audioConfig = {
  codec: 'mp4a.40.2',
  sampleRate: 48000,
  numberOfChannels: 2,
  description: new Uint8Array([0x11, 0x90]),
};
const audioFrame = new Uint8Array([0x21, 0x10, 0x04, 0x60, 0x8c, 0x1c]);

async function fixture(offset = 0, kind = 'plain') {
  const output = new Output({
    format: kind === 'ts' ? new MpegTsOutputFormat() : new Mp4OutputFormat({fastStart: 'fragmented'}),
    target: new BufferTarget(),
  });
  const video = new EncodedVideoPacketSource('avc'),
    audio = new EncodedAudioPacketSource('aac');
  output.addVideoTrack(video);
  output.addAudioTrack(audio);
  await output.start();
  await Promise.all([
    (async () => {
      for (let i = 0; i < 60; i++)
        await video.add(new EncodedPacket(videoFrame, 'key', offset + i / 30, 1 / 30), {decoderConfig: videoConfig});
      video.close();
    })(),
    (async () => {
      for (let i = 0; i < 93; i++)
        await audio.add(new EncodedPacket(audioFrame, 'key', offset + (i * 1024) / 48000, 1024 / 48000), {
          decoderConfig: audioConfig,
        });
      audio.close();
    })(),
  ]);
  await output.finalize();
  return new Uint8Array(output.target.buffer);
}
function split(data) {
  let cursor = 0;
  while (cursor < data.length) {
    const size = new DataView(data.buffer, data.byteOffset + cursor).getUint32(0);
    if (new TextDecoder().decode(data.subarray(cursor + 4, cursor + 8)) === 'moof')
      return [data.slice(0, cursor), data.slice(cursor)];
    cursor += size;
  }
  throw new Error('Missing moof');
}
async function sampleApi(kind, absolute = false) {
  const files = new Map(),
    segments = [];
  for (let i = 0; i < 6; i++) {
    const data = await fixture(10 + (absolute ? 2 * i : 0), kind);
    segments.push({url: `part${i}`, duration: 2});
    if (kind === 'map') {
      const [map, media] = split(data);
      files.set('map', map);
      files.set(`part${i}`, media);
    } else files.set(`part${i}`, data);
  }
  const starts = [],
    finishes = [];
  let active = 0,
    received = 0,
    peak = 0;
  return {
    starts,
    finishes,
    segments,
    get received() {
      return received;
    },
    get peak() {
      return peak;
    },
    get active() {
      return active;
    },
    groups: [{start: 100, streamEnd: 112, segments, map: kind === 'map' ? {url: 'map'} : null}],
    async request(url, {signal}) {
      starts.push(url);
      active++;
      peak = Math.max(peak, active);
      try {
        signal?.throwIfAborted();
        await this.beforeRead?.(url, signal);
        signal?.throwIfAborted();
        const data = files.get(url);
        finishes.push(url);
        received += data.byteLength;
        return {data: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)};
      } finally {
        active--;
      }
    },
  };
}
async function inspect(blob) {
  const input = new Input({source: new BlobSource(blob), formats: [MP4]});
  try {
    const tracks = await input.getTracks(),
      counts = {};
    for (const track of tracks) {
      let count = 0;
      for await (const packet of new EncodedPacketSink(track).packets()) {
        assert.ok(packet.data.length);
        count++;
      }
      counts[track.type] = count;
    }
    return {counts, duration: await input.computeDuration()};
  } finally {
    input.dispose();
  }
}

for (const [kind, absolute] of [
  ['plain', false],
  ['map', true],
  ['ts', true],
]) {
  test(`整场直接复制音视频包，清单偏差不改变实际帧数和时长（${kind}）`, async () => {
    const api = await sampleApi(kind, absolute),
      writes = [];
    let opened = 0,
      closed = 0;
    const file = {
      async createWritable() {
        opened++;
        return {
          async write(chunk) {
            writes.push({...chunk, data: chunk.data.slice()});
          },
          async close() {
            closed++;
          },
          async abort() {
            assert.fail('export should not abort');
          },
        };
      },
    };
    api.groups[0].segments.forEach(segment => (segment.duration = 1.8));
    const metrics = createExportMetrics();
    await saveRecording(api, api.groups, file, {metrics});
    assert.equal(metrics.snapshot().stages.mediaRequest.count, api.starts.length);
    assert.equal(metrics.snapshot().counters.mediaRequestBytes, api.received);
    assert.deepEqual(metrics.snapshot().gauges.activeRequests, {current: 0, peak: api.peak});
    const bytes = new Uint8Array(Math.max(...writes.map(chunk => chunk.position + chunk.data.length)));
    for (const chunk of writes) bytes.set(chunk.data, chunk.position);
    const result = await inspect(new Blob([bytes]));
    assert.deepEqual(result.counts, {video: 360, audio: 558});
    assert.ok(Math.abs(result.duration - 12) < 0.05);
    assert.equal(opened, 1);
    assert.equal(closed, 1);
    assert.equal(
      api.starts.length,
      new Set(api.starts).size,
      'completed segments and shared init map must not be fetched again',
    );
    const input = new Input({source: new BlobSource(new Blob([bytes])), formats: [MP4]});
    try {
      for (const track of await input.getTracks())
        for await (const packet of new EncodedPacketSink(track).packets()) {
          if (track.type === 'video') {
            const pictures = data => avccUnits(data, 4).filter(unit => (unit[0] & 31) >= 1 && (unit[0] & 31) <= 5);
            assert.deepEqual(
              pictures(packet.data),
              pictures(videoFrame),
              'encoded picture payload must remain byte-identical',
            );
          } else assert.deepEqual(packet.data, audioFrame, 'encoded audio must remain byte-identical');
        }
    } finally {
      input.dispose();
    }
  });
}

for (const [kind, absolute] of [
  ['plain', false],
  ['map', true],
  ['ts', false],
]) {
  test(`选区在后续分片下载时已开始处理，保留音视频和时间轴（${kind}）`, async () => {
    const api = await sampleApi(kind, absolute),
      slow = deferred(),
      events = [];
    let overlapped = false;
    api.beforeRead = async url => {
      if (url === 'part1') await slow.promise;
    };
    const outputs = await exportSelection(
      api,
      {start: 90},
      api.groups,
      {start: 10, end: 22},
      {
        onProgress(event) {
          events.push(event);
          if (event.processing > 0 && !overlapped) {
            overlapped = true;
            try {
              assert.ok(api.starts.includes('part1'), '下一片应已经开始下载');
              assert.ok(!api.finishes.includes('part1'), '处理开始时下一片仍在下载');
            } finally {
              slow.resolve();
            }
          }
        },
      },
    );
    assert.ok(overlapped);
    assert.ok(api.peak <= 8, '前向下载并发必须有界');
    assert.equal(
      api.starts.length,
      new Set(api.starts).size,
      `两轨同时读片和尾部探测不能重复下载：${api.starts.slice(0, 30)}`,
    );
    assert.deepEqual(
      outputs.map(output => [output.start, output.end]),
      [[10, 22]],
    );
    const media = await inspect(outputs[0].blob);
    assert.ok(Math.abs(media.duration - 12) < 0.05);
    assert.deepEqual(media.counts, {video: 360, audio: 558});
    assert.equal(events.at(-1).progress, 1);
    assert.equal(events.at(-1).phase, 'complete');
    assert.equal(events.at(-1).metrics.stages.mediaRequest.count, api.starts.length);
    assert.equal(events.at(-1).metrics.counters.mediaRequestBytes, events.at(-1).bytes);
    assert.deepEqual(events.at(-1).metrics.gauges.activeRequests, {current: 0, peak: api.peak});
    assert.deepEqual(events.at(-1).metrics.gauges.downloadConcurrency, {current: 8, peak: 8});
    assert.equal(events.at(-1).downloaded, kind === 'map' ? 7 : 6);
    assert.ok(
      events.slice(0, -1).every(event => event.progress < 1),
      '只有已完成封装才能到 100%',
    );
    assert.ok(
      events.every((event, index) => !index || event.progress >= events[index - 1].progress),
      '并行进度不能倒退',
    );
  });
}

test('packet bursts keep exact final export counters without emitting a snapshot for every packet', async t => {
  const api = await sampleApi('plain'),
    events = [];
  t.mock.method(performance, 'now', () => 0);
  const outputs = await exportSelection(
    api,
    {start: 90},
    api.groups,
    {start: 10, end: 22},
    {
      onProgress: event => events.push(event),
    },
  );
  assert.ok(events.length < 15, `${events.length} snapshots in a single clock tick`);
  assert.ok(events.some(event => event.processing > 0 && event.progress < 1));
  const final = events.at(-1);
  assert.equal(final.phase, 'complete');
  assert.equal(final.progress, 1);
  assert.equal(final.downloaded, 6);
  assert.equal(final.metrics.counters.mediaRequestBytes, final.bytes);
  assert.deepEqual((await inspect(outputs[0].blob)).counts, {video: 360, audio: 558});
});

for (const reason of ['abort', 'network', 'processing']) {
  test(`并行导出${reason}失败终止待下载请求，立即重试可成功`, async () => {
    const api = await sampleApi('plain'),
      controller = new AbortController(),
      began = deferred(),
      failure = new Error(reason);
    let pendingAborted = false,
      interrupted = false;
    api.beforeRead = async (url, signal) => {
      if (url === 'part1') {
        began.resolve();
        await new Promise((resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              pendingAborted = true;
              reject(signal.reason);
            },
            {once: true},
          );
        });
      }
      if (reason === 'network' && url === 'part2') {
        await began.promise;
        throw failure;
      }
    };
    const events = [];
    await assert.rejects(
      exportSelection(
        api,
        {start: 90},
        api.groups,
        {start: 10, end: 22},
        {
          signal: controller.signal,
          onProgress(event) {
            events.push(event);
            if (event.processing > 0 && !interrupted && reason !== 'network') {
              interrupted = true;
              if (reason === 'abort') controller.abort(failure);
              else throw failure;
            }
          },
        },
      ),
      error => error === failure,
    );
    assert.ok(pendingAborted);
    assert.equal(api.active, 0);
    assert.ok(events.every(event => event.progress < 1));
    api.beforeRead = undefined;
    const retry = await exportSelection(api, {start: 90}, api.groups, {start: 10, end: 22});
    assert.equal((await inspect(retry[0].blob)).counts.video, 360);
  });
}

test('选区预读网络失败会等待重连，保持处理进度并完成同一次导出', async () => {
  const api = await sampleApi('plain'),
    events = [];
  let attempts = 0;
  api.beforeRead = async url => {
    if (url === 'part1' && attempts++ === 0) throw new RequestError('connection lost', {retryable: true});
  };
  const outputs = await exportSelection(
    api,
    {start: 90},
    api.groups,
    {start: 10, end: 22},
    {onProgress: event => events.push(event)},
  );
  assert.ok(events.some(event => event.reconnecting > 0));
  assert.equal(events.at(-1).reconnecting, 0);
  assert.equal(events.at(-1).progress, 1);
  assert.equal((await inspect(outputs[0].blob)).counts.video, 360);
  assert.equal(api.starts.filter(url => url === 'part1').length, 2);
  assert.equal(events.at(-1).metrics.stages.mediaRequest.count, api.starts.length);
  assert.equal(events.at(-1).metrics.counters.mediaRequestBytes, events.at(-1).bytes);
  assert.equal(events.at(-1).metrics.gauges.activeRequests.current, 0);
  assert.equal(api.finishes.length, new Set(api.finishes).size);
});

test('尾部清单时长高估时按真实数据夹紧，进度跨多个输出累计', async () => {
  const api = await sampleApi('plain');
  const first = {
    ...api.groups[0],
    segments: api.segments.map((segment, index) => ({...segment, duration: index === 5 ? 2.8 : 2})),
    streamEnd: 113,
  };
  const second = {...api.groups[0], start: 115, streamEnd: 127};
  const events = [];
  const outputs = await exportSelection(
    api,
    {start: 90},
    [first, second],
    {start: 10, end: 37},
    {onProgress: event => events.push(event)},
  );
  assert.deepEqual(
    outputs.map(output => [output.start, output.end]),
    [
      [10, 22.8],
      [25, 37],
    ],
  );
  assert.ok(events.every((event, index) => !index || event.progress >= events[index - 1].progress));
  assert.equal(events.filter(event => event.progress === 1).length, 1);
  assert.equal(events.at(-1).downloaded, 6, '跨输出复用的资源只累计一次完成数');
  for (const output of outputs) assert.equal((await inspect(output.blob)).counts.video, 360);
});

function markAudioDependent(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  function boxes(start, end) {
    const result = [];
    for (let at = start; at < end;) {
      const size = view.getUint32(at);
      assert.ok(size >= 8);
      result.push({at, size, type: new TextDecoder().decode(bytes.subarray(at + 4, at + 8))});
      at += size;
    }
    return result;
  }
  let changed = 0;
  for (const moof of boxes(0, bytes.length).filter(b => b.type === 'moof'))
    for (const traf of boxes(moof.at + 8, moof.at + moof.size).filter(b => b.type === 'traf')) {
      const children = boxes(traf.at + 8, traf.at + traf.size),
        header = children.find(b => b.type === 'tfhd');
      if (view.getUint32(header.at + 12) !== 2) continue;
      const flags = view.getUint32(header.at + 8) & 0xffffff;
      let cursor = header.at + 16;
      for (const [flag, size] of [
        [1, 8],
        [2, 4],
        [8, 4],
        [16, 4],
      ])
        if (flags & flag) cursor += size;
      if (flags & 32) {
        view.setUint32(cursor, view.getUint32(cursor) | 0x10000);
        changed++;
      }
      for (const run of children.filter(b => b.type === 'trun')) {
        const flags = view.getUint32(run.at + 8) & 0xffffff,
          count = view.getUint32(run.at + 12);
        let cursor = run.at + 16;
        if (flags & 1) cursor += 4;
        if (flags & 4) {
          view.setUint32(cursor, view.getUint32(cursor) | 0x10000);
          cursor += 4;
          changed++;
        }
        for (let i = 0; i < count; i++) {
          if (flags & 0x100) cursor += 4;
          if (flags & 0x200) cursor += 4;
          if (flags & 0x400) {
            view.setUint32(cursor, view.getUint32(cursor) | 0x10000);
            cursor += 4;
            changed++;
          }
          if (flags & 0x800) cursor += 4;
        }
      }
    }
  assert.ok(changed);
  return bytes;
}

test('AAC 容器误标依赖包时仍保留全部声音，不把音频首包当作损坏 GOP 丢弃', async () => {
  const data = markAudioDependent(await fixture()),
    writes = [];
  const input = new Input({source: new BlobSource(new Blob([data])), formats: [MP4]});
  try {
    assert.equal(
      (await new EncodedPacketSink(await input.getPrimaryAudioTrack()).getFirstPacket({verifyKeyPackets: true})).type,
      'delta',
      '真实复现容器误标且 verifyKeyPackets 不纠正的音频首包',
    );
  } finally {
    input.dispose();
  }
  await saveRecording({request: async () => ({data: data.buffer})}, [{segments: [{url: 'sample', duration: 2}]}], {
    async createWritable() {
      return {
        async write(chunk) {
          writes.push({...chunk, data: chunk.data.slice()});
        },
        async close() {},
        async abort() {
          assert.fail('cannot abort');
        },
      };
    },
  });
  const bytes = new Uint8Array(Math.max(...writes.map(c => c.position + c.data.length)));
  for (const c of writes) bytes.set(c.data, c.position);
  const output = new Input({source: new BlobSource(new Blob([bytes])), formats: [MP4]});
  try {
    let count = 0;
    for await (const p of new EncodedPacketSink(await output.getPrimaryAudioTrack()).packets()) {
      assert.equal(p.type, 'key');
      assert.deepEqual(p.data, audioFrame);
      assert.ok(Math.abs(p.timestamp - (count * 1024) / 48000) < 0.00001);
      count++;
    }
    assert.equal(count, 93);
    assert.ok(await output.getPrimaryVideoTrack());
  } finally {
    output.dispose();
  }
});

for (const [kind, absolute] of [
  ['plain', true],
  ['plain', false],
  ['map', true],
  ['ts', true],
]) {
  for (const duration of [1.8, 1.95])
    test(`选区统一真实时间线：${kind} ${absolute ? '连续' : '重置'}时间戳，清单 ${duration} 秒`, async () => {
      const api = await sampleApi(kind, absolute);
      api.segments.forEach(segment => (segment.duration = duration));
      api.groups[0].streamEnd = 100 + duration * 6;
      const outputs = await exportSelection(api, {start: 100}, api.groups, {start: 0, end: duration * 6});
      const media = await inspect(outputs[0].blob);
      assert.deepEqual(media.counts, {video: 360, audio: 558});
      assert.ok(Math.abs(media.duration - 12) < 0.05, '累计清单误差不能改写实际媒体时长');
      const input = new Input({source: new BlobSource(outputs[0].blob), formats: [MP4]});
      try {
        for await (const packet of new EncodedPacketSink(await input.getPrimaryAudioTrack()).packets())
          assert.deepEqual(packet.data, audioFrame);
        for await (const packet of new EncodedPacketSink(await input.getPrimaryVideoTrack()).packets()) {
          const pictures = data => avccUnits(data, 4).filter(unit => (unit[0] & 31) >= 1 && (unit[0] & 31) <= 5);
          assert.deepEqual(pictures(packet.data), pictures(videoFrame));
        }
      } finally {
        input.dispose();
      }
    });
}

for (const duration of [1.8, 2.2])
  test(`后续选区按所在分片映射实际起止，清单 ${duration} 秒`, async () => {
    const api = await sampleApi('plain', true);
    api.segments.forEach(segment => (segment.duration = duration));
    api.groups[0].streamEnd = 100 + duration * 6;
    // Inside segments 2 and 4: real media positions 4.2 and 8.2 regardless
    // of the declared playlist durations. Prefix files need not be downloaded.
    const outputs = await exportSelection(api, {start: 100}, api.groups, {
      start: 2 * duration + 0.2,
      end: 4 * duration + 0.2,
    });
    const media = await inspect(outputs[0].blob);
    assert.equal(media.counts.video, 120);
    assert.ok(Math.abs(media.duration - 4) < 0.05);
    assert.ok(!api.starts.includes('part0'));
    assert.ok(!api.starts.includes('part1'));
  });

for (const failure of ['destination-quota', 'destination-write', 'destination-close', 'cancel'])
  test(`选区 ${failure} 不使用临时文件并会清理未完成的成品`, async () => {
    const {exportSelection: saveSelection} = await import('../../../src/media/export.js');
    const {memoryFile} = await import('../support/memory-file.mjs');
    const api = await sampleApi('plain', true),
      controller = new AbortController();
    const error =
      failure === 'destination-quota' ? new DOMException('quota', 'QuotaExceededError') : new Error(failure);
    const target = memoryFile();
    let tempCreated = 0,
      destRemoved = 0,
      saved = 0;
    const createWritable = target.createWritable;
    target.createWritable = async () => {
      if (failure === 'destination-quota') throw error;
      const writer = await createWritable();
      if (failure === 'destination-write')
        writer.write = async () => {
          throw error;
        };
      if (failure === 'destination-close')
        writer.close = async () => {
          throw error;
        };
      return writer;
    };
    await assert.rejects(
      saveSelection(
        api,
        {start: 100},
        api.groups,
        {start: 0, end: 12},
        {
          signal: controller.signal,
          createTemporary: async () => {
            tempCreated++;
            throw new Error('plain export must not allocate OPFS temporary media');
          },
          createFile: async () => ({
            handle: target,
            name: 'target.mp4',
            async remove() {
              destRemoved++;
            },
          }),
          onSaved() {
            saved++;
          },
          onProgress(event) {
            if (failure === 'cancel' && event.phase === 'processing') controller.abort(error);
          },
        },
      ),
      thrown =>
        failure === 'destination-quota'
          ? /存储空间不足/.test(thrown.message) && thrown.cause === error
          : thrown === error,
    );
    assert.equal(tempCreated, 0);
    assert.equal(saved, 0);
    assert.equal(target.stats.closed, 0);
    assert.equal(destRemoved, 1);
    // Every destination writer that was opened must be aborted, never left half-written.
    assert.equal(target.stats.aborted, target.stats.opened);
  });

test('跨断流后段失败时，已成功保存的前段仍保留并已通知界面，且全程不占用临时文件', async () => {
  const {exportSelection: saveSelection} = await import('../../../src/media/export.js');
  const {memoryFile} = await import('../support/memory-file.mjs');
  const api = await sampleApi('plain', true),
    group = api.groups[0];
  const files = [],
    removed = [],
    saved = [];
  let tempCreated = 0;
  const error = new Error('second file denied');
  await assert.rejects(
    saveSelection(
      api,
      {start: 100},
      [group, {...group, start: 115, streamEnd: 127}],
      {start: 0, end: 27},
      {
        createTemporary: async () => {
          tempCreated++;
          throw new Error('plain export must not allocate OPFS temporary media');
        },
        createFile: async ({index}) => {
          if (index) throw error;
          const handle = memoryFile();
          files.push(handle);
          return {
            handle,
            name: 'first.mp4',
            async remove() {
              removed.push(index);
            },
          };
        },
        onSaved(output) {
          saved.push(output);
        },
      },
    ),
    value => value === error,
  );
  assert.equal(tempCreated, 0);
  assert.equal(saved.length, 1);
  assert.ok(saved[0].bytes > 0);
  assert.equal(files[0].stats.closed, 1);
  assert.deepEqual(removed, []);
});

const missing = () => new RequestError('请求失败（HTTP 404），请重新加载后重试。', {status: 404});

test('整场保存遇到读不到的分片时保留已完成部分，并报告中断原因', async () => {
  const {memoryFile} = await import('../support/memory-file.mjs');
  const api = await sampleApi('plain', true);
  api.beforeRead = url => {
    if (url === 'part4') throw missing();
  };
  const file = memoryFile();
  const result = await saveRecording(api, api.groups, file, {keepPartial: true, concurrency: 1});
  assert.equal(result.saved, true);
  assert.equal(result.stopped, true);
  assert.equal(result.interrupted.status, 404);
  assert.equal(file.stats.closed, 1);
  const saved = await inspect(await file.getFile());
  // The extra prefetch slot sees part4 fail before part3 is consumed. Preserve
  // the three completed parts; unread/unfinished fragments are not salvageable.
  assert.ok(Math.abs(saved.duration - 6) < 0.1, `kept the three completed parts, got ${saved.duration}`);

  const strict = memoryFile();
  await assert.rejects(saveRecording(api, api.groups, strict, {concurrency: 1}), error => error.status === 404);
  assert.equal(strict.stats.closed, 0);
  assert.equal(strict.stats.aborted, 1);
});

test('直播中的录像对尚未生成的分片短暂重试，之后照常保存', async () => {
  const {memoryFile} = await import('../support/memory-file.mjs');
  const api = await sampleApi('plain', true);
  let failures = 0;
  api.beforeRead = url => {
    if (url === 'part5' && !failures++) throw missing();
  };
  const file = memoryFile();
  const result = await saveRecording(api, api.groups, file, {missingRetries: 2, concurrency: 1});
  assert.equal(result.interrupted, undefined);
  assert.equal(result.stopped, false);
  assert.equal(failures, 2);
  assert.ok(Math.abs((await inspect(await file.getFile())).duration - 12) < 0.1);
});

test('只有一个保存位置时，跨断流的选区在下载前就被拒绝；越过断流一点点不算', async () => {
  const api = await sampleApi('plain', true),
    group = api.groups[0];
  const groups = [group, {...group, start: 115, streamEnd: 127}];
  let created = 0;
  await assert.rejects(
    exportSelection(
      api,
      {start: 100},
      groups,
      {start: 0, end: 27},
      {
        maxFiles: 1,
        createTemporary: async () => {
          created++;
        },
      },
    ),
    /断流位置/,
  );
  assert.equal(created, 0);
  assert.equal(api.starts.length, 0);
  const outputs = await exportSelection(api, {start: 100}, groups, {start: 9, end: 15.05}, {maxFiles: 1});
  assert.equal(outputs.length, 1);
});

test('目标文件写入失败时报告浏览器原始错误和失败的操作，而不是清理时的二次错误', async () => {
  const api = await sampleApi('plain', true);
  const lost = new DOMException('A requested file or directory could not be found', 'NotFoundError');
  let aborted = 0;
  const handle = {
    async createWritable() {
      return {
        async write() {
          throw lost;
        },
        async close() {},
        async abort() {
          aborted++;
        },
      };
    },
  };
  const error = await exportSelection(
    api,
    {start: 100},
    api.groups,
    {start: 1, end: 9},
    {
      createFile: async () => ({handle, name: 'lost.mp4', async remove() {}}),
    },
  ).catch(error => error);
  assert.match(error.message, /保存的文件写入失败，/);
  assert.equal(error.cause, lost);
  assert.equal(lost.diagnostic.target, 'destination');
  assert.equal(aborted, 1);
});

test('边界探测并行读取首尾分片与共享初始化头，不重复下载', async () => {
  const api = await sampleApi('map', true);
  const tailStarted = deferred(),
    releaseHead = deferred();
  let headAndTailOverlapped = false;
  api.beforeRead = async url => {
    if (url === 'part1') {
      await tailStarted.promise;
      headAndTailOverlapped = true;
      await releaseHead.promise;
    }
    if (url === 'part4') {
      tailStarted.resolve();
      releaseHead.resolve();
    }
  };
  const outputs = await exportSelection(api, {start: 100}, api.groups, {start: 2.5, end: 9.5});
  assert.ok(headAndTailOverlapped, '首尾分片探测应并行发起');
  assert.equal(api.starts.length, new Set(api.starts).size, '共享 map 与首尾分片不能重复下载');
  assert.ok(Math.abs((await inspect(outputs[0].blob)).duration - 7) < 0.1);
});

test('写入流已出错时，取消输出不会用二次错误替换原因', async () => {
  const {createMediaOutput} = await import('../../../src/media/file-output.js');
  const lost = new DOMException('A requested file or directory could not be found', 'NotFoundError');
  let aborted = 0;
  const fileHandle = {
    async createWritable() {
      return {
        async write() {
          throw lost;
        },
        async close() {},
        async abort() {
          aborted++;
        },
      };
    },
  };
  const session = await createMediaOutput({fileHandle, storageTarget: 'temporary'});
  const source = new EncodedAudioPacketSource('aac');
  session.output.addAudioTrack(source);
  await session.output.start();
  // Large packets fill the 1 MiB write chunks while the output is still muxing.
  let failure;
  try {
    for (let i = 0; i < 20; i++) {
      await source.add(new EncodedPacket(new Uint8Array(400_000), 'key', i, 1), {decoderConfig: audioConfig});
      await new Promise(resolve => setTimeout(resolve, 1));
    }
    await session.finish();
  } catch (error) {
    failure = error;
  }
  assert.equal(failure, lost);
  assert.deepEqual(lost.diagnostic, {operation: 'write', target: 'temporary'});
  await session.cancel(failure);
  assert.equal(aborted, 1);
  assert.ok(failure.suppressed?.every(error => error instanceof TypeError));
});

for (const kind of ['ts', 'map']) {
  test(`流式拼接遇到 60fps 1000Hz 带 B 帧分片末显示帧 1ms 时长估算偏差时，裁剪时长而不回退整段重编码（${kind}）`, async () => {
    // 59 frames per segment at 1000Hz 60fps with trailing B-frame reordering:
    // frame 58 (max PTS) sits at decode index 56 and inherits a 17ms duration
    // (967+17=984ms), while the next segment's IDR starts 16ms later at 983ms.
    const framesPerSegment = 59;
    const segmentCount = 4;
    const files = new Map(),
      segments = [];
    let frameIndex = 0;
    let totalAudioPackets = 0;
    const frameTime = index => Math.round((index * 1000) / 60) / 1000;
    for (let s = 0; s < segmentCount; s++) {
      const startIdx = frameIndex;
      const endIdx = frameIndex + framesPerSegment;
      frameIndex = endIdx;
      const segStart = frameTime(startIdx);
      const segEnd = frameTime(endIdx);
      const output = new Output({
        format: kind === 'ts' ? new MpegTsOutputFormat() : new Mp4OutputFormat({fastStart: 'fragmented'}),
        target: new BufferTarget(),
      });
      const video = new EncodedVideoPacketSource('avc'),
        audio = new EncodedAudioPacketSource('aac');
      output.addVideoTrack(video);
      output.addAudioTrack(audio);
      await output.start();
      await Promise.all([
        (async () => {
          const deltaFrame = new Uint8Array([0, 0, 0, 2, 0x41, 0x88]);
          // Reorder the last 3 frames in fMP4 as P(58), B(56), B(57) to match real streams;
          // MPEG-TS keeps decode order ascending for synthetic non-B NALs.
          const order =
            kind === 'map'
              ? [
                  ...Array.from({length: framesPerSegment - 3}, (_, i) => i),
                  framesPerSegment - 1,
                  framesPerSegment - 3,
                  framesPerSegment - 2,
                ]
              : Array.from({length: framesPerSegment}, (_, i) => i);
          for (const rel of order) {
            const i = startIdx + rel;
            const t = frameTime(i);
            const dur = rel === framesPerSegment - 1 ? frameTime(i) - frameTime(i - 1) : frameTime(i + 1) - t;
            const key = rel === 0;
            await video.add(new EncodedPacket(key ? videoFrame : deltaFrame, key ? 'key' : 'delta', t, dur), {
              decoderConfig: videoConfig,
            });
          }
          video.close();
        })(),
        (async () => {
          const audioStep = 1024 / 48000;
          const firstAudio = Math.ceil(segStart / audioStep);
          const lastAudio = Math.ceil(segEnd / audioStep);
          for (let i = firstAudio; i < lastAudio; i++) {
            totalAudioPackets++;
            await audio.add(new EncodedPacket(audioFrame, 'key', i * audioStep, audioStep), {
              decoderConfig: audioConfig,
            });
          }
          audio.close();
        })(),
      ]);
      await output.finalize();
      const data = new Uint8Array(output.target.buffer);
      segments.push({url: `part${s}`, duration: segEnd - segStart});
      if (kind === 'map') {
        const [map, media] = split(data);
        files.set('map', map);
        files.set(`part${s}`, media);
      } else {
        files.set(`part${s}`, data);
      }
    }
    const starts = [];
    const api = {
      groups: [{start: 0, streamEnd: frameTime(frameIndex), segments, map: kind === 'map' ? {url: 'map'} : null}],
      async request(url, {signal}) {
        starts.push(url);
        signal?.throwIfAborted();
        const data = files.get(url);
        return {data: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)};
      },
    };
    const diagnostics = [],
      progressEvents = [];
    const outputs = await exportSelection(
      api,
      {start: 0},
      api.groups,
      {start: 0, end: frameTime(frameIndex)},
      {
        onDiagnostic: detail => diagnostics.push(detail),
        onProgress: event => progressEvents.push(event),
      },
    );
    assert.deepEqual(diagnostics, [], '分片末显示帧 1ms 估算时长溢出不应触发跨边界回退重编码');
    assert.equal(starts.length, new Set(starts).size, '不应回退并重新下载分片');
    assert.ok(
      progressEvents.every(event => !String(event.message || '').includes('整段编码')),
      '全程不应切入整段重编码',
    );
    const result = await inspect(outputs[0].blob);
    assert.equal(result.counts.video, framesPerSegment * segmentCount);
    assert.equal(result.counts.audio, totalAudioPackets);
    assert.ok(Math.abs(result.duration - frameTime(frameIndex)) < 0.05);
    const actual = new Input({source: new BlobSource(outputs[0].blob), formats: [MP4]});
    try {
      const track = await actual.getPrimaryVideoTrack();
      const pts = [];
      for await (const packet of new EncodedPacketSink(track).packets()) pts.push(packet.timestamp);
      pts.sort((a, b) => a - b);
      for (let i = 1; i < pts.length; i++) {
        assert.ok(pts[i] > pts[i - 1], '重排后帧时间戳应严格递增');
        assert.ok(pts[i] - pts[i - 1] < 0.025, '相邻帧间隔不应出现明显缺口');
      }
    } finally {
      actual.dispose();
    }
  });
}

test('流式拼接遇到真正跨边界帧或超限时长溢出时，仍触发回退并上报包级诊断', async () => {
  const deltaFrame = new Uint8Array([0, 0, 0, 2, 0x41, 0x88]);
  for (const [label, corruptLastFrame, expectedBoundary] of [
    ['末帧 PTS 落在下一关键帧处', (_t, dur) => ({t: 1, dur}), 'tail_ts'],
    ['末帧 duration 溢出超过 50ms', (t, dur) => ({t, dur: dur + 0.1}), 'tail_duration'],
  ]) {
    const files = new Map(),
      segments = [];
    for (let s = 0; s < 3; s++) {
      const output = new Output({
        format: new Mp4OutputFormat({fastStart: 'fragmented'}),
        target: new BufferTarget(),
      });
      const video = new EncodedVideoPacketSource('avc'),
        audio = new EncodedAudioPacketSource('aac');
      output.addVideoTrack(video);
      output.addAudioTrack(audio);
      await output.start();
      await Promise.all([
        (async () => {
          for (let i = 0; i < 30; i++) {
            let t = s + i / 30;
            let dur = 1 / 30;
            if (s === 0 && i === 29) ({t, dur} = corruptLastFrame(t, dur));
            const key = i === 0;
            await video.add(new EncodedPacket(key ? videoFrame : deltaFrame, key ? 'key' : 'delta', t, dur), {
              decoderConfig: videoConfig,
            });
          }
          video.close();
        })(),
        (async () => {
          const step = 1024 / 48000;
          for (let i = Math.ceil(s / step); i < Math.ceil((s + 1) / step); i++) {
            await audio.add(new EncodedPacket(audioFrame, 'key', i * step, step), {decoderConfig: audioConfig});
          }
          audio.close();
        })(),
      ]);
      await output.finalize();
      const [map, media] = split(new Uint8Array(output.target.buffer));
      files.set('map', map);
      files.set(`part${s}`, media);
      segments.push({url: `part${s}`, duration: 1});
    }
    const api = {
      groups: [{start: 0, streamEnd: 3, segments, map: {url: 'map'}}],
      async request(url, {signal}) {
        signal?.throwIfAborted();
        const data = files.get(url);
        return {data: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)};
      },
    };
    const diagnostics = [];
    // Node has no WebCodecs VideoDecoder, so the fallback full re-encode fails after diagnostics are recorded.
    await assert.rejects(
      exportSelection(api, {start: 0}, api.groups, {start: 0, end: 3}, {onDiagnostic: d => diagnostics.push(d)}),
    );
    assert.equal(diagnostics.length, 1, `${label} 必须触发流式回退诊断`);
    assert.equal(diagnostics[0].spliceFallbackReason, '关键帧之间存在跨边界画面引用');
    assert.equal(diagnostics[0].spliceFallbackPath, 'streaming');
    assert.equal(diagnostics[0].spliceBoundary, expectedBoundary);
    assert.equal(typeof diagnostics[0].splicePacketTs, 'number');
    assert.equal(typeof diagnostics[0].spliceUpperBound, 'number');
  }
});
