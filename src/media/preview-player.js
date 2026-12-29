import {recordSpan} from '../domain/records.js';
import {clamp} from '../shared/math.js';
import {playMedia} from './playback.js';
import {playlistDurations} from './playlist.js';

// Named here so the player can be created before hls.js has loaded.
const EVENT = {
  ERROR: 'hlsError',
  MANIFEST_PARSED: 'hlsManifestParsed',
  LEVEL_LOADED: 'hlsLevelLoaded',
  FRAG_LOADED: 'hlsFragLoaded',
  INIT_PTS_FOUND: 'hlsInitPtsFound',
};
const NETWORK_ERROR = 'networkError',
  MEDIA_ERROR = 'mediaError';

// Parsing is cheap but initializing the library is not, and this script runs on
// every Bilibili page, so it starts the first time a recording opens.
export const loadHls = () => import('hls.js/light').then(module => module.default);

const CODEC_ERRORS = new Set(['bufferAddCodecError', 'bufferIncompatibleCodecsError']);

function isCodecError(data) {
  return data?.type === 'mediaError' && CODEC_ERRORS.has(data.details);
}

// The codec and the browser's own reason are what tell an unsupported stream
// apart from a broken one; the bare hls.js detail names do not.
export function previewError(data, mediaSource = globalThis.MediaSource) {
  const error = new Error(`录像预览失败：${data?.type} / ${data?.details}`);
  const facts = {
    hlsType: data?.type,
    hlsDetails: data?.details,
    reason: typeof data?.reason === 'string' ? data.reason : undefined,
    sourceBuffer: data?.sourceBufferName,
    mimeType: data?.mimeType,
  };
  if (typeof data?.mimeType === 'string') {
    try {
      facts.typeSupported = mediaSource?.isTypeSupported?.(data.mimeType);
    } catch {
      /* Diagnostics only. */
    }
  }
  error.diagnostic = Object.fromEntries(Object.entries(facts).filter(([, value]) => value !== undefined));
  if (data?.error instanceof Error) error.cause = data.error;
  return error;
}

