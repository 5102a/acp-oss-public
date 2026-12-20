import { materialUsableInProject } from '../../assets/material-library.ts';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { PrepareImageRegionEditInput, type ImageRegionEditBindingCatalog } from '@acp/contract/image';
import { PlatformError, type GraphNode } from '@acp/contract';
import { nativeHighVerifiedCase, validateNativeHighBinaryMask, validateNativeHighCloudPrompt, validateNativeHighArtifacts } from '@acp/adapter-comfyui';
import { RunningHubWorkflowOwnershipRejectedError, type RunningHubClient, type RunningHubWorkflowPrompt } from '@acp/adapter-runninghub';
import type { Store } from '../../db.ts';
import type { WorkflowService, WorkflowDetail } from '../../workflows/workflow-service.ts';
import type { PortMaterial, NodeOutputs } from '../../execution/node-execution.ts';
import { snapshotHash } from '../../execution/json-snapshot.ts';
import { probeImageDimensions } from '../../media/image-dimensions.ts';
import { findCapabilityBinding, graphJsonSha256, regionEditInlineBindingId } from '../../execution/capability-inline-graphs.ts';

const conflict = (message: string): never => { throw new PlatformError('GRAPH_CONFLICT', message, '保留原素材、冻结图与任务；重新核验当前绑定，不自动重投。', 409); };
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
export const imageRegionEditBindingId = (region: 'cn' | 'international' | 'local', count: number) => `qwen21-native-high-${region}-${count}ref`;
export const imageRegionEditSources = (input: PrepareImageRegionEditInput) => [
  ['base_image', input.source], ['mask_image', input.mask], ...input.replacement_refs.map((ref, index) => [`reference_image_${index + 1}`, ref]),
] as Array<[string, { material_id: string; sha256: string }]>;

/** Read-only live qualification; a historical case alone never makes this route ready. */
export async function readImageRegionEditBinding(region: 'cn' | 'international', count: 1 | 2, client: RunningHubClient): Promise<ImageRegionEditBindingCatalog['bindings'][number]> {
  const evidence = nativeHighVerifiedCase(count, region);
  const row: ImageRegionEditBindingCatalog['bindings'][number] = { binding_id: imageRegionEditBindingId(region, count), title: `原生高分区域编辑（${count}参考/${region}）`,
    region, replacement_count: count, ready: false, reason: '公开快照不内置任何云端工作流或历史任务绑定；请先在自有账号完成资格核验', cloud_workflow_id: evidence?.workflow_id ?? '', evidence_task_id: evidence?.task_id ?? '',
    provider_prompt_sha256: null, observed_at: null, missing_nodes: [] };
  if (!evidence) return row;
  let stage = 'ownership';
  try {
    client.assertWorkflowOwnership({ workflowId: evidence.workflow_id });
    stage = 'prompt';
    const prompt = await client.getWorkflowPrompt(evidence.workflow_id);
    row.provider_prompt_sha256 = digest(Buffer.from(JSON.stringify(prompt)));
    row.observed_at = new Date().toISOString();
    validateNativeHighCloudPrompt(prompt, count);
    stage = 'nodes';
    row.missing_nodes = await client.missingWorkflowNodeTypes(prompt);
    row.ready = row.missing_nodes.length === 0;
    row.reason = row.ready ? '当前所有权、固定云图及节点目录已核验；历史案例不代表本次成片已验收' : `当前云端缺少节点：${row.missing_nodes.join('、')}`;
  } catch (error) { row.reason = error instanceof RunningHubWorkflowOwnershipRejectedError ? '该区域及参考数量的云工作流未通过当前自有工作流登记' :
    error instanceof PlatformError ? error.message : stage === 'nodes' ? '当前云端节点目录无法核验' : stage === 'prompt' ? '当前云端图读取失败，请核对本站凭据和服务' : '当前区域所有权尚未核验通过'; }
  return row;
}

