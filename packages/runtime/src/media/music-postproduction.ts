import { machineConfig } from '../config/machine.ts';
/** Runtime-owned music post-production: Demucs stems, stem mix/master and the native-review listening copy.
 * The Python scripts are the same ones `acp music finish` called; here the Runtime owns their inputs and outputs so
 * every product is committed with lineage. Reports record tool versions and script digests; they never claim
 * byte-level reproducibility and never approve the audio. */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { PlatformError } from "@acp/contract";

const execute = promisify(execFile);
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const MUSIC_SCRIPTS = new URL("../../../../scripts/music_publisher/", import.meta.url);
const scriptPath = (name: string) => fileURLToPath(new URL(name, MUSIC_SCRIPTS));
export const STEM_SEPARATION_TIMEOUT_MS = 1_800_000;
export const STEM_MIX_MASTER_TIMEOUT_MS = 900_000;
const MAX_STDOUT_BYTES = 16 * 1024 * 1024;
const STDERR_TAIL_CHARS = 16 * 1024;
const STEM_PACKAGES = ["demucs", "torch", "torchaudio", "soundfile", "numpy", "huggingface_hub", "PyYAML"];

function pythonBinary(): string { return machineConfig().python; }

async function killTree(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
  // Python starts ffmpeg/torch work of its own; on Windows only a tree kill stops those children.
  if (process.platform === "win32") await new Promise<void>((done) => execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }, () => { child.kill(); done(); }));
  else child.kill("SIGKILL");
}

function within(root: string, candidate: string): string {
  const base = resolve(root), target = resolve(base, candidate);
  if (target !== base && !target.startsWith(base + sep)) throw new PlatformError("TASK_NOT_RUNNABLE", "工具回执指向工作目录之外的文件", "检查音乐后期脚本输出。", 502);
  return target;
}

