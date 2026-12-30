import { spawn } from "node:child_process";
import { AvsOfflineError, assertSafeAvsWorkspaceRoot, resolveInsideAvsWorkspace, sha256Hex } from "./avs-workspace.ts";
export { AvsOfflineError, assertSafeAvsWorkspaceRoot, resolveInsideAvsWorkspace, sha256Hex } from "./avs-workspace.ts";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  AVS_DEFAULT_FPS,
  AVS_EXIT_CODES,
  HybridRenderJobV1,
  MusicTimelineV1,
  RenderArtifactReceiptV1,
  avsStatusOfExitCode,
  type AvsExitCode,
  type AvsFps,
  type AvsReceiptStatus,
  type GraphNode,
} from "@acp/contract";
import type { Store } from "../../../db.ts";
import { assertAvsZeroPaidAdmission } from "../../../execution/paid-submission-gate.ts";
import { buildOfflineSubprocessEnv } from "../../../execution/zero-paid-guard.ts";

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
  store?: Store;
  /** Enables shared read-only `music-analyze` cache keyed by `(source_audio_sha256, lyrics_sha256, fps)` (default: true). */
  enableAnalyzeCache?: boolean;
}

/** Computes the deterministic shared cache key for `music-analyze` from `(source_audio_sha256, lyrics_sha256, fps)`. */
export function computeMusicAnalyzeCacheKey(input: {
  sourceAudioSha256: string;
  lyricsSha256?: string | null;
  fps: AvsFps;
}): string {
  return sha256Hex(JSON.stringify({
    schema: "avs-music-analyze-cache-v1",
    source_audio_sha256: input.sourceAudioSha256,
    lyrics_sha256: input.lyricsSha256 ?? "none",
    fps: input.fps,
  }));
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
  return buildOfflineSubprocessEnv(baseEnv, { avsRepoRoot });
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
  /** Optional SQLite store for cross-restart shared read-only `music-analyze` cache persistence. */
  store?: Store;
  /** Override adapter-level `enableAnalyzeCache` for this call. */
  useCache?: boolean;
}

export interface AvsMusicAnalyzeResult {
  status: AvsReceiptStatus;
  exit_code: AvsExitCode;
  timeline: MusicTimelineV1;
  timeline_relpath: string;
  timeline_sha256: string;
  cli_stdout: string;
  cli_stderr: string;
  cache_hit: boolean;
  cache_key: string;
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
  private readonly store?: Store;
  private readonly enableAnalyzeCache: boolean;
  private readonly inFlightAnalyze = new Map<string, Promise<{
    timeline: MusicTimelineV1;
    timelineBytes: Buffer;
    timelineSha256: string;
    cliStdout: string;
    cliStderr: string;
  }>>();

  constructor(options: AvsOfflineAdapterOptions = {}) {
    this.env = options.env ?? process.env;
    this.pythonBin = options.pythonBin ?? this.env.ACP_AVS_PYTHON ?? "python3";
    const repoRoot = options.avsRepoRoot ?? this.env.ACP_AVS_REPO_ROOT;
    if (repoRoot) this.avsRepoRoot = repoRoot;
    this.timeoutMs = options.timeoutMs ?? 600_000;
    this.executor = options.executor ?? defaultExecutor;
    this.store = options.store;
    this.enableAnalyzeCache = options.enableAnalyzeCache ?? true;
  }

