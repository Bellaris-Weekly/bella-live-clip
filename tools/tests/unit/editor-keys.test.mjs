import test from 'node:test';
import assert from 'node:assert/strict';
import {createEditorKeys} from '../../../src/app/editor-keys.js';
import {editorAction} from '../../../src/ui/editor-keys.js';

const press = (code, extra = {}) => ({code, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...extra});

test('rebinding an editor key saves only changed keys and the old key stops matching', () => {
  const saved = {};
  const keys = createEditorKeys({
    get: (key, fallback) => saved[key] ?? fallback,
    set: (key, value) => (saved[key] = value),
  });
  assert.equal(editorAction(press('Period'), keys.current.value).id, 'nextFrame');
  assert.equal(keys.fields.nextFrame.record(press('KeyL')), true);
  assert.deepEqual(saved.editorKeys, {nextFrame: press('KeyL')});
  assert.equal(keys.fields.nextFrame.text.value, 'L');
  assert.equal(editorAction(press('Period'), keys.current.value), null);
  assert.deepEqual(editorAction(press('KeyL', {repeat: true}), keys.current.value).step, [1, 'frame']);
  assert.equal(editorAction(press('ArrowLeft', {shiftKey: true}), keys.current.value).id, 'backSecond');
  const reloaded = createEditorKeys({get: key => saved[key], set() {}});
  assert.equal(reloaded.fields.nextFrame.text.value, 'L');
  assert.equal(reloaded.fields.previousFrame.text.value, ',');
});

test('a key taken by another editor action or a page-wide shortcut is refused', () => {
  let conflicts = 0;
  const keys = createEditorKeys({
    get: (_key, fallback) => fallback,
    set: () => assert.fail('nothing is saved'),
    conflicts: value => value.code === 'KeyP',
    onConflict: () => conflicts++,
  });
  assert.equal(keys.fields.markEnd.record(press('KeyI')), false);
  assert.equal(keys.fields.markEnd.record(press('KeyP')), false);
  assert.equal(keys.fields.markEnd.record(press('ShiftLeft')), false);
  assert.equal(conflicts, 2);
  assert.equal(keys.fields.markEnd.text.value, 'O');
});
