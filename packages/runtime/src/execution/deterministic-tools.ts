import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { PlatformError, type GraphNode } from "@acp/contract";

const execFileAsync = promisify(execFile);
import { masterMusicAudio } from "../media/music-audio-postprocess.ts";
import { MUSIC_POSTPRODUCTION_TOOL_TYPES, executeMusicPostproductionTool } from "./music-postproduction-tools.ts";
import type { PortMaterial } from "./node-execution.ts";
export type { PortMaterial } from "./node-execution.ts";
export function intParam(node: GraphNode, name: string, fallback: number, min: number, max: number): number {
  const raw = node.params[name] ?? fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new PlatformError("VALIDATION_FAILED", `${node.title} 的 ${name} 必须是 ${min}–${max} 的整数`, "修改节点参数后重试。", 400);
  }
  return value;
}

export function numberParam(node: GraphNode, name: string, fallback: number, min = 0): number {
  const value = Number(node.params[name] ?? fallback);
  if (!Number.isFinite(value) || value < min) {
    throw new PlatformError("VALIDATION_FAILED", `${node.title} 的 ${name} 必须是不小于 ${min} 的数字`, "修改节点参数后重试。", 400);
  }
  return value;
}

export function mimeExtension(mime: string): string {
  if (mime.includes("jpeg")) return ".jpg";
  if (mime.includes("webp")) return ".webp";
  if (mime.includes("png")) return ".png";
  if (mime.includes("mp4")) return ".mp4";
  if (mime.includes("wav")) return ".wav";
  if (mime.includes("mpeg")) return ".mp3";
  if (mime.includes("audio/mp4")) return ".m4a";
  if (mime.includes("flac")) return ".flac";
  return ".bin";
}

async function ffmpeg(args: string[]): Promise<void> {
  try {
    await execFileAsync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-nostdin", "-y", ...args], { timeout: 120_000, maxBuffer: 8 * 1024 * 1024 });
  } catch (error) {
    const stderr = String((error as { stderr?: string | Buffer })?.stderr ?? "").trim();
    if (/invalid png signature|decoding error|invalid data found when processing input/i.test(stderr)) {
      throw new PlatformError("VALIDATION_FAILED", "输入素材无法解码", "请使用内容真实、格式正确的媒体文件。", 422);
    }
    const detail = stderr.split(/\r?\n/).filter(Boolean).slice(-2).join("；").slice(0, 280) || (error instanceof Error ? error.message.slice(0, 150) : String(error));
    throw new PlatformError("TASK_NOT_RUNNABLE", `媒体处理失败：${detail}`, "检查输入素材、时间范围和工具参数。", 422);
  }
}

export async function mediaInfo(path: string): Promise<{ width: number; height: number; duration: number; hasAudio: boolean }> {
  try {
    const { stdout } = await execFileAsync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,width,height,duration_ts,time_base:format=duration", "-of", "json", path], { timeout: 20_000 });
    const parsed = JSON.parse(stdout) as { streams?: Array<{ codec_type?: string; width?: number; height?: number; duration_ts?: number; time_base?: string }>; format?: { duration?: string } };
    const visual = parsed.streams?.find((stream) => stream.width && stream.height);
    const audio = parsed.streams?.find((stream) => stream.codec_type === "audio");
    const [numerator, denominator] = String(audio?.time_base ?? "").split("/").map(Number);
    const sampleDuration = Number(audio?.duration_ts) * (numerator ?? NaN) / (denominator ?? NaN);
    const duration = !visual && Number.isFinite(sampleDuration) && sampleDuration > 0 ? sampleDuration : Number(parsed.format?.duration ?? 0);
    return { width: visual?.width ?? 0, height: visual?.height ?? 0, duration, hasAudio: Boolean(audio) };
  } catch (error) {
    throw new PlatformError("VALIDATION_FAILED", `无法解析输入媒体：${error instanceof Error ? error.message : String(error)}`, "请提供可解码的真实媒体文件。", 422);
  }
}

const activeTools = new Map<string, AbortController>();
/** Abort only the owned deterministic run. The graph coordinator owns status. */
export function cancelDeterministicTool(runId: string): void { activeTools.get(runId)?.abort(); }
export interface DeterministicToolOptions { runId?: string; signal?: AbortSignal }

