import {raceAbort} from '../shared/abortable-wait.js';
import {deferred} from '../shared/deferred.js';
import {locateSegment, parsePlaylist} from './playlist.js';

const CONCURRENCY = 3;

// One instance belongs to one loaded recording. Refreshing creates a new instance.
export class RecordingPlan {
  constructor(api, streams, signal, clocks = new Map()) {
    this.api = api;
    this.streams = streams;
    this.signal = signal;
    this.clocks = clocks;
    this.pending = null;
    this.parts = new Map();
    this.queue = [];
    this.active = 0;
  }

  async readPart(index) {
    this.signal?.throwIfAborted();
    const stream = this.streams[index];
    const response = await this.api.request(stream.stream, {signal: this.signal});
    this.signal?.throwIfAborted();
    const parsed = parsePlaylist(response.data, response.url);
    return parsed.groups.map(group => ({
      ...group,
      start: stream.start_time + group.offset,
      streamEnd: stream.end_time,
      streamIndex: index,
      part: stream,
      firstSegment: parsed.groups[0]?.segments[0],
      firstMap: parsed.groups[0]?.map,
    }));
  }

  pump() {
    while (this.active < CONCURRENCY && this.queue.length) {
      const task = this.queue.shift();
      task.started = true;
      this.active++;
      void this.readPart(task.index)
        .then(task.resolve, error => {
          this.parts.delete(task.index);
          task.reject(error);
        })
        .finally(() => {
          this.active--;
          this.pump();
        });
    }
  }

  part(index, priority) {
    if (!Number.isInteger(index) || !this.streams[index]) throw new Error('无法读取对应的录像分段。');
    let task = this.parts.get(index);
    if (!task) {
      task = {...deferred(), index, started: false};
      this.parts.set(index, task);
      this.queue.push(task);
    }
    if (priority && !task.started) {
      this.queue.splice(this.queue.indexOf(task), 1);
      this.queue.unshift(task);
    }
    this.pump();
    return task.promise;
  }

  wait(pending, callerSignal) {
    const signal =
      callerSignal && this.signal && callerSignal !== this.signal
        ? AbortSignal.any([callerSignal, this.signal])
        : (callerSignal ?? this.signal);
    // Cancel this caller's wait without canceling another consumer's shared read.
    return raceAbort(pending, signal);
  }

  async loadPart(index, signal) {
    this.signal?.throwIfAborted();
    signal?.throwIfAborted();
    return this.wait(this.part(index, true), signal);
  }

  async load(signal) {
    this.signal?.throwIfAborted();
    signal?.throwIfAborted();
    this.pending ??= Promise.all(this.streams.map((_, index) => this.part(index, false)))
      .then(groups => groups.flat())
      .catch(error => {
        this.pending = null;
        throw error;
      });
    return this.wait(this.pending, signal);
  }

  async locate(recordStart, time, signal) {
    const at = recordStart + time;
    const index = this.streams.findIndex(part => at >= part.start_time && at < part.end_time);
    return index < 0 ? null : locateSegment(await this.loadPart(index, signal), at);
  }

  async partClock(partOrIndex, signal, metrics) {
    this.signal?.throwIfAborted();
    signal?.throwIfAborted();
    const index =
      typeof partOrIndex === 'number'
        ? partOrIndex
        : this.streams.findIndex(item => item.start_time === partOrIndex.start_time);
    if (index < 0 || !this.streams[index]) throw new Error('无法读取对应的录像分段。');
    const key = this.streams[index].start_time;
    let pending = this.clocks.get(key);
    if (!pending) {
      pending = (async () => {
        const finishPlaylist = metrics?.start('playlistLoad');
        let groups;
        try {
          groups = await this.loadPart(index);
        } finally {
          finishPlaylist?.();
        }
        const group = groups[0];
        if (!group) throw new Error('无法读取弹幕预览对应的录像分段。');
        const finishProbe = metrics?.start('originProbe');
        try {
          const {probeGroupClock} = await import('./mp4-index.js');
          return await probeGroupClock(
            group,
            async segment =>
              new Uint8Array(
                (await this.api.request(segment.url, {type: 'arraybuffer', range: segment.range, signal: this.signal}))
                  .data,
              ),
            this.signal,
          );
        } finally {
          finishProbe?.();
        }
      })().catch(error => {
        if (this.clocks.get(key) === pending) this.clocks.delete(key);
        throw error;
      });
      this.clocks.set(key, pending);
    }
    return this.wait(pending, signal);
  }

  async loadClocks(signal) {
    await this.load(signal);
    return Promise.all(
      this.streams.map(async (part, index) => ({
        ...part,
        ...(await this.partClock(index, signal)),
        index,
      })),
    );
  }
}