export function validateImageRegionEditMaterials(store: Store, projectId: string, request: PrepareImageRegionEditInput, inputs: Record<string, PortMaterial>): void {
  const sources = imageRegionEditSources(request);
  if (!isDeepStrictEqual(Object.keys(inputs).sort(), sources.map(([port]) => port).sort())) conflict('区域编辑输入端口与冻结来源不一致');
  for (const [port, ref] of sources) {
    const actual = inputs[port]!, registered = store.getMaterialV2(ref.material_id);
    if (!registered || !materialUsableInProject(store, registered, projectId) || registered.type_id !== 'image' ||
        registered.sha256 !== ref.sha256 || actual.material_id !== ref.material_id || actual.mime_type !== registered.mime_type ||
        !actual.mime_type.startsWith('image/') || actual.bytes.length !== registered.size_bytes || digest(actual.bytes) !== ref.sha256)
      conflict(`区域编辑 ${port} 必须为本项目、公共图片或已精选资产的精确登记版本`);
    if ((port === 'base_image' || port === 'mask_image') && actual.mime_type !== 'image/png') conflict('区域编辑原图与蒙版必须为PNG');
    try { probeImageDimensions(actual.bytes, actual.mime_type, ref.sha256); }
    catch { conflict(`区域编辑 ${port} 必须为真实可读取图片`); }
  }
  try { validateNativeHighBinaryMask(inputs.base_image!.bytes, inputs.mask_image!.bytes); }
  catch (error) { conflict(`区域编辑蒙版无效：${error instanceof Error ? error.message : String(error)}`); }
}

/**
 * A workspace region edit, whatever markers it still carries: a node that names the region edit capability's graph (on a site or locally), carries the frozen request,
 * has a region-edit node id, or runs the native-high template with a workbench marker. The legacy executor never runs through an inline reference and has none of these.
 */
