import { normalizeCanonicalGraphNode } from '@acp/sdk';
import { PlatformError, PrepareGenerationCopiesInput, PreparedGenerationCopies, SimpleMusicCandidateRequest, type GraphPatchOp } from '@acp/contract';
import type { GraphService } from '../graph-service.ts';
import type { WorkflowService } from '../workflows/workflow-service.ts';
import type { RuntimeService } from '../store.ts';
import type { MusicWorkspaceService } from '../workbench/music-workspace-service.ts';
import { readSimpleMusicCandidateInput } from '../music/simple-candidate-input.ts';
import { SongProductionService } from '../music/song-production-service.ts';
import { snapshotHash } from './json-snapshot.ts';
const frozenParamsHash = (params: Record<string, unknown>) => {
  const { params_hash: _hash, ...receipt } = params.generation_copies as Record<string, unknown>;
  return snapshotHash({ ...params, generation_copies: receipt });
};

/** Copy frozen generation inputs and references; each copy is still quoted and submitted through the ordinary job path. */
export async function prepareGenerationCopies(graphs: GraphService, workflows: WorkflowService, projectId: string, nodeId: string, raw: unknown, runtime?: RuntimeService, music?: MusicWorkspaceService, snapshotInputs?: (nodeId: string) => Record<string, string>) {
  const input = PrepareGenerationCopiesInput.parse(raw), graph = graphs.getGraph(projectId), source = graph.nodes.find(n => n.id === nodeId);
  const fail = (message: string): never => { throw new PlatformError('VALIDATION_FAILED', message, '选择已接通且有随机种子端口的生成节点；原任务和素材保留。', 422); };
  if (!source) return fail('原生成节点不存在');
  const key = snapshotHash({ nodeId, key: input.idempotency_key }).slice(0, 24), prefix = 'copies_' + key, batchSeed = Number.parseInt(key.slice(0, 8), 16);
  if (source.params.workbench_music_candidate_input !== undefined) {
    if (!runtime || !music) return fail('音乐多份生成服务未启用');
    const material = readSimpleMusicCandidateInput(runtime, projectId, source)!;
    const request = SimpleMusicCandidateRequest.parse(JSON.parse(material.bytes.toString('utf8')));
    const firstKey = prefix + ':0', firstId = 'music_simple_' + snapshotHash(firstKey).slice(0, 24);
    if (!graph.nodes.some(n => n.id === firstId)) {
      const production = new SongProductionService(runtime).view(request.song_id);
      if (input.count > production.render_cap - production.renders_in_round - production.renders_in_flight) return fail('生成份数超过歌曲本轮剩余渲染次数');
    }
    const copies = [];
    for (let index = 0; index < input.count; index++) {
      const seed = (batchSeed + index) >>> 0;
      const prepared = await music.prepareSimple(projectId, { ...request.input, song_id: request.song_id, seed, idempotency_key: prefix + ':' + index,
        site_reason: (request.input.site_reason ?? '沿用原生成站点').slice(0, 300) + '；同提示词批次共' + input.count + '份，第' + (index + 1) + '份' });
      copies.push({ node_id: prepared.node_id, seed });
    }
    return PreparedGenerationCopies.parse({ project_id: projectId, source_node_id: nodeId, graph_revision: graphs.getGraph(projectId).revision, copies, generation_submitted: false });
  }
  const members = graph.nodes.filter(n => (n.params.generation_copies as { batch_key?: string } | undefined)?.batch_key === key);
  const prior = members.find(n => (n.params.generation_copies as { index: number }).index === 0);
  if (prior) {
    const receipt = prior.params.generation_copies as { count: number; source_hash: string };
    if (receipt?.count !== input.count) throw new PlatformError('IDEMPOTENCY_CONFLICT', '同一批次的生成份数已改变', '恢复原批次，新的批次使用新的幂等键。', 409);
    for (const member of members) {
      const receipt = member.params.generation_copies as { input_material_ids?: Record<string, string> };
      if (snapshotInputs && snapshotHash(snapshotInputs(member.id)) !== snapshotHash(receipt.input_material_ids ?? {})) throw new PlatformError('GRAPH_CONFLICT', '批次的冻结参考素材已改变', '保留原批次，不重新提交。', 409);
    }
    const copies = members.map(n => ({ node_id: n.id, seed: Number((n.params.generation_copies as { seed: number }).seed) }));
    if (members.some(n => frozenParamsHash(n.params) !== (n.params.generation_copies as Record<string, unknown>).params_hash)) throw new PlatformError('GRAPH_CONFLICT', '批次的冻结输入已改变', '保留原批次，不重新提交。', 409);
    if (copies.length !== input.count) throw new PlatformError('GRAPH_CONFLICT', '批次候选已被修改或删除', '保留原任务并核对批次，不重新提交。', 409);
    return PreparedGenerationCopies.parse({ project_id: projectId, source_node_id: nodeId, graph_revision: graph.revision, copies, generation_submitted: false });
  }
  let ports: string[] = [];
  if (source.kind === 'workflow') {
    const workflow = workflows.getWorkflow(projectId, String(source.params.workflow_id), Number(source.params.workflow_revision));
    const stage = source.params.video_generation_stage as { stage?: string } | undefined;
    if (stage?.stage === 'final') return fail('已认可的成片不能通过多份生成改写，请选择原始样片节点');
    if (!workflow.io_schema.outputs.some(p => ['material.image', 'material.video', 'material.audio'].includes(p.type))) return fail('此工作流不是媒体生成入口');
    const declared = source.params.workbench_seed_port;
    ports = workflow.io_schema.inputs.filter(p => p.type === 'scalar.number' && p.bind.kind === 'widget' && (p.port === declared || /seed/i.test(p.port))).map(p => p.port);
  } else if (source.kind !== 'material' || !['text_to_image', 'image_to_image', 'image_edit', 'first_frame_to_video', 'music'].includes(String(source.params.mode))) return fail('此节点不是支持随机种子的生成入口');
  if (source.kind === 'workflow' && !ports.length) return fail('此工作流未暴露随机种子端口，不能承诺不同种子的多份生成');
  const imageProject = source.params.paid_image_project;
  if (imageProject) {
    const jobs = graphs.getStore().db.prepare("SELECT COUNT(*) n FROM graph_jobs WHERE project_id=? AND status IN ('queued','running','reconciling')").get(projectId)!;
    const runs = graphs.getStore().db.prepare("SELECT COUNT(*) n FROM graph_node_runs WHERE project_id=? AND status='succeeded'").get(projectId)!;
    if (Number(jobs.n) + Number(runs.n) + input.count > 12) return fail('本作品剩余图片次数不足以生成本批次');
  }
  const base = batchSeed, overrides = source.params.instance_overrides as Record<string, unknown> | undefined;
  const incoming = graph.edges.filter(e => e.to_node === nodeId), fixedInputs = snapshotInputs?.(nodeId) ?? Object.fromEntries(incoming.map(edge => {
    const from = graph.nodes.find(n => n.id === edge.from_node), material = from?.material_id ?? from?.params.material_id;
    if (typeof material !== 'string') return fail('上游生成结果尚未冻结为素材，不能准备多份生成');
    return [edge.to_port, material];
  }));
  const ops: GraphPatchOp[] = [];
  const frozenEdges = incoming.map(edge => {
    const material = fixedInputs[edge.to_port];
    if (!material) return fail('参考素材尚未就绪');
    const fromId = prefix + '_input_' + snapshotHash(edge.to_port).slice(0, 8), kind = source.ports.find(p => p.direction === 'in' && p.name === edge.to_port)!.kind;
    ops.push({ op: 'add_node', node: { id: fromId, kind: 'material', title: '批次固定参考', material_id: material, params: { type_id: kind, mode: 'import' }, ports: [{ name: 'value', kind, direction: 'out', required: false }] } });
    return { ...edge, from_node: fromId, from_port: 'value' };
  });
  const copies = Array.from({ length: input.count }, (_, index) => {
    const requestKey = prefix + '_' + index, id = source.params.workbench_region_edit ? 'image_region_' + snapshotHash(requestKey).slice(0, 24) : requestKey, seed = (base + index) >>> 0;
    const params: Record<string, unknown> = { ...structuredClone(source.params), output_count: 1, generation_copies: { input_material_ids: fixedInputs, batch_key: key, source_node_id: nodeId, source_hash: snapshotHash(source), count: input.count, index, seed } };
    if (ports.length) params.instance_overrides = { ...overrides, ...Object.fromEntries(ports.map(port => [port, seed])) };
    else params.seed = seed;
    if (params.workbench_region_edit && typeof params.workbench_region_edit === 'object') {
      params.workbench_region_edit = { ...params.workbench_region_edit, prompt: (params.instance_overrides as Record<string, unknown>).prompt, seed, idempotency_key: requestKey };
      params.workbench_request_sha256 = snapshotHash(params.workbench_region_edit);
    }
    if (params.workbench_video_input && typeof params.workbench_video_input === 'object') params.workbench_video_input = { ...params.workbench_video_input, seed };
    const config = source.config === undefined ? undefined : { ...structuredClone(source.config), output_count: 1,
      ...(ports.length ? { instance_overrides: params.instance_overrides } : { seed }) };
    const copy = normalizeCanonicalGraphNode({ ...structuredClone(source), id, title: source.title + ' · 第' + (index + 1) + '份', params, ...(config ? { config } : {}) });
    (copy.params.generation_copies as Record<string, unknown>).params_hash = frozenParamsHash(copy.params);
    ops.push({ op: 'add_node', node: copy });
    for (const edge of frozenEdges) ops.push({ op: 'add_edge', edge: { ...edge, id: id + '_' + snapshotHash(edge.id).slice(0, 8), to_node: id } });
    return { node_id: id, seed };
  });
  const next = graphs.applyGraphPatch(projectId, { base_revision: graph.revision, ops, note: '同一提示词，独立种子的多份候选；尚未提交生成' });
  return PreparedGenerationCopies.parse({ project_id: projectId, source_node_id: nodeId, graph_revision: next.revision, copies, generation_submitted: false });
}
