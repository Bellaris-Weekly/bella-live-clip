import {test} from 'node:test';
import assert from 'node:assert/strict';
import {formatTimeRange} from '../../../src/shared/format.js';
import {createTimeline, fitSelection} from '../../../src/ui/timeline.js';

class Element {
  writes = 0;
  children = [];
  attributes = {};
  handlers = {};
  dataset = {};
  classList = {add() {}, remove() {}};
  style = new Proxy(
    {
      setProperty(key, value) {
        this[key] = value;
      },
    },
    {
      set: (target, key, value) => {
        this.writes++;
        target[key] = value;
        return true;
      },
    },
  );
  set textContent(value) {
    this.writes++;
    this.text = value;
  }
  get textContent() {
    return this.text;
  }
  setAttribute(key, value) {
    this.writes++;
    this.attributes[key] = value;
  }
  replaceChildren(...children) {
    this.writes++;
    this.children = children;
  }
  append(...children) {
    this.writes++;
    this.children.push(...children);
  }
  addEventListener(name, handler) {
    this.handlers[name] = handler;
  }
  getBoundingClientRect() {
    return {left: 0, width: 100};
  }
  focus() {
    this.focused = true;
  }
  closest() {
    return this.dataset.handle ? this : null;
  }
  setPointerCapture() {
    this.captured = true;
  }
  hasPointerCapture() {
    return this.captured;
  }
  releasePointerCapture() {
    this.captured = false;
  }
}

function fixture(t) {
  let id = 0;
  const frames = new Map();
  for (const [key, value] of [
    ['document', {createElement: () => new Element()}],
    ['cancelAnimationFrame', id => frames.delete(id)],
    [
      'requestAnimationFrame',
      fn => {
        frames.set(++id, fn);
        return id;
      },
    ],
    ['matchMedia', () => ({matches: false})],
  ]) {
    const saved = Object.getOwnPropertyDescriptor(globalThis, key);
    globalThis[key] = value;
    t.after(() => {
      if (saved) Object.defineProperty(globalThis, key, saved);
      else delete globalThis[key];
    });
  }
  const elements = Object.fromEntries(
    ['track', 'startHandle', 'endHandle', 'selectionElement', 'playhead', 'ticks', 'labels'].map(key => [
      key,
      new Element(),
    ]),
  );
  elements.startHandle.dataset.handle = 'start';
  elements.endHandle.dataset.handle = 'end';
  const previews = [],
    selections = [],
    views = [];
  const timeline = createTimeline({
    ...elements,
    onRange: ({start, end}) => {
      elements.labels.textContent = formatTimeRange(start, end);
    },
    onPreview: value => previews.push(value),
    onSelection: value => selections.push(value),
    onView: (view, motion) => views.push({view, motion}),
  });
  const staticElements = [
    elements.startHandle,
    elements.endHandle,
    elements.selectionElement,
    elements.labels,
    elements.ticks,
    ...elements.ticks.children,
  ];
  return {
    ...elements,
    timeline,
    previews,
    selections,
    views,
    frames,
    advance(now) {
      const callbacks = [...frames.values()];
      frames.clear();
      callbacks.forEach(fn => fn(now));
    },
    staticWrites: () => staticElements.map(el => el.writes),
  };
}

test('播放进度与点击预览只更新指针，短片和长场均不重写刻度或选区', t => {
  const f = fixture(t);
  for (const duration of [24, 7200]) {
    f.timeline.reset(duration);
    const writes = f.staticWrites(),
      selectionCount = f.selections.length;
    for (const fraction of [0.1, 0.5, 0.9]) {
      f.timeline.setCurrent(duration * fraction);
      assert.ok(Math.abs(parseFloat(f.playhead.style.left) - fraction * 100) < 1e-9);
      assert.equal(f.playhead.hidden, false);
    }
    f.track.handlers.pointerdown({button: 0, clientX: 75, pointerId: 1, target: f.track, preventDefault() {}});
    assert.equal(f.previews.at(-1), duration * 0.75);
    assert.equal(f.playhead.style.left, '75%');
    f.timeline.setCurrent(0);
    assert.equal(f.playhead.style.left, '75%', '拖动中忽略播放器的旧进度');
    f.track.handlers.pointerup({pointerId: 1});
    assert.deepEqual(f.staticWrites(), writes);
    assert.equal(f.selections.length, selectionCount);
    assert.deepEqual(f.timeline.getSelection(), {start: 0, end: duration});
  }
});

