import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { delimiter, isAbsolute, parse as parsePath, resolve, sep } from "node:path";
import {
  AVS_DEFAULT_FPS,
  AVS_EXIT_CODES,
  HybridRenderJobV1,
  MusicTimelineV1,
  PlatformError,
  RenderArtifactReceiptV1,
  avsStatusOfExitCode,
  isSafeAvsRelPath,
  type AvsExitCode,
  type AvsFps,
  type AvsReceiptStatus,
  type GraphNode,
} from "@acp/contract";
import { assertAvsZeroPaidAdmission } from "../../../execution/paid-submission-gate.ts";

export interface AvsCliRequest {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
}

export interface AvsCliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type AvsCliExecutor = (request: AvsCliRequest) => Promise<AvsCliResult>;

export interface AvsOfflineAdapterOptions {
  pythonBin?: string;
  avsRepoRoot?: string;
  timeoutMs?: number;
  executor?: AvsCliExecutor;
  env?: NodeJS.ProcessEnv;
}

export class AvsOfflineError extends PlatformError {
  readonly exitCode?: number;
  constructor(code: "VALIDATION_FAILED" | "ADAPTER_UNAVAILABLE" | "GRAPH_CONFLICT", message: string, fix: string, status = 422, exitCode?: number) {
    super(code, message, fix, status);
    this.name = "AvsOfflineError";
    if (exitCode !== undefined) this.exitCode = exitCode;
  }
}

export function sha256Hex(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

const MACOS_ROOT_SYSTEM_SYMLINKS = new Set(["tmp", "var", "etc"]);

function isAllowedSystemRootSymlink(absPrefix: string): boolean {
  if (process.platform !== "darwin") return false;
  const match = /^\/(tmp|var|etc)$/.exec(absPrefix);
  if (!match || !MACOS_ROOT_SYSTEM_SYMLINKS.has(match[1]!)) return false;
  try {
    const target = readlinkSync(absPrefix);
    return target === `private/${match[1]}` || target === `/private/${match[1]}`;
  } catch {
    return false;
  }
}

function checkNoSymlinkPrefix(absPath: string, label: string, requireExists: boolean): void {
  const parsed = parsePath(absPath);
  const parts = absPath.slice(parsed.root.length).split(sep).filter(Boolean);
  let current = parsed.root;
  for (const part of parts) {
    current = current === parsed.root ? `${parsed.root}${part}` : `${current}${sep}${part}`;
    let stat;
    try {
      stat = lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        if (requireExists) {
          throw new AvsOfflineError("VALIDATION_FAILED", `${label}不存在：${current}`, "先创建并准备 workspace 目录。", 422);
        }
        return;
      }
      throw new AvsOfflineError("VALIDATION_FAILED", `无法检查 ${label} 路径：${current}`, "检查目录权限与路径合法性。", 422);
    }
    if (stat.isSymbolicLink() && !isAllowedSystemRootSymlink(current)) {
      throw new AvsOfflineError(
        "VALIDATION_FAILED",
        `拒绝符号链接路径（${label}）：${current}`,
        "workspace 根目录及所有祖先目录禁止使用符号链接（仅豁免 macOS /tmp、/var、/etc 系统软链）。",
        422,
      );
    }
  }
}

/**
 * Lexically absolutizes `workspaceDir` WITHOUT following symlinks, checks every prefix
 * (both along the raw relative traversal and along the lexically resolved path) via `lstatSync`,
 * and only then returns `realpathSync(lexical)`.
 */
