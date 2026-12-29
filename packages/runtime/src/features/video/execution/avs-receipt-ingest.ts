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
} from "@acp/contract";
import type { RuntimeService } from "../../../store.ts";
import { verifyRenderedVideo, type VideoVerifyResult } from "../media/mv-verify.ts";
import { resolveInsideAvsWorkspace, sha256Hex } from "./avs-offline-adapter.ts";

export type AvsIngestErrorCode =
  | "RECEIPT_INVALID"
  | "EXIT_CODE_MISMATCH"
  | "JOB_MISMATCH"
  | "TIMELINE_SHA_MISMATCH"
  | "ARTIFACT_MISSING"
  | "ARTIFACT_SIZE_MISMATCH"
  | "ARTIFACT_HASH_MISMATCH"
  | "MEDIA_VERIFY_FAILED"
  | "PAID_POLICY_VIOLATION";

export class AvsReceiptIngestError extends PlatformError {
  readonly reason: AvsIngestErrorCode;
  constructor(reason: AvsIngestErrorCode, message: string, fix: string) {
    super(reason === "PAID_POLICY_VIOLATION" ? "PAID_AUTHORIZATION_REQUIRED" : "VALIDATION_FAILED", message, fix, 422);
    this.name = "AvsReceiptIngestError";
    this.reason = reason;
  }
}

export interface IngestAvsReceiptInput {
  runtime: RuntimeService;
  projectId: string;
  workspaceDir: string;
  runTag: string;
  job: HybridRenderJobV1;
  timeline: MusicTimelineV1;
  timelineSha256: string;
  receiptRaw: unknown;
  cliExitCode: AvsExitCode;
  /** Optional existing shot ledgers to advance idempotently. */
  ledgers?: readonly MVShotLedger[];
  /** Runs deterministic `mv-verify.ts` full decode / probe / loudness checks on video outputs (default: true). */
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
  rework_shots: string[];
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
  if (artifact.mime_type) return { type_id: base.type_id, mime_type: artifact.mime_type };
  if (/\.jpe?g$/i.test(artifact.relpath)) return { type_id: "image", mime_type: "image/jpeg" };
  if (/\.webp$/i.test(artifact.relpath)) return { type_id: "image", mime_type: "image/webp" };
  return base;
}

