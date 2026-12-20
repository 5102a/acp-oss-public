import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { ffmpeg, ffprobe } from "./ff.ts";
import { TtsAdapter } from "./tts.ts";
import { layoutDialogueTimings, toSrt, toAss, type TimedSegment } from "@acp/sdk";
import type { DialogueLine, DeliveryAssetMeta, VideoMeta, AudioMeta } from "@acp/contract";

/**
 * C06/C07/C08 — offline media assembly service (real ffmpeg execution).
 *
 * Dialogue -> TTS (real) -> subtitle timeline (from real audio durations) ->
 * audio mix (gain / fade / duck / loudnorm) -> video concat with optional
 * subtitle burn-in -> immutable, versioned DeliveryAsset.
 */

export class MediaService {
  private deliveries = new Map<string, DeliveryAssetMeta>();

  constructor(
    private readonly workDir: string,
    private readonly tts: TtsAdapter,
  ) {}

  /** C04/C06: synthesize each dialogue line and lay out its subtitle timing. */
  async synthesizeDialogue(inputs: { speaker: string; text: string; voice_profile: string; language: string }[], outStem: string): Promise<{ wavs: string[]; lines: DialogueLine[] }> {
    const segments: TimedSegment[] = [];
    const wavs: string[] = [];
    for (let i = 0; i < inputs.length; i++) {
      const inp = inputs[i]!;
      const wav = join(this.workDir, `${outStem}_line${i + 1}.wav`);
      const r = await this.tts.synthesize({ speaker: inp.speaker, text: inp.text, language: inp.language, outWav: wav });
      wavs.push(wav);
      segments.push({ speaker: inp.speaker, text: inp.text, voice_profile: inp.voice_profile, duration_sec: r.durationSec });
    }
    const lines = layoutDialogueTimings(segments);
    return { wavs, lines };
  }

  /** C06: render subtitles to srt or ass file. */
  async renderSubtitles(lines: DialogueLine[], format: "srt" | "ass", opts: { width: number; height: number; outPath: string }): Promise<string> {
    const text = format === "srt" ? toSrt(lines) : toAss(lines, { width: opts.width, height: opts.height });
    await fs.writeFile(opts.outPath, text, "utf8");
    return opts.outPath;
  }