// Fragment durations are restored to whole 60 fps frames (see playlistDurations), so
// far seeks land in the right fragment and match the export timeline.
// While a session is live, its playlist is a frozen snapshot that ends with
// ENDLIST. Reopened as a live playlist, hls.js keeps polling it and appends the
// newer fragments without tearing playback down. The snapshot declares a
// target duration of 0, which would make hls.js poll without pause.
// The newest fragments move between hosts and paths from one snapshot to the
// next, and hls.js rejects a known fragment whose path changed. Their first
// addresses keep working, so each sequence number keeps the one seen first.
export function preparePlaylist(text, known, open) {
  const restore = playlistDurations(text);
  let sequence = 0,
    longest = 1;
  const lines = text.split(/\r?\n/).flatMap(line => {
    if (open && /^#EXT-X-(?:ENDLIST|PLAYLIST-TYPE:)/.test(line)) return [];
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) sequence = Number(line.slice(22));
    else if (line.startsWith('#EXTINF:')) {
      const listed = parseFloat(line.slice(8));
      longest = Math.max(longest, Math.ceil(listed));
      return [line.replace(/^#EXTINF:[\d.]+/, `#EXTINF:${restore(listed).toFixed(6)}`)];
    } else if (line && !line.startsWith('#')) {
      const sn = sequence++;
      if (known.has(sn)) return [known.get(sn)];
      known.set(sn, line);
    }
    return [line];
  });
  return lines
    .map(line => (open && line.startsWith('#EXT-X-TARGETDURATION:') ? `#EXT-X-TARGETDURATION:${longest}` : line))
    .join('\n');
}

export function makeHlsLoader(request) {
  return class {
    constructor() {
      this.context = null;
      this.stats = {
        aborted: false,
        loaded: 0,
        total: 0,
        retry: 0,
        chunkCount: 0,
        bwEstimate: 0,
        loading: {start: 0, first: 0, end: 0},
        parsing: {start: 0, end: 0},
        buffering: {start: 0, first: 0, end: 0},
      };
    }
    load(context, config, callbacks) {
      this.context = context;
      this.controller = new AbortController();
      this.stats.loading.start = performance.now();
      request(context.url, {
        type: context.responseType === 'arraybuffer' ? 'arraybuffer' : 'text',
        signal: this.controller.signal,
        range:
          context.rangeEnd > context.rangeStart
            ? {offset: context.rangeStart, length: context.rangeEnd - context.rangeStart}
            : null,
      })
        .then(response => {
          if (this.stats.aborted) return;
          const now = performance.now();
          this.stats.loading.first = this.stats.loading.end = now;
          this.stats.loaded = this.stats.total =
            typeof response.data === 'string'
              ? new TextEncoder().encode(response.data).length
              : response.data.byteLength;
          this.stats.chunkCount = 1;
          callbacks.onSuccess({url: response.url, data: response.data}, this.stats, context, null);
        })
        .catch(error => {
          if (!this.stats.aborted) callbacks.onError({code: 0, text: error.message}, context, null, this.stats);
        });
    }
    abort() {
      this.stats.aborted = true;
      this.controller?.abort();
    }
    destroy() {
      this.abort();
    }
  };
}

// Only the settled position is decoded. Every seek restarts sequential fragment
// loading, so a drag shows stills and seeks when the pointer rests.
const SETTLE_MS = 160,
  UNSTILLED_SEEK_MS = 250,
  // A key step usually shows its frame at once; only a slower one gets the still and notice.
  QUIET_MS = 250;
// A fragment's first frame sits slightly after its nominal start, and most
// fragments begin mid-GOP. Positioned inside that gap, hls.js appends the
// fragment again; the browser then drops the following frames until the next
// keyframe, so the same fragments reload forever with no picture.
const BOUNDARY_GAP = 0.1,
  RELOAD_LIMIT = 3,
  RECOVERY_LIMIT = 2;
// Paused or playing, keep a minute ahead (Bilibili's own player keeps about 70 s) so
// stepping a few seconds while paused needs no download. Back buffer covers stepping back.
// Together about 90 MB at replay bitrates, inside Chrome's media buffer quota.
const FORWARD_BUFFER = 60,
  BACK_BUFFER = 30;
export function createPlayer({
  video,
  loading,
  api,
  status,
  onTime,
  still,
  frameUrl = () => null,
  onError = () => {},
  onReady = () => {},
  onStreams,
  // Diagnostics: how long each seek took to show its frame, and what it had to do.
  onSeekTiming = () => {},
  HlsClass,
  requestFrame = callback => requestAnimationFrame(callback),
  cancelFrame = id => cancelAnimationFrame(id),
}) {
  let hls,
    record,
    liveSession = false,
    streams = [],
    index = -1,
    generation = 0,
    target = null,
    notified = false,
    attachedEnd = 0;
  let scrubbing = false,
    scrubTime = null,
    settle = null,
    lastSeek = 0,
    timing = null,
    quiet = false,
    quietTimer = null;
  const clockOffsets = new Map();
  let fragments = [],
    fragmentCursor = -1,
    reloads = new Map(),
    recoveries = 0,
    renewed = false,
    mediaRecovered = false,
    failed = false,
    renewal = null,
    playlist = null;
  const offset = () => (streams[index] ? streams[index].start_time - record.start : 0);
  // The presented frame's own timestamp, from requestVideoFrameCallback. currentTime only says
  // where the media clock is; stepping and covers need the frame actually on screen.
  let shown = null,
    presented = false,
    hasFrame = false,
    frameDuration = null,
    frameWatch = null;
  function watchFrames() {
    frameWatch = video.requestVideoFrameCallback?.((_, meta) => {
      // Playback teaches the frame duration: the smallest gap between presented frames.
      const delta = meta.mediaTime - shown;
      if (!video.paused && shown !== null && delta > 1 / 130 && delta < (frameDuration ?? Infinity) - 0.0005)
        frameDuration = delta;
      shown = meta.mediaTime;
      presented = true;
      watchFrames();
    });
  }
  watchFrames();
  // The playhead follows the media clock, including gaps between decoded
  // frames. Native timeupdate events alone are too sparse for this animation.
  let progressFrame = null;
  function stopProgress() {
    if (progressFrame !== null) cancelFrame(progressFrame);
    progressFrame = null;
  }
  function updateProgress() {
    progressFrame = null;
    if (!hls || video.paused || video.ended) return;
    if (!scrubbing && scrubTime === null && !video.seeking) onTime(offset() + video.currentTime);
    startProgress();
  }
  function startProgress() {
    if (progressFrame === null && hls && !video.paused && !video.ended) progressFrame = requestFrame(updateProgress);
  }
  // Seeked and decoded, then a little longer for the frame itself to be presented: a seek
  // that lands on the frame already shown may not present a new one.
  async function settled(timeout = 10000) {
    const until = performance.now() + timeout;
    const wait = () => new Promise(resolve => setTimeout(resolve, 40));
    while (!hls || scrubTime !== null || settle !== null || target !== null || video.seeking || video.readyState < 2) {
      if (performance.now() > until || failed) throw new Error('画面还没有加载好，请稍后再试');
      await wait();
    }
    for (const presentBy = performance.now() + 300; !presented && performance.now() < presentBy;) await wait();
  }
  function showStill(url) {
    if (!still || !url) return false;
    if (still.getAttribute('src') !== url) still.setAttribute('src', url);
    still.hidden = false;
    return true;
  }
  function hideStill() {
    if (still && !still.hidden) still.hidden = true;
  }
  // A stall during playback keeps its frame on screen behind a small notice.
  function waiting(text, overFrame = false) {
    loading.textContent = text;
    loading.classList.toggle('over', overFrame);
    loading.hidden = false;
  }
  function fragmentAt(time) {
    const contains = index => {
      const frag = fragments[index];
      return frag && time >= frag.start && time < frag.start + frag.duration;
    };
    // HLS fragments are ordered on the playback timeline. Read live start/end
    // values (hls.js refines them after decoding), not a stale copied index.
    if (contains(fragmentCursor) && !contains(fragmentCursor - 1)) return fragments[fragmentCursor];
    let low = 0,
      high = fragments.length;
    while (low < high) {
      const middle = (low + high) >> 1,
        frag = fragments[middle];
      if (frag.start + frag.duration <= time) low = middle + 1;
      else high = middle;
    }
    fragmentCursor = low;
    return contains(low) ? fragments[low] : undefined;
  }
  // hls.js reads a position before a live playlist's first fragment as a new
  // start and loads the live edge instead, leaving playback waiting there.
  function clearBoundary(local) {
    if (fragments.length && local < fragments[0].start) local = fragments[0].start;
    // Buffered cuts can land on the exact frame without restarting a fragment load.
    const buffered = video.buffered;
    for (let i = 0; i < (buffered?.length ?? 0); i++) {
      if (local >= buffered.start(i) && local < buffered.end(i)) return local;
    }
    const frag = fragmentAt(local);
    return frag && frag.start > 0 && local - frag.start < BOUNDARY_GAP
      ? frag.start + Math.min(BOUNDARY_GAP, frag.duration / 2)
      : local;
  }
  function recover() {
    if (recoveries++ >= RECOVERY_LIMIT) {
      hls.stopLoad();
      waiting('这个位置暂时无法预览，请换个位置');
      return;
    }
    const playing = !video.paused;
    attach(index, (Number.isFinite(target) ? target : video.currentTime) + BOUNDARY_GAP);
    if (playing) void playMedia(video, status);
  }
  const requestedEnd = () => recordSpan(record);
  function fail(data) {
    failed = true;
    onError(previewError(data));
    // Refreshing cannot make the browser play a codec it lacks.
    const text = isCodecError(data)
      ? '当前浏览器无法播放这场录像的视频编码，暂时不能预览'
      : '预览暂不可用，请点右上角刷新';
    loading.textContent = text;
    status(`${text}。`, true);
  }
  // A failed read usually means the signed address expired. Fetch a new one once
  // per position and continue from the same place.
  async function renew(data) {
    const token = generation,
      own = new AbortController();
    renewal = own;
    const time = Number.isFinite(target) ? target : video.currentTime;
    waiting('正在加载…');
    try {
      const parts = await api.clips(record, 0, requestedEnd(), own.signal);
      if (token !== generation) return;
      (onStreams ?? extend)(parts);
      attach(index, time);
    } catch (error) {
      if (token === generation && !own.signal.aborted) fail(data);
    }
  }
  function attach(part, time = 0) {
    renewal?.abort();
    renewal = null;
    failed = false;
    const token = ++generation;
    hls?.destroy();
    video.pause();
    video.removeAttribute('src');
    video.load();
    index = part;
    shown = null;
    presented = false;
    hasFrame = false;
    fragments = [];
    fragmentCursor = -1;
    clockOffsets.clear();
    reloads = new Map();
    target = time;
    attachedEnd = streams[part].end_time;
    playlist = null;
    waiting('正在加载…');
    hls = new HlsClass({
      loader: makeHlsLoader(api.request),
      pLoader: makeHlsLoader(playlistRequest(part)),
      enableWorker: false,
      maxBufferLength: FORWARD_BUFFER,
      maxMaxBufferLength: FORWARD_BUFFER,
      maxBufferHole: 1,
      backBufferLength: BACK_BUFFER,
      startPosition: time,
    });
    hls.on(EVENT.ERROR, (_, data) => {
      if (token !== generation || !data.fatal) return;
      if (data.type === NETWORK_ERROR && !renewed) {
        renewed = true;
        void renew(data);
      } else if (data.type === MEDIA_ERROR && !isCodecError(data) && !mediaRecovered) {
        mediaRecovered = true;
        const playing = !video.paused;
        attach(index, Number.isFinite(target) ? target : video.currentTime);
        if (playing) void playMedia(video, status);
      } else fail(data);
    });
    hls.on(EVENT.MANIFEST_PARSED, () => {
      if (token === generation && target !== null) video.currentTime = target;
    });
    hls.on(EVENT.LEVEL_LOADED, (_, {details}) => {
      if (token !== generation) return;
      fragments = details.fragments;
      fragmentCursor = -1;
      const safe = Number.isFinite(target) ? clearBoundary(target) : target;
      if (safe !== target) {
        target = safe;
        video.currentTime = safe;
        hls.startLoad(safe);
      }
    });
    hls.on(EVENT.INIT_PTS_FOUND, (_, {frag, initPTS, timescale}) => {
      if (token === generation && Number.isFinite(initPTS) && timescale > 0)
        clockOffsets.set(frag.cc, initPTS / timescale);
    });
    hls.on(EVENT.FRAG_LOADED, (_, {frag}) => {
      if (token !== generation || typeof frag.sn !== 'number') return;
      const count = (reloads.get(frag.sn) || 0) + 1;
      reloads.set(frag.sn, count);
      if (count > RELOAD_LIMIT) recover();
    });
    hls.loadSource(streams[index].stream);
    hls.attachMedia(video);
  }
  // hls.js polls an open snapshot; it answers from cache until the live updater
  // brings a newer one, which then extends playback in place.
  const playlistRequest = part => async (url, options) => {
    const source = streams[part],
      // A later part means this one is complete; its ENDLIST lets playback end.
      open = record.live && part === streams.length - 1;
    if (playlist?.source !== source.stream || playlist.end !== source.end_time || playlist.open !== open) {
      const response = await api.request(source.stream, options);
      options.signal?.throwIfAborted();
      const known = playlist?.known ?? new Map();
      playlist = {
        source: source.stream,
        end: source.end_time,
        open,
        known,
        url: response.url,
        data: preparePlaylist(response.data, known, open),
      };
      attachedEnd = source.end_time;
    }
    return {url: playlist.url, data: playlist.data};
  };
  function seek(time) {
    const silent = quiet;
    quiet = false;
    clearTimeout(quietTimer);
    video.pause();
    presented = false;
    lastSeek = performance.now();
    reloads.clear();
    recoveries = 0;
    renewed = false;
    mediaRecovered = false;
    // Prefer the loaded stream so a time on a shared boundary does not reload the previous one.
    const contains = p =>
      p.end_time > p.start_time && time >= p.start_time - record.start && time <= p.end_time - record.start;
    const found = streams[index] && contains(streams[index]) ? index : streams.findIndex(contains);
    if (found < 0) {
      target = NaN;
      hideStill();
      waiting('该位置没有录像');
      return;
    }
    const local = clearBoundary(
      clamp(
        time - (streams[found].start_time - record.start),
        0,
        Math.max(0, streams[found].end_time - streams[found].start_time - 0.001),
      ),
    );
    const fragment = found === index ? fragments.find(f => local >= f.start && local < f.start + f.duration) : null;
    timing = {
      started: performance.now(),
      distance: time - (offset() + (shown ?? video.currentTime)),
      intoFragment: fragment ? local - fragment.start : null,
      buffered:
        found === index &&
        Array.from({length: video.buffered.length}, (_, i) => i).some(
          i => video.buffered.start(i) <= local && local < video.buffered.end(i),
        ),
      reattached: false,
    };
    // Keep buffered playback untouched during a background update. Only replace
    // its old snapshot when the user seeks into newly available footage.
    if (!hls || found !== index || (time + record.start >= attachedEnd && streams[found].end_time > attachedEnd)) {
      timing.reattached = true;
      showStill(frameUrl(time));
      attach(found, local);
    } else {
      if (silent && hasFrame)
        quietTimer = setTimeout(() => {
          if (target === null) return;
          showStill(frameUrl(time));
          waiting('正在加载…', true);
        }, QUIET_MS);
      else waiting('正在加载…', hasFrame || video.readyState >= 2);
      target = local;
      video.currentTime = local;
    }
  }
  // Native fullscreen controls seek without the player.
  function keepInPlaylist() {
    if (!hls) return;
    if (target === null) {
      reloads.clear();
      recoveries = 0;
      renewed = false;
      mediaRecovered = false;
    }
    if (!fragments.length) return;
    const safe = clearBoundary(video.currentTime);
    if (Math.abs(safe - video.currentTime) > 1e-6) video.currentTime = safe;
  }
  function ready() {
    if (
      hls &&
      (target === null || Math.abs(video.currentTime - target) < 0.12) &&
      video.readyState >= 2 &&
      !video.seeking
    ) {
      target = null;
      hasFrame = true;
      loading.hidden = true;
      clearTimeout(quietTimer);
      if (timing) {
        const {started, ...sample} = timing;
        timing = null;
        onSeekTiming({
          ...sample,
          ms: Math.round(performance.now() - started),
          codec: hls.levels?.[0]?.videoCodec ?? null,
          width: video.videoWidth,
          height: video.videoHeight,
        });
      }
      if (settle === null) hideStill();
      if (!notified) {
        notified = true;
        onReady(record);
      }
    }
  }
  function commit() {
    clearTimeout(settle);
    settle = null;
    if (scrubTime === null) return;
    const time = scrubTime;
    scrubTime = null;
    seek(time);
    if (!scrubbing) ready();
  }
  // A keyboard step is quiet: the current frame stays until the new one is decoded.
  function scrub(time, {step = false} = {}) {
    scrubTime = time;
    quiet = step;
    const shown = !step && showStill(frameUrl(time));
    if (shown) loading.hidden = true;
    clearTimeout(settle);
    settle = null;
    if (!shown && performance.now() - lastSeek >= UNSTILLED_SEEK_MS) {
      commit();
      return;
    }
    settle = setTimeout(commit, shown ? SETTLE_MS : UNSTILLED_SEEK_MS);
  }
  video.addEventListener('seeking', keepInPlaylist);
  video.addEventListener('seeked', ready);
  video.addEventListener('loadeddata', ready);
  video.addEventListener('canplay', ready);
  for (const event of ['play', 'playing']) video.addEventListener(event, startProgress);
  for (const event of ['pause', 'ended', 'emptied']) video.addEventListener(event, stopProgress);
  video.ontimeupdate = () => {
    ready();
    onTime(offset() + video.currentTime);
  };
  video.onwaiting = () => waiting('正在加载…', hasFrame || video.readyState >= 2);
  video.onplaying = () => {
    loading.hidden = true;
  };
  function clear() {
    stopProgress();
    generation++;
    renewal?.abort();
    renewal = null;
    failed = false;
    renewed = false;
    mediaRecovered = false;
    hls?.destroy();
    hls = null;
    fragments = [];
    fragmentCursor = -1;
    clockOffsets.clear();
    video.pause();
    video.removeAttribute('src');
    video.load();
    streams = [];
    liveSession = false;
    index = -1;
    target = null;
    notified = false;
    hasFrame = false;
    scrubbing = false;
    scrubTime = null;
    clearTimeout(settle);
    settle = null;
    clearTimeout(quietTimer);
    quiet = false;
    hideStill();
  }
  function destroy() {
    clear();
    if (frameWatch !== null) video.cancelVideoFrameCallback?.(frameWatch);
    for (const event of ['play', 'playing']) video.removeEventListener(event, startProgress);
    for (const event of ['pause', 'ended', 'emptied']) video.removeEventListener(event, stopProgress);
    for (const event of ['seeked', 'loadeddata', 'canplay']) video.removeEventListener(event, ready);
    video.removeEventListener('seeking', keepInPlaylist);
    video.ontimeupdate = video.onwaiting = video.onplaying = null;
  }
  function availableTotal() {
    const end = record.live ? streams.at(-1).end_time : Math.max(record.end, streams.at(-1).end_time);
    return end - record.start;
  }
  function setRecord(nextRecord) {
    if (!record || !nextRecord || record.key !== nextRecord.key) return;
    record = nextRecord;
  }
  function extend(next) {
    // Ignore partial/regressing responses. Stable segment indices also keep the
    // active HLS player and an existing selection attached to the same segment.
    if (!record || next.length < streams.length || !next.length || (!liveSession && next.length !== streams.length))
      return null;
    if (
      next.some(
        (part, i) =>
          !Number.isFinite(part.start_time) ||
          !Number.isFinite(part.end_time) ||
          part.end_time < part.start_time ||
          typeof part.stream !== 'string' ||
          !part.stream ||
          (i > 0 && part.start_time < next[i - 1].end_time) ||
          (i < streams.length && (part.start_time !== streams[i].start_time || part.end_time < streams[i].end_time)),
      )
    )
      return null;
    const changed = next.length !== streams.length || next.some((part, i) => part.end_time !== streams[i].end_time);
    streams = next;
    if (!record.live) liveSession = false;
    return {streams, total: availableTotal(), changed};
  }
  // A real still replaces the room cover as soon as the frame index reaches it.
  function refreshStill() {
    if (scrubTime !== null) {
      if (showStill(frameUrl(scrubTime))) loading.hidden = true;
    } else if (!notified && record) showStill(frameUrl(target === null ? 0 : offset() + target));
  }
  return {
    getScreenshotVideo: () => video,
    danmakuFrame() {
      if (!hls || scrubbing || scrubTime !== null || target !== null || video.seeking || video.readyState < 2)
        return null;
      // Comments move on the media clock at the display's refresh rate. The
      // presented timestamp only changes at the video's frame rate (often 30
      // fps), so using it here makes every other animation frame stand still.
      // currentTime also stops naturally on pause/buffering and follows rate
      // changes without an independent wall clock drifting ahead of playback.
      const time = video.currentTime;
      const fragment = fragmentAt(time);
      const sourceOffset = clockOffsets.get(fragment?.cc);
      if (!Number.isFinite(sourceOffset)) return null;
      return {part: streams[index], time: time + sourceOffset, generation};
    },
    async load(nextRecord, signal) {
      clear();
      const token = generation;
      record = nextRecord;
      liveSession = Boolean(nextRecord.live);
      waiting('正在加载…');
      showStill(record.poster);
      try {
        const [library, nextStreams] = await Promise.all([
          HlsClass ?? loadHls(),
          api.clips(record, 0, requestedEnd(), signal),
        ]);
        signal.throwIfAborted();
        if (token !== generation) throw new DOMException('已切换场次', 'AbortError');
        HlsClass = library;
        streams = nextStreams;
        return {streams, total: availableTotal()};
      } catch (error) {
        if (token === generation) loading.hidden = true;
        throw error;
      }
    },
    extend,
    setRecord,
    seek,
    clear,
    destroy,
    refreshStill,
    reload() {
      if (failed) attach(index, Number.isFinite(target) ? target : video.currentTime);
    },
    beginScrub() {
      scrubbing = true;
    },
    scrub,
    endScrub(restoreTime) {
      scrubbing = false;
      if (Number.isFinite(restoreTime)) scrubTime = restoreTime;
      if (scrubTime !== null) commit();
      else ready();
    },
    pause: () => video.pause(),
    position: () => scrubTime ?? offset() + video.currentTime,
    // One frame back or forward. The frame duration is learned from playback; until then a
    // step grows by 1/60 s until another frame shows, which also learns it (24–60 fps).
    async stepFrame(direction) {
      video.pause();
      await settled();
      const base = shown ?? video.currentTime;
      for (let attempt = 1; attempt <= 4; attempt++) {
        seek(offset() + Math.max(0, base + direction * (frameDuration ?? attempt / 60) + 0.001));
        await settled();
        const moved = Math.abs((shown ?? video.currentTime) - base);
        if (moved > 0.001) {
          if (frameDuration === null || moved < frameDuration - 0.0005) frameDuration = moved;
          break;
        }
        if (frameDuration !== null) break;
      }
      return offset() + (shown ?? video.currentTime);
    },
    // The frame on screen at the stream's own size, and the time it is shown at.
    async captureFrame() {
      video.pause();
      await settled();
      if (!video.videoWidth || !video.videoHeight) throw new Error('画面还没有加载好，请稍后再试');
      const canvas = document.createElement('canvas');
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      canvas.getContext('2d', {alpha: false}).drawImage(video, 0, 0, canvas.width, canvas.height);
      return {image: canvas, time: offset() + (shown ?? video.currentTime)};
    },
  };
}
