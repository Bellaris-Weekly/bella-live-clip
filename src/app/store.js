import {computed, signal} from '@preact/signals';
import {formatDate} from '../shared/format.js';

// Everything the panel shows. Controllers write here; components only read and call actions.
export function createStore({member, exportMode, observedRoute = null}) {
  const page = signal('library');
  const record = signal(null);
  const route = signal(observedRoute);
  const loadedRoute = signal(null);
  return {
    open: signal(false),
    settingsOpen: signal(false),
    feedbackOpen: signal(false),
    page,
    busy: signal(false),
    stopping: signal(false),
    ready: signal(false),
    status: signal({text: '', error: false}),
    // null hides the bar; NaN shows an indeterminate one; otherwise 0–100.
    progress: signal(null),
    downloads: signal([]),
    toasts: signal([]),
    version: signal({label: '', update: false, href: null, title: '', busy: false}),
    member: signal(member),
    records: signal([]),
    libraryLoaded: signal(false),
    libraryNote: signal(''),
    observedRoute: route,
    loadedRoute,
    currentVideo: computed(() => Boolean(route.value) && !(page.value === 'edit' && loadedRoute.value === route.value)),
    offline: signal({title: '', reason: ''}),
    record,
    recordMeta: computed(() => {
      const current = record.value;
      if (!current) return '';
      return (
        current.kind === 'submission'
          ? [
              current.uploader,
              current.partTitle ? `P${current.part} · ${current.partTitle}` : '',
              current.qualityLabel ? `导出 ${current.qualityLabel}` : '',
            ]
          : [current.member, Number.isFinite(current.start) ? formatDate(current.start) : '', current.schedule?.type]
      )
        .filter(Boolean)
        .join(' · ');
    }),
    paused: signal(true),
    clock: signal('00:00 / 00:00'),
    // Where the playhead is within the timeline's bounds, for the fullscreen progress bar.
    playhead: signal({time: 0, start: 0, end: 1}),
    segments: signal([]),
    segmentIndex: signal(0),
    selection: signal({start: 0, end: 1}),
    whole: signal(false),
    exportMode: signal(exportMode),
    estimate: signal(''),
    duration: signal(''),
    zoom: signal(''),
    view: signal({start: 0, end: 1}),
    panelShortcut: signal(null),
    editorKeys: signal(null),
    // Internal build only: {marks, composer}, set once they exist.
    extras: signal(null),
    identity: signal(null),
  };
}

let toastId = 0;
export function toast(store, text, {error = false, action = null, timeout = 4000} = {}) {
  const id = ++toastId;
  store.toasts.value = [...store.toasts.value.slice(-2), {id, text, error, action}];
  if (timeout) setTimeout(() => dismissToast(store, id), timeout);
  return id;
}
export function dismissToast(store, id) {
  store.toasts.value = store.toasts.value.filter(item => item.id !== id);
}
