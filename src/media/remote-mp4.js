import {CustomSource, Input, MP4} from 'mediabunny';
import {raceAbort, sleep} from '../shared/abortable-wait.js';
import {annotate} from '../shared/errors.js';
import {RequestError, requestWithRetry} from '../services/retry-request.js';
import {createFragmentIndex} from './mp4-index.js';

const CHUNK_SIZE = 1024 * 1024;
// A node that keeps failing costs a few seconds before its backup is tried.
const RETRIES_BEFORE_BACKUP = 2;
const RANGE_MISMATCH_RETRIES = 2;
const MAX_URL_REFRESHES = 2;

export class MediaReplacedError extends Error {
  constructor(message = '视频源已更新，正在重新获取。') {
    super(message);
    this.name = 'MediaReplacedError';
  }
}

// Each source owns its transport lifetime; the library owns its bounded cache.
export function remoteMp4Source(
  request,
  descriptor,
  {signal, referer, onRead = () => {}, onRetry = () => {}, onIndex = () => {}, refreshUrls} = {},
) {
  const api = typeof request === 'function' ? {request} : request;
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal?.addEventListener('abort', abort, {once: true});
  if (signal?.aborted) abort();
  let urls = [descriptor.url, ...(descriptor.backupUrls ?? [])];
  let sizePromise,
    size,
    prefix,
    trailer,
    active = 0,
    generation = 0,
    verifySize = false;
  async function fetchRange(start, end, options) {
    let mismatchRetries = 0;
    for (;;) {
      const last = active === urls.length - 1;
      try {
        const response = await requestWithRetry(
          api,
          urls[active],
          verifySize ? {...options, needHeaders: true} : options,
          {
            onRetry: state => onRetry(state, descriptor),
            limit: last ? Infinity : RETRIES_BEFORE_BACKUP,
          },
        );
        controller.signal.throwIfAborted();
        const match = /^content-range:\s*bytes\s+(\d+)-(\d+)\/(\d+)\s*$/im.exec(response.headers ?? '');
        const bytes = new Uint8Array(response.data);
        if (verifySize) {
          if (!match || Number(match[3]) !== size) throw new MediaReplacedError();
          verifySize = false;
        }
        const sizeChanged = Boolean(match && size !== undefined && Number(match[3]) !== size);
        const badRange =
          bytes.byteLength !== end - start ||
          (!match && size === undefined) ||
          (match && (Number(match[1]) !== start || Number(match[2]) !== end - 1 || Number(match[3]) < end)) ||
          sizeChanged;
        if (badRange) {
          const error = annotate(new Error('视频服务器返回的字节范围不一致，请重新载入视频。'), {
            expectedStart: start,
            expectedEnd: end - 1,
            expectedLength: end - start,
            actualLength: bytes.byteLength,
            contentRange: match?.[0] ?? null,
          });
          if (!sizeChanged && mismatchRetries < RANGE_MISMATCH_RETRIES) {
            mismatchRetries++;
            const delay = 500 * mismatchRetries;
            onRetry({attempt: mismatchRetries, delay}, descriptor);
            try {
              await sleep(delay, controller.signal);
            } finally {
              onRetry(null, descriptor);
            }
            continue;
          }
          if (!sizeChanged && !last) {
            mismatchRetries = 0;
            active++;
            continue;
          }
          throw error;
        }
        if (match) size = Number(match[3]);
        return bytes;
      } catch (error) {
        controller.signal.throwIfAborted();
        // Signed primary and backup URLs share one expiry window; refresh once
        // instead of burning every stale backup host on HTTP 403.
        if (error instanceof RequestError && error.status === 403 && refreshUrls && generation < MAX_URL_REFRESHES) {
          const refreshed = await refreshUrls(generation, controller.signal);
          controller.signal.throwIfAborted();
          if (!refreshed?.url) throw error;
          generation++;
          urls = [refreshed.url, ...(refreshed.backupUrls ?? [])];
          active = 0;
          mismatchRetries = 0;
          if (size !== undefined) verifySize = true;
          continue;
        }
        if (last || error instanceof MediaReplacedError || error?.diagnostic?.expectedLength !== undefined) throw error;
        mismatchRetries = 0;
        active++;
      }
    }
  }
  async function readRange(start, end) {
    controller.signal.throwIfAborted();
    const range = {offset: start, length: end - start};
    // Only the manager can read Content-Range. Once the first read has fixed the
    // file size, a direct 206 of exactly the requested length is sufficient.
    const bytes = await fetchRange(start, end, {
      type: 'arraybuffer',
      range,
      referer,
      signal: controller.signal,
      needHeaders: size === undefined,
    });
    onRead(bytes.byteLength, descriptor);
    return bytes;
  }
  const dispose = () => {
    signal?.removeEventListener('abort', abort);
    controller.abort();
  };
  async function initialize() {
    await readRange(0, 1);
    if (descriptor.indexRange) {
      const end = descriptor.indexRange.offset + descriptor.indexRange.length;
      if (end > size) throw new Error('视频分段索引超出文件范围。');
      prefix = new Uint8Array(end);
      for (let start = 0; start < end; start += CHUNK_SIZE) {
        prefix.set(await readRange(start, Math.min(end, start + CHUNK_SIZE)), start);
      }
      const index = await createFragmentIndex(prefix, descriptor.indexRange, size);
      controller.signal.throwIfAborted();
      trailer = index.trailer;
      onIndex(index.segments, descriptor);
    }
    return size + (trailer?.length ?? 0);
  }
  return new CustomSource({
    maxCacheSize: 8 * CHUNK_SIZE,
    prefetchProfile: 'network',
    getSize() {
      return (sizePromise ??= initialize());
    },
    read(start, end) {
      return new ReadableStream(
        {
          async pull(stream) {
            try {
              let next = Math.min(end, start + CHUNK_SIZE),
                bytes;
              if (prefix && start < prefix.length) {
                next = Math.min(next, prefix.length);
                bytes = prefix.subarray(start, next);
              } else if (start >= size) {
                bytes = trailer.subarray(start - size, next - size);
              } else {
                next = Math.min(next, size);
                bytes = await readRange(start, next);
              }
              stream.enqueue(bytes);
              start = next;
              if (start === end) stream.close();
            } catch (error) {
              stream.error(error);
            }
          },
        },
        {highWaterMark: 0},
      );
    },
    dispose,
    handleUnhandledError(error) {
      controller.abort(error);
    },
  });
}

