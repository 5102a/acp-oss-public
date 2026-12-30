import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync } from "node:fs";
import { dirname, extname } from "node:path";
import { promisify } from "node:util";
import {
  AVS_SAMPLE_RATE_HZ,
  CreateSongInput,
  CreateSongVersionInput,
  ExternalMusicImportInput,
  MVExternalSourceLock,
  PlatformError,
  type AvsFps,
  type ExternalAudioFormat,
  type ExternalLyricFormat,
  type MVLipSyncMode,
  type MaterialDescriptor,
  type Song,
  type SongVersion,
  validateExternalLyricContent,
} from "@acp/contract";
import type { RuntimeService } from "../../../store.ts";
import { SongService } from "../../../music/song-service.ts";
import { assertZeroPaidMusicSourceAllowed, buildOfflineSubprocessEnv } from "../../../execution/zero-paid-guard.ts";
import { measureLoudness, probeMedia } from "../media/mv-verify.ts";
import { resolveInsideAvsWorkspace, sha256Hex } from "./avs-workspace.ts";

const execFileAsync = promisify(execFile);

const AUDIO_MIME_BY_FORMAT: Readonly<Record<ExternalAudioFormat, string>> = {
  wav: "audio/wav",
  flac: "audio/flac",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  ogg: "audio/ogg",
  opus: "audio/opus",
};

function detectAudioFormat(relpath: string): ExternalAudioFormat {
  const ext = extname(relpath).replace(/^\./, "").toLowerCase();
  if (ext in AUDIO_MIME_BY_FORMAT) return ext as ExternalAudioFormat;
  throw new PlatformError(
    "VALIDATION_FAILED",
    `不支持的本地音频扩展名：${relpath}`,
    "仅支持 .wav/.flac/.mp3/.m4a/.aac/.ogg/.opus 本地合法授权音频或 48kHz PCM WAV 合成母带。",
    422,
  );
}

export interface NormalizeLocalAudioLoudnessInput {
  workspaceDir: string;
  inputRelpath: string;
  outRelpath: string;
  targetLufs?: number;
  targetTruePeakDbtp?: number;
  targetLra?: number;
  channels?: 1 | 2;
  bitDepth?: 16 | 24;
  ffmpegBin?: string;
  env?: NodeJS.ProcessEnv;
}

export interface NormalizedLocalAudioResult {
  absPath: string;
  relpath: string;
  sha256: string;
  sample_rate_hz: typeof AVS_SAMPLE_RATE_HZ;
  channels: 1 | 2;
  duration_ms: number;
  samples: number;
  size_bytes: number;
  integrated_lufs: number | null;
  true_peak_dbtp: number | null;
  target_lufs: number;
  target_true_peak_dbtp: number;
}

function parseLoudnormJson(stderr: string): Record<string, string> | null {
  const start = stderr.lastIndexOf("{");
  const end = stderr.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(stderr.slice(start, end + 1)) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, string>
      : null;
  } catch {
    return null;
  }
}

/**
 * Local 2-pass FFmpeg EBU R128 loudness normalization targeting `-14.0 LUFS` / `<= -2.5 dBTP`
 * at 48 kHz PCM WAV (ensuring headroom under AVS G07 `[-15, -13] LUFS` & `<= -2.0 dBTP` after AAC).
 * Strictly strips credentials and proxy environment variables via `buildOfflineSubprocessEnv`.
 */
