import {useId, useLayoutEffect, useRef, useState} from 'preact/hooks';
import {
  beijingSchedule,
  calendarDays,
  padTime,
  parseSchedule,
  scheduleLabel,
  shiftMonth,
  videoTimePresets,
} from '../preview/schedule.js';
import {TEXT_LIMITS} from '../preview/template-form.js';
import {editTemplate, rawSelection, shownPosition, templateView} from '../preview/template-text.js';
import {FLAG_FIELDS, ID_FIELDS, liveValue} from '../preview/templates.js';
import {clamp} from '../shared/math.js';
import {Icon} from './icon.jsx';

const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日'];
const COLLECTION_STATES = {
  scheduled: '待定时',
  cancelled: '已取消，需先恢复定时',
  submitting: '正在投稿',
  failed: '投稿失败',
};

const selectionOf = element => ({
  start: element.selectionStart ?? 0,
  end: element.selectionEnd ?? 0,
  direction: element.selectionDirection ?? 'none',
});

export function TemplateField({
  as: Tag = 'input',
  value = '',
  values = {},
  maxLength = 2000,
  onChange = () => {},
  inputRef,
  onKeyDown,
  ...props
}) {
  const ref = useRef(null);
  const [cursor, setCursor] = useState(null);
  const tracker = useRef({before: undefined, composing: null, view: templateView('', {})});

  const view = tracker.current.composing ? tracker.current.view : templateView(value, values, cursor);
  if (!tracker.current.composing) tracker.current.view = view;

  useLayoutEffect(() => {
    const element = ref.current;
    if (!element || tracker.current.composing) return;
    if (element.value !== view.text) element.value = view.text;
    if (cursor && element.getRootNode().activeElement === element) {
      const start = shownPosition(view, cursor.start),
        end = shownPosition(view, cursor.end);
      if (element.selectionStart !== start || element.selectionEnd !== end)
        element.setSelectionRange(start, end, cursor.direction);
    }
  });

  function commit(base, text, after, prior) {
    const element = ref.current;
    if (!element || text === base.text) return;
    const change = editTemplate(base, text, after, prior);
    if (change.raw.length > maxLength && change.raw.length > value.length) {
      element.value = tracker.current.view.text;
      return;
    }
    const nextView = templateView(change.raw, values, change.selection);
    tracker.current.view = nextView;
    if (element.value !== nextView.text) element.value = nextView.text;
    if (element.getRootNode().activeElement === element) {
      const start = shownPosition(nextView, change.selection.start),
        end = shownPosition(nextView, change.selection.end);
      if (element.selectionStart !== start || element.selectionEnd !== end)
        element.setSelectionRange(start, end, change.selection.direction);
    }
    setCursor(change.selection);
    onChange(change.raw);
  }

  function syncSelection() {
    queueMicrotask(() => {
      const element = ref.current;
      if (
        !element ||
        tracker.current.composing ||
        element.getRootNode().activeElement !== element ||
        element.value !== tracker.current.view.text
      )
        return;
      const next = rawSelection(tracker.current.view, selectionOf(element));
      setCursor(prev => (prev?.start === next.start && prev?.end === next.end ? prev : next));
    });
  }

  return (
    <Tag
      {...props}
      ref={node => {
        ref.current = node;
        if (inputRef) inputRef.current = node;
      }}
      onBeforeInput={event => {
        tracker.current.before = selectionOf(event.currentTarget);
      }}
      onInput={event => {
        if (tracker.current.composing || event.isComposing) return;
        commit(
          tracker.current.view,
          event.currentTarget.value,
          selectionOf(event.currentTarget),
          tracker.current.before,
        );
        tracker.current.before = undefined;
      }}
      onCompositionStart={event => {
        tracker.current.composing = {view: tracker.current.view, before: selectionOf(event.currentTarget)};
      }}
      onCompositionEnd={event => {
        const composition = tracker.current.composing;
        tracker.current.composing = null;
        if (composition)
          commit(composition.view, event.currentTarget.value, selectionOf(event.currentTarget), composition.before);
        tracker.current.before = undefined;
      }}
      onSelect={syncSelection}
      onKeyUp={syncSelection}
      onMouseUp={syncSelection}
      onFocus={syncSelection}
      onBlur={() => {
        tracker.current.before = undefined;
        setCursor(null);
      }}
      onKeyDown={onKeyDown}
    />
  );
}

