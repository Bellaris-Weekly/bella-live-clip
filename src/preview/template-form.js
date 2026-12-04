import {computed, signal} from '@preact/signals';
import {beijingSchedule} from '../shared/format.js';
import {
  FLAG_FIELDS,
  ID_FIELDS,
  TEXT_FIELDS,
  assertResolved,
  draftFromTemplate,
  isCollection,
  liveValues,
  matchingTemplate,
  neededVariables,
  submissionFields,
  substitute,
  titleWithSong,
} from './templates.js';

export const ANTI_COLLISION = {preset_id: 'anti-collision', title: '✩‧₊˚✧'};
export const TEXT_LIMITS = {title: 80, desc: 2000, source: 200, dynamic: 233};

function draftState(draft) {
  return {
    texts: Object.fromEntries(TEXT_FIELDS.map(key => [key, draft[key] ?? ''])),
    ids: Object.fromEntries(Object.keys(ID_FIELDS).map(key => [key, draft[key] == null ? '' : String(draft[key])])),
    tid: draft.tid == null ? '' : String(draft.tid),
    copyright: draft.copyright == null ? '' : String(draft.copyright),
    scheduleAt: draft.scheduleAt || '',
    schedulePicked: null,
    scheduleOpen: false,
    flags: Object.fromEntries([...Object.keys(FLAG_FIELDS), 'isOnlySelf'].map(key => [key, Boolean(draft[key])])),
    tags: [...draft.tags],
    tagDraft: '',
    partTitle: '',
    partEdited: false,
    antiCollision: Boolean(draft.includeAntiCollision),
    bumperTitle: ANTI_COLLISION.title,
    staff: draft.staff ? JSON.stringify(draft.staff, null, 2) : '',
    desc_v2: draft.desc_v2 ? JSON.stringify(draft.desc_v2, null, 2) : '',
  };
}

const targetKey = item => (item?.id ? `submission:${item.id}` : item?.bvid ? `archive:${item.bvid}` : null);
const appendingOf = state => (/^\d+$/.test(state.target) ? state.collections[Number(state.target)] || null : null);
const partRawOf = state =>
  state.partEdited ? state.partTitle : isCollection(state.texts.title) ? state.song : state.texts.title;
const mergeTags = (tags, raw) => [...new Set([...tags, ...raw.split(/[,，\s]+/).filter(Boolean)])].slice(0, 12);