export interface PythonJsonResult { refused: boolean; result: Record<string, unknown>; stderr_tail: string }
/** One stdin-JSON Python tool run, exactly like the CLI: exit 0 is a result, exit 2 a reasoned refusal, anything else a crash. */
export async function runPythonJsonTool(script: string, request: unknown, options: { label: string; timeoutMs: number; cwd: string; signal?: AbortSignal }): Promise<PythonJsonResult> {
  options.signal?.throwIfAborted();
  return await new Promise<PythonJsonResult>((done, fail) => {
    const child = spawn(pythonBinary(), ["-X", "utf8", script], { cwd: options.cwd, windowsHide: true, env: { ...process.env, PYTHONIOENCODING: "utf-8" }, stdio: ["pipe", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    let stdoutBytes = 0, stderr = "", stopped: "timeout" | "abort" | "overflow" | null = null, settled = false;
    let stopping: Promise<void | Error> | undefined;
    let processError: (Error & { code?: string }) | null = null;
    const stop = (why: "timeout" | "abort" | "overflow") => { stopped ??= why; stopping ??= killTree(child).catch((error: Error) => error); };
    const timer = setTimeout(() => stop("timeout"), options.timeoutMs);
    const onAbort = () => stop("abort");
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const finish = async (error: (Error & { code?: string }) | null, code: number | null) => {
      if (settled) return; settled = true;
      clearTimeout(timer); options.signal?.removeEventListener("abort", onAbort);
      // Python can close its pipes before taskkill has finished terminating its FFmpeg descendants.
      const stopError = await stopping;
      if (stopError) return fail(stopError);
      const tail = stderr.trim().split(/\r?\n/).filter(Boolean).slice(-3).join("；").slice(-400);
      if (error?.code === "ENOENT") return fail(new PlatformError("ADAPTER_UNAVAILABLE", "缺少本地 Python 运行环境", "安装 Python，或用 ACP_PYTHON 指向可用解释器。", 503));
      if (stopped === "abort") return fail(new PlatformError("TASK_NOT_RUNNABLE", `${options.label}已取消`, "重新提交时将创建新候选。", 409));
      if (stopped === "timeout") return fail(new PlatformError("TASK_NOT_RUNNABLE", `${options.label}超时（${Math.round(options.timeoutMs / 1000)} 秒）`, "检查音频时长和本机负载后重试。", 504));
      if (stopped === "overflow") return fail(new PlatformError("TASK_NOT_RUNNABLE", `${options.label}输出超出上限`, "检查音乐后期脚本输出。", 502));
      if (error) return fail(new PlatformError("TASK_NOT_RUNNABLE", `${options.label}无法启动：${error.message.slice(0, 200)}`, "检查本地 Python 运行环境。", 503));
      if (code !== 0 && code !== 2) {
        if (/No module named/i.test(stderr)) return fail(new PlatformError("ADAPTER_UNAVAILABLE", `${options.label}缺少 Python 依赖：${tail}`, "安装脚本所需的 Python 包。", 503));
        return fail(new PlatformError("TASK_NOT_RUNNABLE", `${options.label}异常退出（${code}）：${tail}`, "查看脚本错误后重试。", 422));
      }
      const text = Buffer.concat(chunks).toString("utf8").trim();
      let parsed: unknown;
      try { parsed = JSON.parse(text); } catch {
        try { parsed = JSON.parse(text.split(/\r?\n/).filter(Boolean).at(-1) ?? ""); } catch { parsed = undefined; }
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return fail(new PlatformError("TASK_NOT_RUNNABLE", `${options.label}没有返回 JSON 结果`, "检查音乐后期脚本输出。", 502));
      done({ refused: code === 2, result: parsed as Record<string, unknown>, stderr_tail: stderr.slice(-2000) });
    };
    child.stdout!.on("data", (chunk: Buffer) => { stdoutBytes += chunk.length; if (stdoutBytes > MAX_STDOUT_BYTES) stop("overflow"); else chunks.push(chunk); });
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-STDERR_TAIL_CHARS); });
    child.on("error", (error) => { processError = error; });
    child.on("close", (code) => { void finish(processError, code); });
    child.stdin!.on("error", () => { /* the child may exit before reading stdin; its exit status is reported */ });
    child.stdin!.end(JSON.stringify(request));
  });
}

export interface PythonEnvironment { python_version: string; python_implementation: string; python_executable: string; packages: Record<string, string | null> }
const PYTHON_PROBE = [
  "import importlib.metadata as m, json, platform, sys",
  "def version(name):",
  "    try: return m.version(name)",
  "    except m.PackageNotFoundError: return None",
  "print(json.dumps({'python_version': platform.python_version(), 'python_implementation': platform.python_implementation(), 'python_executable': sys.executable, 'packages': {n: version(n) for n in sys.argv[1:]}}))",
].join("\n");
/** Installed versions as reported by the interpreter that runs the tool; no package is imported. */
export async function probePythonEnvironment(packages: readonly string[], signal?: AbortSignal): Promise<PythonEnvironment> {
  try {
    const { stdout } = await execute(pythonBinary(), ["-X", "utf8", "-c", PYTHON_PROBE, ...packages], { windowsHide: true, timeout: 60_000, encoding: "utf8", signal, env: { ...process.env, PYTHONIOENCODING: "utf-8" } });
    return JSON.parse(stdout.trim()) as PythonEnvironment;
  } catch (error) {
    if (signal?.aborted) throw error;
    if ((error as { code?: string }).code === "ENOENT") throw new PlatformError("ADAPTER_UNAVAILABLE", "缺少本地 Python 运行环境", "安装 Python，或用 ACP_PYTHON 指向可用解释器。", 503);
    throw new PlatformError("ADAPTER_UNAVAILABLE", `无法读取 Python 运行环境：${String((error as Error).message ?? error).slice(0, 200)}`, "检查本地 Python 运行环境。", 503);
  }
}

async function toolIdentity(bin: "ffmpeg" | "ffprobe", signal?: AbortSignal): Promise<string> {
  try {
    const { stdout } = await execute(bin, ["-hide_banner", "-version"], { windowsHide: true, timeout: 20_000, encoding: "utf8", signal });
    return stdout.split(/\r?\n/)[0]!.trim();
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new PlatformError("ADAPTER_UNAVAILABLE", `缺少本地 ${bin === "ffmpeg" ? "FFmpeg" : "FFprobe"}`, "安装可调用的音频处理工具。", 503);
  }
}
export async function mediaToolVersions(signal?: AbortSignal): Promise<{ ffmpeg: string; ffprobe: string }> {
  const [ffmpeg, ffprobe] = await Promise.all([toolIdentity("ffmpeg", signal), toolIdentity("ffprobe", signal)]);
  return { ffmpeg, ffprobe };
}

/** Repo-relative script path -> sha256, read before and after a run so a mid-run edit cannot be attributed. */
async function scriptDigests(names: readonly string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const name of names) {
    try { out[`scripts/music_publisher/${name}`] = sha256(await fs.readFile(scriptPath(name))); } catch {
      throw new PlatformError("ADAPTER_UNAVAILABLE", `缺少音乐后期脚本 ${name}`, "检查仓库 scripts/music_publisher 目录。", 503);
    }
  }
  return out;
}
async function assertScriptsUnchanged(before: Record<string, string>, names: readonly string[]): Promise<void> {
  const after = await scriptDigests(names);
  if (JSON.stringify(after) !== JSON.stringify(before)) throw new PlatformError("TASK_NOT_RUNNABLE", "音乐后期脚本在运行期间被修改", "重新运行以绑定实际执行的脚本版本。", 409);
}