test('拖动和键盘预览都区分播放进度与起止点，松手可恢复真实播放位置', t => {
  const f = fixture(t);
  let interaction;
  const timeline = createTimeline({
    ...f,
    onPreview: time => f.previews.push(time),
    onScrubStart: options => {
      interaction = options.type;
    },
    onScrubEnd: () => {
      if (interaction !== 'playhead') timeline.setCurrent(50);
    },
  });
  for (const type of ['playhead', 'start', 'end']) {
    timeline.reset(100, {start: 20, end: 80});
    timeline.setCurrent(50);
    const target = type === 'playhead' ? f.track : f[type + 'Handle'];
    const event = {button: 0, clientX: 60, pointerId: 1, target, preventDefault() {}};
    f.track.handlers.pointerdown(event);
    assert.equal(interaction, type);
    assert.equal(f.previews.at(-1), type === 'playhead' ? 60 : type === 'start' ? 20 : 80);
    f.track.handlers.pointerup(event);
    assert.equal(f.playhead.style.left, type === 'playhead' ? '60%' : '50%');
    interaction = null;
    timeline.handleKeyDown({key: 'ArrowRight', code: 'ArrowRight', target, preventDefault() {}, stopPropagation() {}});
    assert.equal(interaction, type);
    assert.equal(f.playhead.style.left, type === 'playhead' ? '65%' : '50%');
  }
});

test('拖动裁剪边界只移动预览，播放标记保留原时间且忽略播放器的预览回调', t => {
  const f = fixture(t);
  for (const type of ['start', 'end']) {
    f.timeline.reset(100, {start: 20, end: 80});
    f.timeline.setCurrent(50);
    const x = type === 'start' ? 20 : 80;
    f.track.handlers.pointerdown({
      button: 0,
      clientX: x,
      pointerId: 1,
      target: f[type + 'Handle'],
      preventDefault() {},
    });
    assert.equal(f.previews.at(-1), x);
    assert.equal(f.playhead.style.left, '50%');
    for (const delta of [5, 10, 15]) {
      f.track.handlers.pointermove({buttons: 1, clientX: x + delta, pointerId: 1});
      f.advance(delta);
      assert.equal(f.previews.at(-1), x + delta);
      assert.equal(f.timeline.getSelection()[type], x + delta);
      f.timeline.setCurrent(x + delta);
      assert.equal(f.playhead.style.left, '50%');
    }
    f.track.handlers.pointerup({pointerId: 1});
    assert.equal(f.playhead.style.left, '50%');
    f.advance(0);
    f.advance(420);
    const view = f.timeline.getView();
    assert.ok(Math.abs(parseFloat(f.playhead.style.left) - ((50 - view.start) / (view.end - view.start)) * 100) < 1e-8);
  }
});

test('松手事件丢失后，失去指针捕获的拖动不能继续冻结播放进度', t => {
  const f = fixture(t);
  const ends = [];
  const timeline = createTimeline({
    ...f,
    onPreview: time => timeline.setCurrent(time),
    onScrubEnd: (...args) => ends.push(args),
  });
  for (const type of ['start', 'end', 'playhead']) {
    timeline.reset(100, {start: 20, end: 80});
    timeline.setCurrent(50);
    f.track.handlers.pointerdown({
      button: 0,
      clientX: 50,
      pointerId: 1,
      target: type === 'playhead' ? f.track : f[type + 'Handle'],
      preventDefault() {},
    });
    f.track.handlers.pointermove({buttons: 1, clientX: 55, pointerId: 1});
    f.advance(0);
    f.track.handlers.pointermove({buttons: 1, clientX: 60, pointerId: 1});
    // The browser releases capture on leaving the page; the release event
    // need not reach the userscript's track before playback continues.
    f.track.captured = false;
    const count = ends.length;
    timeline.setCurrent(51);
    f.advance(0);
    f.advance(420);
    timeline.setCurrent(52);
    assert.equal(ends.length, count + 1);
    assert.equal(timeline.isInteracting(), false);
    const view = timeline.getView();
    assert.ok(Math.abs(parseFloat(f.playhead.style.left) - ((52 - view.start) / (view.end - view.start)) * 100) < 1e-8);
  }
});

test('缩放和选区调整复用刻度节点，锁定只改变边界可用状态', t => {
  const f = fixture(t);
  f.timeline.reset(100);
  const nodes = [...f.ticks.children];
  assert.deepEqual(
    nodes.map(el => el.textContent),
    ['00:00:00', '00:00:25', '00:00:50', '00:01:15', '00:01:40'],
  );
  f.track.handlers.wheel({deltaY: Math.log(0.5) / 0.005, deltaX: 0, clientX: 50, shiftKey: false, preventDefault() {}});
  assert.deepEqual(f.timeline.getView(), {start: 25, end: 75});
  assert.deepEqual(
    nodes.map(el => el.textContent),
    ['00:00:25', '00:00:37', '00:00:50', '00:01:02', '00:01:15'],
  );
  f.timeline.setCurrent(10);
  assert.equal(f.playhead.hidden, true);
  f.timeline.setCurrent(50);
  assert.equal(f.playhead.hidden, false);
  assert.equal(f.playhead.style.left, '50%');
  f.timeline.setSelection({start: 30, end: 70});
  assert.equal(f.startHandle.style.left, '10%');
  assert.equal(f.endHandle.style.left, '90%');
  assert.equal(f.labels.textContent, '00:30 — 01:10');
  assert.equal(f.startHandle.attributes['aria-valuenow'], '30.000');
  const writes = f.staticWrites();
  for (const locked of [true, false]) {
    f.timeline.lock(locked);
    assert.equal(f.startHandle.disabled, locked);
    assert.equal(f.endHandle.disabled, locked);
    assert.deepEqual(f.staticWrites(), writes);
  }
  f.timeline.reset(24);
  assert.equal(f.endHandle.attributes['aria-valuemax'], 24);
  assert.deepEqual(f.ticks.children, nodes);
  nodes.forEach((node, i) => assert.equal(f.ticks.children[i], node));
});

