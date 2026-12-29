import {test} from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {runInNewContext} from 'node:vm';
import {createDiagnosticReporter} from '../../../src/services/diagnostics.js';

// Keep real application/error boundaries; replace rendering and media work only.
const stubs = {
  // Rendering is Preact's job (see ui-panel.test.mjs); here the app is driven through its store and actions.
  app: 'export const mountApp=(root,props)=>{scenario.store=props.store;scenario.actions=props.actions;};',
  timeline: 'export const createTimeline=options=>{scenario.timelineOptions=options;return scenario.timeline;};',
  version: 'export const createVersionControl=()=>({refresh:async()=>{}});',
  'page-progress': 'export const bindPageProgress=()=>()=>{};',
  'export-progress': 'export const renderExportProgress=()=>{};export const limitProgress=render=>render;',
  schedule:
    'export const matchSessions=records=>new Map(records.map(record=>[record,record]));export const scheduleMonths=()=>[];export const submissionSchedule=async record=>({matched:null,session:record,recent:[],failed:false});export class ScheduleService{async enrich(records){return {records};}}',
  submission: 'export const createSubmissionService=()=>({load:()=>scenario.loadVideo()});',
  'submission-storyboard': 'export const createSubmissionStoryboard=()=>({});',
  'submission-player': 'export const createSubmissionPlayer=()=>scenario.player;',
  'preview-player': 'export const createPlayer=options=>{scenario.previewOptions=options;return scenario.player;};',
  'danmaku-preview': `export const createDanmakuPreview=options=>{
    scenario.danmakuOptions=options;
    return scenario.danmakuPreview={
      enabled:false,source:null,scrubbing:false,destroyed:false,
      setSource(next){this.source=next;},setEnabled(next){this.enabled=next;},
      setScrubbing(next){this.scrubbing=next;},clear(){this.source=null;},
      destroy(){this.clear();this.destroyed=true;}
    };
  };`,
  playback:
    'export const createPlayback=()=>scenario.playback;export const bindSurfaceControls=()=>{};export const bindIdleControls=()=>{};',
  thumbnails:
    'export const readThumbnail=async()=>{};export const createThumbnails=()=>({clear(){},load(record,streams,options){scenario.thumbnailOptions=options;},setStreams(parts){scenario.thumbnailStreams=parts;},resume(){scenario.thumbnailResumes++;},sweep(){},update(){}});',
  'submission-export': 'export const exportSubmission=(request,record,selection,options)=>scenario.export(options);',
  export: 'export const exportSelection=(api,record,groups,selection,options)=>scenario.export(options,groups);',
  'recording-plan':
    'export class RecordingPlan{constructor(api,streams,signal,clocks=new Map()){this.streams=streams;this.signal=signal;this.clocks=clocks;scenario.plans.push(this);}async load(){return scenario.groups;}async loadPart(index){return scenario.groups.filter(group=>group.streamIndex===index);}async locate(){return null;}async loadClocks(){return [];}}',
  'recording-estimate':
    'export const estimateRecordingRate=async()=>{scenario.estimates++;return null;};export const estimateSelectionBytes=()=>0;export const estimateSubmissionBytes=(r,s)=>((r.media.video.bandwidth+(r.media.audio?.bandwidth||0))*(s.end-s.start))/8;',
  recording: 'export const saveRecording=(api,groups,handle,options)=>scenario.export(options,groups);',
  'temporary-media':
    'export const createTemporaryMedia=()=>{};export const ensureTemporarySpace=async(...args)=>scenario.space?.(...args);export const mediaStorageError=error=>error;',
};
const {outputFiles} = await build({
  entryPoints: ['src/app/application.js'],
  bundle: true,
  write: false,
  format: 'iife',
  globalName: 'application',
  loader: {'.txt': 'text', '.css': 'text'},
  jsx: 'automatic',
  jsxImportSource: 'preact',
  plugins: [
    {
      name: 'render-media-fixtures',
      setup(build) {
        build.onResolve({filter: /\.jsx?$/}, args => {
          if (args.path === '../danmaku/preview.js') return {path: 'danmaku-preview', namespace: 'fixture'};
          const match = args.path.match(/\.\.\/(ui|services|media)\/([^/]+)\.jsx?$/);
          if (match && stubs[match[2]]) return {path: match[2], namespace: 'fixture'};
        });
        build.onLoad({filter: /.*/, namespace: 'fixture'}, args => ({contents: stubs[args.path]}));
      },
    },
  ],
});

function element() {
  return {
    dataset: {},
    style: {setProperty() {}},
    hidden: false,
    children: [],
    listeners: {},
    classList: {toggle() {}, add() {}, remove() {}},
    append(...nodes) {
      this.children.push(...nodes);
    },
    replaceChildren(...nodes) {
      this.children = nodes;
    },
    matches: () => false,
    querySelector: () => null,
    querySelectorAll: () => [],
    get childElementCount() {
      return this.children.length;
    },
    focus() {},
    addEventListener(name, fn) {
      this.listeners[name] = fn;
    },
    removeEventListener() {},
    setAttribute(name, value) {
      this.attributes ??= {};
      this.attributes[name] = String(value);
    },
    getAttribute(name) {
      return this.attributes?.[name] ?? null;
    },
    removeAttribute() {},
    getBoundingClientRect() {
      return {left: 0, top: 0, right: 10, bottom: 10};
    },
  };
}

// Panel actions are fire-and-forget like button clicks; wait for the job they start.
const settle = () => new Promise(resolve => setImmediate(resolve));