const record = (value: unknown): Record<string, any> => (value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : {});

export interface StemSeparationParams { threads: number; shifts: number; overlap: number; seed: number; device?: 'cpu' | 'cuda'; instrumental_method?: 'original_minus_vocal' | 'sum_of_non_vocal_sources' }
export interface ProducedAudio { bytes: Buffer; sha256: string; facts: Record<string, unknown> }
export interface AudioSource { path: string; sha256: string; material_id: string }

function refusalError(label: string, reason: string, unavailable: RegExp): PlatformError {
  return unavailable.test(reason)
    ? new PlatformError("ADAPTER_UNAVAILABLE", `${label}运行环境不可用：${reason.slice(0, 240)}`, "安装所需依赖和本地模型缓存后重试。", 503)
    : new PlatformError("VALIDATION_FAILED", `${label}拒绝：${reason.slice(0, 240)}`, "检查输入音频格式、时长与节点参数。", 422);
}

const STEM_SCRIPTS = ["stem_separator.py"] as const;
/** htdemucs through the existing script; defaults keep finish's two 24-bit stems and frozen request shape. */
export async function separateMusicStems(args: { source: AudioSource; workDir: string; params: StemSeparationParams; retainRawStems?: boolean; signal?: AbortSignal }) {
  const implementation = await scriptDigests(STEM_SCRIPTS);
  const [environment, media] = await Promise.all([probePythonEnvironment(STEM_PACKAGES, args.signal), mediaToolVersions(args.signal)]);
  if (!environment.packages.demucs || !environment.packages.torch) throw new PlatformError("ADAPTER_UNAVAILABLE", "缺少 demucs 或 torch，无法分轨", "在 ACP_PYTHON 指向的环境安装 demucs 与 torch。", 503);
  const outputDir = resolve(args.workDir, "stems");
  const device = args.params.device ?? 'cpu';
  const request = { source: { path: args.source.path, sha256: args.source.sha256 }, output_dir: outputDir, device, ...args.params };
  const run = await runPythonJsonTool(scriptPath("stem_separator.py"), request, { label: "人声伴奏分轨", timeoutMs: STEM_SEPARATION_TIMEOUT_MS, cwd: args.workDir, signal: args.signal });
  if (run.refused) throw refusalError("人声伴奏分轨", String(run.result.error ?? run.result.reason ?? "未说明原因"), /No module named|disk cache|local_files_only|LocalEntryNotFound|outgoing traffic|CUDA/i);
  const receipt = run.result;
  const parameters = record(receipt.parameters);
  const method = receipt.schema === 'song-stem-separation-v2' ? 'sum_of_non_vocal_sources' : receipt.instrumental_method;
  if (!["song-stem-separation-v2", "song-stem-separation-v3"].includes(String(receipt.schema)) || record(receipt.source).sha256 !== args.source.sha256 || receipt.device !== device ||
    (args.params.instrumental_method !== undefined && method !== args.params.instrumental_method) ||
    parameters.threads !== args.params.threads || parameters.shifts !== args.params.shifts || parameters.overlap !== args.params.overlap || parameters.seed !== args.params.seed) {
    throw new PlatformError("TASK_NOT_RUNNABLE", "分轨回执与请求不一致", "检查 stem_separator.py 输出。", 502);
  }
  const stems: Record<"vocal" | "instrumental", ProducedAudio> & Partial<Record<'vocal_raw' | 'instrumental_raw', ProducedAudio>> = {} as never;
  const roles = ['vocal', 'instrumental', ...(args.retainRawStems ? ['vocal_raw', 'instrumental_raw'] as const : [])] as const;
  for (const role of roles) {
    const raw = role.endsWith('_raw');
    const entry = record(record(receipt.outputs)[raw ? `${role}_float` : `${role}_24bit`]);
    const bytes = await fs.readFile(within(outputDir, String(entry.path ?? "")));
    const digest = sha256(bytes);
    if (digest !== entry.sha256 || entry.subtype !== (raw ? 'FLOAT' : 'PCM_24')) throw new PlatformError("TASK_NOT_RUNNABLE", `${role} 分轨文件与回执不一致`, "检查 stem_separator.py 输出。", 502);
    stems[role] = { bytes, sha256: digest, facts: { frames: entry.frames, sample_rate: entry.sample_rate, channels: entry.channels, subtype: entry.subtype } };
  }
  await assertScriptsUnchanged(implementation, STEM_SCRIPTS);
  const report = {
    schema: "acp-tool-audio-separate-stems-report-v1", tool: "tool.audio.separate_stems",
    source: { material_id: args.source.material_id, sha256: args.source.sha256 },
    effective_params: { device, ...args.params },
    outputs: Object.fromEntries(roles.map(role => [role, { sha256: stems[role]!.sha256, ...stems[role]!.facts }])),
    model: { name: "htdemucs", repo: receipt.model_repo, revision: receipt.model_revision, checkpoint_files: receipt.checkpoint_files },
    environment: { ...environment, torch_runtime_version: receipt.torch_version ?? null, ...media },
    implementation,
    receipt,
    receipt_paths_note: "回执中的路径是已删除的 Runtime 临时工作目录；已提交素材以 sha256 绑定。",
    byte_reproducibility_claimed: false, source_kind: "model_separated_not_native_recording",
    listening_review: "pending", requires_review: true, business_stage3_approved: false,
  };
  return { ...stems, report };
}

