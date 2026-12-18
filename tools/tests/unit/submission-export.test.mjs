import {createExportMetrics} from '../../../src/media/export-metrics.js';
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
import {config} from '../support/synthetic-frame.mjs';
import {exportSubmission} from '../../../src/media/submission-export.js';
import {RequestError} from '../../../src/services/retry-request.js';
import {openSubmissionMedia} from '../../../src/media/remote-mp4.js';
import {withSegmentIndex} from '../support/indexed-mp4.mjs';
import {createFragmentIndex} from '../../../src/media/mp4-index.js';

test('损坏或层级分段索引明确失败，不能退回全文件扫描', async () => {
  const file = withSegmentIndex(await fixture('video', 6, {fragmented: true}));
  for (const mutate of [
    (view, offset) => view.setUint32(offset + 16, 0),
    (view, offset) => view.setUint32(offset + 32, 0x80000010),
    (view, offset) => view.setUint32(offset + 32, file.bytes.length),
    (view, offset) => view.setUint16(offset + 30, 100),
  ]) {
    const bytes = file.bytes.slice(),
      view = new DataView(bytes.buffer);
    mutate(view, file.indexRange.offset);
    const record = submission(true);
    record.media.video.indexRange = file.indexRange;
    const calls = [];
    await assert.rejects(exportSubmission(transport({video: bytes}, calls), record, {start: 2, end: 6}), /索引无效/);
    assert.equal(calls.length, 2, '只读长度和索引，不能扫描媒体');
  }
  for (const length of [12, 28]) {
    await assert.rejects(createFragmentIndex(new Uint8Array(length), {offset: 0, length}, 100), /索引无效/);
  }
});

test('读取分段索引时可取消，不交付迟到结果或开始媒体下载', async () => {
  const file = withSegmentIndex(await fixture('video', 6, {fragmented: true}));
  const record = submission(true);
  record.media.video.indexRange = file.indexRange;
  const controller = new AbortController(),
    reason = new Error('取消索引读取');
  const read = transport({video: file.bytes}),
    calls = [];
  const operation = exportSubmission(
    async (url, options) => {
      calls.push(options.range);
      const response = await read(url, options);
      if (options.range.length > 1) controller.abort(reason);
      return response;
    },
    record,
    {start: 2, end: 6},
    {signal: controller.signal},
  );
  await assert.rejects(operation, error => error === reason);
  assert.equal(calls.length, 2);
});

for (const [seconds, start, version, timescale, firstOffset] of [
  [60, 42, 0, 1000, 0],
  [100, 82, 1, 48000, 32],
]) {
  test(`SIDX v${version}: ${seconds}秒分段视频靠后精确剪辑不扫描整片，保留时间与画面包`, async () => {
    const file = withSegmentIndex(await fixture('video', 16384, {videoFrames: seconds * 30, fragmented: true}), {
      version,
      timescale,
      firstOffset,
    });
    const record = submission(true);
    record.duration = seconds;
    record.media.video.indexRange = file.indexRange;
    const calls = [],
      events = [];
    const blob = await exportSubmission(
      transport({video: file.bytes}, calls),
      record,
      {start, end: start + 4},
      {onProgress: e => events.push(e)},
    );
    const transferred = calls.reduce((sum, call) => sum + call.range.length, 0);
    assert.ok(transferred < file.bytes.length / 3, `${transferred} / ${file.bytes.length}: 不应沿途预读整个文件`);
    assert.ok(calls.length < 40, `${calls.length}次请求：不能逐个扫描前面的分片`);
    assert.ok(
      events
        .filter(e => e.bytes > 0 && e.progress === 0)
        .every(e => e.phase === 'preparing' || e.phase === 'processing'),
    );
    assert.ok(events.some(e => e.phase === 'processing'));
    assert.equal(events.at(-1).phase, 'complete');
    assert.ok(Math.abs(events.at(-1).estimatedBytes / blob.size - 1) < 0.02);
    const output = new Input({source: new BufferSource(await blob.arrayBuffer()), formats: [MP4]});
    try {
      assert.equal(await output.computeDuration(), 4);
      const packets = [];
      for await (const packet of new EncodedPacketSink(await output.getPrimaryVideoTrack()).packets())
        packets.push(packet);
      assert.equal(packets.length, 120);
      assert.equal(packets[0].timestamp, 0);
      assert.ok(packets.every(packet => packet.byteLength === 16384));
    } finally {
      output.dispose();
    }
  });
}