const videoRecord = {
  kind: 'submission',
  key: 'BV1234567890:12',
  bvid: 'BV1234567890',
  cid: 12,
  part: 1,
  title: 'Video',
  uploader: 'Author',
  duration: 100,
  media: {video: {bandwidth: 8000}},
};
function start({
  url = 'https://www.bilibili.com/video/BV1234567890',
  loadVideo = async () => videoRecord,
  current = async () => null,
  exportWork = async () => {
    throw new Error('mux failure');
  },
  picker = async () => ({name: 'saved.mp4'}),
  streams = [{start_time: 0, end_time: 100}],
  total = 100,
  groups = [],
  clips = async () => streams,
  history = async () => [],
  settings = {},
} = {}) {
  let page = url;
  const nodes = new Map(),
    root = {
      getElementById(id) {
        if (!nodes.has(id)) nodes.set(id, element());
        return nodes.get(id);
      },
      querySelectorAll: () => [],
    };
  const document = {
    createElement: () => ({...element(), attachShadow: () => root}),
    createTextNode: text => text,
    documentElement: element(),
    addEventListener() {},
    querySelector: () => null,
  };
  const seeks = [];
  const scenario = {
    loadVideo,
    export: exportWork,
    groups,
    plans: [],
    loads: [],
    extensions: [],
    selection: {start: 2, end: 8},
    thumbnailResumes: 0,
    estimates: 0,
    playback: {cancel() {}, begin() {}, end() {}, check() {}},
    player: new Proxy(
      {
        load: async (record, signal) => {
          scenario.loads.push({record, signal});
          return {total, streams};
        },
        setRecord(next) {
          (scenario.recordUpdates ??= []).push(next);
        },
        extend(parts) {
          return {streams: parts, total: parts.at(-1).end_time - scenario.loads.at(-1).record.start, changed: true};
        },
        position: () => 0,
        isPaused: () => true,
        seek: time => seeks.push(time),
      },
      {get: (target, key) => target[key] || (() => {})},
    ),
  };
  scenario.timeline = new Proxy(
    {
      getSelection: () => ({...scenario.selection}),
      getView: () => ({start: 0, end: 100}),
      isInteracting: () => scenario.interacting,
      extend(end, options) {
        scenario.extensions.push({end, ...options});
        if (options.whole) scenario.selection.end = end;
      },
    },
    {get: (target, key) => target[key] || (() => {})},
  );
  const timers = new Map();
  let timerId = 0;
  scenario.windowEvents = [];
  const context = {
    scenario,
    document,
    window: {
      addEventListener(name, fn) {
        scenario.windowEvents.push(`+${name}`);
        (scenario.windowListeners ??= {})[name] = fn;
      },
      removeEventListener(name) {
        scenario.windowEvents.push(`-${name}`);
      },
    },
    URL,
    AbortController,
    DOMException,
    performance,
    innerWidth: 1200,
    innerHeight: 900,
    setInterval: () => 0,
    clearInterval() {},
    setTimeout(fn, delay) {
      if (delay !== 10000) return setTimeout(fn, delay);
      const id = ++timerId;
      timers.set(id, fn);
      return id;
    },
    clearTimeout(id) {
      if (!timers.delete(id)) clearTimeout(id);
    },
  };
  runInNewContext(outputFiles[0].text, context);
  const requests = [];
  const diagnostics = createDiagnosticReporter({
    endpoint: 'https://logs.example.com/v1/logs',
    version: '1.2.3',
    online: () => true,
    id: () => crypto.randomUUID(),
    request: options => {
      requests.push(JSON.parse(options.data));
      options.onload({status: 201});
    },
  });
  const api = {
    request: async () => ({data: ''}),
    history: async (...args) => {
      scenario.historyCalls = (scenario.historyCalls || 0) + 1;
      return history(...args);
    },
    current,
    clips,
  };
  const app = context.application.createApp({
    api,
    get: (key, fallback) => settings[key] ?? fallback,
    set: (key, value) => (settings[key] = value),
    diagnostics,
    pageUrl: () => page,
    saveFilePicker: picker,
    storage: {getDirectory() {}},
  });
  return {
    app,
    events: requests,
    get failures() {
      return requests.filter(event => event.level === 'error');
    },
    seeks,
    scenario,
    timers,
    document,
    async poll() {
      const [id, fn] = timers.entries().next().value;
      timers.delete(id);
      await fn();
    },
    $: id => root.getElementById(id),
    navigate: value => {
      page = value;
    },
  };
}

