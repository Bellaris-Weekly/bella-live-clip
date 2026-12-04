import {test, before} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {build} from 'esbuild';
import {JSDOM} from 'jsdom';

// Renders the real Preact panel into jsdom and drives it through the store, as application.js does.
// Disabled/hidden logic lives in the components now, so this is where it is verified.
const dom = new JSDOM('<!doctype html><body></body>');
globalThis.window = dom.window;
globalThis.document = dom.window.document;

let ui;
before(async () => {
  const {outputFiles} = await build({
    stdin: {
      contents: `export {mountApp} from './src/ui/app.jsx'; export {createStore} from './src/app/store.js'; export {MEMBERS} from './src/domain/records.js';`,
      resolveDir: process.cwd(),
    },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'neutral',
    mainFields: ['module', 'main'],
    jsx: 'automatic',
    jsxImportSource: 'preact',
  });
  const dir = mkdtempSync(join(tmpdir(), 'ui-panel-'));
  const file = join(dir, 'ui.mjs');
  writeFileSync(file, outputFiles[0].text);
  ui = await import(pathToFileURL(file));
  rmSync(dir, {recursive: true});
});

function mount({preview = false, state = {}, feedback = false, overrides = {}} = {}) {
  const store = ui.createStore({member: ui.MEMBERS[0], exportMode: 'copy'});
  const calls = [];
  const actions = new Proxy(
    {},
    {
      get:
        (_, name) =>
        (...args) => {
          calls.push([name, ...args]);
          return overrides[name]?.(...args);
        },
    },
  );
  if (preview) store.identity.value = {name: '成员'};
  for (const [key, value] of Object.entries(state)) store[key].value = value;
  const root = document.createElement('div');
  document.body.append(root);
  ui.mountApp(root, {store, actions, preview, feedback, members: ui.MEMBERS, studioUrl: 'https://studio.example'});
  return {
    store,
    calls,
    root,
    $: id => root.querySelector(`#${id}`),
    $$: selector => [...root.querySelectorAll(selector)],
  };
}
const live = {kind: 'live', key: 'k', title: '直播', room: 1, start: 0, end: 100};
const submission = {kind: 'submission', key: 'BV1:1', title: '视频', part: 1};
const editing = (record = live, extra = {}) => ({record, page: 'edit', ready: true, ...extra});

test('editor controls are enabled only when idle and ready, including range editing in whole mode', () => {
  for (const busy of [false, true])
    for (const ready of [false, true])
      for (const whole of [false, true]) {
        const f = mount({state: editing(live, {busy, ready, whole})}),
          label = `${busy}/${ready}/${whole}`;
        assert.equal(f.$('download').disabled, busy || !ready, label);
        assert.equal(f.$('wholeRecording').disabled, busy || !ready, label);
        assert.equal(f.$('togglePlayback').disabled, busy || !ready, label);
        const locked = busy || !ready;
        for (const id of ['markStart', 'markEnd', 'selectionStart', 'selectionEnd'])
          assert.equal(f.$(id).disabled, locked, `${id} ${label}`);
        assert.equal(f.$('exportMode') === null, whole, label);
        assert.match(f.$('download').textContent, whole ? /导出整场/ : /^\s*导出$/, label);
        assert.equal(f.$('download').hidden, false);
        assert.equal(f.root.querySelector('[aria-label="返回场次列表"]').disabled, busy, label);
        assert.equal(f.$('refreshEditor').disabled, busy, label);
        for (const button of f.$$('[data-mode]')) assert.equal(button.disabled, busy, label);
      }
});

const flush = () => new Promise(resolve => queueMicrotask(resolve));

test('the stop button exists only while busy and locks during whole-recording shutdown', async () => {
  const idle = mount({state: editing()});
  assert.equal(idle.$('cancel'), null);
  const f = mount({state: editing(live, {busy: true, whole: true})});
  assert.equal(f.$('cancel').disabled, false);
  f.store.stopping.value = true;
  await flush();
  assert.equal(f.$('cancel').disabled, true);
  assert.equal(f.$('download').disabled, true);
  f.store.stopping.value = false;
  await flush();
  assert.equal(f.$('cancel').disabled, false);
  f.$('cancel').click();
  assert.equal(f.calls.at(-1)[0], 'cancel');
  f.store.busy.value = false;
  await flush();
  assert.equal(f.$('cancel'), null);
});