async function fixture(kind, packetSize = 6, {videoOffset = 0, videoFrames = 300, fragmented = false} = {}) {
  const output = new Output({
    format: new Mp4OutputFormat({fastStart: fragmented ? 'fragmented' : false, minimumFragmentDuration: 2}),
    target: new BufferTarget(),
  });
  const video = kind !== 'audio' && new EncodedVideoPacketSource('avc');
  const audio = kind !== 'video' && new EncodedAudioPacketSource('aac');
  if (video) output.addVideoTrack(video);
  if (audio) output.addAudioTrack(audio);
  await output.start();
  if (video) {
    for (let i = 0; i < videoFrames; i++) {
      const data = new Uint8Array(packetSize);
      data.set([0, 0, 0, 2, i % 60 ? 0x41 : 0x65, 0x88]);
      new DataView(data.buffer).setUint32(0, packetSize - 4);
      await video.add(new EncodedPacket(data, i % 60 ? 'delta' : 'key', videoOffset + i / 30, 1 / 30), {
        decoderConfig: {...config, description: new Uint8Array(Buffer.from(config.description, 'base64'))},
      });
    }
    video.close();
  }
  if (audio) {
    for (let i = 0; i < 469; i++)
      await audio.add(
        new EncodedPacket(
          new Uint8Array([0x21, 0x10, 0x04, 0x60, 0x8c, 0x1c]),
          'key',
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
  await output.finalize();
  return new Uint8Array(output.target.buffer);
}
const submission = combined => ({
  duration: 10,
  referer: 'https://www.bilibili.com/video/BVtest?p=2',
  media: {
    video: {url: 'https://media.example/video'},
    audio: combined ? null : {url: 'https://media.example/audio'},
    combined,
  },
});
function transport(files, calls = []) {
  return async (url, options) => {
    calls.push(options);
    options.signal.throwIfAborted();
    const bytes = files[url.endsWith('audio') ? 'audio' : 'video'];
    const {offset, length} = options.range;
    return {
      data: bytes.slice(offset, offset + length),
      headers: `Content-Range: bytes ${offset}-${offset + length - 1}/${bytes.length}\r\n`,
    };
  };
}
for (const combined of [false, true])
  for (const [start, end, expected] of [[2, 6, 4]]) {
    test(`投稿原画 ${combined ? '合并' : '分轨'} ${start}–${end} 关键帧边界保留完整 GOP 与声音`, async () => {
      const metrics = createExportMetrics();
      const calls = [],
        events = [];
      const blob = await exportSubmission(
        transport({video: await fixture(combined ? 'combined' : 'video'), audio: await fixture('audio')}, calls),
        submission(combined),
        {start, end},
        {metrics, onProgress: e => events.push(e)},
      );
      const input = new Input({source: new BufferSource(await blob.arrayBuffer()), formats: [MP4]});
      try {
        assert.ok(Math.abs((await input.computeDuration()) - expected) < 0.03);
        const video = await input.getPrimaryVideoTrack(),
          audio = await input.getPrimaryAudioTrack();
        assert.ok(audio);
        const first = await new EncodedPacketSink(video).getFirstPacket();
        assert.equal(first.type, 'key');
        assert.equal(first.timestamp, 0);
        assert.ok(await new EncodedPacketSink(audio).getFirstPacket());
        assert.ok(
          calls.every(call => call.referer === submission(combined).referer && call.range.length <= 1024 * 1024),
        );
        assert.equal(metrics.snapshot().stages.mediaRequest.count, calls.length);
        assert.equal(
          metrics.snapshot().counters.mediaRequestBytes,
          calls.reduce((sum, call) => sum + call.range.length, 0),
        );
        assert.equal(metrics.snapshot().gauges.activeRequests.current, 0);
        assert.equal(events.at(-1).progress, 1);
        assert.ok(events.every((event, i) => !i || event.progress >= events[i - 1].progress));
      } finally {
        input.dispose();
      }
    });
  }

test('分轨精确导出共用轨道级剪辑，音频预热保持负时间戳', async () => {
  const blob = await exportSubmission(
    transport({video: await fixture('video'), audio: await fixture('audio')}),
    submission(false),
    {start: 2, end: 6},
  );
  const input = new Input({source: new BufferSource(await blob.arrayBuffer()), formats: [MP4]});
  try {
    assert.equal(await input.computeDuration(), 4);
    assert.ok((await new EncodedPacketSink(await input.getPrimaryAudioTrack()).getFirstPacket()).timestamp < 0);
  } finally {
    input.dispose();
  }
});

test('音频读取失败不能静默输出无声视频', async () => {
  const error = new Error('音频不可用'),
    read = transport({video: await fixture('video')});
  await assert.rejects(
    exportSubmission(
      (url, options) => (url.endsWith('audio') ? Promise.reject(error) : read(url, options)),
      submission(false),
      {start: 1, end: 3},
    ),
    e => e === error,
  );
});

test('范围头偏移与返回长度都必须匹配，覆盖两类损坏响应', async () => {
  const bytes = await fixture('video');
  for (const change of [
    r => ({...r, headers: r.headers.replace('bytes 0-0', 'bytes 1-1')}),
    r => ({...r, data: new Uint8Array(2)}),
  ]) {
    const request = transport({video: bytes});
    const media = openSubmissionMedia(async (...args) => change(await request(...args)), submission(true));
    try {
      await assert.rejects(media.getTracks(), /字节范围/);
    } finally {
      media.dispose();
    }
  }
});

test('取消活动范围读取，保留原取消原因', async () => {
  const controller = new AbortController(),
    reason = new Error('用户取消');
  let started;
  const ready = new Promise(resolve => {
    started = resolve;
  });
  const result = exportSubmission(
    (_url, {signal}) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), {once: true});
        started();
      }),
    submission(true),
    {start: 0, end: 3},
    {signal: controller.signal},
  );
  await ready;
  controller.abort(reason);
  await assert.rejects(result, e => e === reason);
});