export function assertSafeAvsWorkspaceRoot(workspaceDir: string): string {
  if (typeof workspaceDir !== "string" || !workspaceDir.trim()) {
    throw new AvsOfflineError("VALIDATION_FAILED", "workspace 目录为空", "提供有效的本地 workspace 目录。", 422);
  }
  if (/[\x00-\x1f\x7f]/.test(workspaceDir)) {
    throw new AvsOfflineError("VALIDATION_FAILED", "workspace 目录包含控制字符", "提供合法的本地目录路径。", 422);
  }

  // First check raw traversal prefixes so `symlink_dir/../real_dir` cannot slip through lexical collapse.
  const baseStart = isAbsolute(workspaceDir) ? parsePath(workspaceDir).root : process.cwd();
  if (!isAbsolute(workspaceDir)) {
    checkNoSymlinkPrefix(baseStart, "workspace cwd", true);
  }
  const rawSegments = (isAbsolute(workspaceDir) ? workspaceDir.slice(baseStart.length) : workspaceDir)
    .split(/[\\/]/)
    .filter(seg => seg.length > 0 && seg !== ".");
  let walk = baseStart;
  for (const seg of rawSegments) {
    if (seg === "..") {
      walk = resolve(walk, "..");
      checkNoSymlinkPrefix(walk, "workspace", true);
    } else {
      walk = resolve(walk, seg);
      checkNoSymlinkPrefix(walk, "workspace", true);
    }
  }

  // Also check the lexically absolutized path before any `realpathSync`.
  const lexical = resolve(workspaceDir);
  checkNoSymlinkPrefix(lexical, "workspace", true);

  const rootStat = lstatSync(lexical);
  if (!rootStat.isDirectory()) {
    throw new AvsOfflineError("VALIDATION_FAILED", `workspace 不是目录：${lexical}`, "提供有效的目录作为 workspace。", 422);
  }
  return realpathSync(lexical);
}

/**
 * Resolves a relative POSIX path strictly within `workspaceDir`.
 * Rejects absolute paths, URLs, `..` traversal, backslashes, relative workspace-root symlinks,
 * and subpath symlink escapes.
 */
export function resolveInsideAvsWorkspace(workspaceDir: string, relpath: string, label = "路径"): string {
  if (!isSafeAvsRelPath(relpath)) {
    throw new AvsOfflineError("VALIDATION_FAILED", `非法的 AVS 相对路径（${label}）：${relpath}`, "仅允许相对 workspace 的安全 ASCII POSIX 路径（<=260），禁止绝对路径、.. 越界、冒号或 URL。", 422);
  }
  const baseReal = assertSafeAvsWorkspaceRoot(workspaceDir);
  const segments = relpath.split("/");
  const candidate = resolve(baseReal, ...segments);
  if (!candidate.startsWith(baseReal + sep)) {
    throw new AvsOfflineError("VALIDATION_FAILED", `AVS ${label}越出 workspace：${relpath}`, "确保所有输入输出文件都在 workspace 目录内部。", 422);
  }

  // Check every existing subpath segment via lstatSync so no subpath symlink can escape.
  let probe = baseReal;
  for (const segment of segments) {
    probe = resolve(probe, segment);
    let stat;
    try {
      stat = lstatSync(probe);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") break;
      throw new AvsOfflineError("VALIDATION_FAILED", `无法检查 AVS ${label}路径：${relpath}`, "检查目录权限。", 422);
    }
    if (stat.isSymbolicLink()) {
      throw new AvsOfflineError("VALIDATION_FAILED", `AVS ${label}包含符号链接：${relpath}`, "禁止在 workspace 内使用符号链接。", 422);
    }
  }

  if (existsSync(candidate)) {
    const actual = realpathSync(candidate);
    if (!actual.startsWith(baseReal + sep)) {
      throw new AvsOfflineError("VALIDATION_FAILED", `AVS ${label}符号链接越出 workspace：${relpath}`, "禁止使用指向 workspace 外部的符号链接。", 422);
    }
    return actual;
  }
  return candidate;
}

