import type { DatabaseSync } from "node:sqlite";
import { PlatformError } from "@acp/contract";
import { planVideoStageDimensions, validateVideoGenerationStage, videoConfigurationSha256, withinVideoPixelBudget, type VideoConfiguration } from "@acp/adapter-comfyui";

/**
 * The final stage of an MV shot (docs/product-spec.md 3.6). Every shot is generated once at ~1MP (768x1344 for 9:16), so after the user approves the sample MV each approved sample
 * shot is adopted as the final (the CLI moves the shot to its final stage keeping the approved version; nothing is generated again, no extra cost). This module holds what the
 * sample-approval click and the provider-submit gate share: how a sample and its final are compared, the stored approval row, and the final-stage validation (the submit gate stays
 * for an older final node that was already prepared at a larger size). Nothing here trusts a request: the facts come from the sample's own stored gate receipt
 * (video_stage_runtime_gates) and the approval row the Runtime wrote when the user approved.
 */
export const MV_STAGE_STRIDE = 32;
/** The H3 singing graph's loader fields whose values are provider-side upload names (they carry the run id, so a sample and its final never share them). */
const UPLOAD_NAME_FIELDS: ReadonlyArray<readonly [string, string]> = [["137", "image"], ["139", "image"], ["74", "audio"]];

type Graph = Record<string, { class_type: string; inputs: Record<string, unknown> }>;
const fail = (message: string, status = 409): never => {
  throw new PlatformError("GRAPH_CONFLICT", message, "成片就是用户认可的约1MP样片（不再重新生成）；一个旧的成片节点只能按该认可冻结的内容与尺寸生成；样片不符或认可缺失时重新准备样片并请用户认可。", status);
};

/** An MV shot node carries a per-shot paid target (`paid_target.shot_id`); music renders and other video nodes do not. */
export function isMvShotNode(node: { params: Record<string, unknown> }): boolean {
  const target = node.params.paid_target as { song_id?: unknown; shot_id?: unknown } | undefined;
  return Boolean(target) && typeof target!.song_id === "string" && typeof target!.shot_id === "string";
}
/** An MV final is declared by the CLI: it names the approval the Runtime stored when the user approved the sample MV, and its own paid target. */
export function isMvFinal(node: { params: Record<string, unknown> }): boolean {
  const target = node.params.paid_target as { stage?: unknown } | undefined, approval = node.params.mv_final_approval_id;
  return isMvShotNode(node) && typeof approval === "string" && approval.length > 0 && target?.stage === "final";
}

/** The shot's content without the frame size and without the upload names: what must be identical between an approved sample and its final. */
export function mvContentSha256(graph: Graph, execution: unknown): string {
  const copy = structuredClone(graph);
  const generator = copy["136"];
  if (generator) { delete generator.inputs.width; delete generator.inputs.height; }
  for (const [nodeId, field] of UPLOAD_NAME_FIELDS) if (copy[nodeId]) delete copy[nodeId]!.inputs[field];
  return videoConfigurationSha256({ graph: copy, execution });
}
/** The sample/final source identity: the registered inputs and the song binding, without volatile row fields (a song row's update time must not void an approval). */
export function mvSourceSha256(source: Record<string, unknown>): string {
  const song = source.song as Record<string, unknown> | undefined, version = source.version as Record<string, unknown> | undefined, parent = source.parent_material as Record<string, unknown> | undefined;
  const stable = { ...source,
    ...(song ? { song: { song_id: song.song_id, project_id: song.project_id, selected_version_id: song.selected_version_id, finalized_version_id: song.finalized_version_id } } : {}),
    ...(version ? { version: { version_id: version.version_id, song_id: version.song_id, content_sha256: version.content_sha256 } } : {}),
    ...(parent ? { parent_material: { material_id: parent.material_id, sha256: parent.sha256 } } : {}) };
  return videoConfigurationSha256(stable);
}

export interface MvSampleFacts {
  source_sha256: string; reference: { width: number; height: number }; sample_configuration: VideoConfiguration; sample_configuration_sha256: string;
  final_size: { width: number; height: number }; approved_final_configuration_sha256: string;
}
/** What the approval row carries, derived from the sample's stored gate receipt. A receipt written before MV extras existed cannot be approved: the shot is sampled again. */
export function mvSampleFacts(receipt: Record<string, unknown>): MvSampleFacts {
  const configuration = receipt.configuration as VideoConfiguration | undefined, content = receipt.mv_content_sha256, source = receipt.mv_source_sha256;
  const reference = (receipt.source as { reference_actual?: { width?: unknown; height?: unknown } } | undefined)?.reference_actual;
  if (receipt.stage !== "sample" || !configuration || !Number.isSafeInteger(configuration.width) || !Number.isSafeInteger(configuration.height)
    || typeof content !== "string" || typeof source !== "string" || !Number.isSafeInteger(reference?.width) || !Number.isSafeInteger(reference?.height))
    return fail("样片的闸门回执不完整（缺少内容摘要或真实参考尺寸）：重新生成这一镜头的样片，再请用户认可", 409);
  // The approved sample becomes the final as it is, so it must already be a final-quality (~1MP, short side 768) video: an older ~0.5MP sample is sampled again, never adopted.
  if (!withinVideoPixelBudget(configuration.width, configuration.height))
    return fail(`这个样片是旧的 ${configuration.width}x${configuration.height}（不到约1MP），不能直接定为成片：重新生成这一镜头的约1MP样片（短边768），再请用户认可`, 409);
  const ref = { width: reference!.width as number, height: reference!.height as number };
  const size = planVideoStageDimensions(ref.width, ref.height, "final", MV_STAGE_STRIDE);
  const sample = { ...configuration, h3_graph_content_sha256: content } as VideoConfiguration;
  const finalConfiguration = { ...sample, width: size.width, height: size.height } as VideoConfiguration;
  return { source_sha256: source, reference: ref, sample_configuration: sample, sample_configuration_sha256: videoConfigurationSha256(sample),
    final_size: { width: size.width, height: size.height }, approved_final_configuration_sha256: videoConfigurationSha256(finalConfiguration) };
}