export async function executeDeterministicTool(typeId: string, node: GraphNode, inputs: Record<string, PortMaterial>, options: DeterministicToolOptions = {}): Promise<Record<string, { bytes: Buffer; mime: string; metadata?: Record<string, unknown> }>> {
    const controller = new AbortController();
    const abort = () => controller.abort();
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) controller.abort();
    if (options.runId) activeTools.set(options.runId, controller);
    const temp = mkdtempSync(join(tmpdir(), "acp-node-tool-"));
    const inputPath = (port: string): string => {
      const material = inputs[port];
      if (!material) throw new PlatformError("PAUSE_MISSING_MATERIAL", `${node.title} 缺少 ${port}`, "连接必填输入。", 422);
      const path = join(temp, `input-${port}${mimeExtension(material.mime_type)}`);
      writeFileSync(path, material.bytes);
      return path;
    };
    const generated: Record<string, { bytes: Buffer; mime: string; metadata?: Record<string, unknown> }> = {};
    const capture = (port: string, path: string, mime: string, metadata?: Record<string, unknown>) => { generated[port] = { bytes: readFileSync(path), mime, metadata }; };
    try {
      controller.signal.throwIfAborted();
      if (typeId === "tool.audio.master") {
        const source = inputPath("audio");
        const output = join(temp, "master.wav");
        try {
          const result = await masterMusicAudio({ inPath: source, outPath: output, workDir: temp,
            target_lufs: Number(node.params.target_lufs ?? -16), target_true_peak_dbtp: Number(node.params.target_true_peak_dbtp ?? -1.5), target_lra_lu: Number(node.params.target_lra_lu ?? 11), signal: controller.signal });
          controller.signal.throwIfAborted();
          const { path: _path, ...measurement } = result;
          const report = { schema_version: 1, processing: "ffmpeg.two_pass_loudnorm", source_material_id: inputs.audio!.material_id, ...measurement };
          capture("audio", output, "audio/wav", { adapter: "ffmpeg", ...report });
          generated.report = { bytes: Buffer.from(JSON.stringify(report, null, 2), "utf8"), mime: "application/json", metadata: { adapter: "ffmpeg", source_material_id: inputs.audio!.material_id, requires_review: true, business_stage3_approved: false } };
        } catch (error) {
          if (controller.signal.aborted) throw new PlatformError("TASK_NOT_RUNNABLE", "音频母带处理已取消", "重新提交时将创建新候选。", 409);
          if (error instanceof PlatformError) throw error;
          const cause = error as { code?: string; message?: string };
          if (cause.code === "ENOENT") throw new PlatformError("ADAPTER_UNAVAILABLE", "缺少本地 FFmpeg 或 FFprobe", "安装可调用的音频处理工具。", 503);
          throw new PlatformError("VALIDATION_FAILED", `母带候选未通过处理或检测：${String(cause.message ?? error).slice(0, 240)}`, "检查可解码的单声道或双声道音频、目标参数及实测结果。", 422);
        }
      } else if (MUSIC_POSTPRODUCTION_TOOL_TYPES.has(typeId)) {
        // Stems, stem mix/master and the review listening copy: products return here and are committed with lineage by the caller.
        try {
          Object.assign(generated, await executeMusicPostproductionTool(typeId, node, inputs, { workDir: temp, inputPath, signal: controller.signal }));
        } catch (error) {
          if (controller.signal.aborted) throw new PlatformError("TASK_NOT_RUNNABLE", `${node.title} 已取消`, "重新提交时将创建新候选。", 409);
          throw error;
        }
      } else if (typeId === "tool.image.erase") {
        const source = inputPath("image");
        const mask = inputPath("mask");
        const method = String(node.params.method ?? "telea");
        if (method !== "telea" && method !== "ns") throw new PlatformError("VALIDATION_FAILED", "图像消除算法只支持 telea 或 ns", "选择可用算法。", 422);
        const radius = intParam(node, "radius", 3, 1, 50);
        const output = join(temp, "erased.png");
        const report = join(temp, "erase-report.json");
        try {
          await execFileAsync("python", [fileURLToPath(new URL("../media/image-erase.py", import.meta.url)), source, mask, output, report, method, String(radius)], { timeout: 120_000, maxBuffer: 1024 * 1024, env: { ...process.env, PYTHONIOENCODING: "utf-8" } });
        } catch (error) {
          const detail = String((error as { stderr?: string | Buffer })?.stderr ?? error).trim().split(/\r?\n/).at(-1) ?? "图像消除失败";
          if (/No module named ['"]?cv2|ENOENT/i.test(detail)) throw new PlatformError("ADAPTER_UNAVAILABLE", "缺少本地图像消除运行环境", "安装可用的 Python 和 OpenCV。", 503);
          throw new PlatformError("VALIDATION_FAILED", `图像消除失败：${detail.slice(0, 200)}`, "检查原图、遮罩尺寸与选区。", 422);
        }
        const info = JSON.parse(readFileSync(report, "utf8")) as Record<string, unknown>;
        capture("image", output, "image/png", { adapter: "opencv", ...info });
      } else if (typeId === "tool.image.grid") {
        const path = inputPath("image");
        const { width, height } = await mediaInfo(path);
        const rows = intParam(node, "rows", 2, 1, 9);
        const columns = intParam(node, "columns", 2, 1, 9);
        if (!width || !height || rows * columns > 9 || rows > height || columns > width) {
          throw new PlatformError("VALIDATION_FAILED", "分宫格最多支持 9 格，且图片尺寸必须容纳每一格", "调整行列数或输入图片。", 422);
        }
        for (let row = 0; row < rows; row++) for (let col = 0; col < columns; col++) {
          const x = Math.floor(width * col / columns);
          const y = Math.floor(height * row / rows);
          const w = Math.floor(width * (col + 1) / columns) - x;
          const h = Math.floor(height * (row + 1) / rows) - y;
          const port = `cell_${row * columns + col + 1}`;
          const out = join(temp, `${port}.png`);
          await ffmpeg(["-i", path, "-vf", `crop=${w}:${h}:${x}:${y}:exact=1`, "-frames:v", "1", out]);
          capture(port, out, "image/png");
        }
      } else if (typeId === "tool.image.collage") {
        const ports = ["image_1", "image_2", "image_3", "image_4"].filter((port) => inputs[port]);
        if (ports.length < 2) throw new PlatformError("PAUSE_MISSING_MATERIAL", "图片拼接至少需要两张图片", "连接 image_1 和 image_2。", 422);
        const paths = ports.map(inputPath);
        const sizes = await Promise.all(paths.map(mediaInfo));
        const layout = String(node.params.layout ?? "horizontal");
        if (layout !== "horizontal" && layout !== "vertical") throw new PlatformError("VALIDATION_FAILED", `不支持布局 ${layout}`, "选择 horizontal 或 vertical。", 422);
        const common = layout === "horizontal" ? Math.max(...sizes.map((size) => size.height)) : Math.max(...sizes.map((size) => size.width));
        const filters = ports.map((_, i) => `[${i}:v]scale=${layout === "horizontal" ? "-1:" + common : common + ":-1"}[v${i}]`);
        filters.push(`${ports.map((_, i) => `[v${i}]`).join("")}${layout === "horizontal" ? "hstack" : "vstack"}=inputs=${ports.length}[out]`);
        const out = join(temp, "collage.png");
        await ffmpeg([...paths.flatMap((path) => ["-i", path]), "-filter_complex", filters.join(";"), "-map", "[out]", "-frames:v", "1", out]);
        capture("image", out, "image/png");
      } else if (typeId === "tool.image.crop_resize") {
        const path = inputPath("image");
        const size = await mediaInfo(path);
        const mode = String(node.params.mode ?? "resize");
        let filter: string;
        if (mode === "crop") {
          const x = intParam(node, "x", 0, 0, size.width);
          const y = intParam(node, "y", 0, 0, size.height);
          const w = intParam(node, "width", size.width - x, 1, size.width);
          const h = intParam(node, "height", size.height - y, 1, size.height);
          if (x + w > size.width || y + h > size.height) throw new PlatformError("VALIDATION_FAILED", "裁剪区域超出原图", "缩小区域或移动起点。", 422);
          filter = `crop=${w}:${h}:${x}:${y}:exact=1`;
        } else if (mode === "resize") {
          const w = intParam(node, "width", size.width, 1, 8192);
          const h = intParam(node, "height", size.height, 1, 8192);
          const aspectRatio = String(node.params.aspect_ratio ?? "free");
          if (aspectRatio !== "free" && aspectRatio !== "source") throw new PlatformError("VALIDATION_FAILED", `不支持比例模式 ${aspectRatio}`, "选择自由尺寸或保持原图比例。", 422);
          if (aspectRatio === "source" && Math.abs(w / h - size.width / size.height) > 0.01) {
            throw new PlatformError("VALIDATION_FAILED", "目标宽高与原图比例不一致", "调整目标宽高，或选择自由尺寸。", 422);
          }
          filter = `scale=${w}:${h}:flags=lanczos`;
        } else throw new PlatformError("VALIDATION_FAILED", `不支持模式 ${mode}`, "选择 crop 或 resize。", 422);
        const out = join(temp, "image.png");
        await ffmpeg(["-i", path, "-vf", filter, "-frames:v", "1", out]);
        capture("image", out, "image/png");
      } else if (typeId === "tool.video.frames") {
        const path = inputPath("video");
        const size = await mediaInfo(path);
        const start = numberParam(node, "time_seconds", 0);
        const count = intParam(node, "count", 1, 1, 9);
        const interval = numberParam(node, "interval_seconds", 1, 0.001);
        for (let i = 0; i < count; i++) {
          const at = start + i * interval;
          if (size.duration && at >= size.duration) throw new PlatformError("VALIDATION_FAILED", `抽帧时间 ${at}s 超出视频时长 ${size.duration}s`, "调整时间点或抽帧数量。", 422);
          const port = `frame_${i + 1}`;
          const out = join(temp, `${port}.png`);
          await ffmpeg(["-ss", String(at), "-i", path, "-frames:v", "1", out]);
          capture(port, out, "image/png");
        }
      } else if (typeId === "tool.video.trim") {
        const path = inputPath("video");
        const start = numberParam(node, "start_seconds", 0);
        const end = node.params.end_seconds == null ? null : numberParam(node, "end_seconds", 0);
        if (end !== null && end <= start) throw new PlatformError("VALIDATION_FAILED", "结束时间必须晚于开始时间", "调整视频裁剪范围。", 422);
        const videoCodec = String(node.params.video_codec ?? "h264");
        if (videoCodec !== "h264" && videoCodec !== "hevc") throw new PlatformError("VALIDATION_FAILED", `不支持视频编码 ${videoCodec}`, "选择 h264 或 hevc。", 422);
        const crf = intParam(node, "crf", 23, 0, 51);
        const out = join(temp, "video.mp4");
        await ffmpeg(["-ss", String(start), "-i", path, ...(end === null ? [] : ["-t", String(end - start)]), "-map", "0:v:0", "-map", "0:a?", "-c:v", videoCodec === "hevc" ? "libx265" : "libx264", "-crf", String(crf), "-pix_fmt", "yuv420p", "-c:a", "aac", "-movflags", "+faststart", out]);
        capture("video", out, "video/mp4");
      } else if (typeId === "tool.video.extract_audio") {
        const path = inputPath("video");
        if (!(await mediaInfo(path)).hasAudio) throw new PlatformError("VALIDATION_FAILED", "输入视频不含音轨", "连接包含实际音轨的视频。", 422);
        const out = join(temp, "audio.wav");
        await ffmpeg(["-i", path, "-map", "0:a:0", "-vn", "-c:a", "pcm_s16le", out]);
        capture("audio", out, "audio/wav");
      } else if (typeId === "tool.audio.trim") {
        const path = inputPath("audio");
        const start = numberParam(node, "start_seconds", 0);
        const end = node.params.end_seconds == null ? null : numberParam(node, "end_seconds", 0);
        if (end !== null && end <= start) throw new PlatformError("VALIDATION_FAILED", "结束时间必须晚于开始时间", "调整音频裁剪范围。", 422);
        const format = String(node.params.format ?? "wav");
        const bitDepth = intParam(node, "bit_depth", 16, 16, 24);
        if (![16, 24].includes(bitDepth) || (node.params.bit_depth !== undefined && format !== "wav")) {
          throw new PlatformError("VALIDATION_FAILED", "bit_depth 仅支持 WAV 的 16 或 24 位输出", "使用 WAV 及 bit_depth=16 或 24；其他格式不填写该参数。", 422);
        }
        const formats: Record<string, { filename: string; codec: string; mime: string }> = {
          wav: { filename: "audio.wav", codec: bitDepth === 24 ? "pcm_s24le" : "pcm_s16le", mime: "audio/wav" },
          mp3: { filename: "audio.mp3", codec: "libmp3lame", mime: "audio/mpeg" },
          aac: { filename: "audio.m4a", codec: "aac", mime: "audio/mp4" },
        };
        const selected = formats[format];
        if (!selected) throw new PlatformError("VALIDATION_FAILED", `不支持音频格式 ${format}`, "选择 wav、mp3 或 aac。", 422);
        const out = join(temp, selected.filename);
        await ffmpeg(["-ss", String(start), "-i", path, ...(end === null ? [] : ["-t", String(end - start)]), "-c:a", selected.codec, out]);
        capture("audio", out, selected.mime);
      } else throw new PlatformError("ADAPTER_UNAVAILABLE", `${node.title} 没有本地确定性执行器`, "选择已支持的本地媒体工具。", 503);
      controller.signal.throwIfAborted();
      return generated;
    } finally {
      options.signal?.removeEventListener("abort", abort);
      if (options.runId && activeTools.get(options.runId) === controller) activeTools.delete(options.runId);
      // The only recursively removed path is the just-created task directory.
      const safeRoot = resolve(tmpdir()) + sep;
      const safeTarget = resolve(temp);
      if (safeTarget.startsWith(safeRoot) && basename(safeTarget).startsWith("acp-node-tool-")) {
        await rm(safeTarget, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      }
    }
  }