export function createTemplateForm() {
  let focusSeq = 0;
  const state = signal({
    templates: [],
    collections: [],
    showTarget: false,
    events: [],
    matchedIndex: -1,
    scheduleFailed: false,
    cosEnabled: true,
    templateId: '',
    target: 'new',
    song: '',
    live: 'custom',
    liveDate: '',
    liveTitle: '',
    clipper: '',
    advancedOpen: false,
    focusRequest: null,
    ...draftState(draftFromTemplate({})),
  });

  const patch = updates => {
    state.value = {...state.value, ...updates};
  };

  const view = computed(() => {
    const current = state.value;
    const appending = appendingOf(current);
    const liveVars = {
      ...liveValues(current.live === 'custom' ? null : current.events[Number(current.live)], {
        date: current.liveDate,
        title: current.liveTitle,
      }),
      clipper: current.clipper,
    };
    const partValue = partRawOf(current);
    const needs = neededVariables(
      ...TEXT_FIELDS.map(key => current.texts[key]),
      current.desc_v2,
      current.staff,
      ...current.tags,
      partValue,
      ...(current.antiCollision ? [current.bumperTitle] : []),
    );
    return {
      ...current,
      appending,
      liveVars,
      partValue,
      needs,
      showSong: Boolean(appending) || isCollection(current.texts.title),
    };
  });

  function applyTemplate(current, id) {
    const templateId = String(id ?? '');
    const template = current.templates.find(item => String(item.id) === templateId);
    const draft = draftFromTemplate(template?.payload);
    if (!template) draft.tid = null;
    // Only the newest matching record may supply a default, and only while still scheduled.
    // Published/cancelled history requires an explicit destination choice.
    const same = current.collections.findIndex(item => item.template === template?.name);
    const target =
      same < 0
        ? 'new'
        : current.collections[same].status === 'scheduled' && current.collections[same].owned
          ? String(same)
          : '';
    return {
      ...current,
      templateId,
      target,
      ...draftState(draft),
    };
  }

  return {
    state,
    view,
    selectTemplate(id) {
      state.value = applyTemplate(state.value, id);
    },
    setTarget: target => patch({target: String(target)}),
    setSong: song => patch({song}),
    setLive: live => patch({live: String(live)}),
    setLiveDate: liveDate => patch({liveDate}),
    setLiveTitle: liveTitle => patch({liveTitle}),
    setClipper: clipper => patch({clipper}),
    setText(key, value) {
      patch({texts: {...state.value.texts, [key]: value}});
    },
    setPartTitle: value => patch({partTitle: value, partEdited: true}),
    setBumperTitle: bumperTitle => patch({bumperTitle}),
    addBumper: () => patch({antiCollision: true, bumperTitle: ANTI_COLLISION.title}),
    removeBumper: () => patch({antiCollision: false}),
    setTagDraft: tagDraft => patch({tagDraft}),
    commitTags(raw = state.value.tagDraft) {
      const tags = mergeTags(state.value.tags, raw);
      patch({tags, tagDraft: ''});
      return tags;
    },
    removeTag(tag) {
      patch({tags: state.value.tags.filter(item => item !== tag)});
    },
    setSchedule: (scheduleAt, schedulePicked = null) => patch({scheduleAt, schedulePicked, scheduleOpen: false}),
    setScheduleOpen: scheduleOpen => patch({scheduleOpen}),
    closePopups() {
      if (state.value.scheduleOpen) patch({scheduleOpen: false});
    },
    setTid: tid => patch({tid}),
    setCopyright(value) {
      const current = state.value;
      const flags = value === '2' ? {...current.flags, no_reprint: false} : current.flags;
      patch({copyright: value, flags});
    },
    setFlag(key, checked) {
      patch({flags: {...state.value.flags, [key]: Boolean(checked)}});
    },
    setId(key, value) {
      patch({ids: {...state.value.ids, [key]: value}});
    },
    setRawField: (key, value) => patch({[key]: value}),
    setAdvancedOpen: advancedOpen => patch({advancedOpen: Boolean(advancedOpen)}),
    dispose() {
      this.closePopups();
    },
    // `existing`: this live's collection records, including unsent/cancelled ones, newest first.
    configure(items, schedule, name, preserve, {existing = [], song = '', recordStart = 0, cosEnabled = true} = {}) {
      const current = state.value;
      const chosen = targetKey(appendingOf(current));
      const priorTarget = current.target;
      const matched =
        matchingTemplate(
          items.filter(template => existing.some(item => item.template === template.name)),
          schedule.matched,
        ) ?? matchingTemplate(items, schedule.matched);
      if (preserve) {
        const kept = existing.findIndex(item => targetKey(item) === chosen);
        state.value = {
          ...current,
          templates: items,
          collections: existing,
          cosEnabled,
          scheduleFailed: Boolean(schedule.failed),
          scheduleOpen: false,
          target: kept >= 0 ? String(kept) : priorTarget === 'new' ? 'new' : '',
          showTarget: existing.length > 0 || priorTarget !== 'new',
        };
        return;
      }
      const events = [...schedule.recent];
      let matchedIndex = events.findIndex(
        event => event === schedule.matched || (event.uid && event.uid === schedule.matched?.uid),
      );
      if (schedule.matched && matchedIndex < 0) {
        matchedIndex = events.length;
        events.push(schedule.matched);
      }
      const base = {
        ...current,
        templates: items,
        collections: existing,
        showTarget: existing.length > 0,
        events,
        matchedIndex,
        scheduleFailed: Boolean(schedule.failed),
        cosEnabled,
        live: matchedIndex >= 0 ? String(matchedIndex) : events.length ? '0' : 'custom',
        liveDate: recordStart ? beijingSchedule(recordStart).slice(0, 10) : '',
        liveTitle: '',
        clipper: name || '',
        song,
        advancedOpen: false,
      };
      state.value = applyTemplate(base, matched ? String(matched.id) : '');
    },
    // What confirming sends: one song appended to an existing collection, or a new archive.
    fields() {
      if (state.value.tagDraft) this.commitTags();
      const current = view.value;
      const song = current.song.trim();
      if (!current.target) throw new Error('请明确选择投稿目标；历史稿件不会自动选中');
      const target = current.appending;
      if (target) {
        if (!['scheduled', 'submitted'].includes(target.status))
          throw new Error('目标稿件已取消或暂不可追加，请在创作台恢复定时，或明确选择其他目标');
        if (target.status === 'scheduled' && !target.id) throw new Error('定时稿编号缺失，请刷新投稿记录');
        if (target.status === 'scheduled' && !target.owned)
          throw new Error('只能追加到自己的待定时稿，请明确选择其他目标');
        if (target.status === 'submitted' && !target.bvid) throw new Error('目标稿件尚无 BV 号，请刷新投稿记录');
        if (!song) throw new Error('请填写歌名');
        const live = current.liveVars;
        return {
          append:
            target.status === 'scheduled'
              ? {mid: target.mid, submissionId: target.id}
              : {mid: target.mid, bvid: target.bvid},
          title: song,
          template_variables: {
            live: live.live,
            live_date: live.live_date,
            live_title: live.live_title,
            clipper: live.clipper,
          },
        };
      }
      const draft = {
        ...current.texts,
        scheduleAt: current.scheduleAt,
        ...current.flags,
        tid: current.tid ? Number(current.tid) : null,
        copyright: current.copyright ? Number(current.copyright) : null,
        ...Object.fromEntries(
          Object.keys(ID_FIELDS).map(key => [key, current.ids[key] ? Number(current.ids[key]) : null]),
        ),
        tags: [...current.tags],
      };
      for (const key of ['staff', 'desc_v2']) {
        if (!current[key].trim()) continue;
        try {
          const rows = JSON.parse(current[key]);
          if (!Array.isArray(rows) || rows.some(row => !row || typeof row !== 'object' || Array.isArray(row)))
            throw new Error();
          draft[key] = draftFromTemplate({[key]: rows})[key];
        } catch {
          throw new Error(`${key === 'staff' ? '合作成员' : '简介片段'}需要有效的 JSON 数组`);
        }
      }
      if (isCollection(draft.title)) {
        if (!song) throw new Error('请填写歌名');
        draft.title = titleWithSong(draft.title, song);
      }
      const live = current.liveVars;
      let fields;
      try {
        fields = submissionFields(draft, live);
      } catch (error) {
        patch({advancedOpen: true});
        throw error;
      }
      const template = current.templates.find(item => String(item.id) === current.templateId);
      const parts = [
        {title: substitute(current.partValue, live).trim()},
        ...(current.antiCollision ? [{...ANTI_COLLISION, title: substitute(current.bumperTitle, live).trim()}] : []),
      ];
      for (const [index, part] of parts.entries()) {
        assertResolved(part.title);
        if (!part.title || [...part.title].length > 80) {
          patch({focusRequest: {key: index ? 'bumper-title' : 'part-title', seq: ++focusSeq}});
          throw new Error(`P${index + 1} 标题必填，最多 80 字`);
        }
      }
      return {
        ...fields,
        origin: {live: live.live, clipper: live.clipper, template_name: template?.name ?? '无模板'},
        parts,
      };
    },
  };
}