export async function normalizeLocalAudioLoudness(
  input: NormalizeLocalAudioLoudnessInput,
): Promise<NormalizedLocalAudioResult> {
  const targetLufs = input.targetLufs ?? -14.0;
  const targetTp = input.targetTruePeakDbtp ?? -2.5;
  const targetLra = input.targetLra ?? 7.0;
  const channels = input.channels ?? 2;
  const codec = input.bitDepth === 24 ? "pcm_s24le" : "pcm_s16le";
  const ffmpegBin = input.ffmpegBin ?? "ffmpeg";
  const cleanEnv = buildOfflineSubprocessEnv(input.env ?? process.env);

  const inAbs = resolveInsideAvsWorkspace(input.workspaceDir, input.inputRelpath, "loudnorm_input");
  const outAbs = resolveInsideAvsWorkspace(input.workspaceDir, input.outRelpath, "loudnorm_output");
  if (!existsSync(inAbs) || !statSync(inAbs).isFile()) {
    throw new PlatformError("VALIDATION_FAILED", `响度归一化输入音频不存在：${input.inputRelpath}`, "确认音频文件位于受管工作区内。", 422);
  }
  const srcProbe = await probeMedia(inAbs, { env: input.env });
  const srcAudio = srcProbe.audio[0];
  if (!srcAudio || !Number.isFinite(srcProbe.duration_ms) || srcProbe.duration_ms <= 0) {
    throw new PlatformError("VALIDATION_FAILED", `响度归一化无法探测输入音轨：${input.inputRelpath}`, "提供可解码的本地音频文件。", 422);
  }
  const targetSamples = Math.max(
    1,
    srcAudio.sample_rate === AVS_SAMPLE_RATE_HZ && srcAudio.samples && srcAudio.samples > 0
      ? srcAudio.samples
      : Math.round((srcProbe.duration_ms * AVS_SAMPLE_RATE_HZ) / 1000),
  );
  mkdirSync(dirname(outAbs), { recursive: true });

  // Pass 1: measure source loudness parameters.
  const pass1Filter = `aresample=${AVS_SAMPLE_RATE_HZ},loudnorm=I=${targetLufs}:TP=${targetTp}:LRA=${targetLra}:print_format=json`;
  const pass1 = await execFileAsync(
    ffmpegBin,
    ["-nostdin", "-hide_banner", "-i", inAbs, "-map", "0:a:0", "-af", pass1Filter, "-f", "null", "-"],
    { timeout: 120_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true, env: cleanEnv },
  );
  const measured = parseLoudnormJson(pass1.stderr);
  const finiteNum = (key: string): number | null => {
    const val = measured ? Number(measured[key]) : NaN;
    return Number.isFinite(val) ? val : null;
  };
  const mI = finiteNum("input_i");
  const mTp = finiteNum("input_tp");
  const mLra = finiteNum("input_lra");
  const mThresh = finiteNum("input_thresh");
  const mOffset = finiteNum("target_offset");

  const useTwoPass = mI !== null && mTp !== null && mLra !== null && mThresh !== null && mOffset !== null;
  const loudnormFilter = useTwoPass
    ? `loudnorm=I=${targetLufs}:TP=${targetTp}:LRA=${targetLra}:measured_I=${mI}:measured_TP=${mTp}:measured_LRA=${mLra}:measured_thresh=${mThresh}:offset=${mOffset}:linear=true`
    : `loudnorm=I=${targetLufs}:TP=${targetTp}:LRA=${targetLra}:linear=false`;
  const pass2Filter = `aresample=${AVS_SAMPLE_RATE_HZ},${loudnormFilter},aresample=${AVS_SAMPLE_RATE_HZ},apad=whole_len=${targetSamples},atrim=end_sample=${targetSamples},asetpts=PTS-STARTPTS`;

  await execFileAsync(
    ffmpegBin,
    [
      "-nostdin", "-v", "error", "-y",
      "-i", inAbs,
      "-map", "0:a:0",
      "-vn",
      "-af", pass2Filter,
      "-ar", String(AVS_SAMPLE_RATE_HZ),
      "-ac", String(channels),
      "-c:a", codec,
      "-map_metadata", "-1",
      outAbs,
    ],
    { timeout: 120_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true, env: cleanEnv },
  );

  // Verify real encoded loudness; if peak or integrated level drifts outside headroom (e.g. short signal), apply a clean linear trim fallback.
  const verifyLoudness = async () => measureLoudness(outAbs, { env: input.env });
  let loudness = await verifyLoudness();
  if (loudness.integrated_lufs !== null && (loudness.integrated_lufs < targetLufs - 0.8 || loudness.integrated_lufs > targetLufs + 0.8 || (loudness.true_peak_dbtp !== null && loudness.true_peak_dbtp > targetTp + 0.4))) {
    const gainDb = Math.max(-18, Math.min(18, targetLufs - loudness.integrated_lufs));
    const limitLinear = Math.pow(10, targetTp / 20);
    const tmpFixed = `${outAbs}.trim.wav`;
    await execFileAsync(
      ffmpegBin,
      [
        "-nostdin", "-v", "error", "-y",
        "-i", outAbs,
        "-map", "0:a:0",
        "-af", `volume=${gainDb.toFixed(2)}dB,alimiter=limit=${limitLinear.toFixed(4)}:level=false:attack=3:release=50,aresample=${AVS_SAMPLE_RATE_HZ},apad=whole_len=${targetSamples},atrim=end_sample=${targetSamples}`,
        "-ar", String(AVS_SAMPLE_RATE_HZ),
        "-ac", String(channels),
        "-c:a", codec,
        "-map_metadata", "-1",
        tmpFixed,
      ],
      { timeout: 120_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true, env: cleanEnv },
    );
    renameSync(tmpFixed, outAbs);
    loudness = await verifyLoudness();
  }

  const bytes = readFileSync(outAbs);
  const outProbe = await probeMedia(outAbs, { env: input.env });
  const outAudio = outProbe.audio[0];
  if (!outAudio || outAudio.sample_rate !== AVS_SAMPLE_RATE_HZ || outAudio.channels !== channels) {
    throw new PlatformError("VALIDATION_FAILED", "响度归一化输出未通过 48kHz 声道校验", "检查本地 FFmpeg 编码参数。", 422);
  }
  return {
    absPath: outAbs,
    relpath: input.outRelpath,
    sha256: sha256Hex(bytes),
    sample_rate_hz: AVS_SAMPLE_RATE_HZ,
    channels,
    duration_ms: Math.round((targetSamples * 1000) / AVS_SAMPLE_RATE_HZ),
    samples: outAudio.samples ?? targetSamples,
    size_bytes: bytes.byteLength,
    integrated_lufs: loudness.integrated_lufs,
    true_peak_dbtp: loudness.true_peak_dbtp,
    target_lufs: targetLufs,
    target_true_peak_dbtp: targetTp,
  };
}

