import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createDiagnosticReporter} from '../../../src/services/diagnostics.js';
import {mediaStorageError} from '../../../src/media/temporary-media.js';

function assertLogContract(raw) {
  assert.ok(new TextEncoder().encode(raw).byteLength <= 65536);
  const log = JSON.parse(raw);
  assert.deepEqual(Object.keys(log).sort(), ['context', 'event', 'id', 'level', 'message', 'source', 'version']);
  assert.match(log.id, /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
  assert.equal(log.source, 'bella-live-clip');
  assert.match(log.source, /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/);
  assert.match(log.event, /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/);
  assert.ok(['info', 'warn', 'error'].includes(log.level));
  assert.match(log.version, /^[A-Za-z0-9][A-Za-z0-9._+:-]{0,63}$/);
  assert.equal(typeof log.message, 'string');
  assert.ok(log.message.trim().length > 0 && log.message.length <= 16384);
  assert.ok(log.context && typeof log.context === 'object' && !Array.isArray(log.context));
  assert.equal(log.context.operation, undefined, 'stateless trace stream must not emit legacy operation.id');
  assert.equal(log.context.timeline, undefined, 'stateless trace stream must not buffer client timeline');
  assert.equal(typeof log.context.clientAt, 'string');
  if (log.context.trace !== undefined) {
    assert.match(log.context.trace.id, /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
    if (log.context.trace.seq !== undefined) {
      assert.ok(Number.isInteger(log.context.trace.seq) && log.context.trace.seq >= 1);
    }
  }
}

const settle = () => new Promise(resolve => setImmediate(resolve));
const endpoint = 'https://logs.example.com/v1/logs';
function setup(overrides = {}) {
  const requests = [];
  let serial = 0;
  const reporter = createDiagnosticReporter({
    endpoint,
    version: '1.2.3',
    userAgent: 'Test/1',
    id: () => `operation-${serial++}`,
    online: () => true,
    wait: async () => {},
    request: options => {
      requests.push(options);
      options.onload({status: 201});
    },
    ...overrides,
  });
  return {reporter, requests};
}

test('快照保留失败操作身份，白名单不带媒体/会话，敏感文字在发送前清理', async () => {
  const {reporter, requests} = setup();
  const record = {
    kind: 'submission',
    key: 'old-part',
    bvid: 'BV1234567890',
    cid: 12,
    media: {url: 'https://secret.example/video?token=never'},
    Cookie: 'never',
  };
  const selection = {start: 12, end: 20};
  const operation = reporter.begin('export', {
    pageUrl: 'https://www.bilibili.com/video/BV1234567890?p=2&tracking=never',
    record,
    selection,
    mode: 'precise',
  });
  record.key = 'new-part';
  selection.start = 900;
  operation.stage('preparing');
  operation.progress({phase: 'processing', bytes: 100, progress: 0.25, cookie: 'never'});
  const error = new Error('failed Authorization: Bearer secret-text');
  error.stack = 'Error at https://cdn.example.com/segment?token=stack-secret&cid=12#access_token=hash-secret&section=2';
  assert.equal(operation.fail(error), undefined);
  await settle();
  assert.equal(requests.length, 4);
  const payloads = requests.map(item => JSON.parse(item.data));
  assert.deepEqual(
    payloads.map(item => item.event),
    ['export_started', 'export_stage', 'export_stage', 'export_failed'],
  );
  assert.equal(new Set(payloads.map(item => item.id)).size, 4);
  assert.equal(new Set(payloads.map(item => item.context.trace.id)).size, 1);
  assert.deepEqual(
    payloads.map(item => item.context.trace.seq),
    [1, 2, 3, 4],
  );
  const options = requests.at(-1),
    payload = payloads.at(-1);
  assert.equal(payload.context.trace.status, 'failed');
  assert.equal(options.anonymous, true);
  assert.equal(options.timeout, 8000);
  assert.deepEqual(options.headers, {'Content-Type': 'application/json'});
  assert.equal(payload.context.record.key, 'old-part');
  assert.equal(payload.context.selection.start, 12);
  assert.equal(payload.context.page, 'https://www.bilibili.com/video/BV1234567890?p=2');
  assert.equal(payload.context.stage, 'processing');
  assert.equal(payload.context.progress.bytes, 100);
  assert.ok(
    !options.data.includes('secret-text') &&
      !options.data.includes('stack-secret') &&
      !options.data.includes('hash-secret') &&
      !options.data.includes('never'),
  );
  assert.equal(
    payload.context.stack,
    'Error at https://cdn.example.com/segment?token=%5BREDACTED%5D&cid=12#access_token=%5BREDACTED%5D&section=2',
  );
  for (const item of requests) assertLogContract(item.data);
});

test('失败重试使用相同事件与内容，永久拒绝不重试，重复fail不重复发送', async () => {
  for (const status of [503, 429, 400, 413]) {
    const requests = [];
    const {reporter} = setup({
      request: options => {
        requests.push(options);
        options.onload({status});
      },
    });
    const operation = reporter.begin('export');
    operation.fail(new Error('failed'));
    operation.fail(new Error('again'));
    await settle();
    const failures = requests.filter(item => JSON.parse(item.data).event === 'export_failed');
    assert.equal(failures.length, status >= 500 || status === 429 ? 2 : 1);
    if (failures.length === 2) assert.equal(failures[0].data, failures[1].data);
  }
});

test('取消记录正常事件，离线和无配置不上传；传输异常不会逃逸', async () => {
  const {reporter, requests} = setup();
  reporter.begin('export').fail(new DOMException('cancel', 'AbortError'));
  const controller = new AbortController();
  controller.abort();
  reporter.begin('export').fail(new Error('generic cancellation'), controller.signal);
  setup({online: () => false, request: () => assert.fail('offline request')})
    .reporter.begin('export')
    .fail(new Error('offline'));
  createDiagnosticReporter().begin('export').fail(new Error('unconfigured'));
  await settle();
  const cancellations = requests.map(item => JSON.parse(item.data)).filter(item => item.event === 'export_canceled');
  assert.equal(cancellations.length, 2);
  assert.ok(cancellations.every(item => item.level === 'info'));
  for (const request of [
    () => {
      throw new Error('transport');
    },
    options => options.onerror(),
    options => options.ontimeout(),
  ]) {
    assert.doesNotThrow(() => setup({request}).reporter.begin('load').fail(new Error('actual failure')));
  }
  await settle();
});

test('上传并发有界，有限队列完成后继续发送', async () => {
  const requests = [];
  const {reporter} = setup({request: options => requests.push(options)});
  for (let i = 0; i < 100; i++) reporter.begin('export').fail(new Error('failed'));
  assert.equal(requests.length, 2);
  requests[0].onload({status: 201});
  await settle();
  reporter.begin('export').fail(new Error('next'));
  assert.equal(requests.length, 3);
  requests[1].onload({status: 201});
  requests[2].onload({status: 201});
  await settle();
});

test('超长多字节和 JSON 转义错误仍满足实际 UTF8 限制', async () => {
  for (const unit of ['汉', '\u0000']) {
    const {reporter, requests} = setup();
    const error = new Error(unit.repeat(60000));
    error.stack = unit.repeat(60000);
    reporter.begin('export').fail(error);
    await settle();
    assert.equal(requests.length, 2);
    assert.ok(new TextEncoder().encode(requests.at(-1).data).byteLength <= 65536);
    assert.ok(JSON.parse(requests.at(-1).data).message.length <= 16384);
  }
});

test('正常导出持续上报实时等待，成功后终止心跳并以无状态 Trace 事件流串联', async () => {
  const {createExportMetrics} = await import('../../../src/media/export-metrics.js');
  let time = 0;
  const timers = new Map();
  const {reporter, requests} = setup({
    now: () => time,
    clock: () => new Date(time).toISOString(),
    every: fn => {
      timers.set(1, fn);
      return 1;
    },
    cancelTimer: id => timers.delete(id),
    visibility: () => 'visible',
  });
  const job = reporter.begin('export', {mode: 'danmaku', selection: {start: 0, end: 20}});
  const metrics = createExportMetrics({now: () => time});
  job.observe(metrics);
  job.stage('processing');
  job.progress({phase: 'processing', progress: 0.1, videoFrames: 30, processedSeconds: 1});
  const read = metrics.start('sampleWait');
  time = 10000;
  timers.get(1)();
  await settle();
  let event = JSON.parse(requests.at(-1).data);
  assert.equal(event.event, 'export_progress');
  assert.equal(event.context.metrics.active.sampleWait.oldestMs, 10000);
  time = 40000;
  timers.get(1)();
  await settle();
  event = JSON.parse(requests.at(-1).data);
  assert.equal(event.event, 'export_stalled');
  assert.equal(event.level, 'warn');
  assert.equal(event.context.runtime.noAdvanceMs, 40000);
  read();
  metrics.add('videoFrames', 600);
  job.progress({phase: 'complete', progress: 1, videoFrames: 600, processedSeconds: 20});
  job.finish({files: 1, writtenBytes: 4096, mediaSeconds: 20});
  job.finish();
  job.fail(new Error('late'));
  await settle();
  const logs = requests.map(item => JSON.parse(item.data));
  assert.deepEqual(
    logs.map(item => item.event),
    ['export_started', 'export_stage', 'export_progress', 'export_stalled', 'export_stage', 'export_completed'],
  );
  assert.equal(logs.at(-1).context.throughput.realtime, 0.5);
  assert.equal(logs.at(-1).context.throughput.fps, 15);
  assert.equal(logs.at(-1).context.result.writtenBytes, 4096);
  assert.equal(logs.at(-1).context.trace.status, 'ok');
  assert.equal(new Set(logs.map(item => item.context.trace.id)).size, 1);
  assert.equal(new Set(logs.map(item => item.id)).size, logs.length);
  assert.deepEqual(
    logs.map(item => item.context.trace.seq),
    [1, 2, 3, 4, 5, 6],
  );
  assert.equal(timers.size, 0);
  for (const item of requests) assertLogContract(item.data);
});

test('metrics use a numeric allowlist and cannot transmit URLs, emote text or credentials', async () => {
  const {reporter, requests} = setup();
  const job = reporter.begin('export', {mode: 'danmaku'});
  job.progress({
    phase: 'processing',
    metrics: {
      elapsedMs: 123,
      cookie: 'private-value',
      url: 'https://private.test/token',
      encoder: {
        codec: 'avc1.42e01e',
        width: 1920,
        height: 1080,
        hardwarePreference: 'prefer-hardware',
        token: 'private-value',
      },
      stages: {render: {count: 1, totalMs: 4, maxMs: 4, headers: 'private-value'}, 'private-value': {count: 2}},
      counters: {videoFrames: 1, emoteFailures: 2, commentText: 'private-value'},
    },
  });
  job.finish();
  await settle();
  const body = requests.at(-1).data,
    context = JSON.parse(body).context;
  assert.doesNotMatch(body, /private/);
  assert.equal(context.metrics.stages.render.totalMs, 4);
  assert.equal(context.metrics.counters.emoteFailures, 2);
  assert.equal(context.metrics.encoder.hardwarePreference, 'prefer-hardware');
});

test('backlogged heartbeat snapshots coalesce and the queue remains bounded', async () => {
  const requests = [],
    callbacks = new Map();
  let time = 0;
  const {reporter} = setup({
    request: options => requests.push(options),
    now: () => time,
    every: fn => {
      callbacks.set(1, fn);
      return 1;
    },
    cancelTimer: id => callbacks.delete(id),
  });
  const job = reporter.begin('export');
  for (let i = 1; i <= 100; i++) {
    time = i * 10000;
    callbacks.get(1)();
  }
  job.finish();
  assert.equal(requests.length, 2);
  for (let i = 0; i < requests.length; i++) {
    requests[i].onload({status: 201});
    await settle();
  }
  const events = requests.map(item => JSON.parse(item.data).event);
  assert.equal(events.at(-1), 'export_completed');
  assert.ok(events.length <= 4);
});

test('失败日志保留被包装的浏览器错误、失败的存储操作和清理时的二次错误', async () => {
  const {reporter, requests} = setup();
  const browser = new DOMException('A requested file or directory could not be found', 'NotFoundError');
  browser.diagnostic = {operation: 'write', target: 'temporary', url: 'https://cdn.example/a.m4s?token=never&cid=12'};
  const error = mediaStorageError(browser);
  error.suppressed = [new TypeError('Cannot close a ERRORED writable stream')];
  reporter.begin('export').fail(error);
  await settle();
  const failed = requests.map(item => JSON.parse(item.data)).find(item => item.event === 'export_failed');
  assert.equal(failed.context.error.message, error.message);
  assert.match(error.message, /浏览器临时文件读写失败，/);
  assert.ok(!error.message.includes(browser.name));
  assert.deepEqual(failed.context.error.causes, [
    {
      name: 'NotFoundError',
      message: 'A requested file or directory could not be found',
      code: 8,
      operation: 'write',
      target: 'temporary',
      url: 'https://cdn.example/a.m4s?token=%5BREDACTED%5D&cid=12',
    },
  ]);
  assert.deepEqual(failed.context.error.suppressed, [
    {name: 'TypeError', message: 'Cannot close a ERRORED writable stream'},
  ]);
});

test('中断但保存了部分内容的整场下载记为 partial 警告并带中断原因', async () => {
  const {reporter, requests} = setup();
  const error = new Error('请求失败（HTTP 404），请重新加载后重试。');
  error.status = 404;
  reporter.begin('recording_download').finish({status: 'partial', error, files: 1, writtenBytes: 10, mediaSeconds: 5});
  await settle();
  const partial = requests.map(item => JSON.parse(item.data)).find(item => item.event === 'recording_download_partial');
  assert.equal(partial.level, 'warn');
  assert.equal(partial.message, error.message);
  assert.equal(partial.context.trace.status, 'partial');
  assert.equal(partial.context.error.status, 404);
  assert.equal(partial.context.result.files, 1);
});

test('stateless trace stream emits discrete stage and heartbeat events with monotonic seq and fits the wire cap', async () => {
  let time = 0,
    heartbeat;
  const {reporter, requests} = setup({
    now: () => time,
    clock: () => new Date(time).toISOString(),
    every: fn => {
      heartbeat = fn;
    },
    cancelTimer() {},
  });
  const operation = reporter.begin('export');
  operation.observe({snapshot: () => ({elapsedMs: time, counters: {videoFrames: time / 10}})});
  for (let i = 1; i <= 20; i++) {
    time = i * 10000;
    operation.progress({
      phase: i === 1 ? 'preparing' : 'processing',
      progress: i / 20,
      bytes: i * 1024,
      videoFrames: i * 1000,
      processedSeconds: i * 10,
    });
    heartbeat();
    await settle();
  }
  operation.finish({files: 1, mediaSeconds: 200});
  await settle();
  const logs = requests.map(request => JSON.parse(request.data));
  assert.equal(logs[0].event, 'export_started');
  assert.equal(logs.at(-1).event, 'export_completed');
  assert.equal(logs.at(-1).context.trace.status, 'ok');
  assert.equal(new Set(logs.map(log => log.id)).size, logs.length);
  assert.equal(new Set(logs.map(log => log.context.trace.id)).size, 1);
  assert.deepEqual(
    logs.map(log => log.context.trace.seq),
    logs.map((_, index) => index + 1),
  );
  assert.ok(logs.every(log => log.context.timeline === undefined && log.context.operation === undefined));
  assert.ok(
    logs
      .filter(log => log.event === 'export_stage')
      .map(log => log.context.stage)
      .join(',') === 'preparing,processing',
  );
  assert.ok(
    logs.filter(log => log.event === 'export_progress').every(log => log.context.metrics.counters.videoFrames > 0),
  );
  assert.equal(logs.at(-1).context.elapsedMs, time);
  assert.equal(logs.at(-1).context.throughput.fps, 100);
  for (const request of requests) assertLogContract(request.data);
});

test('问题反馈与功能建议立即发送，带页面上下文，可被日志服务接受，并如实返回结果', async () => {
  const {reporter, requests} = setup();
  assert.equal(reporter.canFeedback, true);
  const record = {kind: 'submission', key: 'BV1234567890:2', bvid: 'BV1234567890', cid: 12, part: 2};
  assert.equal(
    await reporter.feedback('issue', '  导出卡住了\n第二行 token=never https://x.example/a?sign=never  ', {
      pageUrl: 'https://www.bilibili.com/video/BV1234567890?p=2&spm=never',
      mode: 'precise',
      record,
      selection: {start: 3, end: 9},
      user: '成员',
    }),
    'sent',
  );
  assert.equal(await reporter.feedback('suggestion', '想要批量导出', {pageUrl: 'https://live.bilibili.com/1'}), 'sent');
  const [issue, suggestion] = requests.map(item => JSON.parse(item.data));
  assert.equal(issue.event, 'feedback_issue');
  assert.equal(issue.level, 'info');
  assert.equal(issue.version, '1.2.3');
  assert.ok(issue.message.startsWith('导出卡住了\n第二行'));
  assert.ok(!requests[0].data.includes('never'));
  assert.equal(issue.context.page, 'https://www.bilibili.com/video/BV1234567890?p=2');
  assert.equal(issue.context.record.bvid, 'BV1234567890');
  assert.deepEqual(issue.context.selection, {start: 3, end: 9});
  assert.equal(issue.context.user, '成员');
  assert.equal(issue.context.browser, 'Test/1');
  assert.equal(suggestion.event, 'feedback_suggestion');
  assert.equal(suggestion.context.record, undefined, 'no open record means no made-up record kind');
  for (const options of requests) assertLogContract(options.data);
});

test('反馈结果：限流、拒绝、断网分别返回；未配置或未知类型不发请求', async () => {
  for (const [respond, expected] of [
    [options => options.onload({status: 429}), 'rate_limited'],
    [options => options.onload({status: 400}), 'failed'],
    [options => options.onload({status: 503}), 'failed'],
    [options => options.onerror(), 'failed'],
    [options => options.ontimeout(), 'failed'],
    [
      () => {
        throw new Error('transport');
      },
      'failed',
    ],
  ]) {
    const requests = [];
    const {reporter} = setup({
      request: options => {
        requests.push(options);
        respond(options);
      },
    });
    assert.equal(await reporter.feedback('issue', '问题'), expected);
    assert.ok(requests.length <= 1, 'feedback is not silently retried');
  }
  const unconfigured = createDiagnosticReporter();
  assert.equal(unconfigured.canFeedback, false);
  assert.equal(await unconfigured.feedback('issue', '问题'), 'failed');
  const {reporter, requests} = setup();
  assert.equal(await reporter.feedback('other', '问题'), 'failed');
  assert.equal(requests.length, 0);
});

for (const action of [
  'library_load',
  'room_load',
  'record_load',
  'record_refresh',
  'video_load',
  'load',
  'preview',
  'mark_sync',
]) {
  test(`${action} logs its whole lifecycle, cancellations included, and a failure only once`, async () => {
    const {reporter, requests} = setup();
    reporter.begin(action).finish();
    reporter.begin(action).fail(new DOMException('user canceled', 'AbortError'));
    await settle();
    assert.deepEqual(
      requests.map(item => JSON.parse(item.data).event),
      [`${action}_started`, `${action}_completed`, `${action}_started`, `${action}_canceled`],
    );
    requests.length = 0;
    const operation = reporter.begin(action, {record: {key: 'record', room: 123}});
    operation.stage('loading');
    const error = Object.assign(new Error('请求失败（HTTP 503）'), {status: 503});
    operation.fail(error);
    operation.finish();
    operation.fail(error);
    await settle();
    const events = requests.map(item => JSON.parse(item.data));
    assert.deepEqual(
      events.map(event => event.event),
      [`${action}_started`, `${action}_stage`, `${action}_failed`],
    );
    assert.equal(new Set(events.map(event => event.id)).size, 3);
    assert.equal(new Set(events.map(event => event.context.trace.id)).size, 1);
    assert.deepEqual(
      events.map(event => event.context.trace.seq),
      [1, 2, 3],
    );
    assert.equal(events[2].level, 'error');
    assert.equal(events[2].context.trace.status, 'failed');
    assert.equal(events[2].context.record.key, 'record');
    assert.equal(events[2].context.stage, 'loading');
    assert.equal(events[2].context.error.status, 503);
  });
}

test('operations and one-off events carry bounded primitive facts and can share a trace', async () => {
  const {reporter, requests} = setup();
  const operation = reporter.begin('clip_submit', {facts: {template: '歌舞合集', target: 'append'}});
  operation.note({bvid: 'BV1xx411c7mD', nested: {no: 1}, ok: true});
  reporter.event('clip_confirm', {trace: operation.trace, facts: {target: 'append'}}, '确认投稿');
  operation.finish();
  reporter.event('clip_confirm_blocked', {facts: {field: 'title'}, level: 'warn'}, '必填项为空');
  await settle();
  const events = requests.map(item => JSON.parse(item.data));
  assert.deepEqual(
    events.map(item => item.event),
    ['clip_submit_started', 'clip_confirm', 'clip_submit_completed', 'clip_confirm_blocked'],
  );
  assert.equal(events[1].context.trace.id, events[0].context.trace.id);
  assert.equal(events[2].context.trace.id, events[0].context.trace.id);
  assert.deepEqual(
    events.slice(0, 3).map(item => item.context.trace.seq),
    [1, 2, 3],
  );
  assert.equal(events[2].context.trace.status, 'ok');
  assert.deepEqual(events[2].context.facts, {
    template: '歌舞合集',
    target: 'append',
    bvid: 'BV1xx411c7mD',
    ok: true,
  });
  assert.equal(events[3].event, 'clip_confirm_blocked');
  assert.equal(events[3].level, 'warn');
  assert.equal(events[3].context.trace, undefined);
  assert.deepEqual(events[3].context.facts, {field: 'title'});
  for (const item of requests) assertLogContract(item.data);
});

for (const action of ['export', 'recording_download', 'danmaku_preview', 'danmaku_preview_resume']) {
  test(`${action} retains success and cancellation diagnostics`, async () => {
    const {reporter, requests} = setup();
    reporter.begin(action).finish();
    reporter.begin(action).fail(new DOMException('cancel', 'AbortError'));
    await settle();
    assert.deepEqual(
      requests.map(item => JSON.parse(item.data).event),
      [`${action}_started`, `${action}_completed`, `${action}_started`, `${action}_canceled`],
    );
  });
}

test('a log request whose manager never calls back frees its slot after its own timeout', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const requests = [];
  const reporter = createDiagnosticReporter({
    endpoint,
    version: '1.2.3',
    online: () => true,
    wait: async () => {},
    // Never calls onload/onerror/ontimeout: both sending slots hang.
    request: options => {
      requests.push(options);
      return {abort() {}};
    },
  });
  reporter.event('one');
  reporter.event('two');
  reporter.event('three');
  await settle();
  assert.equal(requests.length, 2);
  // Each hung post gives up after 10 s and is retried once, then its slot is free for the next log.
  for (let round = 0; round < 2; round++) {
    t.mock.timers.tick(10000);
    await settle();
  }
  assert.ok(requests.some(options => JSON.parse(options.data).event === 'three'));
});

test('脱敏保留非敏感 URL 参数、排查状态词、布尔值与数字，仅替换真实凭据', async () => {
  const {redactText, redactContext} = await import('../../../src/shared/log-redaction.js');
  assert.equal(
    redactText('反馈链接 https://www.bilibili.com/video/BV1xx?p=2&t=30&token=secret-1'),
    '反馈链接 https://www.bilibili.com/video/BV1xx?p=2&t=30&token=%5BREDACTED%5D',
  );
  assert.equal(
    redactText('token: expired, auth: failed, sign: mismatch, cookie: missing'),
    'token: expired, auth: failed, sign: mismatch, cookie: missing',
  );
  assert.equal(
    redactText('Cookie: missing for https://api.bilibili.com/x?cid=12, retrying'),
    'Cookie: missing for https://api.bilibili.com/x?cid=12, retrying',
  );
  assert.equal(
    redactText('Authorization: failed (HTTP 401); Authorization: Bearer real-secret-9, retrying'),
    'Authorization: failed (HTTP 401); Authorization: [REDACTED], retrying',
  );
  assert.equal(redactText('Cookie: SESSDATA=abc123; bili_jct=def456'), 'Cookie: [REDACTED]');
  assert.deepEqual(
    redactContext({
      has_token: true,
      token_count: 3,
      auth: 'bearer',
      cookie: 'missing',
      access_token: 'real-secret-token',
      nested: {cookie_present: false, Cookie: 'SESSDATA=abc123'},
    }),
    {
      has_token: true,
      token_count: 3,
      auth: 'bearer',
      cookie: 'missing',
      access_token: '[REDACTED]',
      nested: {cookie_present: false, Cookie: '[REDACTED]'},
    },
  );
});
