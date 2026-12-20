/** `acp mv` graph builders: the H3 single-shot workflow node, its shared material nodes and the native_av review nodes, as idempotent graph patches.
 * Pure functions plus one patch applier; the node shapes follow the prototype build_patch.mjs / build_review_patch.mjs. */
import { type MVAspectRatio } from '@acp/contract/video';
import { GraphPatch, portsForNodeConfig, type GraphNode } from '@acp/contract';
import { normalizeCanonicalGraphNode } from '@acp/sdk/node-config-compat';
import { MvRefusal, canonicalJson, errorStatus, type Json } from './mv-core.ts';
import type { MvApi } from './mv-api.ts';

/** What the patch appliers need of the Runtime: read the graph, apply a patch (pass `deps.api`). */
export type GraphPatchApi = Pick<MvApi, 'getGraph' | 'applyGraphPatch'>;

/** H3 ~1MP shot dimensions (short side 768): 9:16 768x1344, 16:9 1344x768. The sample IS the final (an approved sample is adopted, never regenerated), so there is one size. The deliver crop is 756x1344 / 1344x756. */
export const MV_SAMPLE_DIMENSIONS: Record<MVAspectRatio, { width: number; height: number }> = { '9:16': { width: 768, height: 1344 }, '16:9': { width: 1344, height: 768 } };
/** The account's own "MV制作｜歌曲片段生成镜头（H3）" apps (runninghub-owned-workflows.json). International is the default site. */
export const MV_H3_CLOUD_WORKFLOWS = { international: '2109164092769796097', cn: '2107818505864302593' } as const;
export type MvSite = keyof typeof MV_H3_CLOUD_WORKFLOWS;
/** Where a run's shots execute: a RunningHub site, or this machine's ComfyUI (`--site local`: inline only, free, outside the paid gate; docs/portable-workflows-inline-capabilities.md section 2). */
export const MV_LOCAL = 'local' as const;
export type MvTarget = MvSite | typeof MV_LOCAL;
export const isLocalTarget = (target: MvTarget): target is typeof MV_LOCAL => target === MV_LOCAL;
/** The saved cloud workflow of a cloud site (it keys the cost estimate); this machine has none. */
export const savedCloudWorkflowId = (target: MvTarget): string | null => isLocalTarget(target) ? null : MV_H3_CLOUD_WORKFLOWS[target];
export const mvTargetLabel = (target: MvTarget): string => isLocalTarget(target) ? '本机' : target === 'cn' ? '国内站' : '国际站';
/** The node parameters that make a node run the platform's MV shot graph on this machine: the same as the Runtime's `inlineNodeParams(kind, bindingId, null)` (tests/mv-cli-local-runner.test.ts holds the two equal) and no `runninghub_*` key at all. */
export const localInlineParams = (bindingId: string): Json => ({ backend: 'comfyui', preferred_backend: 'comfyui', execution_backend: 'comfyui', inline_target: 'local', inline_graph_ref: { kind: 'mv_shot', binding_id: bindingId } });
export const MV_H3_UNET = 'MiniMax-H3-Ref2VA-int8-convrot.safetensors';

/** Node ids are lower-case, digits and underscore (shot ids may carry capitals and hyphens). */
export const nodeSlug = (value: string): string => value.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');

export function materialNode(id: string, title: string, typeId: 'material.image' | 'material.audio' | 'material.text' | 'material.video', config: Json, materialId: string): GraphNode {
  return { id, kind: 'material', title, type_id: typeId, config_version: 1, config, material_id: materialId, params: {}, ports: portsForNodeConfig(typeId, config) } as unknown as GraphNode;
}
export const imageConfig = (aspect: MVAspectRatio) => ({ mode: 'import', prompt: '', aspect_ratio: aspect, ...MV_SAMPLE_DIMENSIONS[aspect], output_count: 1 });

