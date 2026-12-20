import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { ffmpeg, ffprobe } from "../media/ff.ts";
import {
  localVisionImageReviewer,
  type OmniGatewayHooks,
  type OmniMediaItem,
} from "../media/omni-gateway-reviewer.ts";

/**
 * Generic Strong Visual Checklist Gate (fps/4 contact sheets + boundary seams + deterministic pixel split-screen detector).
 * Works for any drama/video production regardless of theme, duration, fps, or segment count.
 */
export const VISUAL_CHECKLIST_ITEMS = [
  {
    id: "C1_NO_SPLIT_SCREEN",
    title: "无分屏/拼贴/画中画",
    rule: "任意帧不得出现上下分屏、左右分屏、多格漫画拼贴、画中画、硬分割线或将远景与特写硬拼在同一画面。",
  },
  {
    id: "C2_NO_CLIPPING_PHASING",
    title: "无穿模/穿透",
    rule: "人物或肢体不得穿过柜台、桌椅、墙体、门框或其他刚性物体。",
  },
  {
    id: "C3_NO_STIFF_SLIDING",
    title: "无僵硬平移/肢体畸变",
    rule: "不得出现无步态僵硬平移滑步、手臂/五官异常拉长变形、或凭空悬浮的断手/残肢。",
  },
  {
    id: "C4_NO_HEAD_CROP_OR_MORPH",
    title: "无意外裁头与手持物/道具因果突变",
    rule: "主要人物或说话人头部不得被意外裁出画外；手持物与道具必须符合动作因果连续性（例如手中原本拿着卡片/书本时，不得毫无放下或递接动作就瞬间变成端茶杯/喝茶；茶杯、食物、桌面陈设不得凭空冒出、消失或突变材质）。",
  },
  {
    id: "C5_BACKGROUND_INTEGRITY",
    title: "场景空间结构完整",
    rule: "室内外空间边界与建筑结构保持合理一致，不得出现墙体/门窗溶解、室内场景无故变成室外马路等严重穿帮。",
  },
  {
    id: "C6_CROSS_SEGMENT_CONTINUITY",
    title: "单段稳健与跨段衔接连续",
    rule: "单个镜头段内不得出现突兀无关的碎切；相邻段首尾的人物站位/左右关系、朝向、主要道具与场景光影需连贯衔接，无空间瞬移。",
  },
  {
    id: "C7_CHARACTER_COUNT_LOCK",
    title: "画面人数与角色数严格锁定",
    rule: "每一帧的人物数量必须严格符合本段分镜设定的角色数（例如双人戏每帧最多 2 人），严禁凭空出现第三个人、多余路人、或人物头后长出多余人头/影子分身。",
  },
  {
    id: "C8_SUBTITLE_AUDIO_SYNC",
    title: "字幕与声音时间同步",
    rule: "画面字幕出现与消失的时间必须与实际人声说话起止同步，不得出现字幕已显示但音轨静音、或声音早已说完但字幕迟到/残留的明显不同步。",
  },
] as const;

export type VisualChecklistItemId = (typeof VISUAL_CHECKLIST_ITEMS)[number]["id"];
export type VisualCheckResultState = "pass" | "fail" | "cannot_judge";

export interface SplitScreenDetectionResult {
  split: boolean;
  skipped: boolean;
  orientation: "horizontal" | "vertical" | null;
  position_ratio: number | null;
  score: number;
  span_coverage: number;
  reason: string;
}

export interface DialogueCueWindow {
  speaker?: string;
  text: string;
  /** Offset in seconds relative to the start of the segment (or absolute if segment starts at 0). */
  start_sec: number;
  end_sec: number;
}

export interface VideoSegmentWindow {
  segment_id: string;
  start_sec: number;
  end_sec: number;
  expected_characters?: string[];
  action?: string;
  dialogue?: DialogueCueWindow[];
}

export interface AudioSpeechWindow {
  start_sec: number;
  end_sec: number;
}

export interface DialogueAudioSyncHit {
  segment_id: string;
  cue_index: number;
  text: string;
  planned_start_sec: number;
  planned_end_sec: number;
  nearest_speech_start_sec: number | null;
  onset_drift_sec: number | null;
  speech_overlap_ratio: number;
  reason: string;
}

export interface PixelSplitHit {
  segment_id: string;
  timestamp_sec: number;
  orientation: "horizontal" | "vertical";
  position_ratio: number;
  score: number;
  span_coverage: number;
}

export interface ExtractedSegmentEvidence {
  segment_id: string;
  start_sec: number;
  end_sec: number;
  expected_characters?: string[];
  action?: string;
  dialogue?: DialogueCueWindow[];
  contact_sheet_jpeg: Buffer;
  frame_count: number;
  audio_speech_windows: AudioSpeechWindow[];
  audio_sync_hits: DialogueAudioSyncHit[];
}

export interface ExtractedSeamPairEvidence {
  left_segment_id: string;
  right_segment_id: string;
  seam_jpeg: Buffer;
}

export interface FpsQuarterEvidence {
  source_fps: number;
  sample_fps: number;
  fps_divisor: number;
  duration_sec: number;
  segments: ExtractedSegmentEvidence[];
  seam_pairs: ExtractedSeamPairEvidence[];
  pixel_split_hits: PixelSplitHit[];
}

export interface VisualChecklistCheckEntry {
  result: VisualCheckResultState;
  timestamps_sec: number[];
  evidence: string;
}

export interface VisualChecklistSegmentReport {
  segment_id: string;
  start_sec: number;
  end_sec: number;
  passed: boolean;
  checks: Record<VisualChecklistItemId, VisualChecklistCheckEntry>;
}

