import {normalizeShortcut} from './shortcuts.js';

const key = (code, shiftKey = false) => Object.freeze({code, ctrlKey: false, altKey: false, shiftKey, metaKey: false});

// Settings order. A step is [direction, seconds or 'frame'] and follows a held key.
export const EDITOR_ACTIONS = Object.freeze([
  {id: 'toggle', label: '播放 / 暂停', key: key('Space')},
  {id: 'back', label: '后退 5 秒', key: key('ArrowLeft'), step: [-1, 5]},
  {id: 'forward', label: '前进 5 秒', key: key('ArrowRight'), step: [1, 5]},
  {id: 'backSecond', label: '后退 1 秒', key: key('ArrowLeft', true), step: [-1, 1]},
  {id: 'forwardSecond', label: '前进 1 秒', key: key('ArrowRight', true), step: [1, 1]},
  {id: 'previousFrame', label: '上一帧', key: key('Comma'), step: [-1, 'frame']},
  {id: 'nextFrame', label: '下一帧', key: key('Period'), step: [1, 'frame']},
  {id: 'markStart', label: '设为开始', key: key('KeyI')},
  {id: 'markEnd', label: '设为结束', key: key('KeyO')},
  // Internal build only; the public bundle must not carry the string.
  ...(typeof __PREVIEW__ !== 'undefined' && __PREVIEW__ ? [{id: 'cover', label: '设为封面', key: key('KeyC')}] : []),
]);

export const DEFAULT_EDITOR_KEYS = Object.freeze(
  Object.fromEntries(EDITOR_ACTIONS.map(action => [action.id, action.key])),
);

export const samePress = (event, shortcut) =>
  event.code === shortcut.code &&
  ['ctrlKey', 'altKey', 'shiftKey', 'metaKey'].every(name => Boolean(event[name]) === shortcut[name]);

export function editorAction(event, keys = DEFAULT_EDITOR_KEYS) {
  return EDITOR_ACTIONS.find(action => samePress(event, keys[action.id])) || null;
}

// Saved values hold only changed keys, so a later default still reaches everyone else.
export function readEditorKeys(saved) {
  return Object.fromEntries(
    EDITOR_ACTIONS.map(action => [action.id, normalizeShortcut(saved?.[action.id]) || action.key]),
  );
}

export function changedEditorKeys(keys) {
  return Object.fromEntries(
    EDITOR_ACTIONS.filter(action => !samePress(keys[action.id], action.key)).map(action => [
      action.id,
      keys[action.id],
    ]),
  );
}
