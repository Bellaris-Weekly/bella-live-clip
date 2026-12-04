import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {readDanmaku, createCommentReader} from '../../../src/danmaku/archive.js';
import {DanmakuLayout, visibleComment} from '../../../src/danmaku/layout.js';
import {
  scText,
  scrollSpeed,
  SC_WAIT,
  MEMBER_WAIT,
  commentPreroll,
  anchorOf,
  capsuleFace,
  measureCapsule,
  scMaxWidth,
} from '../../../src/danmaku/super-chat.js';
import {textTokens} from '../../../src/danmaku/emotes.js';
import {avatarUrl, createAvatarCache} from '../../../src/danmaku/avatars.js';

const event = (kind, time, order, width = 200) => ({
  kind,
  time,
  order,
  width,
  text: 'hello',
  mode: 1,
  color: 0xffffff,
  ...(kind === 'sc' ? {price: 30} : {}),
});
const layout = (events, start = 0, height = 1080) =>
  new DanmakuLayout(events, {
    width: 1920,
    height,
    start,
    measure: item => ({width: item.width, height: 48}),
  });

test('SC truncation counts graphemes, flattens newlines, and keeps emoji intact', () => {
  const emoji = '👨‍👩‍👧‍👦';
  assert.equal(scText('字'.repeat(39) + emoji + 'more'), '字'.repeat(39) + emoji + '…');
  assert.equal(scText('e\u0301'.repeat(40)), 'e\u0301'.repeat(40));
  assert.equal(scText('  a\nb  '), 'a b');
});

const BELLA = '672353429';
const kinds = [undefined, 'sc', 'member'];
const scrollingEvent = (kind, time, order, width) => ({
  ...event(kind === 'member' ? undefined : kind, time, order, width),
  ...(kind === 'member' ? {uid: BELLA} : {}),
});

test('ordinary comments, SCs and members share one speed at every content width and resolution', () => {
  for (const [width, height] of [
    [1920, 1080],
    [3840, 2160],
    [1280, 720],
    [1080, 1920],
  ]) {
    const expected = (width + (100 * height) / 1080) / 12;
    assert.equal(scrollSpeed(width, height), expected);
    for (const kind of kinds)
      for (const contentWidth of [0, 100, 1800]) {
        const l = new DanmakuLayout([scrollingEvent(kind, 0, 0, contentWidth)], {
          width,
          height,
          start: 0,
          measure: item => ({width: item.width, height: 48}),
        });
        l.advance(1);
        assert.equal(l.active.length, 1);
        assert.equal(l.active[0].speed, expected);
        assert.equal(l.x(l.active[0], 1), width - expected);
      }
  }
  assert.equal(scrollSpeed(1920, 1080), 505 / 3);
  assert.equal(scrollSpeed(3840, 2160), 1010 / 3);
});

test('short and long SCs move together and roll off according to their width', () => {
  const l = layout([event('sc', 0, 0, 100), event('sc', 0, 1, 1800)]);
  l.advance(1);
  assert.deepEqual(
    l.active.map(item => item.speed),
    [505 / 3, 505 / 3],
  );
  assert.equal(l.x(l.active[0], 1), l.x(l.active[1], 1));
  l.advance(13);
  assert.deepEqual(
    l.active.map(item => item.order),
    [1],
  );
  l.advance(25);
  assert.equal(l.active.length, 0);
});

test('all kinds can follow in the same lane as soon as the entry gap clears, regardless of follower width', () => {
  for (const first of kinds)
    for (const second of kinds)
      for (const [leadingWidth, followingWidth] of [
        [100, 1800],
        [1800, 100],
      ]) {
        const arrivalTick = Math.ceil(((leadingWidth + 50) / (505 / 3)) * 60),
          arrival = arrivalTick / 60;
        const l = layout([
          scrollingEvent(first, 0, 0, leadingWidth),
          scrollingEvent(second, arrival, 1, followingWidth),
        ]);
        // Exactly one lane, including for capsules; no alternative placement can hide a delay.
        l.measure = item => ({width: item.width, height: 120});
        l.advance(arrival);
        assert.equal(l.active.length, 2);
        const [a, b] = l.active;
        assert.equal(b.started, arrival, 'no pursuit delay after the entry gap clears');
        assert.equal(b.top, a.top);
        assert.equal(b.speed, a.speed);
        assert.equal(l.dropped, 0);
        assert.equal(l.waiting.length, 0);
        const gap = l.x(b, arrival) - l.x(a, arrival) - a.width;
        assert.ok(gap >= 50 && gap < 50 + a.speed / 60);
        for (let tick = arrivalTick; tick <= arrivalTick + 300; tick++) {
          const time = tick / 60;
          assert.equal(l.advance(time).length, 2);
          assert.ok(Math.abs(l.x(b, time) - l.x(a, time) - a.width - gap) < 1e-6);
        }
      }
});