export function TagInput({tags, draft, disabled = false, onDraft, onCommit, onRemove}) {
  const [editing, setEditing] = useState(false);
  const inputRef = useRef(null),
    addRef = useRef(null),
    focusAddRef = useRef(false);
  const full = tags.length >= 12;

  useLayoutEffect(() => {
    if (editing && !full) inputRef.current?.focus();
    else if (focusAddRef.current) {
      focusAddRef.current = false;
      addRef.current?.focus();
    }
  }, [editing, full, tags.length]);

  function finish(keepEditing = false, raw = draft) {
    const next = onCommit(raw);
    if (!keepEditing || next.length >= 12) setEditing(false);
  }

  function close(focusAdd = false) {
    focusAddRef.current = focusAdd;
    onDraft('');
    setEditing(false);
  }

  return (
    <div class="tags" data-tag-editor="">
      <div class="tag-list" data-tag-list="">
        {tags.map(tag => (
          <span key={tag} class="tag-chip">
            {tag}
            <button
              type="button"
              disabled={disabled}
              aria-label={`删除标签 ${tag}`}
              onClick={() => {
                focusAddRef.current = true;
                onRemove(tag);
              }}
            >
              ×
            </button>
          </span>
        ))}
      </div>
      <input
        ref={inputRef}
        data-tags=""
        aria-label="新标签"
        placeholder="输入标签"
        disabled={disabled}
        hidden={!editing || full}
        value={draft}
        onInput={event => onDraft(event.currentTarget.value)}
        onBlur={event => finish(false, event.currentTarget.value)}
        onKeyDown={event => {
          if (event.isComposing || event.keyCode === 229) return;
          if (['Enter', ',', '，'].includes(event.key)) {
            event.preventDefault();
            finish(true, event.currentTarget.value);
          } else if (event.key === 'Escape') {
            event.preventDefault();
            close(true);
          }
        }}
      />
      <button
        ref={addRef}
        type="button"
        class="tag-add"
        aria-label="添加标签"
        title={full ? '最多 12 个标签' : '添加标签'}
        disabled={disabled || full}
        hidden={editing && !full}
        onClick={() => setEditing(true)}
      >
        <Icon name="plus" />
      </button>
    </div>
  );
}