test('左右边界松手后整条视野连续放大，刻度保留时间参照，选区不回弹', t => {
  const f = fixture(t);
  for (const duration of [24, 7200])
    for (const type of ['start', 'end']) {
      f.timeline.reset(duration, {start: duration * 0.2, end: duration * 0.8});
      f.timeline.setCurrent(duration * 0.5);
      const event = {
        button: 0,
        clientX: type === 'start' ? 20 : 80,
        pointerId: 1,
        target: f[type + 'Handle'],
        preventDefault() {},
      };
      f.track.handlers.pointerdown(event);
      f.track.handlers.pointermove({...event, buttons: 1, clientX: type === 'start' ? 30 : 70});
      f.track.handlers.pointerup(event);
      const selected = f.timeline.getSelection(),
        before = f.timeline.getView(),
        ticks = f.ticks.children.map(el => el.textContent);
      assert.deepEqual(before, {start: 0, end: duration}, '松手当帧不跳到目标视野');
      assert.equal(f.views.at(-1).motion.animating, true, '松手即通知目标视野，在动画期间开始生成倒计时');
      assert.deepEqual(f.views.at(-1).motion.target, fitSelection(selected.start, selected.end, duration));
      f.advance(0);
      f.advance(210);
      const middle = f.timeline.getView(),
        target = fitSelection(selected.start, selected.end, duration);
      assert.ok(middle.end - middle.start < duration);
      assert.ok(middle.end - middle.start > target.end - target.start);
      assert.deepEqual(
        f.ticks.children.map(el => el.textContent),
        ticks,
        '缩放时原刻度随画面移动',
      );
      assert.ok(parseFloat(f.ticks.children[0].style.left) < 0);
      assert.equal(f.views.at(-1).motion.animating, true);
      const expected = ((duration * 0.5 - middle.start) / (middle.end - middle.start)) * 100;
      assert.ok(Math.abs(parseFloat(f.playhead.style.left) - expected) < 1e-8);
      f.advance(420);
      assert.deepEqual(f.timeline.getView(), target);
      assert.deepEqual(f.timeline.getSelection(), selected);
      assert.equal(f.views.at(-1).motion.animating, false);
      assert.equal(f.frames.size, 0);
    }
});

test('缩放帧复用轨道宽度，不重写未变化的选区表单和滑块属性', t => {
  const f = fixture(t);
  let reads = 0,
    attributes = 0;
  f.track.getBoundingClientRect = () => {
    reads++;
    return {left: 0, width: 100};
  };
  for (const handle of [f.startHandle, f.endHandle]) {
    const setAttribute = handle.setAttribute.bind(handle);
    handle.setAttribute = (...args) => {
      attributes++;
      setAttribute(...args);
    };
  }
  f.timeline.reset(7200);
  f.timeline.setSelection({start: 600, end: 620}, true);
  const before = {reads, attributes, labels: f.labels.writes};
  for (const time of [0, 70, 140, 210, 280, 350, 420]) f.advance(time);
  assert.deepEqual({reads, attributes, labels: f.labels.writes}, before);
  assert.equal(f.labels.textContent, '10:00 — 10:20');
  f.timeline.setSelection({start: 610, end: 620});
  assert.equal(f.labels.textContent, '10:10 — 10:20');
  assert.equal(f.startHandle.attributes['aria-valuenow'], '610.000');
});

test('动画被新交互、换场或锁定打断后没有旧帧回跳', t => {
  const f = fixture(t);
  for (const action of ['pointer', 'wheel', 'keyboard', 'reset', 'lock', 'stop']) {
    f.timeline.lock(false);
    f.timeline.reset(100);
    f.timeline.setSelection({start: 20, end: 60}, true);
    f.advance(0);
    f.advance(120);
    const middle = f.timeline.getView();
    if (action === 'pointer')
      f.track.handlers.pointerdown({button: 0, clientX: 50, pointerId: 1, target: f.track, preventDefault() {}});
    if (action === 'wheel') f.track.handlers.wheel({deltaY: -20, deltaX: 0, clientX: 50, preventDefault() {}});
    if (action === 'keyboard')
      f.timeline.handleKeyDown({
        key: 'ArrowRight',
        code: 'ArrowRight',
        target: f.startHandle,
        preventDefault() {},
        stopPropagation() {},
      });
    if (action === 'reset') f.timeline.reset(24);
    if (action === 'lock') f.timeline.lock(true);
    if (action === 'stop') f.timeline.stop();
    const interrupted = f.timeline.getView();
    f.advance(1000);
    assert.deepEqual(f.timeline.getView(), interrupted, '旧动画不能恢复');
    if (action === 'pointer') {
      assert.deepEqual(interrupted, middle);
      f.track.handlers.pointerup({pointerId: 1});
    }
    if (action === 'keyboard') {
      f.advance(1420);
      assert.ok(f.timeline.getSelection().start > 20);
    }
    if (action === 'reset') assert.deepEqual(interrupted, {start: 0, end: 24});
  }
});