export interface VisualChecklistReport {
  schema: "acp-visual-checklist-gate-v1";
  source_fps: number;
  sample_fps: number;
  fps_divisor: number;
  duration_sec: number;
  passed: boolean;
  failed_segment_ids: string[];
  failed_item_ids: VisualChecklistItemId[];
  pixel_split_hits: PixelSplitHit[];
  audio_sync_hits: DialogueAudioSyncHit[];
  segments: VisualChecklistSegmentReport[];
  summary: string;
  reviewer_model: string | null;
}

export interface VisualChecklistReviewer {
  reviewMedia(
    input: { text: string; items: OmniMediaItem[] },
    hooks: OmniGatewayHooks,
    opts?: { timeoutMs?: number },
  ): Promise<{ value: unknown; returned_model?: string }>;
}

const FFMPEG_SAFE_ENV = () => ({
  PATH: process.env.PATH,
  SystemRoot: process.env.SystemRoot,
  WINDIR: process.env.WINDIR,
  TEMP: process.env.TEMP,
  TMP: process.env.TMP,
});

/**
 * Deterministically extract the final decoded frame of an MP4 video as PNG bytes.
 * Returns null if the bytes are not a decodable MP4 (e.g., synthetic mock buffers in unit tests).
 */
export function extractVideoTailFramePng(videoBytes: Buffer): Buffer | null {
  if (!Buffer.isBuffer(videoBytes) || videoBytes.length < 256) return null;
  const dir = mkdtempSync(join(tmpdir(), "acp-v1-tail-"));
  try {
    const mp4Path = join(dir, "seg.mp4");
    const pngPath = join(dir, "tail.png");
    writeFileSync(mp4Path, videoBytes);
    execFileSync(
      "ffmpeg",
      [
        "-y", "-v", "error", "-nostdin",
        "-sseof", "-0.12",
        "-i", mp4Path,
        "-update", "1",
        "-frames:v", "1",
        pngPath,
      ],
      { windowsHide: true, timeout: 20_000, env: FFMPEG_SAFE_ENV() },
    );
    const png = readFileSync(pngPath);
    return png.length > 64 ? png : null;
  } catch {
    return null;
  } finally {
    safeRmTemp(dir, "acp-v1-tail-");
  }
}

const NOOP_OMNI_HOOKS: OmniGatewayHooks = {
  beforeUpload() {},
  beforeRequest() {},
  onResponse() {},
};

function safeRmTemp(dir: string, prefix: string): void {
  const target = resolve(dir);
  if (target.startsWith(resolve(tmpdir()) + sep) && basename(target).startsWith(prefix)) {
    try {
      rmSync(target, { recursive: true, force: true });
    } catch {
      /* ignore cleanup errors */
    }
  }
}

/**
 * Deterministic pixel-level split-screen / collage seam detector.
 * Decodes any PNG/JPEG/WebP into a fixed 320x180 RGB24 grid via ffmpeg pipe and
 * detects full-span horizontal or vertical hard panel boundaries or divider bars.
 */