export function SchedulePicker({value, picked, open, disabled = false, onOpenChange, onChange}) {
  const popupId = `clip-schedule-${useId()}`;
  const hostRef = useRef(null),
    triggerRef = useRef(null),
    popupRef = useRef(null),
    hourRef = useRef(null),
    minuteRef = useRef(null),
    focusDayRef = useRef(null);
  const [draft, setDraft] = useState('');
  const [month, setMonth] = useState('');
  const [, setTick] = useState(0);

  const now = () => Date.now() / 1000;
  const allowed = time => time !== null && time > now() && time <= now() + 15 * 86400;
  const dayAllowed = day =>
    parseSchedule(`${day}T23:59:59`) > now() && day <= beijingSchedule(now() + 15 * 86400).slice(0, 10);

  function close(focusTrigger = false) {
    onOpenChange(false);
    if (focusTrigger) queueMicrotask(() => triggerRef.current?.focus());
  }

  function toggleOpen() {
    if (open) {
      close();
      return;
    }
    const initial = allowed(parseSchedule(value)) ? value : beijingSchedule(Math.ceil((now() + 60) / 60) * 60);
    setDraft(initial);
    setMonth(initial.slice(0, 7));
    onOpenChange(true);
  }

  useLayoutEffect(() => {
    const popup = popupRef.current,
      trigger = triggerRef.current,
      host = hostRef.current;
    if (!popup) return;
    if (!open) {
      popup.hidePopover?.();
      return;
    }
    popup.showPopover?.();
    const place = event => {
      if (event?.type === 'scroll' && popup.contains(event.target)) return;
      const rect = trigger.getBoundingClientRect(),
        width = Math.min(344, innerWidth - 24);
      popup.style.width = `${width}px`;
      const height = Math.min(popup.offsetHeight || 420, innerHeight - 24);
      const top = innerHeight - rect.bottom - 12 >= height ? rect.bottom + 6 : Math.max(12, rect.top - height - 6);
      Object.assign(popup.style, {
        left: `${clamp(rect.left, 12, innerWidth - width - 12)}px`,
        top: `${top}px`,
        maxHeight: `${innerHeight - top - 12}px`,
      });
    };
    place();
    popup.focus();
    const outside = event => {
      const path = event.composedPath();
      if (!path.includes(host) && !path.includes(popup)) close();
    };
    const scrollRoot = host.getRootNode();
    document.addEventListener('pointerdown', outside);
    window.addEventListener('resize', place);
    scrollRoot.addEventListener('scroll', place, true);
    const timer = setInterval(() => setTick(count => count + 1), 30000);
    return () => {
      popup.hidePopover?.();
      document.removeEventListener('pointerdown', outside);
      window.removeEventListener('resize', place);
      scrollRoot.removeEventListener('scroll', place, true);
      clearInterval(timer);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (!focusDayRef.current || !popupRef.current) return;
    const target = focusDayRef.current;
    focusDayRef.current = null;
    popupRef.current.querySelector(`[data-day="${target}"]`)?.focus();
  });

  const currentNow = now();
  const today = beijingSchedule(currentNow).slice(0, 10);
  const activeMonth = month || today.slice(0, 7);
  const day = draft.slice(0, 10);
  const clock = draft.split('T')[1] || '00:00';
  const [hourText = '00', minuteText = '00'] = clock.split(':');
  const invalid = open && !allowed(parseSchedule(draft));
  const days = open ? calendarDays(activeMonth) : [];
  const presets = videoTimePresets(currentNow);

  function selectDay(target) {
    focusDayRef.current = target;
    setDraft(`${target}T${clock}`);
    setMonth(target.slice(0, 7));
  }

  function apply(candidate = draft) {
    if (!allowed(parseSchedule(candidate))) {
      setTick(count => count + 1);
      return;
    }
    onChange(candidate, null);
    close(true);
  }

  function normalizeClock() {
    const nextHour = padTime(clamp(Number(hourText) || 0, 0, 23));
    const nextMinute = padTime(clamp(Number(minuteText) || 0, 0, 59));
    setDraft(`${day}T${nextHour}:${nextMinute}`);
  }

  return (
    <div ref={hostRef} class="schedule-picker" data-schedule-picker="" data-schedule-value={value}>
      <div class="schedule-trigger-row">
        <button
          ref={triggerRef}
          type="button"
          class={`schedule-trigger${value ? ' has-value' : ''}`}
          disabled={disabled}
          aria-label="定时投稿"
          aria-haspopup="dialog"
          aria-expanded={String(open)}
          aria-controls={popupId}
          onClick={toggleOpen}
        >
          <Icon name="calendar" />
          <span>{scheduleLabel(value)}</span>
          <Icon name="down" />
        </button>
        <button
          type="button"
          class="icon small"
          data-schedule-clear=""
          aria-label="清除定时"
          title="清除"
          disabled={disabled}
          hidden={!value}
          onClick={() => {
            onChange('', null);
            close(true);
          }}
        >
          <Icon name="close" />
        </button>
      </div>
      <div class="schedule-presets" role="group" aria-label="快捷时间">
        {presets.map(preset => (
          <button
            key={preset.label}
            type="button"
            class="small"
            data-preset={preset.label}
            disabled={disabled}
            aria-pressed={String(picked?.value === value && picked?.label === preset.label)}
            onClick={() => {
              const latest = videoTimePresets().find(item => item.label === preset.label) ?? preset;
              onChange(latest.value, latest);
            }}
          >
            {preset.label}
          </button>
        ))}
      </div>
      <div
        ref={popupRef}
        id={popupId}
        popover="manual"
        class="schedule-popover"
        role="dialog"
        aria-label="选择投稿时间"
        tabIndex={-1}
        hidden={!open}
        onKeyDown={event => {
          event.stopPropagation();
          if (event.key === 'Escape') {
            event.preventDefault();
            close(true);
          } else if (
            event.key === 'Enter' &&
            (event.target === hourRef.current || event.target === minuteRef.current)
          ) {
            event.preventDefault();
            apply(`${day}T${hourRef.current.value}:${minuteRef.current.value}`);
          }
        }}
        onFocusOut={event => {
          if (event.relatedTarget && !popupRef.current?.contains(event.relatedTarget)) close();
        }}
      >
        <header class="schedule-month">
          <button
            type="button"
            class="icon small"
            data-schedule-prev=""
            aria-label="上个月"
            disabled={shiftMonth(activeMonth, -1) < today.slice(0, 7)}
            onClick={() => setMonth(shiftMonth(activeMonth, -1))}
          >
            <Icon name="chevron" />
          </button>
          <strong>
            {Number(activeMonth.slice(0, 4))}年{Number(activeMonth.slice(5))}月
          </strong>
          <button
            type="button"
            class="icon small"
            data-schedule-next=""
            aria-label="下个月"
            disabled={shiftMonth(activeMonth, 1) > beijingSchedule(currentNow + 15 * 86400).slice(0, 7)}
            onClick={() => setMonth(shiftMonth(activeMonth, 1))}
          >
            <Icon name="chevron" />
          </button>
        </header>
        <table class="schedule-calendar">
          <thead>
            <tr>
              {WEEKDAYS.map(label => (
                <th key={label} scope="col">
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {open &&
              Array.from({length: 6}, (_, row) => (
                <tr key={row}>
                  {days.slice(row * 7, row * 7 + 7).map(date => (
                    <td key={date}>
                      <button
                        type="button"
                        data-day={date}
                        class={date.slice(0, 7) !== activeMonth ? 'is-other-month' : undefined}
                        disabled={!dayAllowed(date)}
                        aria-label={`${Number(date.slice(0, 4))}年${Number(date.slice(5, 7))}月${Number(date.slice(8))}日`}
                        aria-pressed={String(date === day)}
                        aria-current={date === today ? 'date' : undefined}
                        onClick={() => selectDay(date)}
                        onKeyDown={event => {
                          const offset = {ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7}[event.key];
                          if (!offset) return;
                          event.preventDefault();
                          const target = beijingSchedule(parseSchedule(`${date}T12:00`) + offset * 86400).slice(0, 10);
                          if (dayAllowed(target)) selectDay(target);
                        }}
                      >
                        {Number(date.slice(8))}
                      </button>
                    </td>
                  ))}
                </tr>
              ))}
          </tbody>
        </table>
        <div class="schedule-clock">
          <span>北京时间</span>
          <div>
            <input
              ref={hourRef}
              type="text"
              inputMode="numeric"
              maxLength={2}
              aria-label="小时"
              value={hourText}
              onFocus={event => event.currentTarget.select()}
              onInput={event => setDraft(`${day}T${event.currentTarget.value}:${minuteText}`)}
              onBlur={normalizeClock}
            />{' '}
            <b>:</b>
            <input
              ref={minuteRef}
              type="text"
              inputMode="numeric"
              maxLength={2}
              aria-label="分钟"
              value={minuteText}
              onFocus={event => event.currentTarget.select()}
              onInput={event => setDraft(`${day}T${hourText}:${event.currentTarget.value}`)}
              onBlur={normalizeClock}
            />
          </div>
        </div>
        <p class="inline-error" data-schedule-error="" hidden={!invalid}>
          请选择未来 15 天内的时间
        </p>
        <footer class="schedule-actions">
          <button
            type="button"
            class="link"
            data-schedule-cancel=""
            onClick={() => {
              onChange('', null);
              close(true);
            }}
          >
            取消定时
          </button>
          <button type="button" class="primary small" data-schedule-apply="" disabled={invalid} onClick={() => apply()}>
            确定
          </button>
        </footer>
      </div>
    </div>
  );
}

const blurOnEnter = event => {
  if (event.key === 'Enter' && !event.isComposing) {
    event.preventDefault();
    event.currentTarget.blur();
  }
};

export function TemplateForm({form, disabled = false}) {
  const current = form.view.value;
  const archiveDisabled = disabled || Boolean(current.appending);
  const partTitleRef = useRef(null),
    bumperTitleRef = useRef(null);

  useLayoutEffect(() => {
    if (!current.focusRequest) return;
    const target = current.focusRequest.key === 'bumper-title' ? bumperTitleRef.current : partTitleRef.current;
    target?.focus();
  }, [current.focusRequest?.seq]);

  const titleCount = [...templateView(current.texts.title, current.liveVars).text].length;
  const sourcePreview =
    current.copyright === '2' ? templateView(current.texts.source, current.liveVars).text.trim() : '';
  const descField = (
    <TemplateField
      as="textarea"
      data-desc=""
      rows={3}
      disabled={archiveDisabled}
      value={current.texts.desc}
      values={current.liveVars}
      maxLength={TEXT_LIMITS.desc}
      onChange={value => form.setText('desc', value)}
    />
  );

  return (
    <div id="composeForm" class="form-fields">
      <div class="field" data-target-label="" hidden={!current.showTarget}>
        <label>投到</label>
        <select
          data-target=""
          disabled={disabled}
          value={current.target}
          onChange={event => form.setTarget(event.currentTarget.value)}
        >
          <option value="" selected={current.target === ''}>
            请选择投稿目标
          </option>
          <option value="new" selected={current.target === 'new'}>
            新稿件
          </option>
          {current.collections.map((item, index) => {
            const stateLabel = COLLECTION_STATES[item.status] || `已投稿 ${item.bvid || ''}`;
            const optionValue = String(index);
            return (
              <option key={item.id || item.bvid || index} value={optionValue} selected={current.target === optionValue}>
                {`追加到《${item.title}》（${stateLabel}）`}
              </option>
            );
          })}
        </select>
      </div>
      <div class="field" data-song-label="" hidden={!current.showSong}>
        <label>
          歌名<span class="counter">填进标题的『』，也是分P标题</span>
        </label>
        <input
          data-song=""
          disabled={disabled}
          value={current.song}
          onInput={event => form.setSong(event.currentTarget.value)}
        />
      </div>
      <div data-archive="" class="form-fields" hidden={Boolean(current.appending)}>
        <div class="field">
          <label>投稿模板</label>
          <select
            data-template=""
            disabled={archiveDisabled}
            value={current.templateId}
            onChange={event => form.selectTemplate(event.currentTarget.value)}
          >
            <option value="" selected={current.templateId === ''}>
              不使用模板
            </option>
            {current.templates.map(template => {
              const optionValue = String(template.id);
              return (
                <option key={template.id} value={optionValue} selected={current.templateId === optionValue}>
                  {template.name}
                </option>
              );
            })}
          </select>
        </div>
        <div class="field">
          <label>
            标题<span class="counter" data-title-count="">{`${titleCount}/80`}</span>
          </label>
          <TemplateField
            data-title=""
            required
            disabled={archiveDisabled}
            value={current.texts.title}
            values={current.liveVars}
            maxLength={TEXT_LIMITS.title}
            onChange={value => form.setText('title', value)}
          />
        </div>
        <div class="field">
          <label>
            标签<span class="counter" data-tag-count="">{`${current.tags.length}/12`}</span>
          </label>
          <TagInput
            tags={current.tags}
            draft={current.tagDraft}
            disabled={archiveDisabled}
            onDraft={form.setTagDraft}
            onCommit={form.commitTags}
            onRemove={form.removeTag}
          />
        </div>
        <div class="field">
          <label>简介</label>
          {sourcePreview ? (
            <div class="desc-box">
              <div class="desc-source-preview" data-desc-source-preview="" aria-label="转载来源首行预览">
                {sourcePreview}
              </div>
              {descField}
            </div>
          ) : (
            descField
          )}
        </div>
        <div class="field" data-live-label="" hidden={!current.needs.live}>
          <label>直播</label>
          <select
            data-live=""
            disabled={archiveDisabled}
            value={current.live}
            onChange={event => form.setLive(event.currentTarget.value)}
          >
            {current.events.map((event, index) => {
              const optionValue = String(index);
              return (
                <option key={event.uid || index} value={optionValue} selected={current.live === optionValue}>
                  {`${liveValue(event)}${index === current.matchedIndex ? '（当前录像）' : ''}`}
                </option>
              );
            })}
            <option value="custom" selected={current.live === 'custom'}>
              自行输入
            </option>
          </select>
          <p class="hint" data-schedule-note="">
            {current.scheduleFailed ? '部分日程读取失败，可自行输入直播信息或重新打开投稿。' : ''}
          </p>
          <div class="field-row" data-live-custom-label="" hidden={current.live !== 'custom'}>
            <div class="field" data-live-date-label="" hidden={!current.needs.date}>
              <label>直播日期</label>
              <input
                type="date"
                data-live-date=""
                disabled={archiveDisabled}
                value={current.liveDate}
                onInput={event => form.setLiveDate(event.currentTarget.value)}
              />
            </div>
            <div class="field" data-live-title-label="" hidden={!current.needs.title}>
              <label>直播名</label>
              <input
                data-live-title=""
                placeholder="填写直播标题"
                disabled={archiveDisabled}
                value={current.liveTitle}
                onInput={event => form.setLiveTitle(event.currentTarget.value)}
              />
            </div>
          </div>
        </div>
        <div class="field" data-clipper-label="" hidden={!current.needs.clipper}>
          <label>君の名は</label>
          <input
            data-clipper=""
            disabled={archiveDisabled}
            value={current.clipper}
            onInput={event => form.setClipper(event.currentTarget.value)}
          />
        </div>
        <div class="field compose-parts" aria-label="视频分 P">
          <div class="label">
            视频<span class="counter" data-part-count="">{`共 ${current.antiCollision ? 2 : 1}P`}</span>
          </div>
          <div class="compose-part">
            <span class="mono">P1</span>
            <TemplateField
              inputRef={partTitleRef}
              data-part-title=""
              aria-label="P1 标题"
              maxLength={80}
              disabled={archiveDisabled}
              value={current.partValue}
              values={current.liveVars}
              onChange={form.setPartTitle}
              onKeyDown={blurOnEnter}
            />
          </div>
          <div class="compose-part" data-bumper-row="" hidden={!current.antiCollision}>
            <span class="mono">P2</span>
            <div class="field">
              <TemplateField
                inputRef={bumperTitleRef}
                data-bumper-title=""
                aria-label="P2 标题"
                maxLength={80}
                disabled={archiveDisabled}
                value={current.bumperTitle}
                values={current.liveVars}
                onChange={form.setBumperTitle}
                onKeyDown={blurOnEnter}
              />
              <span class="hint">防撞分片 · 投稿时上传</span>
            </div>
            <button
              type="button"
              class="icon small"
              data-remove-bumper=""
              aria-label="移除防撞"
              title="移除防撞"
              disabled={archiveDisabled}
              onClick={form.removeBumper}
            >
              <Icon name="trash" />
            </button>
          </div>
          <button
            type="button"
            class="tonal small"
            data-add-bumper=""
            disabled={archiveDisabled}
            hidden={current.antiCollision || !current.cosEnabled}
            onClick={form.addBumper}
          >
            添加防撞
          </button>
        </div>
        <div class="field">
          <label>定时投稿</label>
          <SchedulePicker
            value={current.scheduleAt}
            picked={current.schedulePicked}
            open={current.scheduleOpen}
            disabled={archiveDisabled}
            onOpenChange={form.setScheduleOpen}
            onChange={form.setSchedule}
          />
        </div>
        <details
          class="advanced"
          open={current.advancedOpen}
          onToggle={event => form.setAdvancedOpen(event.currentTarget.open)}
        >
          <summary>更多投稿设置</summary>
          <div class="adv-body">
            <div class="field-row">
              <div class="field">
                <label>分区 ID</label>
                <input
                  data-tid=""
                  type="number"
                  min={1}
                  max={65535}
                  disabled={archiveDisabled}
                  value={current.tid}
                  onInput={event => form.setTid(event.currentTarget.value)}
                />
              </div>
              <div class="field">
                <label>稿件类型</label>
                <select
                  data-copyright=""
                  disabled={archiveDisabled}
                  value={current.copyright}
                  onChange={event => form.setCopyright(event.currentTarget.value)}
                >
                  <option value="" selected={current.copyright === ''}>
                    请选择
                  </option>
                  <option value="1" selected={current.copyright === '1'}>
                    自制
                  </option>
                  <option value="2" selected={current.copyright === '2'}>
                    转载
                  </option>
                </select>
              </div>
            </div>
            <div class="field">
              <label>转载来源</label>
              <TemplateField
                data-source=""
                disabled={archiveDisabled}
                value={current.texts.source}
                values={current.liveVars}
                maxLength={TEXT_LIMITS.source}
                onChange={value => form.setText('source', value)}
              />
            </div>
            <div class="field">
              <label>同步动态</label>
              <TemplateField
                as="textarea"
                data-dynamic=""
                rows={2}
                disabled={archiveDisabled}
                value={current.texts.dynamic}
                values={current.liveVars}
                maxLength={TEXT_LIMITS.dynamic}
                onChange={value => form.setText('dynamic', value)}
              />
            </div>
            <div class="switches">
              {Object.entries(FLAG_FIELDS).map(([key, label]) => (
                <label key={key} class="switch">
                  <input
                    {...{[`data-${key}`]: ''}}
                    type="checkbox"
                    role="switch"
                    disabled={archiveDisabled}
                    checked={current.flags[key]}
                    onChange={event => form.setFlag(key, event.currentTarget.checked)}
                  />
                  {label}
                </label>
              ))}
              <label class="switch">
                <input
                  data-isOnlySelf=""
                  type="checkbox"
                  role="switch"
                  disabled={archiveDisabled}
                  checked={current.flags.isOnlySelf}
                  onChange={event => form.setFlag('isOnlySelf', event.currentTarget.checked)}
                />
                仅自己可见
              </label>
            </div>
            <div class="field-row">
              {Object.entries(ID_FIELDS).map(([key, label]) => (
                <div key={key} class="field">
                  <label>{label}</label>
                  <input
                    {...{[`data-${key}`]: ''}}
                    type="number"
                    min={1}
                    disabled={archiveDisabled}
                    value={current.ids[key]}
                    onInput={event => form.setId(key, event.currentTarget.value)}
                  />
                </div>
              ))}
            </div>
            <div class="field">
              <label>合作成员（JSON：mid、title）</label>
              <textarea
                data-staff=""
                rows={2}
                disabled={archiveDisabled}
                value={current.staff}
                onInput={event => form.setRawField('staff', event.currentTarget.value)}
              />
            </div>
            <div class="field">
              <label>简介片段 / @ 用户（JSON：type_id、raw_text、biz_id）</label>
              <textarea
                data-desc_v2=""
                rows={2}
                disabled={archiveDisabled}
                value={current.desc_v2}
                onInput={event => form.setRawField('desc_v2', event.currentTarget.value)}
              />
            </div>
          </div>
        </details>
      </div>
    </div>
  );
}