test('大文件随机读取保持网络分块上限，不读取完整视频', async () => {
  const bytes = await fixture('video', 65536),
    calls = [];
  const media = openSubmissionMedia(transport({video: bytes}, calls), submission(true));
  try {
    const [track] = await media.getTracks();
    const packet = await new EncodedPacketSink(track).getPacket(8.5);
    assert.ok(packet.timestamp >= 8.4);
    assert.ok(calls.every(call => call.range.length <= 1024 * 1024));
    assert.ok(calls.reduce((sum, call) => sum + call.range.length, 0) < bytes.length / 2);
  } finally {
    media.dispose();
  }
});

test('临时断线重试同一范围并恢复；重连等待也可取消', async () => {
  const read = transport({video: await fixture('video')}),
    events = [],
    calls = [];
  let fail = true;
  const media = openSubmissionMedia(
    async (url, options) => {
      calls.push(options.range);
      if (fail) {
        fail = false;
        throw new RequestError('临时断线', {retryable: true});
      }
      return read(url, options);
    },
    submission(true),
    {onRetry: state => events.push(state)},
  );
  try {
    await media.getTracks();
    assert.deepEqual(calls[0], calls[1]);
    assert.equal(events[0].attempt, 1);
    assert.equal(events.at(-1), null);
  } finally {
    media.dispose();
  }
  const controller = new AbortController(),
    reason = new Error('取消重连');
  const retrying = openSubmissionMedia(
    async () => {
      throw new RequestError('持续断线', {retryable: true});
    },
    submission(true),
    {
      signal: controller.signal,
      onRetry: state => {
        if (state) controller.abort(reason);
      },
    },
  );
  try {
    await assert.rejects(retrying.getTracks(), error => error === reason);
  } finally {
    retrying.dispose();
  }
});