test('裁剪点单击和选区平移提交位置，边界拖动或取消恢复进度，连续操作互不影响', async () => {
  for (const kind of ['live', 'submission'])
    for (const paused of [false, true])
      for (const canceled of [false, true]) {
        const record = {key: 'replay', room: 123, member: '成员', start: 1000, end: 1100, live: false};
        const f = start(
          kind === 'live'
            ? {
                url: 'https://live.bilibili.com/123',
                current: async () => record,
                streams: [{start_time: 1000, end_time: 1100, stream: 'first'}],
              }
            : {},
        );
        await f.app.open();
        const state = {time: 42, preview: null, paused},
          restored = [],
          resumedAt = [];
        let timelineTime,
          resume = false;
        Object.assign(f.scenario.player, {
          position: () => state.preview ?? state.time,
          begin() {
            state.preview = state.time;
          },
          beginScrub() {
            state.preview = state.time;
          },
          seek(time) {
            state.preview = time;
          },
          scrub(time) {
            state.preview = time;
          },
          endScrub(time) {
            restored.push(time);
            state.time = time ?? state.preview;
            state.preview = null;
          },
          end({commit, time}) {
            restored.push(time);
            if (commit) state.time = time ?? state.preview;
            state.preview = null;
          },
        });
        Object.assign(f.scenario.playback, {
          begin() {
            resume = !state.paused;
            state.paused = true;
          },
          end() {
            resumedAt.push(state.time);
            state.paused = !resume;
          },
        });
        f.scenario.timeline.setCurrent = time => (timelineTime = time);
        const {onScrubStart, onPreview, onScrubEnd} = f.scenario.timelineOptions;
        for (const [type, commitPosition] of [
          ['start', false],
          ['end', false],
          ['start', true],
          ['end', true],
          ['selection', true],
        ]) {
          const before = state.time,
            boundary = type === 'end' ? 80 : 10,
            label = `${kind}/${paused}/${canceled}/${type}/${commitPosition}`;
          onScrubStart({type});
          onPreview(boundary);
          timelineTime = boundary;
          assert.equal(f.scenario.player.position(), boundary, label);
          assert.equal(f.scenario.store.clock.value, type === 'end' ? '01:20 / 01:40' : '00:10 / 01:40', label);
          if (kind === 'submission' && !paused) state.time += 3;
          const commit = commitPosition && !canceled;
          const expected = kind === 'submission' && canceled ? state.time : commit ? boundary : before;
          onScrubEnd(boundary, {canceled, commitPosition});
          assert.equal(restored.at(-1), commit ? undefined : before, label);
          assert.equal(f.scenario.player.position(), expected, label);
          assert.equal(timelineTime, expected, label);
          assert.equal(
            f.scenario.store.clock.value,
            `${String(Math.floor(expected / 60)).padStart(2, '0')}:${String(expected % 60).padStart(2, '0')} / 01:40`,
            label,
          );
          assert.equal(state.paused, paused, label);
          if (kind === 'live') assert.equal(resumedAt.at(-1), expected, '恢复播放前先定位到目标进度');

          onScrubStart({type: 'playhead'});
          onPreview(55);
          onScrubEnd(55);
          assert.equal(restored.at(-1), undefined, '连续拖动播放进度不能复用上次裁剪点的恢复位置');
          assert.equal(f.scenario.player.position(), 55, label);
          assert.equal(f.scenario.store.clock.value, '00:55 / 01:40', label);
          assert.equal(state.paused, paused, label);
        }
      }
});

test('直播首帧前不启动缩略图或大小采样，日程换对象后仍只启动一次', async () => {
  const record = {
    key: 'live-key',
    uid: 1,
    room: 123,
    member: '成员',
    title: '直播',
    start: 1000,
    end: 1100,
    live: false,
  };
  const f = start({
    url: 'https://live.bilibili.com/123',
    current: async () => record,
    streams: [{start_time: 1000, end_time: 1100, stream: 'a'}],
  });
  await f.app.open();
  assert.equal(f.scenario.estimates, 0);
  assert.equal(f.scenario.thumbnailResumes, 0);
  assert.equal(f.scenario.thumbnailOptions.defer, true);
  f.scenario.previewOptions.onReady({...record});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.scenario.estimates, 1);
  assert.equal(f.scenario.thumbnailResumes, 1);
  f.scenario.previewOptions.onReady(record);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.scenario.estimates, 1);
  assert.equal(f.scenario.thumbnailResumes, 1);
});

test('实际导出失败在清理 abort 前上报，路由变更仍使用原始选区身份', async () => {
  let reject, started;
  const gate = new Promise(resolve => {
    started = resolve;
  });
  const fixture = start({
    exportWork: options => {
      options.onProgress({phase: 'processing', bytes: 123, estimatedBytes: 456});
      started();
      return new Promise((_, no) => {
        reject = no;
      });
    },
  });
  await fixture.app.open();
  const exporting = fixture.scenario.actions.download();
  await gate;
  fixture.navigate('https://www.bilibili.com/video/BV0987654321');
  reject(new Error('timestamp backwards'));
  await exporting;
  assert.equal(fixture.failures.length, 1);
  const payload = fixture.failures[0];
  assert.equal(payload.event, 'export_failed');
  assert.equal(payload.context.record.cid, 12);
  assert.equal(payload.context.page, 'https://www.bilibili.com/video/BV1234567890');
  assert.equal(payload.context.selection.start, 2);
  assert.equal(payload.context.stage, 'processing');
  assert.equal(fixture.scenario.store.status.value.text, 'timestamp backwards');
});

test('保存位置取消和运行中取消都保持原有 UI，均不记录为错误', async () => {
  const pickerCancel = start({
    picker: async () => {
      throw new DOMException('picker cancelled', 'AbortError');
    },
  });
  await pickerCancel.app.open();
  await pickerCancel.scenario.actions.download();
  assert.equal(pickerCancel.failures.length, 0);
  assert.equal(pickerCancel.scenario.store.status.value.text, '已停止。');
  let started;
  const gate = new Promise(resolve => {
    started = resolve;
  });
  const running = start({
    exportWork: ({signal}) =>
      new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(new Error('network stopped')), {once: true});
        started();
      }),
  });
  await running.app.open();
  const download = running.scenario.actions.download();
  await gate;
  running.scenario.actions.cancel();
  await download;
  assert.equal(running.failures.length, 0);
});

