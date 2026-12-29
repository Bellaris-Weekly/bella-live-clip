import {Component} from 'preact';
import {useEffect, useRef, useState} from 'preact/hooks';
import {EXPORT_MODES} from '../domain/records.js';
import {formatTime} from '../shared/format.js';
import {Icon} from './icon.jsx';

// Media, stills and the timeline track are driven imperatively by the player and timeline
// controllers. They render once, so nothing here fights those controllers for the DOM.
class Frozen extends Component {
  shouldComponentUpdate() {
    return false;
  }
  render({children}) {
    return children;
  }
}
// The media layers are driven by the player, so Preact renders them once. The controls on top
// re-render; the bar only shows in fullscreen, where the editor's own transport is out of view.
const Monitor = ({store, actions}) => (
  <div id="playerWrap">
    <Frozen>
      <video id="fullVideo" tabIndex={0} playsInline preload="metadata" />
      <canvas id="pageMirror" hidden tabIndex={0} role="button" aria-label="B 站同步画面，点击播放或暂停" />
      <canvas id="danmakuPreview" hidden aria-hidden="true" />
      <img id="videoStill" hidden alt="" />
      <div id="videoLoading">正在加载…</div>
    </Frozen>
    <button
      type="button"
      id="previewScreenshot"
      aria-label="截图"
      title="截图"
      onClick={actions.screenshot}
      onDblClick={event => event.stopPropagation()}
    >
      <Icon name="camera" />
    </button>
    <FullscreenBar store={store} actions={actions} />
  </div>
);

function FullscreenBar({store, actions}) {
  const {time, start, end} = store.playhead.value,
    selection = store.selection.value,
    paused = store.paused.value,
    ready = store.ready.value,
    busy = store.busy.value,
    submission = store.record.value?.kind === 'submission';
  const dragging = useRef(false);
  const span = Math.max(end - start, 1e-6),
    at = t => `${Math.min(100, Math.max(0, ((t - start) / span) * 100))}%`;
  const timeAt = event => {
    const rect = event.currentTarget.getBoundingClientRect();
    return start + Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)) * span;
  };
  const release = event => {
    if (!dragging.current) return;
    dragging.current = false;
    actions.fullscreenScrubEnd(timeAt(event));
  };
  return (
    <div class="fs-bar">
      <div
        class="fs-progress"
        role="slider"
        aria-label="播放进度"
        aria-valuemin={start}
        aria-valuemax={end}
        aria-valuenow={time}
        onPointerDown={event => {
          if (event.button !== 0 || !ready || busy) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          dragging.current = true;
          actions.fullscreenScrubStart();
          actions.fullscreenScrub(timeAt(event));
        }}
        onPointerMove={event => dragging.current && actions.fullscreenScrub(timeAt(event))}
        onPointerUp={release}
        onPointerCancel={release}
      >
        <div class="fs-track">
          <div
            class="fs-selection"
            style={{left: at(selection.start), width: `calc(${at(selection.end)} - ${at(selection.start)})`}}
          />
          <div class="fs-played" style={{width: at(time)}} />
        </div>
        <div class="fs-thumb" style={{left: at(time)}} />
      </div>
      <div class="fs-row">
        <button
          type="button"
          class="icon"
          aria-label={paused ? '播放' : '暂停'}
          title={`${paused ? '播放' : '暂停'}（${keyText(store, 'toggle')}）`}
          disabled={busy || !ready}
          onClick={actions.togglePlayback}
        >
          <Icon name={paused ? 'play' : 'pause'} />
        </button>
        {!submission && (
          <>
            <button
              type="button"
              class="icon"
              aria-label="上一帧"
              title={`上一帧（${keyText(store, 'previousFrame')}）`}
              disabled={busy || !ready}
              onClick={() => actions.stepFrame(-1)}
            >
              <Icon name="prevFrame" />
            </button>
            <button
              type="button"
              class="icon"
              aria-label="下一帧"
              title={`下一帧（${keyText(store, 'nextFrame')}）`}
              disabled={busy || !ready}
              onClick={() => actions.stepFrame(1)}
            >
              <Icon name="nextFrame" />
            </button>
          </>
        )}
        <span class="fs-clock">{store.clock.value}</span>
        <span class="spacer" />
        <button
          type="button"
          class="icon"
          aria-label="退出全屏"
          title="退出全屏（Esc）"
          onClick={actions.exitFullscreen}
        >
          <Icon name="shrink" />
        </button>
      </div>
    </div>
  );
}
const Track = () => (
  <Frozen>
    <div id="timeline" tabIndex={0} aria-label="剪辑时间轴">
      <div id="thumbnails" aria-hidden="true" />
      <div id="ticks" />
      <div id="selection" />
      <div id="playhead" />
      <button type="button" id="startHandle" data-handle="start" role="slider" aria-label="选区起点" />
      <button type="button" id="endHandle" data-handle="end" role="slider" aria-label="选区终点" />
    </div>
  </Frozen>
);

