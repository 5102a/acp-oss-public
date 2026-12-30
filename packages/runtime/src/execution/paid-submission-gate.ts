import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  HybridRenderJobV1, SeedanceRequest, SEEDANCE_TOOL,
  IMAGE_TARGET_PREFIX, IMAGE_WORK_CAP, IMAGE_WORK_CAP_FIX, SONG_ROUND_RENDER_CAP, MV_CAPS, PAID_POLICY_SCHEMA, PaidSubmissionPolicy, PaidTarget, PlatformError, imagePaidTargetKey, mvPaidTargetKey, shotOfMvPaidShotId, videoFinalTargetKey,
  type CreatePaidAuthorizationInput, type GraphNode, type PaidAuthorization, type PaidAuthorizationResult, type PaidCapView, type PaidCapsEntry, type PaidDenyReason,
  type PaidDomain, type PaidDomainPolicy, type PaidMode, type PaidQuote, type PaidReleaseResult, type PaidReviewAuthorization, type PaidSubmissionPolicyView, type PaidSubmissionRecord,
  type PaidSubmissionSource, type PutMvStoryboardInput,
} from "@acp/contract";
import { normalizeCanonicalGraphNode } from "@acp/sdk";
import type { Store } from "../db.ts";
import { GraphService } from "../graph-service.ts";
import { snapshotHash } from "./json-snapshot.ts";
import { prepareNodeExecution } from "./node-route.ts";
import { hasLocalMp4Video, resolveInsideAvsWorkspace, sha256Hex } from "../features/video/execution/avs-workspace.ts";
import { HUMAN_TOKEN_HEADER, sameHumanToken } from "../api/human-only.ts";
import { seedanceBackend, AVS_LOCAL_TOOL_IDS, findAvsPaidOrNonLocalMarker, nodeExecutionBackend, nodeProcessingClass } from "./processing-placement.ts";
import { libraryPins } from '../music/native-comfy-yue2-source-proof.ts';
import { hasDelegatedMVAuthorization } from './mv-delegated-authorization.ts';
import { instrumentalGraph } from '../music/instrumental-graph.ts';
import { SqliteAutopilotStore } from '../features/autopilot/store.ts';
import { requireMvPreflight } from '../features/autopilot/mv/preflight.ts';
import { AUTOPILOT_FINAL_PRODUCTION_STATES } from '@acp/contract/autopilot';
import { isZeroPaidMode } from './zero-paid-guard.ts';

/**
 * Server-side paid submission gate (docs/acp-cli/P2-paid-gate-design.md, P2-paid-gate-spec.md; user rules of design section 9).
 *
 * - Bootstrap installs a gate in every schema mode. Missing ledger tables block new paid submissions; reads and original-task recovery remain available.
 * - Every admission re-reads ACP_DATA_DIR/paid-submission-policy.json. A missing file means every domain is in `audit`. Only that file switches a
 *   domain to `enforce`; nothing in this module ever changes a mode by itself.
 * - Money-policy `off`/`audit` never disable product counts: music/MV/image caps and unresolved outcomes always block new submissions. Generic `off` records nothing.
 * - Music/MV targets count across projects; images count by work project. `used` requires both node and provider success; in-flight/reserved work holds a slot.
 *   Failed work is not a successful version; pending/unknown work blocks a new submission until reconciled. A proven pre-provider refusal counts for nothing.
 *   Only the page's 不认可 starts a new song/shot budget (`budgetEpoch`); recovering an original receipt never creates another charge.
 * - Recovery, reconcile, cancel and the adoption/import services never reach this class: `ProviderTaskReceipts.begin` is untouched and only the
 *   creation site (workflow-runner-cloud, through `beginPaidCreate`) calls it. The normal YuE2 v169 marker below is still classified as a music render
 *   so a node carrying it can never dodge the per-song cap, although that route was deleted (2026-11-07) and refuses before any create.
 */

const nowIso = () => new Date().toISOString();
const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === "object" && !Array.isArray(value));
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const MV_PREFIX = "mv:", SONG_PREFIX = "song:";
const DENY_CODES = ["PAID_AUTHORIZATION_REQUIRED", "PAID_CAP_EXCEEDED", "PAID_SAFETY_STOP", "IMAGE_WORK_CAP", "AGENT_BLOCKED_HUMAN", "MV_PREPARATION_CHANGED", "MV_PREFLIGHT_REQUIRED"];
/**
 * The ledger tables (migration 0047) only know three domain values in a CHECK constraint, and they are append-only. The image domain is therefore stored under
 * `generic` and told apart by its `image_project:` target prefix, which every read maps back (`domainFromLedger`); no rows of the old domains change.
 */
type LedgerDomain = "music_render" | "mv_generation" | "generic";
const ledgerDomain = (domain: PaidDomain): LedgerDomain => domain === "image_generation" ? "generic" : domain;
const domainFromLedger = (domain: LedgerDomain, targetKey: string): PaidDomain => targetKey.startsWith(IMAGE_TARGET_PREFIX) ? "image_generation" : domain;
/** True for the error a gate denial throws (the receipt was not created). */
export const isPaidGateDenial = (error: unknown): boolean => error instanceof PlatformError && DENY_CODES.includes(error.code);

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Policy
// ---------------------------------------------------------------------------------------------------------------------------------------------
const DEFAULT_DOMAINS: Record<PaidDomain, Omit<PaidDomainPolicy, "mode">> = {
  music_render: { standing: true, token_allowed: true, cap: SONG_ROUND_RENDER_CAP },
  mv_generation: { standing: true, token_allowed: true, cap: MV_CAPS.shot_video_successful_versions },
  image_generation: { standing: true, token_allowed: true, cap: IMAGE_WORK_CAP },
  generic: { standing: false, token_allowed: true, cap: null },
};
const PRODUCT_CAPS: Partial<Record<PaidDomain, number>> = { music_render: SONG_ROUND_RENDER_CAP, mv_generation: MV_CAPS.shot_video_successful_versions, image_generation: IMAGE_WORK_CAP };
const globalProductTarget = (target: string) => target.startsWith(SONG_PREFIX) || target.startsWith(MV_PREFIX);
const imagePipelines = new Set(['text-to-image','image-to-image','image-edit']);
export interface ResolvedPaidPolicy { source: "file" | "default"; policy_id: string; domains: Record<PaidDomain, PaidDomainPolicy>; failure_safety_stop: number; enforce_from: string | null }
export const PAID_POLICY_FILE = "paid-submission-policy.json";