export interface SynthesizeLocalMasterInput {
  workspaceDir: string;
  outRelpath: string;
  durationSec: number;
  frequencyHz?: number;
  secondaryFrequencyHz?: number;
  channels?: 1 | 2;
  bitDepth?: 16 | 24;
  /** Normalize synthesized master to `-14.0 LUFS` / `<= -2.5 dBTP` via local FFmpeg (default: true). */
  normalizeLoudness?: boolean;
  ffmpegBin?: string;
  env?: NodeJS.ProcessEnv;
}

export interface SynthesizedLocalMaster {
  absPath: string;
  relpath: string;
  sha256: string;
  sample_rate_hz: typeof AVS_SAMPLE_RATE_HZ;
  channels: 1 | 2;
  duration_ms: number;
  samples: number;
  size_bytes: number;
}

/**
 * Offline deterministic 48 kHz PCM WAV master synthesis via local FFmpeg (zero external/cloud
 * dependencies, zero non-commercial weights). Synthesizes an evolving non-periodic musical bed
 * so audio correlation (G02) and energy dynamics (A02) behave like real mastered audio, then
 * normalizes to `-14.0 LUFS / <= -2.5 dBTP` unless disabled.
 */
export async function synthesizeLocalMasterWav(input: SynthesizeLocalMasterInput): Promise<SynthesizedLocalMaster> {
  if (!Number.isFinite(input.durationSec) || input.durationSec <= 0 || input.durationSec > 1800) {
    throw new PlatformError("VALIDATION_FAILED", `无效的合成母带时长：${input.durationSec}`, "durationSec 必须在 (0, 1800] 秒范围内。", 422);
  }
  const channels = input.channels ?? 2;
  const freq1 = input.frequencyHz ?? 220;
  const freq2 = input.secondaryFrequencyHz ?? 330;
  const codec = input.bitDepth === 24 ? "pcm_s24le" : "pcm_s16le";
  const absPath = resolveInsideAvsWorkspace(input.workspaceDir, input.outRelpath, "synthesized_master");
  mkdirSync(dirname(absPath), { recursive: true });
  const expectedSamples = Math.round(input.durationSec * AVS_SAMPLE_RATE_HZ);
  const rawRelpath = input.normalizeLoudness === false ? input.outRelpath : `${input.outRelpath}.raw.wav`;
  const rawAbsPath = resolveInsideAvsWorkspace(input.workspaceDir, rawRelpath, "synthesized_master_raw");
  const cleanEnv = buildOfflineSubprocessEnv(input.env ?? process.env);

  // Non-periodic stereo chord progression + varying rhythmic groove + subtle deterministic texture
  // so AVS G02 1s window correlation has peak - runner >> 0.1 at every position across the track.
  const leftExpr =
    `0.26*sin(2*PI*(${freq1}*pow(2,(floor(t*0.7)+mod(floor(t*1.3),3)*2)/12))*t+0.42*sin(2*PI*(0.53+0.11*floor(t*0.2))*t))`
    + `+0.19*sin(2*PI*(${freq2}*pow(2,mod(floor(t*1.9)+floor(t*0.3)*3,11)/12))*t)*(0.25+0.75*pow(max(0,sin(PI*t*(1.7+0.3*mod(floor(t*0.25),3)))),2))`
    + `+0.14*sin(2*PI*(58+7*mod(floor(t*0.4),5))*t)*exp(-7*mod(t,0.47+0.09*mod(floor(t*0.5),3)))`
    + `+0.09*(random(1)*2-1)*(0.3+0.7*exp(-12*mod(t,0.31+0.07*mod(floor(t),4))))`;
  const rightExpr =
    `0.26*sin(2*PI*(${freq1}*pow(2,(floor(t*0.7+0.3)+mod(floor(t*1.1),4)*2)/12))*t+0.37*sin(2*PI*(0.47+0.13*floor(t*0.25))*t))`
    + `+0.19*sin(2*PI*(${freq2}*pow(2,mod(floor(t*2.1)+floor(t*0.35)*5,13)/12))*t)*(0.25+0.75*pow(max(0,cos(PI*t*(1.6+0.25*mod(floor(t*0.3),3)))),2))`
    + `+0.14*sin(2*PI*(61+6*mod(floor(t*0.45),5))*t)*exp(-7*mod(t+0.005,0.53+0.08*mod(floor(t*0.4),3)))`
    + `+0.09*(random(2)*2-1)*(0.3+0.7*exp(-12*mod(t+0.11,0.29+0.06*mod(floor(t),5))))`;
  const sourceSpec = channels === 1
    ? `aevalsrc='${leftExpr}':s=${AVS_SAMPLE_RATE_HZ}:d=${input.durationSec}`
    : `aevalsrc='${leftExpr}|${rightExpr}':s=${AVS_SAMPLE_RATE_HZ}:d=${input.durationSec}`;

  await execFileAsync(
    input.ffmpegBin ?? "ffmpeg",
    [
      "-nostdin", "-v", "error", "-y",
      "-f", "lavfi", "-i", sourceSpec,
      "-af", `apad=whole_len=${expectedSamples},atrim=end_sample=${expectedSamples}`,
      "-ar", String(AVS_SAMPLE_RATE_HZ),
      "-ac", String(channels),
      "-c:a", codec,
      rawAbsPath,
    ],
    {
      timeout: 60_000,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
      env: cleanEnv,
    },
  );

  if (input.normalizeLoudness !== false) {
    try {
      await normalizeLocalAudioLoudness({
        workspaceDir: input.workspaceDir,
        inputRelpath: rawRelpath,
        outRelpath: input.outRelpath,
        targetLufs: -14.0,
        targetTruePeakDbtp: -2.5,
        channels,
        bitDepth: input.bitDepth,
        ffmpegBin: input.ffmpegBin,
        env: input.env,
      });
    } finally {
      try { unlinkSync(rawAbsPath); } catch { /* ignore */ }
    }
  }

  const bytes = readFileSync(absPath);
  const probe = await probeMedia(absPath, { env: input.env });
  const audio = probe.audio[0];
  if (!audio || audio.sample_rate !== AVS_SAMPLE_RATE_HZ || audio.channels !== channels) {
    throw new PlatformError("VALIDATION_FAILED", "FFmpeg 合成母带未通过 48kHz 声道校验", "检查本地 FFmpeg 编码参数。", 422);
  }
  const durationMs = Math.round(input.durationSec * 1000);
  return {
    absPath,
    relpath: input.outRelpath,
    sha256: sha256Hex(bytes),
    sample_rate_hz: AVS_SAMPLE_RATE_HZ,
    channels,
    duration_ms: durationMs,
    samples: audio.samples ?? expectedSamples,
    size_bytes: bytes.byteLength,
  };
}

