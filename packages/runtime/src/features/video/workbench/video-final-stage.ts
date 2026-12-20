import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { PlatformError, VideoSampleApproval } from '@acp/contract';
import { planVideoStageDimensions, validateVideoGenerationStage, videoConfigurationSha256, type VideoConfiguration } from '@acp/adapter-comfyui';

/**
 * The final stage of a standalone video shot (docs/product-spec.md 4.2): every shot is generated once at ~1MP (768 px short side), so the sample the user approved on the web page IS
 * the final: the Runtime adopts the approved sample's video as the final (no second generation, no extra cost). This module holds the pure parts: how a sample and its final are
 * compared, the stored approval, and the gate that verifies the approval chain (adoption runs it with the final being the sample's own configuration; an older ~0.7MP final node
 * that was already prepared still goes through it before it reaches the provider). It never trusts a request: everything comes from the approval row, the sample's own gate receipt
 * and the effective graph.
 */
export const VIDEO_PAGE_ACTOR = { kind: 'human', surface: 'video_workspace_page', identity: 'user-web-video-workspace' } as const;
const fail = (message: string, code: ConstructorParameters<typeof PlatformError>[0] = 'GRAPH_CONFLICT', status = 409): never => {
  throw new PlatformError(code, message, '成片就是用户认可的样片本身（约1MP）；样片不符或认可缺失时重新准备样片并请用户认可。', status);
};

type Graph = Record<string, { class_type: string; inputs: Record<string, unknown>; _meta?: unknown }>;
/** A graph field a sample and its final are allowed to differ in: the frame size, and the provider-side file name of the (byte-identical, SHA-pinned) first frame. */
export interface VolatileField { node_id: string; field: string }

/** The graph without the volatile fields. What is left is the shot's content (prompt, seed, steps, duration, model and every connection). */
export function stripVolatile(graph: Graph, fields: readonly VolatileField[]): Graph {
  const copy = structuredClone(graph);
  for (const { node_id: nodeId, field } of fields) {
    if (!copy[nodeId]) fail('视频图缺少登记的算子，无法比较样片与成片');
    delete copy[nodeId]!.inputs[field];
  }
  return copy;
}

export const contentConfiguration = (width: number, height: number, graph: Graph, fields: readonly VolatileField[]): VideoConfiguration =>
  ({ width, height, graph: stripVolatile(graph, fields) as never });

/** The size the stage gate plans for a final from the same real source (reference image or text-route frame): the same ~1MP size as the sample, because the sample is the final. */
export function plannedFinalSize(reference: { width: number; height: number }, stride: number): { width: number; height: number } {
  const size = planVideoStageDimensions(reference.width, reference.height, 'final', stride);
  return { width: size.width, height: size.height };
}

/** What the approval row has to carry, derived from the sample's own gate receipt (the configuration the provider was asked to run). */
export function approvalFacts(receipt: Record<string, unknown>, stride: number, fields: readonly VolatileField[]): {
  sourceSha256: string; sampleConfigurationSha256: string; finalConfigurationSha256: string; finalSize: { width: number; height: number }; reference: { width: number; height: number };
} {
  const configuration = receipt.configuration as { width?: unknown; height?: unknown; graph?: Graph } | undefined;
  if (receipt.stage !== 'sample' || typeof receipt.source_sha256 !== 'string' || !configuration?.graph || !Number.isSafeInteger(configuration.width) || !Number.isSafeInteger(configuration.height))
    return fail('样片的闸门回执不完整，无法认可：重新准备并生成样片');
  const text = receipt.input_mode === 'text', source = receipt.source as { width?: unknown; height?: unknown } | null | undefined, route = receipt.text_route as { aspect_width?: unknown; aspect_height?: unknown } | undefined;
  const reference = text ? { width: Number(route?.aspect_width), height: Number(route?.aspect_height) } : { width: Number(source?.width), height: Number(source?.height) };
  if (!Number.isSafeInteger(reference.width) || !Number.isSafeInteger(reference.height) || reference.width <= 0 || reference.height <= 0) return fail('样片的闸门回执缺少真实来源尺寸，无法规划成片尺寸');
  const finalSize = plannedFinalSize(reference, stride), graph = configuration.graph;
  return {
    sourceSha256: receipt.source_sha256, reference, finalSize,
    sampleConfigurationSha256: videoConfigurationSha256(contentConfiguration(configuration.width as number, configuration.height as number, graph, fields)),
    finalConfigurationSha256: videoConfigurationSha256(contentConfiguration(finalSize.width, finalSize.height, graph, fields)),
  };
}

