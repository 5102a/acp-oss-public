import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import {
  HybridRenderJobV1,
  MVShotLedger,
  MusicTimelineV1,
  PlatformError,
  RenderArtifactReceiptV1,
  avsStatusOfExitCode,
  deriveShotState,
  mvSubmissionKey,
  type AvsArtifactRole,
  type AvsExitCode,
  type AvsReceiptStatus,
  type MaterialDescriptor,
  type RenderArtifactV1,
  type RenderMediaProbeV1,
  type RenderReworkShotItemV1,
} from "@acp/contract";
import type { Store } from "../../../db.ts";
import type { RuntimeService } from "../../../store.ts";
import { verifyRenderedVideo, type VideoVerifyResult } from "../media/mv-verify.ts";
import { assertSafeAvsWorkspaceRoot, resolveInsideAvsWorkspace, sha256Hex } from "./avs-offline-adapter.ts";

export type AvsIngestErrorCode =
  | "RECEIPT_INVALID"
  | "EXIT_CODE_MISMATCH"
  | "JOB_MISMATCH"
  | "JOB_SHA_MISMATCH"
  | "TIMELINE_SHA_MISMATCH"
  | "AUDIO_SHA_MISMATCH"
  | "ARTIFACT_MISSING"
  | "ARTIFACT_SIZE_MISMATCH"
  | "ARTIFACT_HASH_MISMATCH"
  | "MEDIA_VERIFY_FAILED"
  | "MEDIA_PROBE_MISMATCH"
  | "PAID_POLICY_VIOLATION";

export class AvsReceiptIngestError extends PlatformError {
  readonly reason: AvsIngestErrorCode;
  constructor(reason: AvsIngestErrorCode, message: string, fix: string) {
    super(reason === "PAID_POLICY_VIOLATION" ? "PAID_AUTHORIZATION_REQUIRED" : "VALIDATION_FAILED", message, fix, 422);
    this.name = "AvsReceiptIngestError";
    this.reason = reason;
  }
}

export interface PersistedAvsShotLedgerRecord {
  project_id: string;
  run_tag: string;
  shot_id: string;
  state: string;
  latest_idempotency_key: string | null;
  ledger: MVShotLedger;
  rework_shots: RenderReworkShotItemV1[];
  receipt_sha256: string | null;
  updated_at: string;
}

export interface IngestAvsReceiptInput {
  runtime: RuntimeService;
  projectId: string;
  workspaceDir: string;
  runTag: string;
  job: HybridRenderJobV1;
  /** Real SHA-256 of the dispatched job JSON bytes. Required (directly or via `jobRelpath`) for cross-check on ok/needs_review receipts. */
  jobSha256?: string;
  /** Optional workspace-relative path to the dispatched job JSON file to hash directly from disk. */
  jobRelpath?: string;
  timeline: MusicTimelineV1;
  timelineSha256: string;
  receiptRaw: unknown;
  cliExitCode: AvsExitCode;
  /** Optional existing shot ledgers to advance idempotently (merged with SQLite `mv_shot_ledgers`). */
  ledgers?: readonly MVShotLedger[];
  /** Runs deterministic `mv-verify.ts` full decode / probe / loudness checks and cross-checks `media_probe` (default: true). */
  verifyMedia?: boolean;
}

export interface RegisteredAvsArtifact {
  role: AvsArtifactRole;
  relpath: string;
  shot_id: string | null;
  sha256: string;
  size_bytes: number;
  material: MaterialDescriptor;
  lineage_id: string;
  reused: boolean;
}

export interface IngestAvsReceiptResult {
  status: AvsReceiptStatus;
  exit_code: AvsExitCode;
  needs_review: boolean;
  replayed: boolean;
  rework_shots: RenderReworkShotItemV1[];
  receipt_sha256: string;
  timeline_sha256: string;
  registered_materials: RegisteredAvsArtifact[];
  ledgers: MVShotLedger[];
  verification: { final_mv: VideoVerifyResult | null; clean_mv: VideoVerifyResult | null } | null;
}