export interface H3NodeInput {
  nodeId: string; title: string; workflow: { workflow_id: string; revision: number; io_schema: unknown; provider_prompt_sha256: string }; site: MvTarget; aspect: MVAspectRatio;
  samplingFrames: number; seed: number; songId: string;
  /** The aspect-scoped paid shot id (`9x16.S1`, mvPaidShotId): the server counts the 3 versions per shot and aspect against it. */
  shotId: string;
  /** `sample` (default) or `final`: a final re-generates the approved sample at the larger size and names the user's sample approval. */
  stage?: 'sample' | 'final'; size?: { width: number; height: number }; finalApprovalId?: string;
  window: { start_frame: number; end_frame: number };
  /** Only for song_mix sing shots: the bound parent (the Runtime re-derives the PCM from the finalized SongVersion). */
  sourceWindow?: { material_id: string; sha256: string; start_frame: number; end_frame: number };
  parent?: { song_id: string; version_id: string; material_id: string; audio_sha256: string; clip_sha256: string; clip_pcm_sha256: string };
  performerDescription?: string;
  /** Set when this site runs the platform's own MV shot graph inline (docs/portable-workflows-inline-capabilities.md): the capability binding and the site's inline carrier (null on this machine: no carrier). Absent: the saved cloud workflow. */
  inline?: { binding_id: string; carrier_workflow_id: string | null };
}
export function h3WorkflowNode(input: H3NodeInput): GraphNode {
  const { width, height } = input.size ?? MV_SAMPLE_DIMENSIONS[input.aspect], L = input.samplingFrames, delivered = input.window.end_frame - input.window.start_frame, stage = input.stage ?? 'sample';
  if (stage === 'final' && !input.finalApprovalId) throw new Error('MV 成片节点必须带用户认可样片的 approval_id');
  const local = isLocalTarget(input.site);
  if (local && !input.inline) throw new Error('本机 MV 镜头只有内联路线（本机没有已保存的工作流）');
  const instanceOverrides = { width, height, length: L, seed: input.seed, unet: MV_H3_UNET, delivery_frames: delivered, delivery_duration_seconds: delivered / 24 };
  const carrier = local ? null : input.inline ? input.inline.carrier_workflow_id : savedCloudWorkflowId(input.site);
  if (!local && !carrier) throw new Error(`${input.site} 站的 MV 镜头节点缺少载体工作流`);
  // A local node names no RunningHub workflow, region or submit mode: the cloud runner, the paid gate and the queue placement all key on those.
  const config = local
    ? { workflow_id: input.workflow.workflow_id, workflow_revision: input.workflow.revision, io_schema: input.workflow.io_schema, backend_id: 'comfyui', instance_overrides: instanceOverrides }
    : { workflow_id: input.workflow.workflow_id, workflow_revision: input.workflow.revision, runninghub_workflow_id: carrier, runninghub_region: input.site,
      io_schema: input.workflow.io_schema, backend_id: 'runninghub', instance_overrides: instanceOverrides };
  const params: Json = {
    expected_provider_prompt_sha256: input.workflow.provider_prompt_sha256,
    ...(input.performerDescription ? { mv_performer_description: input.performerDescription } : {}),
    ...(input.inline ? local ? localInlineParams(input.inline.binding_id) : { runninghub_submit_mode: 'inline', runninghub_inline_graph_ref: { kind: 'mv_shot', binding_id: input.inline.binding_id } } : {}),
    singing_execution: { workflow_id: 'h3_singing_single', profile: 'official20', purpose: 'production', sampling_frames: L, context_frames: 0, delivery_frames: delivered, source_start_frame: input.window.start_frame, source_end_frame: input.window.end_frame, stage_map_required: false, output_audio: 'silent' },
    video_generation_stage: { stage },
    paid_target: { song_id: input.songId, shot_id: input.shotId, stage: stage === 'final' ? 'final' : 'video' },
    ...(stage === 'final' ? { mv_final_approval_id: input.finalApprovalId } : {}),
  };
  if (input.sourceWindow) params.singing_source_window = input.sourceWindow;
  if (input.parent) params.singing_source_window = { parent_song_id: input.parent.song_id, parent_version_id: input.parent.version_id, parent_material_id: input.parent.material_id, parent_audio_sha256: input.parent.audio_sha256,
    clip_sha256: input.parent.clip_sha256, clip_pcm_sha256: input.parent.clip_pcm_sha256, source_start_frame: input.window.start_frame, source_end_frame: input.window.end_frame };
  return { id: input.nodeId, kind: 'workflow', title: input.title, type_id: 'workflow.new', config_version: 1, config, params, ports: portsForNodeConfig('workflow.new', config) } as unknown as GraphNode;
}

/** native_av Judge node of a review target: goal-only criteria, never facts about the candidate. */
export function judgeNodes(input: { videoNode: string; judgeNode: string; materialId: string; title: string; judgeTitle: string; aspect: MVAspectRatio; width: number; height: number; durationSeconds: number; goal: string; criteria: string; refs?: string[] }): { nodes: GraphNode[]; edges: Json[] } {
  const videoConfig = { mode: 'import', prompt: '', aspect_ratio: input.aspect, width: input.width, height: input.height, duration_seconds: input.durationSeconds, output_count: 1 };
  const judgeConfig = { goal_template: input.goal, skill_ids: ['media-review'], reference_material_ids: input.refs ?? [], criteria_text: input.criteria, review_mode: 'native_av' };
  return {
    nodes: [
      { id: input.videoNode, kind: 'material', title: input.title, type_id: 'material.video', config_version: 1, config: videoConfig, material_id: input.materialId, params: {}, ports: portsForNodeConfig('material.video', videoConfig) } as unknown as GraphNode,
      { id: input.judgeNode, kind: 'agent', title: input.judgeTitle, type_id: 'agent.judge', config_version: 1, config: judgeConfig, params: {}, ports: portsForNodeConfig('agent.judge', judgeConfig) } as unknown as GraphNode,
    ],
    edges: [{ id: `${input.judgeNode}_e_candidate`, from_node: input.videoNode, from_port: 'video', to_node: input.judgeNode, to_port: 'candidate' }],
  };
}

