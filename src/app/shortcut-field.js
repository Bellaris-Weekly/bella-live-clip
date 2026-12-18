import {computed, signal} from '@preact/signals';
import {DEFAULT_SHORTCUT, formatShortcut, isEditing, matchesShortcut, normalizeShortcut} from '../ui/shortcuts.js';

// State and global listener for a customizable shortcut, decoupled from DOM inputs.
export function createShortcut({
  get,
  set,
  onPress,
  key = 'shortcut',
  fallback = DEFAULT_SHORTCUT,
  accepts = () => true,
  shared,
  actionId = 'clip-launcher',
  onConflict = () => {},
}) {
  const current = signal(normalizeShortcut(get(key, fallback)) || fallback);
  const text = computed(() => formatShortcut(current.value));
  shared?.registerAction(actionId, current.value);
  const onKeyDown = event => {
    if (!isEditing(event) && accepts(current.value) && matchesShortcut(event, current.value)) {
      event.preventDefault();
      onPress();
    }
  };
  document.addEventListener('keydown', onKeyDown);
  return {
    current,
    text,
    record(event) {
      if (event.repeat || event.isComposing || event.keyCode === 229) return false;
      const value = normalizeShortcut(event);
      if (!value) return false;
      if (!accepts(value) || shared?.conflicts(value, actionId)) {
        onConflict();
        return false;
      }
      current.value = value;
      set(key, value);
      shared?.registerAction(actionId, value);
      return true;
    },
    dispose() {
      document.removeEventListener('keydown', onKeyDown);
    },
  };
}