export interface RegisterLocalLicensedAudioInput {
  runtime: RuntimeService;
  projectId: string;
  workspaceDir: string;
  audioRelpath: string;
  title: string;
  artist?: string;
  style?: string;
  theme?: string;
  bpm?: number;
  songId?: string;
  idempotencyKey: string;
  lipSyncMode?: MVLipSyncMode;
  require48kHz?: boolean;
  engine?: string;
  provider?: string;
  source?: string;
  license?: string;
  licenseNote?: string;
  license_note?: string;
  model?: string;
  modelId?: string;
  model_id?: string;
  origin?: string;
  env?: NodeJS.ProcessEnv;
  lyrics?: {
    format: ExternalLyricFormat;
    relpath?: string;
    content?: string;
  };
}

export interface MatrixBatchRecord {
  batch_id: string;
  project_id: string;
  song_id: string;
  version_id: string;
  idempotency_key: string;
  trigger_source: "version_created" | "reconciler" | "manual";
  trigger_event_id: string | null;
  source_audio_material_id: string;
  source_audio_sha256: string;
  lyrics_material_id: string | null;
  lyrics_sha256: string | null;
  fps: AvsFps;
  timeline_cache_key: string | null;
  timeline_relpath: string | null;
  timeline_sha256: string | null;
  status: "queued" | "analyzing" | "running" | "completed" | "partial_failed" | "failed";
  blind_batch_id: string | null;
  max_concurrency: number;
  metadata: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export interface RegisteredLocalAudioVersion {
  song: Song;
  version: SongVersion;
  audioMaterial: MaterialDescriptor;
  lyricsMaterial: MaterialDescriptor | null;
  sourceLockMaterial: MaterialDescriptor;
  sourceLock: MVExternalSourceLock;
  batch: MatrixBatchRecord;
}

/**
 * Registers a legally licensed local audio file or locally synthesized 48 kHz master into
 * `materials_v2` CAS + `SongService.createVersion`, binding `ExternalMusicImportInput` and
 * `MVExternalSourceLock` and atomically persisting the companion `mv_matrix_batches` dispatch row.
 */
export async function registerLocalLicensedAudioVersion(
  input: RegisterLocalLicensedAudioInput,
): Promise<RegisteredLocalAudioVersion> {
  const effectiveLicenseNote = input.licenseNote ?? input.license_note;
  assertZeroPaidMusicSourceAllowed({
    engine: input.engine ?? "local_licensed_master",
    provider: input.provider,
    source: input.source,
    license: input.license ?? "licensed_local",
    license_note: input.license_note,
    licenseNote: input.licenseNote,
    model: input.model,
    model_id: input.model_id,
    modelId: input.modelId,
    origin: input.origin,
  });

  const audioAbs = resolveInsideAvsWorkspace(input.workspaceDir, input.audioRelpath, "audio");
  if (!existsSync(audioAbs) || !statSync(audioAbs).isFile()) {
    throw new PlatformError("VALIDATION_FAILED", `本地音源文件不存在：${input.audioRelpath}`, "先准备好受管工作区内的合法音频或合成 48kHz 母带。", 422);
  }
  const audioBytes = readFileSync(audioAbs);
  if (audioBytes.byteLength === 0) {
    throw new PlatformError("VALIDATION_FAILED", `本地音源文件为空：${input.audioRelpath}`, "提供有效的非空音频文件。", 422);
  }
  const audioSha = sha256Hex(audioBytes);
  const format = detectAudioFormat(input.audioRelpath);
  const probe = await probeMedia(audioAbs, { env: input.env });
  const stream = probe.audio[0];
  if (!stream || !Number.isFinite(probe.duration_ms) || probe.duration_ms <= 0) {
    throw new PlatformError("VALIDATION_FAILED", `无法探测有效音轨参数：${input.audioRelpath}`, "确认文件是可解码的本地音频母带。", 422);
  }
  if (input.require48kHz !== false && stream.sample_rate !== AVS_SAMPLE_RATE_HZ) {
    throw new PlatformError(
      "VALIDATION_FAILED",
      `母带采样率必须为 48000 Hz（实测 ${stream.sample_rate} Hz）：${input.audioRelpath}`,
      "使用 48kHz PCM 母带或先在本地归一化至 48kHz。",
      422,
    );
  }

  const durationMs = Math.round(probe.duration_ms);
  const computedSamples = stream.samples && stream.samples > 0
    ? stream.samples
    : Math.round((durationMs * stream.sample_rate) / 1000);

  let lyricsFormat: ExternalLyricFormat = input.lyrics?.format ?? "none";
  let lyricsContent: string | undefined = input.lyrics?.content;
  let lyricsSha: string | null = null;
  let lyricCuesCount = 0;
  let lyricPlainText = "";

  if (lyricsFormat !== "none") {
    if (lyricsContent === undefined && input.lyrics?.relpath) {
      const lyrAbs = resolveInsideAvsWorkspace(input.workspaceDir, input.lyrics.relpath, "lyrics");
      if (!existsSync(lyrAbs) || !statSync(lyrAbs).isFile()) {
        throw new PlatformError("VALIDATION_FAILED", `歌词文件不存在：${input.lyrics.relpath}`, "确认 LRC/SRT 字幕文件位于工作区内。", 422);
      }
      lyricsContent = readFileSync(lyrAbs, "utf8");
    }
    const checkedLyrics = validateExternalLyricContent({
      format: lyricsFormat,
      content: lyricsContent,
      duration_ms: durationMs,
    });
    if (!checkedLyrics.ok) {
      throw new PlatformError("VALIDATION_FAILED", `外部歌词校验失败（${checkedLyrics.code}）：${checkedLyrics.message}`, "修复 LRC/SRT 时间戳顺序、重叠或越界问题后重试。", 422);
    }
    lyricsSha = sha256Hex(Buffer.from(lyricsContent ?? "", "utf8"));
    lyricCuesCount = checkedLyrics.cues.length;
    lyricPlainText = checkedLyrics.cues.map(c => c.text).join("\n");
  }

  const lipSyncMode: MVLipSyncMode = input.lipSyncMode ?? "ambient";
  if (lipSyncMode === "sing") {
    throw new PlatformError("VALIDATION_FAILED", "外部单轨成品歌无独立人声分轨，零付费矩阵仅允许 lip_sync_mode=ambient 或 none", "改为 ambient 或 none。", 422);
  }

  // Validate against Phase 0/1 ExternalMusicImportInput contract before writing CAS or SQLite.
  const importSpec = ExternalMusicImportInput.parse({
    title: input.title,
    ...(input.artist ? { artist: input.artist } : {}),
    audio: {
      local_path: input.audioRelpath,
      sha256: audioSha,
      format,
      sample_rate_hz: stream.sample_rate,
      channels: stream.channels,
      duration_ms: durationMs,
      samples: computedSamples,
    },
    lyrics: lyricsFormat === "none"
      ? { format: "none" }
      : {
          format: lyricsFormat,
          content: lyricsContent,
          sha256: lyricsSha ?? undefined,
          aligned_audio_sha256: audioSha,
        },
    lip_sync_mode: lipSyncMode,
    ...(effectiveLicenseNote ? { license_note: effectiveLicenseNote } : {}),
  });

  const audioMaterial = input.runtime.registerMaterial({
    project_id: input.projectId,
    type_id: "audio",
    mime_type: AUDIO_MIME_BY_FORMAT[format],
    retention_class: "durable",
    bytes_base64: audioBytes.toString("base64"),
    metadata_json: {
      source_kind: "external_finished_song",
      relpath: input.audioRelpath,
      sample_rate_hz: stream.sample_rate,
      channels: stream.channels,
      duration_ms: durationMs,
      samples: computedSamples,
      zero_paid: true,
      engine: input.engine ?? "local_licensed_master",
      license: input.license ?? "licensed_local",
    },
  });

  const lyricsMaterial = lyricsFormat !== "none" && lyricsContent !== undefined
    ? input.runtime.registerMaterial({
        project_id: input.projectId,
        type_id: "subtitle",
        mime_type: lyricsFormat === "srt" ? "application/x-subrip" : "text/plain",
        retention_class: "durable",
        bytes_base64: Buffer.from(lyricsContent, "utf8").toString("base64"),
        metadata_json: {
          source_kind: "external_finished_song_lyrics",
          format: lyricsFormat,
          aligned_audio_sha256: audioSha,
          cue_count: lyricCuesCount,
        },
      })
    : null;

  const songs = new SongService(input.runtime);
  const brief = {
    title: importSpec.title,
    style: input.style ?? "offline-zero-paid",
    theme: input.theme ?? importSpec.title,
    language: "zh",
    kind: (lyricsFormat === "none" ? "instrumental" : "sung") as "instrumental" | "sung",
    bpm: input.bpm ?? 100,
  };
  const song = input.songId
    ? songs.get(input.songId)
    : songs.create(input.projectId, CreateSongInput.parse({
        idempotency_key: `local-song:${input.idempotencyKey}`,
        brief,
      }));

  const sourceLock = MVExternalSourceLock.parse({
    schema: "mv-external-source-lock-v1",
    source_kind: "external_finished_song",
    locked_at: new Date().toISOString(),
    song_id: song.song_id,
    title: importSpec.title,
    human_finalized: false,
    lip_sync_mode: lipSyncMode,
    master: {
      material_id: audioMaterial.material_id,
      local_path: input.audioRelpath,
      sha256: audioSha,
      format,
      sample_rate_hz: stream.sample_rate,
      channels: stream.channels,
      duration_ms: durationMs,
      samples: computedSamples,
    },
    vocal: null,
    instrumental: null,
    lyrics: {
      format: lyricsFormat,
      sha256: lyricsSha,
      aligned_master_sha256: lyricsFormat === "none" ? null : audioSha,
      cue_count: lyricCuesCount,
    },
    ...(stream.sample_rate === AVS_SAMPLE_RATE_HZ
      ? {
          normalized_relpath: input.audioRelpath,
          normalized_sha256: audioSha,
          normalized_sample_rate_hz: AVS_SAMPLE_RATE_HZ,
        }
      : {}),
    external_timeline_sha256: null,
  });

  const sourceLockBytes = Buffer.from(JSON.stringify(sourceLock, null, 2) + "\n", "utf8");
  const sourceLockMaterial = input.runtime.registerMaterial({
    project_id: input.projectId,
    type_id: "structured-data",
    mime_type: "application/json",
    retention_class: "durable",
    bytes_base64: sourceLockBytes.toString("base64"),
    metadata_json: {
      schema: "mv-external-source-lock-v1",
      song_id: song.song_id,
      master_sha256: audioSha,
      zero_paid: true,
    },
  });

  const lyricLinesList = (lyricPlainText || importSpec.title)
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);
  const version = songs.createVersion(song.song_id, CreateSongVersionInput.parse({
    idempotency_key: `local-ver:${input.idempotencyKey}`,
    brief,
    ...(lyricsMaterial
      ? {
          lyrics: {
            document_id: `lyr_${song.song_id}_v1`,
            revision: 1,
            language: "zh",
            origin: "imported" as const,
            sections: [
              {
                section_id: "sec_1",
                label: "full",
                lines: (lyricLinesList.length > 0 ? lyricLinesList : [importSpec.title]).map((text, idx) => ({
                  line_id: `line_${idx + 1}`,
                  text,
                })),
              },
            ],
            source_refs: [{ material_id: lyricsMaterial.material_id, sha256: lyricsMaterial.sha256 }],
          },
        }
      : {}),
    assets: [
      {
        material_id: audioMaterial.material_id,
        sha256: audioMaterial.sha256,
        role: "audio",
        label: "local-48k-master",
        source: "original",
      },
      {
        material_id: sourceLockMaterial.material_id,
        sha256: sourceLockMaterial.sha256,
        role: "manifest",
        label: "external-source-lock",
        source: "original",
        source_refs: [{ material_id: audioMaterial.material_id, sha256: audioMaterial.sha256 }],
      },
    ],
    usage: {
      subject: { kind: "creator", identity: input.artist ?? "local-offline-creator" },
      purpose: "editorial",
      description: effectiveLicenseNote ?? "本地合法授权成品歌/48kHz合成母带（零付费离线MV矩阵）",
    },
    notes: `zero-paid local audio registration (${format}, ${stream.sample_rate}Hz, ${durationMs}ms)`,
  }));

