import {
  Input,
  MP4,
  MPEG_TS,
  BufferSource,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  EncodedAudioPacketSource,
} from 'mediabunny';
import {createRecordingDownload, RECORDING_DOWNLOAD_CONCURRENCY} from './recording-download.js';
import {RecordingTimeline, recordingTime} from './recording-timeline.js';
import {createMediaOutput} from './file-output.js';
import {mediaStorageError} from './temporary-media.js';
import {RequestError} from '../services/retry-request.js';
import {cleanUp} from '../shared/errors.js';

// `keepPartial` saves the playable prefix when a fragment cannot be read, the
// same way a stop does. `missingRetries` waits for fragments that a recording
// still in progress lists before the platform has finished writing them.
export async function saveRecording(
  api,
  groups,
  fileHandle,
  {
    signal,
    stopSignal,
    onProgress = () => {},
    onSegment = () => {},
    onRead = () => {},
    concurrency = RECORDING_DOWNLOAD_CONCURRENCY,
    fragmented = false,
    downloadLimit,
    metrics,
    prefetched,
    storageTarget = 'destination',
    keepPartial = false,
    missingRetries = 0,
  } = {},
) {
  let failure,
    interruption,
    session,
    input,
    bytes = 0,
    written = 0,
    processed = 0,
    reconnecting = 0,
    attempt = 0,
    phase = 'downloading';
  const requests = new AbortController();
  const abort = () => requests.abort(signal.reason),
    stop = () => {
      phase = 'stopping';
      requests.abort(stopSignal.reason);
    };
  signal?.addEventListener('abort', abort, {once: true});
  stopSignal?.addEventListener('abort', stop, {once: true});
  if (signal?.aborted) abort();
  else if (stopSignal?.aborted) stop();
  const samples = [{at: performance.now(), bytes: 0}],
    started = samples[0].at;
  function report(complete = false) {
    const now = performance.now();
    while (samples.length > 1 && samples[1].at < now - 5000) samples.shift();
    const speed = (bytes - samples[0].bytes) / Math.max(1, (now - Math.max(started, samples[0].at)) / 1000);
    onProgress({
      bytes,
      written,
      progress: complete ? processed : Math.min(0.99, processed),
      speed,
      reconnecting,
      attempt,
      phase,
    });
  }
  const download = createRecordingDownload(api, groups, {
    signal: requests.signal,
    concurrency,
    limit: downloadLimit,
    metrics,
    prefetched,
    missingRetries,
    onRead: (size, key) => {
      bytes += size;
      metrics?.add('downloadedBytes', size);
      samples.push({at: performance.now(), bytes});
      onRead(size, key);
      report();
    },
    onRetry: state => {
      reconnecting = state.count;
      attempt = state.attempt;
      report();
    },
  });
  const timeline = new RecordingTimeline(),
    tracks = new Map();
  let groupIndex = -1,
    map,
    pendingDiscontinuity = false;
  try {
    signal?.throwIfAborted();
    if (stopSignal?.aborted) return {stopped: true, saved: false, bytes: 0, duration: 0};
    // Final recordings use regular MP4 for playback compatibility. The internal
    // selection pipe uses fMP4 so its metadata is available before EOF; the
    // consumer still writes a regular MP4 with composition times and edit lists.
    session = await createMediaOutput({
      fileHandle,
      signal,
      metrics,
      storageTarget,
      fragmented,
      onWrite: total => {
        written = total;
        report();
      },
    });
    const {output} = session;
    try {
      for await (const item of download.segments()) {
        const discontinuity = item.groupIndex !== groupIndex;
        if (discontinuity) {
          groupIndex = item.groupIndex;
          pendingDiscontinuity = true;
          for (const target of tracks.values()) target.needsKey = true;
          map = groups[groupIndex].map ? await download.readMap(groups[groupIndex].map) : null;
        }
        const data = map ? new Uint8Array(map.byteLength + item.data.byteLength) : item.data;
        if (map) {
          data.set(map);
          data.set(item.data, map.byteLength);
        }
        input = new Input({source: new BufferSource(data), formats: [MP4, MPEG_TS]});
        const segmentTracks = [];
        let sourceStart = Infinity,
          sourceEnd = -Infinity;
        for (const track of await input.getTracks()) {
          const key = `${track.type}:${track.number}`,
            codec = await track.getCodec();
          if (!['video', 'audio'].includes(track.type) || !output.format.getSupportedCodecs().includes(codec))
            throw new Error('本场编码无法保存为 MP4，已停止，以免丢失声音或画面。');
          const config = await track.getDecoderConfig();
          let target = tracks.get(key);
          if (!target) {
            if (output.state !== 'pending') throw new Error('录像中途音视频结构发生变化，无法保存到同一个 MP4。');
            const source =
              track.type === 'video' ? new EncodedVideoPacketSource(codec) : new EncodedAudioPacketSource(codec);
            if (track.type === 'video') output.addVideoTrack(source, {rotation: await track.getRotation()});
            else output.addAudioTrack(source);
            target = {source, codec, needsKey: true, written: false};
            tracks.set(key, target);
          }
          if (target.codec !== codec) throw new Error('录像中途音视频结构发生变化，无法保存到同一个 MP4。');
          const packets = [];
          for await (const original of new EncodedPacketSink(track).packets()) {
            download.signal.throwIfAborted();
            sourceStart = Math.min(sourceStart, original.timestamp);
            sourceEnd = Math.max(sourceEnd, original.timestamp + original.duration);
            // Container sync flags may be wrong in either direction, including
            // AAC marked as dependent. Inspect every packet, not just sync flags.
            const type = (await track.determinePacketType(original)) ?? original.type;
            const packet = type === original.type ? original : original.clone({type});
            // A recording (or a new discontinuity) can begin inside a GOP.
            // Wait for a verified random-access packet, even across files. Ordinary
            // segment boundaries must keep delta packets belonging to the prior GOP.
            if (target.needsKey) {
              if (packet.type !== 'key') continue;
              target.needsKey = false;
            }
            packets.push(packet);
          }
          segmentTracks.push({key, packets, target, config});
        }
        if (!segmentTracks.some(track => track.packets.length)) {
          input.dispose();
          input = null;
          processed = (item.index + 1) / item.count;
          report();
          continue;
        }
        const offset = timeline.append(segmentTracks, pendingDiscontinuity);
        pendingDiscontinuity = false;
        // Packet views are borrowed only for this synchronous callback.
        onSegment(
          {
            segment: item.segment,
            sourceOffset: offset,
            start: recordingTime(sourceStart + offset),
            end: recordingTime(sourceEnd + offset),
          },
          segmentTracks,
        );
        if (output.state === 'pending') await output.start();
        // Interleave tracks in small batches without changing each track's decode order.
        const cursors = segmentTracks.map(() => 0);
        while (segmentTracks.some((track, i) => cursors[i] < track.packets.length)) {
          for (const [i, track] of segmentTracks.entries()) {
            for (let batch = 0; batch < 32 && cursors[i] < track.packets.length; batch++) {
              // Finish all tracks of a segment once muxing starts. Stopping in
              // the middle of a batch could leave audio/video at different ends.
              signal?.throwIfAborted();
              const packet = track.packets[cursors[i]++];
              await track.target.source.add(packet.clone({timestamp: recordingTime(packet.timestamp + offset)}), {
                decoderConfig: track.config,
              });
              track.target.written = true;
            }
          }
        }
        input.dispose();
        input = null;
        processed = (item.index + 1) / item.count;
        report();
      }
    } catch (error) {
      signal?.throwIfAborted();
      const stopping =
        stopSignal?.aborted && error === stopSignal.reason && download.signal.reason === stopSignal.reason;
      // Only a failed fragment read is salvageable. Muxer and disk errors leave
      // the output in an unknown state and still fail the whole export.
      const unreadable = keepPartial && error instanceof RequestError && download.signal.reason === error;
      if (!stopping && !unreadable) throw error;
      if (!stopping) interruption = error;
    }
    signal?.throwIfAborted();
    const playable = tracks.size && [...tracks.values()].every(track => track.written);
    if (interruption && !playable) throw interruption;
    const stopped = Boolean((stopSignal?.aborted || interruption) && processed < 1);
    if (stopped && !playable) return {stopped: true, saved: false, bytes: 0, duration: 0};
    if (!tracks.size || [...tracks.values()].some(track => !track.written))
      throw new Error('这段录像缺少关键帧，无法导出。');
    phase = 'finalizing';
    report();
    for (const track of tracks.values()) track.source.close();
    const savedOutput = await session.finish();
    written = savedOutput.bytes ?? written;
    phase = 'saved';
    report(true);
    return {
      bytes: written,
      stopped,
      saved: true,
      duration: timeline.end,
      ...(interruption ? {interrupted: interruption} : {}),
    };
  } catch (error) {
    failure = signal?.aborted ? signal.reason : mediaStorageError(error);
    throw failure;
  } finally {
    signal?.removeEventListener('abort', abort);
    stopSignal?.removeEventListener('abort', stop);
    await cleanUp(
      failure,
      () => download.close(),
      () => input?.dispose(),
      () => session?.cancel(failure),
    );
  }
}
