import {isMediaExpiring} from '../domain/submission.js';
import {measureMediaRequest} from '../shared/media-metrics.js';
import {estimateSubmissionBytes} from './recording-estimate.js';
import {mediaStorageError} from './temporary-media.js';
import {MediaReplacedError, openSubmissionMedia} from './remote-mp4.js';
import {trimPreciseTracks} from './smart-trim.js';

export async function exportSubmission(
  request,
  submission,
  selection,
  {
    signal,
    onProgress = () => {},
    fileHandle,
    metrics,
    refreshMedia,
    onMediaRefreshed,
    onDiagnostic,
    now = Date.now,
  } = {},
) {
  signal?.throwIfAborted();
  const {start, end} = selection;
  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start < 0 ||
    end <= start ||
    end > submission.duration + 0.001
  ) {
    throw new Error('视频选区无效，请重新选择起止位置。');
  }
  let current = submission;
  const applyRefreshed = (updated, reason) => {
    if (!updated?.media) return updated;
    current = {...current, ...updated};
    onMediaRefreshed?.(current);
    onDiagnostic?.({submissionUrlRefresh: reason});
    return updated;
  };
  if (refreshMedia && isMediaExpiring(current.media, {now: now()})) {
    applyRefreshed(await refreshMedia(signal), 'precheck');
    signal?.throwIfAborted();
  }
  let bytes = 0,
    progress = 0,
    message,
    phase = 'preparing';
  const mediaRequest = measureMediaRequest(request, metrics);
  const runOnce = async allowRestart => {
    const estimates = new Map();
    const descriptors = [current.media.video, current.media.audio].filter(Boolean);
    for (const descriptor of descriptors)
      estimates.set(
        descriptor,
        descriptor.bandwidth ? estimateSubmissionBytes({media: {video: descriptor}}, selection) : null,
      );
    const retries = new Map();
    const report = () =>
      onProgress({
        progress,
        bytes,
        phase,
        message,
        estimatedBytes: [...estimates.values()].every(value => value !== null)
          ? [...estimates.values()].reduce((sum, value) => sum + value, 0)
          : null,
        reconnecting: retries.size,
        attempt: Math.max(0, ...retries.values()),
      });
    const media = openSubmissionMedia(mediaRequest, current, {
      signal,
      ...(refreshMedia
        ? {
            refreshMedia: async refreshSignal => applyRefreshed(await refreshMedia(refreshSignal), 'http403'),
          }
        : {}),
      onRead(size) {
        bytes += size;
        metrics?.add('downloadedBytes', size);
        report();
      },
      onIndex(segments, descriptor) {
        estimates.set(
          descriptor,
          segments.reduce(
            (sum, segment) =>
              sum +
              (segment.bytes * Math.max(0, Math.min(end, segment.end) - Math.max(start, segment.start))) /
                (segment.end - segment.start),
            0,
          ),
        );
        report();
      },
      onRetry(state, descriptor) {
        if (state) retries.set(descriptor, state.attempt);
        else retries.delete(descriptor);
        report();
      },
    });
    try {
      report();
      const finishIndex = metrics?.start('mediaIndex');
      let tracks;
      try {
        tracks = await media.getTracks();
      } finally {
        finishIndex?.();
      }
      const result = await trimPreciseTracks(tracks, {
        start,
        end,
        signal,
        fileHandle,
        metrics,
        onDiagnostic,
        onProcessingStart() {
          phase = 'processing';
          report();
        },
        onProgress(value, detail) {
          progress = Math.max(progress, Math.min(0.99, value));
          message = detail?.message ?? message;
          report();
        },
      });
      signal?.throwIfAborted();
      progress = 1;
      phase = 'complete';
      report();
      return result;
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (allowRestart && error instanceof MediaReplacedError) {
        media.dispose();
        phase = 'preparing';
        progress = 0;
        return runOnce(false);
      }
      throw mediaStorageError(error);
    } finally {
      media.dispose();
    }
  };
  return runOnce(true);
}
