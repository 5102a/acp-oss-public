import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { PlatformError } from '@acp/contract';
import type { RuntimeService } from '../store.ts';

const execute = promisify(execFile);
const jpeg = (bytes: Buffer) => bytes.length >= 4 && bytes.readUInt16BE(0) === 0xffd8 && bytes.readUInt16BE(bytes.length - 2) === 0xffd9;
const signature = (file: Stats) => [file.size, file.mtimeMs, file.ctimeMs, file.ino, file.dev];
const imageFormats = new Map([['image/png', 'png_pipe'], ['image/jpeg', 'jpeg_pipe'], ['image/webp', 'webp_pipe']]);

/** Disposable previews stay outside the original CAS and never replace a media artifact. */
export class VideoPosterService {
  private readonly inflight = new Map<string, Promise<Buffer>>();
  private activeDecoders = 0;
  private readonly decoderWaiters: Array<() => void> = [];
  private readonly directory: string;

  constructor(private readonly runtime: Pick<RuntimeService, 'getMaterialStorageRoot' | 'resolveMaterialFile'>) {
    this.directory = join(dirname(runtime.getMaterialStorageRoot()), 'cache', 'video-posters');
  }

  async get(materialId: string, seconds = 0): Promise<{ bytes: Buffer; etag: string }> {
    if (!Number.isFinite(seconds) || seconds < 0 || seconds > 7200) throw new PlatformError('VALIDATION_FAILED', '缩略帧时间无效', '时间须在0到7200秒内。', 400);
    const source = this.runtime.resolveMaterialFile(materialId);
    const imageFormat = imageFormats.get(source.mime);
    if (!imageFormat && !source.mime.startsWith('video/') && source.mime !== 'video') {
      throw new PlatformError('VALIDATION_FAILED', '此素材不支持生成缩略图', '使用 PNG、JPEG、WebP 图片或视频，其他格式直接查看原素材。', 415);
    }
    const before = signature(await stat(source.path));
    const key = createHash('sha256').update(JSON.stringify(['poster-v2', source.mime, source.sha256, source.path, before, ...(seconds ? [seconds] : [])])).digest('hex');
    let pending = this.inflight.get(key);
    if (!pending) {
      pending = this.readOrCreate(source.path, key, before, imageFormat, seconds).finally(() => this.inflight.delete(key));
      this.inflight.set(key, pending);
    }
    return { bytes: await pending, etag: `"${key}"` };
  }

  private async readOrCreate(source: string, key: string, before: number[], imageFormat: string | undefined, seconds: number): Promise<Buffer> {
    const target = join(this.directory, `${key}.jpg`);
    try {
      const cached = await readFile(target);
      if (jpeg(cached)) return cached;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    // Reuse whichever decoder finishes first; keep two slots and FIFO admission.
    if (this.activeDecoders >= 2) await new Promise<void>(resolve => this.decoderWaiters.push(resolve));
    else this.activeDecoders++;
    let bytes: Buffer;
    try {
      const result = await execute('ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-nostdin', '-threads', '1',
        '-protocol_whitelist', 'file,pipe', '-format_whitelist', imageFormat ?? 'mov,matroska,avi,mpeg,mpegts,ogg',
        ...(imageFormat ? ['-f', imageFormat] : []), ...(seconds ? ['-ss', String(seconds)] : []), '-i', source,
        '-map', '0:v:0', '-frames:v', '1', '-an', '-sn', '-dn', '-filter_threads', '1',
        '-vf', "scale=w='min(480,iw)':h='min(480,ih)':force_original_aspect_ratio=decrease,setsar=1",
        '-threads', '1', '-q:v', '5', '-c:v', 'mjpeg', '-f', 'image2pipe', 'pipe:1',
      ], { encoding: 'buffer', windowsHide: true, timeout: 15_000, maxBuffer: 1024 * 1024 });
      bytes = result.stdout;
    } catch (error) {
      const failure = error as NodeJS.ErrnoException & { killed?: boolean };
      if (failure.code === 'ENOENT') throw new PlatformError('ADAPTER_UNAVAILABLE', '媒体缩略图需要本机 FFmpeg', '安装可调用的 FFmpeg 后重试；原素材仍可查看。', 503);
      throw new PlatformError('VALIDATION_FAILED', failure.killed ? '媒体缩略图提取超时' : '无法读取媒体画面', '重试缩略图或直接查看原素材；确认文件包含可解码的画面。', failure.killed ? 504 : 422);
    } finally {
      const next = this.decoderWaiters.shift();
      if (next) next();
      else this.activeDecoders--;
    }
    if (!jpeg(bytes)) throw new PlatformError('VALIDATION_FAILED', '视频封面没有返回完整图片', '确认视频可以解码后重试。', 422);
    if (JSON.stringify(signature(await stat(source))) !== JSON.stringify(before)) {
      throw new PlatformError('GRAPH_CONFLICT', '视频文件在提取封面期间发生变化', '刷新页面后重试，原素材没有被修改。', 409);
    }
    await mkdir(this.directory, { recursive: true });
    const temporary = join(this.directory, `${key}.${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, bytes);
      await rename(temporary, target);
    } finally { await rm(temporary, { force: true }); }
    return bytes;
  }
}
