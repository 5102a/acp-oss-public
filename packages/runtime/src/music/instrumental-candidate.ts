import { GraphNode, PlatformError, PreparedSimpleMusicCandidate, SimpleMusicCandidateRequest, portsForNodeConfig, type PrepareSimpleMusicCandidateInput, type Song, type WorkflowIOSchema } from '@acp/contract';
import type { RuntimeService } from '../store.ts';
import type { GraphService } from '../graph-service.ts';
import { WorkflowService } from '../workflows/workflow-service.ts';
import { InlineCapabilityService } from '../workflows/inline-capability-service.ts';
import { capabilityBindingId, findCapabilityBinding, graphJsonSha256, inlineNodeParams } from '../execution/capability-inline-graphs.ts';
import { defaultRunningHubClient, type RunningHubClientResolver } from '../execution/runninghub-sites.ts';
import { assertZeroPaidAllowed } from '../execution/zero-paid-guard.ts';
import { assertInstrumentalRequest, instrumentalGraph, instrumentalWorkflow, type InstrumentalStage } from './instrumental-graph.ts';
import { SongProductionService } from './song-production-service.ts';

/** Three idempotent graph jobs: paid model plan -> free validated voice transfer -> paid native audio render. */
export async function prepareInstrumentalCandidate(runtime: RuntimeService, graph: GraphService, workflows: WorkflowService,
  projectId: string, nodeId: string, input: PrepareSimpleMusicCandidateInput, song: Song, region: 'cn' | 'international', clients: RunningHubClientResolver = defaultRunningHubClient) {
  assertZeroPaidAllowed('non_commercial_music_generation', `prepareInstrumentalCandidate(${song?.song_id ?? 'unknown'})`);
  const stages = ['music_plan', 'music_instrumental'] as const;
  const entries = await Promise.all(stages.map(stage => new InlineCapabilityService(runtime, clients).require(findCapabilityBinding({ kind: stage, binding_id: capabilityBindingId(stage, stage === 'music_plan' ? stage : `${stage}-5min`, region) })!, 'probe')));
  const request = SimpleMusicCandidateRequest.parse({ project_id: projectId, song_id: song.song_id, input, creative_review: 'not_reviewed', native_template: instrumentalGraph('music_instrumental') });
  const config = (stage: InstrumentalStage, index: number, workflow: { workflow_id: string; revision: number; io_schema: WorkflowIOSchema }) => {
    const id = stage === 'music_plan' ? nodeId.replace('music_simple_', 'music_plan_') : nodeId;
    const overrides = { style: input.brief.style, lyrics: input.lyrics, seed: input.seed, score_prefix: `${id}_score`,
      ...(stage === 'music_plan' ? {} : { sampling_seed: input.seed, audio_prefix: `${id}_audio` }) };
    const params = { workflow_id: workflow.workflow_id, workflow_revision: workflow.revision, runninghub_workflow_id: entries[index]!.carrier_workflow_id!,
      runninghub_region: region, runninghub_instance_type: 'plus', io_schema: workflow.io_schema, backend_id: 'runninghub', instance_overrides: overrides };
    return GraphNode.parse({ id, kind: 'workflow', title: `${song.brief.title} · ${stage === 'music_plan' ? '写谱' : '纯音乐生成'}`, type_id: 'workflow.new', config_version: 1, config: params,
      params: { type_id: 'workflow.new', ...params, backend: 'cloud', ...inlineNodeParams(stage, entries[index]!.binding_id, entries[index]!.carrier_workflow_id!),
        expected_provider_prompt_sha256: graphJsonSha256(instrumentalGraph(stage)), paid_target: { song_id: song.song_id },
        instrumental_stage: stage, instrumental_yue2_binding_id: input.binding_id, workbench_song_id: song.song_id }, ports: portsForNodeConfig('workflow.new', params) });
  };
  // Validate before writing any library, graph or material. Recheck the freeze after the asynchronous site compile.
  const placeholder = { workflow_id: 'validation', revision: 1, io_schema: instrumentalWorkflow('music_instrumental').io_schema };
  assertInstrumentalRequest(config('music_instrumental', 1, placeholder), request);
  new SongProductionService(runtime).assertPrepareAllowed(song.song_id, request.input);
  if (runtime.getProject(projectId).status !== 'active') throw new PlatformError('TASK_NOT_RUNNABLE', '项目不是活动状态', '恢复项目后再准备。', 409);
  return runtime.getStore().transaction(() => {
    const original = runtime.registerMaterial({ project_id: projectId, type_id: 'structured-data', mime_type: 'application/json', retention_class: 'project',
      bytes_base64: Buffer.from(JSON.stringify(request)).toString('base64'), metadata_json: { source: 'music_workspace_candidate', creative_review: 'not_reviewed' } });
    const nodes = stages.map((stage, index) => {
      const resource = instrumentalWorkflow(stage), workflow = workflows.createWorkflow(projectId, resource);
      const node = config(stage, index, { ...workflow, io_schema: resource.io_schema });
      node.params.workbench_music_candidate_input = { material_id: original.material_id, sha256: original.sha256 };
      return node;
    });
    const converter = GraphNode.parse({ id: nodeId.replace('music_simple_', 'music_transfer_'), kind: 'tool', title: '主旋律转器乐声部', type_id: 'tool.music.instrumental_score', config_version: 1, config: {},
      params: { type_id: 'tool.music.instrumental_score' }, ports: portsForNodeConfig('tool.music.instrumental_score', {}) });
    const edge = (id: string, from: string, port: string, to: string, target: string) => ({ op: 'add_edge' as const, edge: { id: `${nodeId}_${id}`, from_node: from, from_port: port, to_node: to, to_port: target } });
    graph.applyGraphPatch(projectId, { base_revision: graph.getGraph(projectId).revision, ops: [
      ...[nodes[0]!, converter, nodes[1]!].map(node => ({ op: 'add_node' as const, node })),
      edge('plan_transfer', nodes[0]!.id, 'abc', converter.id, 'abc'),
      edge('transfer_render', converter.id, 'abc', nodeId, 'abc'), edge('transfer_saved', converter.id, 'abc', nodeId, 'score_abc'),
    ], note: '纯音乐：模型写谱、保留检查、器乐音频；提交仍走付费闸门' });
    return PreparedSimpleMusicCandidate.parse({ song, node_id: nodeId, input, creative_review: 'not_reviewed' });
  });
}