  private tryReadCachedTimeline(params: {
    workspaceReal: string;
    cacheKey: string;
    sourceAudioSha256: string;
    lyricsSha256: string | null;
    fps: AvsFps;
    store?: Store;
  }): { timeline: MusicTimelineV1; timelineBytes: Buffer; timelineSha256: string } | null {
    const cacheRel = `cache/music-analyze/${params.cacheKey}/timeline.json`;
    const metaRel = `cache/music-analyze/${params.cacheKey}/meta.json`;
    const store = params.store ?? this.store;

    const verifyTimelinePayload = (rawBytes: Buffer, expectedTimelineSha: string): { timeline: MusicTimelineV1; timelineBytes: Buffer; timelineSha256: string } | null => {
      const actualSha = sha256Hex(rawBytes);
      if (actualSha !== expectedTimelineSha) return null;
      let parsedRaw: unknown;
      try { parsedRaw = JSON.parse(rawBytes.toString("utf8")); } catch { return null; }
      const checked = MusicTimelineV1.safeParse(parsedRaw);
      if (!checked.success) return null;
      const timeline = checked.data;
      if (timeline.timing.fps !== params.fps) return null;
      if (timeline.audio.source_sha256 !== params.sourceAudioSha256) return null;
      if ((timeline.lyrics.source_sha256 ?? null) !== params.lyricsSha256) return null;
      // Verify normalized 48kHz audio exists inside workspace and matches declared digest.
      try {
        const normPath = resolveInsideAvsWorkspace(params.workspaceReal, timeline.audio.normalized_relpath, "cached_normalized_audio");
        if (!existsSync(normPath)) return null;
        if (sha256Hex(readFileSync(normPath)) !== timeline.audio.normalized_sha256) return null;
      } catch {
        return null;
      }
      return { timeline, timelineBytes: rawBytes, timelineSha256: actualSha };
    };

    // 1. Check workspace read-only file cache.
    try {
      const cachePath = resolveInsideAvsWorkspace(params.workspaceReal, cacheRel, "analyze_cache");
      const metaPath = resolveInsideAvsWorkspace(params.workspaceReal, metaRel, "analyze_cache_meta");
      if (existsSync(cachePath) && existsSync(metaPath)) {
        const meta = JSON.parse(readFileSync(metaPath, "utf8")) as {
          cache_key?: string;
          timeline_sha256?: string;
          source_audio_sha256?: string;
          lyrics_sha256?: string | null;
          fps?: number;
        };
        if (
          meta.cache_key === params.cacheKey
          && meta.source_audio_sha256 === params.sourceAudioSha256
          && (meta.lyrics_sha256 ?? null) === params.lyricsSha256
          && meta.fps === params.fps
          && typeof meta.timeline_sha256 === "string"
        ) {
          const verified = verifyTimelinePayload(readFileSync(cachePath), meta.timeline_sha256);
          if (verified) return verified;
        }
      }
    } catch {
      // Fall through to SQLite cache or fresh analysis.
    }

    // 2. Check persistent SQLite shared cache table if available.
    if (store?.hasTable("mv_music_analyze_cache")) {
      const row = store.db.prepare(
        "SELECT timeline_sha256, timeline_json FROM mv_music_analyze_cache WHERE cache_key=? AND source_audio_sha256=? AND lyrics_sha256=? AND fps=?",
      ).get(params.cacheKey, params.sourceAudioSha256, params.lyricsSha256 ?? "none", params.fps) as {
        timeline_sha256: string;
        timeline_json: string;
      } | undefined;
      if (row) {
        const verified = verifyTimelinePayload(Buffer.from(row.timeline_json, "utf8"), row.timeline_sha256);
        if (verified) return verified;
      }
    }
    return null;
  }

  private persistCachedTimeline(params: {
    workspaceReal: string;
    cacheKey: string;
    sourceAudioSha256: string;
    lyricsSha256: string | null;
    fps: AvsFps;
    timeline: MusicTimelineV1;
    timelineBytes: Buffer;
    timelineSha256: string;
    store?: Store;
  }): void {
    const cacheRel = `cache/music-analyze/${params.cacheKey}/timeline.json`;
    const metaRel = `cache/music-analyze/${params.cacheKey}/meta.json`;
    const cachePath = resolveInsideAvsWorkspace(params.workspaceReal, cacheRel, "analyze_cache");
    const metaPath = resolveInsideAvsWorkspace(params.workspaceReal, metaRel, "analyze_cache_meta");
    mkdirSync(dirname(cachePath), { recursive: true });
    if (!existsSync(cachePath)) {
      const tmpTimeline = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(tmpTimeline, params.timelineBytes, { mode: 0o444 });
      renameSync(tmpTimeline, cachePath);
    }
    if (!existsSync(metaPath)) {
      const tmpMeta = `${metaPath}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(tmpMeta, JSON.stringify({
        schema: "avs-music-analyze-cache-v1",
        cache_key: params.cacheKey,
        source_audio_sha256: params.sourceAudioSha256,
        lyrics_sha256: params.lyricsSha256,
        fps: params.fps,
        timeline_relpath: cacheRel,
        timeline_sha256: params.timelineSha256,
        normalized_relpath: params.timeline.audio.normalized_relpath,
        normalized_sha256: params.timeline.audio.normalized_sha256,
        created_at: new Date().toISOString(),
      }, null, 2) + "\n", { mode: 0o444 });
      renameSync(tmpMeta, metaPath);
    }
    const store = params.store ?? this.store;
    if (store?.hasTable("mv_music_analyze_cache")) {
      store.db.prepare(`
        INSERT OR IGNORE INTO mv_music_analyze_cache (
          cache_key, source_audio_sha256, lyrics_sha256, fps,
          timeline_relpath, timeline_sha256, normalized_relpath, normalized_sha256,
          timeline_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        params.cacheKey,
        params.sourceAudioSha256,
        params.lyricsSha256 ?? "none",
        params.fps,
        cacheRel,
        params.timelineSha256,
        params.timeline.audio.normalized_relpath,
        params.timeline.audio.normalized_sha256,
        params.timelineBytes.toString("utf8"),
        new Date().toISOString(),
      );
    }
  }