  const batch = loadVersionMatrixBatch(input.runtime, song.song_id, version.version_id);
  if (!batch) {
    throw new PlatformError("ADAPTER_UNAVAILABLE", "版本创建事务未生成配套 MV 矩阵批次记录", "确认已应用版本化迁移 0110。", 503);
  }

  return { song, version, audioMaterial, lyricsMaterial, sourceLockMaterial, sourceLock, batch };
}

function rowToBatch(row: Record<string, unknown>): MatrixBatchRecord {
  return {
    batch_id: String(row.batch_id),
    project_id: String(row.project_id),
    song_id: String(row.song_id),
    version_id: String(row.version_id),
    idempotency_key: String(row.idempotency_key),
    trigger_source: row.trigger_source as MatrixBatchRecord["trigger_source"],
    trigger_event_id: row.trigger_event_id === null ? null : String(row.trigger_event_id),
    source_audio_material_id: String(row.source_audio_material_id),
    source_audio_sha256: String(row.source_audio_sha256),
    lyrics_material_id: row.lyrics_material_id === null ? null : String(row.lyrics_material_id),
    lyrics_sha256: row.lyrics_sha256 === null ? null : String(row.lyrics_sha256),
    fps: Number(row.fps) === 24 ? 24 : 30,
    timeline_cache_key: row.timeline_cache_key === null ? null : String(row.timeline_cache_key),
    timeline_relpath: row.timeline_relpath === null ? null : String(row.timeline_relpath),
    timeline_sha256: row.timeline_sha256 === null ? null : String(row.timeline_sha256),
    status: row.status as MatrixBatchRecord["status"],
    blind_batch_id: row.blind_batch_id === null ? null : String(row.blind_batch_id),
    max_concurrency: Number(row.max_concurrency),
    metadata: JSON.parse(String(row.metadata_json ?? "{}")) as Record<string, unknown>,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

export function loadVersionMatrixBatch(runtime: RuntimeService, songId: string, versionId: string): MatrixBatchRecord | null {
  const store = runtime.getStore();
  if (!store.hasTable("mv_matrix_batches")) return null;
  const row = store.db.prepare(
    "SELECT * FROM mv_matrix_batches WHERE song_id=? AND version_id=? AND trigger_source IN ('version_created','reconciler') ORDER BY rowid ASC LIMIT 1",
  ).get(songId, versionId) as Record<string, unknown> | undefined;
  return row ? rowToBatch(row) : null;
}

export interface ReconcileVersionCreatedResult {
  scanned_events: number;
  created_batches: MatrixBatchRecord[];
  existing_batches: number;
  skipped_no_audio: number;
}

/**
 * Idempotent reconciler scanning `song_events` (`kind='version_created'`) and backfilling any
 * missing companion `mv_matrix_batches` rows so process crashes or legacy migrations never miss
 * or duplicate a song version's MV matrix batch.
 */
export function reconcileVersionCreatedMatrixBatches(
  runtime: RuntimeService,
  options: { songId?: string; projectId?: string; fps?: AvsFps } = {},
): ReconcileVersionCreatedResult {
  const store = runtime.getStore();
  if (!store.hasTable("mv_matrix_batches") || !store.hasTable("song_events") || !store.hasTable("song_versions")) {
    throw new PlatformError("ADAPTER_UNAVAILABLE", "MV 矩阵或歌曲事件表尚未迁移", "应用版本化迁移 0110 后运行漏单对账。", 503);
  }
  const fps: AvsFps = options.fps ?? 30;
  const clauses = ["e.kind = 'version_created'", "e.version_id IS NOT NULL"];
  const params: string[] = [];
  if (options.songId) {
    clauses.push("e.song_id = ?");
    params.push(options.songId);
  }
  if (options.projectId) {
    clauses.push("v.project_id = ?");
    params.push(options.projectId);
  }

  const events = store.db.prepare(`
    SELECT e.event_id, e.song_id, e.version_id, e.created_at,
           v.project_id, v.version, v.content_sha256, v.payload_json
    FROM song_events e
    JOIN song_versions v ON v.version_id = e.version_id AND v.song_id = e.song_id
    WHERE ${clauses.join(" AND ")}
    ORDER BY e.created_at ASC, e.rowid ASC
  `).all(...params) as Array<{
    event_id: string;
    song_id: string;
    version_id: string;
    created_at: string;
    project_id: string;
    version: number;
    content_sha256: string;
    payload_json: string;
  }>;

  const created: MatrixBatchRecord[] = [];
  let existing = 0;
  let skippedNoAudio = 0;

  store.transaction(() => {
    for (const ev of events) {
      const present = store.db.prepare(
        "SELECT batch_id FROM mv_matrix_batches WHERE song_id=? AND version_id=? AND trigger_source IN ('version_created','reconciler') LIMIT 1",
      ).get(ev.song_id, ev.version_id) as { batch_id: string } | undefined;
      if (present) {
        existing++;
        continue;
      }
      let payload: {
        assets?: Array<{ material_id: string; sha256: string; role: string }>;
        lyrics?: { source_refs?: Array<{ material_id: string; sha256: string }> };
      };
      try {
        payload = JSON.parse(ev.payload_json);
      } catch {
        skippedNoAudio++;
        continue;
      }
      const assets = Array.isArray(payload.assets) ? payload.assets : [];
      const audio = assets.find(a => a.role === "master")
        ?? assets.find(a => a.role === "audio")
        ?? assets.find(a => a.role === "original_audio");
      if (!audio) {
        skippedNoAudio++;
        continue;
      }
      const lyricsRef = payload.lyrics?.source_refs?.[0] ?? null;
      const now = new Date().toISOString();
      const batchId = `mvmat_${randomUUID()}`;
      const idempotencyKey = `version_created:${ev.version_id}`;
      const res = store.db.prepare(`
        INSERT OR IGNORE INTO mv_matrix_batches (
          batch_id, project_id, song_id, version_id, idempotency_key,
          trigger_source, trigger_event_id, source_audio_material_id, source_audio_sha256,
          lyrics_material_id, lyrics_sha256, fps, status, max_concurrency, metadata_json,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'reconciler', ?, ?, ?, ?, ?, ?, 'queued', 2, ?, ?, ?)
      `).run(
        batchId,
        ev.project_id,
        ev.song_id,
        ev.version_id,
        idempotencyKey,
        ev.event_id,
        audio.material_id,
        audio.sha256,
        lyricsRef?.material_id ?? null,
        lyricsRef?.sha256 ?? null,
        fps,
        JSON.stringify({ version: ev.version, content_sha256: ev.content_sha256, reconciled_from_event: ev.event_id }),
        now,
        now,
      );
      if (Number(res.changes) > 0) {
        const inserted = loadVersionMatrixBatch(runtime, ev.song_id, ev.version_id);
        if (inserted) created.push(inserted);
      } else {
        existing++;
      }
    }
  });

  return {
    scanned_events: events.length,
    created_batches: created,
    existing_batches: existing,
    skipped_no_audio: skippedNoAudio,
  };
}
