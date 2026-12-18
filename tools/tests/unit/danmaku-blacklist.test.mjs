import {test} from 'node:test';
import assert from 'node:assert/strict';
import {
  coerceDanmakuBlacklist,
  DanmakuBlacklist,
  DEFAULT_BLOCKED_KEYWORDS,
  DEFAULT_DANMAKU_BLACKLIST,
  loadDanmakuBlacklist,
  mergeDanmakuBlacklists,
  parseRemoteDanmakuBlacklist,
  REMOTE_BLACKLIST_URL,
} from '../../../src/danmaku/blacklist.js';
import {DanmakuLayout, visibleComment} from '../../../src/danmaku/layout.js';
import {createStreamingCompositor} from '../../../src/danmaku/streaming-compositor.js';
import {MEMBERS} from '../../../src/domain/records.js';

const comment = (text = '正常弹幕', extra = {}) => ({
  time: 0,
  order: 0,
  mode: 1,
  color: 0xffffff,
  uid: '10001',
  text,
  ...extra,
});

const sc = (text = '正常SC', extra = {}) =>
  comment(text, {
    kind: 'sc',
    price: 30,
    uid: '10002',
    face: 'https://i0.hdslb.com/bfs/face/normal.jpg',
    header_color: '#2A60B2',
    bg_color: '#EDF5FF',
    font_color: '#1D4886',
    ...extra,
  });

test('default blacklist blocks qubaobao series and red-envelope promotions for ordinary comments and SCs while exempting members', () => {
  for (const phrase of [
    '区宝宝日常',
    '喜欢主播加关注，点点红包抽礼物',
    '点点红包，关注主播抽礼物～',
    '老板大气！点点红包抽礼物',
  ]) {
    assert.ok(DEFAULT_BLOCKED_KEYWORDS.includes(phrase));
    assert.ok(DEFAULT_DANMAKU_BLACKLIST.keywords.includes(phrase.normalize('NFC').toLowerCase()));
  }

  for (const blocked of [
    comment('[区宝宝日常_点赞]'),
    comment('哈哈哈[区宝宝日常_捂脸]绝了', {mode: 1}),
    comment('[区宝宝日常]', {mode: 4}),
    comment('[区宝宝日常_汗]', {mode: 5}),
    comment('前缀 喜欢主播加关注，点点红包抽礼物 后缀'),
    comment('点点红包，关注主播抽礼物～'),
    comment('老板大气！点点红包抽礼物'),
    sc('发个[区宝宝日常_点赞]试试'),
    sc('老板大气！点点红包抽礼物'),
  ]) {
    assert.equal(visibleComment(blocked), false);
  }

  for (const allowed of [comment('[贝拉_开心]'), comment('今天红包手气不错'), sc('今天也要开心哦！')]) {
    assert.equal(visibleComment(allowed), true);
  }

  const strict = new DanmakuBlacklist({
    keywords: ['区宝宝日常', '敏感词'],
    uids: MEMBERS.map(member => String(member.uid)),
  });
  for (const member of MEMBERS) {
    const uid = String(member.uid);
    assert.equal(visibleComment(comment('[区宝宝日常_点赞]', {uid}), strict), true);
    assert.equal(visibleComment(comment('包含敏感词', {uid}), strict), true);
    assert.equal(visibleComment(comment('喜欢主播加关注，点点红包抽礼物', {uid}), strict), true);
    assert.equal(visibleComment(comment(' \u200b\ufeff', {uid}), strict), false);
    assert.equal(visibleComment(sc('成员SC命中敏感词', {uid}), strict), false);
  }
});