// The current key of an editor action, as set in the settings.
const keyText = (store, id) => store.editorKeys.value?.fields[id]?.text.value ?? '';

function Transport({store, actions, locked, extras}) {
  const record = store.record.value,
    paused = store.paused.value,
    ready = store.ready.value,
    busy = store.busy.value;
  const submission = record?.kind === 'submission';
  const stepping = !submission && !busy && ready;
  return (
    <div class="transport">
      <button
        type="button"
        class="round primary"
        id="togglePlayback"
        aria-label={paused ? '播放' : '暂停'}
        title={`${paused ? '播放' : '暂停'}（${keyText(store, 'toggle')}）`}
        disabled={busy || !ready}
        onClick={actions.togglePlayback}
      >
        <Icon name={paused ? 'play' : 'pause'} />
      </button>
      {submission && (
        <button type="button" class="ghost small" disabled={busy || !ready} onClick={actions.playSelection}>
          <Icon name="loop" />
          播放选段
        </button>
      )}
      {!submission && (
        <div class="frame-step" role="group" aria-label="逐帧">
          <button
            type="button"
            class="icon small"
            aria-label="上一帧"
            title={`上一帧（${keyText(store, 'previousFrame')}）`}
            disabled={!stepping}
            onClick={() => actions.stepFrame(-1)}
          >
            <Icon name="prevFrame" />
          </button>
          <button
            type="button"
            class="icon small"
            aria-label="下一帧"
            title={`下一帧（${keyText(store, 'nextFrame')}）`}
            disabled={!stepping}
            onClick={() => actions.stepFrame(1)}
          >
            <Icon name="nextFrame" />
          </button>
        </div>
      )}
      <span class="spacer" />
      {extras?.composer && !submission && (
        <extras.ui.CoverButton disabled={!stepping} onClick={actions.setCover} kbd={keyText(store, 'cover')} />
      )}
      <button type="button" class="ghost small" id="markStart" disabled={locked} onClick={actions.markStart}>
        <Icon name="toStart" />
        设为开始<span class="kbd">{keyText(store, 'markStart')}</span>
      </button>
      <button type="button" class="ghost small" id="markEnd" disabled={locked} onClick={actions.markEnd}>
        <Icon name="toEnd" />
        设为结束<span class="kbd">{keyText(store, 'markEnd')}</span>
      </button>
      <span id="clock" aria-label="当前播放时间与总时长">
        {store.clock.value}
      </span>
    </div>
  );
}

function Segments({store, actions, locked}) {
  const segments = store.segments.value;
  if (segments.length < 2) return null;
  return (
    <div id="segments" class="segments" role="group" aria-label="录像分段">
      {segments.map((segment, index) => (
        <button
          key={index}
          type="button"
          aria-pressed={String(index === store.segmentIndex.value)}
          disabled={locked}
          onClick={() => actions.selectSegment(index)}
        >
          第 {index + 1} 段<span>{segment.label}</span>
        </button>
      ))}
    </div>
  );
}

function RangeInput({id, label, title, value, disabled, onCommit}) {
  const [draft, setDraft] = useState(null);
  return (
    <input
      id={id}
      aria-label={label}
      title={title}
      disabled={disabled}
      value={draft ?? value}
      onInput={event => setDraft(event.currentTarget.value)}
      onBlur={() => setDraft(null)}
      onChange={event => {
        setDraft(null);
        onCommit(event.currentTarget.value);
      }}
      onKeyDown={event => {
        if (event.key === 'Enter') event.currentTarget.blur();
        event.stopPropagation();
      }}
    />
  );
}

