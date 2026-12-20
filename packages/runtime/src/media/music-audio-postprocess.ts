import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);
async function command(bin: string, argv: string[], signal?: AbortSignal) {
  signal?.throwIfAborted();
  return execute(bin, argv, { windowsHide: true, timeout: 60000, maxBuffer: 8 * 1024 * 1024, encoding: "utf8", signal });
}
export interface MusicLoudness {
  integrated_lufs: number;
  true_peak_dbtp: number;
  loudness_range_lu: number;
  threshold_lufs: number;
  target_offset_db: number;
}
type LoudnormResult = Record<string, string>;
function loudnormJSON(stderr: string): LoudnormResult {
  const matches = stderr.match(/\{\s*"input_i"[\s\S]*?\}/gu);
  if (!matches?.length) throw new Error("FFmpeg did not return loudness measurement");
  return JSON.parse(matches.at(-1)!) as LoudnormResult;
}
function finite(value: string | undefined, name: string): number {
  if (value === undefined || !/^-?\d+(?:\.\d+)?$/u.test(value)) throw new Error(`Unmeasurable or invalid ${name}`);
  const n = Number(value); if (!Number.isFinite(n)) throw new Error(`Unmeasurable ${name}`); return n;
}
function facts(value: LoudnormResult): MusicLoudness {
  return { integrated_lufs: finite(value.input_i, "integrated loudness"), true_peak_dbtp: finite(value.input_tp, "true peak"), loudness_range_lu: finite(value.input_lra, "loudness range"), threshold_lufs: finite(value.input_thresh, "threshold"), target_offset_db: finite(value.target_offset, "target offset") };
}
export async function measureMusicAudio(path: string, targets = { integrated_lufs: -16, true_peak_dbtp: -1.5, loudness_range_lu: 11 }, signal?: AbortSignal): Promise<MusicLoudness> {
  if (![targets.integrated_lufs, targets.true_peak_dbtp, targets.loudness_range_lu].every(Number.isFinite)) throw new Error("Invalid measurement targets");
  const r = await command("ffmpeg", ["-hide_banner", "-nostdin", "-i", path, "-map", "0:a:0", "-af", `loudnorm=I=${targets.integrated_lufs}:TP=${targets.true_peak_dbtp}:LRA=${targets.loudness_range_lu}:print_format=json`, "-f", "null", "-"], signal);
  // input_* describes the actual file. output_* describes a hypothetical
  // normalized stream and must never be reported as measured source loudness.
  return facts(loudnormJSON(r.stderr));
}
async function inspect(path: string, temp: string, name: string, signal?: AbortSignal) {
  const r = await command("ffprobe", ["-v", "error", "-show_format", "-show_streams", "-of", "json", path], signal);
  const p = JSON.parse(r.stdout) as { streams: Array<{ codec_type: string; codec_name: string; sample_rate: string; channels: number; bits_per_sample?: number; bits_per_raw_sample?: string }>; format?: { duration?: string } };
  const audios = p.streams.filter(s => s.codec_type === "audio"), audio = audios[0];
  if (audios.length !== 1 || !audio || !Number.isInteger(audio.channels) || audio.channels < 1 || audio.channels > 2) throw new Error("Music processing requires one mono or stereo audio stream");
  const rate = Number(audio.sample_rate), duration = Number(p.format?.duration);
  if (!Number.isInteger(rate) || rate < 8000 || rate > 192000 || !Number.isFinite(duration) || duration <= 0 || duration > 600) throw new Error("Unsupported or invalid music audio duration/rate");
  const decoded = join(temp, name + ".s32le");
  await command("ffmpeg", ["-hide_banner", "-nostdin", "-n", "-v", "error", "-i", path, "-map", "0:a:0", "-c:a", "pcm_s32le", "-f", "s32le", decoded], signal);
  const bytes = (await fs.stat(decoded)).size, samples = bytes / (audio.channels * 4);
  if (!Number.isSafeInteger(samples) || samples <= 0) throw new Error("Invalid actual decoded PCM sample count");
  return { samples, sample_rate: rate, channels: audio.channels, codec: audio.codec_name, bits: Number(audio.bits_per_raw_sample ?? audio.bits_per_sample), duration_sec: samples / rate };
}
export interface MusicMasteringInput {
  inPath: string; outPath: string; workDir: string; signal?: AbortSignal;
  target_lufs?: number; target_true_peak_dbtp?: number; target_lra_lu?: number;
}
/** Two measured loudnorm passes plus independent output measurement and full
 * decoded sample-count checks. Prepares a candidate; no selection/certification. */
