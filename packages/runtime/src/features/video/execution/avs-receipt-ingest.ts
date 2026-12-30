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
import { assertAvsZeroPaidAdmission } from "../../../execution/paid-submission-gate.ts";
import type { Store } from "../../../db.ts";
import type { RuntimeService } from "../../../store.ts";
import { probeMedia, verifyRenderedVideo, type VideoVerifyResult } from "../media/mv-verify.ts";
import { assertSafeAvsWorkspaceRoot, resolveInsideAvsWorkspace, sha256Hex } from "./avs-workspace.ts";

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
  | "ARTIFACT_SPEC_MISMATCH"
  | "PLAN_STAMP_MISMATCH"
  | "MEDIA_VERIFY_FAILED"
  | "MEDIA_PROBE_MISMATCH"
  | "MEDIA_MIME_MISMATCH"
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
  /** Corresponding `HybridRenderJobV1` (optional when `jobRelpath` points to the job JSON on disk). */
  job?: HybridRenderJobV1;
  /** Real SHA-256 of the dispatched job JSON bytes. Required (directly or via `jobRelpath`) for cross-check on ok/needs_review receipts. */
  jobSha256?: string;
  /** Optional workspace-relative path to the dispatched job JSON file to parse and hash directly from disk. */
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

const MIME_BY_ROLE: Readonly<Record<AvsArtifactRole, { type_id: "video" | "image"; mime_type: string }>> = {
  final_mv: { type_id: "video", mime_type: "video/mp4" },
  clean_mv: { type_id: "video", mime_type: "video/mp4" },
  shot_clip: { type_id: "video", mime_type: "video/mp4" },
  preview_thumbnail: { type_id: "image", mime_type: "image/png" },
  contact_sheet: { type_id: "image", mime_type: "image/png" },
};

type SupportedImageMime = "image/png" | "image/jpeg" | "image/webp";