const MIX_SCRIPTS = ["stem_mix_master.py", "release_contract.py", "package_verified_music_assets.py"] as const;
/** stem_mix_master.py main request (receipt v2): fixed mix, measured two-pass master from the float mix. */
export async function mixMasterMusicStems(args: { original: AudioSource; vocal: AudioSource; instrumental: AudioSource; mix: Record<string, unknown>; master: Record<string, unknown>; workDir: string; signal?: AbortSignal }) {
  const implementation = await scriptDigests(MIX_SCRIPTS);
  const [environment, media] = await Promise.all([probePythonEnvironment([], args.signal), mediaToolVersions(args.signal)]);
  const outputDir = resolve(args.workDir, "mix");
  const ref = (source: AudioSource) => ({ path: source.path, sha256: source.sha256 });
  const request = { original_audio: ref(args.original), vocal_wav: ref(args.vocal), instrumental_wav: ref(args.instrumental), output_dir: outputDir, mix: args.mix, master: args.master };
  const run = await runPythonJsonTool(scriptPath("stem_mix_master.py"), request, { label: "分轨混音与母带", timeoutMs: STEM_MIX_MASTER_TIMEOUT_MS, cwd: args.workDir, signal: args.signal });
  if (run.refused) throw refusalError("分轨混音与母带", String(run.result.reason ?? run.result.error ?? "未说明原因"), /No module named/i);
  const receipt = run.result;
  const files = record(receipt.files);
  if (receipt.schema !== "song-stem-mix-master-v2" || record(files.original_audio).sha256 !== args.original.sha256 || record(files.vocal_wav).sha256 !== args.vocal.sha256 || record(files.instrumental_wav).sha256 !== args.instrumental.sha256) {
    throw new PlatformError("TASK_NOT_RUNNABLE", "混音母带回执与输入不一致", "检查 stem_mix_master.py 输出。", 502);
  }
  const produced: Record<"master" | "mix" | "mix_float", ProducedAudio> = {} as never;
  for (const [port, role] of [["master", "master"], ["mix", "mixed_audio"], ["mix_float", "mix_float"]] as const) {
    const entry = record(files[role]);
    const bytes = await fs.readFile(within(outputDir, String(entry.path ?? "")));
    const digest = sha256(bytes);
    if (digest !== entry.sha256) throw new PlatformError("TASK_NOT_RUNNABLE", `${port} 文件与混音回执不一致`, "检查 stem_mix_master.py 输出。", 502);
    produced[port] = { bytes, sha256: digest, facts: { receipt_role: role, codec: entry.codec, sample_rate: entry.sample_rate, channels: entry.channels, frames: entry.frames, pcm_sha256: entry.pcm_sha256 } };
  }
  await assertScriptsUnchanged(implementation, MIX_SCRIPTS);
  const measured = record(record(receipt.measurements).master);
  const report = {
    schema: "acp-tool-audio-mix-master-report-v1", tool: "tool.audio.mix_master",
    inputs: { original_audio: { material_id: args.original.material_id, sha256: args.original.sha256 }, vocal: { material_id: args.vocal.material_id, sha256: args.vocal.sha256 }, instrumental: { material_id: args.instrumental.material_id, sha256: args.instrumental.sha256 } },
    effective_params: { mix: args.mix, master: args.master },
    outputs: Object.fromEntries(Object.entries(produced).map(([port, item]) => [port, { sha256: item.sha256, ...item.facts }])),
    master_measurement: { integrated_lufs: Number(measured.input_i), true_peak_dbtp: Number(measured.input_tp), loudness_range_lu: Number(measured.input_lra), source: "stem_mix_master.py ffmpeg loudnorm output measurement" },
    state: receipt.state, normalization_type: receipt.normalization_type ?? null, warnings: receipt.warnings ?? [],
    environment: { ...environment, ...media },
    implementation,
    receipt,
    receipt_paths_note: "回执中的路径是已删除的 Runtime 临时工作目录；已提交素材以 sha256 绑定。",
    byte_reproducibility_claimed: false, listening_review: "pending", requires_review: true, business_stage3_approved: false,
  };
  return { ...produced, report };
}