export function openSubmissionMedia(request, submission, options = {}) {
  let currentMedia = options.preview ? submission.previewMedia : submission.media;
  let currentGeneration = 0,
    pendingRefresh = null;
  const refreshFor = options.refreshMedia
    ? kind => async (seenGeneration, signal) => {
        if (currentGeneration > seenGeneration) return currentMedia[kind];
        if (!pendingRefresh) {
          pendingRefresh = Promise.resolve(options.refreshMedia(signal))
            .then(updated => {
              const nextMedia = options.preview ? (updated?.previewMedia ?? updated?.media) : updated?.media;
              if (!nextMedia?.video || (!nextMedia.combined && currentMedia.audio && !nextMedia.audio)) {
                throw new MediaReplacedError('刷新后的视频流结构发生变化，正在重新获取。');
              }
              currentMedia = nextMedia;
              currentGeneration++;
              return currentMedia;
            })
            .finally(() => {
              pendingRefresh = null;
            });
        }
        const next = await raceAbort(pendingRefresh, signal);
        return next[kind];
      }
    : null;
  const settings = {...options, referer: submission.referer};
  const videoInput = new Input({
    source: remoteMp4Source(request, currentMedia.video, {
      ...settings,
      ...(refreshFor ? {refreshUrls: refreshFor('video')} : {}),
    }),
    formats: [MP4],
  });
  const audioInput = currentMedia.combined
    ? videoInput
    : currentMedia.audio
      ? new Input({
          source: remoteMp4Source(request, currentMedia.audio, {
            ...settings,
            ...(refreshFor ? {refreshUrls: refreshFor('audio')} : {}),
          }),
          formats: [MP4],
        })
      : null;
  return {
    videoInput,
    audioInput,
    async getTracks() {
      options.signal?.throwIfAborted();
      const video = await videoInput.getPrimaryVideoTrack();
      const audios = audioInput ? await audioInput.getAudioTracks() : [];
      if (!video || (await video.getCodec()) !== 'avc') throw new Error('当前视频没有可用的 H.264 画面。');
      if (!currentMedia.combined && currentMedia.audio && !audios.length)
        throw new Error('音频文件缺少音轨，已停止导出以避免丢失声音。');
      if ((await Promise.all(audios.map(track => track.getCodec()))).some(codec => codec !== 'aac'))
        throw new Error('当前视频的音频不是受支持的 AAC 格式。');
      options.signal?.throwIfAborted();
      return [video, ...audios];
    },
    dispose() {
      videoInput.dispose();
      if (audioInput && audioInput !== videoInput) audioInput.dispose();
    },
  };
}