test('减少动态效果时直接聚焦且不安排动画帧', t => {
  const f = fixture(t);
  globalThis.matchMedia = () => ({matches: true});
  f.timeline.reset(100);
  f.timeline.setSelection({start: 30, end: 40}, true);
  assert.deepEqual(f.timeline.getView(), fitSelection(30, 40, 100));
  assert.equal(f.frames.size, 0);
});

test('靠近首尾的细小选区在整个放大过程都留在视野内', t => {
  const f = fixture(t);
  for (const selection of [
    {start: 1, end: 2},
    {start: 98, end: 99},
  ]) {
    f.timeline.reset(100);
    f.timeline.setSelection(selection, true);
    for (let now = 0; now <= 420; now += 21) {
      f.advance(now);
      const view = f.timeline.getView();
      assert.ok(view.start <= selection.start && view.end >= selection.end);
    }
  }
});

function arrow(f, target, key = 'ArrowRight', extra = {}) {
  const event = {
    target,
    key,
    code: {',': 'Comma', '.': 'Period'}[key] ?? key,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {
      this.stopped = true;
    },
    ...extra,
  };
  f.timeline.handleKeyDown(event);
  return event;
}

test('左右键按五秒调整播放位置，连续按键累积且不改选区', t => {
  const f = fixture(t);
  for (const duration of [24, 7200]) {
    f.timeline.reset(duration);
    f.timeline.setCurrent(7);
    const writes = f.staticWrites();
    for (const [key, expected, extra] of [
      ['ArrowRight', 12, {}],
      ['ArrowRight', 17, {repeat: true}],
      ['ArrowLeft', 12, {}],
    ]) {
      const event = arrow(f, f.track, key, extra);
      assert.equal(f.previews.at(-1), expected);
      assert.equal(event.defaultPrevented, true);
      assert.equal(event.stopped, true);
    }
    assert.deepEqual(f.timeline.getSelection(), {start: 0, end: duration});
    assert.deepEqual(f.staticWrites(), writes);
    f.timeline.setCurrent(duration - 2);
    arrow(f, f.track);
    assert.equal(f.previews.at(-1), duration);
    f.timeline.setCurrent(2);
    arrow(f, f.track, 'ArrowLeft');
    assert.equal(f.previews.at(-1), 0);
  }
});

test('点击任一边界会聚焦，缩放后与重复按键仍按五秒调整同一边界', t => {
  const f = fixture(t);
  for (const duration of [24, 7200])
    for (const type of ['start', 'end']) {
      f.timeline.reset(duration, {start: 6, end: duration - 6});
      const handle = f[type + 'Handle'];
      f.track.handlers.pointerdown({button: 0, clientX: 50, pointerId: 1, target: handle, preventDefault() {}});
      f.track.handlers.pointerup({pointerId: 1});
      assert.equal(handle.focused, true);
      f.advance(0);
      f.advance(420);
      const original = f.timeline.getSelection(),
        key = type === 'start' ? 'ArrowLeft' : 'ArrowRight',
        expected = type === 'start' ? 1 : duration - 1;
      arrow(f, handle, key);
      assert.equal(f.timeline.getSelection()[type], expected);
      assert.equal(f.previews.at(-1), expected);
      const other = type === 'start' ? 'end' : 'start';
      assert.equal(f.timeline.getSelection()[other], original[other]);
      arrow(f, handle, key, {repeat: true});
      assert.equal(f.timeline.getSelection()[type], type === 'start' ? 0 : duration);
      const before = f.timeline.getSelection();
      f.track.handlers.pointerdown({button: 0, clientX: 50, pointerId: 2, target: f.track, preventDefault() {}});
      f.track.handlers.pointerup({pointerId: 2});
      assert.equal(f.track.focused, true);
      const position = f.previews.at(-1);
      arrow(f, f.track, 'ArrowLeft');
      assert.equal(f.previews.at(-1), Math.max(0, position - 5));
      assert.deepEqual(f.timeline.getSelection(), before);
    }
});

test('方向键调整不能让起止点交叉，短于五秒的录像也保持有效选区', t => {
  const f = fixture(t);
  for (const duration of [0.0008, 3, 100]) {
    f.timeline.reset(duration, {start: 0, end: Math.min(duration, 3)});
    arrow(f, f.startHandle);
    let selected = f.timeline.getSelection();
    assert.ok(selected.start >= 0 && selected.start < selected.end);
    arrow(f, f.endHandle, 'ArrowLeft');
    selected = f.timeline.getSelection();
    assert.ok(selected.end <= duration && selected.end > selected.start);
  }
});

