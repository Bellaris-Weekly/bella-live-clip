import {publicUrl, readJson} from './archive.js';

export const DEFAULT_BLOCKED_KEYWORDS = Object.freeze([
  '区宝宝日常',
  '喜欢主播加关注，点点红包抽礼物',
  '点点红包，关注主播抽礼物～',
  '老板大气！点点红包抽礼物',
]);
export const REMOTE_BLACKLIST_URL = publicUrl('danmaku-blacklist.json', 'daily-danmaku/');
const REMOTE_BLACKLIST_LIMIT = 1024 * 1024;
const REMOTE_BLACKLIST_TIMEOUT = 5000;
const BLACKLIST_KEYS = new Set(['keywords', 'uids', 'include_defaults', 'includeDefaults']);

function normalizeKeyword(value) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('弹幕黑名单关键词必须是非空字符串。');
  return value.normalize('NFC').toLowerCase();
}

function normalizeUid(value) {
  if (typeof value === 'boolean' || (typeof value !== 'string' && typeof value !== 'number'))
    throw new Error('弹幕黑名单 UID 必须是正整数或数字字符串。');
  if (typeof value === 'number' && !Number.isSafeInteger(value))
    throw new Error('弹幕黑名单 UID 超出安全整数范围，请使用数字字符串。');
  const text = String(value);
  if (!/^[1-9]\d*$/.test(text)) throw new Error('弹幕黑名单 UID 必须是不带前导零的正整数。');
  return text;
}

function normalizeSequence(value, label) {
  if (Array.isArray(value) || value instanceof Set) return [...value];
  throw new Error(`弹幕黑名单 ${label} 必须是数组。`);
}

function parseBlacklistObject(raw, label = 'danmaku_blacklist') {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${label} 必须是 JSON 对象。`);
  for (const key of Object.keys(raw)) if (!BLACKLIST_KEYS.has(key)) throw new Error(`${label} 包含未知字段：${key}`);
  if ('include_defaults' in raw && 'includeDefaults' in raw && raw.include_defaults !== raw.includeDefaults)
    throw new Error(`${label} 的默认规则开关冲突。`);
  const includeDefaults = raw.includeDefaults ?? raw.include_defaults;
  if (includeDefaults !== undefined && typeof includeDefaults !== 'boolean')
    throw new Error(`${label}.include_defaults 必须是布尔值。`);
  const keywords = normalizeSequence(raw.keywords ?? [], 'keywords').map(normalizeKeyword);
  const uids = normalizeSequence(raw.uids ?? [], 'uids').map(normalizeUid);
  return {keywords, uids, includeDefaults};
}

export class DanmakuBlacklist {
  constructor({keywords = [], uids = []} = {}) {
    this.keywords = Object.freeze([...new Set(normalizeSequence(keywords, 'keywords').map(normalizeKeyword))].sort());
    this.uids = new Set(normalizeSequence(uids, 'uids').map(normalizeUid));
    Object.freeze(this);
  }

  get empty() {
    return !this.keywords.length && !this.uids.size;
  }

  matches(event) {
    if (this.empty || !event) return false;
    if (this.uids.size) {
      const {uid} = event;
      if (uid != null && typeof uid !== 'boolean' && this.uids.has(String(uid).trim())) return true;
    }
    if (this.keywords.length && typeof event.text === 'string') {
      const folded = event.text.normalize('NFC').toLowerCase();
      if (this.keywords.some(keyword => folded.includes(keyword))) return true;
    }
    return false;
  }

  toJSON() {
    return {keywords: [...this.keywords], uids: [...this.uids].sort()};
  }
}

export const DEFAULT_DANMAKU_BLACKLIST = new DanmakuBlacklist({keywords: DEFAULT_BLOCKED_KEYWORDS});
export const EMPTY_DANMAKU_BLACKLIST = new DanmakuBlacklist();

export function coerceDanmakuBlacklist(value) {
  if (value == null) return DEFAULT_DANMAKU_BLACKLIST;
  if (value instanceof DanmakuBlacklist) return value;
  const {keywords, uids, includeDefaults = true} = parseBlacklistObject(value);
  return new DanmakuBlacklist({
    keywords: includeDefaults ? [...DEFAULT_BLOCKED_KEYWORDS, ...keywords] : keywords,
    uids,
  });
}

export function mergeDanmakuBlacklists(...blacklists) {
  const keywords = [],
    uids = [];
  for (const item of blacklists) {
    if (!item) continue;
    const list = item instanceof DanmakuBlacklist ? item : coerceDanmakuBlacklist(item);
    keywords.push(...list.keywords);
    uids.push(...list.uids);
  }
  return new DanmakuBlacklist({keywords, uids});
}

export function parseRemoteDanmakuBlacklist(raw) {
  if (Array.isArray(raw)) return new DanmakuBlacklist({uids: raw.map(normalizeUid)});
  const {keywords, uids} = parseBlacklistObject(raw, 'remote_danmaku_blacklist');
  return new DanmakuBlacklist({keywords, uids});
}

function readCachedBlacklist(cache, url) {
  if (!cache?.read) return null;
  try {
    const raw = cache.read();
    const payload = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) || payload.url !== url) return null;
    return parseRemoteDanmakuBlacklist({keywords: payload.keywords ?? [], uids: payload.uids ?? []});
  } catch {
    return null;
  }
}

export async function loadDanmakuBlacklist({
  signal,
  fetcher = fetch,
  cache = null,
  local = null,
  url = REMOTE_BLACKLIST_URL,
  timeout = REMOTE_BLACKLIST_TIMEOUT,
} = {}) {
  signal?.throwIfAborted();
  const base = coerceDanmakuBlacklist(local);
  const timeoutSignal = AbortSignal.timeout(timeout);
  const readSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  try {
    const raw = await readJson(url, {
      signal: readSignal,
      fetcher,
      limit: REMOTE_BLACKLIST_LIMIT,
      operation: 'blacklistFetch',
    });
    const remote = parseRemoteDanmakuBlacklist(raw);
    try {
      cache?.write?.({url, ...remote.toJSON()});
    } catch {
      // Cache persistence is best-effort and must never fail playback or export.
    }
    return mergeDanmakuBlacklists(base, remote);
  } catch {
    signal?.throwIfAborted();
    const cached = readCachedBlacklist(cache, url);
    return cached ? mergeDanmakuBlacklists(base, cached) : base;
  }
}