test('缺少浏览器保存能力仍走统一失败入口，保留原有说明', async () => {
  const fixture = start({picker: null});
  await fixture.app.open();
  await fixture.scenario.actions.download();
  assert.equal(fixture.failures.length, 1);
  assert.equal(fixture.failures[0].context.stage, 'select_destination');
  assert.match(fixture.scenario.store.status.value.text, /浏览器不支持保存文件/);
});

test('已捕获的视频和直播加载错误仍上报，正常未开播不当错误', async () => {
  const video = start({
    loadVideo: async () => {
      throw new Error('video metadata unavailable');
    },
  });
  await video.app.open();
  assert.equal(video.failures[0].event, 'video_load_failed');
  assert.equal(video.scenario.store.offline.value.reason, 'video metadata unavailable');
  const live = start({
    url: 'https://live.bilibili.com/123',
    current: async () => {
      throw new Error('room API unavailable');
    },
  });
  await live.app.open();
  assert.equal(live.failures[0].event, 'room_load_failed');
  assert.equal(live.failures[0].context.record.room, 123);
  assert.equal(live.scenario.store.offline.value.reason, 'room API unavailable');
  const offline = start({url: 'https://live.bilibili.com/456'});
  await offline.app.open();
  assert.equal(offline.failures.length, 0);
  assert.equal(offline.scenario.store.offline.value.title, '当前没有直播');
});

test('断流产生的多段录像可逐段选择，整场与片段只保存当前段，单段时隐藏分段', async () => {
  const record = {key: 'k', uid: 1, room: 123, member: '成员', title: '直播', start: 1000, end: 1300, live: false};
  const names = [],
    saves = [];
  const fixture = start({
    url: 'https://live.bilibili.com/123',
    current: async () => record,
    picker: async options => {
      names.push(options.suggestedName);
      return {name: options.suggestedName};
    },
    streams: [
      {start_time: 1000, end_time: 1100, stream: 'a'},
      {start_time: 1200, end_time: 1300, stream: 'b'},
    ],
    groups: [
      {streamIndex: 0, start: 1000},
      {streamIndex: 1, start: 1200},
    ],
    total: 300,
    exportWork: async (options, groups) => {
      saves.push({...options, groups});
      return {saved: true, stopped: false, bytes: 1, duration: 100};
    },
  });
  await fixture.app.open();
  const {store, actions} = fixture.scenario;
  assert.equal(store.segments.value.length, 2);
  assert.deepEqual(fixture.seeks, [0]);
  actions.selectSegment(1);
  assert.deepEqual(fixture.seeks, [0, 200]);
  await fixture.scenario.actions.download();
  assert.equal(saves.length, 1);
  assert.equal(names.length, 1);
  assert.deepEqual(
    saves[0].groups.map(group => group.streamIndex),
    [1],
  );
  const clip = await saves[0].createFile({start: 202, end: 208, index: 0, count: 1});
  assert.equal(clip.name, names[0]);
  fixture.scenario.actions.setWhole(true);
  await fixture.scenario.actions.download();
  assert.equal(saves.length, 2);
  assert.deepEqual(
    saves[1].groups.map(group => group.streamIndex),
    [1],
  );
  assert.equal(names.length, 2);
  assert.match(names[1], /_00-03-20-00-05-00_整场_第2段\.mp4$/);
  assert.equal(store.downloads.value.length, 1);
  assert.match(store.downloads.value[0], /^已保存整场/);
  assert.equal(fixture.scenario.store.status.value.text, '导出完成。');

  const single = start({
    url: 'https://live.bilibili.com/123',
    current: async () => record,
    total: 300,
    streams: [{start_time: 1000, end_time: 1300, stream: 'a'}],
  });
  await single.app.open();
  // One segment: nothing to choose between (the picker is only rendered for two or more).
  assert.equal(single.scenario.store.segments.value.length, 1);
});

for (const url of ['https://www.bilibili.com/', 'https://live.bilibili.com/999'])
  test(`刷新选中的直播沿用场次身份、加入新增录像并保留选区：${url}`, async () => {
    const record = {
      key: 'selected-live',
      uid: 672353429,
      room: 22632424,
      member: '贝拉',
      title: '直播',
      start: 1000,
      end: 1100,
      live: true,
    };
    const calls = [],
      streams = [{start_time: 1000, end_time: 1100, stream: 'first'}];
    const f = start({
      url,
      streams,
      total: 300,
      current: async source => {
        calls.push(source.room);
        return source.room === record.room ? record : null;
      },
    });
    await f.app.open();
    if (url.includes('live.bilibili.com')) {
      f.scenario.actions.library();
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.ok(f.scenario.store.records.value.length);
    f.scenario.actions.openRecord(f.scenario.store.records.value[0]);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.scenario.loads.length, 1);
    assert.deepEqual(f.seeks, [0]);
    calls.length = 0;
    streams.push({start_time: 1200, end_time: 1250, stream: 'latest'});
    assert.equal(f.scenario.store.whole.value, true);
    f.scenario.actions.setWhole(false);
    const selection = {...f.scenario.selection};
    f.scenario.actions.refreshEditor();
    await settle();
    assert.equal(f.scenario.loads.length, 1, '刷新不能重新打开场次，否则丢失选区');
    assert.deepEqual(calls, [], '刷新录像不应重新解析所在网页的直播间');
    assert.equal(f.scenario.plans.at(-1).streams.length, 2);
    assert.equal(f.scenario.store.segments.value.length, 2);
    assert.deepEqual(f.seeks, [0], '播放位置不变');
    assert.deepEqual(f.scenario.selection, selection);
    assert.equal(f.failures.length, 0);
    assert.equal(f.scenario.store.page.value, 'edit');
    assert.equal(f.scenario.store.record.value.key, record.key);
  });