test('keyword and UID normalization, anonymous boundaries, and includeDefaults work consistently', () => {
  const merged = mergeDanmakuBlacklists(
    coerceDanmakuBlacklist({keywords: ['SpamWord', 'e\u0301moji'], uids: [987654, '3537115310721999']}),
    new DanmakuBlacklist({keywords: ['新增词'], uids: ['123456']}),
  );
  assert.equal(visibleComment(comment('前缀 SPAMWORD 后缀'), merged), false);
  assert.equal(visibleComment(comment('测试 émoji 匹配'), merged), false);
  assert.equal(visibleComment(comment('测试 e\u0301moji 匹配'), merged), false);
  assert.equal(visibleComment(comment('测试新增词'), merged), false);
  assert.equal(visibleComment(comment('[区宝宝日常_开心]'), merged), false);
  assert.equal(visibleComment(comment('普通文字', {uid: '123456'}), merged), false);
  assert.equal(visibleComment(comment('普通文字', {uid: 987654}), merged), false);
  assert.equal(visibleComment(comment('普通文字', {uid: '3537115310721999'}), merged), false);
  assert.equal(visibleComment(sc('付费刷屏', {uid: '987654'}), merged), false);

  assert.equal(visibleComment(comment('普通文字', {uid: null}), merged), true);
  assert.equal(visibleComment(comment('普通文字', {uid: '0'}), merged), true);
  assert.equal(visibleComment(comment('普通文字', {uid: 0}), merged), true);

  const customOnly = coerceDanmakuBlacklist({keywords: ['仅此词'], uids: ['42'], includeDefaults: false});
  assert.deepEqual(customOnly.keywords, ['仅此词']);
  assert.equal(visibleComment(comment('[区宝宝日常_点赞]'), customOnly), true);
  assert.equal(visibleComment(comment('喜欢主播加关注，点点红包抽礼物'), customOnly), true);
  assert.equal(visibleComment(comment('包含仅此词'), customOnly), false);
});

test('invalid blacklist payloads fail loudly instead of silently disabling rules', () => {
  for (const invalid of [
    0,
    '区宝宝日常',
    [],
    {keyword: ['区宝宝日常']},
    {keywords: '区宝宝日常'},
    {keywords: ['']},
    {keywords: ['   ']},
    {keywords: [123]},
    {uids: '12345'},
    {uids: [0]},
    {uids: ['0']},
    {uids: ['-1']},
    {uids: ['0123']},
    {uids: ['not-a-uid']},
    {uids: [true]},
    {uids: [Number.MAX_SAFE_INTEGER + 1]},
    {include_defaults: 'false'},
    {include_defaults: true, includeDefaults: false},
  ]) {
    assert.throws(() => coerceDanmakuBlacklist(invalid));
  }
});

test('layout and streaming prefetch skip blacklisted emotes and avatars while keeping member and allowed items', async () => {
  const blacklist = coerceDanmakuBlacklist({keywords: ['广告词'], uids: ['88888']});
  const bella = String(MEMBERS[0].uid);
  const events = [
    comment('[区宝宝日常_点赞]', {event_id: '1', order: 0, uid: '10001'}),
    comment('[blocked_uid_emote]', {event_id: '2', order: 1, uid: '88888'}),
    sc('[区宝宝日常_点赞]', {
      event_id: '3',
      order: 2,
      uid: '10003',
      face: 'https://i0.hdslb.com/bfs/face/blocked-kw.jpg',
    }),
    sc('正常文字', {event_id: '4', order: 3, uid: '88888', face: 'https://i0.hdslb.com/bfs/face/blocked-uid.jpg'}),
    sc('正常SC', {event_id: '5', order: 4, uid: '10004', face: 'https://i0.hdslb.com/bfs/face/allowed.jpg'}),
    comment('[区宝宝日常_点赞]', {event_id: '6', order: 5, uid: bella}),
    comment('[allowed_emote]', {event_id: '7', order: 6, uid: '10005'}),
  ];

  const l = new DanmakuLayout(events, {
    width: 1920,
    height: 1080,
    start: 0,
    blacklist,
    measure: () => ({width: 100, height: 48}),
  });
  assert.deepEqual(
    l.events.map(item => item.event_id),
    ['5', '6', '7'],
  );

  // Stub OffscreenCanvas in Node to verify streaming-compositor resource prefetch isolation.
  const previousOffscreen = globalThis.OffscreenCanvas;
  globalThis.OffscreenCanvas = class {
    constructor(width, height) {
      this.width = width;
      this.height = height;
    }
    getContext() {
      return {
        font: '',
        measureText: text => ({
          width: text.length * 20,
          actualBoundingBoxLeft: 0,
          actualBoundingBoxRight: text.length * 20,
          actualBoundingBoxAscent: 20,
          actualBoundingBoxDescent: 4,
        }),
        clearRect() {},
        save() {},
        restore() {},
        beginPath() {},
        rect() {},
        clip() {},
        drawImage() {},
        fillText() {},
        strokeText() {},
      };
    }
  };
  const requestedUrls = [];
  try {
    const compositor = await createStreamingCompositor(
      {room: 1},
      {
        reader: {
          read: async ({start}) => (start < 0 ? events : []),
          close: async () => {},
        },
        origin: 0,
        start: 0,
        sourceTime: time => time,
        width: 1920,
        height: 1080,
        blacklist,
        fetcher: async url => {
          requestedUrls.push(String(url));
          if (String(url).endsWith('/emotes/index.json'))
            return new Response(JSON.stringify({catalog: 'catalog.json'}));
          if (String(url).endsWith('/emotes/catalog.json'))
            return new Response(
              JSON.stringify({
                emotes: [
                  {name: '区宝宝日常_点赞', kind: 'emoji', file: 'qubaobao.webp', width: 64, height: 64},
                  {name: 'blocked_uid_emote', kind: 'emoji', file: 'blocked-uid.webp', width: 64, height: 64},
                  {name: 'allowed_emote', kind: 'emoji', file: 'allowed.webp', width: 64, height: 64},
                ],
              }),
            );
          return new Response('', {status: 404});
        },
      },
    );
    await new Promise(resolve => setTimeout(resolve, 20));
    await compositor.close();
  } finally {
    globalThis.OffscreenCanvas = previousOffscreen;
  }

  assert.equal(
    requestedUrls.some(url => url.includes('blocked-uid.webp')),
    false,
    'emote only referenced by blacklisted UID is never fetched',
  );
  assert.equal(
    requestedUrls.some(url => url.includes('qubaobao.webp')),
    true,
    'member comment keeps its emote even when the emote text matches the blacklist',
  );
  assert.equal(
    requestedUrls.some(url => url.includes('allowed.webp')),
    true,
  );
  assert.equal(
    requestedUrls.some(url => url.includes('blocked-kw.jpg')),
    false,
  );
  assert.equal(
    requestedUrls.some(url => url.includes('blocked-uid.jpg')),
    false,
  );
  assert.equal(
    requestedUrls.some(url => url.includes('allowed.jpg')),
    true,
  );
  assert.equal(
    requestedUrls.some(url => url.includes('3ccbfd77f000cf3154762b78694724cd9e6719e5.jpg')),
    true,
  );
});

