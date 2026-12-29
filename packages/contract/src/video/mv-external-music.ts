import { z } from "zod";
import { AVS_SAMPLE_RATE_HZ, AvsPosixRelPath } from "./avs-contract-v1.ts";
import { MVAspectRatio } from "./mv-direction.ts";
import { MVSourceLock } from "./mv-run.ts";

/**
 * External finished-song import contract (Phase 0 zero-paid MV base).
 * Runs alongside `MVSourceLock` without modifying the internal 3-stem finalized-song contract:
 * supports single-track master audio plus optional LRC/SRT/timeline cues and ambient/no-lip-sync modes.
 * Leaf browser-safe module: depends on zod and pure contract siblings only (no `node:*` imports).
 */

export const EXTERNAL_AUDIO_SOURCE_SCHEMA = "mv-external-audio-source-v1" as const;
export const EXTERNAL_MUSIC_IMPORT_SCHEMA = "mv-external-music-import-v1" as const;
export const MV_EXTERNAL_SOURCE_LOCK_SCHEMA = "mv-external-source-lock-v1" as const;

export const EXTERNAL_AUDIO_FORMATS = ["wav", "flac", "mp3", "m4a", "aac", "ogg", "opus"] as const;
export const ExternalAudioFormat = z.enum(EXTERNAL_AUDIO_FORMATS);
export type ExternalAudioFormat = z.infer<typeof ExternalAudioFormat>;

export const EXTERNAL_LYRIC_FORMATS = ["none", "lrc", "srt", "timeline_json"] as const;
export const ExternalLyricFormat = z.enum(EXTERNAL_LYRIC_FORMATS);
export type ExternalLyricFormat = z.infer<typeof ExternalLyricFormat>;

/** MVP supports `none` and `ambient` without vocal stems; `sing` is retained for future Phase 2/3 vocal-stem workflows. */
export const MV_LIP_SYNC_MODES = ["none", "ambient", "sing"] as const;
export const MVLipSyncMode = z.enum(MV_LIP_SYNC_MODES);
export type MVLipSyncMode = z.infer<typeof MVLipSyncMode>;

export const EXTERNAL_AUDIO_MAX_DURATION_MS = 30 * 60 * 1000;
export const EXTERNAL_LYRIC_MAX_BYTES = 512 * 1024;
export const EXTERNAL_LYRIC_MAX_CUES = 4000;
/** Tolerance for container frame padding (e.g. MP3/AAC encoder tail) when checking cue ends against audio duration. */
export const EXTERNAL_LYRIC_DURATION_TOLERANCE_MS = 100;

const Sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const NonEmpty = z.string().trim().min(1).max(2000);
const Timestamp = z.string().datetime({ offset: true });
const StemRef = z.object({ material_id: NonEmpty, sha256: Sha256, samples: z.number().int().safe().positive() }).strict();

export const ExternalAudioSource = z.object({
  schema: z.literal(EXTERNAL_AUDIO_SOURCE_SCHEMA).default(EXTERNAL_AUDIO_SOURCE_SCHEMA),
  material_id: NonEmpty.optional(),
  local_path: NonEmpty.optional(),
  sha256: Sha256,
  format: ExternalAudioFormat,
  sample_rate_hz: z.number().int().min(8000).max(192000),
  channels: z.number().int().min(1).max(8),
  duration_ms: z.number().int().positive().max(EXTERNAL_AUDIO_MAX_DURATION_MS),
  /** Optional exact sample count; when provided, must agree with duration_ms × sample_rate_hz within 1 ms. */
  samples: z.number().int().safe().positive().optional(),
  stems_mode: z.literal("single_master").default("single_master"),
}).strict().superRefine((audio, ctx) => {
  if (!audio.material_id && !audio.local_path) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["material_id"], message: "外部音频必须提供 material_id 或 local_path 之一" });
  }
  if (audio.samples !== undefined) {
    const expected = (audio.duration_ms * audio.sample_rate_hz) / 1000;
    const tolerance = Math.ceil(audio.sample_rate_hz / 1000);
    if (Math.abs(audio.samples - expected) > tolerance) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["samples"], message: `samples=${audio.samples} 与 duration_ms=${audio.duration_ms}、sample_rate_hz=${audio.sample_rate_hz} 不一致（误差超过 1ms）` });
    }
  }
});
export type ExternalAudioSource = z.infer<typeof ExternalAudioSource>;