test('后台预热全成员列表与当前直播间，打开面板和切换成员直接复用且不锁死界面', async () => {
  const f = start({url: 'https://www.bilibili.com/'}),
    launcher = f.$('launcher');
  launcher.listeners.pointerenter();
  launcher.listeners.focusin();
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.scenario.historyCalls, 5, '五位成员各自只预热一次');
  await f.app.open();
  assert.equal(f.scenario.historyCalls, 5, '打开面板直接复用预热结果');
  const nextMember =
    f.scenario.store.member.value.id === 'bella'
      ? {id: 'diana', room: 22637261, color: '#E799B0'}
      : {id: 'bella', room: 22632424, color: '#DB7D74'};
  f.scenario.actions.selectMember(nextMember);
  assert.equal(f.scenario.store.busy.value, false, '切换已缓存成员不进入阻塞加载态');
  assert.equal(f.scenario.historyCalls, 5);

  let currentCalls = 0,
    clipCalls = 0;
  const liveRecord = {
    key: 'live-warm',
    uid: 1,
    room: 22637261,
    member: '嘉然',
    title: '直播',
    start: 1000,
    end: 1100,
    live: true,
  };
  const livePage = start({
    url: 'https://live.bilibili.com/22637261',
    current: async source => {
      if (source.room === 22637261) {
        currentCalls++;
        return liveRecord;
      }
      return null;
    },
    clips: async () => {
      clipCalls++;
      return [{start_time: 1000, end_time: 1100, stream: 'https://media.example/live.m3u8'}];
    },
  });
  livePage.$('launcher').listeners.pointerenter();
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  const warmedCurrent = currentCalls;
  assert.ok(warmedCurrent >= 1);
  assert.equal(clipCalls, 1, '打开面板前已预热直播分段列表');
  await livePage.app.open();
  assert.equal(clipCalls, 1, '打开直播剪辑直接复用已预热分段，不重复请求');
});

test('打开失败的录像刷新时重新打开；回放地址更新不打断大小预估', async () => {
  const record = {key: 'replay', room: 123, member: '成员', start: 1000, end: 1100, live: false};
  let clips = 0;
  const f = start({
    url: 'https://live.bilibili.com/123',
    current: async () => record,
    streams: [{start_time: 1000, end_time: 1100, stream: 'first'}],
  });
  f.scenario.player.load = async () => {
    if (!clips++) throw new Error('network');
    return {total: 100, streams: [{start_time: 1000, end_time: 1100, stream: 'first'}]};
  };
  await f.app.open();
  assert.equal(clips, 1);
  f.scenario.actions.refreshEditor();
  await settle();
  assert.equal(clips, 2);
});

test('设为开始越过终点时选区延伸到录像边缘，手动输入时间校验后生效', async () => {
  const record = {key: 'replay', room: 123, member: '成员', start: 1000, end: 1100, live: false};
  const f = start({
    url: 'https://live.bilibili.com/123',
    current: async () => record,
    streams: [{start_time: 1000, end_time: 1100, stream: 'first'}],
  });
  await f.app.open();
  const sets = [];
  f.scenario.timeline.setSelection = (value, refit, source) => {
    f.scenario.timelineOptions.onSelection(value, source);
    sets.push(value);
  };
  f.scenario.timeline.getBounds = () => ({start: 0, end: 100});
  f.scenario.timeline.getSelection = () => ({start: 2, end: 8});
  f.scenario.player.position = () => 50;
  f.scenario.actions.markStart();
  assert.deepEqual({...sets.at(-1)}, {start: 50, end: 100}, '不能缩成一毫秒的选区');
  f.scenario.player.position = () => 1;
  f.scenario.actions.markEnd();
  assert.deepEqual({...sets.at(-1)}, {start: 0, end: 1});
  f.scenario.actions.typeTime('start', '0:05');
  assert.deepEqual({...sets.at(-1)}, {start: 5, end: 8});
  const count = sets.length;
  f.scenario.actions.typeTime('end', 'abc');
  assert.equal(sets.length, count);
  assert.match(f.scenario.store.status.value.text, /时间格式/);
});

test('编辑快捷键：空格播放、I / O 设起止点并退出整场，输入框不触发', async () => {
  const record = {key: 'replay', room: 123, member: '成员', start: 1000, end: 1100, live: false};
  const f = start({
    url: 'https://live.bilibili.com/123',
    current: async () => record,
    streams: [{start_time: 1000, end_time: 1100, stream: 'first'}],
  });
  await f.app.open();
  const sets = [];
  f.scenario.timeline.setSelection = (value, refit, source) => {
    f.scenario.timelineOptions.onSelection(value, source);
    sets.push(value);
  };
  f.scenario.timeline.getBounds = () => ({start: 0, end: 100});
  f.scenario.player.position = () => 5;
  const press = (key, extra = {}) => {
    const event = {
      key,
      code: `Key${key.toUpperCase()}`,
      target: {closest: () => null},
      composedPath: () => [],
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {},
      ...extra,
    };
    f.$('editPage').listeners.keydown(event);
    return event;
  };
  assert.equal(press('i').defaultPrevented, true);
  assert.equal(sets.length, 1);
  press('O');
  assert.equal(sets.length, 2);
  press('i', {ctrlKey: true});
  assert.equal(sets.length, 2);
  press('i', {target: {tagName: 'INPUT', closest: () => null}});
  assert.equal(sets.length, 2);
  f.scenario.actions.setWhole(true);
  const whole = sets.length; // switching to whole also pins the selection to the segment
  press('i');
  assert.equal(sets.length, whole + 1);
  assert.equal(f.scenario.store.whole.value, false);
});