test('未加载、锁定、拖动、编辑输入和系统组合键不会被方向键逻辑接管', t => {
  const f = fixture(t);
  assert.equal(arrow(f, f.track).defaultPrevented, undefined);
  f.timeline.reset(100);
  f.timeline.lock(true);
  assert.equal(arrow(f, f.startHandle).defaultPrevented, undefined);
  f.timeline.lock(false);
  for (const extra of [
    {altKey: true},
    {ctrlKey: true},
    {metaKey: true},
    {isComposing: true},
    {defaultPrevented: true},
    {key: 'ArrowUp', code: 'ArrowUp'},
    {target: {tagName: 'INPUT'}},
    {target: {isContentEditable: true}},
  ]) {
    const count = f.previews.length;
    arrow(f, f.track, 'ArrowRight', extra);
    assert.equal(f.previews.length, count);
  }
  f.track.handlers.pointerdown({button: 0, clientX: 50, pointerId: 1, target: f.track, preventDefault() {}});
  assert.equal(arrow(f, f.track).defaultPrevented, undefined);
  f.track.handlers.pointerup({pointerId: 1});
  f.timeline.setCurrent(90);
  f.timeline.reset(100);
  arrow(f, f.track);
  assert.equal(f.previews.at(-1), 5, '换场清除上一场播放位置');
});

test('页面外松开导致捕获丢失或松开事件未送达时结束拖动，回到时间轴不再跟随鼠标', t => {
  for (const lost of ['lostpointercapture', 'released-move']) {
    const f = fixture(t);
    const ends = [];
    const timeline = createTimeline({
      ...f,
      onPreview: value => f.previews.push(value),
      onScrubEnd: (time, options) => ends.push([time, options]),
    });
    timeline.reset(100);
    f.track.handlers.pointerdown({
      button: 0,
      buttons: 1,
      clientX: 50,
      pointerId: 1,
      target: f.track,
      preventDefault() {},
    });
    if (lost === 'lostpointercapture') f.track.handlers.lostpointercapture({type: 'lostpointercapture', pointerId: 1});
    else f.track.handlers.pointermove({type: 'pointermove', buttons: 0, clientX: 70, pointerId: 1});
    assert.deepEqual(ends, [[50, {canceled: false, commitPosition: true}]], lost);
    const count = f.previews.length;
    f.track.handlers.pointermove({type: 'pointermove', buttons: 0, clientX: 80, pointerId: 1});
    f.advance(0);
    assert.equal(f.previews.length, count, `${lost}: 未按键移动不预览`);
    f.track.handlers.pointerup({type: 'pointerup', pointerId: 1});
    assert.equal(ends.length, 1, `${lost}: 不重复结束`);
  }
});

test('分段范围限制拖动、方向键、缩放和选区，时间仍从直播开始计算', t => {
  const f = fixture(t);
  f.timeline.reset({start: 40, end: 100});
  assert.deepEqual(f.timeline.getSelection(), {start: 40, end: 100});
  assert.deepEqual(f.timeline.getView(), {start: 40, end: 100});
  assert.equal(f.startHandle.style.left, '0%');
  assert.equal(f.startHandle.attributes['aria-valuemin'], 40);
  f.track.handlers.pointerdown({button: 0, buttons: 1, clientX: 0, pointerId: 1, target: f.track, preventDefault() {}});
  f.track.handlers.pointerup({type: 'pointerup', pointerId: 1});
  assert.equal(f.previews.at(-1), 40, '时间轴左端对应分段开头');
  f.track.handlers.pointerdown({
    button: 0,
    buttons: 1,
    clientX: 10,
    pointerId: 1,
    target: f.startHandle,
    preventDefault() {},
  });
  f.track.handlers.pointermove({buttons: 1, clientX: -50, pointerId: 1});
  f.advance(0);
  f.track.handlers.pointerup({type: 'pointerup', pointerId: 1});
  assert.equal(f.timeline.getSelection().start, 40, '起点不能拖出分段');
  f.timeline.handleKeyDown({
    key: 'ArrowLeft',
    code: 'ArrowLeft',
    target: f.startHandle,
    preventDefault() {},
    stopPropagation() {},
  });
  assert.equal(f.timeline.getSelection().start, 40);
  f.timeline.stop();
  f.track.handlers.wheel({deltaY: -200, deltaX: 0, clientX: 0, shiftKey: false, preventDefault() {}});
  f.track.handlers.wheel({deltaY: -30, deltaX: 0, clientX: 0, shiftKey: true, preventDefault() {}});
  assert.ok(f.timeline.getView().start >= 40, '平移不越过分段开头');
  f.track.handlers.wheel({deltaY: 2000, deltaX: 0, clientX: 0, shiftKey: false, preventDefault() {}});
  assert.deepEqual(f.timeline.getView(), {start: 40, end: 100}, '缩小最多显示整段');
  assert.throws(() => f.timeline.setSelection({start: 30, end: 60}), /最早为 00:00:40/);
});