export function detectImageMagicMime(bytes: Buffer): SupportedImageMime | null {
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

export function expectedImageMimeFromExt(relpath: string): SupportedImageMime | null {
  if (/\.png$/i.test(relpath)) return "image/png";
  if (/\.jpe?g$/i.test(relpath)) return "image/jpeg";
  if (/\.webp$/i.test(relpath)) return "image/webp";
  return null;
}

function resolveVerifiedMime(artifact: RenderArtifactV1, bytes: Buffer): { type_id: "video" | "image"; mime_type: string } {
  if (artifact.role === "preview_thumbnail" || artifact.role === "contact_sheet") {
    const extMime = expectedImageMimeFromExt(artifact.relpath);
    if (!extMime) {
      throw new AvsReceiptIngestError(
        "MEDIA_MIME_MISMATCH",
        `图片产物 ${artifact.role}（${artifact.relpath}）扩展名不受支持，仅允许 .png/.jpg/.jpeg/.webp`,
        "修正图片扩展名后重新导出；未写入任何素材或账本。",
      );
    }
    const magicMime = detectImageMagicMime(bytes);
    if (!magicMime) {
      throw new AvsReceiptIngestError(
        "MEDIA_MIME_MISMATCH",
        `图片产物 ${artifact.role}（${artifact.relpath}）头部魔数无效或文件损坏`,
        "重新生成合法 PNG/JPEG/WebP 图片；未写入任何素材或账本。",
      );
    }
    if (magicMime !== extMime) {
      throw new AvsReceiptIngestError(
        "MEDIA_MIME_MISMATCH",
        `图片产物 ${artifact.role}（${artifact.relpath}）扩展名与真实魔数不一致：ext=${extMime}，magic=${magicMime}`,
        "禁止将伪造扩展名或错配格式的图片登记为素材；未写入任何素材或账本。",
      );
    }
    return { type_id: "image", mime_type: magicMime };
  }
  return MIME_BY_ROLE[artifact.role];
}

function compareUnicodeCodePoints(a: string, b: string): number {
  const ap = Array.from(a, ch => ch.codePointAt(0)!);
  const bp = Array.from(b, ch => ch.codePointAt(0)!);
  const len = Math.min(ap.length, bp.length);
  for (let i = 0; i < len; i++) {
    if (ap[i]! !== bp[i]!) return ap[i]! - bp[i]!;
  }
  return ap.length - bp.length;
}

function jsonStringAscii(value: string): string {
  return JSON.stringify(value).replace(/[\u0080-\uffff]/g, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/**
 * Serializes JSON identically to Python `json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=True)`
 * with UTF-8 encoding and no trailing newline.
 */
function pythonCanonicalJsonAscii(value: unknown): string {
  if (value === null || typeof value === "boolean") return String(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new AvsReceiptIngestError("PLAN_STAMP_MISMATCH", "plan_stamp 摘要载荷包含非法非有限数值", "检查输入摘要对象；未写入任何素材或账本。");
    }
    return JSON.stringify(value);
  }
  if (typeof value === "string") return jsonStringAscii(value);
  if (Array.isArray(value)) return `[${value.map(pythonCanonicalJsonAscii).join(",")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => compareUnicodeCodePoints(a, b));
    return `{${entries.map(([k, v]) => `${jsonStringAscii(k)}:${pythonCanonicalJsonAscii(v)}`).join(",")}}`;
  }
  throw new AvsReceiptIngestError("PLAN_STAMP_MISMATCH", `plan_stamp 摘要载荷包含不支持的值类型：${typeof value}`, "检查输入摘要对象；未写入任何素材或账本。");
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => compareUnicodeCodePoints(a, b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * Computes the expected `reproducibility.input_digests` map directly from on-disk raw bytes
 * for `job`, `audio`, `music_timeline`, and every entry in `job.assets[]` (`asset:<asset_id>`).
 */
export function computeExpectedAvsInputDigests(input: {
  workspaceDir: string;
  job: HybridRenderJobV1;
  jobSha256: string;
  timelineSha256: string;
  audioSha256: string;
}): Record<string, string> {
  const workspaceReal = assertSafeAvsWorkspaceRoot(input.workspaceDir);
  const digests: Record<string, string> = {
    job: input.jobSha256,
    audio: input.audioSha256,
    music_timeline: input.timelineSha256,
  };
  for (const asset of input.job.assets) {
    const digestKey = `asset:${asset.asset_id}`;
    if (Object.prototype.hasOwnProperty.call(digests, digestKey)) {
      throw new AvsReceiptIngestError(
        "JOB_MISMATCH",
        `job.assets[] 存在重复 asset_id：${asset.asset_id}`,
        "确保作业 assets[] 中每个 asset_id 唯一；未写入任何素材或账本。",
      );
    }
    const assetPath = resolveInsideAvsWorkspace(workspaceReal, asset.relpath, digestKey);
    if (!existsSync(assetPath)) {
      throw new AvsReceiptIngestError(
        "ARTIFACT_MISSING",
        `job.assets[] 声明的素材文件缺失：${asset.asset_id}（${asset.relpath}）`,
        "保留作业引用的全部真实素材文件再接入回执；未写入任何素材或账本。",
      );
    }
    const actualAssetSha = sha256Hex(readFileSync(assetPath));
    if (actualAssetSha !== asset.sha256) {
      throw new AvsReceiptIngestError(
        "ARTIFACT_HASH_MISMATCH",
        `job.assets[] 素材 ${asset.asset_id}（${asset.relpath}）字节摘要与作业声明不符：job=${asset.sha256}，actual=${actualAssetSha}`,
        "拒绝接入输入素材被篡改的回执；未写入任何素材或账本。",
      );
    }
    digests[digestKey] = actualAssetSha;
  }
  return digests;
}

/**
 * Computes the expected AVS v1 `plan_stamp` (`"avs-hybrid-v1:" + sha256(canonical_json)`)
 * using exact AVS canonicalization (`sort_keys=True, separators=(",", ":"), ensure_ascii=True`).
 */
export function computeExpectedAvsPlanStamp(input: {
  jobSha256: string;
  timelineSha256: string;
  role: "final_mv" | "clean_mv" | "shot_clip";
  inputDigests: Readonly<Record<string, string>>;
}): { canonical_json: string; plan_stamp: string } {
  const payload = {
    digests: input.inputDigests,
    role: input.role,
    job: input.jobSha256,
    timeline: input.timelineSha256,
  };
  const canonicalJsonText = pythonCanonicalJsonAscii(payload);
  return {
    canonical_json: canonicalJsonText,
    plan_stamp: `avs-hybrid-v1:${sha256Hex(Buffer.from(canonicalJsonText, "utf8"))}`,
  };
}

function deriveFromOutput(outputRelpath: string, suffix: string): string {
  const slash = outputRelpath.lastIndexOf("/");
  const dir = slash === -1 ? "" : outputRelpath.slice(0, slash);
  const base = slash === -1 ? outputRelpath : outputRelpath.slice(slash + 1);
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const name = `${stem}${suffix}`;
  return dir === "" || dir === "." ? name : `${dir}/${name}`;
}

function assertArtifactsMatchOutputSpec(job: HybridRenderJobV1, receipt: RenderArtifactReceiptV1): void {
  const spec = job.output_spec;
  const finalMvs = receipt.artifacts.filter(item => item.role === "final_mv");
  const cleanMvs = receipt.artifacts.filter(item => item.role === "clean_mv");
  const previewThumbs = receipt.artifacts.filter(item => item.role === "preview_thumbnail");
  const contactSheets = receipt.artifacts.filter(item => item.role === "contact_sheet");
  const issues: string[] = [];

  if (finalMvs.length > 1) {
    issues.push(`role=final_mv 重复声明（count=${finalMvs.length}）`);
  } else if (receipt.status === "ok" && finalMvs.length !== 1) {
    issues.push(`status=ok 必须存在且仅存在 1 条 role=final_mv（实际 ${finalMvs.length}）`);
  }
  for (const item of finalMvs) {
    if (item.relpath !== spec.output_relpath) {
      issues.push(`final_mv 路径不符（receipt=${item.relpath}，output_spec=${spec.output_relpath}）`);
    }
  }

  const expectedClean = typeof spec.clean_output_relpath === "string" && spec.clean_output_relpath.length > 0
    ? spec.clean_output_relpath
    : null;
  if (cleanMvs.length > 1) {
    issues.push(`role=clean_mv 重复声明（count=${cleanMvs.length}）`);
  }
  if (expectedClean !== null) {
    if (receipt.status === "ok" && cleanMvs.length !== 1) {
      issues.push(`output_spec 已配置 clean_output_relpath=${expectedClean}，status=ok 必须存在且仅存在 1 条 role=clean_mv（实际 ${cleanMvs.length}）`);
    }
    for (const item of cleanMvs) {
      if (item.relpath !== expectedClean) {
        issues.push(`clean_mv 路径不符（receipt=${item.relpath}，output_spec=${expectedClean}）`);
      }
    }
  } else if (cleanMvs.length > 0) {
    issues.push(`output_spec 未配置 clean_output_relpath，禁止声明 role=clean_mv（${cleanMvs.map(item => item.relpath).join(", ")}）`);
  }

  const expectedThumbRel =
    spec.preview_thumbnail_relpath ||
    deriveFromOutput(spec.output_relpath, "_thumb.jpg");
  if (previewThumbs.length > 1) {
    issues.push(`role=preview_thumbnail 重复声明（count=${previewThumbs.length}）`);
  } else if (receipt.status === "ok" && previewThumbs.length !== 1) {
    issues.push(`status=ok 必须存在且仅存在 1 条 role=preview_thumbnail（实际 ${previewThumbs.length}）`);
  }
  for (const item of previewThumbs) {
    if (item.relpath !== expectedThumbRel) {
      issues.push(`preview_thumbnail 路径不符（receipt=${item.relpath}，expected=${expectedThumbRel}）`);
    }
  }

  const expectedSheetRel =
    spec.preview_sheet_relpath ||
    deriveFromOutput(spec.output_relpath, "_contact_sheet.jpg");
  if (contactSheets.length > 1) {
    issues.push(`role=contact_sheet 重复声明（count=${contactSheets.length}）`);
  } else if (receipt.status === "ok" && contactSheets.length !== 1) {
    issues.push(`status=ok 必须存在且仅存在 1 条 role=contact_sheet（实际 ${contactSheets.length}）`);
  }
  for (const item of contactSheets) {
    if (item.relpath !== expectedSheetRel) {
      issues.push(`contact_sheet 路径不符（receipt=${item.relpath}，expected=${expectedSheetRel}）`);
    }
  }

  if (issues.length > 0) {
    throw new AvsReceiptIngestError(
      "ARTIFACT_SPEC_MISMATCH",
      `回执产物角色/路径与 job.output_spec 不符：${issues.join("；")}`,
      "拒绝接入与作业 output_spec 不一致的产物清单；未写入任何素材或账本。",
    );
  }
}

function assertArtifactPlanStampMatchesExpected(artifact: RenderArtifactV1, expectedPlanStamp: string): void {
  const claimed = artifact.plan_stamp ?? null;
  if (!claimed) {
    throw new AvsReceiptIngestError(
      "PLAN_STAMP_MISMATCH",
      `${artifact.role}（${artifact.relpath}）回执缺少 plan_stamp，无法完成防冒充核验`,
      "确保回执与 MP4 format.tags.comment 均携带真实预期 plan_stamp；未写入任何素材或账本。",
    );
  }
  if (claimed !== expectedPlanStamp) {
    throw new AvsReceiptIngestError(
      "PLAN_STAMP_MISMATCH",
      `${artifact.role}（${artifact.relpath}）回执 plan_stamp 与作业实算预期不一致：receipt=${claimed}，expected=${expectedPlanStamp}`,
      "拒绝接入携带他片或伪造 plan_stamp 的产物回执；未写入任何素材或账本。",
    );
  }
}

function assertEmbeddedPlanStamp(artifact: RenderArtifactV1, formatComment: string | null, expectedPlanStamp: string): void {
  assertArtifactPlanStampMatchesExpected(artifact, expectedPlanStamp);
  if (!formatComment) {
    throw new AvsReceiptIngestError(
      "PLAN_STAMP_MISMATCH",
      `${artifact.role}（${artifact.relpath}）MP4 缺少 format.tags.comment 内嵌 plan_stamp`,
      "重新渲染并在 MP4 容器写入与作业实算预期完全一致的 comment plan_stamp；未写入任何素材或账本。",
    );
  }
  if (formatComment !== expectedPlanStamp) {
    throw new AvsReceiptIngestError(
      "PLAN_STAMP_MISMATCH",
      `${artifact.role}（${artifact.relpath}）MP4 内嵌 comment 与作业实算预期 plan_stamp 不一致：mp4=${formatComment}，expected=${expectedPlanStamp}`,
      "拒绝将其他作业产出的视频冒充当前作业产物；未写入任何素材或账本。",
    );
  }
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
  const actualDurationMs = actual.probe.duration_ms;
  if (!Number.isFinite(actualDurationMs) || Math.abs(actualDurationMs - claimed.duration_ms) > 50) {
    mismatches.push(`duration_ms(receipt=${claimed.duration_ms}, ffprobe=${actualDurationMs})`);
  }
  const actualVideoCodec = actual.probe.video_codec ?? v.codec;
  if (claimed.video_codec !== actualVideoCodec) {
    mismatches.push(`video_codec(receipt=${claimed.video_codec}, ffprobe=${actualVideoCodec})`);
  }
  const actualAudioCodec = actual.probe.audio_codec ?? a.codec;
  if (claimed.audio_codec !== actualAudioCodec) {
    mismatches.push(`audio_codec(receipt=${String(claimed.audio_codec)}, ffprobe=${actualAudioCodec})`);
  }
  const actualPixFmt = actual.probe.pix_fmt ?? v.pix_fmt;
  if (claimed.pix_fmt !== actualPixFmt) {
    mismatches.push(`pix_fmt(receipt=${claimed.pix_fmt}, ffprobe=${actualPixFmt})`);
  }
  const actualAvgFps = actual.probe.avg_fps ?? v.fps;
  if (!Number.isFinite(actualAvgFps) || Math.abs(actualAvgFps - claimed.avg_fps) > 0.05) {
    mismatches.push(`avg_fps(receipt=${claimed.avg_fps}, ffprobe=${actualAvgFps})`);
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
      const version = ledger.versions.find(item => item.attempt === existingAttempt.attempt);
      if (version?.review.report_sha256 !== input.receiptSha256) {
        throw new AvsReceiptIngestError("JOB_MISMATCH", "同一幂等键已绑定不同回执", "请使用新作业键提交修订。");
      }
      anyReplayed = true;
      return ledger;
    }

    const sourceSha = shot.kind === "prerendered_clip" ? input.receipt.reproducibility.input_digests["asset:" + shot.asset_id] : undefined;
    ledger.render_strategy = shot.kind === "template" ? "code_motion" : "ai_video";
    ledger.input_hash = sha256Hex(JSON.stringify({ timeline_sha256: input.receipt.timeline_sha256, shot, sourceSha }));
    const shotReworks = reworkByShot.get(shot.shot_id) ?? [];
    const needsRework = shotReworks.length > 0;
    const needsReview = needsRework || (input.receipt.status === "needs_review" && reworkByShot.size === 0);
    // A new assembly can repair a single shot. Preserve a matching, already
    // selected version on the other shots, including on replay of the repair.
    if (input.job.render_mode !== "code_motion" && !needsReview && prior?.selected && prior.input_hash === ledger.input_hash) {
      return ledger;
    }
    const attemptNo = (ledger.attempts.at(-1)?.attempt ?? 0) + 1;
    const versionNo = (ledger.versions.at(-1)?.version ?? 0) + 1;
    const shotSha = input.artifactShaByShot.get(shot.shot_id) ?? sourceSha ?? input.finalMvSha256;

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
 * 1. Parses and cross-checks `job` (`HybridRenderJobV1`, requiring on-disk `jobRelpath` on `ok`/`needs_review`), receipt schema, exit code binding, internal `status=ok` QA consistency (P1-3), `beat_cut_sync.threshold_ms === job.qa_policy.max_cut_beat_offset_ms`, idempotency_key, and zero-paid invariants.
 * 2. Cross-checks `input_job_sha256`, `timeline_sha256`, `reproducibility.input_digests` (exact key-set + raw bytes SHA-256 for `job`/`audio`/`music_timeline`/`asset:<id>`), and independently computes `expectedPlanStamp` from real on-disk raw bytes.
 * 3. Binds artifact roles/counts/paths strictly to `job.output_spec` (including derived defaults for `preview_thumbnail` and `contact_sheet`), recomputes real SHA-256 and byte length for EVERY artifact, verifies `artifact.plan_stamp === expectedPlanStamp`, and checks image magic bytes/MIME consistency.
 * 4. Runs deterministic `mv-verify.ts` full decode + probe + loudness verification, verifies MP4 embedded `format.tags.comment === expectedPlanStamp`, and cross-checks all 11 `receipt.media_probe` fields (P1-4).
 * 5. Atomically registers verified artifacts into `materials_v2`, `material_lineages`, and persistent `mv_shot_ledgers` (P1-5).
 */
export async function ingestAvsReceipt(input: IngestAvsReceiptInput): Promise<IngestAvsReceiptResult> {
  const workspaceReal = assertSafeAvsWorkspaceRoot(input.workspaceDir);
  const timeline = MusicTimelineV1.parse(input.timeline);

  let job: HybridRenderJobV1;
  let expectedJobSha: string | null = input.jobSha256 ?? null;
  if (input.jobRelpath) {
    const jobFile = resolveInsideAvsWorkspace(workspaceReal, input.jobRelpath, "job");
    if (!existsSync(jobFile)) {
      throw new AvsReceiptIngestError("JOB_SHA_MISMATCH", `下发的 job 文件不存在：${input.jobRelpath}`, "确保真实下发的 job JSON 文件位于 workspace 内。");
    }
    const jobBytes = readFileSync(jobFile);
    const actualJobSha = sha256Hex(jobBytes);
    if (expectedJobSha !== null && expectedJobSha !== actualJobSha) {
      throw new AvsReceiptIngestError("JOB_SHA_MISMATCH", `传入的 jobSha256 与磁盘 job 文件字节不一致：expected=${expectedJobSha}，actual=${actualJobSha}`, "检查 job JSON 是否被修改。");
    }
    let diskJobRaw: unknown;
    try {
      diskJobRaw = JSON.parse(jobBytes.toString("utf8"));
    } catch (error) {
      throw new AvsReceiptIngestError("JOB_MISMATCH", `磁盘 job JSON 解析失败：${error instanceof Error ? error.message : String(error)}`, "修复下发的 hybrid_render_job.v1 JSON 文件。");
    }
    const diskJob = HybridRenderJobV1.parse(diskJobRaw);
    if (input.job !== undefined) {
      const suppliedJob = HybridRenderJobV1.parse(input.job);
      if (canonicalJson(suppliedJob) !== canonicalJson(diskJob)) {
        throw new AvsReceiptIngestError("JOB_MISMATCH", "传入的 job 对象与磁盘 job JSON 内容不一致", "确保传入的 job 与实际下发文件完全一致。");
      }
    }
    job = diskJob;
    expectedJobSha = actualJobSha;
  } else if (input.job !== undefined) {
    job = HybridRenderJobV1.parse(input.job);
  } else {
    throw new AvsReceiptIngestError("JOB_MISMATCH", "缺少对应的 job 对象或 jobRelpath", "必须提供 HybridRenderJobV1 对象或磁盘 jobRelpath 以核验 output_spec。");
  }

  let receipt: RenderArtifactReceiptV1;
  try {
    receipt = RenderArtifactReceiptV1.parse(input.receiptRaw);
  } catch (error) {
    throw new AvsReceiptIngestError("RECEIPT_INVALID", `AVS 回执 Schema 校验失败：${error instanceof Error ? error.message : String(error)}`, "修复 AVS render_artifact_receipt.v1 输出。");
  }

  if (receipt.status !== "failed" && !input.jobRelpath) {
    throw new AvsReceiptIngestError(
      "JOB_MISMATCH",
      `status=${receipt.status} 回执必须提供落盘 jobRelpath 以独立核算预期 plan_stamp 与 input_digests`,
      "传入真实落盘的 jobRelpath（禁止仅传内存 job 对象跳过预期 plan_stamp 核算）；未写入任何素材或账本。",
    );
  }

  if (receipt.status !== "failed" && receipt.qa.beat_cut_sync.threshold_ms !== job.qa_policy.max_cut_beat_offset_ms) {
    throw new AvsReceiptIngestError(
      "RECEIPT_INVALID",
      `AVS 回执 qa.beat_cut_sync.threshold_ms(${receipt.qa.beat_cut_sync.threshold_ms}) 与作业 qa_policy.max_cut_beat_offset_ms(${job.qa_policy.max_cut_beat_offset_ms}) 不一致`,
      "拒绝接入放宽或偏离作业节拍容差策略的回执；未写入任何素材或账本。",
    );
  }

  // P1-3 explicit double-check for status === "ok" internal consistency.
  if (receipt.status === "ok") {
    const okContradictions: string[] = [];
    if (receipt.exit_code !== 0) okContradictions.push(`exit_code=${receipt.exit_code}`);
    if (receipt.qa.verify_ok !== true) okContradictions.push("qa.verify_ok!=true");
    if (receipt.qa.beat_cut_sync.pass !== true) okContradictions.push("qa.beat_cut_sync.pass!=true");
    if (receipt.qa.beat_cut_sync.outliers.length > 0) okContradictions.push(`qa.beat_cut_sync.outliers.length=${receipt.qa.beat_cut_sync.outliers.length}`);
    if (receipt.qa.beat_cut_sync.cuts_evaluated > 0) {
      if (receipt.qa.beat_cut_sync.max_offset_ms === null) {
        okContradictions.push("qa.beat_cut_sync.max_offset_ms=null");
      } else {
        if (receipt.qa.beat_cut_sync.max_offset_ms > receipt.qa.beat_cut_sync.threshold_ms) {
          okContradictions.push(`qa.beat_cut_sync.max_offset_ms(${receipt.qa.beat_cut_sync.max_offset_ms})>threshold_ms(${receipt.qa.beat_cut_sync.threshold_ms})`);
        }
        if (receipt.qa.beat_cut_sync.max_offset_ms > job.qa_policy.max_cut_beat_offset_ms) {
          okContradictions.push(`qa.beat_cut_sync.max_offset_ms(${receipt.qa.beat_cut_sync.max_offset_ms})>policy(${job.qa_policy.max_cut_beat_offset_ms})`);
        }
      }
    }
    if (receipt.qa.lyric_safe_margin.checked === true) {
      if (receipt.qa.lyric_safe_margin.pass !== true) okContradictions.push("qa.lyric_safe_margin.pass!=true");
      if (receipt.qa.lyric_safe_margin.overflow_line_ids.length > 0) okContradictions.push(`qa.lyric_safe_margin.overflow_line_ids.length=${receipt.qa.lyric_safe_margin.overflow_line_ids.length}`);
    }
    for (const anomalyKey of ["black_frames", "freeze_frames", "silence_gaps", "flash_frames"] as const) {
      if (receipt.qa.anomalies[anomalyKey].detected !== false) {
        okContradictions.push(`qa.anomalies.${anomalyKey}.detected!=false`);
      }
    }
    if (receipt.qa.anomalies.black_frames.max_consecutive > job.qa_policy.max_consecutive_black_frames) {
      okContradictions.push(`qa.anomalies.black_frames.max_consecutive(${receipt.qa.anomalies.black_frames.max_consecutive})>policy(${job.qa_policy.max_consecutive_black_frames})`);
    }
    if (receipt.qa.anomalies.freeze_frames.max_duration_ms > job.qa_policy.max_freeze_ms) {
      okContradictions.push(`qa.anomalies.freeze_frames.max_duration_ms(${receipt.qa.anomalies.freeze_frames.max_duration_ms})>policy(${job.qa_policy.max_freeze_ms})`);
    }
    if (receipt.qa.anomalies.silence_gaps.max_duration_ms > job.qa_policy.max_silence_ms) {
      okContradictions.push(`qa.anomalies.silence_gaps.max_duration_ms(${receipt.qa.anomalies.silence_gaps.max_duration_ms})>policy(${job.qa_policy.max_silence_ms})`);
    }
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
  if (receipt.paid !== false) {
    throw new AvsReceiptIngestError("PAID_POLICY_VIOLATION", "AVS 离线回执 paid 必须为 false", "检查付费门禁配置，禁止伪造零付费状态。");
  }

  // P1-4: Verify timeline and normalized audio digests against REAL file bytes.

  const timelineFile = resolveInsideAvsWorkspace(workspaceReal, job.inputs.music_timeline.relpath, "music_timeline");
  if (!existsSync(timelineFile)) {
    throw new AvsReceiptIngestError("TIMELINE_SHA_MISMATCH", `缺少真实 music_timeline 文件：${job.inputs.music_timeline.relpath}`, "先生成并保留真实时间轴文件再接入回执。");
  }
  const timelineBytes = readFileSync(timelineFile);
  const actualTimelineSha = sha256Hex(timelineBytes);
  if (actualTimelineSha !== input.timelineSha256 || job.inputs.music_timeline.sha256 !== actualTimelineSha) {
    throw new AvsReceiptIngestError("TIMELINE_SHA_MISMATCH", `timeline 文件字节摘要与声明不符：actual=${actualTimelineSha}，input=${input.timelineSha256}，job=${job.inputs.music_timeline.sha256}`, "重新执行 music-analyze 与 hybrid-render 保持摘要一致。");
  }

  if (canonicalJson(MusicTimelineV1.parse(JSON.parse(timelineBytes.toString("utf8")))) !== canonicalJson(timeline)) {
    throw new AvsReceiptIngestError("TIMELINE_SHA_MISMATCH", "传入时间轴与落盘版本不一致", "从已核验的文件重新读取时间轴。");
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

  // Bind artifact roles, counts, and relative paths strictly to job.output_spec for EVERY status before touching disk files or DB.
  assertArtifactsMatchOutputSpec(job, receipt);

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

  // Independently compute expected input_digests (including every job.assets[] raw file bytes) and expected plan_stamp.
  if (expectedJobSha === null) {
    throw new AvsReceiptIngestError("JOB_SHA_MISMATCH", "缺少真实下发 job 文件的 SHA-256（需提供落盘 jobRelpath）", "传入下发作业字节的真实路径以完成防冒充核算。");
  }
  const expectedInputDigests = computeExpectedAvsInputDigests({
    workspaceDir: workspaceReal,
    job,
    jobSha256: expectedJobSha,
    timelineSha256: actualTimelineSha,
    audioSha256: actualAudioSha,
  });
  if (job.render_mode !== "code_motion") {
    assertAvsZeroPaidAdmission({ kind: "tool", params: { type_id: "tool.avs.hybrid_render", paid: false, render_mode: job.render_mode } }, job, workspaceReal);
  }
  const shotIds = new Set(job.shots.map(shot => shot.shot_id));
  if (receipt.qa.rework_shots.some(item => !shotIds.has(item.shot_id))) {
    throw new AvsReceiptIngestError("JOB_MISMATCH", "返工镜头不在本作业中", "核对镜头 ID。");
  }
  const expectedKeys = Object.keys(expectedInputDigests).sort(compareUnicodeCodePoints);
  const actualDigests = receipt.reproducibility.input_digests;
  const actualKeys = Object.keys(actualDigests).sort(compareUnicodeCodePoints);
  const missingKeys = expectedKeys.filter(key => !Object.prototype.hasOwnProperty.call(actualDigests, key));
  const extraKeys = actualKeys.filter(key => !Object.prototype.hasOwnProperty.call(expectedInputDigests, key));
  const mismatchedKeys = expectedKeys.filter(
    key => Object.prototype.hasOwnProperty.call(actualDigests, key) && actualDigests[key] !== expectedInputDigests[key],
  );
  if (missingKeys.length > 0 || extraKeys.length > 0 || mismatchedKeys.length > 0) {
    const parts: string[] = [];
    if (missingKeys.length > 0) parts.push(`缺失键=${missingKeys.join(",")}`);
    if (extraKeys.length > 0) parts.push(`多余键=${extraKeys.join(",")}`);
    if (mismatchedKeys.length > 0) {
      parts.push(`摘要不符=${mismatchedKeys.map(k => `${k}(receipt=${actualDigests[k]},expected=${expectedInputDigests[k]})`).join(",")}`);
    }
    throw new AvsReceiptIngestError(
      "PLAN_STAMP_MISMATCH",
      `回执 reproducibility.input_digests 与磁盘原始文件实算不符：${parts.join("；")}`,
      "拒绝接入输入摘要集合或哈希不匹配的回执；未写入任何素材或账本。",
    );
  }
  const expectedStamp = (role: "final_mv" | "clean_mv" | "shot_clip") => computeExpectedAvsPlanStamp({
    role,
    jobSha256: expectedJobSha,
    timelineSha256: actualTimelineSha,
    inputDigests: expectedInputDigests,
  }).plan_stamp;

  // Step 2: verify EVERY artifact exists on disk with exact size, real SHA-256, and verified MIME/magic BEFORE touching the database.
  const verifiedFiles: Array<{ artifact: RenderArtifactV1; absPath: string; bytes: Buffer; sha256: string; type_id: "video" | "image"; mime_type: string }> = [];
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
    const { type_id, mime_type } = resolveVerifiedMime(artifact, bytes);
    verifiedFiles.push({ artifact, absPath, bytes, sha256: actualSha, type_id, mime_type });
  }

  const finalMvEntry = verifiedFiles.find(item => item.artifact.role === "final_mv");
  if (!finalMvEntry) {
    throw new AvsReceiptIngestError("ARTIFACT_MISSING", "回执缺少 role=final_mv 产物", "重新渲染并产出 final_mv。");
  }
  const cleanMvEntry = verifiedFiles.find(item => item.artifact.role === "clean_mv");

  // A fast ingest may skip full decode, never role or container identity.
  for (const { artifact, absPath } of verifiedFiles) {
    const role = artifact.role;
    if (role !== "final_mv" && role !== "clean_mv" && !(role === "shot_clip" && artifact.plan_stamp != null)) continue;
    const stamp = expectedStamp(role);
    assertArtifactPlanStampMatchesExpected(artifact, stamp);
    if (role !== "shot_clip" && input.verifyMedia !== false) continue;
    let comment: string | null;
    try {
      comment = (await probeMedia(absPath)).format_comment;
    } catch {
      throw new AvsReceiptIngestError("MEDIA_VERIFY_FAILED", "无法读取视频容器注释", "检查媒体文件完整性。");
    }
    assertEmbeddedPlanStamp(artifact, comment, stamp);
  }

  // Step 3: deterministic mv-verify.ts full decode + embedded plan_stamp + real ffprobe cross-check (before DB writes).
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
    assertEmbeddedPlanStamp(finalMvEntry.artifact, finalRes.probe.format_comment, expectedStamp("final_mv"));
    assertMediaProbeMatchesFfprobe(receipt.media_probe, finalRes);
    const cleanRes = cleanMvEntry ? await verifyOne(cleanMvEntry) : null;
    if (cleanMvEntry && cleanRes) {
      assertEmbeddedPlanStamp(cleanMvEntry.artifact, cleanRes.probe.format_comment, expectedStamp("clean_mv"));
    }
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
    ...job.assets.map(asset => "asset:" + asset.asset_id + ":" + asset.sha256),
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
      const { type_id, mime_type } = item;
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

      // Several jobs can share identical thumbnail bytes. Reuse this exact descriptor
      // instead of falling back to the first historical descriptor for the SHA.
      const material = priorBySha ? input.runtime.getMaterialV2(priorBySha.material_id) : input.runtime.registerMaterial({
        type_id,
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
      const isShotReplay = prevRec?.ledger.attempts.some(a => a.job_id === job.idempotency_key);
      if (isShotReplay || ledger.attempts.at(-1)?.job_id !== job.idempotency_key) continue;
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