test('页面进入前进后退缓存时保留面板，真正离开才销毁', async () => {
  const f = start({url: 'https://www.bilibili.com/'}),
    destroyed = [];
  f.scenario.player.destroy = () => destroyed.push(true);
  f.scenario.windowListeners.pagehide({persisted: true});
  assert.equal(destroyed.length, 0);
});

test('导出期间拦截关闭页面，结束后解除；本地原画保存不再受浏览器临时配额限制', async () => {
  const record = {key: 'replay', room: 123, member: '成员', start: 1000, end: 1100, live: false};
  const f = start({
    url: 'https://live.bilibili.com/123',
    current: async () => record,
    streams: [{start_time: 1000, end_time: 1100, stream: 'first'}],
    exportWork: async () => {
      assert.ok(f.scenario.windowEvents.includes('+beforeunload'));
      return [];
    },
  });
  await f.app.open();
  f.scenario.windowEvents.length = 0;
  await f.scenario.actions.download();
  assert.deepEqual(
    f.scenario.windowEvents.filter(name => name.endsWith('beforeunload')),
    ['+beforeunload', '-beforeunload'],
  );
  let spaceChecked = false,
    exported = false;
  f.scenario.space = async () => {
    spaceChecked = true;
    throw new Error('浏览器临时空间不足');
  };
  f.scenario.export = async () => {
    exported = true;
    return [];
  };
  await f.scenario.actions.download();
  assert.equal(spaceChecked, false);
  assert.equal(exported, true);
});

test('直播自动增长同步分段、缩略图和导出计划，保留原选区与播放位置', async () => {
  const record = {key: 'live', room: 123, member: '成员', start: 1000, end: 1100, live: true};
  const first = {start_time: 1000, end_time: 1100, stream: 'first'},
    growing = {...first, end_time: 1150, stream: 'grown'},
    latest = {start_time: 1200, end_time: 1300, stream: 'reconnected'};
  let parts = [growing];
  const f = start({
    url: 'https://live.bilibili.com/123',
    current: async () => record,
    streams: [first],
    clips: async () => parts,
  });
  await f.app.open();
  f.scenario.previewOptions.onReady(record);
  await new Promise(resolve => setImmediate(resolve));
  f.scenario.actions.setWhole(false);
  const oldPlan = f.scenario.plans.at(-1),
    oldSelection = {...f.scenario.selection},
    oldSeeks = [...f.seeks];
  await f.poll();
  assert.deepEqual(f.seeks, oldSeeks);
  assert.deepEqual(f.scenario.selection, oldSelection);
  assert.equal(f.scenario.loads.length, 1);
  assert.equal(oldPlan.signal.aborted, true);
  assert.equal(f.scenario.plans.at(-1).streams[0].end_time, 1150);
  assert.equal(f.scenario.thumbnailStreams[0].end_time, 1150);
  assert.equal(f.scenario.extensions.at(-1).end, 150);
  assert.match(f.scenario.store.clock.value, /02:30$/);
  parts = [growing, latest];
  await f.poll();
  assert.equal(f.scenario.store.segments.value.length, 2);
  assert.equal(f.scenario.store.segmentIndex.value, 0);
  assert.deepEqual(f.seeks, oldSeeks);
  assert.equal(f.scenario.extensions.at(-1).end, 150, '新增段不强制切走正在剪辑的旧段');
  f.scenario.actions.selectSegment(1);
  assert.equal(f.seeks.at(-1), 200);
  f.scenario.groups = [
    {streamIndex: 0, start: 1000},
    {streamIndex: 1, start: 1200},
  ];
  f.scenario.export = async (_options, groups) => {
    assert.deepEqual(
      groups.map(group => group.streamIndex),
      [1],
    );
    return {saved: true, bytes: 1, duration: 100};
  };
  f.scenario.actions.setWhole(true);
  await f.scenario.actions.download();
  assert.equal(f.failures.length, 0);
  assert.equal(f.timers.size, 1);
  f.scenario.actions.close();
  assert.equal(f.timers.size, 0);
});

test('自动增长在拖动、后台、导出、关闭时暂停；重新打开恢复，迟到请求不改动旧场次', async () => {
  const record = {key: 'live', room: 123, member: '成员', start: 1000, end: 1100, live: true};
  let finish,
    calls = 0;
  const f = start({
    url: 'https://live.bilibili.com/123',
    current: async () => record,
    streams: [{start_time: 1000, end_time: 1100, stream: 'first'}],
    clips: () => {
      calls++;
      return new Promise(resolve => {
        finish = resolve;
      });
    },
  });
  await f.app.open();
  f.scenario.interacting = true;
  await f.poll();
  assert.equal(calls, 0);
  f.scenario.interacting = false;
  f.document.hidden = true;
  await f.poll();
  assert.equal(calls, 0);
  f.document.hidden = false;
  const pending = f.poll();
  assert.equal(calls, 1);
  f.scenario.actions.close();
  assert.equal(f.timers.size, 0);
  finish([{start_time: 1000, end_time: 1200, stream: 'late'}]);
  await pending;
  assert.equal(f.scenario.extensions.length, 0);
  assert.equal(f.timers.size, 0);
  await f.app.open();
  assert.equal(f.timers.size, 1);
  let done, started;
  const gate = new Promise(resolve => {
    started = resolve;
  });
  f.scenario.export = () =>
    new Promise(resolve => {
      done = resolve;
      started();
    });
  const exporting = f.scenario.actions.download();
  await gate;
  assert.equal(f.timers.size, 0);
  done({saved: true, bytes: 1, duration: 6});
  await exporting;
  assert.equal(f.timers.size, 1);
  f.scenario.actions.back();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.timers.size, 0);
});