test('remote blacklist supports UID arrays and objects, caches valid payloads, and falls back without failing', async () => {
  assert.equal(REMOTE_BLACKLIST_URL, 'https://data.bellaris.fans/daily-danmaku/danmaku-blacklist.json');
  const fromArray = parseRemoteDanmakuBlacklist(['178023145', '3493140579224117']);
  assert.deepEqual([...fromArray.uids].sort(), ['178023145', '3493140579224117']);
  assert.deepEqual(fromArray.keywords, []);

  const fromObject = parseRemoteDanmakuBlacklist({keywords: ['远端词'], uids: ['12345']});
  assert.deepEqual(fromObject.keywords, ['远端词']);
  assert.deepEqual([...fromObject.uids], ['12345']);

  let stored = null;
  const cache = {
    read: () => stored,
    write: value => {
      stored = value;
    },
  };

  const first = await loadDanmakuBlacklist({
    cache,
    local: {uids: ['999']},
    fetcher: async url => {
      assert.equal(url, REMOTE_BLACKLIST_URL);
      return new Response(JSON.stringify(['178023145', '3493140579224117']));
    },
  });
  assert.ok(first.uids.has('999'));
  assert.ok(first.uids.has('178023145'));
  assert.ok(first.uids.has('3493140579224117'));
  assert.ok(first.keywords.includes('区宝宝日常'));
  assert.equal(stored.url, REMOTE_BLACKLIST_URL);

  // Remote failure falls back to cached remote rules merged with local defaults.
  const fromCache = await loadDanmakuBlacklist({
    cache,
    fetcher: async () => new Response('', {status: 503}),
  });
  assert.ok(fromCache.uids.has('178023145'));
  assert.ok(fromCache.keywords.includes('区宝宝日常'));

  // Malformed remote payload without cache falls back to local/default blacklist without throwing.
  const withoutCache = await loadDanmakuBlacklist({
    fetcher: async () => new Response(JSON.stringify({emotes: []})),
  });
  assert.equal(withoutCache.uids.size, 0);
  assert.ok(withoutCache.keywords.includes('区宝宝日常'));

  // Caller cancellation still aborts promptly.
  const controller = new AbortController();
  controller.abort(new DOMException('Aborted', 'AbortError'));
  await assert.rejects(
    loadDanmakuBlacklist({
      signal: controller.signal,
      fetcher: async () => new Response('[]'),
    }),
    {name: 'AbortError'},
  );
});