test('preview ranges read only the low source; precise exports still read only the high source', async () => {
  const video = await fixture('video'),
    audio = await fixture('audio');
  const record = submission(false);
  record.previewMedia = {
    video: {url: 'https://media.example/low-video'},
    audio: {url: 'https://media.example/low-audio'},
    combined: false,
  };
  const urls = [];
  const request = async (url, options) => {
    urls.push(url);
    return transport({video, audio})(url, options);
  };
  const preview = openSubmissionMedia(request, record, {preview: true});
  try {
    assert.equal((await preview.getTracks()).length, 2);
  } finally {
    preview.dispose();
  }
  assert.ok(urls.length > 0 && urls.every(url => url.includes('/low-')));
  urls.length = 0;
  await exportSubmission(request, record, {start: 2, end: 6});
  assert.ok(urls.length > 0 && urls.every(url => !url.includes('/low-')));
});

test('投稿输出直接提交文件事务', async () => {
  const {memoryFile} = await import('../support/memory-file.mjs');
  const fileHandle = memoryFile(),
    data = await fixture('combined'),
    events = [];
  const result = await exportSubmission(
    transport({video: data}),
    submission(true),
    {start: 2, end: 6},
    {
      fileHandle,
      onProgress: event => events.push(event),
    },
  );
  assert.ok(result.bytes > 0);
  assert.equal(result instanceof Blob, false);
  assert.equal(fileHandle.stats.closed, 1);
  assert.equal(fileHandle.stats.aborted, 0);
  assert.equal(events.at(-1).phase, 'complete');
  const file = await fileHandle.getFile(),
    input = new Input({source: new BufferSource(await file.arrayBuffer()), formats: [MP4]});
  try {
    assert.equal(await input.computeDuration(), 4);
    assert.ok(await input.getPrimaryAudioTrack());
    assert.ok(await input.getPrimaryVideoTrack());
  } finally {
    input.dispose();
  }
});

test('第一次读取确定文件大小后，没有响应头的直连读取也能完成投稿导出', async () => {
  const calls = [],
    read = transport({video: await fixture('combined')}, calls);
  const request = async (url, options) => {
    const response = await read(url, options);
    return options.needHeaders ? response : {data: response.data};
  };
  const blob = await exportSubmission(request, submission(true), {start: 2, end: 6});
  assert.ok(blob.size > 0);
  assert.equal(calls[0].needHeaders, true, '首次读取必须走能看到响应头的通道');
  assert.ok(calls.slice(1).every(options => !options.needHeaders));
});

test('直连读取返回的长度不对时停止，不把错误字节交给解封装', async () => {
  const read = transport({video: await fixture('combined')});
  const request = async (url, options) => {
    const response = await read(url, options);
    return options.needHeaders ? response : {data: response.data.slice(0, 1)};
  };
  await assert.rejects(exportSubmission(request, submission(true), {start: 2, end: 6}), /字节范围不一致/);
});