test('entry spacing rejects gaps below the scaled boundary and accepts equality', () => {
  for (const [width, height] of [
    [1920, 1080],
    [3840, 2160],
    [1080, 1920],
  ]) {
    const l = new DanmakuLayout([], {width, height, start: 0, measure: () => assert.fail('not needed')});
    const gap = (50 * height) / 1080;
    const now = 12,
      x = width - now * scrollSpeed(width, height);
    for (const delta of [-0.01, 0, 0.01]) {
      const old = {mode: 1, started: 0, speed: scrollSpeed(width, height), width: width - x - gap - delta};
      assert.equal(l.conflicts(old, now), delta < 0);
    }
  }
});

test('SCs get queue priority, wait five seconds, and cannot block a smaller ordinary comment', () => {
  const l = layout([event(undefined, 0, 0), event('sc', 0, 1)], 0, 300);
  l.advance(0);
  assert.equal(l.active[0].kind, 'sc');
  const crowded = layout(
    Array.from({length: 12}, (_, i) => event('sc', 0, i, 1800)),
    0,
    300,
  );
  crowded.advance(2);
  assert.equal(crowded.dropped, 0);
  crowded.advance(SC_WAIT + 0.1);
  assert.ok(crowded.dropped > 0);
  const blocked = layout([event('sc', 0, 0), event(undefined, 0, 1)]);
  blocked.measure = item => ({width: item.width, height: item.kind === 'sc' ? 900 : 48});
  blocked.advance(0);
  assert.equal(blocked.active.length, 1);
  assert.equal(blocked.active[0].order, 1);
  assert.equal(visibleComment({...event('sc', 0, 0), text: '喜欢主播加关注，点点红包抽礼物'}), false);
  assert.equal(visibleComment({...event('sc', 0, 0), text: '正常醒目留言'}), true);
});

test('long SC survives a cut beyond ordinary preroll and matches uninterrupted layout', () => {
  const events = [event('sc', 0, 1, 1900)];
  const continuous = layout(events);
  continuous.advance(18);
  const seek = layout(events, 18 - commentPreroll(1920, 1080));
  seek.advance(18);
  assert.equal(seek.active.length, 1);
  assert.deepEqual(seek.active, continuous.active);
  const narrow = commentPreroll(1080, 1920);
  assert.ok(narrow > commentPreroll(1920, 1080), 'portrait geometry needs a larger bounded lookback');
});

test('lookback covers the longest SC or member capsule after the full member wait', () => {
  for (const [width, height, expected] of [
    [1920, 1080, 35],
    [3840, 2160, 35],
    [1080, 1920, 55],
  ]) {
    const lifetime = (width + scMaxWidth((40 * height) / 1080) + (50 * height) / 1080) / scrollSpeed(width, height);
    const preroll = commentPreroll(width, height);
    assert.equal(preroll, expected);
    assert.ok(preroll >= lifetime + MEMBER_WAIT + 1);
    assert.ok(preroll - 1 < lifetime + MEMBER_WAIT + 1, 'bounded to the next whole second');
  }
});

