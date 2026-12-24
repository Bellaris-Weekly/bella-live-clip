import assert from 'node:assert/strict';
import {setMaxListeners} from 'node:events';
import {config as fixtureConfig, frame as fixtureFrame} from './synthetic-frame.mjs';

export const decoderConfig = {
  ...fixtureConfig,
  description: new Uint8Array(Buffer.from(fixtureConfig.description, 'base64')),
};
export const frameBytes = new Uint8Array(Buffer.from(fixtureFrame, 'base64'));

function globalMock(t, key, value) {
  const original = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, {configurable: true, value});
  t.after(() =>
    original ? Object.defineProperty(globalThis, key, original) : Reflect.deleteProperty(globalThis, key),
  );
}

// Mock WebCodecs encoder: emits chunks in batches of three unless `hold` is set.
export function webCodecs(t, {supported = () => true, onEncode = () => {}, hold = false} = {}) {
  const probes = [],
    configured = [],
    encoders = [],
    frames = [];
  class Frame {
    constructor(data, options) {
      Object.assign(this, options);
      this.closed = false;
      frames.push(this);
    }
    close() {
      this.closed = true;
    }
  }
  // Built by the mock encoder from a frame, or by callers from a standard init.
  class Chunk {
    constructor(frame, key) {
      this.timestamp = frame.timestamp;
      this.duration = frame.duration;
      this.type = frame.type ?? (key ? 'key' : 'delta');
      this.byteLength = frameBytes.length;
    }
    copyTo(bytes) {
      bytes.set(frameBytes);
    }
  }
  class Encoder extends EventTarget {
    static async isConfigSupported(config) {
      probes.push({...config});
      return {supported: supported(config), config};
    }
    constructor(callbacks) {
      super();
      // Every in-flight add() waits on one dequeue listener.
      setMaxListeners(Infinity, this);
      this.callbacks = callbacks;
      this.state = 'unconfigured';
      this.queue = [];
      this.encodeQueueSize = 0;
      this.emitted = 0;
      this.maxQueue = 0;
      encoders.push(this);
    }
    configure(config) {
      configured.push({...config});
      this.state = 'configured';
    }
    encode(frame, options) {
      assert.equal(frame.closed, false);
      this.queue.push(new Chunk(frame, options?.keyFrame));
      this.encodeQueueSize++;
      this.maxQueue = Math.max(this.maxQueue, this.encodeQueueSize);
      onEncode(this);
      if (!hold && this.queue.length >= 3) queueMicrotask(() => this.drain());
    }
    drain() {
      if (this.state === 'closed') return;
      for (const chunk of this.queue.splice(0)) {
        this.callbacks.output(chunk, this.emitted++ ? undefined : {decoderConfig});
        this.encodeQueueSize--;
      }
      this.dispatchEvent(new Event('dequeue'));
    }
    async flush() {
      this.drain();
    }
    close() {
      this.state = 'closed';
      this.queue.length = 0;
      this.encodeQueueSize = 0;
    }
  }
  globalMock(t, 'VideoFrame', Frame);
  globalMock(t, 'EncodedVideoChunk', Chunk);
  globalMock(t, 'EncodedAudioChunk', class {});
  globalMock(t, 'VideoEncoder', Encoder);
  return {probes, configured, encoders, frames};
}