export const ExternalLyricCue = z.object({
  index: z.number().int().positive(),
  start_ms: z.number().int().nonnegative(),
  end_ms: z.number().int().positive(),
  text: z.string().trim().min(1).max(500),
}).strict().superRefine((cue, ctx) => {
  if (cue.end_ms <= cue.start_ms) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["end_ms"], message: `歌词句 #${cue.index} 结束时间必须晚于开始时间` });
  }
});
export type ExternalLyricCue = z.infer<typeof ExternalLyricCue>;

export const ExternalLyricAttachment = z.object({
  format: ExternalLyricFormat.default("none"),
  content: z.string().max(EXTERNAL_LYRIC_MAX_BYTES).optional(),
  local_path: NonEmpty.optional(),
  sha256: Sha256.optional(),
  cues: z.array(ExternalLyricCue).max(EXTERNAL_LYRIC_MAX_CUES).optional(),
  aligned_audio_sha256: Sha256.optional(),
}).strict().superRefine((lyrics, ctx) => {
  const err = (path: (string | number)[], message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });
  if (lyrics.format === "none") {
    if (lyrics.content?.trim() || lyrics.local_path || lyrics.cues?.length) {
      err(["format"], "format=none 时不可附带 content、local_path 或 cues");
    }
    return;
  }
  if ((lyrics.format === "lrc" || lyrics.format === "srt") && !lyrics.content?.trim() && !lyrics.local_path && !lyrics.sha256) {
    err(["content"], `${lyrics.format.toUpperCase()} 字幕至少需要提供 content、local_path 或 sha256 之一`);
  }
  if (lyrics.format === "timeline_json" && !lyrics.cues?.length && !lyrics.local_path && !lyrics.sha256) {
    err(["cues"], "timeline_json 字幕至少需要提供非空 cues、local_path 或 sha256 之一");
  }
  if (lyrics.cues) {
    for (let i = 1; i < lyrics.cues.length; i++) {
      const prev = lyrics.cues[i - 1]!;
      const curr = lyrics.cues[i]!;
      if (curr.index <= prev.index || curr.start_ms < prev.end_ms) {
        err(["cues", i], `歌词句 #${curr.index} 与前一句乱序或重叠`);
      }
    }
  }
});
export type ExternalLyricAttachment = z.infer<typeof ExternalLyricAttachment>;

export const ExternalMusicImportInput = z.object({
  schema: z.literal(EXTERNAL_MUSIC_IMPORT_SCHEMA).default(EXTERNAL_MUSIC_IMPORT_SCHEMA),
  source_kind: z.literal("external_finished_song").default("external_finished_song"),
  song_id: NonEmpty.optional(),
  title: z.string().trim().min(1).max(200),
  artist: z.string().trim().min(1).max(200).optional(),
  audio: ExternalAudioSource,
  lyrics: ExternalLyricAttachment.default({ format: "none" }),
  external_timeline_ref: z.object({
    schema: z.literal("music_timeline.v1"),
    sha256: Sha256,
    local_path: NonEmpty.optional(),
  }).strict().optional(),
  aspect_ratio: MVAspectRatio.optional(),
  lip_sync_mode: MVLipSyncMode.default("ambient"),
  license_note: z.string().trim().max(500).optional(),
}).strict().superRefine((input, ctx) => {
  if (input.lyrics.aligned_audio_sha256 && input.lyrics.aligned_audio_sha256 !== input.audio.sha256) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["lyrics", "aligned_audio_sha256"], message: "歌词对齐音频 SHA256 必须与导入音频一致" });
  }
  if (input.lyrics.cues) {
    const limit = input.audio.duration_ms + EXTERNAL_LYRIC_DURATION_TOLERANCE_MS;
    input.lyrics.cues.forEach((cue, index) => {
      if (cue.end_ms > limit) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["lyrics", "cues", index, "end_ms"], message: `歌词句 #${cue.index} 结束时间 ${cue.end_ms}ms 超出音频时长 ${input.audio.duration_ms}ms` });
      }
    });
  }
});
export type ExternalMusicImportInput = z.infer<typeof ExternalMusicImportInput>;