test('collector SC fields and receipt order reach the browser without merging equal text', async () => {
  const file = new Uint8Array(await readFile(new URL('../fixtures/super-chat.parquet', import.meta.url))).buffer;
  const rows = await readDanmaku(file);
  assert.equal(rows.length, 4);
  const paid = rows.filter(row => row.kind === 'sc');
  assert.equal(paid[0].price, 30);
  assert.equal(paid[0].mode, 1);
  assert.equal(paid[0].face, 'https://i0.hdslb.com/bfs/face/test.jpg');
  assert.equal(paid[1].face, null);
  const fetcher = async url =>
    new Response(
      url.endsWith('index.json')
        ? JSON.stringify({
            schemaVersion: 1,
            live: [{live_key: 'sc', part: 1, path: 'live-archive/v1/1/live/sc.parquet'}],
          })
        : file,
    );
  const reader = createCommentReader({room: 1, key: 'sc'}, {fetcher, waitForCoverage: false});
  const events = await reader.read({origin: 0, start: 90, end: 130});
  await reader.close();
  assert.deepEqual(
    events.map(event => event.event_id),
    ['test:1', 'test:2', 'test:3', 'test:4'],
  );
  assert.equal(events[0].text, events[2].text);
  assert.ok(rows.every(row => row.uid === null || typeof row.uid === 'string'));
});

test('member comments are capsules: matched by UID, first in the queue, always scrolling', () => {
  assert.equal(anchorOf({uid: BELLA, text: 'hi'}).name, '贝拉');
  assert.equal(anchorOf({uid: 672353429, text: 'hi'}).name, '贝拉');
  assert.equal(anchorOf({uid: '1', text: 'hi'}), undefined);
  assert.equal(anchorOf({kind: 'sc', uid: BELLA}), undefined, 'a member SC stays an SC');
  assert.ok(avatarUrl(capsuleFace({uid: BELLA})));
  const member = {...event(undefined, 0, 2), uid: BELLA, mode: 4};
  const l = layout([event(undefined, 0, 0), event('sc', 0, 1), member]);
  l.advance(0);
  // Placement order decides lanes: member first (top lane), then SC, then ordinary.
  assert.deepEqual(
    l.active.map(item => [item.order, item.top]),
    [
      [2, 12],
      [1, 61],
      [0, 110],
    ],
  );
  assert.equal(l.active[0].mode, 1);
  assert.deepEqual(
    l.active.map(item => item.speed),
    [505 / 3, 505 / 3, 505 / 3],
  );
  assert.equal(visibleComment({...member, text: '喜欢主播加关注，点点红包抽礼物'}), true);
  assert.equal(visibleComment({...member, text: '   \u200c\u200d'}), false);
});

test('member bands are always two lines tall and lay out text and emotes', () => {
  const ink = {font: '', measureText: text => ({width: text.length * 32})};
  const tall = {width: 72, height: 72},
    small = {width: 36, height: 36};
  const assets = new Map([
    ['[tall]', tall],
    ['[dog]', small],
  ]);
  const measure = text => measureCapsule({uid: BELLA, text}, ink, 40, 'sans-serif', {assets, tokens: textTokens});
  const plain = measure('晚安[dog]');
  const [band, emote] = plain.parts;
  // 72px two-line emote + 2 * 3px inset; the 88px avatar overhangs; 8px glow.
  assert.equal(band.band, 78);
  assert.equal(band.avatarSize, 88);
  assert.equal(plain.height, 104);
  assert.equal(measure('拜拜[tall]').height, 104, 'a two-line emote fits without growing');
  assert.equal(measure('晚安').height, 104);
  assert.deepEqual(
    band.text.map(run => [run.text, run.x]),
    [['晚安', 109]],
  );
  assert.equal(emote.asset, small);
  assert.equal(emote.x, 109 + 64);
  assert.ok(plain.width >= emote.x + 36);
  assert.equal(band.color, '#db7d74');
  assert.equal(measure('[missing]').parts[0].text[0].text, '[missing]', 'unknown emotes stay text');
  const sc = measureCapsule({kind: 'sc', price: 30, text: '[tall]', uid: BELLA}, ink, 40, 'sans-serif', {
    assets,
    tokens: textTokens,
  });
  assert.equal(sc.parts.length, 1, 'SC text never loads emotes');
  assert.equal(sc.height, 48);
});

