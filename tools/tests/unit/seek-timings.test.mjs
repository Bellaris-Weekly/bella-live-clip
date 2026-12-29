import test from 'node:test';
import assert from 'node:assert/strict';
import {createSeekTimings} from '../../../src/app/seek-timings.js';

const sample = (ms, extra = {}) => ({
  ms,
  distance: 5,
  intoFragment: 2.4,
  buffered: true,
  reattached: false,
  codec: 'avc1.640032',
  width: 1920,
  height: 1080,
  ...extra,
});

test('seek timings go out in batches of ten, or a minute after the first of a short run', async () => {
  const reports = [],
    timers = [];
  const timings = createSeekTimings({
    report: facts => reports.push(facts),
    capabilities: {decodingInfo: async () => ({powerEfficient: true})},
    cores: 8,
    schedule: fn => timers.push(fn),
    cancel() {},
  });
  timings.add(sample(900, {buffered: false, distance: -5}));
  timings.add(sample(300, {intoFragment: null, reattached: true}));
  for (let i = 0; i < 8; i++) timings.add(sample(500));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(timers.length, 1, 'one timer for the batch');
  assert.deepEqual(
    {...reports[0], samples: reports[0].samples.split(' ').slice(0, 3)},
    {
      count: 10,
      medianMs: 500,
      maxMs: 900,
      samples: ['900:-5.0:2.4:n', '300:5.0:-:r', '500:5.0:2.4:b'],
      codec: 'avc1.640032',
      size: '1920x1080',
      powerEfficient: true,
      cores: 8,
    },
  );
  timings.add(sample(700));
  timers.at(-1)();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reports[1].count, 1);
});
