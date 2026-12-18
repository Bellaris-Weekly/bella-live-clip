import {test} from 'node:test';
import assert from 'node:assert/strict';
import {raceAbort, sleep} from '../../../src/shared/abortable-wait.js';
import {createLimiter} from '../../../src/shared/concurrent.js';
import {deferred} from '../../../src/shared/deferred.js';
import {beijingDotDate, beijingMonth, beijingSchedule, parseBeijingWallTime} from '../../../src/shared/format.js';
import {createLruCache} from '../../../src/shared/lru-cache.js';
import {
  isHttpsMediaUrl,
  isUploadNodeUrl,
  normalizeHdslbImageUrl,
  normalizeMediaUrl,
  parseSafeUrl,
} from '../../../src/shared/url.js';
import {gmFetch, parseBiliJson} from '../../../src/services/gm-request.js';

test('sleep and raceAbort enforce synchronous abort checks, immediate cancellation and listener cleanup', async t => {
  const preAborted = new AbortController();
  const reason = new Error('stopped');
  preAborted.abort(reason);
  assert.throws(
    () => sleep(100, preAborted.signal),
    error => error === reason,
  );

  let abortedSync = 0;
  await assert.rejects(
    raceAbort(new Promise(() => {}), preAborted.signal, () => abortedSync++),
    error => error === reason,
  );
  assert.equal(abortedSync, 1);

  const live = new AbortController();
  const add = t.mock.method(live.signal, 'addEventListener');
  const remove = t.mock.method(live.signal, 'removeEventListener');
  await sleep(1, live.signal);
  assert.equal(await raceAbort(Promise.resolve('ok'), live.signal), 'ok');
  assert.equal(add.mock.callCount(), 2);
  assert.equal(remove.mock.callCount(), 2);

  const inFlight = new AbortController();
  let callbackRan = false;
  const waiting = raceAbort(new Promise(() => {}), inFlight.signal, () => {
    callbackRan = true;
  });
  inFlight.abort(reason);
  assert.equal(callbackRan, true, 'onAbort runs synchronously during abort dispatch');
  await assert.rejects(waiting, error => error === reason);
});

test('createLimiter avoids static-lane head-of-line blocking and clears queued work', async () => {
  const limiter = createLimiter(2);
  const slow = deferred();
  const fast = deferred();
  const order = [];

  const first = limiter.run(async () => {
    order.push('start-0');
    await slow.promise;
    return 0;
  });
  const second = limiter.run(async () => {
    order.push('start-1');
    await fast.promise;
    return 1;
  });
  const third = limiter.run(async () => {
    order.push('start-2');
    return 2;
  });

  // Active slots start synchronously up to concurrency.
  assert.deepEqual(order, ['start-0', 'start-1']);
  assert.equal(limiter.pending, 3);

  // Even while slot 0 stays blocked on slow, slot 1 finishing immediately admits task 2.
  fast.resolve();
  assert.equal(await second, 1);
  assert.equal(await third, 2);
  assert.deepEqual(order, ['start-0', 'start-1', 'start-2']);

  const fourth = limiter.run(() => slow.promise);
  const fifth = limiter.run(() => 'never');
  const clearReason = new Error('cleared');
  limiter.clear(clearReason);
  await assert.rejects(fifth, error => error === clearReason);

  slow.resolve('done');
  assert.equal(await first, 0);
  assert.equal(await fourth, 'done');
  assert.equal(limiter.pending, 0);
});

test('createLruCache enforces dual entry/byte caps, respects canEvict and notifies onEvict', () => {
  const evicted = [];
  const pinned = new Set(['a']);
  const cache = createLruCache({
    maxEntries: 3,
    maxBytes: 100,
    canEvict: key => !pinned.has(key),
    onEvict: (key, value, bytes) => evicted.push([key, value, bytes]),
  });

  cache.set('a', 'alpha', 40);
  cache.set('b', 'beta', 30);
  cache.set('c', 'gamma', 30);
  assert.equal(cache.bytes, 100);

  // Peek does not refresh 'b'; get refreshes 'b' so 'c' becomes oldest evictable.
  assert.equal(cache.peek('b'), 'beta');
  assert.equal(cache.get('b'), 'beta');
  cache.set('d', 'delta', 20);
  assert.deepEqual(evicted, [['c', 'gamma', 30]]);
  assert.equal(cache.has('a'), true, 'pinned entry is skipped');
  assert.equal(cache.bytes, 90);

  // Growing an existing entry via resize evicts oldest evictable entries to stay under maxBytes.
  cache.resize('d', 45);
  assert.deepEqual(evicted.at(-1), ['b', 'beta', 30]);
  assert.equal(cache.bytes, 85);

  cache.clear(true);
  assert.equal(cache.size, 0);
  assert.equal(cache.bytes, 0);
  assert.equal(evicted.length, 4);
});