  async musicAnalyze(input: AvsMusicAnalyzeInput): Promise<AvsMusicAnalyzeResult> {
    const workspaceReal = assertSafeAvsWorkspaceRoot(input.workspaceDir);
    const fps: AvsFps = input.fps ?? AVS_DEFAULT_FPS;
    const node = input.node ?? { id: "avs_music_analyze", kind: "tool", params: { type_id: "tool.avs.music_analyze", render_mode: "code_motion", paid: false } };
    assertAvsZeroPaidAdmission(node);

    const audioPath = resolveInsideAvsWorkspace(workspaceReal, input.audioRelpath, "audio");
    const lyricsPath = input.lyricsRelpath ? resolveInsideAvsWorkspace(workspaceReal, input.lyricsRelpath, "lyrics") : null;
    const outPath = resolveInsideAvsWorkspace(workspaceReal, input.outRelpath, "out");
    const useCache = input.useCache ?? this.enableAnalyzeCache;

    const sourceAudioSha256 = existsSync(audioPath) ? sha256Hex(readFileSync(audioPath)) : null;
    const lyricsSha256 = lyricsPath && existsSync(lyricsPath) ? sha256Hex(readFileSync(lyricsPath)) : null;
    const cacheKey = sourceAudioSha256
      ? computeMusicAnalyzeCacheKey({ sourceAudioSha256, lyricsSha256, fps })
      : computeMusicAnalyzeCacheKey({ sourceAudioSha256: sha256Hex(input.audioRelpath), lyricsSha256: input.lyricsRelpath ? sha256Hex(input.lyricsRelpath) : null, fps });

    const writeOutIfNeeded = (bytes: Buffer) => {
      mkdirSync(dirname(outPath), { recursive: true });
      if (!existsSync(outPath) || sha256Hex(readFileSync(outPath)) !== sha256Hex(bytes)) {
        writeFileSync(outPath, bytes);
      }
    };

    if (useCache && sourceAudioSha256) {
      const cached = this.tryReadCachedTimeline({
        workspaceReal,
        cacheKey,
        sourceAudioSha256,
        lyricsSha256,
        fps,
        store: input.store,
      });
      if (cached) {
        writeOutIfNeeded(cached.timelineBytes);
        return {
          status: "ok",
          exit_code: 0,
          timeline: cached.timeline,
          timeline_relpath: input.outRelpath,
          timeline_sha256: cached.timelineSha256,
          cli_stdout: "",
          cli_stderr: "",
          cache_hit: true,
          cache_key: cacheKey,
        };
      }
    }

    const flightKey = `${workspaceReal}\0${cacheKey}`;
    if (useCache && sourceAudioSha256 && this.inFlightAnalyze.has(flightKey)) {
      const shared = await this.inFlightAnalyze.get(flightKey)!;
      writeOutIfNeeded(shared.timelineBytes);
      return {
        status: "ok",
        exit_code: 0,
        timeline: shared.timeline,
        timeline_relpath: input.outRelpath,
        timeline_sha256: shared.timelineSha256,
        cli_stdout: shared.cliStdout,
        cli_stderr: shared.cliStderr,
        cache_hit: true,
        cache_key: cacheKey,
      };
    }

    const runFresh = async () => {
      mkdirSync(dirname(outPath), { recursive: true });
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
      const timelineBytes = readFileSync(outPath);
      if (useCache && sourceAudioSha256 && timeline.audio.source_sha256 === sourceAudioSha256) {
        this.persistCachedTimeline({
          workspaceReal,
          cacheKey,
          sourceAudioSha256,
          lyricsSha256,
          fps,
          timeline,
          timelineBytes,
          timelineSha256: sha256,
          store: input.store,
        });
      }
      return {
        timeline,
        timelineBytes,
        timelineSha256: sha256,
        cliStdout: ran.stdout,
        cliStderr: ran.stderr,
      };
    };

    const promise = runFresh();
    if (useCache && sourceAudioSha256) this.inFlightAnalyze.set(flightKey, promise);
    try {
      const done = await promise;
      return {
        status: "ok",
        exit_code: 0,
        timeline: done.timeline,
        timeline_relpath: input.outRelpath,
        timeline_sha256: done.timelineSha256,
        cli_stdout: done.cliStdout,
        cli_stderr: done.cliStderr,
        cache_hit: false,
        cache_key: cacheKey,
      };
    } finally {
      if (useCache && sourceAudioSha256) this.inFlightAnalyze.delete(flightKey);
    }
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
    assertAvsZeroPaidAdmission(node, jobRead.raw, workspaceReal);

    const job = HybridRenderJobV1.parse(jobRead.raw);
    assertAvsZeroPaidAdmission(node, job, workspaceReal);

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
    if (receipt.paid !== false || receipt.render_mode !== job.render_mode || receipt.job_id !== job.job_id || receipt.project_id !== job.project_id || receipt.idempotency_key !== job.idempotency_key) {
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