  /** C07: mix dialogue + bgm + sfx with gain / fade / ducking / loudnorm. */
  async mixAudio(args: {
    dialogueWavs: string[];
    bgmPath: string | null;
    sfxPaths: string[];
    bgmGainDb: number;
    fadeInSec: number;
    fadeOutSec: number;
    outPath: string;
  }): Promise<{ path: string; meta: AudioMeta }> {
    if (!args.dialogueWavs.length || args.dialogueWavs.length > 1000 || args.sfxPaths.length > 1000 ||
        !Number.isFinite(args.bgmGainDb) || args.bgmGainDb < -100 || args.bgmGainDb > 24 ||
        !Number.isFinite(args.fadeInSec) || args.fadeInSec < 0 || !Number.isFinite(args.fadeOutSec) || args.fadeOutSec < 0) throw new Error("Invalid audio mix parameters");
    const sourcePaths = [...args.dialogueWavs, ...args.sfxPaths, ...(args.bgmPath ? [args.bgmPath] : [])];
    if (sourcePaths.some(p => /[\r\n\0]/u.test(p) || resolve(p).toLowerCase() === resolve(args.outPath).toLowerCase())) throw new Error("Audio mix output must not replace an input");
    await fs.mkdir(this.workDir, { recursive: true });
    const temp = await fs.mkdtemp(join(this.workDir, "audio-mix-"));
    try {
      // Each invocation owns its concat list and normalized dialogue, including
      // concurrent jobs using the same service/work directory.
      const concatList = join(temp, "concat.txt");
      await fs.writeFile(concatList, args.dialogueWavs.map((w) => `file '${resolve(w).replace(/\\/g, "/").replace(/'/g, "'\\''")}'`).join("\n"), "utf8");
      const dialogueMono = join(temp, "dialogue.wav");
      await ffmpeg(["-f", "concat", "-safe", "0", "-i", concatList, "-ar", "48000", "-ac", "2", dialogueMono], { timeoutMs: 60000 });
      const duration = Number(await durationOf(dialogueMono));
      if (!Number.isFinite(duration) || duration <= 0) throw new Error("Dialogue has no valid audio duration");

      const filters: string[] = [];
      let inputs = ["-i", dialogueMono];
      let idx = 1;
      if (args.bgmPath) {
        inputs = [...inputs, "-stream_loop", "-1", "-i", args.bgmPath];
        filters.push(`[${idx}:a]volume=${db(args.bgmGainDb)}[bgm]`);
        // duck BGM under dialogue
        filters.push(`[0:a]asplit=2[dialogue][side]`);
        filters.push(`[bgm][side]sidechaincompress=threshold=0.02:ratio=8:attack=20:release=400[ducked]`);
        filters.push(`[dialogue][ducked]amix=inputs=2:duration=first:normalize=0[dialogue_bgm]`);
        idx++;
      }
      const sfxLabels: string[] = [];
      for (const sfx of args.sfxPaths) {
        inputs = [...inputs, "-i", sfx];
        filters.push(`[${idx}:a]volume=1.0[sfx${idx}]`);
        sfxLabels.push(`[sfx${idx}]`);
        idx++;
      }
      let mixLabel = args.bgmPath ? "[dialogue_bgm]" : "[0:a]";
      if (args.sfxPaths.length) {
        filters.push(`${mixLabel}${sfxLabels.join("")}amix=inputs=${1 + args.sfxPaths.length}:duration=first:normalize=0[mix1]`);
        mixLabel = "[mix1]";
      }
      const fades: string[] = [];
      if (args.fadeInSec > 0) fades.push(`afade=t=in:st=0:d=${Math.min(args.fadeInSec, duration)}`);
      if (args.fadeOutSec > 0) fades.push(`afade=t=out:st=${Math.max(0, duration - args.fadeOutSec)}:d=${Math.min(args.fadeOutSec, duration)}`);
      filters.push(`${mixLabel}${fades.length ? fades.join(",") : "anull"}[fade]`);
      filters.push(`[fade]loudnorm=I=-16:TP=-1.5:LRA=11[out]`);

      await ffmpeg([...inputs, "-filter_complex", filters.join(";"), "-map", "[out]", "-t", String(duration), "-ar", "48000", "-ac", "2", "-c:a", "pcm_s16le", args.outPath], { timeoutMs: 60000 });
      const probe = await ffprobe(args.outPath);
      return {
        path: args.outPath,
        meta: {
          duration_sec: probe.duration_sec ?? 0,
          sample_rate_hz: probe.sample_rate_hz ?? 48000,
          channels: probe.channels ?? 2,
          codec: "pcm_s16le",
          kind: "mixed",
        },
      };
    } finally {
      if (dirname(resolve(temp)) !== resolve(this.workDir)) throw new Error("Audio mix temporary directory ownership mismatch");
      await fs.rm(resolve(temp), { recursive: true, force: true });
    }
  }