test('URL helpers reject ports, credentials and lookalike domains while preserving signed paths', () => {
  const signed = 'http://upos-sz-mirrorcos.bilivideo.com/upgcxcode/12/34/clip.m4s?e=1&uipk=5&upsig=abcDEF_123';
  assert.equal(
    normalizeMediaUrl(signed),
    'https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/12/34/clip.m4s?e=1&uipk=5&upsig=abcDEF_123',
  );
  assert.equal(isHttpsMediaUrl(normalizeMediaUrl(signed)), true);
  assert.equal(isHttpsMediaUrl(signed), false);

  for (const invalid of [
    'https://upos-sz.bilivideo.com:8443/clip.m4s',
    'https://user:pass@upos-sz.bilivideo.com/clip.m4s',
    'ftp://i0.hdslb.com/bfs/face/a.jpg',
    '',
    null,
  ]) {
    assert.equal(parseSafeUrl(invalid), null);
    assert.equal(normalizeMediaUrl(invalid), null);
    assert.equal(isHttpsMediaUrl(invalid), false);
    assert.equal(isUploadNodeUrl(invalid), false);
  }
  const lookalike = 'https://bilivideo.com.attacker.example/clip.m4s';
  assert.ok(parseSafeUrl(lookalike));
  assert.equal(normalizeMediaUrl(lookalike), null);
  assert.equal(isHttpsMediaUrl(lookalike), false);
  assert.equal(isUploadNodeUrl(lookalike), false);

  assert.equal(normalizeHdslbImageUrl('//i0.hdslb.com/bfs/live/cover.jpg'), 'https://i0.hdslb.com/bfs/live/cover.jpg');
  assert.equal(
    normalizeHdslbImageUrl('http://i0.hdslb.com/bfs/videoshot/a.jpg', {httpsOnly: true}),
    null,
    'httpsOnly rejects plain HTTP storyboard sheets',
  );
  assert.equal(isUploadNodeUrl('https://upos-cs-upcdnbda2.bilivideo.com/clip'), true);
  assert.equal(isUploadNodeUrl('https://bilivideo.com/clip'), false);
});

test('Beijing time helpers round-trip valid wall times and reject impossible calendar dates', () => {
  const ts = parseBeijingWallTime('2026-12-31 23:45:12');
  assert.equal(ts, Date.parse('2026-12-31T23:45:12+08:00') / 1000);
  assert.equal(beijingSchedule(ts, true), '2026-12-31T23:45:12');
  assert.equal(beijingSchedule(ts), '2026-12-31T23:45');
  assert.equal(beijingMonth(ts), '2026-12');
  assert.equal(beijingDotDate(ts), '2026.12.31');

  for (const invalid of ['2026-02-30 12:00:00', '2026-13-01T00:00', '2026-06-05T24:00', 'not-a-date']) {
    assert.equal(parseBeijingWallTime(invalid), null);
  }
});

test('gmFetch settles once on timeout or caller abort and parseBiliJson preserves code and diagnostics', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  let aborted = 0;
  let captured;
  const timeoutErr = new Error('timed out');
  const pending = gmFetch(
    options => {
      captured = options;
      return {
        abort() {
          aborted++;
          options.onabort?.();
        },
      };
    },
    {url: 'https://api.bilibili.com/x', timeout: 5000, onTimeout: () => timeoutErr},
  );
  t.mock.timers.tick(5000);
  captured.onload?.({status: 200, responseText: '{}'});
  await assert.rejects(pending, error => error === timeoutErr);
  assert.equal(aborted, 1);

  assert.throws(
    () => parseBiliJson('<html>bad gateway</html>'),
    error => error.diagnostic?.operation === 'parseJson',
  );
  assert.throws(
    () => parseBiliJson(JSON.stringify({code: -404, message: '啥都木有'}), {label: '视频接口'}),
    error => error.code === -404 && /视频接口返回 -404/.test(error.message),
  );
  assert.deepEqual(
    parseBiliJson(JSON.stringify({code: -101, data: {wbi_img: {img_url: 'a', sub_url: 'b'}}}), {
      allowGuest: result => Boolean(result.data?.wbi_img),
    }),
    {wbi_img: {img_url: 'a', sub_url: 'b'}},
  );
});

test('gmFetch idleTimeout renews while bytes arrive and aborts when progress stalls', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  let captured,
    aborted = 0;
  const deltas = [];
  const steady = gmFetch(
    options => {
      captured = options;
      return {abort() {}};
    },
    {
      url: 'https://x.bilivideo.com/part',
      timeout: 5000,
      idleTimeout: 1000,
      onProgress: delta => deltas.push(delta),
    },
  );
  t.mock.timers.tick(800);
  captured.onprogress?.({loaded: 100});
  t.mock.timers.tick(800);
  captured.onprogress?.({loaded: 250});
  t.mock.timers.tick(800);
  captured.onload?.({status: 200, responseText: 'ok'});
  assert.equal((await steady).responseText, 'ok');
  assert.deepEqual(deltas, [100, 150]);

  const timeoutErr = new Error('stalled');
  const stalled = gmFetch(
    options => {
      captured = options;
      return {
        abort() {
          aborted++;
        },
      };
    },
    {url: 'https://x.bilivideo.com/part', timeout: 5000, idleTimeout: 1000, onTimeout: () => timeoutErr},
  );
  t.mock.timers.tick(600);
  captured.onprogress?.({loaded: 50});
  t.mock.timers.tick(1000);
  await assert.rejects(stalled, error => error === timeoutErr);
  assert.equal(aborted, 1);
});
