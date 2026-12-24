import {Input, BlobSource, MP4, EncodedPacketSink, VideoSampleSink} from 'mediabunny';
import {createExportMetrics} from '../../../src/media/export-metrics.js';
import {createEncodeWorkerCache} from '../../../src/media/parallel-encoding.js';
import {convertMp4} from '../support/media-helpers.mjs';
import {inspectMedia} from '../support/media-info.mjs';

async function videoFrames(blob) {
  const input = new Input({source: new BlobSource(blob), formats: [MP4]});
  try {
    const frames = [];
    const sink = new EncodedPacketSink(await input.getPrimaryVideoTrack());
    for await (const packet of sink.packets(undefined, undefined, {metadataOnly: true})) {
      frames.push({timestamp: packet.timestamp, duration: packet.duration});
    }
    return frames.sort((a, b) => a.timestamp - b.timestamp);
  } finally {
    input.dispose();
  }
}

async function decodedFrames(blob) {
  const input = new Input({source: new BlobSource(blob), formats: [MP4]});
  try {
    let count = 0;
    for await (const sample of new VideoSampleSink(await input.getPrimaryVideoTrack()).samples()) {
      count++;
      sample.close();
    }
    return count;
  } finally {
    input.dispose();
  }
}

export async function runExportChecks() {
  const status = document.getElementById('result');
  const cases = [];
  const save = (name, body) => fetch(`/artifact/${name}`, {method: 'POST', body});
  try {
    status.textContent = '正在准备精确导出验证…';
    const blob = await convertMp4(await (await fetch('/fixture.mp4')).blob());
    await save('precise-reference.mp4', blob);
    const reference = await inspectMedia(blob);
    const frames = await videoFrames(blob);
    for (const [start, end] of [
      [1.25, 11.25],
      [5.123, 8.754],
    ]) {
      const expected = frames.filter(frame => frame.timestamp < end && frame.timestamp + frame.duration > start);
      status.textContent = `正在验证 precise：${start}–${end} 秒`;
      const before = performance.now();
      const output = await convertMp4(blob, {start, end});
      const ms = performance.now() - before;
      const info = await inspectMedia(output);
      if (
        !info.hasAudio ||
        !info.hasVideo ||
        info.width !== reference.width ||
        info.height !== reference.height ||
        Math.abs(info.duration - (end - start)) > 0.1
      )
        throw new Error(`导出内容错误：${JSON.stringify(info)}`);
      const actual = await videoFrames(output);
      if (
        actual.length !== expected.length ||
        actual.some((frame, i) => Math.abs(frame.timestamp - Math.max(0, expected[i].timestamp - start)) > 0.001)
      ) {
        throw new Error('导出丢帧或改变了原始帧时间');
      }
      cases.push({start, end, ms, bytes: output.size, frames: actual.length, ...info});
      await save(`precise-${start}.mp4`, output);
    }
    // Chunked full re-encode with two concurrent encoder sessions must equal the
    // sequential result frame for frame, in one decodable sample description.
    {
      const [start, end] = [1.25, 19.5];
      const cache = createEncodeWorkerCache();
      const format = {width: reference.width, height: reference.height, frameRate: 30};
      cache.write(format, {workers: 2});
      const metrics = createExportMetrics();
      let output;
      try {
        status.textContent = '正在验证分段并行编码';
        output = await convertMp4(blob, {start, end: () => end, forceFullEncode: true, metrics});
      } finally {
        localStorage.removeItem('biliClip.encodeWorkers');
      }
      const {gauges, counters} = metrics.snapshot();
      if (gauges.encodeWorkers?.peak !== 2 || !(counters.encodeChunks >= 2))
        throw new Error(`分段编码没有按两路多段运行：${gauges.encodeWorkers?.peak} 路 ${counters.encodeChunks} 段`);
      const expected = frames.filter(frame => frame.timestamp < end && frame.timestamp + frame.duration > start);
      const actual = await videoFrames(output);
      if (
        actual.length !== expected.length ||
        actual.some((frame, i) => Math.abs(frame.timestamp - Math.max(0, expected[i].timestamp - start)) > 0.001)
      )
        throw new Error(`分段编码丢帧或改变帧时间：${actual.length}/${expected.length}`);
      const decoded = await decodedFrames(output);
      if (decoded !== expected.length) throw new Error(`分段编码结果无法完整解码：${decoded}/${expected.length}`);
      const info = await inspectMedia(output);
      if (!info.hasAudio || Math.abs(info.duration - (end - start)) > 0.1)
        throw new Error(`分段编码音画错误：${JSON.stringify(info)}`);
      cases.push({start, end, chunks: counters.encodeChunks, frames: actual.length, bytes: output.size});
      await save('precise-chunked.mp4', output);
    }
    const controller = new AbortController();
    let canceled = false;
    try {
      await convertMp4(blob, {
        start: 1,
        end: 20,
        signal: controller.signal,
        onProgress: progress => {
          if (progress > 0) controller.abort();
        },
      });
    } catch (error) {
      if (!controller.signal.aborted) throw error;
      canceled = true;
    }
    if (!canceled) throw new Error('取消后仍然交付了文件');
    // A canceled encoder must release resources so the next export can complete.
    const retry = await convertMp4(blob, {start: 2.1, end: 2.6});
    if (!(await inspectMedia(retry)).hasVideo) throw new Error('取消后无法重新导出');
    await save('precise-results.json', JSON.stringify({passed: true, canceled, cases}, null, 2));
    status.textContent = '精确导出验证通过：两组切点、完整音画、取消与重试。\n' + JSON.stringify(cases, null, 2);
  } catch (error) {
    status.textContent = `精确导出验证失败：${error.message}`;
    await save('precise-results.json', JSON.stringify({passed: false, cases, error: error.stack}, null, 2));
  }
}