test('live extent grows the full view without changing an existing selection or playhead', t => {
  const f = fixture(t);
  f.timeline.reset({start: 40, end: 100});
  f.timeline.setSelection({start: 50, end: 90});
  f.timeline.setCurrent(70);
  const selectionEvents = f.selections.length;
  assert.equal(f.timeline.extend(130), true);
  assert.deepEqual(f.timeline.getView(), {start: 40, end: 130});
  assert.deepEqual(f.timeline.getSelection(), {start: 50, end: 90});
  assert.equal(f.selections.length, selectionEvents);
  assert.equal(f.endHandle.attributes['aria-valuemax'], 130);
  assert.equal(f.playhead.style.left, `${(30 / 90) * 100}%`);
  arrow(f, f.track);
  assert.equal(f.previews.at(-1), 75);
  assert.equal(f.timeline.extend(120), false);
});
test('live growth preserves zoomed views; whole mode alone expands selection and dragging defers growth', t => {
  const f = fixture(t);
  f.timeline.reset(100);
  f.track.handlers.wheel({deltaY: Math.log(0.5) / 0.005, deltaX: 0, clientX: 50, shiftKey: false, preventDefault() {}});
  const view = f.timeline.getView();
  f.timeline.extend(130, {whole: true});
  assert.deepEqual(f.timeline.getView(), view);
  assert.deepEqual(f.timeline.getSelection(), {start: 0, end: 130});
  f.track.handlers.pointerdown({button: 0, clientX: 50, pointerId: 1, target: f.track, preventDefault() {}});
  assert.equal(f.timeline.isInteracting(), true);
  assert.equal(f.timeline.extend(160), false);
  f.track.handlers.pointerup({pointerId: 1});
  assert.equal(f.timeline.isInteracting(), false);
  assert.equal(f.timeline.extend(160), true);
  f.timeline.setSelection({start: 20, end: 40}, true);
  assert.equal(f.timeline.isInteracting(), true);
  assert.equal(f.timeline.extend(180), false);
  f.advance(0);
  f.advance(500);
  assert.equal(f.timeline.isInteracting(), false);
  assert.equal(f.timeline.extend(180), true);
});

test('Shift 按 1 秒、逗号句号按 0.1 秒移动，其他修饰键不处理', t => {
  const f = fixture(t);
  f.timeline.reset(100);
  f.timeline.setCurrent(10);
  arrow(f, f.track, 'ArrowRight', {shiftKey: true});
  assert.equal(f.previews.at(-1), 11);
  arrow(f, f.track, 'ArrowLeft', {shiftKey: true});
  assert.equal(f.previews.at(-1), 10);
  arrow(f, f.track, '.');
  assert.ok(Math.abs(f.previews.at(-1) - 10.1) < 1e-9);
  arrow(f, f.track, ',');
  assert.ok(Math.abs(f.previews.at(-1) - 10) < 1e-9);
  const before = f.previews.length;
  arrow(f, f.track, 'ArrowRight', {ctrlKey: true});
  assert.equal(f.previews.length, before);
  assert.deepEqual(f.timeline.getBounds(), {start: 0, end: 100});
});

test('单击裁剪点提交对应进度且不缩放，拖动边界保留原预览语义', t => {
  const f = fixture(t),
    ends = [];
  const timeline = createTimeline({
    ...f,
    onPreview: value => f.previews.push(value),
    onScrubEnd: (time, options) => ends.push({time, ...options}),
  });
  for (const type of ['start', 'end']) {
    for (const delta of [0, 1, 10]) {
      timeline.reset(100, {start: 20, end: 80});
      const x = type === 'start' ? 20 : 80;
      f.track.handlers.pointerdown({
        button: 0,
        clientX: x,
        pointerId: 1,
        target: f[type + 'Handle'],
        preventDefault() {},
      });
      f.track.handlers.pointermove({buttons: 1, clientX: x + delta, pointerId: 1});
      f.track.handlers.pointerup({type: 'pointerup', pointerId: 1});
      const moved = delta >= 3;
      assert.deepEqual(ends.at(-1), {time: x + (moved ? delta : 0), canceled: false, commitPosition: !moved});
      assert.equal(timeline.getSelection()[type], x + (moved ? delta : 0));
      assert.equal(f.frames.size > 0, moved, '只有实际拖动边界才自动适配');
    }
  }
});