export const LISTENING_COPY_MAX_BYTES = 14 * 1024 * 1024;
export const LISTENING_COPY_MAX_DURATION_DELTA_SEC = 0.05;
export const LISTENING_COPY_OUTPUT_ARGS = ["-map", "0:a:0", "-vn", "-sn", "-dn", "-map_metadata", "-1", "-ac", "1", "-ar", "16000", "-c:a", "flac", "-sample_fmt", "s16", "-fflags", "+bitexact", "-flags:a", "+bitexact"] as const;
export interface ListeningCopyLimits { max_bytes: number; max_duration_delta_sec: number }
/** Refuse, never truncate: the copy must cover the whole input and stay inside the review upload bound. */
export function assertListeningCopyBounds(facts: { input_duration_sec: number; output_duration_sec: number; output_bytes: number }, limits: ListeningCopyLimits = { max_bytes: LISTENING_COPY_MAX_BYTES, max_duration_delta_sec: LISTENING_COPY_MAX_DURATION_DELTA_SEC }): { duration_delta_sec: number } {
  // 1e-9 s only absorbs float representation error at the exact bound (e.g. 180.05 - 180).
  const delta = Math.abs(facts.output_duration_sec - facts.input_duration_sec);
  if (!Number.isFinite(facts.input_duration_sec) || facts.input_duration_sec <= 0 || !Number.isFinite(delta) || delta > limits.max_duration_delta_sec + 1e-9) {
    throw new PlatformError("VALIDATION_FAILED", `收听副本时长与输入相差 ${Number.isFinite(delta) ? delta.toFixed(3) : "未知"} 秒，超过 ${limits.max_duration_delta_sec} 秒`, "收听副本必须覆盖完整音频；不截断，检查输入可解码性。", 422);
  }
  if (!Number.isInteger(facts.output_bytes) || facts.output_bytes <= 0 || facts.output_bytes > limits.max_bytes) {
    throw new PlatformError("VALIDATION_FAILED", `收听副本 ${facts.output_bytes} 字节，超过上限 ${limits.max_bytes} 字节`, "音频过长，不能生成完整收听副本；禁止截断。", 422);
  }
  return { duration_delta_sec: delta };
}