function defaultExecutor(request: AvsCliRequest): Promise<AvsCliResult> {
  return new Promise((done, reject) => {
    const child = spawn(request.command, request.args, {
      cwd: request.cwd,
      env: request.env,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, request.timeoutMs);
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    child.on("error", error => {
      clearTimeout(timer);
      reject(new AvsOfflineError("ADAPTER_UNAVAILABLE", `无法启动 AVS CLI（${request.command}）：${error.message}`, "检查 ACP_AVS_PYTHON 与 ACP_AVS_REPO_ROOT 配置。", 503));
    });
    child.on("close", code => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new AvsOfflineError("ADAPTER_UNAVAILABLE", `AVS CLI 执行超时（>${request.timeoutMs}ms）`, "检查输入音频时长或增大超时。", 504));
        return;
      }
      done({ exitCode: code ?? AVS_EXIT_CODES.failed, stdout, stderr });
    });
  });
}

function buildCliEnv(baseEnv: NodeJS.ProcessEnv, avsRepoRoot?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  const repoRoot = avsRepoRoot ?? baseEnv.ACP_AVS_REPO_ROOT;
  if (repoRoot && repoRoot.trim()) {
    const existing = env.PYTHONPATH?.trim();
    env.PYTHONPATH = existing ? `${repoRoot.trim()}${delimiter}${existing}` : repoRoot.trim();
  }
  return env;
}

function readAndParseJson(filePath: string, label: string): { raw: unknown; text: string; sha256: string } {
  if (!existsSync(filePath)) {
    throw new AvsOfflineError("VALIDATION_FAILED", `AVS 未产出预期的 ${label} 文件`, "检查 AVS CLI 标准错误输出及写入权限。", 502);
  }
  const bytes = readFileSync(filePath);
  const text = bytes.toString("utf8");
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new AvsOfflineError("VALIDATION_FAILED", `AVS 输出的 ${label} 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`, "修复 AVS CLI 输出格式。", 502);
  }
  return { raw, text, sha256: sha256Hex(bytes) };
}

export interface AvsMusicAnalyzeInput {
  workspaceDir: string;
  audioRelpath: string;
  lyricsRelpath?: string;
  fps?: AvsFps;
  outRelpath: string;
  node?: Pick<GraphNode, "id" | "kind" | "params">;
}

export interface AvsMusicAnalyzeResult {
  status: AvsReceiptStatus;
  exit_code: AvsExitCode;
  timeline: MusicTimelineV1;
  timeline_relpath: string;
  timeline_sha256: string;
  cli_stdout: string;
  cli_stderr: string;
}

export interface AvsHybridRenderInput {
  workspaceDir: string;
  jobRelpath: string;
  receiptRelpath: string;
  node?: Pick<GraphNode, "id" | "kind" | "params">;
}

export interface AvsHybridRenderResult {
  status: AvsReceiptStatus;
  exit_code: AvsExitCode;
  job: HybridRenderJobV1;
  job_sha256: string;
  timeline_sha256: string;
  audio_sha256: string;
  receipt: RenderArtifactReceiptV1 | null;
  receipt_raw: unknown;
  receipt_relpath: string;
  receipt_sha256: string | null;
  cli_stdout: string;
  cli_stderr: string;
}

/**
 * Local offline adapter implementing the frozen ACP x AVS CLI contract v1.0:
 *  - `python -B -m avs music-analyze --workspace <dir> --audio <relpath> [--lyrics <relpath>] [--fps 24] --out <relpath>`
 *  - `python -B -m avs hybrid-render --workspace <dir> --job <relpath> --receipt <relpath>`
 * Supports env vars `ACP_AVS_PYTHON` / `ACP_AVS_REPO_ROOT` (`PYTHONPATH`) and injectable fixture executors.
 */
export class AvsOfflineAdapter {
  private readonly pythonBin: string;
  private readonly avsRepoRoot?: string;
  private readonly timeoutMs: number;
  private readonly executor: AvsCliExecutor;
  private readonly env: NodeJS.ProcessEnv;