test('双击选区回到完整范围，平移保持整场视野，拖动出入点后自动缩放', t => {
  const f = fixture(t);
  for (const bounds of [
    {start: 0, end: 7200},
    {start: 40, end: 100},
  ]) {
    const span = bounds.end - bounds.start;
    const selection = {start: bounds.start + span * 0.3, end: bounds.start + span * 0.5};
    f.timeline.reset(bounds, selection);
    f.timeline.setSelection(selection, true);
    f.advance(0);
    f.advance(200);
    f.track.handlers.dblclick({target: f.selectionElement, preventDefault() {}});
    f.advance(1000);
    assert.deepEqual(f.timeline.getView(), bounds, '停止旧缩放动画并展示当前完整范围');
    assert.deepEqual(f.timeline.getSelection(), selection);
    assert.equal(f.frames.size, 0);
    const length = f.timeline.getSelection().end - f.timeline.getSelection().start;
    f.track.handlers.pointerdown({
      button: 0,
      clientX: 35,
      pointerId: 2,
      target: f.selectionElement,
      preventDefault() {},
    });
    f.track.handlers.pointermove({buttons: 1, clientX: 55, pointerId: 2});
    f.track.handlers.pointerup({pointerId: 2});
    const moved = f.timeline.getSelection();
    assert.ok(Math.abs(moved.start - (bounds.start + span * 0.5)) < 1e-9);
    assert.ok(Math.abs(moved.end - moved.start - length) < 1e-9);
    assert.equal(f.previews.at(-1), moved.start);
    assert.deepEqual(f.timeline.getView(), bounds);
    assert.equal(f.frames.size, 0);
    for (const type of ['start', 'end']) {
      if (type === 'end') f.track.handlers.dblclick({target: f.selectionElement, preventDefault() {}});
      const before = f.timeline.getSelection();
      f.track.handlers.pointerdown({
        button: 0,
        clientX: 50,
        pointerId: 1,
        target: f[type + 'Handle'],
        preventDefault() {},
      });
      f.track.handlers.pointermove({buttons: 1, clientX: 40, pointerId: 1});
      f.track.handlers.pointerup({pointerId: 1});
      const selected = f.timeline.getSelection();
      assert.ok(Math.abs(selected[type] - (before[type] - span * 0.1)) < 1e-9);
      assert.equal(f.views.at(-1).motion.animating, true, '松手立即启动原有缩放动画');
      f.advance(0);
      f.advance(420);
      assert.deepEqual(f.timeline.getView(), fitSelection(selected.start, selected.end, bounds.end, bounds.start));
    }
  }
});

test('普通视野、缩放视野和退出完整视野后，拖动选区内部只改变播放进度', t => {
  const f = fixture(t),
    starts = [],
    ends = [];
  const timeline = createTimeline({
    ...f,
    onPreview: time => f.previews.push(time),
    onScrubStart: options => starts.push(options),
    onScrubEnd: (time, options) => ends.push({time, ...options}),
  });
  const selection = {start: 20, end: 60};
  for (const mode of ['initial', 'zoomed', 'double-click', 'wheel', 'boundary', 'keyboard', 'reset']) {
    timeline.reset(100, selection);
    if (mode === 'zoomed') timeline.setSelection(selection, true);
    else if (mode !== 'initial') {
      f.track.handlers.dblclick({target: f.selectionElement, preventDefault() {}});
      if (mode === 'double-click') f.track.handlers.dblclick({target: f.track, preventDefault() {}});
      if (mode === 'wheel') f.track.handlers.wheel({deltaY: -50, deltaX: 0, clientX: 50, preventDefault() {}});
      if (mode === 'boundary') {
        f.track.handlers.pointerdown({
          button: 0,
          clientX: 20,
          pointerId: 1,
          target: f.startHandle,
          preventDefault() {},
        });
        f.track.handlers.pointermove({buttons: 1, clientX: 25, pointerId: 1});
        f.track.handlers.pointerup({pointerId: 1});
      }
      if (mode === 'keyboard')
        timeline.handleKeyDown({
          key: 'ArrowRight',
          code: 'ArrowRight',
          target: f.startHandle,
          preventDefault() {},
          stopPropagation() {},
        });
      if (mode === 'reset') timeline.reset(100, selection);
    }
    f.advance(0);
    f.advance(420);
    const view = timeline.getView(),
      selected = timeline.getSelection();
    f.track.handlers.pointerdown({
      button: 0,
      clientX: 30,
      pointerId: 2,
      target: f.selectionElement,
      preventDefault() {},
    });
    f.track.handlers.pointermove({buttons: 1, clientX: 50, pointerId: 2});
    f.track.handlers.pointerup({type: 'pointerup', pointerId: 2});
    const expected = view.start + (view.end - view.start) * 0.5;
    assert.deepEqual(starts.at(-1), {type: 'playhead'}, mode);
    assert.deepEqual(timeline.getSelection(), selected, mode);
    assert.equal(f.previews.at(-1), expected, mode);
    assert.deepEqual(ends.at(-1), {time: expected, canceled: false, commitPosition: true}, mode);
    assert.deepEqual(timeline.getView(), view, mode);
  }
});

test('完整视野再次双击选区或空白处立即启动缩放，捕获重定向不影响切换', t => {
  const f = fixture(t);
  for (const target of [f.selectionElement, f.track]) {
    f.timeline.reset(100, {start: 20, end: 60});
    f.track.handlers.pointerdown({
      button: 0,
      clientX: 40,
      pointerId: 1,
      target: f.selectionElement,
      preventDefault() {},
    });
    f.track.handlers.pointerup({pointerId: 1});
    f.track.handlers.dblclick({target: f.track, preventDefault() {}});
    assert.deepEqual(f.timeline.getView(), {start: 0, end: 100});
    f.track.handlers.dblclick({target, preventDefault() {}});
    assert.equal(f.views.at(-1).motion.animating, true);
    f.advance(0);
    f.advance(420);
    assert.deepEqual(f.timeline.getView(), fitSelection(20, 60, 100));
  }
});

