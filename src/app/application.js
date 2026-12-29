import {batch, effect, untracked} from '@preact/signals';
import {createComposer} from '../preview/compose.js';
import {createMarksSession} from '../preview/marks-session.js';
import {MarkPins, MarksPanel, MiniMarks} from '../ui/marks.jsx';
import {ComposeSheet, CoverButton, CoverPin} from '../ui/compose.jsx';
import {STUDIO} from '../preview/studio.js';
import metadataText from '../header.txt';
import {readScriptMetadata, createUpdateChecker} from '../services/updates.js';
import {createVersionControl} from '../ui/version.js';
import css from '../ui/theme.css';
import {mountApp} from '../ui/app.jsx';
import {createStore, toast} from './store.js';
import {captureVideoPng, formatScreenshotFileName} from '../ui/live-screenshot.js';
import {downloadScreenshot} from './live-screenshot.js';
import {createTimeline} from '../ui/timeline.js';
import {editorAction} from '../ui/editor-keys.js';
import {bindPreviewCorners} from '../ui/preview-corners.js';
import {ScheduleService} from '../services/schedule.js';
import {createDiagnosticReporter} from '../services/diagnostics.js';
import {createLibraryLoader} from './library-loader.js';
import {createRecordingUpdater} from './recording-updater.js';
import {createPanelWindow} from './panel-window.js';
import {createShortcut} from './shortcut-field.js';
import {bindLocalScreenshot} from '../ui/screenshot-shortcut.js';
import {bindEditorInput} from './editor-input.js';
import {createEditorKeys} from './editor-keys.js';
import {createSeekTimings} from './seek-timings.js';
import {createExportActions} from './export-actions.js';
import {createSubmissionService} from '../services/submission.js';
import {createSubmissionStoryboard} from '../services/submission-storyboard.js';
import {bindPageProgress} from '../ui/page-progress.js';
import {parseSubmissionUrl} from '../domain/submission.js';
import {createSubmissionPlayer} from '../media/submission-player.js';
import {RecordingPlan} from '../media/recording-plan.js';
import {recordingStreams} from '../media/recording-streams.js';
import {createPlayer} from '../media/preview-player.js';
import {createDanmakuPreview} from '../danmaku/preview.js';
import {createPlayback, bindIdleControls, bindSurfaceControls} from '../media/playback.js';
import {createThumbnails} from '../media/thumbnails.js';
import {sharePlaylists} from '../services/shared-playlists.js';
import {estimateRecordingRate, estimateSelectionBytes, estimateSubmissionBytes} from '../media/recording-estimate.js';
import {EXPORT_MODES, MEMBERS, hasSchedule, recordSpan, roomIdFromUrl} from '../domain/records.js';
import {raceAbort} from '../shared/abortable-wait.js';
import {clamp} from '../shared/math.js';
import {formatDuration, formatTimeRange, formatBytes, formatTime} from '../shared/format.js';