/**
 * Source lock for external single-track finished songs (parallel to internal `MVSourceLock`).
 * Explicitly marks `human_finalized: false` and allows `vocal`/`instrumental` to be null.
 */
export const MVExternalSourceLock = z.object({
  schema: z.literal(MV_EXTERNAL_SOURCE_LOCK_SCHEMA),
  source_kind: z.literal("external_finished_song"),
  locked_at: Timestamp,
  song_id: NonEmpty,
  title: NonEmpty,
  human_finalized: z.literal(false).default(false),
  lip_sync_mode: MVLipSyncMode,
  master: ExternalAudioSource,
  vocal: StemRef.nullable().default(null),
  instrumental: StemRef.nullable().default(null),
  lyrics: z.object({
    format: ExternalLyricFormat,
    sha256: Sha256.nullable(),
    aligned_master_sha256: Sha256.nullable(),
    cue_count: z.number().int().nonnegative(),
  }).strict(),
  /** Optional AVS 48kHz normalized master anchor from `music_timeline.v1`. When set, lyrics align to this hash. */
  normalized_relpath: AvsPosixRelPath.optional(),
  normalized_sha256: Sha256.optional(),
  normalized_sample_rate_hz: z.literal(AVS_SAMPLE_RATE_HZ).optional(),
  external_timeline_sha256: Sha256.nullable().default(null),
}).strict().superRefine((lock, ctx) => {
  const anchorSha = lock.normalized_sha256 ?? lock.master.sha256;
  if (lock.lyrics.aligned_master_sha256 !== null && lock.lyrics.aligned_master_sha256 !== anchorSha) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["lyrics", "aligned_master_sha256"],
      message: lock.normalized_sha256
        ? "外部歌词必须绑定 AVS 归一化 48kHz 音频 normalized_sha256"
        : "外部歌词必须绑定当前主音轨 SHA256",
    });
  }
  if (lock.lyrics.format !== "none" && lock.lyrics.sha256 !== null && lock.lyrics.aligned_master_sha256 !== anchorSha) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["lyrics", "aligned_master_sha256"],
      message: lock.normalized_sha256
        ? "非空外部歌词必须声明 aligned_master_sha256 并匹配 normalized_sha256"
        : "非空外部歌词必须声明 aligned_master_sha256 并匹配主音轨",
    });
  }
});
export type MVExternalSourceLock = z.infer<typeof MVExternalSourceLock>;

/** Union lock covering both legacy internal 3-stem finalized songs and external finished songs. */
export const MVAnySourceLock = z.union([MVSourceLock, MVExternalSourceLock]);
export type MVAnySourceLock = z.infer<typeof MVAnySourceLock>;

/** Returns a refusal message when `lip_sync_mode` requires vocal stems that an external single-track import does not supply. */
export function checkExternalMusicLipSyncCompatibility(input: { lip_sync_mode: MVLipSyncMode; has_vocal_stem?: boolean }): { ok: true } | { ok: false; reason: string } {
  if (input.lip_sync_mode === "sing" && !input.has_vocal_stem) {
    return { ok: false, reason: "外部单轨成品歌未提供人声分轨，首期仅支持 lip_sync_mode=none 或 ambient（氛围叙事免口型）" };
  }
  return { ok: true };
}