test('the export-mode picker is shown for live and video clips, hiding danmaku for videos and everything for whole', async () => {
  for (const [record, modes] of [
    [live, ['copy', 'precise', 'danmaku']],
    [submission, ['copy', 'precise']],
  ]) {
    const f = mount({state: editing(record)});
    assert.deepEqual(
      f.$$('[data-mode]').map(button => button.dataset.mode),
      modes,
    );
    assert.equal(f.$('wholeRecording') === null, record.kind === 'submission');
    f.store.exportMode.value = 'precise';
    await flush();
    assert.deepEqual(
      f.$$('[data-mode][aria-pressed="true"]').map(button => button.dataset.mode),
      ['precise'],
    );
    f.$$('[data-mode]')[0].click();
    assert.deepEqual(f.calls.at(-1).slice(0, 2), ['setExportMode', 'copy']);
    if (record === live) {
      f.store.whole.value = true;
      await flush();
      assert.equal(f.$('exportMode'), null);
    }
  }
});

test('segment picker renders only for two or more segments and marks the selected one', async () => {
  const f = mount({state: editing(live, {segments: [{label: 'a'}]})});
  assert.equal(f.$('segments'), null);
  f.store.segments.value = [{label: 'a'}, {label: 'b'}];
  f.store.segmentIndex.value = 1;
  await flush();
  const buttons = f.$$('#segments button');
  assert.deepEqual(
    buttons.map(button => button.getAttribute('aria-pressed')),
    ['false', 'true'],
  );
  buttons[0].click();
  assert.deepEqual(f.calls.at(-1), ['selectSegment', 0]);
  f.store.busy.value = true;
  await flush();
  assert.ok(f.$$('#segments button').every(button => button.disabled));
});

test('editor buttons and typed times call their actions; the refresh label follows the record kind', async () => {
  const f = mount({state: editing()});
  f.$('markStart').click();
  f.$('markEnd').click();
  f.$('download').click();
  f.$('selectionStart').value = '0:05';
  f.$('selectionStart').dispatchEvent(new dom.window.Event('change', {bubbles: true}));
  assert.deepEqual(
    f.calls.map(call => call[0]),
    ['markStart', 'markEnd', 'download', 'typeTime'],
  );
  assert.deepEqual(f.calls.at(-1), ['typeTime', 'start', '0:05']);
  assert.equal(f.$('refreshEditor').getAttribute('aria-label'), '刷新录像');
  f.store.record.value = submission;
  await flush();
  assert.equal(f.$('refreshEditor').getAttribute('aria-label'), '重新加载视频');
});

test('library lists records, disables them and member switches while busy, and offers the current video', async () => {
  const f = mount();
  assert.equal(f.$('currentVideo'), null);
  f.store.records.value = [
    {...live, key: 'a'},
    {...live, key: 'b', title: '另一场', start: 5},
  ];
  f.store.observedRoute.value = 'BV1:1';
  await flush();
  assert.deepEqual(
    f.$$('.records .record').map(button => button.dataset.recordKey),
    ['a', 'b'],
  );
  assert.ok(f.$('currentVideo'));
  f.$$('.records .record')[1].click();
  assert.equal(f.calls.at(-1)[0], 'openRecord');
  assert.equal(f.calls.at(-1)[1].key, 'b');
  assert.equal(f.$$('[data-member][aria-pressed="true"]').length, 1);
  f.store.busy.value = true;
  await flush();
  for (const button of [...f.$$('.record'), ...f.$$('[data-member]'), f.$('refreshLibrary'), f.$('currentVideo')])
    assert.equal(button.disabled, true);
  f.store.page.value = 'edit';
  await flush();
  assert.equal(f.$('library').hidden, true);
  assert.equal(f.$('editPage').hidden, false);
});

test('feedback shows only while busy, on error or with saved downloads, and keeps meters accurate', async () => {
  const f = mount();
  assert.equal(f.$('feedback'), null);
  f.store.status.value = {text: '导出完成。', error: false};
  await flush();
  assert.equal(f.$('feedback'), null);
  f.store.status.value = {text: '失败', error: true};
  await flush();
  assert.equal(f.$('status').textContent, '失败');
  assert.equal(f.$('status').dataset.error, 'true');
  f.store.status.value = {text: '', error: false};
  f.store.downloads.value = ['已保存整场 1'];
  await flush();
  assert.equal(f.$$('#downloads p').length, 1);
  f.store.downloads.value = [];
  f.store.busy.value = true;
  f.store.progress.value = 42;
  await flush();
  assert.equal(f.root.querySelector('[role=progressbar]').getAttribute('aria-valuenow'), '42');
  f.store.progress.value = NaN;
  await flush();
  const meter = f.root.querySelector('[role=progressbar]');
  assert.equal(meter.hasAttribute('aria-valuenow'), false);
  assert.ok(meter.classList.contains('is-indeterminate'));
  f.store.progress.value = null;
  await flush();
  assert.equal(f.root.querySelector('[role=progressbar]'), null);
});