export async function probeFirstAudio(path: string, signal?: AbortSignal) {
  const { stdout } = await execute("ffprobe", ["-v", "error", "-select_streams", "a", "-show_entries", "stream=codec_name,sample_rate,channels,sample_fmt,bits_per_raw_sample", "-of", "json", path], { windowsHide: true, timeout: 30_000, encoding: "utf8", signal });
  const audio = (JSON.parse(stdout) as { streams?: Array<Record<string, unknown>> }).streams?.[0];
  const sampleRate = Number(audio?.sample_rate), channels = Number(audio?.channels);
  if (!audio || !Number.isInteger(sampleRate) || sampleRate <= 0 || !Number.isInteger(channels) || channels <= 0) throw new PlatformError("VALIDATION_FAILED", "输入不含可解码的音频流", "连接包含实际音轨的音频。", 422);
  return { codec: String(audio.codec_name ?? ""), sample_rate: sampleRate, channels, sample_fmt: audio.sample_fmt ?? null, bits_per_raw_sample: audio.bits_per_raw_sample ?? null };
}

/** Full decode of the first audio stream at its own rate; the frame count is the measured duration. */
async function decodedFrames(path: string, sampleRate: number, signal?: AbortSignal): Promise<number> {
  return await new Promise<number>((done, fail) => {
    const child = spawn("ffmpeg", ["-hide_banner", "-nostdin", "-v", "error", "-i", path, "-map", "0:a:0", "-ac", "1", "-ar", String(sampleRate), "-c:a", "pcm_s16le", "-f", "s16le", "-"], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let bytes = 0, stderr = "", settled = false, aborted = false;
    let stopping: Promise<void | Error> | undefined;
    let processError: Error | null = null;
    const stop = () => { stopping ??= killTree(child).catch((error: Error) => error); };
    const timer = setTimeout(stop, 300_000);
    const onAbort = () => { aborted = true; stop(); };
    signal?.addEventListener("abort", onAbort, { once: true });
    const finish = async (error: Error | null, code: number | null) => {
      if (settled) return; settled = true; clearTimeout(timer); signal?.removeEventListener("abort", onAbort);
      const stopError = await stopping;
      if (stopError) return fail(stopError);
      if (aborted) return fail(new PlatformError("TASK_NOT_RUNNABLE", "收听副本处理已取消", "重新提交时将创建新候选。", 409));
      if ((error as { code?: string } | null)?.code === "ENOENT") return fail(new PlatformError("ADAPTER_UNAVAILABLE", "缺少本地 FFmpeg", "安装可调用的音频处理工具。", 503));
      if (error || code !== 0 || bytes % 2) return fail(new PlatformError("VALIDATION_FAILED", `音频无法完整解码：${stderr.trim().split(/\r?\n/).at(-1)?.slice(0, 200) ?? String(error ?? code)}`, "请使用可完整解码的音频。", 422));
      done(bytes / 2);
    };
    child.stdout!.on("data", (chunk: Buffer) => { bytes += chunk.length; });
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-4000); });
    child.on("error", (error) => { processError = error; });
    child.on("close", (code) => { void finish(processError, code); });
  });
}