export function detectSplitScreenSeam(imageBytes: Buffer): SplitScreenDetectionResult {
  if (!Buffer.isBuffer(imageBytes) || imageBytes.length < 128) {
    return { split: false, skipped: true, orientation: null, position_ratio: null, score: 0, span_coverage: 0, reason: "image_too_small" };
  }
  const W = 320;
  const H = 180;
  let rgb: Buffer;
  try {
    rgb = execFileSync(
      "ffmpeg",
      [
        "-v", "error", "-nostdin", "-threads", "1", "-filter_threads", "1",
        "-protocol_whitelist", "pipe", "-i", "pipe:0",
        "-vf", `scale=${W}:${H}:flags=area,format=rgb24`,
        "-frames:v", "1", "-f", "rawvideo", "pipe:1",
      ],
      {
        input: imageBytes,
        windowsHide: true,
        timeout: 15_000,
        killSignal: "SIGKILL",
        maxBuffer: W * H * 3 + 65_536,
        env: FFMPEG_SAFE_ENV(),
      },
    );
  } catch {
    return { split: false, skipped: true, orientation: null, position_ratio: null, score: 0, span_coverage: 0, reason: "decode_unavailable" };
  }
  if (rgb.length !== W * H * 3) {
    return { split: false, skipped: true, orientation: null, position_ratio: null, score: 0, span_coverage: 0, reason: "unexpected_buffer_size" };
  }

  const pxDiff = (idxA: number, idxB: number): number =>
    (Math.abs(rgb[idxA]! - rgb[idxB]!) +
      Math.abs(rgb[idxA + 1]! - rgb[idxB + 1]!) +
      Math.abs(rgb[idxA + 2]! - rgb[idxB + 2]!)) / 3;

  const scanAxis = (
    orientation: "horizontal" | "vertical",
    axisLen: number,
    spanLen: number,
    offsetOf: (a: number, s: number) => number,
  ): SplitScreenDetectionResult => {
    const start = Math.floor(axisLen * 0.2);
    const end = Math.ceil(axisLen * 0.8);
    let best: SplitScreenDetectionResult = {
      split: false,
      skipped: false,
      orientation: null,
      position_ratio: null,
      score: 0,
      span_coverage: 0,
      reason: "no_seam_detected",
    };

    for (let a = start; a <= end; a++) {
      if (a < 3 || a + 3 >= axisLen) continue;
      // 1) Check sharp cross-seam jump across a 1px or 2px boundary (handles both zero-gap split and 1-3px hairline)
      for (const gap of [1, 2, 3]) {
        if (a - gap - 1 < 0 || a + gap + 1 >= axisLen) continue;
        let crossSum = 0;
        let localSum = 0;
        let strongCols = 0;
        const t1End = Math.floor(spanLen / 3);
        const t2End = Math.floor((spanLen * 2) / 3);
        let strongT1 = 0, strongT2 = 0, strongT3 = 0;
        for (let s = 0; s < spanLen; s++) {
          const cross = pxDiff(offsetOf(a - 1, s), offsetOf(a + gap - 1, s));
          const locA = pxDiff(offsetOf(a - 2, s), offsetOf(a - 1, s));
          const locB = pxDiff(offsetOf(a + gap - 1, s), offsetOf(a + gap, s));
          const loc = 0.5 * (locA + locB);
          crossSum += cross;
          localSum += loc;
          if (cross >= 24 && cross >= Math.max(14, loc * 2.4)) {
            strongCols++;
            if (s < t1End) strongT1++;
            else if (s < t2End) strongT2++;
            else strongT3++;
          }
        }
        const crossMean = crossSum / spanLen;
        const localMean = localSum / spanLen;
        const ratio = crossMean / Math.max(3.5, localMean);
        const coverage = strongCols / spanLen;
        const minThirdCov = Math.min(
          strongT1 / Math.max(1, t1End),
          strongT2 / Math.max(1, t2End - t1End),
          strongT3 / Math.max(1, spanLen - t2End),
        );
        const score = Number((ratio * coverage).toFixed(3));
        const posRatio = a / axisLen;
        const inCentralSplitBand = posRatio >= 0.3 && posRatio <= 0.7;
        // A true split-screen seam spans all three thirds of the frame; architectural edges (pillars, tabletops) stop in one third.
        const isSplit =
          minThirdCov >= 0.38 &&
          ((coverage >= 0.72 && ratio >= 4.2 && crossMean >= 34) ||
            (inCentralSplitBand && coverage >= 0.56 && score >= 4.8 && crossMean >= 30));
        if (score > best.score || (isSplit && !best.split)) {
          best = {
            split: isSplit,
            skipped: false,
            orientation,
            position_ratio: Number((a / axisLen).toFixed(3)),
            score,
            span_coverage: Number(coverage.toFixed(3)),
            reason: isSplit
              ? `${orientation}_split_seam_at_${Math.round((a / axisLen) * 100)}pct`
              : "below_threshold",
          };
        }
      }

      // 2) Check explicit uniform solid divider bar (black/white/gray strip spanning >=85% of frame)
      let meanR = 0, meanG = 0, meanB = 0;
      for (let s = 0; s < spanLen; s++) {
        const o = offsetOf(a, s);
        meanR += rgb[o]!;
        meanG += rgb[o + 1]!;
        meanB += rgb[o + 2]!;
      }
      meanR /= spanLen;
      meanG /= spanLen;
      meanB /= spanLen;
      let devSum = 0;
      let contrastCols = 0;
      for (let s = 0; s < spanLen; s++) {
        const o = offsetOf(a, s);
        devSum += (Math.abs(rgb[o]! - meanR) + Math.abs(rgb[o + 1]! - meanG) + Math.abs(rgb[o + 2]! - meanB)) / 3;
        const cUp = pxDiff(o, offsetOf(a - 2, s));
        const cDown = pxDiff(o, offsetOf(a + 2, s));
        if (cUp >= 26 && cDown >= 26) contrastCols++;
      }
      const rowDev = devSum / spanLen;
      const barCoverage = contrastCols / spanLen;
      if (rowDev <= 7.5 && barCoverage >= 0.85) {
        return {
          split: true,
          skipped: false,
          orientation,
          position_ratio: Number((a / axisLen).toFixed(3)),
          score: Number((10 * barCoverage).toFixed(3)),
          span_coverage: Number(barCoverage.toFixed(3)),
          reason: `${orientation}_divider_bar_at_${Math.round((a / axisLen) * 100)}pct`,
        };
      }
    }
    return best;
  };

  const horiz = scanAxis("horizontal", H, W, (y, x) => (y * W + x) * 3);
  if (horiz.split) return horiz;
  const vert = scanAxis("vertical", W, H, (x, y) => (y * W + x) * 3);
  if (vert.split) return vert;
  return horiz.score >= vert.score ? horiz : vert;
}

/**
 * Deterministically extract active audio/speech windows from a video slice using ffmpeg silencedetect.
 * Returns windows in seconds relative to the slice start (0..durationSec).
 */
export function detectAudioSpeechWindows(
  videoPath: string,
  startSec: number,
  durationSec: number,
  options: { noiseDb?: number; minSilenceSec?: number } = {},
): AudioSpeechWindow[] {
  const noiseDb = options.noiseDb ?? -30;
  const minSilenceSec = options.minSilenceSec ?? 0.25;
  const res = spawnSync(
    "ffmpeg",
    [
      "-v", "info", "-nostdin",
      "-ss", startSec.toFixed(3),
      "-t", durationSec.toFixed(3),
      "-i", videoPath,
      "-af", `silencedetect=noise=${noiseDb}dB:d=${minSilenceSec}`,
      "-f", "null", "-",
    ],
    { windowsHide: true, timeout: 30_000, encoding: "utf8", env: FFMPEG_SAFE_ENV() },
  );
  const stderr = typeof res.stderr === "string" ? res.stderr : "";
  if (!stderr || !/Audio:/i.test(stderr)) return [];
  return parseSilenceDetectToSpeechWindows(stderr, durationSec);
}

