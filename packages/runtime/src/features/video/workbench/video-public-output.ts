import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync, unlinkSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformError } from '@acp/contract';
import type { NodeOutputs } from '../../../execution/node-execution.ts';

type VideoProbe = { streams?: Array<{ codec_type: string; width?: number; height?: number; duration?: string }>; format?: { duration?: string } };
export function probePublicVideoBytes(bytes: Buffer): VideoProbe {
  const folder = mkdtempSync(join(tmpdir(), 'acp-public-video-probe-')), file = join(folder, 'video');
  try {
    writeFileSync(file, bytes);
    // MP4 may keep its moov atom at the end; ffprobe needs a seekable file.
    return JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file],
      { timeout: 15000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 4 * 1024 * 1024 }).toString()) as VideoProbe;
  } finally { try { unlinkSync(file); } finally { rmdirSync(folder); } }
}

/** Saved cloud workflows cannot remove an audio link through widget overrides; stream-copy their returned picture without its reference audio. */
export function silenceWorkflowVideo(outputs: NodeOutputs, execution: { output_audio?: unknown } | undefined): void {
  if (execution?.output_audio !== 'silent') return;
  const video = outputs.video;
  if (!video?.mime.startsWith('video/')) throw new Error('无声镜头缺少视频输出');
  if (!probePublicVideoBytes(video.bytes).streams?.some(s => s.codec_type === 'audio')) return;
  const folder = mkdtempSync(join(tmpdir(), 'acp-silent-video-')), input = join(folder, 'source.mp4'), output = join(folder, 'silent.mp4');
  try {
    writeFileSync(input, video.bytes);
    execFileSync('ffmpeg', ['-v', 'error', '-nostdin', '-i', input, '-map', '0:v:0', '-c:v', 'copy', '-an', output],
      { timeout: 60000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1024 * 1024 });
    const bytes = readFileSync(output), streams = probePublicVideoBytes(bytes).streams ?? [];
    if (streams.length !== 1 || streams[0]?.codec_type !== 'video') throw new Error('镜头去音轨后未得到单路无声视频');
    video.metadata = { ...video.metadata, silent_stream_copy: { source_sha256: createHash('sha256').update(video.bytes).digest('hex'), video_reencoded: false } };
    video.bytes = bytes;
  } finally { for (const file of [input, output]) if (existsSync(file)) unlinkSync(file); rmdirSync(folder); }
}

/** Encoder alignment of at most two pixels and 0.5% is invisible: such a decoded size still is the frozen size. */
export const nearVideoSize = (actual: number | undefined, expected: number): boolean => actual !== undefined && Math.abs(actual - expected) <= Math.min(2, expected * 0.005);

/** The real size and duration of video bytes, decoded by ffprobe; null when the bytes are not a readable video. */
export function decodedVideoGeometry(bytes: Buffer): { width: number; height: number; duration_seconds: number } | null {
  let probe: VideoProbe;
  try { probe = probePublicVideoBytes(bytes); } catch { return null; }
  const stream = probe.streams?.find(item => item.codec_type === 'video'), duration = Number(probe.format?.duration);
  if (!stream || !Number.isSafeInteger(stream.width) || !Number.isSafeInteger(stream.height) || !Number.isFinite(duration) || duration <= 0) return null;
  return { width: stream.width!, height: stream.height!, duration_seconds: duration };
}

/** The output bytes, rather than the public workflow's node names, prove its installed geometry behavior. */
export function validatePublicVideoOutput(outputs: NodeOutputs, receipt: unknown): void {
  const gate = receipt as { binding_family?: unknown; configuration?: { width?: unknown; height?: unknown } } | undefined;
  if (gate?.binding_family !== 'registered_public') return;
  const video = outputs.video;
  const fail = (message: string): never => { throw new PlatformError('GRAPH_CONFLICT', message, '保留原云任务和回执，检查公开节点版本及真实输出；不要自动重复付费生成。', 422); };
  if (!video?.mime.startsWith('video/') || !Number.isSafeInteger(gate.configuration?.width) || !Number.isSafeInteger(gate.configuration?.height)) return fail('公开云任务缺少视频或冻结尺寸');
  let probe: VideoProbe;
  try { probe = probePublicVideoBytes(video.bytes); }
  catch { return fail('公开云视频无法读取真实尺寸和时长'); }
  const stream = probe.streams?.find(item => item.codec_type === 'video'), duration = Number(probe.format?.duration);
  const width = Number(gate.configuration!.width), height = Number(gate.configuration!.height);
  // Retain the actual geometry.
  if (!stream || !nearVideoSize(stream.width, width) || !nearVideoSize(stream.height, height) || !Number.isFinite(duration) || duration <= 0)
    return fail(`公开云视频真实尺寸 ${stream?.width ?? '?'}×${stream?.height ?? '?'} 与冻结尺寸 ${gate.configuration!.width}×${gate.configuration!.height} 不一致或缺少有效时长`);
  video.metadata = { ...video.metadata, public_video_geometry: { width: stream.width, height: stream.height, duration_seconds: duration } };
}