const sameNode = (have: Json, want: GraphNode): boolean => have.type_id === want.type_id && (have.material_id ?? null) === ((want as Json).material_id ?? null) && canonicalJson(have.config ?? null) === canonicalJson((want as Json).config ?? null)
  && canonicalJson(have.params?.paid_target ?? null) === canonicalJson((want.params as Json | undefined)?.paid_target ?? null);
const graphConflict = (what: string, id: string): MvRefusal => new MvRefusal('MV_GRAPH_CONFLICT', `项目图里已有${what} ${id}，内容与本次不同；不覆盖`, '这个项目图被人改过或来自另一次运行：新开一次 MV 运行（新的 --run-root）；不要手工改 MV 项目的图。', { id });

/** Removes one node and every edge that touches it in a single patch (a 409 revision race re-reads and tries again). Only for a node nothing was authorized or run on:
 * the caller has checked that. Returns false when the node is not in the graph any more. */
export async function removeNodeWithEdges(api: GraphPatchApi, projectId: string, nodeId: string, note: string): Promise<boolean> {
  for (let attempt = 0; attempt < 6; attempt++) {
    const graph = await api.getGraph(projectId);
    if (!(graph.nodes ?? []).some((n: Json) => n.id === nodeId)) return false;
    const touching = (graph.edges ?? []).filter((e: Json) => e.from_node === nodeId || e.to_node === nodeId);
    const patch = GraphPatch.parse({ base_revision: graph.revision, ops: [...touching.map((e: Json) => ({ op: 'remove_edge', edge_id: e.id })), { op: 'remove_node', node_id: nodeId }], note });
    try { await api.applyGraphPatch(projectId, patch); return true; }
    catch (error) { if (errorStatus(error) === 409 && attempt < 5) continue; throw error; }
  }
  throw new Error('图修订持续冲突，稍后重试');
}

/**
 * Adds the wanted nodes and edges that the project graph does not have yet (matched by id). An existing node with the same id but different content is a
 * conflict, never an overwrite. A 409 revision race re-reads the graph and tries again.
 */
export async function applyIdempotentPatch(api: GraphPatchApi, projectId: string, wanted: { nodes: GraphNode[]; edges: Json[] }, note: string): Promise<{ revision: number; added_nodes: string[]; added_edges: string[] }> {
  const nodes = wanted.nodes.map(node => normalizeCanonicalGraphNode(node));
  for (let attempt = 0; attempt < 6; attempt++) {
    const graph = await api.getGraph(projectId);
    const haveNodes = new Map<string, Json>((graph.nodes ?? []).map((n: Json) => [n.id, n])), haveEdges = new Map<string, Json>((graph.edges ?? []).map((e: Json) => [e.id, e]));
    const ops: Json[] = [], addedNodes: string[] = [], addedEdges: string[] = [];
    for (const node of nodes) {
      const have = haveNodes.get(node.id);
      if (!have) { ops.push({ op: 'add_node', node }); addedNodes.push(node.id); }
      else if (!sameNode(have, node)) throw graphConflict('节点', node.id);
    }
    for (const edge of wanted.edges) {
      const have = haveEdges.get(edge.id);
      if (!have) { ops.push({ op: 'add_edge', edge }); addedEdges.push(edge.id); }
      else if (have.from_node !== edge.from_node || have.from_port !== edge.from_port || have.to_node !== edge.to_node || have.to_port !== edge.to_port) throw graphConflict('连线', edge.id);
    }
    if (!ops.length) return { revision: graph.revision, added_nodes: [], added_edges: [] };
    const patch = GraphPatch.parse({ base_revision: graph.revision, ops, note });
    try {
      const patched = await api.applyGraphPatch(projectId, patch);
      return { revision: patched.revision ?? graph.revision + 1, added_nodes: addedNodes, added_edges: addedEdges };
    } catch (error) { if (errorStatus(error) === 409 && attempt < 5) continue; throw error; }
  }
  throw new Error('图修订持续冲突，稍后重试');
}