export function parseSilenceDetectToSpeechWindows(stderr: string, durationSec: number): AudioSpeechWindow[] {
  if (!stderr || durationSec <= 0) return [];
  const silences: Array<{ start: number; end: number }> = [];
  let curStart: number | null = null;
  for (const line of stderr.split(/\r?\n/)) {
    const ms = /silence_start:\s*([0-9.]+)/.exec(line);
    if (ms) {
      curStart = Number(ms[1]);
      continue;
    }
    const me = /silence_end:\s*([0-9.]+)/.exec(line);
    if (me) {
      const end = Number(me[1]);
      silences.push({ start: curStart ?? 0, end });
      curStart = null;
    }
  }
  if (curStart !== null) silences.push({ start: curStart, end: durationSec });
  const speech: AudioSpeechWindow[] = [];
  let cursor = 0;
  for (const s of silences.sort((a, b) => a.start - b.start)) {
    const st = Math.max(0, Math.min(durationSec, s.start));
    const en = Math.max(st, Math.min(durationSec, s.end));
    if (st - cursor >= 0.08) {
      speech.push({ start_sec: Number(cursor.toFixed(3)), end_sec: Number(st.toFixed(3)) });
    }
    cursor = Math.max(cursor, en);
  }
  if (durationSec - cursor >= 0.08) {
    speech.push({ start_sec: Number(cursor.toFixed(3)), end_sec: Number(durationSec.toFixed(3)) });
  }
  return speech;
}

/**
 * Deterministically check whether planned subtitle/dialogue cues align with actual audio speech activity.
 * Flags any cue with onset drift > maxOnsetDriftSec (default 0.65s) or active-audio overlap < minOverlapRatio (default 0.55).
 */
export function checkDialogueAudioSync(
  segmentId: string,
  segmentOffsetSec: number,
  dialogue: readonly DialogueCueWindow[],
  speechWindows: readonly AudioSpeechWindow[],
  options: { maxOnsetDriftSec?: number; minOverlapRatio?: number } = {},
): DialogueAudioSyncHit[] {
  if (!dialogue.length) return [];
  const maxDrift = options.maxOnsetDriftSec ?? 1.15;
  const minOverlap = options.minOverlapRatio ?? 0.4;
  const hits: DialogueAudioSyncHit[] = [];

  for (const [i, cue] of dialogue.entries()) {
    const dur = Math.max(0.05, cue.end_sec - cue.start_sec);
    let overlap = 0;
    let nearestStart: number | null = null;
    let bestDrift = Infinity;
    for (const sw of speechWindows) {
      const ovStart = Math.max(cue.start_sec, sw.start_sec);
      const ovEnd = Math.min(cue.end_sec, sw.end_sec);
      if (ovEnd > ovStart) overlap += ovEnd - ovStart;
      // Onset drift: if audio is already active before cue.start_sec and continues into cue, drift is 0
      if (sw.start_sec <= cue.start_sec && sw.end_sec >= cue.start_sec + 0.15) {
        bestDrift = 0;
        nearestStart = sw.start_sec;
      } else {
        const d = Math.abs(sw.start_sec - cue.start_sec);
        if (d < bestDrift) {
          bestDrift = d;
          nearestStart = sw.start_sec;
        }
      }
    }
    const overlapRatio = Number((overlap / dur).toFixed(3));
    const drift = Number.isFinite(bestDrift) ? Number(bestDrift.toFixed(3)) : null;
    if (speechWindows.length === 0) {
      hits.push({
        segment_id: segmentId,
        cue_index: i,
        text: cue.text,
        planned_start_sec: Number((segmentOffsetSec + cue.start_sec).toFixed(2)),
        planned_end_sec: Number((segmentOffsetSec + cue.end_sec).toFixed(2)),
        nearest_speech_start_sec: null,
        onset_drift_sec: null,
        speech_overlap_ratio: 0,
        reason: `第${i + 1}句字幕(${(segmentOffsetSec + cue.start_sec).toFixed(2)}–${(segmentOffsetSec + cue.end_sec).toFixed(2)}s)期间未检测到有效人声`,
      });
    } else if ((drift !== null && drift > maxDrift) || overlapRatio < minOverlap) {
      hits.push({
        segment_id: segmentId,
        cue_index: i,
        text: cue.text,
        planned_start_sec: Number((segmentOffsetSec + cue.start_sec).toFixed(2)),
        planned_end_sec: Number((segmentOffsetSec + cue.end_sec).toFixed(2)),
        nearest_speech_start_sec: nearestStart !== null ? Number((segmentOffsetSec + nearestStart).toFixed(2)) : null,
        onset_drift_sec: drift,
        speech_overlap_ratio: overlapRatio,
        reason: `第${i + 1}句字幕(${(segmentOffsetSec + cue.start_sec).toFixed(2)}–${(segmentOffsetSec + cue.end_sec).toFixed(2)}s)与实际发声不同步(最近发声=${nearestStart !== null ? (segmentOffsetSec + nearestStart).toFixed(2) : "无"}s, 偏移=${drift ?? "∞"}s, 有效发声覆盖=${Math.round(overlapRatio * 100)}%)`,
      });
    }
  }
  return hits;
}