test('平移以按下时选区为基准，首尾限位不改变时长，松手提交起点', t => {
  const f = fixture(t),
    ends = [];
  const timeline = createTimeline({
    ...f,
    onPreview: value => f.previews.push(value),
    onScrubEnd: (time, options) => ends.push({time, ...options}),
  });
  timeline.reset({start: 40, end: 140}, {start: 60, end: 80});
  f.track.handlers.dblclick({target: f.selectionElement, preventDefault() {}});
  f.track.handlers.pointerdown({button: 0, clientX: 30, pointerId: 1, target: f.selectionElement, preventDefault() {}});
  for (const [x, start] of [
    [50, 80],
    [60, 90],
    [200, 120],
    [-100, 40],
    [40, 70],
  ]) {
    f.track.handlers.pointermove({buttons: 1, clientX: x, pointerId: 1});
    f.advance(0);
    assert.deepEqual(timeline.getSelection(), {start, end: start + 20});
    assert.equal(f.previews.at(-1), start);
    assert.equal(f.playhead.style.left, `${start - 40}%`);
  }
  f.track.handlers.pointerup({type: 'pointerup', pointerId: 1});
  assert.deepEqual(ends, [{time: 70, canceled: false, commitPosition: true}]);
  assert.deepEqual(timeline.getView(), {start: 40, end: 140});
  assert.equal(f.frames.size, 0);
});

test('选区单击仍可定位内部进度，锁定时不能双击缩放或移动', t => {
  const f = fixture(t);
  f.timeline.reset(100, {start: 20, end: 80});
  f.track.handlers.pointerdown({button: 0, clientX: 45, pointerId: 1, target: f.selectionElement, preventDefault() {}});
  f.track.handlers.pointerup({pointerId: 1});
  assert.deepEqual(f.timeline.getSelection(), {start: 20, end: 80});
  assert.equal(f.previews.at(-1), 45);
  f.timeline.setSelection({start: 20, end: 80}, true);
  f.advance(0);
  f.advance(420);
  const view = f.timeline.getView();
  f.timeline.lock(true);
  f.track.handlers.dblclick({target: f.selectionElement, preventDefault() {}});
  f.track.handlers.pointerdown({button: 0, clientX: 45, pointerId: 1, target: f.selectionElement, preventDefault() {}});
  f.track.handlers.pointermove({buttons: 1, clientX: 65, pointerId: 1});
  f.track.handlers.pointerup({pointerId: 1});
  assert.deepEqual(f.timeline.getView(), view);
  assert.deepEqual(f.timeline.getSelection(), {start: 20, end: 80});
});

test('Esc 和系统取消拖动恢复原选区、视野和进度，丢弃未绘制的移动且只结束一次', t => {
  const f = fixture(t),
    ends = [];
  const timeline = createTimeline({
    ...f,
    onPreview() {},
    onScrubEnd: (time, options) => ends.push({time, ...options}),
  });
  for (const type of ['playhead', 'selection', 'start', 'end']) {
    for (const cancel of ['Escape', 'pointercancel']) {
      timeline.reset(100, {start: 20, end: 60});
      timeline.setCurrent(35);
      if (type === 'selection') f.track.handlers.dblclick({target: f.selectionElement, preventDefault() {}});
      const target = type === 'selection' ? f.selectionElement : type === 'playhead' ? f.track : f[type + 'Handle'];
      f.track.handlers.pointerdown({button: 0, clientX: 40, pointerId: 1, target, preventDefault() {}});
      f.track.handlers.pointermove({buttons: 1, clientX: 50, pointerId: 1});
      f.advance(0);
      f.track.handlers.pointermove({buttons: 1, clientX: 65, pointerId: 1});
      if (cancel === 'Escape')
        timeline.handleKeyDown({key: 'Escape', code: 'Escape', target, preventDefault() {}, stopPropagation() {}});
      else f.track.handlers.pointercancel({type: 'pointercancel', pointerId: 1});
      assert.deepEqual(timeline.getSelection(), {start: 20, end: 60}, type);
      assert.deepEqual(timeline.getView(), {start: 0, end: 100}, type);
      assert.equal(f.playhead.style.left, '35%', type);
      assert.deepEqual(ends.at(-1), {time: 35, canceled: true, commitPosition: false});
      assert.equal(f.frames.size, 0);
      assert.equal(f.track.captured, false);
      const count = ends.length;
      f.track.handlers.pointerup({type: 'pointerup', pointerId: 1});
      f.track.handlers.lostpointercapture({type: 'lostpointercapture', pointerId: 1});
      assert.equal(ends.length, count);
      assert.equal(timeline.isInteracting(), false);
    }
  }
});