test('offline page shows the reason and offers history and recheck', () => {
  const f = mount({state: {page: 'offline', offline: {title: '当前没有直播', reason: '可以看看历史回放。'}}});
  assert.equal(f.$('offline').hidden, false);
  assert.match(f.$('offline').textContent, /当前没有直播.*可以看看历史回放。/);
  const [history, recheck] = f.$$('#offline button');
  assert.equal(history.textContent.trim(), '浏览历史场次');
  assert.equal(recheck.textContent.trim(), '重新检查');
  history.click();
  recheck.click();
  assert.deepEqual(
    f.calls.map(call => call[0]),
    ['library', 'retryCurrent'],
  );
});

test('the header follows the page and the version link renders from its state', async () => {
  const f = mount({state: editing()});
  assert.equal(f.$('recordTitle').textContent, '直播');
  f.store.record.value = {...live, member: '成员', start: null, schedule: {type: '突击'}};
  await flush();
  assert.equal(f.root.querySelector('.head-meta').textContent, '成员 · 突击');
  f.store.version.value = {
    label: 'v1',
    update: false,
    href: null,
    title: '点击检查更新',
    description: 'd',
    busy: false,
  };
  await flush();
  assert.equal(f.$('version').getAttribute('role'), 'button');
  assert.equal(f.$('version').hasAttribute('href'), false);
  f.store.version.value = {...f.store.version.value, update: true, href: 'https://example.com/a.user.js'};
  await flush();
  assert.equal(f.$('version').getAttribute('href'), 'https://example.com/a.user.js');
  assert.equal(f.$('version').hasAttribute('role'), false);
  f.store.page.value = 'library';
  await flush();
  assert.equal(f.$('recordTitle'), null);
  assert.equal(f.root.querySelector('[aria-label="返回场次列表"]'), null);
});

test('Preview is labeled beside the library name and editor title, including before login', async () => {
  for (const preview of [false, true]) {
    const f = mount({preview});
    const labelAfter = selector => f.root.querySelector(`#header ${selector} + .badge`)?.textContent;
    assert.equal(labelAfter('h1'), preview ? 'Preview' : undefined);
    f.store.record.value = live;
    f.store.page.value = 'edit';
    await flush();
    assert.equal(labelAfter('.crumb'), preview ? 'Preview' : undefined);
    assert.equal(f.$('recordTitle').textContent, live.title);
  }
  const loggedOut = mount({preview: true, state: {identity: null}});
  assert.equal(loggedOut.root.querySelector('#header h1 + .badge').textContent, 'Preview');
});

test('a restarted live is one card that lists every recording and opens the longest, or the one on air', async () => {
  const f = mount();
  const at = minute => Date.parse('2026-11-18T10:38:00Z') / 1000 + minute * 60;
  const schedule = {type: '突击', participants: [{name: '乃琳'}]};
  const part = (key, from, to, extra = {}) => ({
    ...live,
    key,
    room: 22625027,
    start: at(from),
    end: at(to),
    schedule,
    ...extra,
  });
  const records = [part('last', 42, 223), part('short', 40, 42), part('first', 0, 40)];
  f.store.records.value = records;
  await flush();
  assert.equal(f.$$('.record').length, 1);
  assert.equal(f.root.querySelector('.recording-parts-label').textContent, '多段录像：');
  assert.deepEqual(
    f.$$('.recording-part').map(button => button.textContent),
    ['18:38 · 40分钟', '19:18 · 2分钟', '19:20 · 3小时1分'],
  );
  assert.match(f.root.querySelector('.record-meta').textContent, /18:38.*3小时43分/);
  // A single participant keeps their avatar; the type stays rightmost.
  assert.equal(f.$$('.record-side .person').length, 1);
  assert.equal(f.root.querySelector('.record-side').lastElementChild.textContent, '突击');
  f.root.querySelector('.record').click();
  assert.equal(f.calls.at(-1)[1].key, 'last');
  f.$$('.recording-part')[0].click();
  assert.equal(f.calls.at(-1)[1].key, 'first');
  f.store.records.value = [part('on-air', 42, 43, {live: true}), records[2]];
  await flush();
  assert.match(f.$$('.recording-part').at(-1).textContent, /直播中/);
  f.root.querySelector('.record').click();
  assert.equal(f.calls.at(-1)[1].key, 'on-air');
  f.store.records.value = [records[0]];
  await flush();
  assert.equal(f.$$('.recording-part').length, 0);
});