/** Build uniform <=maxChunkSec windows when no explicit segment boundaries are provided. */
export function buildDefaultSegmentWindows(durationSec: number, maxChunkSec = 10): VideoSegmentWindow[] {
  const count = Math.max(1, Math.ceil(durationSec / maxChunkSec));
  const chunk = durationSec / count;
  const windows: VideoSegmentWindow[] = [];
  for (let i = 0; i < count; i++) {
    const start = Number((i * chunk).toFixed(3));
    const end = i === count - 1 ? Number(durationSec.toFixed(3)) : Number(((i + 1) * chunk).toFixed(3));
    windows.push({ segment_id: `S${String(i + 1).padStart(2, "0")}`, start_sec: start, end_sec: end });
  }
  return windows;
}

/**
 * Generic fps/4 contact-sheet + boundary-seam extractor for any MP4 video.
 * Computes sampleFps = max(1, round(sourceFps / fpsDivisor)) dynamically from ffprobe.
 */
export async function extractFpsQuarterEvidence(
  videoPathOrBytes: string | Buffer,
  options: {
    segments?: VideoSegmentWindow[];
    fpsDivisor?: number;
    tileWidth?: number;
    cols?: number;
    hasBurnedSubtitles?: boolean;
  } = {},
): Promise<FpsQuarterEvidence> {
  const fpsDivisor = Math.max(1, Math.round(options.fpsDivisor ?? 4));
  const tileWidth = Math.max(120, Math.min(320, options.tileWidth ?? 160));
  const cols = Math.max(4, Math.min(12, options.cols ?? 10));
  const hasBurnedSubtitles = options.hasBurnedSubtitles ?? true;
  const dir = mkdtempSync(join(tmpdir(), "acp-visual-checklist-"));
  try {
    let videoPath: string;
    if (Buffer.isBuffer(videoPathOrBytes)) {
      videoPath = join(dir, "input.mp4");
      writeFileSync(videoPath, videoPathOrBytes);
    } else {
      videoPath = videoPathOrBytes;
    }

    const probe = await ffprobe(videoPath);
    if (!probe.playable || probe.kind !== "video" || !probe.duration_sec || probe.duration_sec <= 0) {
      throw new Error("VISUAL_CHECKLIST_VIDEO_UNPLAYABLE");
    }
    const sourceFps = probe.fps && probe.fps > 0 ? probe.fps : 24;
    const sampleFps = Math.max(1, Math.round(sourceFps / fpsDivisor));
    const durationSec = probe.duration_sec;
    const windows =
      options.segments && options.segments.length > 0
        ? options.segments
        : buildDefaultSegmentWindows(durationSec, 10);

    const segments: ExtractedSegmentEvidence[] = [];
    const pixelSplitHits: PixelSplitHit[] = [];

    for (const seg of windows) {
      const segDur = Math.max(0.2, seg.end_sec - seg.start_sec);
      const expectedFrames = Math.max(1, Math.ceil(segDur * sampleFps));
      const rows = Math.max(1, Math.ceil(expectedFrames / cols));
      const sheetPath = join(dir, `${seg.segment_id}_sheet.jpg`);
      await ffmpeg(
        [
          "-ss", seg.start_sec.toFixed(3),
          "-t", segDur.toFixed(3),
          "-i", videoPath,
          "-vf", `fps=${sampleFps},scale=${tileWidth}:-2:flags=lanczos,tile=${cols}x${rows}`,
          "-frames:v", "1",
          "-q:v", "6",
          sheetPath,
        ],
        { timeoutMs: 60_000 },
      );
      const audioSpeechWindows =
        probe.channels && probe.channels > 0
          ? detectAudioSpeechWindows(videoPath, seg.start_sec, segDur)
          : [];
      let audioSyncHits: DialogueAudioSyncHit[] = [];
      if (seg.dialogue && seg.dialogue.length > 0 && probe.channels && probe.channels > 0) {
        if (hasBurnedSubtitles) {
          audioSyncHits = checkDialogueAudioSync(seg.segment_id, seg.start_sec, seg.dialogue, audioSpeechWindows);
        } else if (audioSpeechWindows.length === 0) {
          // Raw V1 clip before SRT alignment: verify spoken audio actually exists; exact SRT alignment is performed in E1.
          audioSyncHits = checkDialogueAudioSync(seg.segment_id, seg.start_sec, seg.dialogue, []);
        }
      }

      segments.push({
        segment_id: seg.segment_id,
        start_sec: seg.start_sec,
        end_sec: seg.end_sec,
        ...(seg.expected_characters ? { expected_characters: seg.expected_characters } : {}),
        ...(seg.action ? { action: seg.action } : {}),
        ...(seg.dialogue ? { dialogue: seg.dialogue } : {}),
        contact_sheet_jpeg: readFileSync(sheetPath),
        frame_count: expectedFrames,
        audio_speech_windows: audioSpeechWindows,
        audio_sync_hits: audioSyncHits,
      });

      // Deterministic pixel split-screen probe on 4 key timestamps inside each segment
      // (early 0.35s catches S1-carried split-screen immediately; 0.8s, mid, and end-0.5s catch mid/late splits)
      const offsets = [0.35, 0.85, segDur * 0.5, Math.max(0.2, segDur - 0.5)]
        .filter((o) => o >= 0 && o < segDur)
        .map((o) => Number((seg.start_sec + o).toFixed(3)));
      const uniqueOffsets = [...new Set(offsets)];
      for (const ts of uniqueOffsets) {
        const framePath = join(dir, `${seg.segment_id}_p_${Math.round(ts * 1000)}.jpg`);
        try {
          await ffmpeg(
            ["-ss", ts.toFixed(3), "-i", videoPath, "-frames:v", "1", "-q:v", "3", framePath],
            { timeoutMs: 20_000 },
          );
          const det = detectSplitScreenSeam(readFileSync(framePath));
          if (det.split && det.orientation && det.position_ratio !== null) {
            pixelSplitHits.push({
              segment_id: seg.segment_id,
              timestamp_sec: ts,
              orientation: det.orientation,
              position_ratio: det.position_ratio,
              score: det.score,
              span_coverage: det.span_coverage,
            });
            break; // One deterministic hit per segment is sufficient to fail C1
          }
        } catch {
          /* ignore single probe extraction error */
        }
      }
    }

    // Adjacent segment boundary seam comparison images (last frame of S_i | first frame of S_{i+1})
    const seamPairs: ExtractedSeamPairEvidence[] = [];
    for (let i = 0; i < windows.length - 1; i++) {
      const left = windows[i]!;
      const right = windows[i + 1]!;
      const leftTs = Math.max(left.start_sec, left.end_sec - 0.15);
      const rightTs = Math.min(right.end_sec, right.start_sec + 0.15);
      const leftPath = join(dir, `seam_${i}_L.jpg`);
      const rightPath = join(dir, `seam_${i}_R.jpg`);
      const pairPath = join(dir, `seam_${i}_pair.jpg`);
      await ffmpeg(["-ss", leftTs.toFixed(3), "-i", videoPath, "-frames:v", "1", "-q:v", "4", leftPath], { timeoutMs: 20_000 });
      await ffmpeg(["-ss", rightTs.toFixed(3), "-i", videoPath, "-frames:v", "1", "-q:v", "4", rightPath], { timeoutMs: 20_000 });
      await ffmpeg(
        [
          "-i", leftPath,
          "-i", rightPath,
          "-filter_complex", "[0:v]scale=480:-2[l];[1:v]scale=480:-2[r];[l][r]hstack=inputs=2",
          "-frames:v", "1",
          "-q:v", "4",
          pairPath,
        ],
        { timeoutMs: 20_000 },
      );
      seamPairs.push({
        left_segment_id: left.segment_id,
        right_segment_id: right.segment_id,
        seam_jpeg: readFileSync(pairPath),
      });
    }

    return {
      source_fps: sourceFps,
      sample_fps: sampleFps,
      fps_divisor: fpsDivisor,
      duration_sec: durationSec,
      segments,
      seam_pairs: seamPairs,
      pixel_split_hits: pixelSplitHits,
    };
  } finally {
    safeRmTemp(dir, "acp-visual-checklist-");
  }
}

