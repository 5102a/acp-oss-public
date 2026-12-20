import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PlatformError } from "@acp/contract";
import { ffmpeg, ffprobe } from "./ff.ts";

export interface NormalizedGeneratedVideo {
  bytes: Buffer;
  source: { width: number; height: number; duration_seconds: number };
  final: { width: number; height: number; duration_seconds: number };
  transformed: boolean;
}

/** Keep the provider's raw WorkItem asset; normalize only the graph node's deliverable. */
export async function normalizeGeneratedVideo(bytes: Buffer, target: { width: number; height: number; duration_seconds: number }): Promise<NormalizedGeneratedVideo> {
  const dir = mkdtempSync(join(tmpdir(), "acp-generated-video-"));
  try {
    const input = join(dir, "source.mp4");
    const output = join(dir, "final.mp4");
    writeFileSync(input, bytes);
    const raw = await ffprobe(input);
    if (raw.kind !== "video" || !raw.width || !raw.height || !raw.duration_sec) {
      throw new PlatformError("GRAPH_INVALID", "生成工作流返回的视频无法解码", "核对工作流视频输出。", 502);
    }
    const source = { width: raw.width, height: raw.height, duration_seconds: raw.duration_sec };
    const fpsTolerance = raw.fps ? 1 / raw.fps + 0.01 : 0.06;
    if (raw.duration_sec < target.duration_seconds - fpsTolerance) {
      throw new PlatformError("GRAPH_INVALID", `生成视频只有 ${raw.duration_sec.toFixed(2)} 秒，短于要求的 ${target.duration_seconds.toFixed(2)} 秒`, "检查工作流时长映射或重新生成。", 502);
    }
    const dimensionsDiffer = raw.width !== target.width || raw.height !== target.height;
    const durationDiffers = Math.abs(raw.duration_sec - target.duration_seconds) > 0.005;
    if (!dimensionsDiffer && !durationDiffers) return { bytes, source, final: source, transformed: false };
    const filters = dimensionsDiffer
      ? ["-vf", `scale=${target.width}:${target.height}:force_original_aspect_ratio=increase,crop=${target.width}:${target.height}`]
      : [];
    await ffmpeg(["-loglevel", "error", "-i", input, "-t", target.duration_seconds.toFixed(2), "-map", "0:v:0", "-map", "0:a?", ...filters,
      "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", output], { timeoutMs: 180_000 });
    const normalized = await ffprobe(output);
    if (normalized.width !== target.width || normalized.height !== target.height || !normalized.duration_sec || Math.abs(normalized.duration_sec - target.duration_seconds) > fpsTolerance) {
      throw new PlatformError("GRAPH_INVALID", "生成视频规格校正后仍未满足设置", "检查源视频和编码器输出。", 502);
    }
    return { bytes: readFileSync(output), source, final: { width: normalized.width, height: normalized.height, duration_seconds: normalized.duration_sec }, transformed: true };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