export function createApp({
  api,
  screenshotShortcut,
  studio,
  storageKeys,
  diagnostics = createDiagnosticReporter(),
  submissionRequest = api.request,
  mediaRequest = api.request,
  get = (_, fallback) => fallback,
  set = () => {},
  pageUrl = () => location.href,
  saveFilePicker = typeof window.showSaveFilePicker === 'function' ? window.showSaveFilePicker.bind(window) : null,
  storage = globalThis.navigator?.storage,
  gmRequest = options => GM_xmlhttpRequest(options),
}) {
  const preview = typeof __PREVIEW__ !== 'undefined' && __PREVIEW__;
  const host = document.createElement('div');
  host.id = 'bella-live-clip-host';
  const root = host.attachShadow({mode: 'open'});
  root.innerHTML = `<style>${css}</style>`;
  document.documentElement.append(host);
  const syncTheme = () => {
    const page = document.documentElement;
    host.dataset.theme = page.classList?.contains?.('bili_dark') || page.dataset?.theme === 'dark' ? 'dark' : 'light';
  };
  syncTheme();
  const readPageUrl = typeof pageUrl === 'function' ? pageUrl : () => pageUrl;
  const currentRoomId = () => roomIdFromUrl(readPageUrl());
  let observedRoom = currentRoomId();
  const submissions = createSubmissionService(submissionRequest);
  let marks, composer;
  const allowed = () => !preview || Boolean(studio?.identity());
  // Video clips have no danmaku track, so only live clips choose a mode.
  const storedMode = get('exportMode.live', 'precise');
  let liveMode = Object.hasOwn(EXPORT_MODES, storedMode) ? storedMode : 'precise';
  const store = createStore({
    member:
      MEMBERS.find(m => m.room === observedRoom) || MEMBERS.find(m => m.id === get('member', 'bella')) || MEMBERS[0],
    exportMode: liveMode,
    observedRoute: parseSubmissionUrl(readPageUrl())?.key ?? null,
  });
  if (preview) {
    store.identity.value = studio.identity();
    studio.subscribe(() => (store.identity.value = studio.identity()));
  }
  const isOpen = () => store.open.value;
  const currentRecord = () => store.record.value;
  const isReady = () => store.ready.value;
  const isSubmission = () => currentRecord()?.kind === 'submission';
  const member = () => store.member.value;
  // The open record's member (or the chosen one in the list) tints the brand mark and dates.
  effect(() => {
    const owner = MEMBERS.find(m => m.room === Number(store.record.value?.room)) || store.member.value;
    host.style.setProperty('--member', owner.color);
  });
  let player = null,
    playerKind = null,
    jobKind = null,
    pendingRoute = false,
    pendingRoom = false,
    submissionThumbnails = false,
    initialized = false,
    controller = null,
    playbackTotal = 0,
    estimate = null,
    recordingController = null,
    recordingPlan = null,
    estimateState = 'loading',
    clipSelection = null,
    previewDiagnostic = null,
    // Each stream is one recorded segment (a new one starts after a disconnect); the editor works on one at a time.
    recordStreams = [];
  const metadata = readScriptMetadata(metadataText);
  const versionControl = createVersionControl({
    state: store.version,
    metadata,
    check: createUpdateChecker({request: api.request, metadata}),
  });
  const exportMode = () => (isSubmission() ? 'precise' : liveMode);
  const actions = {
    launch: () => {
      if (!panelWindow.launcherDragged()) isOpen() ? close() : void open();
    },
    close: () => close(),
    back: () => void library(),
    library: () => void library(),
    retryCurrent: () => void (parseSubmissionUrl(readPageUrl()) ? currentVideo() : currentRoom()),
    refreshLibrary: () => void library(true),
    refreshEditor: () => void (isSubmission() ? currentVideo() : refreshRecording()),
    currentVideo: () => void currentVideo(),
    selectMember(next) {
      store.member.value = next;
      set('member', next.id);
      void library();
    },
    openRecord: next => void enterRecord(next),
    cancel() {
      if (exporter.stopWhole()) status('正在保存…');
      else controller?.abort();
    },
    download: () => (store.whole.value ? exporter.exportWhole() : exporter.exportSelected()),
    setWhole(whole) {
      store.whole.value = whole;
      const activeSegment = store.segments.value[store.segmentIndex.value];
      if (whole) {
        clipSelection = timeline.getSelection();
        timeline.setSelection({start: activeSegment.start, end: activeSegment.end}, true);
      } else {
        timeline.setSelection(clipSelection ?? timeline.getSelection(), true);
        clipSelection = null;
      }
    },
    setExportMode(mode) {
      liveMode = mode;
      set('exportMode.live', mode);
      store.exportMode.value = mode;
      updateExportSummary();
    },
    selectSegment: index => {
      if (index !== store.segmentIndex.value) selectSegment(index);
    },
    togglePlayback: () => activePlayback()?.toggle(),
    playSelection: () => player.playSelection(),
    markStart: () => editorInput.markStart(),
    markEnd: () => editorInput.markEnd(),
    stepFrame: direction => void stepFrame(direction),
    screenshot: () => void captureScreenshot(),
    // The fullscreen bar's progress drag, as a playhead drag on the timeline.
    fullscreenScrubStart: () => scrubStart({type: 'playhead'}),
    fullscreenScrub: t => {
      timeline.setCurrent(t);
      scrubPreview(t);
    },
    fullscreenScrubEnd: t => {
      timeline.setCurrent(t);
      scrubEnd(t, {commitPosition: true});
    },
    exitFullscreen: () => void document.exitFullscreen().catch(error => status(error.message, true)),
    setCover: () => void setCover(),
    typeTime: (edge, value) => editorInput.typeTime(edge, value),
    versionClick: event => versionControl.click(event),
    versionKey: event => versionControl.key(event),
    logout: () => studio.logout(),
    sendFeedback: (kind, message) => {
      const record = currentRecord();
      return diagnostics.feedback(kind, message, {
        pageUrl: readPageUrl(),
        mode: record ? exportMode() : undefined,
        record,
        selection: record ? timeline.getSelection() : undefined,
        user: store.identity.value?.name,
      });
    },
  };
  const onShortcutConflict = () => toast(store, '快捷键已被占用');
  store.panelShortcut.value = createShortcut({
    get,
    set,
    onPress: () => (isOpen() ? close() : void open()),
    shared: screenshotShortcut,
    onConflict: onShortcutConflict,
    ...(preview ? {accepts: value => marks?.acceptsPanelShortcut(value) ?? true} : {}),
  });
  const seekTimings = createSeekTimings({
    report: facts =>
      diagnostics.event('preview_seek', {pageUrl: readPageUrl(), record: currentRecord(), facts}, '预览跳转耗时'),
  });
  const editorKeys = (store.editorKeys.value = createEditorKeys({
    get,
    set,
    conflicts: value => screenshotShortcut?.conflicts(value, 'clip-editor') ?? false,
    onConflict: onShortcutConflict,
  }));
  mountApp(root, {
    store,
    actions,
    preview,
    members: MEMBERS,
    studioUrl: STUDIO,
    feedback: diagnostics.canFeedback,
    screenshotShortcut,
    onShortcutConflict,
  });
  const $ = id => root.getElementById(id),
    video = $('fullVideo');
  const unbindPreviewCorners = bindPreviewCorners($('playerWrap'));
  const schedules = new ScheduleService(api.request, {
    read: month => get(`schedule.${month}`, null),
    write: (month, value) => set(`schedule.${month}`, value),
  });
  const libraries = createLibraryLoader({
    api,
    schedules,
    backgroundEnrichment: true,
    store: {read: id => get(`library.${id}`, null), write: (id, value) => set(`library.${id}`, value)},
    onUpdate(selected, result) {
      if (member().id === selected.id && store.page.value === 'library' && isOpen()) {
        renderCards();
        showScheduleResult(result);
      }
    },
  });
  let scheduleController = null,
    backgroundStarted = false;
  const panelWindow = createPanelWindow({root, get, set});
  let exporter = null,
    editorInput = null;
  const status = (text, error = false) => (store.status.value = {text, error});
  let capturingScreenshot = false;
  async function captureScreenshot() {
    if (capturingScreenshot) return;
    capturingScreenshot = true;
    try {
      const record = currentRecord();
      const targetVideo = isReady() ? player.getScreenshotVideo() : null;
      const fileName = formatScreenshotFileName(new Date(), {
        streamerName: isSubmission() ? record.uploader || record.title : record?.member,
        roomId: record?.room,
      });
      const blob = await captureVideoPng(targetVideo, document);
      await downloadScreenshot(document, blob, fileName);
    } catch (error) {
      toast(store, error.name === 'SecurityError' ? '浏览器不允许截图' : error.message, {error: true});
    } finally {
      capturingScreenshot = false;
    }
  }
  // The screenshot key captures the editor preview while it is on screen, not the page player behind it.
  bindLocalScreenshot(host, () => {
    if (!isOpen() || store.page.value !== 'edit' || composer?.view.value.open) return false;
    void captureScreenshot();
    return true;
  });
  const seekTo = t => {
    player?.seek(t);
    timeline.setCurrent(t);
    updateClock(t);
  };
  // Frame-exact tools work on recordings; the submission player has no frame clock.
  const framesReady = () => isReady() && !controller && playerKind === 'live';
  async function stepFrame(direction) {
    if (!framesReady()) return;
    try {
      const time = await player.stepFrame(direction);
      timeline.setCurrent(time);
      updateClock(time);
    } catch (error) {
      status(error.message, true);
    }
  }
  // The frame on screen; with a clip given, one inside it (its start if the playhead is outside).
  async function captureCover(selection = null) {
    if (!framesReady()) throw new Error('录像还没有加载好');
    const position = player.position();
    if (selection && (position < selection.start || position > selection.end)) seekTo(selection.start);
    const frame = await player.captureFrame();
    timeline.setCurrent(frame.time);
    updateClock(frame.time);
    return {...frame, key: currentRecord().key};
  }
  async function setCover() {
    if (!preview || !framesReady()) return;
    try {
      const frame = await captureCover();
      composer.setFrame(frame);
      toast(store, `已设为封面：${formatTime(frame.time, true)}`);
    } catch (error) {
      toast(store, error.message, {error: true});
    }
  }
  const playback = createPlayback(video, status, {
    // At the open end HLS waits for the next fragment and preserves pause/play intent.
    getRange: () =>
      isReady() &&
      !(currentRecord()?.live && store.whole.value && store.segmentIndex.value === store.segments.value.length - 1)
        ? timeline.getSelection()
        : null,
    position: () => player?.position() ?? 0,
    seek: seekTo,
  });
  const activePlayback = () => (playerKind === 'submission' ? player : playback);
  bindSurfaceControls(video, {onToggle: () => playback.toggle(), onError: status, fullscreenTarget: $('playerWrap')});
  bindIdleControls($('playerWrap'));
  // The player and the timeline strip read the same stills; one video needs one copy.
  let storyboard = null;
  function storyboardFor(submission) {
    if (storyboard?.key !== submission.key) {
      storyboard?.reader.dispose?.();
      storyboard = {
        key: submission.key,
        reader: createSubmissionStoryboard({metadataRequest: submissionRequest, mediaRequest, submission}),
      };
    }
    return {...storyboard.reader, dispose() {}};
  }
  const playlists = sharePlaylists(mediaRequest);
  let prewarmController = new AbortController(),
    prewarmTimer = null,
    librariesWarmed = false,
    warmedRoom = null,
    warmedClips = null;
  const LIVE_END_LOOKUP_COOLDOWN = 10_000;
  const LIVE_CLOCK_SKEW_BACKOFF = 30;
  const endedRecords = new Map();
  const lastEndLookup = new Map();
  function syncEndedRecord(owner) {
    if (!owner || !endedRecords.has(owner.key)) return false;
    const end = endedRecords.get(owner.key);
    const active = currentRecord();
    if (active?.key !== owner.key || !active.live) return false;
    const updated = {...active, live: false, end};
    store.record.value = updated;
    updater.stop();
    player?.setRecord?.(updated);
    return true;
  }
  async function lookupEndedRecord(owner, signal) {
    if (endedRecords.has(owner.key)) return {...owner, live: false, end: endedRecords.get(owner.key)};
    if (!owner.uid || typeof api.history !== 'function') return null;
    const checked = lastEndLookup.get(owner.key);
    if (checked !== undefined && Date.now() - checked < LIVE_END_LOOKUP_COOLDOWN) return null;
    try {
      const list = await api.history({uid: owner.uid, name: owner.member, room: owner.room}, signal);
      signal?.throwIfAborted();
      const matched = list.find(
        item => item.key === owner.key && !item.live && Number.isFinite(item.end) && item.end > owner.start,
      );
      if (matched) {
        endedRecords.set(owner.key, matched.end);
        lastEndLookup.delete(owner.key);
        return {...owner, live: false, end: matched.end};
      }
      lastEndLookup.set(owner.key, Date.now());
      return null;
    } catch {
      signal?.throwIfAborted();
      return null;
    }
  }
  const readClips = async (owner, start, end, signal) => {
    if (owner.live && endedRecords.has(owner.key)) {
      const settled = {...owner, live: false, end: endedRecords.get(owner.key)};
      const parts = await api.clips(settled, start, Math.min(end, recordSpan(settled)), signal);
      if (!isReady()) syncEndedRecord(settled);
      return recordingStreams(settled, parts, playlists.request, signal);
    }
    try {
      const parts = await api.clips(owner, start, end, signal);
      return recordingStreams(owner, parts, playlists.request, signal);
    } catch (error) {
      signal?.throwIfAborted();
      if (error?.code !== 100 || !owner.live) throw error;
      const settled = await lookupEndedRecord(owner, signal);
      if (settled) {
        const parts = await api.clips(settled, start, Math.min(end, recordSpan(settled)), signal);
        if (!isReady()) syncEndedRecord(settled);
        return recordingStreams(settled, parts, playlists.request, signal);
      }
      const candidates = [];
      const stepped = Math.max(start + 1, end - LIVE_CLOCK_SKEW_BACKOFF);
      if (stepped < end) candidates.push(stepped);
      if (currentRecord()?.key === owner.key && recordStreams.length) {
        const knownEnd = Math.floor(recordStreams.at(-1).end_time - owner.start);
        if (knownEnd > start && knownEnd < (candidates.at(-1) ?? end)) candidates.push(knownEnd);
      }
      for (const fallbackEnd of candidates) {
        try {
          const parts = await api.clips(owner, start, fallbackEnd, signal);
          return recordingStreams(owner, parts, playlists.request, signal);
        } catch (retryError) {
          signal?.throwIfAborted();
          if (retryError?.code !== 100) throw retryError;
        }
      }
      throw error;
    }
  };
  const mediaApi = {
    request: playlists.request,
    async clips(owner, start, end, signal) {
      if (start === 0 && warmedClips?.key === owner.key && Date.now() - warmedClips.time < 20_000) {
        const pending = warmedClips.promise;
        warmedClips = null;
        try {
          const streams = await raceAbort(pending, signal);
          if (!isReady()) syncEndedRecord(owner);
          return streams;
        } catch (error) {
          signal?.throwIfAborted();
          if (error?.name === 'AbortError') throw error;
        }
      }
      return readClips(owner, start, end, signal);
    },
  };
  const blacklistCache = {
    read: () => get('danmaku.blacklistCache', null),
    write: value => set('danmaku.blacklistCache', value),
  };
  const danmakuPreview = createDanmakuPreview({
    video,
    canvas: $('danmakuPreview'),
    getFrame: () => (playerKind === 'live' ? player?.danmakuFrame() : null),
    onError: error => toast(store, `弹幕预览暂不可用：${error.message}`, {error: true}),
    onDiagnostic: (record, resumed) =>
      diagnostics.begin(resumed ? 'danmaku_preview_resume' : 'danmaku_preview', {
        pageUrl: readPageUrl(),
        record,
        mode: 'danmaku',
      }),
  });
  effect(() => {
    danmakuPreview.setEnabled(
      store.open.value &&
        store.page.value === 'edit' &&
        store.record.value?.kind !== 'submission' &&
        store.exportMode.value === 'danmaku' &&
        !store.whole.value,
    );
  });
  const thumbnails = createThumbnails({
    container: $('thumbnails'),
    request: mediaApi.request,
    metadataRequest: submissionRequest,
    createStoryboard: ({submission}) => storyboardFor(submission),
    locate: (time, signal) => recordingPlan?.locate(currentRecord().start, time, signal) ?? null,
  });
  let scrubReturnTime = null,
    wholeBeforeScrub = false;
  // The timeline and the fullscreen progress bar scrub through the same steps.
  const scrubPreview = (t, options) => {
    player?.scrub(t, options);
    updateClock(t);
  };
  const scrubStart = ({type}) => {
    wholeBeforeScrub = store.whole.value;
    danmakuPreview.setScrubbing(true);
    scrubReturnTime = type === 'playhead' ? null : (player?.position() ?? null);
    activePlayback()?.begin();
    if (playerKind === 'live') player.beginScrub();
    if (isSubmission()) {
      submissionThumbnails = true;
      thumbnails.update(timeline.getView());
    }
  };
  const scrubEnd = (time, {canceled = false, commitPosition = false} = {}) => {
    if (canceled) {
      scrubReturnTime ??= time;
      if (wholeBeforeScrub && !store.whole.value) {
        store.whole.value = true;
        updateExportSummary();
      }
    }
    if (commitPosition && !canceled) scrubReturnTime = null;
    if (playerKind === 'live') player.endScrub(scrubReturnTime ?? undefined);
    activePlayback()?.end({commit: !canceled, time: scrubReturnTime ?? undefined});
    if (scrubReturnTime !== null) {
      const time = player.position();
      timeline.setCurrent(time);
      updateClock(time);
    }
    scrubReturnTime = null;
    danmakuPreview.setScrubbing(false);
  };
  const timeline = createTimeline({
    track: $('timeline'),
    startHandle: $('startHandle'),
    endHandle: $('endHandle'),
    selectionElement: $('selection'),
    playhead: $('playhead'),
    ticks: $('ticks'),
    onRange: range => {
      store.selection.value = {...range};
    },
    stepFor: event => editorAction(event, editorKeys.current.value)?.step,
    onFrameStep: direction => {
      if (playerKind !== 'live') return false;
      void stepFrame(direction);
      return true;
    },
    onPreview: scrubPreview,
    onScrubStart: scrubStart,
    onScrubEnd: scrubEnd,
    onSelection: (selection, source) => {
      if (source === 'edit' && store.whole.value) store.whole.value = false;
      if (preview) composer?.clearMark();
      updateExportSummary(selection);
      activePlayback()?.check();
    },
    onView: (view, motion) => {
      batch(() => {
        const previous = store.view.peek();
        if (previous.start !== view.start || previous.end !== view.end)
          store.view.value = {start: view.start, end: view.end};
        if (motion?.zoom !== undefined) store.zoom.value = motion.zoom;
      });
      if (!isSubmission() || submissionThumbnails) thumbnails.update(view, motion);
    },
  });
  const updater = createRecordingUpdater({
    api: mediaApi,
    onUpdate: applyStreams,
    canRefresh: () =>
      isReady() &&
      currentRecord()?.live &&
      store.page.value === 'edit' &&
      !controller &&
      isOpen() &&
      !document.hidden &&
      !timeline.isInteracting(),
  });
  const updateClock = t =>
    batch(() => {
      store.clock.value = formatTimeRange(t, playbackTotal, ' / ');
      store.playhead.value = {time: t, ...timeline.getBounds()};
    });
  function usePlayer(kind) {
    if (playerKind === kind) return;
    player?.destroy();
    playerKind = kind;
    const options = {
      video,
      loading: $('videoLoading'),
      still: $('videoStill'),
      frameUrl: t => thumbnails.frameUrl(t),
      api: mediaApi,
      request: mediaRequest,
      status,
      onStreams: applyStreams,
      onSeekTiming: sample => seekTimings.add(sample),
      onReady: owner => {
        if (owner.key === currentRecord()?.key) startBackgroundPreview();
      },
      onError: error => {
        previewDiagnostic?.fail(error, recordingController?.signal);
        startBackgroundPreview();
      },
      onTime: t => {
        timeline.setCurrent(t);
        updateClock(t);
      },
    };
    video.hidden = kind === 'submission';
    $('pageMirror').hidden = kind !== 'submission';
    player =
      kind === 'submission'
        ? createSubmissionPlayer({
            ...options,
            canvas: $('pageMirror'),
            fullscreenTarget: $('playerWrap'),
            getVideo: () =>
              document.querySelector('.bpx-player-container video, .bilibili-player-video video') ??
              document.querySelector('video'),
            isCurrent: () => parseSubmissionUrl(readPageUrl())?.key === store.loadedRoute.peek(),
            getRange: () => timeline.getSelection(),
            onState: () => syncPlayback(),
            createPreview: storyboardFor,
          })
        : createPlayer(options);
  }
  const syncPlayback = () =>
    (store.paused.value = playerKind === 'submission' ? player.isPaused() : video.paused || video.ended);
  for (const event of ['play', 'pause', 'ended', 'emptied']) video.addEventListener(event, syncPlayback);
  function updateExportSummary(selection = timeline.getSelection()) {
    const record = currentRecord();
    if (!record) return;
    // Both the timeline and the whole-download action refer to the active segment.
    const whole = store.whole.value && !isSubmission();
    const segments = store.segments.value;
    const range = whole && segments.length ? segments[store.segmentIndex.value] : selection;
    store.duration.value = formatDuration(range.end - range.start);
    if (isSubmission()) {
      const bytes = estimateSubmissionBytes(record, selection);
      store.estimate.value = bytes ? `约 ${formatBytes(bytes)}` : '大小暂不可用';
      return;
    }
    store.estimate.value = estimate
      ? `约 ${formatBytes(estimateSelectionBytes(estimate, record.start, range))}`
      : estimateState === 'error'
        ? '大小暂不可用'
        : '大小计算中…';
  }
  function startEstimate(plan, signal, previous) {
    void (async () => {
      try {
        const groups = await plan.load();
        const result = await estimateRecordingRate(mediaApi, groups, signal, previous);
        signal.throwIfAborted();
        estimate = result;
        updateExportSummary();
      } catch (e) {
        if (!signal.aborted) {
          estimateState = 'error';
          updateExportSummary();
        }
      }
    })();
  }
  function startBackgroundPreview() {
    if (backgroundStarted || !isReady() || isSubmission() || !recordingPlan) return;
    backgroundStarted = true;
    thumbnails.resume();
    thumbnails.sweep(player.position());
    startEstimate(recordingPlan, recordingController.signal);
  }
  function setSegments(owner, streams, total) {
    // Only advertise generated footage, including when the last live segment
    // lags behind wall time or a disconnect creates a new segment.
    store.segments.value = streams.map(stream => {
      const start = clamp(stream.start_time - owner.start, 0, total),
        end = clamp(stream.end_time - owner.start, 0, total);
      return {start, end, label: formatTimeRange(start, end, '–')};
    });
  }
  function applyStreams(parts) {
    const ended = syncEndedRecord(currentRecord());
    const next = player.extend(parts);
    if (!next) return;
    if (!next.changed && !ended) {
      recordStreams = next.streams;
      recordingPlan = new RecordingPlan(mediaApi, recordStreams, recordingController.signal, recordingPlan?.clocks);
      return;
    }
    for (const [i, part] of next.streams.entries()) {
      const old = recordStreams[i];
      if (old?.stream === part.stream && part.end_time > old.end_time) playlists.invalidate(part.stream);
    }
    const previousEstimate = estimate,
      previousClocks = recordingPlan?.clocks,
      record = currentRecord();
    recordingController?.abort();
    recordingController = new AbortController();
    recordStreams = next.streams;
    playbackTotal = next.total;
    setSegments(record, recordStreams, playbackTotal);
    recordingPlan = new RecordingPlan(mediaApi, recordStreams, recordingController.signal, previousClocks);
    estimate = null;
    estimateState = 'loading';
    thumbnails.setStreams(recordStreams);
    timeline.extend(store.segments.value[store.segmentIndex.value].end, {whole: store.whole.value});
    if (preview) void marks?.refresh();
    updateClock(player.position());
    updateExportSummary();
    if (backgroundStarted) startEstimate(recordingPlan, recordingController.signal, previousEstimate);
  }
  // The timeline is locked whenever its range cannot change.
  effect(() => timeline.lock(store.busy.value || !store.ready.value));

  function setRecord(next) {
    batch(() => {
      store.record.value = next;
      if (next) store.exportMode.value = next.kind === 'submission' ? 'precise' : liveMode;
    });
  }
  function showPage(next) {
    batch(() => {
      store.observedRoute.value = parseSubmissionUrl(readPageUrl())?.key ?? null;
      store.page.value = next;
    });
  }
  async function job(action, kind = 'load', details = {}) {
    if (!allowed() || controller) return;
    const own = new AbortController();
    const diagnostic = diagnostics.begin(details.action || kind, {
      pageUrl: readPageUrl(),
      record: currentRecord(),
      ...details,
    });
    controller = own;
    jobKind = kind;
    batch(() => {
      store.busy.value = true;
      store.progress.value = kind === 'export' ? NaN : null;
    });
    if (kind === 'export') {
      updater.stop();
      window.addEventListener('beforeunload', holdPage);
    }
    try {
      await action(own.signal, diagnostic);
      diagnostic.finish?.();
    } catch (e) {
      diagnostic.fail(e, own.signal);
      own.abort();
      status(e.name === 'AbortError' ? '已停止。' : e.message, e.name !== 'AbortError');
    } finally {
      window.removeEventListener('beforeunload', holdPage);
      controller = null;
      jobKind = null;
      batch(() => {
        store.busy.value = false;
        exporter.reset();
      });
      if (preview) void marks?.refresh(true);
      const record = currentRecord();
      if (kind === 'export' && record?.live && isReady() && isOpen()) updater.start(record);
      if (pendingRoute) {
        pendingRoute = false;
        if (isOpen()) void currentVideo();
      } else if (pendingRoom) {
        pendingRoom = false;
        if (isOpen()) void currentRoom();
      }
    }
  }
  // Refreshing or closing the page cannot resume an export.
  function holdPage(event) {
    event.preventDefault();
    event.returnValue = '';
  }
  const clearDownloads = () => (store.downloads.value = []);
  function leavePage() {
    danmakuPreview.clear();
    updater.stop();
    scheduleController?.abort();
    scheduleController = null;
    recordingController?.abort();
    recordingController = null;
    recordingPlan = null;
    previewDiagnostic = null;
    activePlayback()?.cancel();
    submissionThumbnails = false;
    estimate = null;
    estimateState = 'loading';
    backgroundStarted = false;
    playbackTotal = 0;
    clipSelection = null;
    recordStreams = [];
    batch(() => {
      store.libraryNote.value = '';
      store.record.value = null;
      store.ready.value = false;
      store.segments.value = [];
      store.segmentIndex.value = 0;
      store.whole.value = false;
      store.downloads.value = [];
    });
    timeline.stop();
    player?.clear();
    thumbnails.clear();
    storyboard?.reader.dispose?.();
    storyboard = null;
    updateClock(0);
  }
  function renderCards() {
    const loaded = libraries.get(member());
    batch(() => {
      store.records.value = loaded?.records || [];
      store.libraryLoaded.value = Boolean(loaded);
      store.observedRoute.value = parseSubmissionUrl(readPageUrl())?.key ?? null;
    });
  }
  function showScheduleResult(result) {
    store.libraryNote.value = [
      result.liveFailed ? '当前直播状态暂不可用，可刷新重试。' : '',
      result.failed ? '部分日程暂不可用，可刷新重试。' : '',
    ]
      .filter(Boolean)
      .join(' ');
  }
  async function library(refresh = false) {
    leavePage();
    showPage('library');
    renderCards();
    const selected = member();
    if (!refresh) {
      const cached = libraries.get(selected);
      if (cached?.ready) {
        diagnostics.begin('library_load', {pageUrl: readPageUrl(), record: {room: selected.room}}).finish?.();
        showScheduleResult(cached);
        return;
      }
      if (cached) {
        // Cached cards are already on screen; refresh behind them without locking controls.
        const diagnostic = diagnostics.begin('library_load', {pageUrl: readPageUrl(), record: {room: selected.room}});
        void libraries
          .load(selected)
          .then(result => {
            diagnostic.finish?.();
            if (member() === selected && store.page.value === 'library' && isOpen()) {
              renderCards();
              showScheduleResult(libraries.get(selected) || result);
            }
          })
          .catch(error => {
            diagnostic.fail(error);
          });
        return;
      }
    }
    await job(
      async signal => {
        status('正在加载场次…');
        const result = await libraries.load(selected, {refresh, signal});
        if (signal.aborted || member() !== selected) return;
        renderCards();
        showScheduleResult(libraries.get(selected) || result);
      },
      'load',
      {action: 'library_load', record: {room: selected.room}},
    );
  }
  // Placing one recording takes its neighbours: it may be a restart, or their event may be taken.
  // Always holds `selected` itself, so callers can look it up by identity.
  async function relatedRecords(selected, signal) {
    const owner = MEMBERS.find(item => item.room === Number(selected.room));
    if (!owner) return [selected];
    try {
      let list = await libraries.load(owner, {signal});
      // A list read before this stream went on air does not show what it restarted from.
      if (!list.records.some(item => item.key === selected.key))
        list = await libraries.load(owner, {refresh: true, signal});
      return [selected, ...list.records.filter(item => item.key !== selected.key)];
    } catch {
      signal.throwIfAborted();
      return [selected];
    }
  }
  function enrichRecordType() {
    const selected = currentRecord();
    if (!selected || isSubmission() || selected.schedule !== undefined || !isOpen()) return;
    scheduleController?.abort();
    const own = new AbortController();
    scheduleController = own;
    void (hasSchedule(selected.room) ? relatedRecords(selected, own.signal) : Promise.resolve([selected]))
      .then(records => schedules.enrich(records, {signal: own.signal}))
      .then(result => {
        if (own.signal.aborted || currentRecord() !== selected || store.page.value !== 'edit') return;
        setRecord(result.records[0]);
      })
      .catch(() => {});
  }
  async function loadRecord(next, signal) {
    if (next.live && endedRecords.has(next.key)) {
      next = {...next, live: false, end: endedRecords.get(next.key)};
    }
    usePlayer('live');
    previewDiagnostic = diagnostics.begin('preview', {pageUrl: readPageUrl(), record: next});
    batch(() => {
      store.loadedRoute.value = null;
      setRecord(next);
      showPage('edit');
    });
    enrichRecordType();
    status('正在加载录像…');
    const {total, streams} = await player.load(next, signal);
    if (preview) signal.throwIfAborted();
    playbackTotal = total;
    updateClock(0);
    recordingController = new AbortController();
    recordingPlan = new RecordingPlan(mediaApi, streams, recordingController.signal);
    const record = currentRecord();
    danmakuPreview.setSource({
      record,
      part: record.live ? streams.at(-1) : streams[0],
      plan: () => recordingPlan,
      blacklistCache,
    });
    // Warm only the current part alongside the player. Full-recording work
    // (such as size estimates) starts after the first video frame.
    void recordingPlan.loadPart(record.live ? streams.length - 1 : 0).catch(() => {});
    recordStreams = streams;
    setSegments(record, streams, total);
    thumbnails.load(record, streams, {defer: true, onFrames: () => player.refreshStill?.()});
    store.whole.value = Boolean(record.live);
    selectSegment(record.live ? store.segments.value.length - 1 : 0);
    store.ready.value = true;
    player.refreshStill?.();
    updater.start(record);
    if (preview) void marks?.refresh();
  }
  function selectSegment(index) {
    const bounds = store.segments.value[index];
    store.segmentIndex.value = index;
    player.pause();
    timeline.reset({start: bounds.start, end: bounds.end});
    clipSelection = null;
    seekTo(bounds.start);
  }
  // Keeps the selection and position. Only a recording that never opened starts over.
  async function refreshRecording() {
    const record = currentRecord();
    if (!allowed() || !record) return;
    if (!isReady()) {
      await enterRecord(record);
      return;
    }
    await job(
      async signal => {
        status('正在刷新录像…');
        await updater.refresh(record, signal);
        player.reload();
      },
      'load',
      {action: 'record_refresh', record},
    );
  }
  async function enterRecord(next) {
    await job(
      signal => {
        leavePage();
        return loadRecord(next, signal);
      },
      'load',
      {action: 'record_load', record: next},
    );
  }
  function warmRoom(roomId) {
    if (!roomId || !allowed()) return null;
    if (warmedRoom?.room === roomId && Date.now() - warmedRoom.time < 30_000) return warmedRoom.promise;
    const source = MEMBERS.find(m => m.room === roomId) || {room: roomId, name: '当前直播间'};
    const signal = prewarmController.signal;
    const promise = (async () => {
      const next = await api.current(source, signal, {allowOffline: true});
      if (next && !signal.aborted) {
        const end = Math.max(1, recordSpan(next));
        const clipsPromise = readClips(next, 0, end, signal);
        warmedClips = {key: next.key, time: Date.now(), promise: clipsPromise};
        void clipsPromise
          .then(streams => {
            const active = next.live ? streams.at(-1) : streams[0];
            if (active?.stream && !signal.aborted) void playlists.request(active.stream, {signal}).catch(() => {});
          })
          .catch(() => {
            if (warmedClips?.promise === clipsPromise) warmedClips = null;
          });
      }
      return next;
    })();
    promise.catch(() => {
      if (warmedRoom?.promise === promise) warmedRoom = null;
    });
    warmedRoom = {room: roomId, time: Date.now(), promise};
    return promise;
  }
  function clearPrewarmTimer() {
    if (prewarmTimer === null) return;
    if (typeof window.cancelIdleCallback === 'function') window.cancelIdleCallback(prewarmTimer);
    else clearTimeout(prewarmTimer);
    prewarmTimer = null;
  }
  function runPrewarm() {
    clearPrewarmTimer();
    if (!allowed()) return;
    const roomId = currentRoomId();
    if (roomId) void warmRoom(roomId);
    if (!librariesWarmed) {
      librariesWarmed = true;
      const ordered = [member(), ...MEMBERS.filter(item => item.id !== member().id)];
      void libraries.preloadAll(ordered).then(() => {
        if (store.page.value === 'library' && isOpen()) {
          renderCards();
          const loaded = libraries.get(member());
          if (loaded) showScheduleResult(loaded);
        }
      });
    }
  }
  function schedulePrewarm() {
    if (!allowed() || prewarmTimer !== null || librariesWarmed) return;
    if (typeof window.requestIdleCallback === 'function') {
      prewarmTimer = window.requestIdleCallback(
        () => {
          prewarmTimer = null;
          runPrewarm();
        },
        {timeout: 500},
      );
    } else {
      prewarmTimer = setTimeout(() => {
        prewarmTimer = null;
        runPrewarm();
      }, 60);
      prewarmTimer?.unref?.();
    }
  }
  const offline = (title, reason) => (store.offline.value = {title, reason});
  async function currentRoom() {
    const roomId = currentRoomId();
    await job(
      async (signal, diagnostic) => {
        leavePage();
        offline('正在读取本场直播…', '');
        showPage('offline');
        try {
          const source = MEMBERS.find(m => m.room === roomId) || {room: roomId, name: '当前直播间'};
          let next;
          if (warmedRoom?.room === roomId && Date.now() - warmedRoom.time < 30_000) {
            const pending = warmedRoom.promise;
            warmedRoom = null;
            try {
              next = await raceAbort(pending, signal);
            } catch (error) {
              signal.throwIfAborted();
              if (error?.name === 'AbortError') throw error;
              next = await api.current(source, signal, {allowOffline: true});
            }
          } else {
            next = await api.current(source, signal, {allowOffline: true});
          }
          if (!next) {
            offline('当前没有直播', '可以看看历史回放。');
            return;
          }
          await loadRecord(next, signal);
        } catch (e) {
          if (e.name === 'AbortError') throw e;
          diagnostic.fail(e, signal);
          showPage('offline');
          offline('暂时无法打开本场直播', e.message);
        }
      },
      'load',
      {action: 'room_load', record: {room: roomId}},
    );
  }
  async function currentVideo() {
    const url = readPageUrl(),
      route = parseSubmissionUrl(url);
    if (!route || controller) return;
    await job(
      async (signal, diagnostic) => {
        leavePage();
        store.loadedRoute.value = null;
        offline('暂时无法打开当前视频', '正在加载…');
        showPage('offline');
        try {
          const next = await submissions.load(url, {signal});
          signal.throwIfAborted();
          usePlayer('submission');
          batch(() => {
            setRecord(next);
            store.loadedRoute.value = route.key;
            showPage('edit');
          });
          const {total} = await player.load(next, signal);
          signal.throwIfAborted();
          playbackTotal = total;
          thumbnails.load(next, []);
          timeline.reset(total);
          store.ready.value = true;
          timeline.setCurrent(player.position());
          updateClock(player.position());
          if (!isOpen()) player.suspend();
        } catch (error) {
          if (signal.aborted) throw error;
          diagnostic.fail(error, signal);
          batch(() => {
            store.loadedRoute.value = null;
            store.ready.value = false;
            showPage('offline');
            offline('暂时无法打开当前视频', error.message);
            status(error.message, true);
          });
          player?.clear();
        }
      },
      'load',
      {action: 'video_load', record: null},
    );
  }
  function checkCurrentVideo() {
    if (!allowed()) return;
    const nextRoom = currentRoomId();
    if (nextRoom !== observedRoom) {
      observedRoom = nextRoom;
      const owner = MEMBERS.find(m => m.room === nextRoom);
      if (owner) store.member.value = owner;
      if (nextRoom) {
        void warmRoom(nextRoom);
        if (isOpen()) {
          if (controller) {
            if (jobKind === 'load') {
              pendingRoom = true;
              controller.abort();
            }
          } else {
            void currentRoom();
          }
          return;
        }
      }
    }
    const route = parseSubmissionUrl(readPageUrl()),
      key = route?.key ?? null;
    if (key === store.observedRoute.peek()) {
      if (playerKind === 'submission' && isOpen()) player.refresh();
      return;
    }
    store.observedRoute.value = key;
    if (!route || !isOpen()) return;
    if (controller) {
      if (jobKind === 'load') {
        pendingRoute = true;
        controller.abort();
      }
      return;
    }
    void currentVideo();
  }
  async function open() {
    syncTheme();
    store.open.value = true;
    if (!allowed()) return;
    clearPrewarmTimer();
    if (!librariesWarmed) {
      librariesWarmed = true;
      const ordered = [member(), ...MEMBERS.filter(item => item.id !== member().id)];
      void libraries.preloadAll(ordered);
    }
    if (preview) void marks?.opened();
    if (playerKind === 'submission') player.resume();
    void versionControl.refresh();
    const route = parseSubmissionUrl(readPageUrl());
    const roomId = currentRoomId();
    observedRoom = roomId;
    store.observedRoute.value = route?.key ?? null;
    if (route && (!initialized || store.loadedRoute.value !== route.key)) {
      initialized = true;
      await currentVideo();
      return;
    }
    if (!initialized) {
      initialized = true;
      await (roomId ? currentRoom() : library());
    } else if (store.page.value === 'library') {
      renderCards();
      const selected = member();
      void libraries
        .load(selected)
        .then(result => {
          if (member() !== selected || store.page.value !== 'library' || !isOpen()) return;
          renderCards();
          showScheduleResult(libraries.get(selected) || result);
        })
        .catch(() => {});
    } else if (store.page.value === 'edit') {
      enrichRecordType();
      const record = currentRecord();
      if (isReady() && record?.live) updater.start(record);
    }
  }
  function close() {
    updater.stop();
    timeline.stop();
    batch(() => {
      store.open.value = false;
      store.settingsOpen.value = false;
      store.feedbackOpen.value = false;
    });
    scheduleController?.abort();
    if (playerKind === 'submission') {
      player.suspend();
      thumbnails.clear();
      const record = currentRecord();
      if (record) thumbnails.load(record, []);
      submissionThumbnails = false;
    } else playback.cancel();
  }
  exporter = createExportActions({
    job,
    status,
    saveFilePicker,
    storage,
    mediaRequest,
    mediaApi,
    refreshSubmission:
      typeof submissions.refreshMedia === 'function'
        ? (record, signal) => submissions.refreshMedia(record, {signal})
        : null,
    timeline,
    clearDownloads,
    view: {
      progress: value => (store.progress.value = value),
      estimate: text => (store.estimate.value = text),
      saved: text => (store.downloads.value = [...store.downloads.value, text]),
      stopping: value => (store.stopping.value = value),
    },
    session: {
      busy: () => store.busy.value,
      ready: isReady,
      record: currentRecord,
      updateRecord(next) {
        if (currentRecord()?.key === next?.key) setRecord(next);
      },
      isSubmission,
      player: () => player,
      plan: () => recordingPlan,
      estimate: () => estimate,
      exportMode,
      danmaku: () =>
        !isSubmission() && !store.whole.value && exportMode() === 'danmaku' ? {blacklistCache} : undefined,
      segments: () => store.segments.value,
      segmentIndex: () => store.segmentIndex.value,
      total: () => playbackTotal,
    },
  });
  editorInput = bindEditorInput({
    root,
    timeline,
    status,
    getPlayer: () => player,
    togglePlayback: () => activePlayback()?.toggle(),
    // While submitting, the editor underneath takes no keys.
    isActive: () => isReady() && !controller && isOpen() && !composer?.view.value.open,
    getKeys: () => editorKeys.current.value,
    ...(preview ? {onCover: () => void setCover()} : {}),
  });
  const unbindPageProgress = bindPageProgress({
    document,
    getPlayer: () => player,
    isActive: () =>
      playerKind === 'submission' &&
      isReady() &&
      (!controller || jobKind === 'export') &&
      isOpen() &&
      parseSubmissionUrl(readPageUrl())?.key === store.loadedRoute.peek(),
  });
  const navigationTimer = setInterval(checkCurrentVideo, 500);
  window.addEventListener('popstate', checkCurrentVideo);
  window.addEventListener('pagehide', event => {
    if (event.persisted) return;
    if (preview) {
      marks?.dispose();
      composer?.dispose();
    }
    clearPrewarmTimer();
    prewarmController.abort();
    store.panelShortcut.value?.dispose();
    panelWindow.dispose();
    unbindPageProgress();
    unbindPreviewCorners();
    clearInterval(navigationTimer);
    window.removeEventListener('popstate', checkCurrentVideo);
    controller?.abort();
    libraries.abortAll();
    leavePage();
    playlists.clear();
    player?.destroy();
    danmakuPreview.destroy();
  });
  $('launcher').addEventListener('pointerenter', runPrewarm);
  $('launcher').addEventListener('focusin', runPrewarm);
  schedulePrewarm();
  if (preview) {
    const ui = {MarkPins, MarksPanel, MiniMarks, ComposeSheet, CoverButton, CoverPin};
    composer = createComposer({
      root,
      get,
      set,
      diagnostics,
      pageUrl: readPageUrl,
      client: studio,
      gmRequest,
      mediaApi,
      storage,
      schedules,
      blacklistCache,
      session: {
        ready: () => allowed() && isReady() && !controller && !isSubmission(),
        pause: () => player?.pause(),
        captureFrame: selection => captureCover(selection),
        isSubmission,
        related: relatedRecords,
        whole: () => store.whole.value,
        snapshot: () => ({
          record: {...currentRecord()},
          selection: {...timeline.getSelection()},
          mode: exportMode(),
          streams: [...recordingPlan.streams],
          segmentIndex: store.segmentIndex.value,
          estimate,
        }),
      },
    });
    effect(() => {
      store.identity.value;
      store.ready.value;
      store.busy.value;
      store.whole.value;
      store.record.value;
      untracked(() => composer.refresh());
    });
    marks = createMarksSession({
      screenshotShortcut,
      client: studio,
      get,
      set,
      keys: storageKeys,
      api,
      pageUrl: readPageUrl,
      notify: (text, options) => toast(store, text, options),
      report: (error, details) => diagnostics.begin('mark_sync', {pageUrl: readPageUrl(), ...details}).fail(error),
      onLogout() {
        clearPrewarmTimer();
        prewarmController.abort();
        prewarmController = new AbortController();
        librariesWarmed = false;
        warmedRoom = null;
        warmedClips = null;
        composer.logout();
        controller?.abort();
        libraries.abortAll();
        leavePage();
        playlists.clear();
        initialized = false;
        store.settingsOpen.value = false;
        showPage('library');
      },
      session: {
        isOpen,
        open,
        record: currentRecord,
        ready: () => isReady() && !controller,
        view: () => timeline.getView(),
        clocks: () => recordingPlan.loadClocks(),
        refresh: async () => {
          const record = currentRecord();
          if (!isReady() || controller || !record?.live) return;
          await updater.refresh(record, recordingController.signal);
        },
        select(selection, mark) {
          if (!allowed() || !isReady() || controller) return;
          store.whole.value = false;
          selectSegment(selection.part.index);
          const offset = selection.part.start_time - currentRecord().start;
          timeline.setSelection({start: offset + selection.start, end: offset + selection.end}, true);
          composer.markSelected(mark);
          seekTo(offset + selection.start);
        },
      },
    });
    effect(() => {
      if (store.identity.value) schedulePrewarm();
    });
    store.extras.value = {
      ui,
      marks,
      composer,
      // From a mark row: select its clip, then start the submission with that mark linked.
      composeMark: async mark => {
        if (await marks.actions.jump(mark)) composer.actions.start();
      },
      expand: () => void open(),
      bindMiniWindow: panelWindow.bindMiniWindow,
    };
    // Block stale controls and synthetic UI events immediately on logout.
    for (const type of ['click', 'keydown', 'change', 'submit'])
      root.addEventListener(
        type,
        event => {
          if (allowed() || event.target.closest('#studioLogin, #launcher, #close, #miniMarks')) return;
          event.preventDefault();
          event.stopImmediatePropagation();
        },
        true,
      );
  }
  return {open, root};
}
