import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { PlatformError } from "@acp/contract";
import type { AgentStepContext } from "@acp/sdk";
import { R2T2AsrService } from "./r2t2-asr-service.ts";

const runFile = promisify(execFile);
type Attachment = NonNullable<AgentStepContext["input"]["attachments"]>[number];
type Prepared = { block: string; attachments: Attachment[]; provenance: Record<string, unknown> };

function extension(mime: string): string {
  if (mime.includes("mp4")) return ".mp4";
  if (mime.includes("quicktime")) return ".mov";
  if (mime.includes("webm")) return ".webm";
  if (mime.includes("mpeg")) return ".mp3";
  if (mime.includes("wav")) return ".wav";
  if (mime.includes("flac")) return ".flac";
  if (mime.includes("ogg")) return ".ogg";
  return ".bin";
}

async function command(binary: string, args: string[], timeout = 90_000): Promise<string> {
  try {
    const { stdout } = await runFile(binary, args, { timeout, maxBuffer: 1024 * 1024 });
    return stdout;
  } catch (error) {
    const stderr = String((error as { stderr?: string }).stderr ?? "").trim().slice(-340);
    throw new PlatformError("ADAPTER_UNAVAILABLE", `Agent 参考素材预处理失败：${stderr || String(error)}`, "确认 FFmpeg、R2T2 模型与 T8 节点、所选媒体文件可用。", 503);
  }
}

/** Convert selected audio/video into real model-readable evidence, never synthetic descriptions. */
export async function prepareAgentReference(materialId: string, mime: string, bytes: Buffer): Promise<Prepared> {
  if (!mime.startsWith("audio/") && !mime.startsWith("video/")) throw new PlatformError("VALIDATION_FAILED", `不支持的 Agent 媒体类型 ${mime}`, "选择图片、文本、音频或视频。", 422);
  if (bytes.length > 100 * 1024 * 1024) throw new PlatformError("VALIDATION_FAILED", "Agent 参考素材超过 100 MB", "裁剪后重新引用。", 422);
  const temp = mkdtempSync(join(tmpdir(), "acp-agent-reference-"));
  const source = join(temp, `source${extension(mime)}`);
  const sourceSha = createHash("sha256").update(bytes).digest("hex");
  writeFileSync(source, bytes);
  try {
    const raw = await command("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,width,height,avg_frame_rate:format=duration", "-of", "json", source], 20_000);
    const probe = JSON.parse(raw) as { streams?: Array<{ codec_type?: string; width?: number; height?: number; avg_frame_rate?: string }>; format?: { duration?: string } };
    const duration = Number(probe.format?.duration ?? 0);
    const hasAudio = Boolean(probe.streams?.some((stream) => stream.codec_type === "audio"));
    const hasVideo = Boolean(probe.streams?.some((stream) => stream.codec_type === "video"));
    if (!Number.isFinite(duration) || duration <= 0 || (mime.startsWith("audio/") && !hasAudio) || (mime.startsWith("video/") && !hasVideo)) {
      throw new PlatformError("VALIDATION_FAILED", `参考素材 ${materialId} 无法解码`, "选择可播放的真实音频或视频。", 422);
    }
    const attachments: Attachment[] = [];
    const frameRecords: Array<{ time_seconds: number; sha256: string }> = [];
    const lines = [`[显式引用${hasVideo ? "视频" : "音频"} ${materialId}]`, `源 SHA-256=${sourceSha}；时长=${duration.toFixed(3)} 秒。`];
    if (hasVideo) {
      const video = probe.streams?.find((stream) => stream.codec_type === "video");
      const [rateNumerator, rateDenominator] = String(video?.avg_frame_rate ?? "0/1").split("/").map(Number);
      const frameInterval = rateNumerator && rateDenominator ? rateDenominator / rateNumerator : 0.1;
      const lastSafeTime = Math.max(0, duration - Math.max(frameInterval, 0.03) - 0.05);
      const times = [...new Set([0, lastSafeTime / 3, lastSafeTime * 2 / 3, lastSafeTime].map((value) => Math.max(0, value).toFixed(2)))];
      for (const [index, time] of times.entries()) {
        const frame = join(temp, `frame-${index}.jpg`);
        await command("ffmpeg", ["-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-ss", time, "-i", source, "-frames:v", "1", "-vf", "scale=640:-2", "-q:v", "5", frame], 30_000);
        const image = readFileSync(frame);
        if (image.length < 100 || image[0] !== 0xff || image[1] !== 0xd8) throw new PlatformError("VALIDATION_FAILED", "视频参考帧提取失败", "检查视频编码。", 422);
        const frameSha = createHash("sha256").update(image).digest("hex");
        attachments.push({ material_id: materialId, mime: "image/jpeg", bytes_base64: image.toString("base64"), sha256: frameSha, source_sha256: sourceSha, representation: "video_frame", time_seconds: Number(time) });
        frameRecords.push({ time_seconds: Number(time), sha256: frameSha });
      }
      lines.push(`画面规格=${video?.width ?? 0}×${video?.height ?? 0}；向模型实际附带 ${frameRecords.length} 帧，时间点 ${frameRecords.map((item) => `${item.time_seconds}s`).join("、")}。仅根据这些采样帧判断画面。`);
    }
    let transcript = "";
    let transcriptSha: string | null = null;
    let asrProvenance: Record<string, unknown> | null = null;
    if (hasAudio) {
      const parsed = await new R2T2AsrService().transcribeFile(source, {
        context: process.env.ACP_ASR_CONTEXT ?? "",
        hotwords: process.env.ACP_ASR_HOTWORDS ?? "",
      });
      transcript = parsed.text.trim();
      transcriptSha = createHash("sha256").update(transcript, "utf8").digest("hex");
      asrProvenance = { provider: parsed.provider, model: parsed.model, duration_sec: parsed.duration_sec,
        source_sha256: parsed.source_sha256, timing_precision: parsed.timing_precision, warnings: parsed.warnings };
      lines.push(`完整 ${duration.toFixed(1)} 秒音轨由默认 Confucius4-R2T2 模型通过 T8 节点实际转写${parsed.language ? `（识别语言 ${parsed.language}）` : ""}：${transcript || "未识别到可置信的语音；不能凭此推断乐器或环境音。"}`);
    } else if (hasVideo) {
      lines.push("该视频没有音轨。");
    }
    return { block: lines.join("\n"), attachments, provenance: { material_id: materialId, mime, source_sha256: sourceSha, duration_seconds: duration, preprocessing: ["ffprobe", ...(hasVideo ? ["ffmpeg_frames"] : []), ...(hasAudio ? ["confucius4_r2t2_q8"] : [])], frame_records: frameRecords, transcript_sha256: transcriptSha, transcript_length: transcript.length, asr: asrProvenance } };
  } finally {
    const safeRoot = resolve(tmpdir()) + sep;
    const target = resolve(temp);
    if (target.startsWith(safeRoot) && basename(target).startsWith("acp-agent-reference-")) rmSync(target, { recursive: true, force: true });
  }
}
