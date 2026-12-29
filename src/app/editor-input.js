import {isEditing} from '../ui/shortcuts.js';
import {editorAction} from '../ui/editor-keys.js';
import {parseTime} from '../shared/format.js';

// Setting the selection by button, typed time or key.
export function bindEditorInput({
  root,
  timeline,
  status,
  getPlayer,
  togglePlayback,
  isActive,
  getKeys = () => undefined,
  onCover,
}) {
  const $ = id => root.getElementById(id);
  function applySelection(next, handle) {
    try {
      timeline.setSelection(next, true, 'edit');
      handle?.focus({preventScroll: true});
      status('');
    } catch (e) {
      status(e.message, true);
    }
  }
  // Crossing the other end opens the range to the recording's edge instead of collapsing it.
  function markStart() {
    const s = timeline.getSelection(),
      t = getPlayer().position();
    applySelection({start: t, end: t < s.end ? s.end : timeline.getBounds().end}, $('startHandle'));
  }
  function markEnd() {
    const s = timeline.getSelection(),
      t = getPlayer().position();
    applySelection({start: t > s.start ? s.start : timeline.getBounds().start, end: t}, $('endHandle'));
  }
  function typeTime(edge, value) {
    const time = parseTime(value);
    if (time === null) status('时间格式不对，例如 1:02:03 或 62.5。', true);
    else applySelection({...timeline.getSelection(), [edge]: time});
  }
  // Steps belong to the timeline; these fire once per press.
  const handlers = {toggle: togglePlayback, markStart, markEnd, cover: onCover};
  $('editPage').addEventListener(
    'keydown',
    e => {
      if (!isActive()) return;
      timeline.handleKeyDown(e);
      const action = handlers[editorAction(e, getKeys())?.id];
      if (
        !action ||
        e.defaultPrevented ||
        e.isComposing ||
        isEditing(e) ||
        (e.key === ' ' && e.target.closest?.('button:not([data-handle])'))
      )
        return;
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat) return;
      action();
    },
    {capture: true},
  );
  return {markStart, markEnd, typeTime};
}