export function isWorkspaceRegionEdit(node: GraphNode, workflow: WorkflowDetail): boolean {
  const native = (workflow.doc.extra as { acp?: { implementation?: string } } | undefined)?.acp?.implementation === 'qwen21.native-high-refs.v7';
  const named = [node.params.runninghub_inline_graph_ref, node.params.inline_graph_ref].some(ref => (ref as { kind?: unknown } | null | undefined)?.kind === 'region_edit');
  return named || node.params.workbench_region_edit !== undefined || node.id.startsWith('image_region_') ||
    native && (node.params.workbench_candidate !== undefined || node.params.workbench_request_sha256 !== undefined || node.params.workbench_binding !== undefined);
}
function frozenRegionEdit(workflows: WorkflowService, projectId: string, node: GraphNode, workflow: WorkflowDetail, inputs: Record<string, PortMaterial> | undefined): PrepareImageRegionEditInput | null {
  const native = (workflow.doc.extra as { acp?: { implementation?: string } } | undefined)?.acp?.implementation === 'qwen21.native-high-refs.v7';
  // Legacy GeneratedMediaExecutor owns its native-high input/QC gates and has no workbench markers.
  if (!isWorkspaceRegionEdit(node, workflow)) return null;
  const parsed = PrepareImageRegionEditInput.safeParse(node.params.workbench_region_edit);
  if (!parsed.success || !inputs) return conflict('区域编辑缺少原冻结请求或实际输入');
  // `local` (this machine's ComfyUI) has no saved workflow, so no case evidence: its node names the capability graph with `inline_target`/`inline_graph_ref` and has no runninghub_* key.
  const request = parsed.data, count = request.replacement_refs.length, evidence = request.region === 'local' ? undefined : nativeHighVerifiedCase(count, request.region), local = request.region === 'local';
  if (request.region !== 'local' && !evidence) conflict('公开快照不内置云端区域编辑工作流或历史任务绑定；请先在自有账号完成资格核验');
  const first = workflows.getStore().db.prepare(`SELECT candidate.value AS node_json FROM graph_revisions AS revision, json_each(revision.graph_json, '$.nodes') AS candidate
    WHERE revision.project_id=? AND json_extract(candidate.value, '$.id')=? ORDER BY revision.revision ASC LIMIT 1`).get(projectId, node.id) as { node_json: string } | undefined;
  const original = first ? JSON.parse(first.node_json) as GraphNode : null;
  // The route the node was prepared for (the case's saved workflow, or the platform's canonical graph inline) is part of its immutable snapshot.
  const inline = node.params.runninghub_submit_mode === 'inline';
  const frozenKeys = ['workflow_id', 'workflow_revision', 'expected_provider_prompt_sha256', 'runninghub_submit_mode', 'runninghub_workflow_id',
    ...(local ? ['inline_target', 'backend', 'preferred_backend', 'execution_backend'] : [])];
  if (!original || !isDeepStrictEqual(original.params.workbench_region_edit, request) || !isDeepStrictEqual(original.ports, node.ports) ||
      frozenKeys.some(key => original.params[key] !== node.params[key]) ||
      !isDeepStrictEqual(original.params.runninghub_inline_graph_ref, node.params.runninghub_inline_graph_ref) || !isDeepStrictEqual(original.params.inline_graph_ref, node.params.inline_graph_ref))
    conflict('区域编辑与首次准备的不可变图快照不一致');
  if (local) {
    // A local node names the capability's canonical graph for this machine: the hash pinned in it is the repo graph's, it runs on ComfyUI and carries no RunningHub parameter at all.
    const def = findCapabilityBinding({ kind: 'region_edit', binding_id: regionEditInlineBindingId('local', count) });
    if (!def || node.params.inline_target !== 'local' || !isDeepStrictEqual(node.params.inline_graph_ref, { kind: 'region_edit', binding_id: def.binding_id }) ||
        node.params.expected_provider_prompt_sha256 !== graphJsonSha256(def.graph()) || ['backend', 'preferred_backend', 'execution_backend'].some(key => node.params[key] !== 'comfyui') ||
        Object.keys(node.params).some(key => key.startsWith('runninghub_')))
      conflict('区域编辑本机内联节点的原件图引用、哈希或目标与平台原件图不一致');
  } else if (inline) {
    // An inline node names the capability's canonical graph, which is a repo resource: its hash must be the one pinned in the node, and the workflow id is only the site's carrier.
    const def = findCapabilityBinding({ kind: 'region_edit', binding_id: regionEditInlineBindingId(request.region, count) });
    if (!def || !isDeepStrictEqual(node.params.runninghub_inline_graph_ref, { kind: 'region_edit', binding_id: def.binding_id }) ||
        node.params.expected_provider_prompt_sha256 !== graphJsonSha256(def.graph()) || typeof node.params.runninghub_workflow_id !== 'string' || !/^\d{12,25}$/.test(node.params.runninghub_workflow_id))
      conflict('区域编辑内联节点的原件图引用、哈希或载体与平台原件图不一致');
  } else if (node.params.runninghub_inline_graph_ref !== undefined || node.params.runninghub_submit_mode !== undefined) conflict('区域编辑节点的提交方式无效');
  if (node.id !== 'image_region_' + snapshotHash(request.idempotency_key).slice(0, 24) || node.params.workbench_candidate !== true ||
      node.params.type_id !== 'workflow.new' || node.params.workflow_id !== workflow.workflow_id || node.params.workflow_revision !== workflow.revision ||
      node.params.runninghub_region !== (local ? undefined : request.region) || (!inline && !local && node.params.runninghub_workflow_id !== evidence!.workflow_id) ||
      node.params.workbench_request_sha256 !== snapshotHash(request) || node.params.workbench_binding !== imageRegionEditBindingId(request.region, count) ||
      node.params.workbench_source_port !== 'base_image' || node.params.workbench_prompt_port !== 'prompt' ||
      !isDeepStrictEqual(node.params.instance_overrides, { prompt: request.prompt, seed: request.seed, crop_size: request.crop_size }))
    conflict('区域编辑节点参数与原冻结请求不一致');
  const registered = workflows.nativeHighRefsBinding(projectId, workflow.workflow_id, workflow.revision, count, request.region);
  if (!isDeepStrictEqual(registered.doc, workflow.doc) || !isDeepStrictEqual(registered.io_schema, workflow.io_schema)) conflict('区域编辑工作流与原固定库修订不一致');
  validateImageRegionEditMaterials(workflows.getStore(), projectId, request, inputs);
  return request;
}

/** The canonical graph an inline node resolved to is the native-high template of its reference count, and the very version the node pinned when it was prepared. */
function assertInlineOriginal(request: PrepareImageRegionEditInput, node: GraphNode, original: RunningHubWorkflowPrompt): void {
  validateNativeHighCloudPrompt(original, request.replacement_refs.length);
  if (node.params.expected_provider_prompt_sha256 !== graphJsonSha256(original)) conflict('区域编辑原件图与准备时冻结版本不一致');
}

/**
 * The same gate for a local inline node, called by the local runner after it resolved and compiled the canonical graph and before anything is uploaded or any receipt
 * exists: the frozen request, the immutable node snapshot and the actual input bytes (as for a site), and the resolved original against the native-high template and the
 * hash pinned at prepare time. A node that is not a region edit passes untouched (the runner serves every local inline kind); one whose frozen request names a site is refused.
 */
