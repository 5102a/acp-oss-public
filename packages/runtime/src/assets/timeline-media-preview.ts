import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { TimelineMediaPreview, PlatformError } from '@acp/contract';
import type { RuntimeService } from '../store.ts';
import type { VideoPosterService } from './video-poster.ts';
const execute = promisify(execFile);
const signature = async (file: string) => { const info = await stat(file); return [info.size, info.mtimeMs, info.ctimeMs, info.ino, info.dev]; };
/** Real filmstrip frames and a real signal image; disposable cache never becomes a creative artifact. */
export class TimelineMediaPreviewService {
  private pending = new Map<string, Promise<TimelineMediaPreview>>();
  private lanes = [Promise.resolve(), Promise.resolve()];
  private lane = 0;
  constructor(private runtime: Pick<RuntimeService, 'resolveMaterialFile' | 'getMaterialStorageRoot'>, private posters: VideoPosterService) {}
  async get(materialId: string): Promise<TimelineMediaPreview> {
    const source = this.runtime.resolveMaterialFile(materialId);
    if (!/^(audio|video)\//.test(source.mime) && !['audio', 'video'].includes(source.mime)) throw new PlatformError('VALIDATION_FAILED', '剪辑预览需要真实视频或音频', '选择可解码的已登记素材。', 415);
    const before = await signature(source.path), key = createHash('sha256').update(JSON.stringify([materialId, source.path, source.sha256, before, 'timeline-preview-v1'])).digest('hex');
    const existing = this.pending.get(key); if (existing) return existing;
    const request = this.create(materialId, source, before, key).finally(() => this.pending.delete(key)); this.pending.set(key, request); return request;
  }
  private async create(id: string, source: { path: string; sha256: string; mime: string }, before: number[], key: string): Promise<TimelineMediaPreview> {
    const directory = join(dirname(this.runtime.getMaterialStorageRoot()), 'cache', 'timeline-previews'), target = join(directory, key + '.json');
    try { return TimelineMediaPreview.parse(JSON.parse(await readFile(target, 'utf8'))); } catch (cause) { if ((cause as NodeJS.ErrnoException).code !== 'ENOENT' && !(cause instanceof SyntaxError) && (cause as Error).name !== 'ZodError') throw cause; }
    const lane = this.lane++ % 2, previous = this.lanes[lane]!; let release!: () => void; this.lanes[lane] = new Promise(resolve => { release = resolve; }); await previous;
    try {
      const options = { windowsHide: true, timeout: 60000, maxBuffer: 4 * 1024 * 1024 };
      const safe = ['-protocol_whitelist', 'file,pipe', '-format_whitelist', 'mov,matroska,avi,mpeg,mpegts,ogg,wav,flac,mp3,aac'];
      const probed = await execute('ffprobe', ['-v', 'error', ...safe, '-show_entries', 'format=duration:stream=codec_type,width,height,avg_frame_rate,duration', '-of', 'json', source.path], options);
      const info = JSON.parse(probed.stdout), visual = info.streams.find((s: any) => s.codec_type === 'video'), hasAudio = info.streams.some((s: any) => s.codec_type === 'audio');
      const duration = Number(visual?.duration ?? info.format?.duration), [n, d] = String(visual?.avg_frame_rate ?? '0/1').split('/').map(Number);
      if (!Number.isFinite(duration) || duration <= 0 || duration > 7200) throw new Error('素材时长须大于0且不超过2小时');
      const frames: TimelineMediaPreview['frames'] = [];
      if (visual) for (let index = 0; index < 6; index++) { const seconds = index / 6 * Math.max(0, duration - .1); const frame = await this.posters.get(id, seconds); frames.push({ seconds, jpeg_base64: frame.bytes.toString('base64') }); }
      let waveform: string | null = null;
      if (hasAudio) {
        const result = await execute('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-threads', '1', ...safe, '-i', source.path, '-filter_complex_threads', '1', '-filter_complex', 'aformat=channel_layouts=mono,showwavespic=s=1600x80:colors=white:filter=peak,format=rgba', '-frames:v', '1', '-threads', '1', '-c:v', 'png', '-f', 'image2pipe', 'pipe:1'], { ...options, encoding: 'buffer' });
        if (result.stdout.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error('音频波形解码失败'); waveform = result.stdout.toString('base64');
      }
      if (JSON.stringify(await signature(source.path)) !== JSON.stringify(before)) throw new Error('素材在生成预览期间发生变化');
      const result = TimelineMediaPreview.parse({ material_id: id, sha256: source.sha256, duration_seconds: duration, width: visual?.width ?? 0, height: visual?.height ?? 0, fps: d ? n! / d : 0, frames, waveform_png_base64: waveform });
      await mkdir(directory, { recursive: true }); const temp = join(directory, key + '.' + randomUUID() + '.tmp');
      try { await writeFile(temp, JSON.stringify(result)); await rename(temp, target); } finally { await rm(temp, { force: true }); }
      return result;
    } catch (cause) { if (cause instanceof PlatformError) throw cause; throw new PlatformError('VALIDATION_FAILED', '剪辑媒体预览失败：' + String((cause as Error).message).slice(0, 300), '检查原素材；预览失败不改变剪辑或原文件。', 422); } finally { release(); }
  }
}