export interface ApprovalRow {
  approval_id: string; project_id: string; shot_id: string; job_id: string; node_id: string; node_run_id: string; sample_material_id: string; sample_video_sha256: string;
  source_sha256: string; sample_configuration_sha256: string; approved_final_configuration_sha256: string; final_width: number; final_height: number; note: string | null; actor_json: string; created_at: string;
}
export const hasApprovalTable = (db: DatabaseSync): boolean => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='video_sample_approvals'").get());
export const approvalView = (row: ApprovalRow): VideoSampleApproval => VideoSampleApproval.parse({
  approval_id: row.approval_id, project_id: row.project_id, shot_id: row.shot_id, job_id: row.job_id, node_run_id: row.node_run_id, sample_material_id: row.sample_material_id,
  sample_sha256: row.sample_video_sha256, final_size: { width: row.final_width, height: row.final_height }, note: row.note, created_at: row.created_at,
});
export function listApprovals(db: DatabaseSync, projectId: string): ApprovalRow[] {
  return hasApprovalTable(db) ? db.prepare('SELECT * FROM video_sample_approvals WHERE project_id=? ORDER BY created_at, rowid').all(projectId) as unknown as ApprovalRow[] : [];
}
export function getApproval(db: DatabaseSync, projectId: string, approvalId: string): ApprovalRow | undefined {
  return hasApprovalTable(db) ? db.prepare('SELECT * FROM video_sample_approvals WHERE project_id=? AND approval_id=?').get(projectId, approvalId) as unknown as ApprovalRow | undefined : undefined;
}
export function approvalForRun(db: DatabaseSync, projectId: string, nodeRunId: string): ApprovalRow | undefined {
  return hasApprovalTable(db) ? db.prepare('SELECT * FROM video_sample_approvals WHERE project_id=? AND node_run_id=?').get(projectId, nodeRunId) as unknown as ApprovalRow | undefined : undefined;
}
export function sampleReceipt(db: DatabaseSync, projectId: string, runId: string): Record<string, unknown> | undefined {
  const row = db.prepare('SELECT receipt_json FROM video_stage_runtime_gates WHERE project_id=? AND run_id=?').get(projectId, runId);
  return row ? JSON.parse(String(row.receipt_json)) as Record<string, unknown> : undefined;
}

/**
 * The final-stage gate, called right before the provider creates the task. The approval row is the user's page decision; every other input is the sample's
 * own stored receipt or the effective graph. Throws unless the final is exactly what the user approved: the same source, the same content configuration,
 * the planned size (the sample's own), and sample bytes that still match what the user watched.
 */
export function authorizeFinalStage(db: DatabaseSync, args: {
  projectId: string; shotId: string; approvalId: string; sourceSha256: string; reference: { width: number; height: number }; stride: number;
  finalConfiguration: { width: number; height: number; graph: Graph }; sampleBytesSha256: (materialId: string) => string; fields: readonly VolatileField[];
}): { approval: ApprovalRow; gate: ReturnType<typeof validateVideoGenerationStage>; sampleReceipt: Record<string, unknown> } {
  const approval = getApproval(db, args.projectId, args.approvalId);
  if (!approval) return fail('成片缺少用户对样片的认可记录：用户在视频页面认可样片后才能生成成片', 'VALIDATION_FAILED', 422);
  if (approval.shot_id !== args.shotId) fail('这条样片认可属于另一个镜头，不能用于本镜头的成片');
  const receipt = sampleReceipt(db, args.projectId, approval.node_run_id);
  if (!receipt) return fail('被认可的样片没有闸门回执，成片不能生成');
  const sample = receipt.configuration as { width: number; height: number; graph: Graph };
  if (receipt.stage !== 'sample' || receipt.source_sha256 !== args.sourceSha256 || approval.source_sha256 !== args.sourceSha256) fail('成片的来源与被认可的样片不同：重新准备样片并请用户认可');
  if (args.sampleBytesSha256(approval.sample_material_id) !== approval.sample_video_sha256) fail('被认可的样片文件已经不是用户看过的版本，成片不能生成');
  const gate = validateVideoGenerationStage({ stage: 'final', source_sha256: args.sourceSha256, approval_id: approval.approval_id },
    contentConfiguration(args.finalConfiguration.width, args.finalConfiguration.height, args.finalConfiguration.graph, args.fields), {
      current_source_sha256: args.sourceSha256, reference_width: args.reference.width, reference_height: args.reference.height,
      sample: { verified: true, video_sha256: approval.sample_video_sha256, source_sha256: args.sourceSha256, configuration: contentConfiguration(sample.width, sample.height, sample.graph, args.fields) },
      human_approval: {
        approval_id: approval.approval_id, decision: 'approved', actor_type: 'human_user', origin: 'interactive_user_decision', user_id: VIDEO_PAGE_ACTOR.identity, user_event_id: approval.approval_id,
        active: true, sample_video_sha256: approval.sample_video_sha256, sample_configuration_sha256: approval.sample_configuration_sha256,
        approved_final_configuration_sha256: approval.approved_final_configuration_sha256, source_sha256: args.sourceSha256,
      },
    }, args.stride);
  return { approval, gate, sampleReceipt: receipt };
}

export const sha256Hex = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');