test('导出方式互斥：弹幕按默认时间压制，切回原画后不再带弹幕；旧的关键帧设置回到原画', async () => {
  const outputs = [];
  const settings = {'danmaku.adjustment': 4, 'exportMode.live': 'copy'};
  const f = start({
    url: 'https://live.bilibili.com/123',
    current: async () => ({key: 'live', room: 123, start: 0, end: 100}),
    settings,
    exportWork: async options => outputs.push(options),
  });
  await f.app.open();
  assert.equal(f.scenario.store.exportMode.value, 'precise');
  for (const mode of ['danmaku', 'precise', 'danmaku']) {
    f.scenario.actions.setExportMode(mode);
    assert.equal(f.scenario.store.exportMode.value, mode);
    assert.equal(settings['exportMode.live'], mode);
    await f.scenario.actions.download();
    const options = outputs.at(-1);
    assert.equal(Boolean(options.danmaku), mode === 'danmaku');
  }
  f.scenario.actions.setWhole(true);
  await f.scenario.actions.download();
  assert.equal(outputs.at(-1).danmaku, undefined);
  f.scenario.actions.setWhole(false);
  await f.scenario.actions.download();
  assert.ok(outputs.at(-1).danmaku.blacklistCache);
});

test('弹幕预览跟随模式与面板开关，拖动隐藏，整场和离开场次停止', async () => {
  const f = start({
    url: 'https://live.bilibili.com/123',
    current: async () => ({key: 'live', room: 123, start: 0, end: 100}),
  });
  await f.app.open();
  const {actions, danmakuPreview, timelineOptions} = f.scenario;
  assert.equal(danmakuPreview.enabled, false);
  assert.equal(danmakuPreview.source.record.key, 'live');
  actions.setExportMode('danmaku');
  assert.equal(danmakuPreview.enabled, true);
  timelineOptions.onScrubStart({type: 'playhead'});
  assert.equal(danmakuPreview.scrubbing, true);
  timelineOptions.onScrubEnd();
  assert.equal(danmakuPreview.scrubbing, false);
  actions.setWhole(true);
  assert.equal(danmakuPreview.enabled, false);
  actions.setWhole(false);
  assert.equal(danmakuPreview.enabled, true);
  actions.close();
  assert.equal(danmakuPreview.enabled, false);
  await f.app.open();
  assert.equal(danmakuPreview.enabled, true);
  actions.setExportMode('precise');
  assert.equal(danmakuPreview.enabled, false);
  actions.setExportMode('danmaku');
  actions.library();
  await settle();
  assert.equal(danmakuPreview.source, null);
  assert.equal(danmakuPreview.enabled, false);
});

test('直播记住导出方式，投稿固定原画且不覆盖直播选择', async () => {
  const settings = {'exportMode.live': 'danmaku'};
  const outputs = [];
  const options = {
    url: 'https://live.bilibili.com/123',
    current: async () => ({key: 'live', room: 123, start: 0, end: 100}),
    settings,
    exportWork: async options => {
      outputs.push(options);
      return {bytes: 1};
    },
  };
  const f = start(options);
  await f.app.open();
  assert.equal(f.scenario.store.exportMode.value, 'danmaku');
  assert.equal(settings['exportMode.live'], 'danmaku');
  f.navigate('https://www.bilibili.com/video/BV1234567890');
  await f.app.open();
  assert.equal(f.scenario.store.exportMode.value, 'precise', '投稿固定原画，不提供切换');
  await f.scenario.actions.download();
  assert.equal(outputs.at(-1).danmaku, undefined);
  const reopened = start(options);
  await reopened.app.open();
  assert.equal(reopened.scenario.store.exportMode.value, 'danmaku');
  reopened.scenario.actions.setExportMode('precise');
  const again = start(options);
  await again.app.open();
  assert.equal(again.scenario.store.exportMode.value, 'precise');
});

test('successful exports include normal lifecycle logs and live performance aggregates', async () => {
  const f = start({
    exportWork: async options => {
      const stop = options.metrics.start('render');
      stop();
      options.metrics.add('videoFrames', 60);
      options.onProgress({phase: 'complete', progress: 1, videoFrames: 60, processedSeconds: 2});
      return {bytes: 4096};
    },
  });
  await f.app.open();
  await f.scenario.actions.download();
  await new Promise(resolve => setImmediate(resolve));
  const events = f.events.filter(event => event.context.action === 'export');
  assert.deepEqual(
    events.map(event => event.event),
    ['export_started', 'export_stage', 'export_stage', 'export_stage', 'export_completed'],
  );
  assert.equal(new Set(events.map(event => event.id)).size, events.length);
  assert.equal(new Set(events.map(event => event.context.trace.id)).size, 1);
  assert.deepEqual(
    events.map(event => event.context.trace.seq),
    [1, 2, 3, 4, 5],
  );
  const completed = events.at(-1);
  assert.equal(completed.context.trace.status, 'ok');
  assert.equal(completed.context.metrics.stages.render.count, 1);
  assert.equal(completed.context.metrics.counters.videoFrames, 60);
  assert.equal(completed.context.result.writtenBytes, 4096);
  assert.equal(f.failures.length, 0);
});