// ---- Pure linear LRC / SRT parsers & SRT formatter (ReDoS-safe) ------------------------------------------------------------------

export type ExternalLyricErrorCode = "too_large" | "bad_lrc" | "bad_srt" | "no_cues" | "too_many_cues";

export class ExternalLyricParseError extends Error {
  readonly code: ExternalLyricErrorCode;
  constructor(code: ExternalLyricErrorCode, message: string) {
    super(message);
    this.code = code;
    this.name = "ExternalLyricParseError";
  }
}

export interface ParsedExternalLyricCue {
  index: number;
  start_ms: number;
  end_ms: number;
  text: string;
  format: "lrc" | "srt";
}

const LRC_TAG_PREFIX = /^\[(\d{1,3}):([0-5]\d)(?:[.:](\d{1,3}))?\]/;
const LRC_OFFSET_TAG = /^\[offset:\s*([+-]?\d{1,7})\s*\]$/i;
const LRC_META_TAG = /^\[[a-z]{2,8}:[^\r\n\]]{0,200}\]$/i;
const SRT_TIME_STAMP = /^(\d{1,3}):([0-5]\d):([0-5]\d)[,.](\d{3})$/;
const isAsciiWord = (c: string | undefined): boolean => c !== undefined && /[A-Za-z0-9]/.test(c);

function assertTextSize(text: string): void {
  const bytes = new TextEncoder().encode(text).byteLength;
  if (bytes > EXTERNAL_LYRIC_MAX_BYTES) {
    throw new ExternalLyricParseError("too_large", `歌词文件超过上限（${bytes} > ${EXTERNAL_LYRIC_MAX_BYTES} 字节）`);
  }
}

function lrcFractionToMs(frac: string | undefined): number {
  if (!frac) return 0;
  if (frac.length === 1) return Number(frac) * 100;
  if (frac.length === 2) return Number(frac) * 10;
  return Number(frac);
}

/**
 * Parses standard LRC text into ordered, non-overlapping millisecond cues.
 * Handles UTF-8 BOM, CRLF, metadata tags, `[offset:±ms]`, and multi-timestamp lines.
 */
export function parseLrcCues(
  text: string,
  options: { duration_ms?: number; fallback_cue_ms?: number } = {},
): ParsedExternalLyricCue[] {
  assertTextSize(text);
  const fallbackMs = options.fallback_cue_ms ?? 4000;
  if (!Number.isInteger(fallbackMs) || fallbackMs <= 0) {
    throw new ExternalLyricParseError("bad_lrc", "fallback_cue_ms 必须为正整数");
  }
  const lines = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
  let offsetMs = 0;
  const raw: Array<{ start_ms: number; text: string; order: number }> = [];
  let order = 0;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const offsetMatch = LRC_OFFSET_TAG.exec(trimmed);
    if (offsetMatch) {
      offsetMs = Number(offsetMatch[1]);
      continue;
    }
    const stamps: number[] = [];
    let rest = trimmed;
    while (rest.startsWith("[")) {
      const m = LRC_TAG_PREFIX.exec(rest);
      if (!m) break;
      const ms = (Number(m[1]) * 60 + Number(m[2])) * 1000 + lrcFractionToMs(m[3]);
      stamps.push(ms);
      rest = rest.slice(m[0].length);
    }
    if (!stamps.length) {
      if (LRC_META_TAG.test(trimmed)) continue;
      throw new ExternalLyricParseError("bad_lrc", `LRC 行缺少有效时间戳：${trimmed.slice(0, 60)}`);
    }
    const lyric = rest.trim();
    if (!lyric) continue;
    for (const stamp of stamps) {
      raw.push({ start_ms: Math.max(0, stamp + offsetMs), text: lyric, order: order++ });
      if (raw.length > EXTERNAL_LYRIC_MAX_CUES) {
        throw new ExternalLyricParseError("too_many_cues", `LRC 句数超过上限 ${EXTERNAL_LYRIC_MAX_CUES}`);
      }
    }
  }

  if (!raw.length) throw new ExternalLyricParseError("no_cues", "LRC 没有任何有效歌词行");
  raw.sort((a, b) => a.start_ms - b.start_ms || a.order - b.order);

  // Merge cues sharing the exact same start timestamp (e.g. bilingual lines) so durations stay strictly positive.
  const merged: Array<{ start_ms: number; text: string }> = [];
  for (const item of raw) {
    const previous = merged.at(-1);
    if (previous && previous.start_ms === item.start_ms) {
      previous.text = `${previous.text} / ${item.text}`;
    } else {
      merged.push({ start_ms: item.start_ms, text: item.text });
    }
  }

  const cues: ParsedExternalLyricCue[] = [];
  for (let i = 0; i < merged.length; i++) {
    const item = merged[i]!;
    const next = merged[i + 1];
    const startMs = item.start_ms;
    const endMs = next
      ? next.start_ms
      : options.duration_ms !== undefined && options.duration_ms > startMs
        ? options.duration_ms
        : startMs + fallbackMs;
    if (endMs <= startMs) {
      throw new ExternalLyricParseError("bad_lrc", `LRC 时间戳无法构成正时长区间：${item.text.slice(0, 40)}`);
    }
    cues.push({ index: cues.length + 1, start_ms: startMs, end_ms: endMs, text: item.text, format: "lrc" });
  }
  return cues;
}