  constructor(options: AvsOfflineAdapterOptions = {}) {
    this.env = options.env ?? process.env;
    this.pythonBin = options.pythonBin ?? this.env.ACP_AVS_PYTHON ?? "python3";
    const repoRoot = options.avsRepoRoot ?? this.env.ACP_AVS_REPO_ROOT;
    if (repoRoot) this.avsRepoRoot = repoRoot;
    this.timeoutMs = options.timeoutMs ?? 600_000;
    this.executor = options.executor ?? defaultExecutor;
  }

  async musicAnalyze(input: AvsMusicAnalyzeInput): Promise<AvsMusicAnalyzeResult> {
    const workspaceReal = assertSafeAvsWorkspaceRoot(input.workspaceDir);
    const fps: AvsFps = input.fps ?? AVS_DEFAULT_FPS;
    const node = input.node ?? { id: "avs_music_analyze", kind: "tool", params: { type_id: "tool.avs.music_analyze", render_mode: "code_motion", paid: false } };
    assertAvsZeroPaidAdmission(node);

    resolveInsideAvsWorkspace(workspaceReal, input.audioRelpath, "audio");
    if (input.lyricsRelpath) resolveInsideAvsWorkspace(workspaceReal, input.lyricsRelpath, "lyrics");
    const outPath = resolveInsideAvsWorkspace(workspaceReal, input.outRelpath, "out");

    const args = [
      "-B", "-m", "avs", "music-analyze",
      "--workspace", workspaceReal,
      "--audio", input.audioRelpath,
      ...(input.lyricsRelpath ? ["--lyrics", input.lyricsRelpath] : []),
      "--fps", String(fps),
      "--out", input.outRelpath,
    ];
    const ran = await this.executor({
      command: this.pythonBin,
      args,
      cwd: workspaceReal,
      env: buildCliEnv(this.env, this.avsRepoRoot),
      timeoutMs: this.timeoutMs,
    });
    if (ran.exitCode !== AVS_EXIT_CODES.ok) {
      throw new AvsOfflineError(
        "ADAPTER_UNAVAILABLE",
        `AVS music-analyze 失败（exit=${ran.exitCode}）：${ran.stderr.trim() || ran.stdout.trim() || "无输出"}`,
        "检查输入音频/歌词文件与 AVS 运行环境。",
        502,
        ran.exitCode,
      );
    }
    const { raw, sha256 } = readAndParseJson(outPath, "music_timeline.v1");
    const timeline = MusicTimelineV1.parse(raw);
    return {
      status: "ok",
      exit_code: 0,
      timeline,
      timeline_relpath: input.outRelpath,
      timeline_sha256: sha256,
      cli_stdout: ran.stdout,
      cli_stderr: ran.stderr,
    };
  }