export interface MvApprovalRow {
  approval_id: string; confirmation_id: string; song_id: string; aspect: string; project_id: string; shot_id: string; paid_shot_id: string; job_id: string; node_run_id: string;
  sample_material_id: string; sample_video_sha256: string; source_sha256: string; sample_configuration_sha256: string; approved_final_configuration_sha256: string;
  final_width: number; final_height: number; created_at: string;
}
export const hasMvApprovalTable = (db: DatabaseSync): boolean => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='mv_sample_approvals'").get());
export function getMvApproval(db: DatabaseSync, projectId: string, approvalId: string): MvApprovalRow | undefined {
  return hasMvApprovalTable(db) ? db.prepare("SELECT * FROM mv_sample_approvals WHERE project_id=? AND approval_id=?").get(projectId, approvalId) as unknown as MvApprovalRow | undefined : undefined;
}
export function sampleGateReceipt(db: DatabaseSync, projectId: string, nodeRunId: string): Record<string, unknown> | undefined {
  const row = db.prepare("SELECT receipt_json FROM video_stage_runtime_gates WHERE project_id=? AND run_id=?").get(projectId, nodeRunId);
  return row ? JSON.parse(String(row.receipt_json)) as Record<string, unknown> : undefined;
}

/** Marker the sample path adds to its stored receipt for MV shot nodes (equality of a re-run compares without them when the earlier receipt predates them). */
export const MV_RECEIPT_KEYS = ["mv_content_sha256", "mv_source_sha256"] as const;
export function withoutMvKeys(receipt: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(receipt).filter(([key]) => !(MV_RECEIPT_KEYS as readonly string[]).includes(key)));
}

/**
 * The final-stage gate of an MV shot, called right before the provider creates the task. Throws unless the final is exactly what the user approved: the approval row
 * belongs to this project and this shot, the sample bytes are still the ones the user watched, the source and content are the sample's, and only the size grew.
 */
export function authorizeMvFinal(db: DatabaseSync, args: {
  projectId: string; paidShotId: string; approvalId: string; sourceSha256: string; contentSha256: string; reference: { width: number; height: number };
  finalConfiguration: VideoConfiguration; sampleBytesSha256: (materialId: string) => string;
}): { approval: MvApprovalRow; gate: ReturnType<typeof validateVideoGenerationStage>; sampleReceipt: Record<string, unknown> } {
  const approval = getMvApproval(db, args.projectId, args.approvalId);
  if (!approval) throw new PlatformError("VALIDATION_FAILED", "MV 成片缺少用户对样片的认可记录：用户在 MV 页面认可样片后才能生成成片", "先请用户在 MV 页面「确认样片」。", 422);
  if (approval.paid_shot_id !== args.paidShotId) return fail("这条样片认可属于另一个镜头，不能用于本镜头的成片");
  const receipt = sampleGateReceipt(db, args.projectId, approval.node_run_id);
  if (!receipt) return fail("被认可的样片没有闸门回执，成片不能生成");
  const facts = mvSampleFacts(receipt);
  if (facts.source_sha256 !== args.sourceSha256 || approval.source_sha256 !== args.sourceSha256) return fail("成片的来源与被认可的样片不同：重新准备样片并请用户认可");
  if (receipt.mv_content_sha256 !== args.contentSha256) return fail("成片的内容配置与被认可的样片不同（提示词、种子、首帧或参数变了）：需要新样片和用户认可");
  if (args.sampleBytesSha256(approval.sample_material_id) !== approval.sample_video_sha256) return fail("被认可的样片文件已经不是用户看过的版本，成片不能生成");
  const gate = validateVideoGenerationStage({ stage: "final", source_sha256: args.sourceSha256, approval_id: approval.approval_id }, args.finalConfiguration, {
    current_source_sha256: args.sourceSha256, reference_width: args.reference.width, reference_height: args.reference.height,
    sample: { verified: true, video_sha256: approval.sample_video_sha256, source_sha256: args.sourceSha256, configuration: facts.sample_configuration },
    human_approval: {
      approval_id: approval.approval_id, decision: "approved", actor_type: "human_user", origin: "interactive_user_decision", user_id: "user-web-mv-pipeline", user_event_id: approval.confirmation_id,
      active: true, sample_video_sha256: approval.sample_video_sha256, sample_configuration_sha256: approval.sample_configuration_sha256,
      approved_final_configuration_sha256: approval.approved_final_configuration_sha256, source_sha256: args.sourceSha256,
    },
  }, MV_STAGE_STRIDE);
  return { approval, gate, sampleReceipt: receipt };
}