test('settings sheet is hidden until opened; preview-only controls and the login gate follow the build and identity', async () => {
  const pub = mount();
  assert.equal(pub.root.querySelector('.sheet-layer').hidden, true);
  assert.equal(pub.$('studioLogin'), null);
  assert.equal(pub.$('editorSide'), null);
  assert.ok(pub.$('shortcut'));
  assert.equal(pub.$('markShortcut'), null);
  pub.root.querySelector('[aria-label="设置"]').click();
  await flush();
  assert.equal(pub.root.querySelector('.sheet-layer').hidden, false);
  assert.equal(pub.root.querySelector('#panel')?.hasAttribute('data-logged-out') ?? false, false);

  const preview = mount({preview: true});
  assert.equal(preview.$('studioLogin').hidden, true);
  assert.ok(preview.$('markShortcut'));
  // Internal-only panels are injected by application.js, so the public build never bundles them.
  assert.equal(preview.$('editorSide'), null);
  const none = () => null;
  preview.store.extras.value = {ui: {MarkPins: none, MarksPanel: none, MiniMarks: none, ComposeSheet: none}};
  await flush();
  assert.ok(preview.$('editorSide'));
  preview.store.identity.value = null;
  await flush();
  assert.equal(preview.$('studioLogin').hidden, false);
  assert.ok(preview.$('panel').hasAttribute('data-logged-out'));
  assert.equal(preview.$('version'), null);
  assert.equal(preview.$('studioLogin').querySelector('a').getAttribute('href'), 'https://studio.example/plugin/link');
});

test('launcher toggles through its action and the panel visibility follows store.open', async () => {
  const f = mount();
  assert.equal(f.$('panel').hidden, true);
  f.$('openPanel').click();
  assert.equal(f.calls.at(-1)[0], 'launch');
  f.store.open.value = true;
  await flush();
  assert.equal(f.$('panel').hidden, false);
  f.$('close').click();
  assert.equal(f.calls.at(-1)[0], 'close');
});

test('feedback sits beside settings only when logs are configured, and sends the chosen kind', async () => {
  assert.equal(mount().root.querySelector('[aria-label="反馈"]'), null, 'builds without a log endpoint hide it');
  const results = ['failed', 'rate_limited', 'sent'];
  const f = mount({feedback: true, overrides: {sendFeedback: async () => results.shift()}});
  const button = f.root.querySelector('button[aria-label="反馈"]');
  assert.equal(button.nextElementSibling.getAttribute('aria-label'), '设置');
  const sheet = f.root.querySelector('form.sheet').parentElement;
  assert.equal(sheet.hidden, true);
  button.click();
  await flush();
  assert.equal(sheet.hidden, false);
  const submit = sheet.querySelector('button[type="submit"]'),
    text = f.$('feedbackText');
  const kinds = [...sheet.querySelectorAll('[aria-label="反馈类型"] button')];
  assert.deepEqual(
    kinds.map(item => [item.textContent, item.getAttribute('aria-pressed')]),
    [
      ['问题反馈', 'true'],
      ['功能建议', 'false'],
    ],
  );
  assert.equal(submit.disabled, true, 'empty text cannot be sent');
  text.value = '   ';
  text.dispatchEvent(new window.Event('input', {bubbles: true}));
  await flush();
  assert.equal(submit.disabled, true, 'whitespace only cannot be sent');
  kinds[1].click();
  await flush();
  assert.equal(kinds[1].getAttribute('aria-pressed'), 'true');
  assert.match(submit.textContent, /发送功能建议/);
  text.value = '想要批量导出';
  text.dispatchEvent(new window.Event('input', {bubbles: true}));
  await flush();
  const settle = () => new Promise(resolve => setTimeout(resolve));
  submit.click();
  await settle();
  assert.deepEqual(f.calls.at(-1), ['sendFeedback', 'suggestion', '想要批量导出']);
  assert.match(sheet.querySelector('[role="alert"]').textContent, /没有发送成功/);
  assert.equal(text.value, '想要批量导出', 'a failed send keeps the draft');
  submit.click();
  await settle();
  assert.match(sheet.querySelector('[role="alert"]').textContent, /太频繁/);
  text.dispatchEvent(new window.Event('input', {bubbles: true}));
  await flush();
  assert.equal(sheet.querySelector('[role="alert"]'), null, 'editing clears a stale error');
  submit.click();
  await settle();
  assert.equal(sheet.hidden, true);
  assert.equal(text.value, '');
  assert.match(f.root.querySelector('.toast').textContent, /功能建议已发送/);
});
