import {useEffect, useRef, useState} from 'preact/hooks';
import {Icon} from './icon.jsx';
import {bindScreenshotShortcut} from './screenshot-shortcut.js';
import {formatShortcut} from './shortcuts.js';

// Mouse gestures cannot be rebound; they are listed next to the keys instead.
const MOUSE_HELP = [
  ['单击画面', '播放 / 暂停'],
  ['双击画面', '全屏'],
  ['拖动时间轴', '调整播放位置'],
  ['滚轮 / Shift＋滚轮', '缩放 / 平移时间轴'],
  ['双击选区', '查看完整时间轴，再次双击缩放到选区'],
  ['完整时间轴下拖动选区', '平移选区'],
  ['拖动时按 Esc', '取消拖动'],
];

function Stepper({label, value, onChange, step = 5}) {
  return (
    <div class="stepper">
      <button type="button" aria-label={`${label}减少 ${step} 秒`} onClick={() => onChange(Math.max(0, value - step))}>
        −
      </button>
      <input
        type="number"
        min="0"
        max="3600"
        aria-label={`${label}（秒）`}
        value={value}
        onChange={event => onChange(event.currentTarget.value)}
      />
      <button type="button" aria-label={`${label}增加 ${step} 秒`} onClick={() => onChange(value + step)}>
        +
      </button>
    </div>
  );
}

function ShortcutField({id, shortcut, title}) {
  const [recording, setRecording] = useState(false);
  const text = shortcut?.text.value ?? '';
  return (
    <input
      id={id}
      class={`shortcut-field${recording ? ' recording' : ''}`}
      readOnly
      title={title}
      value={recording ? '按下快捷键' : text}
      onFocus={() => setRecording(true)}
      onBlur={() => setRecording(false)}
      onKeyDown={event => {
        event.preventDefault();
        event.stopPropagation();
        if (event.key === 'Escape' || shortcut?.record(event)) event.currentTarget.blur();
      }}
    />
  );
}

export function Settings({store, actions, preview, screenshotShortcut, onShortcutConflict}) {
  const open = store.settingsOpen.value,
    identity = store.identity.value,
    marks = store.extras.value?.marks,
    panelShortcut = store.panelShortcut?.value,
    editorKeys = store.editorKeys?.value;
  const sheet = useRef(null),
    screenshotRef = useRef(null);
  const close = () => (store.settingsOpen.value = false);
  useEffect(() => {
    if (open) sheet.current?.querySelector('button')?.focus({preventScroll: true});
  }, [open]);
  useEffect(() => {
    if (!screenshotRef.current || !screenshotShortcut) return;
    bindScreenshotShortcut({
      input: screenshotRef.current,
      shortcut: screenshotShortcut,
      format: formatShortcut,
      onConflict: () => onShortcutConflict?.(),
    });
  }, [screenshotShortcut]);
  return (
    <div class="sheet-layer" hidden={!open}>
      <div class="scrim" onClick={close} />
      <section
        class="sheet"
        ref={sheet}
        role="dialog"
        aria-modal="true"
        aria-label="设置"
        onKeyDown={event => {
          if (event.key === 'Escape' && !event.target.classList.contains('shortcut-field')) {
            event.stopPropagation();
            close();
          }
        }}
      >
        <div class="sheet-head">
          <h2>设置</h2>
          <button type="button" class="icon" aria-label="关闭设置" onClick={close}>
            <Icon name="close" />
          </button>
        </div>
        <div class="sheet-body">
          {preview && identity && (
            <div class="card group">
              <div class="group-row">
                <span class="avatar" aria-hidden="true">
                  {identity.name?.[0] || '?'}
                </span>
                <div class="grow">
                  <b>{identity.name}</b>
                  <small>已登录贝报创作台</small>
                </div>
                <button type="button" class="small" onClick={actions.logout}>
                  <Icon name="logout" />
                  退出
                </button>
              </div>
            </div>
          )}
          <p class="section-label">快捷键</p>
          <div class="card group">
            <div class="group-row">
              <label class="grow" for="shortcut">
                打开面板
              </label>
              <ShortcutField id="shortcut" shortcut={panelShortcut} title="点击后按下新的快捷键" />
            </div>
            <div class="group-row">
              <label class="grow" for="screenshotShortcut">
                截图快捷键
              </label>
              <input ref={screenshotRef} id="screenshotShortcut" class="shortcut-field" readOnly />
            </div>
            {preview && (
              <div class="group-row">
                <label class="grow" for="markShortcut">
                  记轴<small>直播页任何时候都可用</small>
                </label>
                <ShortcutField id="markShortcut" shortcut={marks?.shortcut} title="点击后按下新的快捷键" />
              </div>
            )}
          </div>
          {editorKeys && (
            <>
              <p class="section-label">剪辑页快捷键</p>
              <div class="card group compact">
                {editorKeys.actions.map(action => (
                  <div class="group-row" key={action.id}>
                    <label class="grow" for={`editorKey-${action.id}`}>
                      {action.label}
                    </label>
                    <ShortcutField
                      id={`editorKey-${action.id}`}
                      shortcut={editorKeys.fields[action.id]}
                      title="点击后按下新的快捷键"
                    />
                  </div>
                ))}
              </div>
              <p class="section-label">剪辑页鼠标操作</p>
              <div class="card group compact">
                {MOUSE_HELP.map(([gesture, effect]) => (
                  <div class="group-row" key={gesture}>
                    <span class="grow">{gesture}</span>
                    <span class="hint">{effect}</span>
                  </div>
                ))}
              </div>
            </>
          )}
          {marks && (
            <>
              <p class="section-label">从轴生成选段</p>
              <div class="card group">
                <div class="group-row">
                  <span class="grow">入点提前</span>
                  <Stepper
                    label="入点提前"
                    value={marks.state.margins.value.before}
                    onChange={value => marks.actions.setMargin('before', value)}
                  />
                </div>
                <div class="group-row">
                  <span class="grow">出点延后</span>
                  <Stepper
                    label="出点延后"
                    value={marks.state.margins.value.after}
                    onChange={value => marks.actions.setMargin('after', value)}
                  />
                </div>
              </div>
            </>
          )}
        </div>
      </section>
    </div>
  );
}