function buildSegmentChecklistPrompt(
  evidence: FpsQuarterEvidence,
  seg: ExtractedSegmentEvidence,
  incomingSeam: ExtractedSeamPairEvidence | undefined,
  hasBurnedSubtitles: boolean,
): string {
  const checklistText = VISUAL_CHECKLIST_ITEMS.map(
    (item) => `- ${item.id}（${item.title}）：${item.rule}`,
  ).join("\n");
  const expectedCharInfo = seg.expected_characters?.length
    ? `本段冻结角色数：精确 ${seg.expected_characters.length} 人（${seg.expected_characters.join("、")}），任意帧不得出现多余人物或多余人头。`
    : "如本段为双人戏，任意帧不得出现第三个人或多余人头。";
  const actionInfo = seg.action ? `本段分镜动作要求：${seg.action.slice(0, 220)}` : "";
  const speechInfo = seg.audio_speech_windows.length
    ? `实测音轨有效发声窗口（相对本段起点的秒数）：${seg.audio_speech_windows.map((w) => `${w.start_sec}–${w.end_sec}s`).join("，")}。`
    : "";
  const dialogueInfo = seg.dialogue?.length
    ? `计划台词/字幕窗口（相对本段起点的秒数）：${seg.dialogue.map((d) => `${d.start_sec}–${d.end_sec}s「${d.text}」`).join("；")}。`
    : "";
  const c8Note = hasBurnedSubtitles
    ? "若本段无字幕且无发声窗口，C8 可判 pass 并写“无字幕/无对白”"
    : "注意：本段为 V1 原始分段视频，尚未在画面烧录字幕；音轨与计划台词时间同步已由程序确定性硬检负责，模型侧 C8 固定填 pass 并写“V1原始段未烧录字幕，由程序硬检音轨时序”";

  return [
    "你是影视级短剧视觉质检门禁审查员。下面提供了一段短剧视频按 fps/4 高频抽帧生成的网格接触表（按时间从左到右、从上到下排列）" +
      (incomingSeam ? `，以及与上一段的接缝对比图（左=${incomingSeam.left_segment_id}末帧，右=${incomingSeam.right_segment_id}首帧）` : "") +
      "。",
    `当前审查分段：${seg.segment_id}（绝对时间 ${seg.start_sec}s–${seg.end_sec}s，原帧率 ${evidence.source_fps.toFixed(2)}fps，抽帧率 ${evidence.sample_fps}fps，共约 ${seg.frame_count} 格）。`,
    [expectedCharInfo, actionInfo, dialogueInfo, speechInfo].filter(Boolean).join("\n"),
    `请严格按以下 ${VISUAL_CHECKLIST_ITEMS.length} 条硬门禁 Checklist 逐项审查（宁严勿宽：只要在任意格子或接缝中看到明显缺陷就必须判 fail，严禁替缺陷开脱）：`,
    checklistText,
    "只输出一个严格合法的 JSON 对象，结构如下：",
    JSON.stringify({
      segment_id: seg.segment_id,
      checks: Object.fromEntries(
        VISUAL_CHECKLIST_ITEMS.map((item) => [
          item.id,
          { result: "pass | fail | cannot_judge", timestamps_sec: [seg.start_sec], evidence: "简明中文视觉证据" },
        ]),
      ),
      summary: "一句话总结本段是否合格及核心缺陷",
    }),
    `要求：1) segment_id 必须为 "${seg.segment_id}"；2) checks 必须精确包含上述 ${VISUAL_CHECKLIST_ITEMS.length} 个键；3) result 只能是 pass、fail、cannot_judge 之一（${c8Note}）；4) 每条 evidence 简明扼要（不超过 35 字），判 fail 时 timestamps_sec 必须给出大致绝对秒数数组（落在 ${seg.start_sec}..${seg.end_sec} 之间），evidence 写清格子位置与具体缺陷。`,
  ].join("\n\n");
}

