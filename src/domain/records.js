import {parseBeijingWallTime} from '../shared/format.js';
import {normalizeHdslbImageUrl} from '../shared/url.js';

// Faces render on members' own danmaku; old CDN files stay valid after changes.
export const MEMBERS = Object.freeze([
  {
    id: 'bella',
    name: '贝拉',
    uid: 672353429,
    room: 22632424,
    color: '#db7d74',
    face: 'https://i2.hdslb.com/bfs/face/3ccbfd77f000cf3154762b78694724cd9e6719e5.jpg',
  },
  {
    id: 'diana',
    name: '嘉然',
    uid: 672328094,
    room: 22637261,
    color: '#e799b0',
    face: 'https://i2.hdslb.com/bfs/face/9ea3dfdcf336f9dee7f763d9f9b0a0b427bb0fa9.jpg',
  },
  {
    id: 'eileen',
    name: '乃琳',
    uid: 672342685,
    room: 22625027,
    color: '#576690',
    darkColor: '#93a5d8',
    face: 'https://i1.hdslb.com/bfs/face/d7dac0d2c7a42b1ef9b018c2186092f5cd650a97.jpg',
  },
  {
    id: 'xinyi',
    name: '心宜',
    uid: '3537115310721181',
    room: 30849777,
    color: '#c93773',
    darkColor: '#ec76a7',
    face: 'https://i1.hdslb.com/bfs/face/994a4c66de1803e0a9e2fb3f72e0e5adaf84e486.jpg',
  },
  {
    id: 'sinuo',
    name: '思诺',
    uid: '3537115310721781',
    room: 30858592,
    color: '#7252c0',
    darkColor: '#ab91ee',
    face: 'https://i1.hdslb.com/bfs/face/2e1b50dcc480c6f34f8eb183edf34a8a458006d8.jpg',
  },
]);

export const EXPORT_MODES = Object.freeze({precise: '原画', danmaku: '弹幕'});

// Only these members' streams are in the published schedule.
export const SCHEDULE_MEMBERS = MEMBERS.filter(member => ['bella', 'diana', 'eileen'].includes(member.id));
export const hasSchedule = room => SCHEDULE_MEMBERS.some(member => member.room === Number(room));

// A poster is decoration: anything but a platform image is simply not shown.
const imageUrl = value => normalizeHdslbImageUrl(value);

export function recordFromReplay(item, member) {
  if (typeof item.live_key !== 'string') throw new Error('场次编号格式异常，请刷新场次列表。');
  return {
    key: item.live_key,
    title: item.live_info.title,
    start: item.start_time,
    end: item.end_time,
    live: false,
    uid: member.uid,
    member: member.name,
    room: item.room_id,
    poster: imageUrl(item.live_info.cover),
  };
}

export function roomFromHtml(html) {
  // Parse only the JSON assignment in a script element, never execute page code.
  const script = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)]
    .map(match => match[1])
    .find(text => /^\s*window\.__NEPTUNE_IS_MY_WAIFU__\s*=/.test(text));
  if (!script) throw new Error('未找到直播场次信息，请刷新直播间后重试。');
  const raw = script
    .replace(/^\s*window\.__NEPTUNE_IS_MY_WAIFU__\s*=\s*/, '')
    .trim()
    .replace(/;\s*$/, '');
  const info = JSON.parse(raw).roomInfoRes;
  if (info?.code !== 0 || !info.data?.room_info) throw new Error('直播间暂未返回场次信息。');
  return info.data.room_info;
}

export function roomFromBaseInfo(data, room) {
  const info = data?.by_room_ids?.[room];
  if (!info || ![0, 1, 2].includes(info.live_status)) {
    throw new Error('直播间暂未返回场次信息。');
  }
  if (info.live_status !== 1) return info;
  // This endpoint returns Beijing wall time, without a timezone suffix.
  const start =
    typeof info.live_time === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(info.live_time)
      ? parseBeijingWallTime(info.live_time)
      : null;
  if (!start) {
    throw new Error('直播开播时间不可用，请稍后重新检查。');
  }
  return {...info, live_start_time: start};
}

export function recordFromRoom(info, member, now = Date.now() / 1000) {
  if (info.live_status !== 1) throw new Error('当前没有直播。可以切换到历史回放，选择已结束的场次。');
  if (typeof info.live_id_str !== 'string' || !/^\d+$/.test(info.live_id_str) || !/[1-9]/.test(info.live_id_str)) {
    throw new Error('直播场次编号不可用，请刷新直播间。');
  }
  if (
    !Number.isFinite(info.live_start_time) ||
    info.live_start_time <= 0 ||
    !Number.isSafeInteger(Number(info.uid)) ||
    Number(info.uid) <= 0 ||
    !Number.isSafeInteger(Number(info.room_id)) ||
    Number(info.room_id) <= 0
  ) {
    throw new Error('直播场次信息不完整，请重新检查。');
  }
  return {
    key: info.live_id_str,
    title: info.title,
    start: info.live_start_time,
    end: Math.floor(now),
    live: true,
    uid: info.uid,
    member: member.name,
    room: info.room_id,
    poster: imageUrl(info.keyframe) || imageUrl(info.cover),
  };
}

export function recordSpan(record, now = Date.now() / 1000) {
  return Math.max(0, (record.live ? Math.floor(now) : record.end) - record.start);
}

export function roomIdFromUrl(value) {
  const url = new URL(value);
  if (url.hostname !== 'live.bilibili.com') return null;
  const match = url.pathname.match(/^\/(?:blanc\/)?(\d+)(?:\/|$)/);
  return match ? Number(match[1]) : null;
}