test('弹幕首屏与后台恢复记录独立耗时，不混入弹幕内容', async () => {
  const record = {key: 'live', room: 123, start: 0, end: 100};
  const f = start({url: 'https://live.bilibili.com/123', current: async () => record});
  await f.app.open();
  for (const resumed of [false, true]) {
    const diagnostic = f.scenario.danmakuOptions.onDiagnostic(record, resumed);
    diagnostic.observe({
      snapshot: () => ({
        elapsedMs: 500,
        firstFrameMs: 400,
        stages: {archiveSetup: {count: 1, totalMs: 200, maxMs: 200}},
        counters: {commentText: '不应上传'},
      }),
    });
    diagnostic.finish();
  }
  await settle();
  for (const action of ['danmaku_preview', 'danmaku_preview_resume']) {
    const event = f.events.find(event => event.event === `${action}_completed`);
    assert.equal(event.context.metrics.firstFrameMs, 400);
    assert.equal(event.context.metrics.stages.archiveSetup.totalMs, 200);
    assert.equal(event.context.record.key, 'live');
    assert.equal(event.context.mode, 'danmaku');
    assert.ok(!JSON.stringify(event).includes('不应上传'));
  }
});

test('正常浏览列表、打开场次和刷新录像也完整记录，便于排查', async () => {
  const record = {key: 'live', room: 123, start: 0, end: 100};
  const f = start({url: 'https://live.bilibili.com/123', current: async () => record});
  await f.app.open();
  f.scenario.actions.refreshEditor();
  await settle();
  f.scenario.actions.library();
  await settle();
  f.scenario.actions.openRecord(record);
  await settle();
  const names = f.events.map(event => event.event);
  for (const name of ['library_load_completed', 'record_load_completed']) assert.ok(names.includes(name), name);
  const video = start();
  await video.app.open();
  await settle();
  assert.ok(video.events.some(event => event.event === 'video_load_completed'));
});

test('直播中刚下播导致 clips 报 code 100 时，自动查回放转已结束、补拉终稿并停止轮询', async () => {
  const now = Math.floor(Date.now() / 1000);
  const record = {key: 'live-ended', uid: 42, room: 123, member: '测试', start: now - 300, end: now, live: true};
  const finalEnd = now - 120;
  const clipCalls = [];
  const historyMembers = [];
  const finalStreams = [{start_time: record.start, end_time: finalEnd, stream: 'https://media.example/final.m3u8'}];
  const f = start({
    url: 'https://live.bilibili.com/123',
    current: async () => record,
    streams: [{start_time: record.start, end_time: finalEnd - 20, stream: 'https://media.example/live.m3u8'}],
    total: finalEnd - 20 - record.start,
    history: async member => {
      historyMembers.push(member);
      return [{...record, live: false, end: finalEnd}];
    },
    clips: async (owner, startAt, endAt) => {
      clipCalls.push({live: owner.live, startAt, endAt});
      if (owner.live) {
        const error = new Error('B 站返回 100：非法参数');
        error.code = 100;
        throw error;
      }
      return finalStreams;
    },
  });
  await f.app.open();
  assert.equal(f.scenario.store.record.value.live, true);
  assert.equal(f.timers.size, 1, '直播中已开启定时轮询');
  await f.scenario.actions.refreshEditor();
  await settle();
  assert.equal(f.failures.length, 0, '下播自愈后不应记录刷新失败');
  assert.equal(f.scenario.store.record.value.live, false);
  assert.equal(f.scenario.store.record.value.end, finalEnd);
  assert.equal(f.scenario.recordUpdates.at(-1).live, false);
  assert.equal(f.scenario.recordUpdates.at(-1).end, finalEnd);
  assert.equal(f.timers.size, 0, '转已结束后停止直播轮询');
  assert.ok(
    historyMembers.some(m => m.uid === 42 && m.name === '测试' && m.room === 123),
    '应按当前场次的身份查询回放列表',
  );
  assert.equal(clipCalls.length, 2);
  assert.equal(clipCalls[0].live, true);
  assert.equal(clipCalls[1].live, false);
  assert.equal(clipCalls[1].endAt, finalEnd - record.start);
});

test('直播中客户端时钟偏快导致 code 100 且回放列表尚未落库时，回退请求终点并正常加载', async () => {
  const now = Math.floor(Date.now() / 1000);
  const record = {key: 'live-skew', uid: 42, room: 123, member: '测试', start: now - 300, end: now, live: true};
  const clipEnds = [];
  const f = start({
    url: 'https://live.bilibili.com/123',
    current: async () => record,
    streams: [{start_time: record.start, end_time: now - 40, stream: 'https://media.example/live.m3u8'}],
    total: 260,
    history: async () => [],
    clips: async (owner, startAt, endAt) => {
      clipEnds.push(endAt);
      if (endAt > 280) {
        const error = new Error('B 站返回 100：非法参数');
        error.code = 100;
        throw error;
      }
      return [{start_time: record.start, end_time: now - 35, stream: 'https://media.example/live-2.m3u8'}];
    },
  });
  await f.app.open();
  await f.scenario.actions.refreshEditor();
  await settle();
  assert.equal(f.failures.length, 0);
  assert.equal(f.scenario.store.record.value.live, true, '仍在直播中不误判为下播');
  assert.equal(clipEnds.length, 2);
  assert.ok(clipEnds[1] < clipEnds[0], '收到 100 后回退了 end_time 重试');
});