function srtStampToMs(stamp: string, cueLabel: string): number {
  const m = SRT_TIME_STAMP.exec(stamp.trim());
  if (!m) throw new ExternalLyricParseError("bad_srt", `SRT 时间格式错误（${cueLabel}）：${stamp}`);
  return (Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1000 + Number(m[4]);
}

/**
 * Strictly parses SRT text into ordered, non-overlapping millisecond cues.
 * Mirrors `mv-subtitles.ts` `parseSrt` semantics without importing Node modules.
 */
export function parseExternalSrtCues(text: string): ParsedExternalLyricCue[] {
  assertTextSize(text);
  const blocks = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trim().split(/\n[ \t]*\n/);
  const cues: ParsedExternalLyricCue[] = [];
  for (const block of blocks) {
    if (!block.trim()) continue;
    const rows = block.split("\n");
    if (rows.length < 3 || !/^\d+$/.test(rows[0]!.trim())) {
      throw new ExternalLyricParseError("bad_srt", `SRT 块格式错误：${rows[0] ?? ""}`);
    }
    const [from, to, ...extra] = rows[1]!.split("-->");
    if (to === undefined || extra.length) {
      throw new ExternalLyricParseError("bad_srt", `SRT 时间行格式错误：${rows[1]}`);
    }
    let startMs = srtStampToMs(from!, rows[0]!);
    const endMs = srtStampToMs(to, rows[0]!);
    const lines = rows.slice(2).map(line => line.trim()).filter(Boolean);
    let joined = "";
    for (const line of lines) {
      joined += (isAsciiWord(joined.at(-1)) && isAsciiWord(line[0]) ? " " : "") + line;
    }
    if (!joined) throw new ExternalLyricParseError("bad_srt", `SRT #${rows[0]} 没有文本`);
    if (endMs <= startMs) throw new ExternalLyricParseError("bad_srt", `SRT #${rows[0]} 时长不为正`);
    const index = Number(rows[0]);
    const previous = cues.at(-1);
    if (previous && startMs < previous.end_ms && previous.end_ms - startMs <= 1) startMs = previous.end_ms;
    if (endMs <= startMs) throw new ExternalLyricParseError("bad_srt", `SRT #${index} 校正后时长不为正`);
    if (previous && (index <= previous.index || startMs < previous.end_ms)) {
      throw new ExternalLyricParseError("bad_srt", `SRT #${index} 与前一句乱序或重叠`);
    }
    cues.push({ index, start_ms: startMs, end_ms: endMs, text: joined, format: "srt" });
    if (cues.length > EXTERNAL_LYRIC_MAX_CUES) {
      throw new ExternalLyricParseError("too_many_cues", `SRT 句数超过上限 ${EXTERNAL_LYRIC_MAX_CUES}`);
    }
  }
  if (!cues.length) throw new ExternalLyricParseError("no_cues", "SRT 没有任何句子");
  return cues;
}

function msToSrtStamp(ms: number): string {
  const safe = Math.max(0, Math.round(ms));
  const h = Math.floor(safe / 3_600_000);
  const m = Math.floor((safe % 3_600_000) / 60_000);
  const s = Math.floor((safe % 60_000) / 1000);
  const millis = safe % 1000;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")},${String(millis).padStart(3, "0")}`;
}

/** Converts parsed millisecond cues into standard SRT compatible with `mv-subtitles.ts` (`parseSrt` / `shiftSubtitles`). */
export function formatCuesToSrt(cues: readonly Pick<ExternalLyricCue, "index" | "start_ms" | "end_ms" | "text">[]): string {
  if (!cues.length) throw new ExternalLyricParseError("no_cues", "无法将空歌词列表格式化为 SRT");
  return cues.map(cue => `${cue.index}\n${msToSrtStamp(cue.start_ms)} --> ${msToSrtStamp(cue.end_ms)}\n${cue.text}`).join("\n\n") + "\n";
}

export function parseExternalLyrics(
  format: "lrc" | "srt",
  text: string,
  options: { duration_ms?: number; fallback_cue_ms?: number } = {},
): ParsedExternalLyricCue[] {
  return format === "lrc" ? parseLrcCues(text, options) : parseExternalSrtCues(text);
}

export function validateExternalLyricContent(input: {
  format: ExternalLyricFormat;
  content?: string;
  cues?: readonly ExternalLyricCue[];
  duration_ms?: number;
}): { ok: true; cues: ExternalLyricCue[]; srt_text: string | null } | { ok: false; code: string; message: string } {
  if (input.format === "none") {
    return { ok: true, cues: [], srt_text: null };
  }
  try {
    let cues: ExternalLyricCue[];
    if (input.format === "timeline_json") {
      if (!input.cues?.length) return { ok: false, code: "no_cues", message: "timeline_json 缺少歌词 cues" };
      cues = input.cues.map(cue => ExternalLyricCue.parse(cue));
      for (let i = 1; i < cues.length; i++) {
        if (cues[i]!.index <= cues[i - 1]!.index || cues[i]!.start_ms < cues[i - 1]!.end_ms) {
          return { ok: false, code: "bad_order", message: `歌词句 #${cues[i]!.index} 与前一句乱序或重叠` };
        }
      }
    } else {
      if (input.content === undefined) return { ok: false, code: "missing_content", message: `缺少 ${input.format.toUpperCase()} 文本内容` };
      cues = parseExternalLyrics(input.format, input.content, { duration_ms: input.duration_ms }).map(({ index, start_ms, end_ms, text }) => ({ index, start_ms, end_ms, text }));
    }
    if (input.duration_ms !== undefined) {
      const limit = input.duration_ms + EXTERNAL_LYRIC_DURATION_TOLERANCE_MS;
      const overflow = cues.find(cue => cue.end_ms > limit);
      if (overflow) {
        return { ok: false, code: "duration_overflow", message: `歌词句 #${overflow.index} 结束时间 ${overflow.end_ms}ms 超出音频时长 ${input.duration_ms}ms` };
      }
    }
    return { ok: true, cues, srt_text: formatCuesToSrt(cues) };
  } catch (error) {
    if (error instanceof ExternalLyricParseError) return { ok: false, code: error.code, message: error.message };
    return { ok: false, code: "invalid", message: error instanceof Error ? error.message : String(error) };
  }
}
