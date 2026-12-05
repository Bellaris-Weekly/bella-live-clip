import {test} from 'node:test';
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
import {constrainPosition, constrainRect, resizeRect} from '../../../src/ui/panel-geometry.js';
import {createFloatingWindow} from '../../../src/app/floating-window.js';

test('窗口在拖动和四角缩放后仍处于视口', () => {
  const viewport = {width: 800, height: 600};
  const rect = constrainRect({left: 900, top: -20, width: 510, height: 780}, viewport);
  assert.deepEqual(rect, {left: 280, top: 10, width: 510, height: 580});
  const small = resizeRect(rect, 'nw', 900, 900, viewport);
  assert.equal(small.width, 360);
  assert.equal(small.height, 480);
  assert.deepEqual(constrainPosition({left: 790, top: -15}, {width: 40, height: 40}, viewport, 0), {
    left: 760,
    top: 0,
  });
});

test('东南方向扩展受剩余视口约束', () => {
  assert.deepEqual(
    resizeRect({left: 100, top: 50, width: 400, height: 500}, 'se', 500, 500, {width: 800, height: 700}),
    {
      left: 100,
      top: 50,
      width: 690,
      height: 640,
    },
  );
});

test('固定尺寸浮窗支持点击与拖拽阈值判定，并在视口缩小时夹紧', t => {
  const dom = new JSDOM('<!doctype html><div id="launcher"><button id="openPanel"></button></div>');
  t.after(() => dom.window.close());
  const prevWindow = globalThis.window,
    prevInnerW = globalThis.innerWidth,
    prevInnerH = globalThis.innerHeight;
  globalThis.window = dom.window;
  globalThis.innerWidth = 800;
  globalThis.innerHeight = 600;
  t.after(() => {
    globalThis.window = prevWindow;
    globalThis.innerWidth = prevInnerW;
    globalThis.innerHeight = prevInnerH;
  });

  const launcher = dom.window.document.getElementById('launcher');
  const button = dom.window.document.getElementById('openPanel');
  let box = {left: 720, top: 520, width: 40, height: 40};
  launcher.getBoundingClientRect = () => ({...box, right: box.left + box.width, bottom: box.top + box.height});

  const saved = new Map();
  const handle = createFloatingWindow({
    element: launcher,
    get: (k, fallback) => saved.get(k) ?? fallback,
    set: (k, v) => saved.set(k, v),
    key: 'launcher',
    resizable: false,
    margin: 0,
    dragThreshold: 4,
  });

  // Small jitter inside threshold counts as a click, not a drag.
  button.dispatchEvent(
    new dom.window.MouseEvent('pointerdown', {button: 0, clientX: 730, clientY: 530, bubbles: true}),
  );
  launcher.dispatchEvent(new dom.window.MouseEvent('pointermove', {clientX: 732, clientY: 531, bubbles: true}));
  launcher.dispatchEvent(new dom.window.MouseEvent('pointerup', {bubbles: true}));
  assert.equal(handle.dragged(), false);
  assert.equal(saved.has('launcher'), false);

  // Moving past threshold repositions, clamps to viewport, and persists.
  button.dispatchEvent(
    new dom.window.MouseEvent('pointerdown', {button: 0, clientX: 730, clientY: 530, bubbles: true}),
  );
  launcher.dispatchEvent(new dom.window.MouseEvent('pointermove', {clientX: 900, clientY: 700, bubbles: true}));
  box = {left: parseFloat(launcher.style.left), top: parseFloat(launcher.style.top), width: 40, height: 40};
  launcher.dispatchEvent(new dom.window.MouseEvent('pointerup', {bubbles: true}));
  assert.equal(handle.dragged(), true);
  assert.deepEqual(saved.get('launcher'), {left: 760, top: 560});

  globalThis.innerWidth = 500;
  globalThis.innerHeight = 400;
  dom.window.dispatchEvent(new dom.window.Event('resize'));
  assert.equal(launcher.style.left, '460px');
  assert.equal(launcher.style.top, '360px');
  handle();
});

test('右侧贴边抽屉入口仅沿纵向拖拽夹紧，保持贴靠右边缘并标记拖拽展开态', t => {
  const dom = new JSDOM('<!doctype html><div id="launcher"><button id="openPanel"></button></div>');
  t.after(() => dom.window.close());
  const prevWindow = globalThis.window,
    prevInnerW = globalThis.innerWidth,
    prevInnerH = globalThis.innerHeight;
  globalThis.window = dom.window;
  globalThis.innerWidth = 1000;
  globalThis.innerHeight = 600;
  t.after(() => {
    globalThis.window = prevWindow;
    globalThis.innerWidth = prevInnerW;
    globalThis.innerHeight = prevInnerH;
  });

  const launcher = dom.window.document.getElementById('launcher');
  const button = dom.window.document.getElementById('openPanel');
  let box = {left: 976, top: 300, width: 52, height: 48};
  launcher.getBoundingClientRect = () => ({...box, right: box.left + box.width, bottom: box.top + box.height});

  const saved = new Map([['launcher', {left: 120, top: 240}]]);
  const handle = createFloatingWindow({
    element: launcher,
    get: (k, fallback) => saved.get(k) ?? fallback,
    set: (k, v) => saved.set(k, v),
    key: 'launcher',
    resizable: false,
    axis: 'y',
    margin: 12,
    dragThreshold: 4,
  });

  assert.equal(launcher.style.right, '0px', '历史二维坐标迁移后仍贴靠右边缘');
  assert.equal(launcher.style.left, 'auto');
  assert.equal(launcher.style.top, '240px');
  box.top = 240;

  button.dispatchEvent(
    new dom.window.MouseEvent('pointerdown', {button: 0, clientX: 990, clientY: 250, bubbles: true}),
  );
  launcher.dispatchEvent(new dom.window.MouseEvent('pointermove', {clientX: 800, clientY: 700, bubbles: true}));
  assert.equal(launcher.dataset.dragging, 'true');
  assert.equal(launcher.style.right, '0px');
  assert.equal(launcher.style.top, '540px');
  launcher.dispatchEvent(new dom.window.MouseEvent('pointerup', {bubbles: true}));
  assert.equal(launcher.dataset.dragging, undefined);
  assert.deepEqual(saved.get('launcher'), {top: 540});
  handle();
});