function normalizeSegmentReport(
  raw: unknown,
  seg: ExtractedSegmentEvidence,
  pixelHit: PixelSplitHit | undefined,
): { report: VisualChecklistSegmentReport; summary: string } {
  const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  // Support both single-segment `{ segment_id, checks }` and legacy `{ segments: [...] }`
  let target = obj;
  if (Array.isArray(obj.segments)) {
    const matched = obj.segments.find(
      (r) => r && typeof r === "object" && (r as Record<string, unknown>).segment_id === seg.segment_id,
    );
    if (matched && typeof matched === "object") target = matched as Record<string, unknown>;
  }
  const rawChecks =
    target.checks && typeof target.checks === "object" && !Array.isArray(target.checks)
      ? (target.checks as Record<string, unknown>)
      : {};

  const checks = {} as Record<VisualChecklistItemId, VisualChecklistCheckEntry>;
  let segPassed = true;

  for (const item of VISUAL_CHECKLIST_ITEMS) {
    const entry = rawChecks[item.id] as Record<string, unknown> | undefined;
    const rawResult = entry?.result;
    let result: VisualCheckResultState =
      rawResult === "pass" || rawResult === "fail" || rawResult === "cannot_judge"
        ? rawResult
        : "cannot_judge";
    let timestamps = Array.isArray(entry?.timestamps_sec)
      ? entry!.timestamps_sec.filter((n): n is number => typeof n === "number" && Number.isFinite(n))
      : [];
    let evidenceText =
      typeof entry?.evidence === "string" && entry.evidence.trim()
        ? entry.evidence.trim()
        : result === "cannot_judge"
          ? "模型未返回有效审查证据，按失败封闭处理"
          : "无补充说明";

    // Deterministic pixel split-screen hits override model optimism on C1
    if (item.id === "C1_NO_SPLIT_SCREEN" && pixelHit) {
      result = "fail";
      if (!timestamps.includes(pixelHit.timestamp_sec)) timestamps = [pixelHit.timestamp_sec, ...timestamps];
      evidenceText = `[像素硬检命中] ${pixelHit.timestamp_sec}s 检测到${pixelHit.orientation === "horizontal" ? "上下" : "左右"}分屏硬分割线(位置=${Math.round(pixelHit.position_ratio * 100)}%, 覆盖率=${Math.round(pixelHit.span_coverage * 100)}%, 分数=${pixelHit.score})；${evidenceText}`;
    }
    // Deterministic audio-vs-subtitle sync hits override model optimism on C8
    if (item.id === "C8_SUBTITLE_AUDIO_SYNC" && seg.audio_sync_hits.length > 0) {
      result = "fail";
      for (const h of seg.audio_sync_hits) {
        if (!timestamps.includes(h.planned_start_sec)) timestamps.push(h.planned_start_sec);
      }
      evidenceText = `[音画同步硬检命中] ${seg.audio_sync_hits.map((h) => h.reason).join("；")}；${evidenceText}`;
    }

    if (result !== "pass") segPassed = false;
    checks[item.id] = { result, timestamps_sec: timestamps, evidence: evidenceText };
  }

  const summary = typeof obj.summary === "string" && obj.summary.trim() ? obj.summary.trim() : "";
  return {
    report: {
      segment_id: seg.segment_id,
      start_sec: seg.start_sec,
      end_sec: seg.end_sec,
      passed: segPassed,
      checks,
    },
    summary,
  };
}

/**
 * Run the full generic Strong Visual Checklist Gate on any MP4 video.
 * 1) Extracts fps/4 contact sheets + adjacent seam pairs + deterministic pixel split-screen scan.
 * 2) Runs per-segment parallel multimodal visual checklist review (C1–C6) via Qwen Omni (or injected reviewer),
 *    so it scales cleanly to any video duration and segment count without hitting payload/timeout limits.
 * 3) Merges deterministic pixel hits with multimodal judgment (fail-closed).
 */
