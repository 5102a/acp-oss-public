import { createHash } from 'node:crypto';
import { PlatformError, SimpleMusicCandidateRequest, SongMaterialIdentity, type GraphNode } from '@acp/contract';
import type { PortMaterial } from '../execution/node-execution.ts';
import type { RuntimeService } from '../store.ts';
import { snapshotHash } from '../execution/json-snapshot.ts';
import { WorkflowService } from '../workflows/workflow-service.ts';
import { nativeComfyTemplate, assertNativeComfyOverrides } from './native-comfy-music-binding.ts';
import { assertInstrumentalRequest } from './instrumental-graph.ts';

const fail = (): never => { throw new PlatformError('GRAPH_CONFLICT', '普通音乐候选的原始请求、节点或输入字节不匹配', '保留原候选和Job，核对music_candidate_input，不补造创作审核。', 409); };

/** Only the explicit workbench path can omit a dossier; every legacy creation path keeps its admission. */
export function simpleMusicCandidateRequest(node: GraphNode, inputs: Record<string, PortMaterial>, style?: string, lyrics?: string) {
  const raw = node.params.workbench_music_candidate_input;
  if (raw === undefined) return null;
  const identity = SongMaterialIdentity.parse(raw), source = inputs.music_candidate_input;
  if (node.kind !== 'workflow' || !source || source.material_id !== identity.material_id || source.mime_type !== 'application/json'
    || source.bytes.length > 256 * 1024 || createHash('sha256').update(source.bytes).digest('hex') !== identity.sha256 || inputs.creative_dossier
    || node.params.normal_yue2_mode && node.params.normal_yue2_mode !== 'generate_new' || inputs.plan_bundle || inputs.edited_abc) fail();
  let parsed: unknown;
  try { parsed = JSON.parse(source!.bytes.toString('utf8')); } catch { return fail(); }
  const request = SimpleMusicCandidateRequest.parse(parsed), input = request.input;
  const paid = node.params.paid_target as { song_id?: unknown } | undefined;
  const values = node.params.instance_overrides as Record<string, unknown> | undefined;
  if (node.params.instrumental_yue2_binding_id !== undefined) {
    assertInstrumentalRequest(node, request);
    if (paid?.song_id !== request.song_id || node.params.workbench_song_id !== request.song_id || node.params.runninghub_instance_type !== input.instance_type
      || input.region && node.params.runninghub_region !== input.region || style !== undefined && style !== input.brief.style || lyrics !== undefined && lyrics !== input.lyrics) fail();
    return request;
  }
  const native = node.params.native_comfy_yue2_binding_id !== undefined;
  if (node.id !== 'music_simple_' + snapshotHash(input.idempotency_key).slice(0, 24) || paid?.song_id !== request.song_id
    || node.params.workbench_song_id !== request.song_id || (native ? node.params.native_comfy_yue2_binding_id : node.params.normal_yue2_cloud_v169_binding_id) !== input.binding_id
    || (!native && (values?.style !== input.brief.style || values?.lyrics !== input.lyrics || values?.seed !== input.seed || values?.cfg_scale !== input.cfg_scale))
    || (native && (!request.native_template || input.instance_type !== 'plus' || input.cfg_scale !== 1
      || createHash('sha256').update(JSON.stringify(request.native_template)).digest('hex') !== node.params.expected_provider_prompt_sha256))
    || node.params.runninghub_instance_type !== input.instance_type || input.region && node.params.runninghub_region !== input.region
    || style !== undefined && style !== input.brief.style || lyrics !== undefined && lyrics !== input.lyrics) fail();
  return request;
}

/** Read the exact Runtime-registered request, with project ownership and its actual bytes checked. */
export function readSimpleMusicCandidateInput(runtime: RuntimeService, project: string, node: GraphNode): PortMaterial | null {
  if (node.params.workbench_music_candidate_input === undefined) return null;
  const ref = SongMaterialIdentity.parse(node.params.workbench_music_candidate_input), material = runtime.getMaterialV2(ref.material_id), content = runtime.readMaterialV2Bytes(ref.material_id);
  if (material.project_id !== project || material.sha256 !== ref.sha256 || material.metadata_json.source !== 'music_workspace_candidate') fail();
  const source = { material_id: ref.material_id, mime_type: content.mime, bytes: content.bytes };
  const request = simpleMusicCandidateRequest(node, { music_candidate_input: source });
  if (request?.project_id !== project) fail();
  if (request!.native_template && node.params.instrumental_yue2_binding_id === undefined) {
    const workflow = new WorkflowService(runtime.getStore()).getWorkflow(project, String(node.params.workflow_id), Number(node.params.workflow_revision));
    const actual = assertNativeComfyOverrides(nativeComfyTemplate(workflow, request!.native_template as never), node.params.instance_overrides);
    if (actual.style !== request!.input.brief.style || actual.lyrics !== request!.input.lyrics || actual.seed !== request!.input.seed) fail();
  }
  return source;
}