export function resolvePaidPolicy(dataDir: string, options: { zeroPaidMode?: boolean; env?: NodeJS.ProcessEnv } = {}): ResolvedPaidPolicy {
  if (options.zeroPaidMode === true || isZeroPaidMode(options.env)) {
    const locked = Object.fromEntries((Object.keys(DEFAULT_DOMAINS) as PaidDomain[]).map(domain =>
      [domain, { mode: "enforce", standing: false, token_allowed: false, cap: 0 } as PaidDomainPolicy])) as Record<PaidDomain, PaidDomainPolicy>;
    return { source: "default", policy_id: "zero-paid-hard-enforce", failure_safety_stop: 1, enforce_from: null, domains: locked };
  }
  const file = join(dataDir, PAID_POLICY_FILE);
  const merged = (parsed: PaidSubmissionPolicy | null, id: string, source: "file" | "default"): ResolvedPaidPolicy => ({
    source, policy_id: id, failure_safety_stop: parsed?.failure_safety_stop ?? 3, enforce_from: parsed?.enforce_from ?? null,
    domains: Object.fromEntries((Object.keys(DEFAULT_DOMAINS) as PaidDomain[]).map(domain =>
      [domain, { mode: "audit", ...DEFAULT_DOMAINS[domain], ...(parsed?.domains[domain] ?? {}) } as PaidDomainPolicy])) as Record<PaidDomain, PaidDomainPolicy>,
  });
  if (!existsSync(file)) return merged(null, "default", "default");
  try {
    const raw = readFileSync(file, "utf8");
    return merged(PaidSubmissionPolicy.parse(JSON.parse(raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw)), `${PAID_POLICY_SCHEMA}:${sha256(raw).slice(0, 12)}`, "file");
  } catch (error) {
    // Fail closed: a damaged policy file must not silently turn a paid gate off (or on). Nothing has been submitted when this is thrown.
    throw new PlatformError("ADAPTER_UNAVAILABLE", `付费提交策略文件无效：${error instanceof Error ? error.message.slice(0, 200) : String(error)}`,
      `修正 ${PAID_POLICY_FILE}（schema ${PAID_POLICY_SCHEMA}）；本次没有提交任何付费任务。`, 503);
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Classification of a node: is it a paid RunningHub node, which domain and which cap target
// ---------------------------------------------------------------------------------------------------------------------------------------------
export interface PaidClassification {
  paid: boolean; expected_submissions: number; domain: PaidDomain; target_key: string; song_id: string | null;
  target_source: "paid_target" | "parent_song" | "node" | "image_project"; conflict: string | null;
  zero_paid_verified?: boolean;
}
type NodeLike = { id?: string; kind: string; params: Record<string, unknown>; [key: string]: unknown };

/**
 * Authoritative server-side zero-paid verification for local AVS offline nodes.
 * Never trusts a caller-supplied `paid: false` flag on its own: requires ALL of
 * `kind === "tool"`, whitelisted AVS tool ID, `local_processing`, `avs_local`,
 * explicit unpaid intent and verified workspace clips for AI and mixed renders.
 */
export function verifyLocalAvsZeroPaidNode(raw: NodeLike, nodeId: string = String(raw.id ?? ""), workspaceDir?: string): { ok: true } | { ok: false; reason: string } {
  const node = normalizedNode(raw, nodeId);
  const params = isRecord(node.params) ? node.params : {};
  const typeId = String(params.type_id ?? node.type_id ?? "");
  if (node.kind !== "tool" || !AVS_LOCAL_TOOL_IDS.has(typeId)) {
    return { ok: false, reason: `节点类型 ${node.kind}/${typeId || "(empty)"} 不是 AVS 本地离线工具` };
  }
  if (Object.keys(raw).some(key => !["id", "kind", "params", "title", "type_id", "ports"].includes(key)) ||
      raw.type_id !== undefined && raw.type_id !== typeId) {
    return { ok: false, reason: "AVS 路由参数必须由 params 唯一指定" };
  }
  const marker = findAvsPaidOrNonLocalMarker(params, typeId);
  if (marker !== null) {
    return { ok: false, reason: `检测到付费或非离线标识：${marker}` };
  }
  if (params.render_mode === "ai_video" || params.render_mode === "hybrid_composite") {
    if (!workspaceDir) return { ok: false, reason: "缺少服务端工作区" };
    const job = HybridRenderJobV1.parse(params.job);
    try {
      for (const asset of job.assets) {
        if (asset.kind !== "video") continue;
        const path = resolveInsideAvsWorkspace(workspaceDir, asset.relpath);
        if (!statSync(path).isFile()) return { ok: false, reason: "本地片段必须是普通文件" };
        const bytes = readFileSync(path);
        if (sha256Hex(bytes) !== asset.sha256 || !hasLocalMp4Video(bytes)) {
          return { ok: false, reason: "本地 MP4 视频文件或摘要不符" };
        }
      }
    } catch {
      return { ok: false, reason: "本地片段缺失或路径不安全" };
    }
  }
  let processingClass: string;
  let backend: string;
  try {
    processingClass = nodeProcessingClass(node as unknown as GraphNode);
    backend = nodeExecutionBackend(node as unknown as GraphNode);
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
  if (processingClass !== "local_processing") {
    return { ok: false, reason: `processing_class=${processingClass} 不是 local_processing` };
  }
  if (backend !== "avs_local") {
    return { ok: false, reason: `execution_backend=${backend} 不是 avs_local` };
  }
  return { ok: true };
}

/** Fail-closed gate invoked before launching an offline AVS CLI job (double check alongside graph submission). */
export function assertAvsZeroPaidAdmission(node: NodeLike, job?: unknown, workspaceDir?: string): void {
  const bound = job !== undefined && node.params.job === undefined ? { ...node, params: { ...node.params, job } } : node;
  const check = verifyLocalAvsZeroPaidNode(bound, undefined, workspaceDir);
  if (!check.ok) {
    throw new PlatformError("PAID_AUTHORIZATION_REQUIRED", `拒绝免付费执行 AVS 节点：${check.reason}`, "仅允许干净的 tool.avs.music_analyze / tool.avs.hybrid_render (paid===false) 无付费标识节点走零付费本地通道。", 403);
  }
  if (job !== undefined) {
    if (!isRecord(job) || job.render_mode !== node.params.render_mode || snapshotHash(bound.params.job) !== snapshotHash(job)) {
      throw new PlatformError("PAID_AUTHORIZATION_REQUIRED", "作业无效或与节点快照不一致", "零付费本地通道仅允许合法的 hybrid_render_job.v1 对象。", 403);
    }
    const jobMarker = findAvsPaidOrNonLocalMarker(job, "tool.avs.hybrid_render", "job");
    if (jobMarker !== null) {
      throw new PlatformError("PAID_AUTHORIZATION_REQUIRED", `拒绝免付费执行包含违禁标识或非白名单字段的作业：${jobMarker}`, "仅允许白名单模板和已核验的工作区视频片段。", 403);
    }
  }
}

function normalizedNode(node: NodeLike, nodeId: string): NodeLike {
  if (node.config === undefined) return node;
  try { return normalizeCanonicalGraphNode({ title: nodeId, ...node, id: nodeId } as unknown as GraphNode) as unknown as NodeLike; }
  catch { return node; }
}

/** A/C requires a trusted workspace to verify video bytes. `nodeId` is needed for plan snapshots, whose entries do not carry their id. */
export function classifyPaidNode(raw: NodeLike, nodeId: string = String(raw.id ?? ""), workspaceDir?: string): PaidClassification {
  const node = normalizedNode(raw, nodeId);
  const params = isRecord(node.params) ? node.params : {};
  const typeId = String(params.type_id ?? node.type_id ?? "");
  const backend = seedanceBackend(raw) ?? seedanceBackend(node);
  if (backend) {
    const mock = backend === "seedance_mock";
    return { paid: !mock, expected_submissions: mock ? 0 : 1, domain: "mv_generation", target_key: "seedance:" + nodeId,
      song_id: null, target_source: "node", zero_paid_verified: mock, conflict: mock ? null : "Seedance 远端提交已锁定" };
  }
  const avsCheck = verifyLocalAvsZeroPaidNode(raw, nodeId, workspaceDir);
  if (avsCheck.ok) {
    return { paid: false, expected_submissions: 0, domain: "generic", target_key: `node:${nodeId}`, song_id: null, target_source: "node", conflict: null, zero_paid_verified: true };
  }
  const jobRecord = isRecord(params.job) ? params.job : null;
  const paidFalseLike = (value: unknown): boolean =>
    value === false || value === 0 || (typeof value === "string" && value.trim().toLowerCase() === "false");
  const backendClaimsAvs = [raw.execution_backend, params.execution_backend, params.backend, params.preferred_backend, params.backend_id]
    .some(value => typeof value === "string" && value.trim().toLowerCase() === "avs_local");
  const claimsAvsOrFree = paidFalseLike(params.paid)
    || (jobRecord !== null && paidFalseLike(jobRecord.paid))
    || backendClaimsAvs
    || AVS_LOCAL_TOOL_IDS.has(typeId)
    || params.render_mode !== undefined
    || (jobRecord !== null && jobRecord.render_mode !== undefined);
  let paid = false, count = 0;
  try {
    const prepared = prepareNodeExecution(node as unknown as GraphNode);
    paid = prepared.execution_backend === "runninghub" && prepared.processing_class === "model_task";
    count = paid ? prepared.expected_run_count : 0;
  } catch {
    if (claimsAvsOrFree) { paid = true; count = 1; }
  }
  let target: PaidTarget | null = null, conflict: string | null = null;
  if (claimsAvsOrFree) {
    // Fail-closed: never accept a spoofed `paid: false`, `avs_local`, or non-code_motion AVS claim on an ineligible node.
    paid = true;
    count = Math.max(1, count);
    conflict = `零付费或 AVS 离线声明未通过服务端权威校验：${avsCheck.reason}`;
  }
  if (params.paid_target !== undefined) {
    const parsed = PaidTarget.safeParse(params.paid_target);
    if (parsed.success) target = parsed.data; else conflict = "params.paid_target 不合法（需要 {song_id, shot_id?, stage?: video|keyframe|upscale, attempt?}）";
  }
  const v169 = params.normal_yue2_cloud_v169_binding_id !== undefined;
  const native = params.native_comfy_yue2_binding_id !== undefined || params.instrumental_yue2_binding_id !== undefined
    || ['music_plan', 'music_instrumental'].includes(String((params.runninghub_inline_graph_ref as { kind?: string } | undefined)?.kind)) || Object.values(libraryPins).some(pin => Boolean(pin.cloud) && pin.cloud === params.runninghub_workflow_id);
  if ((v169 || native) && target?.shot_id) conflict = '音乐渲染不能伪装为 MV 镜头目标';
  const parent = typeof params.normal_yue2_parent_song_id === "string" && params.normal_yue2_parent_song_id ? params.normal_yue2_parent_song_id : null;
  if (target?.shot_id !== undefined) {
    return { paid, expected_submissions: count, conflict, domain: "mv_generation", target_key: mvPaidTargetKey({ song_id: target.song_id, shot_id: target.shot_id, stage: target.stage }), song_id: target.song_id, target_source: "paid_target" };
  }
  const song = target?.song_id ?? (v169 ? parent : null);
  if (target?.song_id && parent && target.song_id !== parent) conflict = "params.paid_target.song_id 与改编父歌曲 normal_yue2_parent_song_id 不一致";
  if (song) return { paid, expected_submissions: count, conflict, domain: "music_render", target_key: `${SONG_PREFIX}${song}`, song_id: song, target_source: target?.song_id ? "paid_target" : "parent_song" };
  // A music render without a song identity would escape the per-song cap: refuse it instead of filing it under a per-node target.
  if ((v169 || native) && !conflict) conflict = "音乐渲染节点缺少 params.paid_target.song_id（改编节点可由 normal_yue2_parent_song_id 推出）";
  // Only nodes that are neither a music render nor an MV shot can be filed under the image or video-final targets, so those markers can never dodge a song or MV cap.
  if (!v169 && !native && !conflict) {
    // An image workbench candidate names its work (`params.paid_image_project`): every image of the work shares one target and the 12-image cap.
    if (typeof params.paid_image_project === "string" && params.paid_image_project)
      return { paid, expected_submissions: count, conflict: null, domain: "image_generation", target_key: imagePaidTargetKey(params.paid_image_project), song_id: null, target_source: "image_project" };
    // A standalone video final (the extra paid step after the user approved a sample) is counted on its own target, apart from every sample.
    const finalShot = isRecord(params.paid_video_target) && params.paid_video_target.stage === "final" && typeof params.paid_video_target.shot_id === "string" ? params.paid_video_target.shot_id : "";
    if (finalShot) return { paid, expected_submissions: count, conflict: null, domain: "generic", target_key: videoFinalTargetKey(finalShot), song_id: null, target_source: "paid_target" };
  }
  return { paid, expected_submissions: count, conflict, domain: "generic", target_key: `node:${nodeId}`, song_id: null, target_source: "node" };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Ledger reads
// ---------------------------------------------------------------------------------------------------------------------------------------------
type Outcome = PaidSubmissionRecord["outcome"];
type AuthRow = { authorization_id: string; project_id: string; idempotency_key: string; request_hash: string; domain: LedgerDomain; target_key: string; scope_key: string; node_id: string;
  request_digest: string; source: PaidAuthorization["source"]; source_ref_json: string; max_submissions: number; state: "active" | "revoked"; revoked_at: string | null; revoke_reason: string | null; created_at: string };
type SubRow = { submission_id: string; node_run_id: string | null; project_id: string | null; domain: LedgerDomain; target_key: string; authorization_id: string | null; source: PaidSubmissionSource;
  cap_policy_id: string | null; cap_limit: number | null; cap_used_before: number | null; mode: "audit" | "enforce"; decision: "allowed" | "would_deny"; deny_reason: PaidDenyReason | null;
  charge_state: "counted" | "released_no_provider_task"; created_at: string; run_status: string | null; prov_state: string | null; prov_task: string | null; attempt_status: string | null; task_status: string | null;
  attempt_snapshot: string | null; workitem_status:string|null; attempt_error_code:string|null; attempt_error_message:string|null; task_error_code:string|null; task_error_message:string|null };
// Keep the exact identity check; byte slicing preserves legacy IDs containing NUL.
const SUB_SELECT = `SELECT s.*, r.status AS run_status, p.state AS prov_state, COALESCE(p.external_task_id,CASE WHEN json_valid(a.resolution_snapshot_json) THEN json_extract(a.resolution_snapshot_json,'$.external_task_id') END) AS prov_task, a.status AS attempt_status, t.status AS task_status,
  a.resolution_snapshot_json AS attempt_snapshot,w.status AS workitem_status,a.error_code AS attempt_error_code,a.error_message AS attempt_error_message,t.error_code AS task_error_code,t.error_message AS task_error_message
  FROM paid_submissions s LEFT JOIN graph_node_runs r ON r.node_run_id=s.node_run_id LEFT JOIN graph_provider_tasks p ON p.node_run_id=s.node_run_id
  LEFT JOIN attempts a ON a.attempt_id=CAST(substr(CAST(s.submission_id AS BLOB),9) AS TEXT) AND s.submission_id = 'attempt:' || a.attempt_id LEFT JOIN workitems w ON w.workitem_id=a.workitem_id LEFT JOIN tasks t ON t.task_handle=CAST(substr(CAST(s.submission_id AS BLOB),6) AS TEXT) AND s.submission_id = 'task:' || t.task_handle`;

/**
 * Paid creates this process is sending right now: the receipt is open and RunningHub has not answered createTask yet. Such a row holds a slot
 * (in flight), it is not an unresolved outcome. A restart empties the set, so a row a restart cut while `submitting` without a task id stays
 * unresolved (pending) and blocks the target until it is reconciled.
 */
const LIVE_CREATES = new Set<string>();
export function holdLiveCreate(nodeRunId: string): () => void {
  LIVE_CREATES.add(nodeRunId);
  return () => { LIVE_CREATES.delete(nodeRunId); };
}

function outcomeOf(row: SubRow): Outcome {
  if (row.charge_state === "released_no_provider_task") return "released";
  if (row.node_run_id) {
    const state = row.prov_state;
    if (!state) return LIVE_CREATES.has(row.node_run_id) ? "in_flight" : "pending";
    if (state === "succeeded" && row.run_status === "succeeded") return "success";
    // The provider finished but the node run ended without a usable output (ingest/validation failed): not a version, so it is a failure, never a held slot.
    if (state === "succeeded" && (row.run_status === "failed" || row.run_status === "canceled")) return "failed";
    if (state === "canceled") return "canceled";
    if (state === "failed") return "failed";
    if (state === "unknown") return row.prov_task ? "unknown" : "pending";
    if (state === "submitting") return row.prov_task || LIVE_CREATES.has(row.node_run_id) ? "in_flight" : "pending";
    return "in_flight"; // submitted, or succeeded at the provider with the node run not (yet) succeeded: it still holds its slot
  }
  const status = row.attempt_status ?? row.task_status;
  if (status === "succeeded") return "success";
  if ((row.attempt_error_code ?? row.task_error_code)==='PAID_SAFETY_STOP' && (row.attempt_error_message ?? row.task_error_message ?? '').startsWith('[RUNNINGHUB_SUBMISSION_UNKNOWN]')) return 'unknown';
  if(row.attempt_snapshot){
    let snapshot:unknown;try{snapshot=JSON.parse(row.attempt_snapshot);}catch{return 'pending';}
    if(!isRecord(snapshot))return 'pending';
    const state=snapshot.runninghub_submit_state;
    if(state==='unknown'||(['submitting','submitted','succeeded'].includes(String(state))&&['unknown','reconciling'].includes(row.workitem_status??'')))return 'unknown';
    if(state==='submitting')return LIVE_CREATES.has(row.submission_id) ? 'in_flight' : 'pending';
  }
  if (status === "failed") return "failed";
  if (status === "canceled") return "canceled";
  if (status === "unknown") return "unknown";
  return "in_flight";
}
interface TargetStats { used: number; in_flight: number; pending: number; failure_streak: number; overrides: number; reserved: number; unknown?: number }

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Messages and errors
// ---------------------------------------------------------------------------------------------------------------------------------------------
const REASON_TEXT: Record<PaidDenyReason, { message: string; fix: string }> = {
  authorization_required: { message: "付费提交缺少有效授权", fix: "先 acp paid quote 取得报价，再带 --confirm 提交（graph job-submit）；制作计划审核需带 paid_authorization。" },
  authorization_exhausted: { message: "该授权的提交次数已用完", fix: "用新的幂等键重新取得授权；失败重试用 retry_of。" },
  authorization_mismatch: { message: "授权与节点、目标或领域策略不符", fix: "核对 acp paid quote 的 domain/target_key，并按该领域策略选择常设授权或确认码。" },
  cap_exceeded: { message: "该目标的成功产出次数已用满（含在途任务）", fix: "取已有版本中最佳的一版；歌曲和 MV 只有用户在页面不认可才开新轮，图片须另建作品，不能增加本轮次数。" },
  failure_safety_stop: { message: "该目标连续付费失败或结果未知，已触发失败安全阀", fix: "人工检查基础设施并先对账，不自动重提。" },
  pending_unresolved: { message: "该目标存在未决的付费提交（提交中或结果未知）", fix: "先对账原提交（acp graph reconcile-cloud / 查 RunningHub 任务列表），不要重复提交。" },
  sync_run_forbidden: { message: "付费同步提交缺少可核验的图任务授权或作品身份", fix: "改用项目工作区或 acp graph job-submit；金额策略要求授权时先 acp paid quote。" },
  sop_budget_reservation_missing: { message: "SOP 付费子任务没有对应的预算预留", fix: "按 SOP 流程先完成 RunningHub 预算预留。" },
  target_mismatch: { message: "节点的付费目标无效或与授权不符", fix: "节点需带合法的 params.paid_target（music: {song_id}；MV: {song_id, shot_id, stage}）。" },
};
function denialFor(reason: PaidDenyReason, detail: string, domain?: PaidDomain): PlatformError {
  // The image work cap is a hard limit with its own code and wording (docs/product-spec.md 4.1): it names the budget the user can act on.
  if (reason === "cap_exceeded" && domain === "image_generation") return new PlatformError("IMAGE_WORK_CAP", `本作品图片已达上限 ${IMAGE_WORK_CAP} 张 ${detail}`.trim(), IMAGE_WORK_CAP_FIX, 409);
  const code = reason === "cap_exceeded" ? "PAID_CAP_EXCEEDED" : reason === "failure_safety_stop" || reason === "pending_unresolved" ? "PAID_SAFETY_STOP" : "PAID_AUTHORIZATION_REQUIRED";
  return new PlatformError(code, `${REASON_TEXT[reason].message} [${reason}] ${detail}`.trim(), REASON_TEXT[reason].fix, 409);
}
const conflict = (message: string, fix: string): never => { throw new PlatformError("GRAPH_CONFLICT", message, fix, 409); };

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Gate
// ---------------------------------------------------------------------------------------------------------------------------------------------
export interface PaidAdmissionContext {
  project_id: string; node: NodeLike; node_run_id: string;
  /** Set only by server request handling. Never sourced from node parameters. */
  headers?: Readonly<Record<string, unknown>>;
}
interface SeedancePolicy {
  enabled: boolean;
  humanToken: string | null;
  /** Server budget snapshot in integer minor units. No client estimates or API keys. */
  costPerShot: number; spent: number; budget: number;
  usedShots: number; maxShots: number;
}
export const seedanceRunId = (projectId: string, key: string) => "mock_" + snapshotHash([projectId, key]);
export interface PaidLegacyContext { project_id: string | null; submission_id: string; pipeline?: string; /** workitem idempotency key; `graph_<node_run_id>` marks a graph-originated work item */ idempotency_key?: string | null }
export interface PaidDecision {
  mode: PaidMode; domain: PaidDomain; target_key: string; source: PaidSubmissionSource; authorization_id: string | null; decision: "allowed" | "would_deny";
  deny_reason: PaidDenyReason | null; deny_detail: string | null; cap_limit: number | null; cap_used_before: number | null; policy_id: string; recorded: boolean;
}
export interface PaidRunSnapshot { graph_revision: number; node_hash: string; input_material_ids: Record<string, string>; expected_run_count: number }
/** What `authorizeForAutopilotGrant` needs of the autopilot's grants (features/autopilot/grants.ts satisfies it; execution/ does not import features/). */
export interface AutopilotKeyframeGrants {
  grantFor(projectId: string): { production_id: string; grant: { grant_id: string; estimate_digest: string } } | null;
  admit(projectId: string, kind: "keyframe", spendKey: string): { admitted: true; grant_id: string } | { admitted: false; code: string; message: string };
}
/** `hard`: product identity, count or unresolved-result guard, independent of money policy. */
type Resolution = { decision: PaidDecision; enforce: boolean; hard: boolean };

export class PaidSubmissionGate {
  private ledgerChecked = false;
  constructor(private readonly store: Store, private readonly options: { dataDir: string; workspaceDir?: string; seedance?: SeedancePolicy; zeroPaidMode?: boolean; env?: NodeJS.ProcessEnv }) {}
  private get db() { return this.store.db; }
  private zeroPaidActive(): boolean { return this.options.zeroPaidMode === true || isZeroPaidMode(this.options.env); }
  private assertZeroPaidBlockedIfPaid(info: PaidClassification, context: string): void {
    if (this.zeroPaidActive() && info.paid && !info.zero_paid_verified) {
      throw new PlatformError("PAID_AUTHORIZATION_REQUIRED", `零付费硬隔离已开启，强制全域 enforce 并禁止所有付费提交 [${context}]（${info.domain}/${info.target_key}）`, "零付费模式关闭 standing、token_allowed 与 audit 放行，仅允许服务端核验通过的本地零付费节点。", 403);
    }
  }

  /** Reads can report an unavailable ledger; paid admissions must call requireReady. */
  ready(): boolean {
    if (this.ledgerChecked) return true;
    const names = new Set((this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('paid_submissions','paid_submission_authorizations','paid_cap_overrides','graph_jobs','graph_provider_tasks')").all() as { name: string }[]).map(row => row.name));
    this.ledgerChecked = names.size === 5;
    return this.ledgerChecked;
  }
  private requireReady(): void {
    if (!this.ready()) throw new PlatformError('ADAPTER_UNAVAILABLE', '付费提交账本尚未迁移，不能安全核验成功次数或未知任务', '完成版本化迁移并用 ACP_SCHEMA_MODE=versioned 启动；原任务仍可查询和恢复，禁止新建云端任务。', 503);
  }
  policy(): ResolvedPaidPolicy { return resolvePaidPolicy(this.options.dataDir, { zeroPaidMode: this.options.zeroPaidMode, env: this.options.env }); }
  policyView(): PaidSubmissionPolicyView {
    const policy = this.policy();
    return { schema: PAID_POLICY_SCHEMA, source: policy.source, domains: policy.domains, failure_safety_stop: policy.failure_safety_stop, enforce_from: policy.enforce_from };
  }
  private tx<T>(work: () => T): T { return this.db.isTransaction ? work() : this.store.transaction(work); }
  /** Agent-editable labels cannot change the identity already frozen in this Runtime's product records. */
  private classify(projectId: string | null, raw: NodeLike, nodeId = String(raw.id ?? '')): PaidClassification {
    const node = normalizedNode(raw,nodeId), info = classifyPaidNode(raw,nodeId,this.options.workspaceDir), params = node.params;
    if (!info.paid) return info;
    let serverIo:unknown;
    if(projectId&&typeof params.workflow_id==='string'&&Number.isInteger(params.workflow_revision)){
      const row=this.db.prepare('SELECT io_schema_json FROM workflow_documents WHERE project_id=? AND workflow_id=? AND revision=? UNION ALL SELECT io_schema_json FROM workflow_document_revisions WHERE project_id=? AND workflow_id=? AND revision=? LIMIT 1').get(projectId,params.workflow_id,Number(params.workflow_revision),projectId,params.workflow_id,Number(params.workflow_revision)) as {io_schema_json:string}|undefined;
      if(row)try{serverIo=JSON.parse(row.io_schema_json);}catch{info.conflict='服务器固定工作流接口损坏，不能回退为通用付费目标';}
    }
    const fixedIo=isRecord(serverIo)?serverIo:params.io_schema;
    const io = isRecord(fixedIo) && Array.isArray(fixedIo.outputs) ? fixedIo.outputs : [];
    const hasOutput = (type: string) => io.some(p=>isRecord(p)&&p.type===type) || Array.isArray(node.ports)&&node.ports.some(p=>isRecord(p)&&p.kind===type&&p.direction==='out');
    if (!info.conflict && info.domain === 'generic' && (hasOutput('material.image') || imagePipelines.has(String(node.pipeline_id ?? params.pipeline_id)))) {
      info.domain='image_generation';info.target_key=imagePaidTargetKey(projectId??'');info.target_source='image_project';
    }
    if (this.has('mv_storyboards') && projectId && (hasOutput('material.video') || isRecord(params.singing_execution))) {
      const bound = this.db.prepare("SELECT 1 FROM mv_storyboards WHERE json_extract(summary_json,'$.mv_project_id')=? LIMIT 1").get(projectId);
      if (bound && info.domain !== 'mv_generation') info.conflict='此项目已属于服务器冻结的 MV 分镜，不能删除或替换镜头付费目标';
    }
    if (info.domain === 'mv_generation' && info.song_id && this.has('mv_storyboards')) {
      const paidShot=info.target_key.slice(MV_PREFIX.length).split(':')[1]??'', scoped=shotOfMvPaidShotId(paidShot);
      if (scoped.aspect === null) { info.conflict='新 MV 生成须使用服务器分镜的画幅与镜头 ID，历史原任务只可恢复'; return info; }
      const row=this.db.prepare('SELECT summary_json FROM mv_storyboards WHERE song_id=? AND aspect=? ORDER BY created_at DESC,rowid DESC LIMIT 1').get(info.song_id,scoped.aspect) as {summary_json:string}|undefined;
      if (row) {
        const delegated = projectId !== null && !info.conflict && hasDelegatedMVAuthorization(this.store, this.options.dataDir, projectId, node as unknown as GraphNode, info.target_key);
        const summary=JSON.parse(row.summary_json), shot=Array.isArray(summary.shots)?summary.shots.find((s:Record<string,unknown>)=>s.id===scoped.shot_id):null;
        if (!delegated && (summary.mv_project_id!==projectId || !shot)) info.conflict='MV 付费目标与服务器最新分镜的项目、画幅或镜头不一致';
        const execution=params.singing_execution, audio=params.singing_source_window;
        // The PCM gate verifies the bound final subframe; one native group is internal padding, never extra delivery.
        const tailPadding=shot && shot===summary.shots.at(-1) && isRecord(execution) && isRecord(audio)
          && (typeof audio.material_id==='string' && typeof audio.sha256==='string' && /^[a-f0-9]{64}$/.test(audio.sha256)
            || audio.parent_song_id===info.song_id && typeof audio.parent_material_id==='string')
          && execution.workflow_id==='h3_singing_single' && execution.context_frames===0
          && execution.delivery_frames===shot.sampling_frames && execution.sampling_frames===shot.sampling_frames+17 && (Number(execution.sampling_frames)-5)%17===0;
        if (!delegated && shot && isRecord(execution) && (typeof execution.source_start_frame!=='number'||typeof execution.source_end_frame!=='number'
          || execution.source_start_frame>shot.start_frame || execution.source_end_frame<shot.end_frame
          || execution.source_end_frame-execution.source_start_frame!==shot.sampling_frames || execution.sampling_frames!==shot.sampling_frames&&!tailPadding)) info.conflict='MV 节点真实生成区间不属于声明的分镜镜头';
        const target=isRecord(params.paid_target)?params.paid_target:undefined, stage=isRecord(params.video_generation_stage)?params.video_generation_stage.stage:undefined;
        if ((stage==='final') !== (target?.stage==='final')) info.conflict='MV 成片与样片付费阶段不一致';
        if ((stage==='sample'||(stage===undefined&&(isRecord(execution)||hasOutput('material.video')))) && target?.stage!==undefined && target.stage!=='video') info.conflict='MV 样片生成不能改为关键帧或放大目标绕过镜头次数';
        const source=params.singing_source_window;
        if (isRecord(source) && source.parent_song_id!==undefined && source.parent_song_id!==info.song_id) info.conflict='MV 原曲来源与付费歌曲不一致';
      }
    }
    return info;
  }
  /** The song of a music/MV target must be a real song (music: of this project), so a cap cannot be dodged by naming a made-up one. */
  private targetConflict(projectId: string | null, info: PaidClassification): string | null {
    if (info.conflict) return info.conflict;
    // An image candidate can only name its own work, so the cap of another work cannot be borrowed or dodged by a made-up project id.
    if (info.domain === "image_generation") return projectId===null ? '图片生成必须归属明确的作品项目' : info.target_key !== imagePaidTargetKey(projectId) ? `params.paid_image_project 必须是本项目 ${projectId}` : null;
    if (info.song_id === null || info.domain === "generic") return null;
    const song = this.db.prepare("SELECT project_id FROM songs WHERE song_id=?").get(info.song_id) as { project_id: string } | undefined;
    if (!song) return `歌曲 ${info.song_id} 不存在`;
    if (info.domain === "music_render" && projectId !== null && song.project_id !== projectId) return `歌曲 ${info.song_id} 不属于本项目`;
    return null;
  }
  private has(table: string): boolean { return Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)); }

  // ---- reads ------------------------------------------------------------------------------------------------------------------------------
  private targetRows(projectId: string | null, targetKey: string): SubRow[] {
    if (globalProductTarget(targetKey)) return this.db.prepare(`${SUB_SELECT} WHERE s.target_key=? ORDER BY s.rowid DESC`).all(targetKey) as SubRow[];
    return (projectId === null ? this.db.prepare(`${SUB_SELECT} WHERE s.project_id IS NULL AND s.target_key=? ORDER BY s.rowid DESC`).all(targetKey)
      : this.db.prepare(`${SUB_SELECT} WHERE s.project_id=? AND s.target_key=? ORDER BY s.rowid DESC`).all(projectId, targetKey)) as SubRow[];
  }
  /**
   * A page 不认可 or verified conversation regeneration starts a new render budget for that song: successes created
   * before the latest decision no longer use a slot. In-flight work, pending submissions and the failure streak are not reset by it.
   */
  private budgetEpoch(targetKey: string): string | null {
    if (targetKey.startsWith(MV_PREFIX)) return this.mvBudgetEpoch(targetKey);
    if (!targetKey.startsWith(SONG_PREFIX) || !this.has("song_human_acceptances")) return null;
    const songId = targetKey.slice(SONG_PREFIX.length);
    const row = this.db.prepare(`SELECT MAX(created_at) AS at FROM (
      SELECT created_at FROM song_human_acceptances WHERE song_id=? AND decision='reject'
      UNION ALL SELECT created_at FROM song_events WHERE song_id=? AND kind='regeneration_requested'
    )`).get(songId, songId) as { at: string | null };
    return row.at;
  }
  /**
   * An MV shot's budget (docs/product-spec.md 3.7): a user's 不认可 that NAMES the shot (on the sample MV or on the finished MV) gives that shot a fresh budget of
   * successful versions; shots the user did not name keep what they used. Target `mv:<song>:<aspect tag>.<shot>[:stage]` (legacy `mv:<song>:<shot>` matches any aspect).
   * Failures and in-flight work are not reset by it, the same as a song's 不认可.
   */
  private mvBudgetEpoch(targetKey: string): string | null {
    const [songId, paidShot] = targetKey.slice(MV_PREFIX.length).split(":");
    if (!songId || !paidShot) return null;
    const scoped = shotOfMvPaidShotId(paidShot), latest: string[] = [];
    const aspectClause = scoped.aspect === null ? "" : " AND c.aspect=?", args = [songId, ...(scoped.aspect === null ? [] : [scoped.aspect]), scoped.shot_id];
    if (this.has("song_mv_reject_details")) {
      const row = this.db.prepare(`SELECT MAX(c.created_at) AS at FROM song_mv_confirmations c JOIN song_mv_reject_details d ON d.confirmation_id=c.confirmation_id
        WHERE c.song_id=? AND c.decision='reject'${aspectClause} AND EXISTS (SELECT 1 FROM json_each(d.rejected_shots_json) WHERE value=?)`).get(...args) as { at: string | null };
      if (row.at) latest.push(row.at);
    }
    if (this.has("mv_sample_confirmations")) {
      const row = this.db.prepare(`SELECT MAX(c.created_at) AS at FROM mv_sample_confirmations c WHERE c.song_id=? AND c.decision='reject'${aspectClause}
        AND EXISTS (SELECT 1 FROM json_each(c.rejected_shots_json) WHERE value=?)`).get(...args) as { at: string | null };
      if (row.at) latest.push(row.at);
    }
    return latest.length ? latest.sort().at(-1)! : null;
  }
  /** Submissions a recorded release (paid_stop_releases, migration 0052) took out of the safety stop of this target. Nothing else about them changes. */
  private releaseCleared(projectId: string | null, targetKey: string): Set<string> {
    const cleared = new Set<string>();
    if (projectId === null || !this.has("paid_stop_releases")) return cleared;
    for (const row of this.db.prepare("SELECT cleared_json FROM paid_stop_releases WHERE (? OR project_id=?) AND target_key=?").all(Number(globalProductTarget(targetKey)),projectId, targetKey) as { cleared_json: string }[])
      for (const id of JSON.parse(row.cleared_json) as string[]) cleared.add(id);
    return cleared;
  }
  private stats(projectId: string | null, targetKey: string, excludeRunId?: string): TargetStats {
    const rows = this.targetRows(projectId, targetKey).filter(row => !excludeRunId || row.node_run_id !== excludeRunId);
    const epoch = this.budgetEpoch(targetKey), cleared = this.releaseCleared(projectId, targetKey);
    let used = 0, inFlight = 0, pending = 0, streak = 0, streakOpen = true, unknown = 0;
    for (const row of rows) {
      const outcome = outcomeOf(row);
      if (outcome === "success") {
        // A paid score-planning step is audited and billed, but the three-version cap counts generated audio, not its prerequisite score.
        const planning = row.node_run_id && this.db.prepare(`SELECT 1 FROM graph_provider_tasks p JOIN graph_node_runs r ON r.node_run_id=p.node_run_id
          WHERE p.node_run_id=? AND p.state='succeeded' AND r.status='succeeded' AND json_valid(p.receipt_json)
          AND json_extract(p.receipt_json,'$.inline_graph_ref.kind')='music_plan' AND json_extract(p.receipt_json,'$.provider_prompt_sha256')=?`)
          .get(row.node_run_id, createHash('sha256').update(JSON.stringify(instrumentalGraph('music_plan'))).digest('hex'));
        if (!planning && (epoch === null || row.created_at >= epoch)) used++;
        streakOpen = false;
      }
      else if (outcome === "in_flight") inFlight++;
      // A recorded release (paid_stop_releases) cleared this failed, unknown or pending submission from the safety stop; it never counted as used.
      else if (cleared.has(row.submission_id)) continue;
      else if (outcome === "pending") { pending++; if (streakOpen) streak++; }
      else if ((outcome === "failed" || outcome === "unknown") && streakOpen) streak++;
      if (outcome === "unknown" && !cleared.has(row.submission_id)) unknown++;
    }
    const overrides = projectId === null ? 0 : Number((this.db.prepare("SELECT COALESCE(SUM(extra_submissions),0) AS n FROM paid_cap_overrides WHERE project_id=? AND target_key=?").get(projectId, targetKey) as { n: number }).n);
    const active = projectId === null ? [] : this.db.prepare("SELECT authorization_id,max_submissions,created_at FROM paid_submission_authorizations WHERE (? OR project_id=?) AND target_key=? AND state='active'").all(Number(globalProductTarget(targetKey)),projectId, targetKey) as { authorization_id: string; max_submissions: number;created_at:string }[];
    let reserved = 0;
    for (const auth of active) {
      if(epoch!==null&&auth.created_at<epoch)continue;
      const consumed = Number((this.db.prepare("SELECT COUNT(*) AS n FROM paid_submissions WHERE authorization_id=? AND charge_state='counted'").get(auth.authorization_id) as { n: number }).n);
      reserved += Math.max(0, auth.max_submissions - consumed);
    }
    return { used, in_flight: inFlight, pending, failure_streak: streak, overrides, reserved, unknown };
  }
  private capView(policy: ResolvedPaidPolicy, domain: PaidDomain, stats: TargetStats): PaidCapView {
    const limit = PRODUCT_CAPS[domain] ?? policy.domains[domain].cap, overrides = PRODUCT_CAPS[domain] === undefined ? stats.overrides : 0;
    return { limit, used: stats.used, in_flight: stats.in_flight, pending: stats.pending, failure_streak: stats.failure_streak, failure_safety_stop: policy.failure_safety_stop,
      overrides, reserved: stats.reserved, remaining: limit === null ? null : Math.max(0, limit + overrides - stats.used - stats.in_flight - stats.pending - (stats.unknown ?? 0) - stats.reserved) };
  }
  private authorizationOf(projectId: string, idempotencyKey: string): AuthRow | undefined {
    return this.db.prepare("SELECT * FROM paid_submission_authorizations WHERE project_id=? AND idempotency_key=?").get(projectId, idempotencyKey) as AuthRow | undefined;
  }
  private consumed(authorizationId: string, exceptRunId?: string): number {
    return Number((this.db.prepare("SELECT COUNT(*) AS n FROM paid_submissions WHERE authorization_id=? AND charge_state='counted' AND (? IS NULL OR node_run_id IS NOT ?)").get(authorizationId, exceptRunId ?? null, exceptRunId ?? null) as { n: number }).n);
  }
  private reservationBalance(auth:AuthRow,exceptRunId?:string):number {
    const epoch=this.budgetEpoch(auth.target_key);
    return epoch!==null&&auth.created_at<epoch?0:Math.max(0,auth.max_submissions-this.consumed(auth.authorization_id,exceptRunId));
  }
  private jobOf(runId: string): { job_id: string; project_id: string; idempotency_key: string; created_at: string } | undefined {
    return this.db.prepare("SELECT job_id,project_id,idempotency_key,created_at FROM graph_jobs j WHERE EXISTS(SELECT 1 FROM json_each(j.run_ids_json) WHERE value=?)").get(runId) as
      { job_id: string; project_id: string; idempotency_key: string; created_at: string } | undefined;
  }

  /** Product caps cannot be raised by a money policy or a historical cap override. */
  private capDenial(policy: ResolvedPaidPolicy, domain: PaidDomain, stats: TargetStats, extra = 1): { reason: PaidDenyReason; detail: string } | null {
    const cap = PRODUCT_CAPS[domain] ?? policy.domains[domain].cap, overrides = PRODUCT_CAPS[domain] === undefined ? stats.overrides : 0;
    // A hard cap holds a slot for every submission that may still have made an image: in flight, pending (being created, no task id yet) and unknown.
    const open = stats.pending + (stats.unknown ?? 0);
    if (cap !== null && stats.used + stats.in_flight + open + stats.reserved + extra > cap + overrides)
      return { reason: "cap_exceeded", detail: `上限 ${cap}${overrides ? `+${overrides}` : ""}，已成功 ${stats.used}，在途 ${stats.in_flight}，结果未定 ${open}，已预留 ${stats.reserved}，本次 ${extra}` };
    return null;
  }
  private productDenial(policy: ResolvedPaidPolicy, domain: PaidDomain, stats: TargetStats, extra = 1): {reason:PaidDenyReason;detail:string}|null {
    if (PRODUCT_CAPS[domain] === undefined) return null;
    const unknown = stats.pending + (stats.unknown ?? 0);
    if (unknown) return {reason:'pending_unresolved',detail:`原目标还有 ${unknown} 个提交结果未知，先观察或对账原任务`};
    return this.capDenial(policy,domain,stats,extra);
  }
  /** Deny reasons that depend only on the target's history and the cap (never on the authorization). First match wins. */
  private historyDenial(policy: ResolvedPaidPolicy, domain: PaidDomain, stats: TargetStats, extra = 1): { reason: PaidDenyReason; detail: string } | null {
    if (stats.pending > 0) return { reason: "pending_unresolved", detail: `未决提交 ${stats.pending} 个` };
    if (stats.failure_streak >= policy.failure_safety_stop) return { reason: "failure_safety_stop", detail: `连续 ${stats.failure_streak} 次失败或结果未知（阈值 ${policy.failure_safety_stop}）` };
    const cap = policy.domains[domain].cap;
    if (cap !== null && stats.used + stats.in_flight + stats.reserved + extra > cap + stats.overrides)
      return { reason: "cap_exceeded", detail: `上限 ${cap}${stats.overrides ? `+${stats.overrides}` : ""}，已成功 ${stats.used}，在途 ${stats.in_flight}，已预留 ${stats.reserved}，本次 ${extra}` };
    return null;
  }

  // ---- admission --------------------------------------------------------------------------------------------------------------------------
  private resolve(input: { project_id: string | null; node_id: string; node_run_id: string | null; info: PaidClassification; legacy?: boolean }): Resolution | null {
    const policy = this.policy(), { info } = input, domainPolicy = policy.domains[info.domain];
    if (domainPolicy.mode === "off" && PRODUCT_CAPS[info.domain] === undefined && !info.conflict) return null;
    const enforce = domainPolicy.mode === "enforce", runId = input.node_run_id;
    let source: PaidSubmissionSource = "none", authorizationId: string | null = null, deny: { reason: PaidDenyReason; detail: string } | null = null, checkHistory = true, ownBalance = 0;
    const sop = runId && this.has("drama_sop_cloud_tasks")
      ? this.db.prepare("SELECT project_id FROM drama_sop_cloud_tasks WHERE child_run_id=?").get(runId) as { project_id: string } | undefined : undefined;
    const job = runId ? this.jobOf(runId) : undefined;
    if (sop) {
      // SOP children keep the SOP budget ledger as their only limit: the gate checks that the reservation exists and records the source.
      source = "sop_consent"; checkHistory = false;
      const reserved = this.has("drama_sop_rh_budget_reservations") && this.db.prepare("SELECT 1 FROM drama_sop_rh_budget_reservations WHERE child_run_id=? AND project_id=?").get(runId, sop.project_id);
      if (!reserved) deny = { reason: "sop_budget_reservation_missing", detail: `子任务 ${runId}` };
    } else if (job?.idempotency_key.startsWith("sop:")) {
      source = "sop_consent"; checkHistory = false;
    } else if (!job) {
      deny = { reason: "sync_run_forbidden", detail: input.legacy ? "遗留 /submit、/workitems 路径" : "没有图任务（同步 /run）" };
    } else {
      const auth = input.project_id === null ? undefined : this.authorizationOf(input.project_id, job.idempotency_key);
      if (!auth || auth.state !== "active") {
        if (policy.enforce_from && job.created_at < policy.enforce_from) { source = "grandfathered"; checkHistory = false; }
        else deny = { reason: "authorization_required", detail: auth ? "原授权已撤销" : `图任务 ${job.idempotency_key} 没有授权` };
      } else if (auth.node_id !== input.node_id || auth.domain !== ledgerDomain(info.domain) || auth.target_key !== info.target_key) {
        deny = { reason: "authorization_mismatch", detail: `授权 ${auth.authorization_id} 属于 ${domainFromLedger(auth.domain, auth.target_key)}/${auth.target_key}/${auth.node_id}，当前为 ${info.domain}/${info.target_key}/${input.node_id}` };
      } else if (this.consumed(auth.authorization_id, runId ?? undefined) >= auth.max_submissions) {
        deny = { reason: "authorization_exhausted", detail: `授权 ${auth.authorization_id} 已提交 ${auth.max_submissions} 次` };
      } else { source = "authorization"; authorizationId = auth.authorization_id; ownBalance = this.reservationBalance(auth,runId??undefined); }
    }
    let capUsed: number | null = null, hard = false;
    // SOP children are governed by their own budget ledger (drama_sop_rh_budget_reservations), not the standalone 12-image workspace cap.
    const applyProductCap = PRODUCT_CAPS[info.domain] !== undefined && source !== "sop_consent";
    if ((checkHistory && !input.legacy) || applyProductCap || info.conflict) {
      // The slot this very admission is about to take comes from its own authorization (reserved at creation): the history check counts it once.
      const stats = this.stats(input.project_id, info.target_key, runId ?? undefined);
      capUsed = stats.used + stats.in_flight;
    // The slot this admission takes comes out of its own reservation: only OTHER reservations compete with it.
      const history = this.historyDenial(policy, info.domain, { ...stats, reserved: Math.max(0, stats.reserved - ownBalance) });
      const wrongTarget = this.targetConflict(input.project_id, info);
      const product = applyProductCap ? this.productDenial(policy, info.domain, { ...stats, reserved: Math.max(0, stats.reserved - ownBalance) }) : null;
      if (wrongTarget) { deny = { reason: "target_mismatch", detail: wrongTarget }; hard = true; }
      else if (product) { deny = product; hard = true; }
      else if (history && checkHistory) deny = history;
    } else if (!deny && source !== "sop_consent" && source !== "grandfathered") {
      const wrongTarget = this.targetConflict(input.project_id, info);
      if (wrongTarget) deny = { reason: "target_mismatch", detail: wrongTarget };
    }
    if (domainPolicy.mode === 'off' && !hard) deny = null;
    const decision: PaidDecision = { mode: enforce ? "enforce" : "audit", domain: info.domain, target_key: info.target_key, source, authorization_id: authorizationId,
      decision: deny ? "would_deny" : "allowed", deny_reason: deny?.reason ?? null, deny_detail: deny?.detail ?? null, cap_limit: PRODUCT_CAPS[info.domain] ?? domainPolicy.cap, cap_used_before: capUsed,
      policy_id: policy.policy_id, recorded: false };
    return { decision, enforce, hard };
  }

  /**
   * docs/product-spec.md 3.4: no paid MV generation (keyframes, sample shots, finals) before the user confirmed the storyboard and its cost estimate on the page.
   * Holds whatever the policy mode (production audits). A target names its aspect (`mv:<song>:9x16.S1`): the latest storyboard of that aspect must carry the
   * user's confirmation, so a storyboard changed after the click needs a new one. The separately host-verified delegated batch freezes its exact node and plan instead.
   * A legacy target without an aspect needs a confirmed latest storyboard of either aspect.
   */
  private assertStoryboardConfirmed(info: PaidClassification, projectId: string | null, node: NodeLike): void {
    if (info.domain !== "mv_generation" || !info.paid || !info.song_id || !this.has("mv_storyboards") || !this.has("mv_storyboard_confirmations")) return;
    const paidShot = info.target_key.slice(MV_PREFIX.length).split(":")[1] ?? "";
    const aspect = paidShot ? shotOfMvPaidShotId(paidShot).aspect : null;
    const confirmed = (["9:16", "16:9"] as const).filter(item => aspect === null || item === aspect).some(item => {
      const latest = this.db.prepare("SELECT storyboard_id,summary_json FROM mv_storyboards WHERE song_id=? AND aspect=? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(info.song_id, item) as { storyboard_id: string; summary_json: string } | undefined;
      const confirmation = latest && this.db.prepare("SELECT actor_json FROM mv_storyboard_confirmations WHERE storyboard_id=?").get(latest.storyboard_id) as { actor_json: string } | undefined;
      if (!latest || !confirmation) return false;
      const summary = JSON.parse(latest.summary_json) as Pick<PutMvStoryboardInput, 'preparation' | 'shots' | 'execution_backend'>;
      if (summary.execution_backend === "avs_local") throw denialFor("authorization_mismatch", "离线分镜确认不授权付费生成");
      const proof = summary.preparation;
      if (proof?.preflight_policy) {
        const preparations = new SqliteAutopilotStore(this.store), production = preparations.getProduction(proof.production_id), current = preparations.mvPreparation(proof.production_id);
        if (!production || AUTOPILOT_FINAL_PRODUCTION_STATES.includes(production.state) || production.project_id !== projectId || production.song_id !== info.song_id || production.aspect !== item || !current?.confirmed || !current.assets_confirmed || !current.outline_review || !current.assets_review || current.outline_version_id !== proof.outline_version_id || current.assets_digest !== proof.assets_digest)
          throw new PlatformError('MV_PREPARATION_CHANGED', '制作已结束或上游大纲、资产已变化，旧分镜确认不能继续付费生成', '重新验收当前制作的上游内容并确认新分镜；保留旧版本。', 409);
        requireMvPreflight((JSON.parse(confirmation.actor_json) as { review?: unknown }).review, 'frames', summary.shots.map(shot => ({ id: shot.id })));
      }
      return true;
    });
    // Explicit host-verified user delegation is distinct from, and never records, a human/page confirmation.
    if (!confirmed && projectId && hasDelegatedMVAuthorization(this.store, this.options.dataDir, projectId, node as unknown as GraphNode, info.target_key)) return;
    if (!confirmed) throw new PlatformError("AGENT_BLOCKED_HUMAN", `用户还没有在页面确认${aspect ? ` ${aspect} ` : ""}这版分镜和费用估算，MV 不做任何付费生成`,
      "把分镜和估算交到歌曲页面（acp mv plan …），等用户点「确认分镜」后再运行；分镜改过就要用户重新确认。", 409);
  }

  /** Independent of audit/off. Phase 2 has no payable transport even after every live check. */
  private guardSeedance(ctx: PaidAdmissionContext): void {
    const backend = seedanceBackend(ctx.node) ?? seedanceBackend(normalizedNode(ctx.node, String(ctx.node.id ?? "")));
    if (!backend) return;
    const { type_id, processing_class, ...request } = ctx.node.params ?? {};
    const parsed = SeedanceRequest.safeParse(request);
    if (!parsed.success || type_id !== SEEDANCE_TOOL || ctx.node.kind !== "tool") throw denialFor("target_mismatch", "Seedance");
    const r = parsed.data;
    const prior = this.db.prepare("SELECT state FROM graph_provider_tasks WHERE node_run_id=?")
      .get(seedanceRunId(ctx.project_id, r.idempotency_key)) as { state: string } | undefined;
    if (prior && prior.state !== "succeeded" && prior.state !== "failed") throw denialFor("pending_unresolved", "Seedance");
    if (backend === "seedance_mock") return;
    if (r.paid !== true || r.execution_backend !== "seedance_live" || r.transport !== "live_http" ||
        processing_class !== undefined && processing_class !== "model_task") throw denialFor("target_mismatch", "Seedance");
    const policy = this.options.seedance;
    if (policy?.enabled !== true) throw denialFor("authorization_required", "live_disabled");
    if (!policy.humanToken || !sameHumanToken(ctx.headers?.[HUMAN_TOKEN_HEADER], policy.humanToken)) {
      throw denialFor("authorization_required", "human_token_required");
    }
    const { costPerShot, spent, budget, usedShots, maxShots } = policy;
    if (![costPerShot, spent, budget, usedShots, maxShots].every(n => Number.isSafeInteger(n) && n >= 0)
        || costPerShot === 0 || costPerShot > budget - spent) throw denialFor("cap_exceeded", "cost_budget");
    if (usedShots >= maxShots) throw denialFor("cap_exceeded", "shot_limit");
    throw denialFor("authorization_required", "phase2_offline_only");
  }

  /** Read-only pre-check; product guards also throw in audit/off, before any provider receipt intent. */
  assertAdmissible(ctx: PaidAdmissionContext): PaidDecision | null {
    this.requireReady();
    this.guardSeedance(ctx);
    const info = this.classify(ctx.project_id, ctx.node);
    if (info.zero_paid_verified) return null;
    this.assertZeroPaidBlockedIfPaid(info, "assertAdmissible");
    this.assertStoryboardConfirmed(info, ctx.project_id, ctx.node);
    const resolution = this.resolve({ project_id: ctx.project_id, node_id: String(ctx.node.id ?? ""), node_run_id: ctx.node_run_id, info });
    if (!resolution) return null;
    if ((resolution.enforce || resolution.hard) && resolution.decision.deny_reason) throw denialFor(resolution.decision.deny_reason, resolution.decision.deny_detail ?? "", resolution.decision.domain);
    return resolution.decision;
  }

  /** Called by `ProviderTaskReceipts.beginPaidCreate` in the caller's transaction, right before the receipt intent row. */
  admit(ctx: PaidAdmissionContext): PaidDecision | null {
    this.requireReady();
    this.guardSeedance(ctx);
    const info = this.classify(ctx.project_id, ctx.node);
    if (info.zero_paid_verified) return null;
    this.assertZeroPaidBlockedIfPaid(info, "admit");
    this.assertStoryboardConfirmed(info, ctx.project_id, ctx.node);
    const resolution = this.resolve({ project_id: ctx.project_id, node_id: String(ctx.node.id ?? ""), node_run_id: ctx.node_run_id, info });
    if (!resolution) return null;
    const { decision } = resolution;
    if ((resolution.enforce || resolution.hard) && decision.deny_reason) throw denialFor(decision.deny_reason, decision.deny_detail ?? "", decision.domain);
    this.record(`run:${ctx.node_run_id}`, ctx.node_run_id, ctx.project_id, decision);
    return { ...decision, recorded: true };
  }

  /** Legacy RunningHubAdapter worker path (`/submit`, `/workitems`, graph-originated generated-media work items): there is no provider receipt. */
  admitLegacy(ctx: PaidLegacyContext): PaidDecision | null {
    if (this.zeroPaidActive()) {
      throw new PlatformError("PAID_AUTHORIZATION_REQUIRED", `零付费硬隔离已开启，强制全域 enforce 并禁止遗留付费提交 [${ctx.submission_id}]`, "零付费模式关闭所有云端/遗留付费通道。", 403);
    }
    this.requireReady();
    return this.tx(() => {
    const graphRun = ctx.idempotency_key?.startsWith("graph_") ? ctx.idempotency_key.slice("graph_".length) : null;
    const run = graphRun ? this.db.prepare("SELECT project_id,node_id,graph_revision FROM graph_node_runs WHERE node_run_id=?").get(graphRun) as { project_id: string; node_id: string; graph_revision:number } | undefined : undefined;
    if (!run) this.assertLegacyTarget(ctx.project_id, ctx.pipeline);
    let info: PaidClassification = { paid: true, expected_submissions: 1, domain: "generic", target_key: run ? `node:${run.node_id}` : `legacy:${ctx.submission_id}`, song_id: null, target_source: "node", conflict: null };
    // A graph-originated work item belongs to its node: classify it like the job's authorization did.
    if (run) {
      const frozen=this.store.getGraphRevision(run.project_id,run.graph_revision), node=frozen&&JSON.parse(frozen.graph_json).nodes.find((n:NodeLike)=>n.id===run.node_id);
      if (!node) throw denialFor('target_mismatch','图任务缺少原节点快照，不能降为通用目标');
      info={...this.classify(run.project_id,node,run.node_id),paid:true};
      this.assertStoryboardConfirmed(info, run.project_id, node);
    } else if (ctx.pipeline && imagePipelines.has(ctx.pipeline)) info={...info,domain:'image_generation',target_key:imagePaidTargetKey(ctx.project_id??''),target_source:'image_project'};
    const resolution = this.resolve({ project_id: run?.project_id ?? ctx.project_id, node_id: run?.node_id ?? "", node_run_id: run ? graphRun : null, info, legacy: !run });
    if (!resolution) return null;
    const { decision } = resolution;
    if ((resolution.enforce || resolution.hard) && decision.deny_reason) throw denialFor(decision.deny_reason, decision.deny_detail ?? "",decision.domain);
    this.record(ctx.submission_id, null, run?.project_id ?? ctx.project_id, decision);
    return { ...decision, recorded: true };
    });
  }

  private record(submissionId: string, runId: string | null, projectId: string | null, decision: PaidDecision): void {
    this.tx(() => this.db.prepare(`INSERT OR IGNORE INTO paid_submissions (submission_id,node_run_id,project_id,domain,target_key,authorization_id,source,cap_policy_id,cap_limit,cap_used_before,mode,decision,deny_reason,charge_state,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'counted',?)`).run(submissionId, runId, projectId, ledgerDomain(decision.domain), decision.target_key, decision.authorization_id, decision.source, decision.policy_id,
      decision.cap_limit, decision.cap_used_before, decision.mode, decision.decision, decision.deny_reason, nowIso()));
  }

  /**
   * Free the slot of a submission that provably never created a provider task (`provider_task_created:false` rejections, e.g. a local cost/ownership/queue
   * refusal). Call it in the SAME transaction that records the failed receipt. Unknown or acknowledged submissions are never released automatically; an
   * operator may release an unknown one only with `operator_verified_no_task: true`.
   */
  release(runId: string, evidence: Record<string, unknown>): boolean {
    if (!this.ready()) return false;
    return this.tx(() => {
      const row = this.db.prepare("SELECT submission_id,charge_state FROM paid_submissions WHERE node_run_id=?").get(runId) as { submission_id: string; charge_state: string } | undefined;
      if (!row || row.charge_state !== "counted") return false;
      const receipt = this.db.prepare("SELECT state,external_task_id FROM graph_provider_tasks WHERE node_run_id=?").get(runId) as { state: string; external_task_id: string | null } | undefined;
      const rejected = receipt?.state === "failed" && !receipt.external_task_id && evidence.provider_task_created === false;
      const operator = receipt?.state === "unknown" && !receipt.external_task_id && evidence.operator_verified_no_task === true;
      if (!rejected && !operator) conflict("该付费提交可能已创建 provider 任务，不能释放额度", "只有明确未创建 provider 任务（本地拒绝）或经操作员核实 RunningHub 上没有该任务的提交才能释放。");
      this.db.prepare("UPDATE paid_submissions SET charge_state='released_no_provider_task',release_evidence_json=?,released_at=? WHERE node_run_id=? AND charge_state='counted'")
        .run(JSON.stringify(evidence), nowIso(), runId);
      return true;
    });
  }

  // ---- graph job / sync entry points ------------------------------------------------------------------------------------------------------
  private loadNode(projectId: string, nodeId: string): NodeLike {
    const node = new GraphService(this.store).getGraph(projectId).nodes.find(entry => entry.id === nodeId);
    if (!node) throw new PlatformError("GRAPH_NODE_NOT_FOUND", `节点 ${nodeId} 不存在`, "刷新画布后重试。", 404);
    return node as unknown as NodeLike;
  }
  /** Before a NEW job: product guards always throw; money-policy audit returns its warning for the job event. */
  assertJobSubmittable(projectId: string, nodeId: string, idempotencyKey: string): { paid: boolean; would_deny: PaidDenyReason | null; domain: PaidDomain | null; target_key: string | null; detail: string | null } {
    const none = { paid: false, would_deny: null, domain: null, target_key: null, detail: null };
    const node = this.loadNode(projectId, nodeId), info = this.classify(projectId,node, nodeId);
    if (!info.paid) return none;
    this.assertZeroPaidBlockedIfPaid(info, "assertJobSubmittable");
    this.requireReady();
    const policy = this.policy(), domainPolicy = policy.domains[info.domain];
    if ((domainPolicy.mode === "off" || idempotencyKey.startsWith('sop:')) && PRODUCT_CAPS[info.domain] === undefined && !info.conflict) return none;
    let deny: { reason: PaidDenyReason; detail: string } | null = null;
    const auth = this.authorizationOf(projectId, idempotencyKey);
    const wrongTarget = this.targetConflict(projectId, info);
    if (!wrongTarget) this.assertStoryboardConfirmed(info, projectId, node);
    // Product slots are checked even without an authorization, before a fourth render/shot or thirteenth image can be queued.
    if (PRODUCT_CAPS[info.domain] !== undefined && !wrongTarget) {
      const own = auth && auth.state === "active" && auth.node_id === nodeId && auth.target_key === info.target_key ? this.reservationBalance(auth) : 0;
      const stats = this.stats(projectId, info.target_key), hardCap = this.productDenial(policy, info.domain, { ...stats, reserved: Math.max(0, stats.reserved - own) }, Math.max(1, info.expected_submissions));
      if (hardCap) throw denialFor(hardCap.reason, hardCap.detail, info.domain);
    }
    if (wrongTarget) throw denialFor('target_mismatch',wrongTarget,info.domain);
    if (domainPolicy.mode === 'off' || idempotencyKey.startsWith('sop:')) return {paid:true,would_deny:null,domain:info.domain,target_key:info.target_key,detail:null};
    if (!auth || auth.state !== "active") deny = { reason: "authorization_required", detail: auth ? "原授权已撤销" : `幂等键 ${idempotencyKey} 没有授权` };
    else if (auth.node_id !== nodeId || auth.domain !== ledgerDomain(info.domain) || auth.target_key !== info.target_key) deny = { reason: "authorization_mismatch", detail: `授权属于 ${domainFromLedger(auth.domain, auth.target_key)}/${auth.target_key}/${auth.node_id}` };
    else if (this.consumed(auth.authorization_id) >= auth.max_submissions) deny = { reason: "authorization_exhausted", detail: `授权 ${auth.authorization_id} 已提交 ${auth.max_submissions} 次` };
    else {
      const stats = this.stats(projectId, info.target_key);
      deny = this.historyDenial(policy, info.domain, { ...stats, reserved: Math.max(0, stats.reserved - this.reservationBalance(auth)) });
    }
    if (deny && domainPolicy.mode === "enforce") throw denialFor(deny.reason, deny.detail, info.domain);
    return { paid: true, would_deny: deny?.reason ?? null, domain: info.domain, target_key: info.target_key, detail: deny?.detail ?? null };
  }

  /** `/projects/:id/graph/nodes/:nodeId/run` (no graph job): in enforce a paid RunningHub node must go through a job. */
  assertSyncRunAllowed(projectId: string, nodeId: string): void {
    const node = this.loadNode(projectId, nodeId), info = this.classify(projectId,node, nodeId);
    if (info.paid) this.assertZeroPaidBlockedIfPaid(info, "assertSyncRunAllowed");
    if (info.paid) this.requireReady();
    const wrong=this.targetConflict(projectId,info);
    if(info.paid&&wrong)throw denialFor('target_mismatch',wrong,info.domain);
    if(info.paid){this.assertStoryboardConfirmed(info,projectId,node);const hard=this.productDenial(this.policy(),info.domain,this.stats(projectId,info.target_key),Math.max(1,info.expected_submissions));if(hard)throw denialFor(hard.reason,hard.detail,info.domain);}
    if (info.paid && this.policy().domains[info.domain].mode === "enforce") throw denialFor("sync_run_forbidden", `节点 ${nodeId}`);
  }
  /** `/submit`, `/workitems` (creation and retry) with `preferred_backend: runninghub`; graph-originated work items (`graph_<run>`) are authorized by their job. */
  assertLegacySubmitAllowed(inputs: Record<string, unknown> | undefined, idempotencyKey?: string | null, pipeline?:string, projectId?:string|null): void {
    if (inputs && seedanceBackend({ kind: "pipeline", params: inputs })) throw denialFor("target_mismatch", "Seedance");
    const preferred = typeof inputs?.preferred_backend === "string" ? inputs.preferred_backend.trim().toLowerCase() : "";
    if (preferred !== "runninghub" && !preferred.includes("runninghub")) return;
    if (this.zeroPaidActive()) {
      throw new PlatformError("PAID_AUTHORIZATION_REQUIRED", "零付费硬隔离已开启，强制全域 enforce 并禁止遗留 RunningHub 提交 [assertLegacySubmitAllowed]", "零付费模式关闭所有云端/遗留付费通道。", 403);
    }
    this.requireReady();
    if (idempotencyKey?.startsWith("graph_")) return;
    this.assertLegacyTarget(projectId, pipeline);
    if(pipeline&&imagePipelines.has(pipeline)){
      const hard=this.productDenial(this.policy(),'image_generation',this.stats(projectId,imagePaidTargetKey(projectId)));if(hard)throw denialFor(hard.reason,hard.detail,'image_generation');
    }
    if (this.policy().domains.generic.mode === "enforce") throw denialFor("sync_run_forbidden", "preferred_backend=runninghub 的 /submit、/workitems");
  }
  private assertLegacyTarget(projectId: string | null | undefined, pipeline?: string): asserts projectId is string {
    if (!projectId) throw denialFor('sync_run_forbidden','新 RunningHub 提交须使用项目工作区或有 project_id 的 workitem，以保留同作品的成功次数和未知任务');
    if (pipeline === 'reference-assets-to-video' && this.has('mv_storyboards') && this.db.prepare("SELECT 1 FROM mv_storyboards WHERE json_extract(summary_json,'$.mv_project_id')=? LIMIT 1").get(projectId))
      throw denialFor('target_mismatch','MV 视频须从服务器冻结的分镜 GraphJob 提交，不能用无镜头身份的旧 workitem 绕过每镜次数');
  }

  // ---- quote and authorization ------------------------------------------------------------------------------------------------------------
  private digestOf(projectId: string, nodeId: string, key: string, info: PaidClassification, snapshot: PaidRunSnapshot): string {
    return snapshotHash({ schema: "acp-paid-quote-v1", project_id: projectId, node_id: nodeId, idempotency_key: key, graph_revision: snapshot.graph_revision, node_hash: snapshot.node_hash,
      input_material_ids: snapshot.input_material_ids, expected_run_count: snapshot.expected_run_count, domain: info.domain, target_key: info.target_key });
  }
  private confirmToken = (digest: string) => sha256(`acp-paid-confirm-v1:${digest}`).slice(0, 16);

  /** Read-only. `snapshot` is the node's current run snapshot (GraphNodeExecutor.snapshotRunInput), the same one a job submit would freeze. */
  quote(projectId: string, nodeId: string, idempotencyKey: string, snapshot: PaidRunSnapshot): PaidQuote {
    const info = this.classify(projectId,this.loadNode(projectId, nodeId), nodeId), policy = this.policy(), domainPolicy = policy.domains[info.domain];
    const digest = this.digestOf(projectId, nodeId, idempotencyKey, info, snapshot);
    const gated = this.ready();
    return { schema: "acp-paid-quote-v1", project_id: projectId, node_id: nodeId, idempotency_key: idempotencyKey, paid: info.paid, mode: info.paid && gated ? domainPolicy.mode : null,
      domain: info.paid ? info.domain : null, target_key: info.paid ? info.target_key : null, scope_key: info.paid ? `job:${projectId}:${idempotencyKey}` : null,
      expected_submissions: info.expected_submissions, standing_allowed: info.paid && domainPolicy.standing, token_allowed: info.paid && domainPolicy.token_allowed,
      request_digest: digest, confirm_token: this.confirmToken(digest), cap: info.paid && gated ? this.capView(policy, info.domain, this.stats(projectId, info.target_key)) : null };
  }

  /** POST /paid-authorizations. The server recomputes the digest; the caller only proves it saw the same request (token) or invokes a standing policy. */
  authorize(raw: CreatePaidAuthorizationInput & { source_ref?: Record<string, unknown> }, snapshot: PaidRunSnapshot): PaidAuthorizationResult {
    if (this.zeroPaidActive()) {
      throw new PlatformError("PAID_AUTHORIZATION_REQUIRED", "零付费硬隔离已开启，禁止签发任何付费授权（standing / token / retry_of 均已关闭）", "零付费模式禁止任何付费提交与授权。", 403);
    }
    if (!this.ready()) throw new PlatformError("ADAPTER_UNAVAILABLE", "付费提交账本尚未迁移", "应用版本化迁移 0047。", 503);
    const input = { ...raw, source_ref: raw.source_ref ?? {} };
    const info = this.classify(input.project_id,this.loadNode(input.project_id, input.node_id), input.node_id);
    if (!info.paid) throw new PlatformError("VALIDATION_FAILED", "该节点不是付费 RunningHub 节点，无需授权", "只对 acp paid quote 返回 paid=true 的节点授权。", 422);
    const wrongTarget = this.targetConflict(input.project_id, info);
    if (wrongTarget) throw denialFor("target_mismatch", wrongTarget);
    const policy = this.policy(), domainPolicy = policy.domains[info.domain];
    const digest = this.digestOf(input.project_id, input.node_id, input.idempotency_key, info, snapshot);
    if (input.request_digest !== digest) conflict("授权的 request_digest 与节点当前请求不一致（图、输入或幂等键已变化）", "重新取得 acp paid quote 后再授权。");
    if (info.expected_submissions < 1 || info.expected_submissions > 16) throw new PlatformError("VALIDATION_FAILED", "该节点一次运行的提交数超出授权范围（1–16）", "拆分运行。", 422);
    let priorAuthorizationId: string | null = null;
    if (input.source === "standing") {
      if (!domainPolicy.standing) throw denialFor("authorization_mismatch", `${info.domain} 领域没有常设授权`);
    } else if (input.source === "token") {
      if (!domainPolicy.token_allowed) throw denialFor("authorization_mismatch", `${info.domain} 领域不接受确认码授权`);
      if (input.source_ref.confirm_token !== this.confirmToken(digest)) throw denialFor("authorization_mismatch", "confirm_token 与报价不符");
    } else {
      priorAuthorizationId = typeof input.source_ref.authorization_id === "string" && input.source_ref.authorization_id ? input.source_ref.authorization_id : null;
      if (!priorAuthorizationId) throw new PlatformError("VALIDATION_FAILED", "retry_of 授权需要 source_ref.authorization_id", "传入被重试的原授权编号。", 400);
    }
    return this.insertAuthorization({ project_id: input.project_id, idempotency_key: input.idempotency_key, node_id: input.node_id, info, request_digest: digest, source: input.source,
      source_ref: input.source_ref, max_submissions: info.expected_submissions, retry_of: priorAuthorizationId }, policy);
  }

  /**
   * In process only, never a route: the autopilot's key frames (docs/plans/production-autopilot-20261111.md section 7.3). The user's start confirmation is a grant that covers a number of key
   * frame submissions; this method turns one of them into the gate's own authorization: source `page`, `source_ref = { autopilot_grant_id, estimate_digest, production_id }`, one submission.
   * The grant must be valid for the project and have a key frame left under its cap; the key frame is counted once per `idempotency_key` in the same transaction as the authorization, so a replay
   * returns the same authorization and counts nothing more. The digest is recomputed from the node's current snapshot, and every other rule of the gate stays: the node must be a paid node with
   * a valid target, the product caps (12 images per work) and the failure and pending guards apply as for any authorization.
   * `grant_id` is the start grant (the id `grants.admit` answers with); a grant that is not the project's own is refused.
   */
  authorizeForAutopilotGrant(input: { project_id: string; node_id: string; idempotency_key: string; grant_id: string }, snapshot: PaidRunSnapshot, grants: AutopilotKeyframeGrants): PaidAuthorizationResult {
    if (this.zeroPaidActive()) {
      throw new PlatformError("PAID_AUTHORIZATION_REQUIRED", "零付费硬隔离已开启，禁止签发 Autopilot 付费关键帧授权", "零付费模式禁止付费生成。", 403);
    }
    if (!this.ready()) throw new PlatformError("ADAPTER_UNAVAILABLE", "付费提交账本尚未迁移", "应用版本化迁移 0047。", 503);
    const found = grants.grantFor(input.project_id);
    if (!found || found.grant.grant_id !== input.grant_id)
      throw new PlatformError("AUTOPILOT_NO_GRANT", "这个项目没有用户确认过的开工授权，不能提交关键帧", "在「制作」页确认费用并开工后，系统会自动提交关键帧。", 409);
    const info = this.classify(input.project_id, this.loadNode(input.project_id, input.node_id), input.node_id);
    if (!info.paid) throw new PlatformError("VALIDATION_FAILED", "该节点不是付费 RunningHub 节点，无需授权", "只对 acp paid quote 返回 paid=true 的节点授权。", 422);
    if (info.expected_submissions !== 1) throw new PlatformError("VALIDATION_FAILED", "关键帧授权一次只覆盖一张图（一次提交）", "每张关键帧单独提交。", 422);
    const wrongTarget = this.targetConflict(input.project_id, info);
    if (wrongTarget) throw denialFor("target_mismatch", wrongTarget, info.domain);
    const policy = this.policy(), digest = this.digestOf(input.project_id, input.node_id, input.idempotency_key, info, snapshot);
    return this.tx(() => {
      const result = this.insertAuthorization({ project_id: input.project_id, idempotency_key: input.idempotency_key, node_id: input.node_id, info, request_digest: digest, source: "page",
        source_ref: { autopilot_grant_id: found.grant.grant_id, estimate_digest: found.grant.estimate_digest, production_id: found.production_id }, max_submissions: 1, retry_of: null }, policy);
      // Counted after the gate accepted the authorization (a refusal by a product cap spends no key frame), and once per key: a reused authorization is a replay.
      const admission = grants.admit(input.project_id, "keyframe", `kf:${input.project_id}:${input.idempotency_key}`);
      if (!admission.admitted) throw new PlatformError(admission.code, admission.message, "在制作页点「加预算」后会接着提交。", 409);
      return result;
    });
  }

  /** Production plan review: the authorizations of the paid node stages the approval releases, in the review's own transaction. */
  authorizeForPlanStage(input: { project_id: string; plan_id: string; stage_id: string; attempt: number; node_id: string; node: NodeLike; review_input_digest: string;
    paid_authorization: PaidReviewAuthorization | undefined }): { paid: boolean; mode: PaidMode | null; authorization: PaidAuthorization | null; would_deny: PaidDenyReason | null } {
    const none = { paid: false, mode: null, authorization: null, would_deny: null };
    const info = this.classify(input.project_id,input.node, input.node_id);
    if (!info.paid) return none;
    this.assertZeroPaidBlockedIfPaid(info, "authorizeForPlanStage");
    this.requireReady();
    const policy = this.policy(), domainPolicy = policy.domains[info.domain];
    const productTarget=this.targetConflict(input.project_id,info);
    if(productTarget)throw denialFor('target_mismatch',productTarget,info.domain);
    const key = `${input.plan_id}:${input.stage_id}:${input.attempt}`, mode = domainPolicy.mode;
    const product=this.authorizationOf(input.project_id,key)?null:this.productDenial(policy,info.domain,this.stats(input.project_id,info.target_key),Math.max(1,info.expected_submissions));
    if(product)throw denialFor(product.reason,product.detail,info.domain);
    if (domainPolicy.mode === "off") return { ...none, paid: true, mode: "off" };
    const refuse = (reason: PaidDenyReason, detail: string) => {
      if (mode === "enforce") throw denialFor(reason, detail);
      return { paid: true, mode, authorization: null, would_deny: reason };
    };
    const auth = input.paid_authorization;
    if (!auth) return refuse("authorization_required", `计划 ${input.plan_id} 阶段 ${input.stage_id} 的审核没有 paid_authorization`);
    const wrongTarget = this.targetConflict(input.project_id, info);
    if (wrongTarget) return refuse("target_mismatch", wrongTarget);
    let requestDigest = input.review_input_digest, retryOf: string | null = null;
    const sourceRef: Record<string, unknown> = { ...auth, plan_id: input.plan_id, stage_id: input.stage_id, attempt: input.attempt, review_input_digest: input.review_input_digest };
    if (auth.source === "standing" || auth.source === "token") {
      if (auth.source === "standing" ? !domainPolicy.standing : !domainPolicy.token_allowed) return refuse("authorization_mismatch", `${info.domain} 领域不接受 ${auth.source} 授权`);
      if (info.domain !== "generic" && (info.song_id === null || info.song_id !== auth.song_id))
        return refuse("target_mismatch", `审核声明的歌曲 ${auth.song_id} 与节点的付费目标 ${info.song_id ?? "（节点没有 params.paid_target）"} 不一致`);
      if (info.domain === "music_render" && !this.db.prepare("SELECT 1 FROM songs WHERE song_id=? AND project_id=?").get(auth.song_id, input.project_id)) return refuse("target_mismatch", `歌曲 ${auth.song_id} 不属于本项目`);
      requestDigest = auth.request_digest;
    } else if (auth.source === "page") {
      const confirmation = this.has("music_paid_confirmations")
        ? this.db.prepare("SELECT project_id,state,items_json FROM music_paid_confirmations WHERE confirmation_id=?").get(auth.confirmation_id) as { project_id: string; state: string; items_json: string } | undefined : undefined;
      const covers = confirmation && confirmation.state === "consumed" && confirmation.project_id === input.project_id &&
        (JSON.parse(confirmation.items_json) as Array<Record<string, unknown>>).some(item => item.plan_id === input.plan_id && item.input_digest === input.review_input_digest);
      if (!covers) return refuse("authorization_required", `页面确认 ${auth.confirmation_id} 不是已消费、同项目且覆盖 {plan_id, input_digest} 的确认`);
    } else if (auth.source === "retry_of") retryOf = auth.authorization_id;
    const result = this.insertAuthorization({ project_id: input.project_id, idempotency_key: key, node_id: input.node_id, info, request_digest: requestDigest, source: auth.source,
      source_ref: sourceRef, max_submissions: Math.min(16, Math.max(1, info.expected_submissions)), retry_of: retryOf, enforce: mode === "enforce" }, policy);
    return { paid: true, mode, authorization: result.authorization, would_deny: result.would_deny };
  }

  private insertAuthorization(a: { project_id: string; idempotency_key: string; node_id: string; info: PaidClassification; request_digest: string; source: PaidAuthorization["source"];
    source_ref: Record<string, unknown>; max_submissions: number; retry_of: string | null; enforce?: boolean }, policy: ResolvedPaidPolicy): PaidAuthorizationResult {
    const domainPolicy = policy.domains[a.info.domain], enforce = a.enforce ?? domainPolicy.mode === "enforce";
    const requestHash = snapshotHash({ project_id: a.project_id, node_id: a.node_id, idempotency_key: a.idempotency_key, request_digest: a.request_digest, source: a.source, source_ref: a.source_ref });
    return this.tx(() => {
      const existing = this.authorizationOf(a.project_id, a.idempotency_key);
      if (existing) {
        if (existing.request_hash !== requestHash) throw new PlatformError("IDEMPOTENCY_CONFLICT", "该幂等键已有不同请求体的付费授权", "新的运行请使用新的幂等键。", 409);
        return { authorization: this.authView(existing), reused: true, mode: domainPolicy.mode, would_deny: null };
      }
      const at = nowIso(), scopeKey = `job:${a.project_id}:${a.idempotency_key}`;
      let retryDenial: { reason: PaidDenyReason; detail: string } | null = null;
      if (a.retry_of) {
        // The retried authorization must never have created a provider task (all its submissions released, or none made): revoking it frees its
        // reservation before the cap is checked for the new one.
        const prior = this.db.prepare("SELECT * FROM paid_submission_authorizations WHERE authorization_id=?").get(a.retry_of) as AuthRow | undefined;
        if (!prior || prior.project_id !== a.project_id || prior.domain !== ledgerDomain(a.info.domain) || prior.target_key !== a.info.target_key || prior.state !== "active" || this.consumed(prior.authorization_id) > 0)
          retryDenial = { reason: "authorization_mismatch", detail: `retry_of ${a.retry_of} 不是同目标、未消费的有效授权` };
        else this.db.prepare("UPDATE paid_submission_authorizations SET state='revoked',revoked_at=?,revoke_reason=? WHERE authorization_id=? AND state='active'")
          .run(at, `superseded_by_retry:${a.idempotency_key}`.slice(0, 300), prior.authorization_id);
      }
      // Failed MV preflight jobs never used their authorization; keep their audit rows without reserving another video slot.
      if (a.info.domain === 'mv_generation') this.db.prepare(`UPDATE paid_submission_authorizations AS a SET state='revoked',revoked_at=?,revoke_reason='failed_job_before_provider'
        WHERE a.project_id=? AND a.target_key=? AND a.state='active'
        AND NOT EXISTS (SELECT 1 FROM paid_submissions s WHERE s.authorization_id=a.authorization_id AND s.charge_state='counted')
        AND EXISTS (SELECT 1 FROM graph_jobs j WHERE j.project_id=a.project_id AND j.node_id=a.node_id AND j.idempotency_key=a.idempotency_key AND j.status='failed'
          AND NOT EXISTS (SELECT 1 FROM graph_provider_tasks p JOIN graph_node_runs r ON r.node_run_id=p.node_run_id
            WHERE r.project_id=j.project_id AND r.node_id=j.node_id AND r.created_at>=j.created_at))`).run(at,a.project_id,a.info.target_key);
      const stats = this.stats(a.project_id, a.info.target_key), hard = this.productDenial(policy,a.info.domain,stats,a.max_submissions);
      if (hard) throw denialFor(hard.reason,hard.detail,a.info.domain);
      const denial = retryDenial ?? this.historyDenial(policy, a.info.domain, stats, a.max_submissions);
      if (denial && enforce) throw denialFor(denial.reason, denial.detail, a.info.domain);
      const id = `paidauth_${randomUUID()}`;
      this.db.prepare(`INSERT INTO paid_submission_authorizations (authorization_id,project_id,idempotency_key,request_hash,domain,target_key,scope_key,node_id,request_digest,source,source_ref_json,max_submissions,state,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'active',?)`).run(id, a.project_id, a.idempotency_key, requestHash, ledgerDomain(a.info.domain), a.info.target_key, scopeKey, a.node_id, a.request_digest, a.source,
        JSON.stringify(a.source_ref), a.max_submissions, at);
      return { authorization: this.authView(this.authorizationOf(a.project_id, a.idempotency_key)!), reused: false, mode: domainPolicy.mode, would_deny: denial?.reason ?? null };
    });
  }
  private authView(row: AuthRow): PaidAuthorization {
    return { authorization_id: row.authorization_id, project_id: row.project_id, idempotency_key: row.idempotency_key, domain: domainFromLedger(row.domain, row.target_key), target_key: row.target_key, scope_key: row.scope_key,
      node_id: row.node_id, request_digest: row.request_digest, source: row.source, source_ref: JSON.parse(row.source_ref_json) as Record<string, unknown>, max_submissions: row.max_submissions,
      state: row.state, consumed: this.consumed(row.authorization_id), created_at: row.created_at };
  }

  // ---- read APIs --------------------------------------------------------------------------------------------------------------------------
  listSubmissions(projectId: string, targetKey?: string): PaidSubmissionRecord[] {
    if (!this.ready()) return [];
    const rows = (targetKey === undefined ? this.db.prepare(`${SUB_SELECT} WHERE s.project_id=? ORDER BY s.rowid`).all(projectId)
      : this.db.prepare(`${SUB_SELECT} WHERE s.project_id=? AND s.target_key=? ORDER BY s.rowid`).all(projectId, targetKey)) as SubRow[];
    return rows.map(row => ({ submission_id: row.submission_id, node_run_id: row.node_run_id, project_id: row.project_id ?? projectId, domain: domainFromLedger(row.domain, row.target_key), target_key: row.target_key,
      authorization_id: row.authorization_id, source: row.source, cap_limit: row.cap_limit, cap_used_before: row.cap_used_before, mode: row.mode, decision: row.decision, deny_reason: row.deny_reason,
      charge_state: row.charge_state, outcome: outcomeOf(row), created_at: row.created_at }));
  }
  /** Revoke an authorization nobody has consumed (plan stage invalidated/canceled before its job ran): frees its reservation. */
  revokeUnconsumed(projectId: string, idempotencyKey: string, reason: string): boolean {
    if (!this.ready()) return false;
    return this.tx(() => {
      const auth = this.authorizationOf(projectId, idempotencyKey);
      if (!auth || auth.state !== "active" || this.consumed(auth.authorization_id) > 0) return false;
      this.db.prepare("UPDATE paid_submission_authorizations SET state='revoked',revoked_at=?,revoke_reason=? WHERE authorization_id=? AND state='active'").run(nowIso(), reason.slice(0, 300), auth.authorization_id);
      return true;
    });
  }
  private domainOfTarget(targetKey: string): PaidDomain { return targetKey.startsWith(SONG_PREFIX) ? "music_render" : targetKey.startsWith(MV_PREFIX) ? "mv_generation" : targetKey.startsWith(IMAGE_TARGET_PREFIX) ? "image_generation" : "generic"; }
  caps(projectId: string, targetKey?: string): PaidCapsEntry[] {
    if (!this.ready()) return [];
    const policy = this.policy();
    const linkedTargets:string[]=[];
    if(targetKey===undefined&&this.has('mv_storyboards'))for(const row of this.db.prepare("SELECT DISTINCT song_id FROM mv_storyboards WHERE json_extract(summary_json,'$.mv_project_id')=?").all(projectId) as {song_id:string}[]){
      const prefix=`mv:${row.song_id}:`;
      linkedTargets.push(...(this.db.prepare("SELECT target_key FROM paid_submissions WHERE substr(target_key,1,length(?))=? UNION SELECT target_key FROM paid_submission_authorizations WHERE substr(target_key,1,length(?))=?").all(prefix,prefix,prefix,prefix) as {target_key:string}[]).map(r=>r.target_key));
    }
    const targets = targetKey !== undefined ? [targetKey] : [...new Set([
      ...linkedTargets,
      ...(this.db.prepare("SELECT DISTINCT target_key FROM paid_submissions WHERE project_id=?").all(projectId) as { target_key: string }[]).map(row => row.target_key),
      ...(this.db.prepare("SELECT DISTINCT target_key FROM paid_submission_authorizations WHERE project_id=?").all(projectId) as { target_key: string }[]).map(row => row.target_key)])].sort();
    return targets.map(target => {
      const domain = this.domainOfTarget(target);
      return { target_key: target, domain, mode: policy.domains[domain].mode, cap: this.capView(policy, domain, this.stats(projectId, target)) };
    });
  }

  /**
   * docs/product-spec.md 5.3: an agent clears the safety stop of one target. It never edits a submission: it appends a paid_stop_releases row that names the blocking
   * submissions, and `stats()` then leaves those out of the streak and the pending count.
   *  - the Runtime health check has to pass (`health`, measured by the caller);
   *  - blocking submissions that ended in a definite failure (the provider reported failed/canceled) need nothing more;
   *  - a blocking submission whose outcome is unknown (a task exists but its result was never read) or still pending needs `verified_no_charge`, the agent's own
   *    statement of the RunningHub task-list check it made; that text is kept in the audit row. Without it nothing is cleared.
   * Every refusal is a 409 PAID_SAFETY_STOP that says what to check.
   */
  releaseStop(input: { project_id: string; target_key: string; reason: string; verified_no_charge?: string | undefined;
    health: { ok: boolean; checks: Array<{ name: string; ok: boolean; detail: string }> }; actor: { kind: "agent"; surface: string } }): PaidReleaseResult {
    if (!this.ready() || !this.has("paid_stop_releases")) throw new PlatformError("ADAPTER_UNAVAILABLE", "付费闸门的放行记录尚未迁移", "应用版本化迁移 0052。", 503);
    const stopped = (message: string, fix: string): never => { throw new PlatformError("PAID_SAFETY_STOP", message, fix, 409); };
    return this.tx(() => {
      const policy = this.policy(), cleared = this.releaseCleared(input.project_id, input.target_key);
      const productTarget = PRODUCT_CAPS[this.domainOfTarget(input.target_key)] !== undefined;
      const rows = this.targetRows(input.project_id, input.target_key);
      const blocking: Array<{ row: SubRow; outcome: Outcome; definite: boolean }> = [];
      let streakOpen = true, streak = 0, pending = 0;
      for (const row of rows) {
        const outcome = outcomeOf(row);
        if (outcome === "success") { streakOpen = false; continue; }
        if (outcome === "in_flight" || outcome === "released" || cleared.has(row.submission_id)) continue;
        const uncertain = outcome === 'pending' || productTarget && outcome === 'unknown';
        const counts = uncertain || (outcome === "failed" || outcome === "unknown") && streakOpen;
        if (uncertain) pending++;
        if (counts && streakOpen) streak++;
        // Definite = ended without a charge: the provider itself reported failed/canceled, or no provider task was ever created. A provider task that
        // succeeded (coins spent) and then failed locally is not, so it needs the same RunningHub check as an unknown outcome.
        const charged = row.prov_state === "succeeded";
        if (counts) blocking.push({ row, outcome, definite: outcome === "failed" && !charged });
      }
      const blocker = pending > 0 ? "pending_unresolved" as const : streak >= policy.failure_safety_stop ? "failure_safety_stop" as const : null;
      if (blocker === null) throw new PlatformError("GRAPH_CONFLICT", `目标 ${input.target_key} 现在没有被付费安全阀拦住，不需要放行`, "直接提交；acp paid caps 可核对连续失败数和未决提交数。", 409);
      if (!input.health.ok) stopped(`Runtime 健康检查没有通过，不放行：${input.health.checks.filter(check => !check.ok).map(check => `${check.name}（${check.detail}）`).join("；") || "未知原因"}`,
        "先让 Runtime 恢复健康（acp service status / acp health backends / acp service maintenance-status），再重新运行 acp paid release。");
      const open = blocking.filter(item => !item.definite);
      const evidence = input.verified_no_charge?.trim();
      if (open.length && !evidence) stopped(`有 ${open.length} 个拦住该目标的提交结果不确定，没有证据证明它们没扣费：${open.map(item => `${item.row.node_run_id ?? item.row.submission_id}（${item.outcome}${item.row.prov_task ? `，RunningHub 任务 ${item.row.prov_task}` : "，没有任务编号"}）`).join("；")}`,
        "去 RunningHub 的任务列表核对这些提交（按任务编号查，没有任务编号的按提交时间查）是否创建了任务、是否扣费；确认都没扣费后重新运行 acp paid release <target> --project <project_id> --reason '…' --verified-no-charge '<你核对了哪些任务、看到什么>'；核对不清楚就问用户，不要放行。");
      const id = `paidrel_${randomUUID()}`, ids = blocking.map(item => item.row.submission_id);
      this.db.prepare(`INSERT INTO paid_stop_releases (release_id,project_id,target_key,blocker,cleared_json,reason,evidence,health_json,actor_json,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)`)
        .run(id, input.project_id, input.target_key, blocker, JSON.stringify(ids), input.reason.slice(0, 500), evidence ? evidence.slice(0, 1000) : null,
          JSON.stringify(input.health), JSON.stringify(input.actor), nowIso());
      return { project_id: input.project_id, target_key: input.target_key, release_id: id, blocker,
        cleared: blocking.map(item => ({ submission_id: item.row.submission_id, outcome: item.outcome as "failed" | "canceled" | "unknown" | "pending", definite: item.definite })),
        evidence_recorded: Boolean(evidence), health: input.health, cap: this.capView(policy, this.domainOfTarget(input.target_key), this.stats(input.project_id, input.target_key)) };
    });
  }

  /** A human grants extra submissions to one target (1-10 per grant). There is no HTTP route for this in P2. */
  grantOverride(input: { project_id: string; target_key: string; extra_submissions: number; reason: string; actor: { kind: "human"; surface: string } }): string {
    if (this.zeroPaidActive()) {
      throw new PlatformError("PAID_AUTHORIZATION_REQUIRED", "零付费硬隔离已开启，禁止增加付费提交额度", "零付费模式禁止任何付费授权与额度覆盖。", 403);
    }
    if (!this.ready()) throw new PlatformError("ADAPTER_UNAVAILABLE", "付费提交账本尚未迁移", "应用版本化迁移 0047。", 503);
    if (PRODUCT_CAPS[this.domainOfTarget(input.target_key)] !== undefined) throw denialFor('cap_exceeded','产品次数不能加额；由用户在页面不认可开启新轮，图片另建作品',this.domainOfTarget(input.target_key));
    const id = `paidcap_${randomUUID()}`;
    this.tx(() => this.db.prepare("INSERT INTO paid_cap_overrides (override_id,project_id,target_key,extra_submissions,reason,actor_json,created_at) VALUES (?,?,?,?,?,?,?)")
      .run(id, input.project_id, input.target_key, input.extra_submissions, input.reason, JSON.stringify(input.actor), nowIso()));
    return id;
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Per-Store registry (bootstrap installs; nothing is gated without it)
// ---------------------------------------------------------------------------------------------------------------------------------------------
const gates = new WeakMap<Store, PaidSubmissionGate>();
export function installPaidSubmissionGate(store: Store, options: { dataDir: string; workspaceDir?: string; zeroPaidMode?: boolean; env?: NodeJS.ProcessEnv }): PaidSubmissionGate {
  const gate = new PaidSubmissionGate(store, options);
  gates.set(store, gate);
  return gate;
}
export const paidGateFor = (store: Store): PaidSubmissionGate | null => gates.get(store) ?? null;
export function uninstallPaidSubmissionGate(store: Store): void { gates.delete(store); }