/** FLAC mono 16 kHz copy for native-audio review only. Not a release or human-listening asset. */
export async function makeListeningCopy(args: { inPath: string; outPath: string; signal?: AbortSignal; limits?: ListeningCopyLimits }) {
  const limits = args.limits ?? { max_bytes: LISTENING_COPY_MAX_BYTES, max_duration_delta_sec: LISTENING_COPY_MAX_DURATION_DELTA_SEC };
  const media = await mediaToolVersions(args.signal);
  const sourceBytes = await fs.readFile(args.inPath);
  const sourceSHA = sha256(sourceBytes);
  const input = await probeFirstAudio(args.inPath, args.signal);
  const inputFrames = await decodedFrames(args.inPath, input.sample_rate, args.signal);
  try {
    await execute("ffmpeg", ["-hide_banner", "-nostdin", "-n", "-v", "error", "-i", args.inPath, ...LISTENING_COPY_OUTPUT_ARGS, args.outPath], { windowsHide: true, timeout: 120_000, maxBuffer: 8 * 1024 * 1024, encoding: "utf8", signal: args.signal });
  } catch (error) {
    if (args.signal?.aborted) throw new PlatformError("TASK_NOT_RUNNABLE", "收听副本处理已取消", "重新提交时将创建新候选。", 409);
    const detail = String((error as { stderr?: string }).stderr ?? (error as Error).message ?? error).trim().split(/\r?\n/).at(-1)?.slice(0, 200);
    throw new PlatformError("VALIDATION_FAILED", `收听副本编码失败：${detail}`, "检查输入音频是否可解码。", 422);
  }
  const output = await probeFirstAudio(args.outPath, args.signal);
  if (output.codec !== "flac" || output.sample_rate !== 16000 || output.channels !== 1) {
    await fs.rm(args.outPath, { force: true });
    throw new PlatformError("TASK_NOT_RUNNABLE", "收听副本格式不是 FLAC 单声道 16 kHz", "检查本地 FFmpeg 的 FLAC 编码器。", 502);
  }
  const outputFrames = await decodedFrames(args.outPath, 16000, args.signal);
  const outputBytes = (await fs.stat(args.outPath)).size;
  const inputDuration = inputFrames / input.sample_rate, outputDuration = outputFrames / 16000;
  let delta: number;
  try { delta = assertListeningCopyBounds({ input_duration_sec: inputDuration, output_duration_sec: outputDuration, output_bytes: outputBytes }, limits).duration_delta_sec; } catch (error) {
    await fs.rm(args.outPath, { force: true });
    throw error;
  }
  if (sha256(await fs.readFile(args.inPath)) !== sourceSHA) throw new PlatformError("TASK_NOT_RUNNABLE", "处理期间输入音频变化", "重新运行节点。", 409);
  const outputSHA = sha256(await fs.readFile(args.outPath));
  const report = {
    schema: "acp-tool-audio-listening-copy-v1", tool: "tool.audio.listening_copy",
    purpose: "native_audio_review_only", release_use_allowed: false, human_listening_use_allowed: false,
    source_sha256: sourceSHA, output_sha256: outputSHA,
    input: { ...input, decoded_frames: inputFrames, duration_sec: inputDuration },
    output: { codec: "flac", sample_rate: 16000, channels: 1, sample_fmt: output.sample_fmt, decoded_frames: outputFrames, duration_sec: outputDuration, bytes: outputBytes },
    duration_delta_sec: delta, limits, duration_check_passed: true, size_check_passed: true, truncated: false,
    duration_measurement: "full decode of the first audio stream (mono pcm_s16le at the stream rate), frames / rate",
    effective_params: { format: "flac", channels: 1, sample_rate: 16000, sample_fmt: "s16" },
    ffmpeg_output_args: [...LISTENING_COPY_OUTPUT_ARGS],
    environment: media,
    byte_reproducibility_claimed: false,
  };
  return { path: args.outPath, report };
}