function TimelineCard({store, actions, locked, extras}) {
  const submission = store.record.value?.kind === 'submission',
    whole = store.whole.value,
    selection = store.selection.value;
  const sub = !Number.isInteger(selection.start) || !Number.isInteger(selection.end);
  return (
    <section class="timeline-card" aria-label="剪辑时间轴">
      <div class="timeline-top">
        {!submission && (
          <label class="switch" id="wholeRecordingLabel">
            <input
              id="wholeRecording"
              type="checkbox"
              role="switch"
              checked={whole}
              disabled={store.busy.value || !store.ready.value}
              onChange={event => actions.setWhole(event.currentTarget.checked)}
            />
            整场
          </label>
        )}
        <span class="spacer" />
        <span id="timelineZoom" aria-label="时间轴倍率" title="滚轮缩放，双击选区查看完整时间轴，再次双击缩放到选区">
          {store.zoom.value}
        </span>
      </div>
      {extras?.marks && <extras.ui.MarkPins marks={extras.marks} view={store.view} />}
      {extras?.composer && (
        <extras.ui.CoverPin composer={extras.composer} view={store.view} record={store.record.value} />
      )}
      <Track />
      <div class="timeline-footer">
        <div class="range" id="timelineLabels">
          <RangeInput
            id="selectionStart"
            label="开始时间"
            title="输入开始时间，如 1:02:03"
            value={formatTime(selection.start, sub)}
            disabled={locked}
            onCommit={value => actions.typeTime('start', value)}
          />
          <span class="hint">—</span>
          <RangeInput
            id="selectionEnd"
            label="结束时间"
            title="输入结束时间，如 1:02:30"
            value={formatTime(selection.end, sub)}
            disabled={locked}
            onCommit={value => actions.typeTime('end', value)}
          />
        </div>
        <span id="selectionDuration" aria-label="片段时长">
          {store.duration.value}
        </span>
      </div>
    </section>
  );
}

function Dock({store, actions, extras}) {
  const record = store.record.value,
    busy = store.busy.value,
    ready = store.ready.value,
    whole = store.whole.value,
    submission = record?.kind === 'submission';
  return (
    <div class="dock">
      {!whole && !submission && (
        <div id="exportMode" class="segmented" role="group" aria-label="导出方式">
          {Object.entries(EXPORT_MODES).map(([mode, label]) => (
            <button
              key={mode}
              type="button"
              data-mode={mode}
              aria-pressed={String(store.exportMode.value === mode)}
              disabled={busy}
              onClick={() => actions.setExportMode(mode)}
            >
              {label}
            </button>
          ))}
        </div>
      )}
      <span class="dock-info" id="estimatedSize">
        {store.estimate.value}
      </span>
      <div class="dock-actions" id="dockActions">
        <button
          type="button"
          class={extras?.composer && !submission ? '' : 'primary'}
          id="download"
          disabled={busy || !ready}
          onClick={actions.download}
        >
          <Icon name="download" />
          {whole ? '导出整场' : '导出'}
        </button>
        {extras?.composer && !submission && !whole && <ComposeButton composer={extras.composer} />}
      </div>
    </div>
  );
}

function ComposeButton({composer}) {
  const view = composer.view.value;
  // A submission keeps running while you cut; the button shows how far it is and brings it back.
  const running = !view.open && view.cancellable && view.selection && !view.bvid;
  return (
    <button
      type="button"
      class="primary"
      id="studioSubmit"
      disabled={!running && !view.canStart}
      onClick={composer.actions.start}
    >
      <Icon name="upload" />
      {running ? `投稿中 · ${view.progress}` : '投稿'}
    </button>
  );
}

// Internal build only: its components arrive through `extras`, so the public build never bundles them.
function Side({extras}) {
  const {MarksPanel} = extras.ui;
  return (
    <aside id="editorSide" class="card side" aria-label="本场轴">
      {extras.marks && (
        <div class="side-pane">
          <MarksPanel marks={extras.marks} onCompose={extras.composeMark} />
        </div>
      )}
    </aside>
  );
}

// Two steps: cut (player, timeline, marks), then submit, which takes the whole area.
// The editor stays mounted underneath so going back is instant.
export function Editor({store, actions}) {
  const editRef = useRef(null);
  const page = store.page.value,
    ready = store.ready.value,
    record = store.record.value;
  const locked = store.busy.value || !ready;
  const extras = store.extras.value;
  const props = {store, actions, locked, extras};
  const composing = Boolean(extras?.composer?.view.value.open);
  const ComposeSheet = extras?.ui.ComposeSheet;
  useEffect(() => {
    if (page === 'edit' && ready && store.open.peek()) editRef.current?.focus({preventScroll: true});
  }, [page, ready, record?.key]);
  return (
    <section ref={editRef} id="editPage" tabIndex={-1} hidden={page !== 'edit'} aria-label="剪辑">
      <div class={`editor${extras ? ' has-side' : ''}`} hidden={composing}>
        <div class="editor-main">
          <div class="stage">
            <Monitor store={store} actions={actions} />
            <Transport {...props} />
            <Segments {...props} />
            <TimelineCard {...props} />
          </div>
          <Dock store={store} actions={actions} extras={extras} />
        </div>
        {extras && <Side extras={extras} />}
      </div>
      {ComposeSheet && <ComposeSheet composer={extras.composer} />}
    </section>
  );
}