  async hybridRender(input: AvsHybridRenderInput): Promise<AvsHybridRenderResult> {
    const workspaceReal = assertSafeAvsWorkspaceRoot(input.workspaceDir);
    const jobPath = resolveInsideAvsWorkspace(workspaceReal, input.jobRelpath, "job");
    const receiptPath = resolveInsideAvsWorkspace(workspaceReal, input.receiptRelpath, "receipt");
    const jobRead = readAndParseJson(jobPath, "hybrid_render_job.v1");

    // Fail-closed zero-paid gate on raw job JSON before parsing and before invoking CLI.
    const rawJobObj = jobRead.raw && typeof jobRead.raw === "object" && !Array.isArray(jobRead.raw)
      ? jobRead.raw as Record<string, unknown>
      : null;
    const node = input.node ?? {
      id: typeof rawJobObj?.job_id === "string" ? rawJobObj.job_id : "avs_hybrid_render",
      kind: "tool",
      params: {
        type_id: "tool.avs.hybrid_render",
        render_mode: rawJobObj?.render_mode,
        paid: rawJobObj?.paid,
        job: jobRead.raw,
      },
    };
    assertAvsZeroPaidAdmission(node, jobRead.raw);

    const job = HybridRenderJobV1.parse(jobRead.raw);
    assertAvsZeroPaidAdmission(node, job);

    // Hash real on-disk timeline and normalized audio bytes before dispatching CLI.
    const timelinePath = resolveInsideAvsWorkspace(workspaceReal, job.inputs.music_timeline.relpath, "music_timeline");
    if (!existsSync(timelinePath)) {
      throw new AvsOfflineError("VALIDATION_FAILED", `缺少 music_timeline 文件：${job.inputs.music_timeline.relpath}`, "先执行 music-analyze 并确认路径存在。", 422);
    }
    const timelineSha256 = sha256Hex(readFileSync(timelinePath));
    if (timelineSha256 !== job.inputs.music_timeline.sha256) {
      throw new AvsOfflineError("GRAPH_CONFLICT", `music_timeline.json 字节摘要与 job 声明不符：实测=${timelineSha256}，job=${job.inputs.music_timeline.sha256}`, "重新生成作业以绑定真实时间轴摘要。", 409);
    }

    const audioPath = resolveInsideAvsWorkspace(workspaceReal, job.inputs.audio.relpath, "audio");
    if (!existsSync(audioPath)) {
      throw new AvsOfflineError("VALIDATION_FAILED", `缺少归一化音频文件：${job.inputs.audio.relpath}`, "先执行音频归一化并确认路径存在。", 422);
    }
    const audioSha256 = sha256Hex(readFileSync(audioPath));
    if (audioSha256 !== job.inputs.audio.sha256) {
      throw new AvsOfflineError("GRAPH_CONFLICT", `归一化音频字节摘要与 job 声明不符：实测=${audioSha256}，job=${job.inputs.audio.sha256}`, "重新生成作业以绑定真实音频摘要。", 409);
    }

    const args = [
      "-B", "-m", "avs", "hybrid-render",
      "--workspace", workspaceReal,
      "--job", input.jobRelpath,
      "--receipt", input.receiptRelpath,
    ];
    const ran = await this.executor({
      command: this.pythonBin,
      args,
      cwd: workspaceReal,
      env: buildCliEnv(this.env, this.avsRepoRoot),
      timeoutMs: this.timeoutMs,
    });

    const mappedStatus = avsStatusOfExitCode(ran.exitCode);
    const exitCode: AvsExitCode = ran.exitCode === 0 ? 0 : ran.exitCode === 2 ? 2 : 1;

    if (!existsSync(receiptPath)) {
      if (exitCode === 1) {
        return {
          status: "failed",
          exit_code: 1,
          job,
          job_sha256: jobRead.sha256,
          timeline_sha256: timelineSha256,
          audio_sha256: audioSha256,
          receipt: null,
          receipt_raw: null,
          receipt_relpath: input.receiptRelpath,
          receipt_sha256: null,
          cli_stdout: ran.stdout,
          cli_stderr: ran.stderr,
        };
      }
      throw new AvsOfflineError("VALIDATION_FAILED", `AVS hybrid-render exit=${ran.exitCode} 但未写入回执文件`, "检查 AVS 回执写入路径与磁盘权限。", 502, ran.exitCode);
    }

    const receiptRead = readAndParseJson(receiptPath, "render_artifact_receipt.v1");
    const receipt = RenderArtifactReceiptV1.parse(receiptRead.raw);
    if (receipt.exit_code !== exitCode || receipt.status !== mappedStatus) {
      throw new AvsOfflineError(
        "GRAPH_CONFLICT",
        `AVS 回执状态（${receipt.status}/${receipt.exit_code}）与 CLI 退出码（${ran.exitCode}）不一致`,
        "检查 AVS CLI 退出码绑定协议（0=ok, 1=failed, 2=needs_review）。",
        409,
        ran.exitCode,
      );
    }
    if (receipt.job_id !== job.job_id || receipt.project_id !== job.project_id || receipt.idempotency_key !== job.idempotency_key) {
      throw new AvsOfflineError(
        "GRAPH_CONFLICT",
        "AVS 回执的 job_id、project_id 或 idempotency_key 与提交作业不匹配",
        "确保回执来自当前渲染作业而非历史残留文件。",
        409,
        ran.exitCode,
      );
    }

    // P1-4: real on-disk byte digest cross-verification.
    if (receipt.status !== "failed") {
      if (receipt.input_job_sha256 !== jobRead.sha256) {
        throw new AvsOfflineError(
          "GRAPH_CONFLICT",
          `AVS 回执 input_job_sha256 与真实下发 job 文件字节不符：receipt=${String(receipt.input_job_sha256)}，actual=${jobRead.sha256}`,
          "拒绝接收被篡改或错配的渲染回执。",
          409,
          ran.exitCode,
        );
      }
      if (receipt.timeline_sha256 !== timelineSha256) {
        throw new AvsOfflineError(
          "GRAPH_CONFLICT",
          `AVS 回执 timeline_sha256 与真实 timeline 文件字节不符：receipt=${String(receipt.timeline_sha256)}，actual=${timelineSha256}`,
          "拒绝接收与当前时间轴不匹配的渲染回执。",
          409,
          ran.exitCode,
        );
      }
      if (receipt.reproducibility.input_digests.audio !== audioSha256) {
        throw new AvsOfflineError(
          "GRAPH_CONFLICT",
          `AVS 回执 reproducibility.input_digests.audio 与真实归一化音频字节不符：receipt=${String(receipt.reproducibility.input_digests.audio)}，actual=${audioSha256}`,
          "拒绝接收与当前归一化母带不匹配的渲染回执。",
          409,
          ran.exitCode,
        );
      }
    } else {
      if (receipt.input_job_sha256 !== null && receipt.input_job_sha256 !== jobRead.sha256) {
        throw new AvsOfflineError("GRAPH_CONFLICT", "failed 回执的 input_job_sha256 与下发 job 不符", "核对回执来源。", 409, ran.exitCode);
      }
      if (receipt.timeline_sha256 !== null && receipt.timeline_sha256 !== timelineSha256) {
        throw new AvsOfflineError("GRAPH_CONFLICT", "failed 回执的 timeline_sha256 与真实 timeline 不符", "核对回执来源。", 409, ran.exitCode);
      }
      if (receipt.reproducibility.input_digests.audio !== undefined && receipt.reproducibility.input_digests.audio !== audioSha256) {
        throw new AvsOfflineError("GRAPH_CONFLICT", "failed 回执的 input_digests.audio 与真实音频不符", "核对回执来源。", 409, ran.exitCode);
      }
    }
    if (receipt.reproducibility.input_digests.job !== undefined && receipt.reproducibility.input_digests.job !== jobRead.sha256) {
      throw new AvsOfflineError("GRAPH_CONFLICT", "回执 input_digests.job 与真实 job 字节不符", "核对回执来源。", 409, ran.exitCode);
    }
    if (receipt.reproducibility.input_digests.music_timeline !== undefined && receipt.reproducibility.input_digests.music_timeline !== timelineSha256) {
      throw new AvsOfflineError("GRAPH_CONFLICT", "回执 input_digests.music_timeline 与真实 timeline 字节不符", "核对回执来源。", 409, ran.exitCode);
    }

    return {
      status: receipt.status,
      exit_code: receipt.exit_code,
      job,
      job_sha256: jobRead.sha256,
      timeline_sha256: timelineSha256,
      audio_sha256: audioSha256,
      receipt,
      receipt_raw: receiptRead.raw,
      receipt_relpath: input.receiptRelpath,
      receipt_sha256: receiptRead.sha256,
      cli_stdout: ran.stdout,
      cli_stderr: ran.stderr,
    };
  }
}