test('SCs of at least ¥30 queue by amount; cheaper SCs queue like ordinary comments', () => {
  const sc = (time, order, price) => ({...event('sc', time, order), price});
  const l = layout([event(undefined, 0, 0), sc(0, 1, 2), sc(0, 2, 30), sc(0, 3, 1000), sc(0, 4, 100)], 0, 1400);
  l.advance(0);
  assert.deepEqual(
    l.active.map(item => item.order),
    [3, 4, 2, 0, 1],
  );
  // A blocked wide member band does not hold back SCs.
  const member = {...event(undefined, 0, 0), uid: BELLA};
  const blocked = layout([member, sc(0, 1, 30)]);
  blocked.measure = item => ({width: item.width, height: item.uid === BELLA ? 900 : 48});
  blocked.advance(0);
  assert.deepEqual(
    blocked.active.map(item => item.order),
    [1],
  );
  blocked.advance(SC_WAIT + 1);
  assert.equal(blocked.dropped, 0, 'members wait longer than SCs');
  blocked.advance(MEMBER_WAIT + 0.1);
  assert.equal(blocked.dropped, 1);
  // Cheap SCs wait as long as ordinary comments.
  const cheap = layout([sc(0, 0, 2), sc(0, 1, 30)], 0, 1400);
  cheap.measure = item => ({width: item.width, height: 900});
  cheap.advance(1.6);
  assert.equal(cheap.droppedSuperChats, 1);
  cheap.advance(SC_WAIT + 0.1);
  assert.equal(cheap.droppedSuperChats, 2);
});

test('avatar URLs allow only public Bilibili face thumbnails', () => {
  assert.equal(
    avatarUrl('http://i1.hdslb.com/bfs/face/test.jpg'),
    'https://i1.hdslb.com/bfs/face/test.jpg@192w_192h_1c.webp',
  );
  for (const kind of ['garb', 'baselabs']) assert.ok(avatarUrl(`https://i2.hdslb.com/bfs/${kind}/avatar.png`));
  for (const value of [
    '',
    'https://evil.test/bfs/face/a',
    'https://i0.hdslb.com.evil.test/bfs/face/a',
    'https://user:pass@i0.hdslb.com/bfs/face/a',
    'file:///bfs/face/a',
  ])
    assert.equal(avatarUrl(value), null);
});

test('avatar work is bounded, optional, cooled down on failure and released on close', async () => {
  const events = Array.from({length: 10}, (_, i) => ({kind: 'sc', face: `https://i0.hdslb.com/bfs/face/${i}.jpg`}));
  let active = 0,
    peak = 0,
    requests = 0;
  const cache = createAvatarCache({
    maxEntries: 5,
    fetcher: async (url, options) => {
      assert.equal(options.referrerPolicy, 'no-referrer');
      assert.equal(options.credentials, 'omit');
      requests++;
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setTimeout(resolve, 5));
      active--;
      return new Response('', {status: 404});
    },
  });
  cache.prefetch(events);
  assert.equal(requests, 3, 'starts bounded background work without awaiting network');
  await cache.settled();
  assert.equal(peak, 3);
  assert.equal(requests, 5);
  cache.prefetch(events.slice(0, 5));
  await cache.settled();
  assert.equal(requests, 5, 'failed faces do not retry every frame');
  assert.equal(cache.get(events[0].face), null);
  cache.close();
  cache.prefetch(events);
  assert.equal(requests, 5);
});

test('a member capsule appears at once, displacing ordinary comments but never another capsule', () => {
  const crowd = Array.from({length: 40}, (_, i) => ({...event(undefined, i * 0.01, i), width: 300}));
  const late = {...event(undefined, 0.5, 99), uid: BELLA};
  const l = layout([...crowd, late]);
  l.advance(0.49);
  const before = l.active.map(item => item.order);
  l.advance(0.5);
  const placed = l.active.find(item => item.order === 99);
  assert.ok(placed, 'placed in the same tick it arrived');
  assert.equal(placed.started, 0.5);
  const gone = before.filter(order => !l.active.some(item => item.order === order));
  assert.ok(gone.length > 0);
  assert.ok(l.dropped >= gone.length);
  const capsules = layout([
    {...event(undefined, 0, 0), uid: BELLA},
    {...event(undefined, 0.1, 1), uid: BELLA},
  ]);
  capsules.measure = item => ({width: item.width, height: 120});
  capsules.advance(0.1);
  assert.deepEqual(
    capsules.active.map(item => item.order),
    [0],
  );
});