export async function masterMusicAudio(args: MusicMasteringInput) {
  args.signal?.throwIfAborted();
  const target = { integrated_lufs: args.target_lufs ?? -16, true_peak_dbtp: args.target_true_peak_dbtp ?? -1.5, loudness_range_lu: args.target_lra_lu ?? 11 };
  if (!Number.isFinite(target.integrated_lufs) || target.integrated_lufs < -70 || target.integrated_lufs > -5 || !Number.isFinite(target.true_peak_dbtp) || target.true_peak_dbtp < -9 || target.true_peak_dbtp > 0 || !Number.isFinite(target.loudness_range_lu) || target.loudness_range_lu < 1 || target.loudness_range_lu > 50) throw new Error("Invalid mastering targets");
  if (resolve(args.inPath).toLowerCase() === resolve(args.outPath).toLowerCase() || extname(args.outPath).toLowerCase() !== ".wav") throw new Error("Master must be a new WAV, never the source file");
  const work = resolve(args.workDir); await fs.mkdir(work, { recursive: true });
  const temp = await fs.mkdtemp(join(work, "music-master-"));
  try {
    if ((await fs.stat(args.inPath)).size > 256 * 1024 * 1024) throw new Error("Music source exceeds the processing size bound");
    const inputBytes = await fs.readFile(args.inPath), sourceSHA = createHash("sha256").update(inputBytes).digest("hex");
    // Both passes read the same owned snapshot, never a mutable caller path.
    const snapshot = join(temp, "frozen-source.bin"); await fs.writeFile(snapshot, inputBytes, { flag: "wx" });
    const source = await inspect(snapshot, temp, "source", args.signal);
    const first = await measureMusicAudio(snapshot, target, args.signal);
    const filter = `loudnorm=I=${target.integrated_lufs}:TP=${target.true_peak_dbtp}:LRA=${target.loudness_range_lu}:measured_I=${first.integrated_lufs}:measured_TP=${first.true_peak_dbtp}:measured_LRA=${first.loudness_range_lu}:measured_thresh=${first.threshold_lufs}:offset=${first.target_offset_db}:linear=true:print_format=json`;
    const rendered = join(temp, "candidate.wav");
    const second = await command("ffmpeg", ["-hide_banner", "-nostdin", "-n", "-i", snapshot, "-map", "0:a:0", "-af", filter, "-ar", "48000", "-ac", String(source.channels), "-c:a", "pcm_s24le", rendered], args.signal);
    const pass2 = loudnormJSON(second.stderr), output = await inspect(rendered, temp, "output", args.signal), measured = await measureMusicAudio(rendered, target, args.signal);
    const expectedSamples = Math.round(source.samples * 48000 / source.sample_rate);
    if (output.sample_rate !== 48000 || output.bits !== 24 || output.codec !== "pcm_s24le" || output.channels !== source.channels || output.samples !== expectedSamples) throw new Error("Master format or complete sample duration mismatch");
    if (Math.abs(measured.integrated_lufs - target.integrated_lufs) > 0.5 || measured.true_peak_dbtp > target.true_peak_dbtp + 0.1) throw new Error("Measured master loudness/true peak failed target rules");
    if (createHash("sha256").update(await fs.readFile(args.inPath)).digest("hex") !== sourceSHA) throw new Error("Source audio changed during mastering");
    await fs.mkdir(dirname(resolve(args.outPath)), { recursive: true });
    args.signal?.throwIfAborted();
    await fs.copyFile(rendered, args.outPath, constants.COPYFILE_EXCL);
    if (args.signal?.aborted) { await fs.unlink(args.outPath); args.signal.throwIfAborted(); }
    const outputSHA = createHash("sha256").update(await fs.readFile(args.outPath)).digest("hex");
    return { path: args.outPath, source_sha256: sourceSHA, output_sha256: outputSHA, source, output, targets: target, source_loudness: first, measured_output: measured, normalization_type: pass2.normalization_type, expected_output_samples: expectedSamples, resampled: source.sample_rate !== 48000, sample_count_policy: "round(source_samples * 48000 / source_sample_rate)" as const, full_decoded_samples_preserved: true as const, measured_validation_passed: true as const, two_pass_loudnorm: true as const, requires_review: true as const, business_stage3_approved: false as const };
  } finally {
    if (dirname(resolve(temp)) !== work) throw new Error("Master temporary directory ownership mismatch");
    await fs.rm(resolve(temp), { recursive: true, force: true });
  }
}
