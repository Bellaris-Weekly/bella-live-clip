import {computed, signal} from '@preact/signals';
import {EDITOR_ACTIONS, changedEditorKeys, readEditorKeys, samePress} from '../ui/editor-keys.js';
import {formatShortcut, normalizeShortcut} from '../ui/shortcuts.js';

// The editor's own keys. Each action gets a {text, record} field for the settings sheet.
export function createEditorKeys({get, set, conflicts = () => false, onConflict = () => {}}) {
  const current = signal(readEditorKeys(get('editorKeys', null)));
  const field = action => ({
    text: computed(() => formatShortcut(current.value[action.id])),
    record(event) {
      if (event.repeat || event.isComposing || event.keyCode === 229) return false;
      const value = normalizeShortcut(event);
      if (!value) return false;
      if (
        EDITOR_ACTIONS.some(other => other !== action && samePress(value, current.value[other.id])) ||
        conflicts(value)
      ) {
        onConflict();
        return false;
      }
      current.value = {...current.value, [action.id]: value};
      set('editorKeys', changedEditorKeys(current.value));
      return true;
    },
  });
  return {
    current,
    actions: EDITOR_ACTIONS,
    fields: Object.fromEntries(EDITOR_ACTIONS.map(action => [action.id, field(action)])),
  };
}