export function validateImageRegionEditLocalSubmission(workflows: WorkflowService, projectId: string, node: GraphNode, workflow: WorkflowDetail,
  inputs: Record<string, PortMaterial>, original: RunningHubWorkflowPrompt): void {
  const request = frozenRegionEdit(workflows, projectId, node, workflow, inputs); if (!request) return;
  if (request.region !== 'local') conflict('区域编辑节点的冻结请求指向站点，不能在本机运行');
  assertInlineOriginal(request, node, original);
}

/**
 * Called before upload/receipt begin; never submits or changes provider state. `inlineOriginal` is the canonical graph of an inline node before it was compiled for the
 * site: the compiled graph (resource names mapped, catalog defaults filled) legitimately differs from the template, so the template check and the node-catalog read
 * (done by the compile itself) apply to the original instead of to what is sent.
 */
export async function validateImageRegionEditSubmission(workflows: WorkflowService, projectId: string, node: GraphNode, workflow: WorkflowDetail,
  inputs: Record<string, PortMaterial>, client: RunningHubClient, prompt: RunningHubWorkflowPrompt, inlineOriginal?: RunningHubWorkflowPrompt): Promise<void> {
  const request = frozenRegionEdit(workflows, projectId, node, workflow, inputs); if (!request) return;
  if (request.region === 'local') conflict('区域编辑本机节点不能走 RunningHub 提交');
  if (node.params.runninghub_submit_mode === 'inline') {
    if (!inlineOriginal) conflict('区域编辑内联节点缺少平台原件图');
    assertInlineOriginal(request, node, inlineOriginal as RunningHubWorkflowPrompt);
    return;
  }
  client.assertWorkflowOwnership({ workflowId: String(workflow.doc.runninghub_workflow_id) });
  validateNativeHighCloudPrompt(prompt, request.replacement_refs.length);
  if (node.params.expected_provider_prompt_sha256 !== digest(Buffer.from(JSON.stringify(prompt)))) conflict('区域编辑云端图与准备时冻结版本不一致');
  const missing = await client.missingWorkflowNodeTypes(prompt);
  if (missing.length) throw new PlatformError('ADAPTER_UNAVAILABLE', `当前云端缺少区域编辑节点：${missing.join('、')}`, '保留原绑定，恢复节点后重新核验；尚未上传或提交。', 503);
}

/** Applies equally to normal collection and recovery of the same provider task. */
export function validateImageRegionEditRecovery(workflows: WorkflowService, projectId: string, node: GraphNode, workflow: WorkflowDetail,
  inputs: Record<string, PortMaterial> | undefined): void {
  frozenRegionEdit(workflows, projectId, node, workflow, inputs);
}

/** The recovery check of a local inline run (a run that resumes from its frozen receipt, in the runner or after a Runtime restart): the same frozen-request gate, for a local request only. */
export function validateImageRegionEditLocalRecovery(workflows: WorkflowService, projectId: string, node: GraphNode, workflow: WorkflowDetail,
  inputs: Record<string, PortMaterial> | undefined): void {
  const request = frozenRegionEdit(workflows, projectId, node, workflow, inputs);
  if (request && request.region !== 'local') conflict('区域编辑节点的冻结请求指向站点，不能在本机恢复');
}

/** Keeps original pixel and latent validation after all six outputs are downloaded. */
export function validateImageRegionEditOutputs(workflows: WorkflowService, projectId: string, node: GraphNode, workflow: WorkflowDetail,
  inputs: Record<string, PortMaterial> | undefined, outputs: NodeOutputs): void {
  const request = frozenRegionEdit(workflows, projectId, node, workflow, inputs); if (!request) return;
  try {
    const proof = validateNativeHighArtifacts(inputs!.base_image!.bytes, inputs!.mask_image!.bytes, outputs, request.crop_size);
    for (const output of Object.values(outputs)) output.metadata = { ...output.metadata, image_region_edit: { request_sha256: snapshotHash(request),
      sources: Object.fromEntries(imageRegionEditSources(request)), ...proof } };
  } catch (error) { throw new PlatformError('GRAPH_INVALID', `区域编辑产物未通过原生高分门禁：${error instanceof Error ? error.message : String(error)}`, '保留原任务和六项实际产物；只对账，不重新生成或跳过像素/latent验证。', 502); }
}