  /** C08: concat shots + mux mixed audio + burn-in/sidecar subtitles -> MP4. */
  async assembleVideo(args: {
    shotPaths: string[];
    audioPath: string | null;
    /** Preserve each shot's native audio; never silently replace it with TTS. */
    nativeAudio?: boolean;
    subtitlePath: string | null;
    subtitleMode: "burn_in" | "sidecar" | "none";
    width: number;
    height: number;
    fps: number;
    outPath: string;
  }): Promise<{ path: string; meta: VideoMeta }> {
    if (!args.shotPaths.length) throw new Error("At least one shot is required");
    if (args.nativeAudio && args.audioPath) throw new Error("Native audio assembly cannot replace the original shot audio");
    // Normalize every shot to the same size/fps/sar, then concat.
    const normDir = join(this.workDir, "norm");
    await fs.mkdir(normDir, { recursive: true });
    const normed: string[] = [];
    for (let i = 0; i < args.shotPaths.length; i++) {
      const n = join(normDir, `shot${i}.mp4`);
      if (args.nativeAudio) {
        const source = await ffprobe(args.shotPaths[i]!);
        if (!source.channels || source.kind !== "video") throw new Error(`Native shot ${i} has no audio stream`);
      }
      await ffmpeg([
        "-i", args.shotPaths[i]!,
        "-vf", `scale=${args.width}:${args.height}:force_original_aspect_ratio=decrease,pad=${args.width}:${args.height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${args.fps}`,
        ...(args.nativeAudio ? ["-map", "0:v:0", "-map", "0:a:0", "-c:a", "aac", "-ar", "48000", "-ac", "2"] : ["-an"]), n,
      ]);
      normed.push(n);
    }
    const list = join(this.workDir, "vconcat.txt");
    await fs.writeFile(list, normed.map((n) => `file '${n.replace(/\\/g, "/")}'`).join("\n"), "utf8");
    const silentVideo = join(this.workDir, "concat_silent.mp4");
    await ffmpeg(["-f", "concat", "-safe", "0", "-i", list, "-c:v", "libx264", "-pix_fmt", "yuv420p", ...(args.nativeAudio ? ["-c:a", "aac"] : ["-an"]), silentVideo]);

    // Final mux: video + mixed audio (+ optional burned-in subtitles).
    const cmd = ["-i", silentVideo, ...(args.audioPath ? ["-i", args.audioPath] : [])];
    if (args.audioPath) cmd.push("-map", "0:v:0", "-map", "1:a:0");
    else if (args.nativeAudio) cmd.push("-map", "0:v:0", "-map", "0:a:0");
    if (args.subtitleMode === "burn_in" && args.subtitlePath) {
      // ffmpeg subtitles filter on Windows: forward slashes, escape the drive colon.
      const sub = args.subtitlePath.replace(/\\/g, "/").replace(":", "\\:");
      cmd.push("-vf", `subtitles='${sub}'`);
    }
    cmd.push("-c:v", "libx264", ...(args.audioPath || args.nativeAudio ? ["-c:a", "aac"] : ["-an"]), ...(args.audioPath ? ["-shortest"] : []), "-movflags", "+faststart", args.outPath);
    await ffmpeg(cmd);

    const probe = await ffprobe(args.outPath);
    return {
      path: args.outPath,
      meta: {
        duration_sec: probe.duration_sec ?? 0,
        width: probe.width ?? args.width,
        height: probe.height ?? args.height,
        fps: probe.fps ?? args.fps,
        codec: probe.codec ?? "h264",
        playable: probe.playable,
      },
    };
  }

  /** C08: immutable, versioned DeliveryAsset. v2 never overwrites v1. */
  async makeDelivery(args: {
    deliveryId: string;
    version: number;
    projectId: string;
    snapshotId: string;
    graphRevision: number;
    videoPath: string;
    shotMaterialIds: string[];
    audioMaterialIds: string[];
    subtitleMaterialId: string | null;
    coverMaterialId: string | null;
  }): Promise<DeliveryAssetMeta> {
    const key = `${args.deliveryId}#${args.version}`;
    if (this.deliveries.has(key)) throw new Error(`Delivery ${key} already exists (immutable; bump version)`);
    const buf = await fs.readFile(args.videoPath);
    const sha = createHash("sha256").update(buf).digest("hex");
    const probe = await ffprobe(args.videoPath);
    const meta: DeliveryAssetMeta = {
      delivery_id: args.deliveryId,
      version: args.version,
      project_id: args.projectId,
      snapshot_id: args.snapshotId,
      graph_revision: args.graphRevision,
      shot_material_ids: args.shotMaterialIds,
      audio_material_ids: args.audioMaterialIds,
      subtitle_material_id: args.subtitleMaterialId,
      cover_material_id: args.coverMaterialId,
      duration_sec: probe.duration_sec ?? 0,
      sha256: sha,
      created_at: new Date().toISOString(),
    };
    this.deliveries.set(key, meta);
    return meta;
  }

  getDelivery(deliveryId: string, version: number): DeliveryAssetMeta | undefined {
    return this.deliveries.get(`${deliveryId}#${version}`);
  }
}

function db(v: number): string {
  return `${v}dB`;
}
async function durationOf(path: string): Promise<string> {
  const p = await ffprobe(path);
  return String(p.duration_sec ?? 0);
}