test('主节点持续失败时切换到备用节点继续导出', async () => {
  const data = await fixture('combined'),
    read = transport({video: data}),
    hosts = [];
  const record = submission(true);
  record.media.video.backupUrls = ['https://backup.example/video'];
  const request = async (url, options) => {
    hosts.push(new URL(url).hostname);
    if (url.includes('media.example')) throw new RequestError('节点故障', {retryable: true});
    return read(url, options);
  };
  const realSetTimeout = setTimeout;
  globalThis.setTimeout = (fn, delay, ...rest) => realSetTimeout(fn, Math.min(delay, 1), ...rest);
  try {
    assert.ok((await exportSubmission(request, record, {start: 2, end: 6})).size > 0);
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
  assert.equal(hosts.filter(host => host === 'media.example').length, 3);
  assert.ok(hosts.filter(host => host === 'backup.example').length > 1, '切换后不再回到故障节点');
});

test('备用节点也失败时报告错误，不无限切换', async () => {
  const record = submission(true);
  record.media.video.backupUrls = ['https://backup.example/video'];
  await assert.rejects(
    exportSubmission(
      async () => {
        throw new Error('权限错误');
      },
      record,
      {start: 2, end: 6},
    ),
    /权限错误/,
  );
});

test('投稿流链接临近过期时在导出前静默续签并同步最新媒体', async () => {
  const video = await fixture('video'),
    audio = await fixture('audio');
  const record = submission(false);
  record.media.video.url = 'https://stale.example/video?deadline=1000';
  record.media.audio.url = 'https://stale.example/audio?deadline=1000';
  const freshMedia = {
    video: {url: 'https://fresh.example/video?deadline=9000', backupUrls: []},
    audio: {url: 'https://fresh.example/audio?deadline=9000', backupUrls: []},
    combined: false,
  };
  const requestedUrls = [],
    refreshedRecords = [],
    notes = [];
  const read = transport({video, audio});
  let refreshes = 0;
  const blob = await exportSubmission(
    async (url, options) => {
      requestedUrls.push(url);
      assert.ok(url.startsWith('https://fresh.example/'), `should never hit stale URL: ${url}`);
      return read(url.split('?')[0], options);
    },
    record,
    {start: 2, end: 6},
    {
      now: () => 900 * 1000,
      refreshMedia: async () => {
        refreshes++;
        return {media: freshMedia};
      },
      onMediaRefreshed: updated => refreshedRecords.push(updated),
      onDiagnostic: values => notes.push(values),
    },
  );
  assert.ok(blob.size > 0);
  assert.equal(refreshes, 1);
  assert.equal(refreshedRecords.length, 1);
  assert.equal(refreshedRecords[0].media.video.url, freshMedia.video.url);
  assert.deepEqual(notes, [{submissionUrlRefresh: 'precheck'}]);
  assert.ok(requestedUrls.length > 0);
});

test('投稿流遇 HTTP 403 时跳过过期备用节点并单飞续签，音视频双轨只刷新一次', async () => {
  const video = await fixture('video'),
    audio = await fixture('audio');
  const record = submission(false);
  record.media.video = {url: 'https://expired.example/video', backupUrls: ['https://expired-backup.example/video']};
  record.media.audio = {url: 'https://expired.example/audio', backupUrls: ['https://expired-backup.example/audio']};
  const freshMedia = {
    video: {url: 'https://renewed.example/video', backupUrls: []},
    audio: {url: 'https://renewed.example/audio', backupUrls: []},
    combined: false,
  };
  const hosts = [],
    notes = [];
  const read = transport({video, audio});
  let refreshes = 0;
  const blob = await exportSubmission(
    async (url, options) => {
      hosts.push(new URL(url).hostname);
      if (url.includes('expired')) throw new RequestError('请求失败（HTTP 403），请重新加载后重试。', {status: 403});
      return read(url, options);
    },
    record,
    {start: 2, end: 6},
    {
      refreshMedia: async () => {
        refreshes++;
        await new Promise(resolve => setImmediate(resolve));
        return {media: freshMedia};
      },
      onDiagnostic: values => notes.push(values),
    },
  );
  assert.ok(blob.size > 0);
  assert.equal(refreshes, 1, 'video and audio 403s must coalesce into one refresh');
  assert.ok(!hosts.includes('expired-backup.example'), 'must refresh immediately instead of trying stale backups');
  assert.deepEqual(notes, [{submissionUrlRefresh: 'http403'}]);
});

test('导出中途 403 续签后若源视频文件大小改变，自动以新源重启导出不拼坏字节', async () => {
  const original = await fixture('combined', 6, {videoFrames: 300});
  const replaced = await fixture('combined', 12, {videoFrames: 300});
  assert.notEqual(original.length, replaced.length);
  const record = submission(true);
  record.media.video.url = 'https://v1.example/video';
  let reads = 0,
    refreshes = 0;
  const readV1 = transport({video: original}),
    readV2 = transport({video: replaced});
  const blob = await exportSubmission(
    async (url, options) => {
      reads++;
      if (url.includes('v1.example')) {
        if (reads >= 2) throw new RequestError('请求失败（HTTP 403），请重新加载后重试。', {status: 403});
        return readV1(url, options);
      }
      return readV2(url, options);
    },
    record,
    {start: 2, end: 6},
    {
      refreshMedia: async () => {
        refreshes++;
        return {media: {video: {url: 'https://v2.example/video', backupUrls: []}, audio: null, combined: true}};
      },
    },
  );
  assert.equal(refreshes, 1);
  const input = new Input({source: new BufferSource(await blob.arrayBuffer()), formats: [MP4]});
  try {
    assert.ok(Math.abs((await input.computeDuration()) - 4) < 0.05);
    const first = await new EncodedPacketSink(await input.getPrimaryVideoTrack()).getFirstPacket();
    assert.equal(first.byteLength, 12, 'restarted export must use the refreshed video cleanly');
  } finally {
    input.dispose();
  }
});

test('投稿分片偶发截断时自动重试同一范围并恢复导出', async () => {
  const data = await fixture('combined');
  const read = transport({video: data});
  const record = submission(true);
  let truncated = false;
  let attempts = 0;
  const realSetTimeout = setTimeout;
  globalThis.setTimeout = (fn, delay, ...rest) => realSetTimeout(fn, Math.min(delay, 1), ...rest);
  try {
    const blob = await exportSubmission(
      async (url, options) => {
        attempts++;
        const response = await read(url, options);
        if (!options.needHeaders && !truncated) {
          truncated = true;
          return {data: response.data.slice(0, Math.max(1, response.data.byteLength - 4))};
        }
        return response;
      },
      record,
      {start: 2, end: 6},
    );
    assert.ok(blob.size > 0);
    assert.equal(truncated, true);
    assert.ok(attempts >= 3);
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});

test('主节点持续返回截断字节时切换到备用节点完成导出，无健康节点时附带范围诊断', async () => {
  const data = await fixture('combined');
  const read = transport({video: data});
  const record = submission(true);
  record.media.video.backupUrls = ['https://backup.example/video'];
  const hosts = [];
  const realSetTimeout = setTimeout;
  globalThis.setTimeout = (fn, delay, ...rest) => realSetTimeout(fn, Math.min(delay, 1), ...rest);
  try {
    const blob = await exportSubmission(
      async (url, options) => {
        hosts.push(new URL(url).hostname);
        const response = await read(url, options);
        if (url.includes('media.example') && !options.needHeaders) {
          return {data: response.data.slice(0, 1)};
        }
        return response;
      },
      record,
      {start: 2, end: 6},
    );
    assert.ok(blob.size > 0);
    assert.ok(hosts.includes('backup.example'), '主节点持续截断后应切换到备用节点');

    await assert.rejects(
      exportSubmission(
        async (url, options) => {
          const response = await read(url, options);
          return options.needHeaders ? response : {data: response.data.slice(0, 1)};
        },
        submission(true),
        {start: 2, end: 6},
      ),
      error =>
        /字节范围不一致/.test(error.message) &&
        error.diagnostic?.actualLength === 1 &&
        error.diagnostic?.expectedLength > 1,
    );
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});