const MIME_BY_ROLE: Readonly<Record<AvsArtifactRole, { type_id: string; mime_type: string }>> = {
  final_mv: { type_id: "video", mime_type: "video/mp4" },
  clean_mv: { type_id: "video", mime_type: "video/mp4" },
  shot_clip: { type_id: "video", mime_type: "video/mp4" },
  preview_thumbnail: { type_id: "image", mime_type: "image/png" },
  contact_sheet: { type_id: "image", mime_type: "image/png" },
};

function inferMime(artifact: RenderArtifactV1): { type_id: string; mime_type: string } {
  const base = MIME_BY_ROLE[artifact.role];
  if (/\.jpe?g$/i.test(artifact.relpath)) return { type_id: "image", mime_type: "image/jpeg" };
  if (/\.webp$/i.test(artifact.relpath)) return { type_id: "image", mime_type: "image/webp" };
  return base;
}

function hasShotLedgerTable(store: Store): boolean {
  return Boolean(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='mv_shot_ledgers'").get());
}

/** Loads persisted AVS/MV shot ledgers and `rework_shots` details from SQLite `mv_shot_ledgers`. */
export function loadAvsShotLedgers(store: Store, projectId: string, runTag: string): PersistedAvsShotLedgerRecord[] {
  if (!hasShotLedgerTable(store)) return [];
  const rows = store.db.prepare(
    "SELECT project_id, run_tag, shot_id, state, latest_idempotency_key, ledger_json, rework_shots_json, receipt_sha256, updated_at FROM mv_shot_ledgers WHERE project_id=? AND run_tag=? ORDER BY shot_id",
  ).all(projectId, runTag) as Array<{
    project_id: string;
    run_tag: string;
    shot_id: string;
    state: string;
    latest_idempotency_key: string | null;
    ledger_json: string;
    rework_shots_json: string;
    receipt_sha256: string | null;
    updated_at: string;
  }>;
  return rows.map(row => ({
    project_id: row.project_id,
    run_tag: row.run_tag,
    shot_id: row.shot_id,
    state: row.state,
    latest_idempotency_key: row.latest_idempotency_key,
    ledger: MVShotLedger.parse(JSON.parse(row.ledger_json)),
    rework_shots: JSON.parse(row.rework_shots_json) as RenderReworkShotItemV1[],
    receipt_sha256: row.receipt_sha256,
    updated_at: row.updated_at,
  }));
}

function expectedFramesForJob(job: HybridRenderJobV1, timeline: MusicTimelineV1): number {
  const first = job.shots[0]!;
  const last = job.shots.at(-1)!;
  if (first.timing.mode === "frames" && last.timing.mode === "frames") {
    return last.timing.end_frame - first.timing.start_frame;
  }
  return timeline.timing.total_frames;
}

function assertMediaProbeMatchesFfprobe(claimed: RenderMediaProbeV1, actual: VideoVerifyResult): void {
  const v = actual.probe.video[0];
  const a = actual.probe.audio[0];
  if (!v) {
    throw new AvsReceiptIngestError("MEDIA_PROBE_MISMATCH", "ffprobe 未检测到视频轨，无法核对 receipt.media_probe", "重新渲染并确认包含完整视频轨；未写入任何素材或账本。");
  }
  if (!a) {
    throw new AvsReceiptIngestError("MEDIA_PROBE_MISMATCH", "ffprobe 未检测到音轨，无法核对 receipt.media_probe", "重新渲染并确认包含完整音轨；未写入任何素材或账本。");
  }
  const mismatches: string[] = [];
  if (claimed.width !== v.width) mismatches.push(`width(receipt=${claimed.width}, ffprobe=${v.width})`);
  if (claimed.height !== v.height) mismatches.push(`height(receipt=${claimed.height}, ffprobe=${v.height})`);
  if (Math.abs(v.fps - claimed.fps_int) > 0.01 || v.r_frame_rate !== `${claimed.fps_int}/1`) {
    mismatches.push(`fps_int(receipt=${claimed.fps_int}, ffprobe=${v.r_frame_rate}/${v.fps})`);
  }
  if (v.frames === null || claimed.frame_count !== v.frames) {
    mismatches.push(`frame_count(receipt=${claimed.frame_count}, ffprobe=${String(v.frames)})`);
  }
  if (claimed.audio_sample_rate_hz !== a.sample_rate) {
    mismatches.push(`audio_sample_rate_hz(receipt=${String(claimed.audio_sample_rate_hz)}, ffprobe=${a.sample_rate})`);
  }
  if (claimed.audio_channels !== a.channels) {
    mismatches.push(`audio_channels(receipt=${String(claimed.audio_channels)}, ffprobe=${a.channels})`);
  }
  if (mismatches.length > 0) {
    throw new AvsReceiptIngestError(
      "MEDIA_PROBE_MISMATCH",
      `回执 media_probe 与真实 ffprobe 实测不符：${mismatches.join("，")}`,
      "拒绝接入伪造或失真的渲染回执；未写入任何素材或账本。",
    );
  }
}

function advanceShotLedgers(input: {
  job: HybridRenderJobV1;
  runTag: string;
  receipt: RenderArtifactReceiptV1;
  receiptSha256: string;
  finalMvSha256: string;
  artifactShaByShot: Map<string, string>;
  existing: readonly MVShotLedger[];
}): { ledgers: MVShotLedger[]; reworkByShot: Map<string, RenderReworkShotItemV1[]>; anyReplayed: boolean } {
  const byId = new Map(input.existing.map(item => [item.shot_id, item]));
  const reworkByShot = new Map<string, RenderReworkShotItemV1[]>();
  for (const item of input.receipt.qa.rework_shots) {
    const list = reworkByShot.get(item.shot_id) ?? [];
    list.push(item);
    reworkByShot.set(item.shot_id, list);
  }
  const now = new Date().toISOString();
  let anyReplayed = false;

  const updated = input.job.shots.map(shot => {
    const prior = byId.get(shot.shot_id);
    const ledger: MVShotLedger = prior
      ? structuredClone(prior)
      : MVShotLedger.parse({
          schema: "mv-shot-ledger-v1",
          shot_id: shot.shot_id,
          performance: "act",
          input_hash: sha256Hex(JSON.stringify({
            timeline_sha256: input.receipt.timeline_sha256,
            shot,
          })),
          keyframe: { status: "ready", paid: false },
          attempts: [],
          versions: [],
          selected: null,
          blocked: null,
          state: "planned",
          stage: "sample",
          epoch_from_attempt: 0,
          epoch: null,
          sample_selected: null,
        });

    // Idempotent replay check: match the attempt carrying this exact receipt's job idempotency_key.
    const existingAttempt = ledger.attempts.find(a => a.job_id === input.job.idempotency_key);
    if (existingAttempt) {
      anyReplayed = true;
      return ledger;
    }

    const shotReworks = reworkByShot.get(shot.shot_id) ?? [];
    const needsRework = shotReworks.length > 0;
    const needsReview = needsRework || input.receipt.status === "needs_review";
    const attemptNo = (ledger.attempts.at(-1)?.attempt ?? 0) + 1;
    const versionNo = (ledger.versions.at(-1)?.version ?? 0) + 1;
    const shotSha = input.artifactShaByShot.get(shot.shot_id) ?? input.finalMvSha256;

    ledger.attempts.push({
      attempt: attemptNo,
      idempotency_key: mvSubmissionKey(input.runTag, shot.shot_id, attemptNo),
      status: "succeeded",
      job_id: input.job.idempotency_key,
      seed: shot.kind === "template" ? shot.params.seed : null,
      fetch: "usable",
      version: versionNo,
      failure: null,
      started_at: now,
      finished_at: now,
    });
    ledger.versions.push({
      version: versionNo,
      attempt: attemptNo,
      raw_sha256: shotSha,
      deliver_sha256: input.finalMvSha256,
      syncnet: "not_applicable",
      review: {
        status: "completed",
        verdict: needsReview ? "review" : "pass",
        final_fail_checks: needsRework ? shotReworks.length : 0,
        consensus_score: needsReview ? null : 100,
        technical_failures: 0,
        report_sha256: input.receiptSha256,
      },
    });
    if (needsReview) {
      ledger.selected = null;
    } else {
      ledger.selected = { version: versionNo, basis: "technical_only" };
    }
    ledger.state = needsRework ? "rework_needed" : deriveShotState(ledger);
    return MVShotLedger.parse(ledger);
  });

  return { ledgers: updated, reworkByShot, anyReplayed };
}

/**
 * Verifies an AVS `render_artifact_receipt.v1` atomically before committing anything to SQLite:
 * 1. Validates receipt schema, exit code binding, internal `status=ok` consistency (P1-3), idempotency_key, and zero-paid invariants.
 * 2. Cross-checks `input_job_sha256`, `timeline_sha256`, and `reproducibility.input_digests.audio` against REAL on-disk bytes (P1-4).
 * 3. Recomputes real SHA-256 and byte length for EVERY artifact on disk (any mismatch/missing file aborts before DB mutation).
 * 4. Runs deterministic `mv-verify.ts` full decode + probe + loudness verification and cross-checks `receipt.media_probe` (P1-4).
 * 5. Atomically registers verified artifacts into `materials_v2`, `material_lineages`, and persistent `mv_shot_ledgers` (P1-5).
 */
export async function ingestAvsReceipt(input: IngestAvsReceiptInput): Promise<IngestAvsReceiptResult> {
  const workspaceReal = assertSafeAvsWorkspaceRoot(input.workspaceDir);
  const job = HybridRenderJobV1.parse(input.job);
  const timeline = MusicTimelineV1.parse(input.timeline);

  let receipt: RenderArtifactReceiptV1;
  try {
    receipt = RenderArtifactReceiptV1.parse(input.receiptRaw);
  } catch (error) {
    throw new AvsReceiptIngestError("RECEIPT_INVALID", `AVS 回执 Schema 校验失败：${error instanceof Error ? error.message : String(error)}`, "修复 AVS render_artifact_receipt.v1 输出。");
  }

  // P1-3 explicit double-check for status === "ok" internal consistency.
  if (receipt.status === "ok") {
    const okContradictions: string[] = [];
    if (receipt.exit_code !== 0) okContradictions.push(`exit_code=${receipt.exit_code}`);
    if (receipt.qa.verify_ok !== true) okContradictions.push("qa.verify_ok!=true");
    if (receipt.qa.beat_cut_sync.pass !== true) okContradictions.push("qa.beat_cut_sync.pass!=true");
    if (receipt.qa.rework_shots.length !== 0) okContradictions.push(`qa.rework_shots.length=${receipt.qa.rework_shots.length}`);
    if (receipt.errors.some(item => item.severity === "blocker")) okContradictions.push("errors contains severity=blocker");
    if (!receipt.artifacts.some(item => item.role === "final_mv")) okContradictions.push("artifacts missing role=final_mv");
    if (okContradictions.length > 0) {
      throw new AvsReceiptIngestError("RECEIPT_INVALID", `AVS 回执 status=ok 内部自相矛盾：${okContradictions.join("，")}`, "拒绝接收自相矛盾的回执；未写入任何素材或账本。");
    }
  }

  const expectedStatus = avsStatusOfExitCode(input.cliExitCode);
  if (receipt.exit_code !== input.cliExitCode || receipt.status !== expectedStatus) {
    throw new AvsReceiptIngestError("EXIT_CODE_MISMATCH", `回执状态 ${receipt.status}/${receipt.exit_code} 与 CLI 退出码 ${input.cliExitCode} 不符`, "严格遵守退出码 0=ok / 1=failed / 2=needs_review。");
  }
  if (receipt.job_id !== job.job_id || receipt.project_id !== job.project_id || receipt.idempotency_key !== job.idempotency_key || receipt.render_mode !== job.render_mode) {
    throw new AvsReceiptIngestError("JOB_MISMATCH", "回执的 job_id、project_id、idempotency_key 或 render_mode 与渲染作业不一致", "只接入与当前作业严格匹配的回执。");
  }
  if (job.render_mode === "code_motion" && receipt.paid !== false) {
    throw new AvsReceiptIngestError("PAID_POLICY_VIOLATION", "code_motion 离线回执 paid 必须为 false", "检查付费门禁配置，禁止伪造零付费状态。");
  }

  // P1-4: Verify job, timeline, and normalized audio digests against REAL file bytes.
  let expectedJobSha: string | null = input.jobSha256 ?? null;
  if (input.jobRelpath) {
    const jobFile = resolveInsideAvsWorkspace(workspaceReal, input.jobRelpath, "job");
    if (!existsSync(jobFile)) {
      throw new AvsReceiptIngestError("JOB_SHA_MISMATCH", `下发的 job 文件不存在：${input.jobRelpath}`, "确保真实下发的 job JSON 文件位于 workspace 内。");
    }
    const actualJobSha = sha256Hex(readFileSync(jobFile));
    if (expectedJobSha !== null && expectedJobSha !== actualJobSha) {
      throw new AvsReceiptIngestError("JOB_SHA_MISMATCH", `传入的 jobSha256 与磁盘 job 文件字节不一致：expected=${expectedJobSha}，actual=${actualJobSha}`, "检查 job JSON 是否被修改。");
    }
    expectedJobSha = actualJobSha;
  }

  const timelineFile = resolveInsideAvsWorkspace(workspaceReal, job.inputs.music_timeline.relpath, "music_timeline");
  if (!existsSync(timelineFile)) {
    throw new AvsReceiptIngestError("TIMELINE_SHA_MISMATCH", `缺少真实 music_timeline 文件：${job.inputs.music_timeline.relpath}`, "先生成并保留真实时间轴文件再接入回执。");
  }
  const actualTimelineSha = sha256Hex(readFileSync(timelineFile));
  if (actualTimelineSha !== input.timelineSha256 || job.inputs.music_timeline.sha256 !== actualTimelineSha) {
    throw new AvsReceiptIngestError("TIMELINE_SHA_MISMATCH", `timeline 文件字节摘要与声明不符：actual=${actualTimelineSha}，input=${input.timelineSha256}，job=${job.inputs.music_timeline.sha256}`, "重新执行 music-analyze 与 hybrid-render 保持摘要一致。");
  }

  const audioFile = resolveInsideAvsWorkspace(workspaceReal, job.inputs.audio.relpath, "audio");
  if (!existsSync(audioFile)) {
    throw new AvsReceiptIngestError("AUDIO_SHA_MISMATCH", `缺少真实归一化音频文件：${job.inputs.audio.relpath}`, "保留真实归一化 48kHz 音频文件再接入回执。");
  }
  const actualAudioSha = sha256Hex(readFileSync(audioFile));
  if (actualAudioSha !== timeline.audio.normalized_sha256 || actualAudioSha !== job.inputs.audio.sha256) {
    throw new AvsReceiptIngestError("AUDIO_SHA_MISMATCH", `归一化音频字节摘要与时间轴/作业不符：actual=${actualAudioSha}，timeline=${timeline.audio.normalized_sha256}，job=${job.inputs.audio.sha256}`, "确保归一化母带未被篡改。");
  }

  if (receipt.status !== "failed") {
    if (expectedJobSha === null) {
      throw new AvsReceiptIngestError("JOB_SHA_MISMATCH", "缺少真实下发 job 文件的 SHA-256（需提供 jobSha256 或 jobRelpath）", "传入下发作业字节的真实 SHA-256 以完成防篡改核验。");
    }
    if (receipt.input_job_sha256 !== expectedJobSha) {
      throw new AvsReceiptIngestError("JOB_SHA_MISMATCH", `回执 input_job_sha256 与真实 job 文件字节不符：receipt=${String(receipt.input_job_sha256)}，actual=${expectedJobSha}`, "拒绝接入错配或篡改的回执；未写入任何素材或账本。");
    }
    if (receipt.timeline_sha256 !== actualTimelineSha) {
      throw new AvsReceiptIngestError("TIMELINE_SHA_MISMATCH", `回执 timeline_sha256 与真实 timeline 文件字节不符：receipt=${String(receipt.timeline_sha256)}，actual=${actualTimelineSha}`, "拒绝接入错配或篡改的回执；未写入任何素材或账本。");
    }
    if (receipt.reproducibility.input_digests.audio !== actualAudioSha) {
      throw new AvsReceiptIngestError("AUDIO_SHA_MISMATCH", `回执 reproducibility.input_digests.audio 与真实归一化音频字节不符：receipt=${String(receipt.reproducibility.input_digests.audio)}，actual=${actualAudioSha}`, "拒绝接入音频摘要错配或缺失的回执；未写入任何素材或账本。");
    }
  } else {
    if (expectedJobSha !== null && receipt.input_job_sha256 !== null && receipt.input_job_sha256 !== expectedJobSha) {
      throw new AvsReceiptIngestError("JOB_SHA_MISMATCH", "failed 回执的 input_job_sha256 与真实 job 不符", "核对回执来源。");
    }
    if (receipt.timeline_sha256 !== null && receipt.timeline_sha256 !== actualTimelineSha) {
      throw new AvsReceiptIngestError("TIMELINE_SHA_MISMATCH", "failed 回执的 timeline_sha256 与真实 timeline 不符", "核对回执来源。");
    }
    if (receipt.reproducibility.input_digests.audio !== undefined && receipt.reproducibility.input_digests.audio !== actualAudioSha) {
      throw new AvsReceiptIngestError("AUDIO_SHA_MISMATCH", "failed 回执的 input_digests.audio 与真实音频不符", "核对回执来源。");
    }
  }
  if (expectedJobSha !== null && receipt.reproducibility.input_digests.job !== undefined && receipt.reproducibility.input_digests.job !== expectedJobSha) {
    throw new AvsReceiptIngestError("JOB_SHA_MISMATCH", "回执 input_digests.job 与真实 job 字节不符", "核对回执来源。");
  }
  if (receipt.reproducibility.input_digests.music_timeline !== undefined && receipt.reproducibility.input_digests.music_timeline !== actualTimelineSha) {
    throw new AvsReceiptIngestError("TIMELINE_SHA_MISMATCH", "回执 input_digests.music_timeline 与真实 timeline 字节不符", "核对回执来源。");
  }

  const receiptSha256 = sha256Hex(JSON.stringify(receipt));

  // Failed render (exit 1): never pollute materials_v2, material_lineages, or mv_shot_ledgers.
  if (receipt.status === "failed") {
    return {
      status: "failed",
      exit_code: 1,
      needs_review: false,
      replayed: false,
      rework_shots: receipt.qa.rework_shots.map(item => ({ ...item })),
      receipt_sha256: receiptSha256,
      timeline_sha256: actualTimelineSha,
      registered_materials: [],
      ledgers: input.ledgers ? input.ledgers.map(item => structuredClone(item)) : [],
      verification: null,
    };
  }

  // Step 2: verify EVERY artifact exists on disk with exact size and real SHA-256 BEFORE touching the database.
  const verifiedFiles: Array<{ artifact: RenderArtifactV1; absPath: string; bytes: Buffer; sha256: string }> = [];
  for (const artifact of receipt.artifacts) {
    const absPath = resolveInsideAvsWorkspace(workspaceReal, artifact.relpath, `artifact:${artifact.role}`);
    if (!existsSync(absPath)) {
      throw new AvsReceiptIngestError("ARTIFACT_MISSING", `回执声明的产物文件缺失：${artifact.relpath}`, "检查 AVS 输出目录完整性；未写入任何素材或账本。");
    }
    const bytes = readFileSync(absPath);
    if (bytes.byteLength !== artifact.size_bytes) {
      throw new AvsReceiptIngestError("ARTIFACT_SIZE_MISMATCH", `产物 ${artifact.relpath} 字节数不符：回执=${artifact.size_bytes}，实测=${bytes.byteLength}`, "拒绝接入损坏或不完整产物；未写入任何素材或账本。");
    }
    const actualSha = sha256Hex(bytes);
    if (actualSha !== artifact.sha256) {
      throw new AvsReceiptIngestError("ARTIFACT_HASH_MISMATCH", `产物 ${artifact.relpath} SHA-256 校验失败：回执=${artifact.sha256}，实测=${actualSha}`, "拒绝接入被篡改产物；未写入任何素材或账本。");
    }
    verifiedFiles.push({ artifact, absPath, bytes, sha256: actualSha });
  }

  const finalMvEntry = verifiedFiles.find(item => item.artifact.role === "final_mv");
  if (!finalMvEntry) {
    throw new AvsReceiptIngestError("ARTIFACT_MISSING", "回执缺少 role=final_mv 产物", "重新渲染并产出 final_mv。");
  }
  const cleanMvEntry = verifiedFiles.find(item => item.artifact.role === "clean_mv");

  // Step 3: deterministic mv-verify.ts full decode + real ffprobe cross-check (before DB writes).
  let verification: IngestAvsReceiptResult["verification"] = null;
  if (input.verifyMedia !== false) {
    if (receipt.media_probe === null) {
      throw new AvsReceiptIngestError("MEDIA_PROBE_MISMATCH", "回执缺少 media_probe，无法与 ffprobe 交叉核对", "确保 AVS 写出完整 media_probe；未写入任何素材或账本。");
    }
    const expectedFrames = expectedFramesForJob(job, timeline);
    const expectedDurationMs = Math.round((expectedFrames * 1000) / job.output_spec.fps);
    const verifyOne = async (entry: { artifact: RenderArtifactV1; absPath: string }): Promise<VideoVerifyResult> => {
      try {
        const res = await verifyRenderedVideo(entry.absPath, {
          width: job.output_spec.width,
          height: job.output_spec.height,
          fps: job.output_spec.fps,
          expectedFrames,
          expectedDurationMs,
          sampleRateHz: 48000,
          channels: timeline.audio.channels,
          checkFullDecode: true,
          measureLoudness: true,
        });
        if (!res.ok) {
          throw new AvsReceiptIngestError("MEDIA_VERIFY_FAILED", `${entry.artifact.role} 确定性复核未通过：${res.issues.join("；")}`, "修复视频编码/帧数/音频参数后重新渲染；未写入任何素材或账本。");
        }
        return res;
      } catch (error) {
        if (error instanceof AvsReceiptIngestError) throw error;
        throw new AvsReceiptIngestError("MEDIA_VERIFY_FAILED", `${entry.artifact.role} 解码核验失败：${error instanceof Error ? error.message : String(error)}`, "检查媒体文件完整性；未写入任何素材或账本。");
      }
    };
    const finalRes = await verifyOne(finalMvEntry);
    assertMediaProbeMatchesFfprobe(receipt.media_probe, finalRes);
    const cleanRes = cleanMvEntry ? await verifyOne(cleanMvEntry) : null;
    verification = { final_mv: finalRes, clean_mv: cleanRes };
  }

  // Step 4 + Step 5: Atomically register materials_v2, material_lineages, AND persist mv_shot_ledgers in ONE SQLite transaction.
  const store = input.runtime.getStore();
  if (!hasShotLedgerTable(store)) {
    throw new PlatformError("ADAPTER_UNAVAILABLE", "mv_shot_ledgers 表尚未迁移", "应用版本化迁移 0108 后再接入 AVS 回执。", 503);
  }

  const producedBy = `avs_offline:${job.idempotency_key}`;
  const derivedFrom = [
    `timeline:${actualTimelineSha}`,
    `audio_normalized:${actualAudioSha}`,
    ...(timeline.lyrics.source_sha256 ? [`lyrics:${timeline.lyrics.source_sha256}`] : []),
  ];
  const artifactShaByShot = new Map<string, string>();
  for (const item of verifiedFiles) {
    if (item.artifact.role === "shot_clip" && item.artifact.shot_id) {
      artifactShaByShot.set(item.artifact.shot_id, item.sha256);
    }
  }

  const registered: RegisteredAvsArtifact[] = [];
  let replayed = true;
  let advancedLedgers: MVShotLedger[] = [];
  let anyLedgerReplayed = false;

  store.transaction(() => {
    for (const item of verifiedFiles) {
      const { type_id, mime_type } = inferMime(item.artifact);
      const metadata = {
        avs_idempotency_key: job.idempotency_key,
        avs_job_id: job.job_id,
        avs_artifact_role: item.artifact.role,
        avs_shot_id: item.artifact.shot_id ?? null,
        avs_render_mode: job.render_mode,
        avs_paid: false,
        avs_timeline_sha256: actualTimelineSha,
        avs_receipt_sha256: receiptSha256,
        ...(item.artifact.plan_stamp ? { avs_plan_stamp: item.artifact.plan_stamp } : {}),
      };
      const priorBySha = store.db.prepare(
        "SELECT material_id FROM materials_v2 WHERE sha256=? AND project_id=? AND mime_type=? AND metadata_json=? LIMIT 1",
      ).get(item.sha256, input.projectId, mime_type, JSON.stringify(metadata)) as { material_id: string } | undefined;

      const material = input.runtime.registerMaterial({
        type_id: type_id as "video" | "image",
        mime_type,
        project_id: input.projectId,
        retention_class: "durable",
        metadata_json: metadata,
        bytes_base64: item.bytes.toString("base64"),
      });

      const existingLineage = store.db.prepare(
        "SELECT lineage_id FROM material_lineages WHERE material_id=? AND produced_by=? LIMIT 1",
      ).get(material.material_id, producedBy) as { lineage_id: string } | undefined;

      let lineageId: string;
      const reused = Boolean(priorBySha && existingLineage);
      if (!reused) replayed = false;

      if (existingLineage) {
        lineageId = existingLineage.lineage_id;
      } else {
        lineageId = `lin_${randomUUID()}`;
        store.insertLineage({
          lineage_id: lineageId,
          material_id: material.material_id,
          derived_from: JSON.stringify(derivedFrom),
          produced_by: producedBy,
          input_bindings: JSON.stringify({
            job_id: job.job_id,
            project_id: job.project_id,
            idempotency_key: job.idempotency_key,
            render_mode: job.render_mode,
            paid: false,
            input_job_sha256: receipt.input_job_sha256,
            timeline_sha256: actualTimelineSha,
            normalized_audio_sha256: actualAudioSha,
            receipt_sha256: receiptSha256,
            artifact_role: item.artifact.role,
            shot_id: item.artifact.shot_id ?? null,
            plan_stamp: item.artifact.plan_stamp ?? null,
            reproducibility: receipt.reproducibility,
            qa_status: receipt.status,
            rework_shots: receipt.qa.rework_shots,
          }),
        });
      }

      registered.push({
        role: item.artifact.role,
        relpath: item.artifact.relpath,
        shot_id: item.artifact.shot_id ?? null,
        sha256: item.sha256,
        size_bytes: item.bytes.byteLength,
        material,
        lineage_id: lineageId,
        reused,
      });
    }

    // Merge caller-supplied ledgers with persisted SQLite rows (persisted rows take precedence for idempotency).
    const persisted = loadAvsShotLedgers(store, input.projectId, input.runTag);
    const mergedExisting = new Map<string, MVShotLedger>();
    for (const item of input.ledgers ?? []) mergedExisting.set(item.shot_id, item);
    for (const rec of persisted) mergedExisting.set(rec.shot_id, rec.ledger);

    const advanced = advanceShotLedgers({
      job,
      runTag: input.runTag,
      receipt,
      receiptSha256,
      finalMvSha256: finalMvEntry.sha256,
      artifactShaByShot,
      existing: [...mergedExisting.values()],
    });
    advancedLedgers = advanced.ledgers;
    anyLedgerReplayed = advanced.anyReplayed;

    const updatedAt = new Date().toISOString();
    const upsert = store.db.prepare(`
      INSERT INTO mv_shot_ledgers (
        project_id, run_tag, shot_id, state, latest_idempotency_key,
        ledger_json, rework_shots_json, receipt_sha256, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(project_id, run_tag, shot_id) DO UPDATE SET
        state = excluded.state,
        latest_idempotency_key = excluded.latest_idempotency_key,
        ledger_json = excluded.ledger_json,
        rework_shots_json = excluded.rework_shots_json,
        receipt_sha256 = excluded.receipt_sha256,
        updated_at = excluded.updated_at
    `);
    const persistedByShot = new Map(persisted.map(rec => [rec.shot_id, rec]));
    for (const ledger of advanced.ledgers) {
      const prevRec = persistedByShot.get(ledger.shot_id);
      const isShotReplay = prevRec?.latest_idempotency_key === job.idempotency_key;
      if (isShotReplay) continue;
      const shotReworks = advanced.reworkByShot.get(ledger.shot_id) ?? [];
      upsert.run(
        input.projectId,
        input.runTag,
        ledger.shot_id,
        ledger.state,
        job.idempotency_key,
        JSON.stringify(ledger),
        JSON.stringify(shotReworks),
        receiptSha256,
        updatedAt,
      );
    }
  });

  const needsReview = receipt.status === "needs_review" || receipt.qa.rework_shots.length > 0;
  return {
    status: receipt.status,
    exit_code: receipt.exit_code,
    needs_review: needsReview,
    replayed: replayed || anyLedgerReplayed,
    rework_shots: receipt.qa.rework_shots.map(item => ({ ...item })),
    receipt_sha256: receiptSha256,
    timeline_sha256: actualTimelineSha,
    registered_materials: registered,
    ledgers: advancedLedgers,
    verification,
  };
}