function advanceShotLedgers(input: {
  job: HybridRenderJobV1;
  runTag: string;
  receipt: RenderArtifactReceiptV1;
  receiptSha256: string;
  finalMvSha256: string;
  artifactShaByShot: Map<string, string>;
  existing: readonly MVShotLedger[];
}): { ledgers: MVShotLedger[]; anyReplayed: boolean } {
  const byId = new Map(input.existing.map(item => [item.shot_id, item]));
  const reworkSet = new Set(input.receipt.qa.rework_shots);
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

    const attemptNo = (ledger.attempts.at(-1)?.attempt ?? 0) + 1;
    const versionNo = (ledger.versions.at(-1)?.version ?? 0) + 1;
    const needsRework = reworkSet.has(shot.shot_id);
    const needsReview = needsRework || input.receipt.status === "needs_review";
    const shotSha = input.artifactShaByShot.get(shot.shot_id) ?? input.finalMvSha256;

    ledger.attempts.push({
      attempt: attemptNo,
      idempotency_key: mvSubmissionKey(input.runTag, shot.shot_id, attemptNo),
      status: "succeeded",
      job_id: input.job.idempotency_key,
      seed: shot.kind === "template" ? shot.seed : null,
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
        final_fail_checks: needsRework ? 1 : 0,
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

  return { ledgers: updated, anyReplayed };
}

/**
 * Verifies an AVS `render_artifact_receipt.v1` atomically before committing anything to SQLite:
 * 1. Validates receipt schema, exit code binding, idempotency_key, timeline_sha256, reproducibility, and zero-paid invariants.
 * 2. Recomputes real SHA-256 and byte length for EVERY artifact on disk (any mismatch/missing file aborts before DB mutation).
 * 3. Runs deterministic `mv-verify.ts` full decode + probe + loudness verification on video outputs.
 * 4. Idempotently registers verified artifacts into `materials_v2` CAS and writes full `material_lineages`.
 * 5. Advances `MVShotLedger` with `syncnet: "not_applicable"` and preserves `needs_review` / `rework_shots` warnings without silent pass.
 */
export async function ingestAvsReceipt(input: IngestAvsReceiptInput): Promise<IngestAvsReceiptResult> {
  const job = HybridRenderJobV1.parse(input.job);
  const timeline = MusicTimelineV1.parse(input.timeline);

  let receipt: RenderArtifactReceiptV1;
  try {
    receipt = RenderArtifactReceiptV1.parse(input.receiptRaw);
  } catch (error) {
    throw new AvsReceiptIngestError("RECEIPT_INVALID", `AVS 回执 Schema 校验失败：${error instanceof Error ? error.message : String(error)}`, "修复 AVS render_artifact_receipt.v1 输出。");
  }

  const expectedStatus = avsStatusOfExitCode(input.cliExitCode);
  if (receipt.exit_code !== input.cliExitCode || receipt.status !== expectedStatus) {
    throw new AvsReceiptIngestError("EXIT_CODE_MISMATCH", `回执状态 ${receipt.status}/${receipt.exit_code} 与 CLI 退出码 ${input.cliExitCode} 不符`, "严格遵守退出码 0=ok / 1=failed / 2=needs_review。");
  }
  if (receipt.job_id !== job.job_id || receipt.idempotency_key !== job.idempotency_key || receipt.render_mode !== job.render_mode) {
    throw new AvsReceiptIngestError("JOB_MISMATCH", "回执的 job_id、idempotency_key 或 render_mode 与渲染作业不一致", "只接入与当前作业严格匹配的回执。");
  }
  if (job.render_mode === "code_motion" && receipt.paid !== false) {
    throw new AvsReceiptIngestError("PAID_POLICY_VIOLATION", "code_motion 离线回执 paid 必须为 false", "检查付费门禁配置，禁止伪造零付费状态。");
  }
  if (receipt.timeline_sha256 !== input.timelineSha256 || job.timeline_sha256 !== input.timelineSha256) {
    throw new AvsReceiptIngestError("TIMELINE_SHA_MISMATCH", "回执/作业的 timeline_sha256 与当前时间轴摘要不匹配", "重新执行 music-analyze 与 hybrid-render 保持摘要一致。");
  }
  if (receipt.normalized_audio_sha256 && receipt.normalized_audio_sha256 !== timeline.audio.normalized_sha256) {
    throw new AvsReceiptIngestError("TIMELINE_SHA_MISMATCH", "回执的 normalized_audio_sha256 与 music_timeline.v1 归一化母带不一致", "确保音频归一化锚点严格一致。");
  }

  const receiptSha256 = sha256Hex(JSON.stringify(receipt));

  // Failed render (exit 1): never pollute materials_v2, material_lineages, or MVShotLedger.
  if (receipt.status === "failed") {
    return {
      status: "failed",
      exit_code: 1,
      needs_review: false,
      replayed: false,
      rework_shots: [...receipt.qa.rework_shots],
      receipt_sha256: receiptSha256,
      timeline_sha256: input.timelineSha256,
      registered_materials: [],
      ledgers: input.ledgers ? input.ledgers.map(item => structuredClone(item)) : [],
      verification: null,
    };
  }

  // Step 2: verify EVERY artifact exists on disk with exact size and real SHA-256 BEFORE touching the database.
  const verifiedFiles: Array<{ artifact: RenderArtifactV1; absPath: string; bytes: Buffer; sha256: string }> = [];
  for (const artifact of receipt.artifacts) {
    const absPath = resolveInsideAvsWorkspace(input.workspaceDir, artifact.relpath, `artifact:${artifact.role}`);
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

  // Step 3: deterministic mv-verify.ts secondary check (before DB writes).
  let verification: IngestAvsReceiptResult["verification"] = null;
  if (input.verifyMedia !== false) {
    const expectedFrames = job.shots.at(-1)!.end_frame - job.shots[0]!.start_frame;
    const expectedDurationMs = Math.round((expectedFrames * 1000) / job.fps);
    const verifyOne = async (entry: { artifact: RenderArtifactV1; absPath: string }): Promise<VideoVerifyResult> => {
      try {
        const res = await verifyRenderedVideo(entry.absPath, {
          width: job.output_spec.width,
          height: job.output_spec.height,
          fps: job.fps,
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
    const cleanRes = cleanMvEntry ? await verifyOne(cleanMvEntry) : null;
    verification = { final_mv: finalRes, clean_mv: cleanRes };
  }

  // Step 4: idempotently register verified artifacts into materials_v2 CAS + material_lineages atomically.
  const store = input.runtime.getStore();
  const producedBy = `avs_offline:${job.idempotency_key}`;
  const derivedFrom = [
    `timeline:${input.timelineSha256}`,
    `audio_normalized:${job.audio.normalized_sha256}`,
    ...(job.lyrics_overlay.source_sha256 ? [`lyrics:${job.lyrics_overlay.source_sha256}`] : []),
  ];

  const registered: RegisteredAvsArtifact[] = [];
  let replayed = true;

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
        avs_timeline_sha256: input.timelineSha256,
        avs_receipt_sha256: receiptSha256,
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
            idempotency_key: job.idempotency_key,
            render_mode: job.render_mode,
            paid: false,
            timeline_sha256: input.timelineSha256,
            normalized_audio_sha256: job.audio.normalized_sha256,
            receipt_sha256: receiptSha256,
            artifact_role: item.artifact.role,
            shot_id: item.artifact.shot_id ?? null,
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
  });

  // Step 5: advance MVShotLedger with syncnet="not_applicable" and preserve needs_review / rework_shots marks.
  const artifactShaByShot = new Map<string, string>();
  for (const item of verifiedFiles) {
    if (item.artifact.role === "shot_clip" && item.artifact.shot_id) {
      artifactShaByShot.set(item.artifact.shot_id, item.sha256);
    }
  }
  const advanced = advanceShotLedgers({
    job,
    runTag: input.runTag,
    receipt,
    receiptSha256,
    finalMvSha256: finalMvEntry.sha256,
    artifactShaByShot,
    existing: input.ledgers ?? [],
  });

  const needsReview = receipt.status === "needs_review" || receipt.qa.rework_shots.length > 0;
  return {
    status: receipt.status,
    exit_code: receipt.exit_code,
    needs_review: needsReview,
    replayed: replayed || advanced.anyReplayed,
    rework_shots: [...receipt.qa.rework_shots],
    receipt_sha256: receiptSha256,
    timeline_sha256: input.timelineSha256,
    registered_materials: registered,
    ledgers: advanced.ledgers,
    verification,
  };
}