export async function runVisualChecklistGate(
  videoPathOrBytes: string | Buffer,
  options: {
    segments?: VideoSegmentWindow[];
    fpsDivisor?: number;
    reviewer?: VisualChecklistReviewer;
    timeoutMs?: number;
    concurrency?: number;
    hasBurnedSubtitles?: boolean;
    maxRetries?: number;
  } = {},
): Promise<VisualChecklistReport> {
  const hasBurnedSubtitles = options.hasBurnedSubtitles ?? true;
  const maxRetries = options.maxRetries ?? (options.reviewer ? 0 : 1);
  const evidence = await extractFpsQuarterEvidence(videoPathOrBytes, {
    segments: options.segments,
    fpsDivisor: options.fpsDivisor ?? 4,
    hasBurnedSubtitles,
  });

  const reviewer: VisualChecklistReviewer = options.reviewer ?? localVisionImageReviewer();
  const concurrency = Math.max(1, Math.min(6, options.concurrency ?? 6));
  const perCallTimeoutMs = options.timeoutMs ?? 180_000;

  const results: Array<{ report: VisualChecklistSegmentReport; summary: string; model: string | null }> = new Array(
    evidence.segments.length,
  );
  let nextIdx = 0;

  const worker = async (): Promise<void> => {
    for (;;) {
      const idx = nextIdx++;
      if (idx >= evidence.segments.length) return;
      const seg = evidence.segments[idx]!;
      const incomingSeam = evidence.seam_pairs.find((p) => p.right_segment_id === seg.segment_id);
      const items: OmniMediaItem[] = [
        {
          kind: "image",
          materialId: `checklist_sheet_${seg.segment_id}`,
          mime: "image/jpeg",
          bytes: seg.contact_sheet_jpeg,
        },
        ...(incomingSeam
          ? [
              {
                kind: "image" as const,
                materialId: `checklist_seam_${incomingSeam.left_segment_id}_${incomingSeam.right_segment_id}`,
                mime: "image/jpeg",
                bytes: incomingSeam.seam_jpeg,
              },
            ]
          : []),
      ];
      const prompt = buildSegmentChecklistPrompt(evidence, seg, incomingSeam, hasBurnedSubtitles);
      const pixelHit = evidence.pixel_split_hits.find((h) => h.segment_id === seg.segment_id);
      let normalized: { report: VisualChecklistSegmentReport; summary: string } | null = null;
      let returnedModel: string | null = null;
      let lastErr: unknown = null;
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
          const response = await reviewer.reviewMedia(
            { text: prompt, items },
            NOOP_OMNI_HOOKS,
            { timeoutMs: perCallTimeoutMs },
          );
          normalized = normalizeSegmentReport(response.value, seg, pixelHit);
          returnedModel = response.returned_model ?? null;
          lastErr = null;
          const hasMissingKey = VISUAL_CHECKLIST_ITEMS.some(
            (item) => normalized!.report.checks[item.id].result === "cannot_judge",
          );
          if (!hasMissingKey) break;
        } catch (err) {
          lastErr = err;
          if (attempt < maxRetries) {
            await new Promise((done) => setTimeout(done, 3_000));
            continue;
          }
          throw err;
        }
      }
      if (!normalized && lastErr) throw lastErr;
      results[idx] = {
        ...normalized!,
        model: returnedModel,
      };
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, evidence.segments.length) }, () => worker()));

  const segmentReports = results.map((r) => r.report);
  const failedSegments = new Set<string>();
  const failedItems = new Set<VisualChecklistItemId>();
  for (const seg of segmentReports) {
    for (const item of VISUAL_CHECKLIST_ITEMS) {
      if (seg.checks[item.id].result !== "pass") {
        failedSegments.add(seg.segment_id);
        failedItems.add(item.id);
      }
    }
  }
  const allAudioSyncHits = evidence.segments.flatMap((s) => s.audio_sync_hits);
  const passed = failedSegments.size === 0;
  const reviewerModel = results.find((r) => r.model)?.model ?? null;
  const summary = passed
    ? `fps/${evidence.fps_divisor}（${evidence.sample_fps}fps）强 Checklist 门禁通过（${segmentReports.length} 段全检 ${VISUAL_CHECKLIST_ITEMS.length}/${VISUAL_CHECKLIST_ITEMS.length} 合格）`
    : `fps/${evidence.fps_divisor}（${evidence.sample_fps}fps）强 Checklist 门禁拦截：${failedSegments.size}/${segmentReports.length} 段不合格（段=${[...failedSegments].join(",")}；项=${[...failedItems].join(",")}）`;

  return {
    schema: "acp-visual-checklist-gate-v1",
    source_fps: evidence.source_fps,
    sample_fps: evidence.sample_fps,
    fps_divisor: evidence.fps_divisor,
    duration_sec: evidence.duration_sec,
    passed,
    failed_segment_ids: [...failedSegments],
    failed_item_ids: [...failedItems],
    pixel_split_hits: evidence.pixel_split_hits,
    audio_sync_hits: allAudioSyncHits,
    segments: segmentReports,
    summary,
    reviewer_model: reviewerModel,
  };
}

/**
 * Single-segment V1 Visual & Audio-Sync Checklist Gate.
 * Runs immediately after an individual V1 segment video is generated so defective segments
 * (extra people, extra heads, prop morphing, split-screen, or dialogue/audio desync) are caught
 * per-segment before assembling E1.
 */
export async function runSegmentVisualChecklistGate(
  segmentVideoPathOrBytes: string | Buffer,
  segmentMeta: {
    segment_id: string;
    duration_sec: number;
    expected_characters?: string[];
    action?: string;
    dialogue?: DialogueCueWindow[];
  },
  options: {
    fpsDivisor?: number;
    reviewer?: VisualChecklistReviewer;
    timeoutMs?: number;
  } = {},
): Promise<VisualChecklistReport> {
  return runVisualChecklistGate(segmentVideoPathOrBytes, {
    segments: [
      {
        segment_id: segmentMeta.segment_id,
        start_sec: 0,
        end_sec: segmentMeta.duration_sec,
        ...(segmentMeta.expected_characters ? { expected_characters: segmentMeta.expected_characters } : {}),
        ...(segmentMeta.action ? { action: segmentMeta.action } : {}),
        ...(segmentMeta.dialogue ? { dialogue: segmentMeta.dialogue } : {}),
      },
    ],
    fpsDivisor: options.fpsDivisor ?? 4,
    reviewer: options.reviewer,
    timeoutMs: options.timeoutMs,
    concurrency: 1,
    hasBurnedSubtitles: false,
  });
}
