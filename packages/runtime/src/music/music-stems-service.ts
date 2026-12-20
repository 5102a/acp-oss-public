import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { PlatformError, CreateProjectInput, portsForNodeConfig } from '@acp/contract';
import { PrepareMusicStemsInput, PreparedMusicStems } from '@acp/contract/music';
import type { RuntimeService } from '../store.ts';
import type { GraphService } from '../graph-service.ts';
import { snapshotHash } from '../execution/json-snapshot.ts';
import { assertRuntimeAcceptingNewWork } from '../runtime-maintenance.ts';
import { probeFirstAudio } from '../media/music-postproduction.ts';

const conflict = (message: string): never => { throw new PlatformError('GRAPH_CONFLICT', message, '保留原请求键和任务；不要换键重投。', 409); };
/** Prepares only existing graph nodes; generation and recovery stay in GraphJobService. */
export class MusicStemsService {
  constructor(private readonly runtime: RuntimeService, private readonly graph: GraphService) {}
  async prepare(raw: unknown): Promise<PreparedMusicStems> {
    const input = PrepareMusicStemsInput.parse(raw), digest = snapshotHash(input);
    const material = this.runtime.getMaterialV2(input.source.material_id), actual = this.runtime.readMaterialV2Bytes(input.source.material_id);
    if (material.type_id !== 'audio' || !material.mime_type.startsWith('audio/') || actual.mime !== material.mime_type ||
      material.sha256 !== input.source.sha256 || createHash('sha256').update(actual.bytes).digest('hex') !== input.source.sha256 || actual.bytes.length !== material.size_bytes)
      conflict('分轨源须是实际字节与 SHA 一致的音频素材');
    if (material.project_id !== null && input.project_id && material.project_id !== input.project_id) conflict('分轨源不属于指定项目');
    let facts;
    try { facts = await probeFirstAudio(join(this.runtime.getMaterialStorageRoot(), material.storage_object_id)); }
    catch (error) { if (error instanceof PlatformError) throw error; throw new PlatformError((error as { code?: string }).code === 'ENOENT' ? 'ADAPTER_UNAVAILABLE' : 'VALIDATION_FAILED', '无法核验源音频流', '检查 FFprobe 与源音频，未创建分轨节点。', (error as { code?: string }).code === 'ENOENT' ? 503 : 422); }
    if (facts.sample_rate !== 48000 || facts.channels !== 2) conflict('分轨源须为48k双声道音频');
    const requestedProject = input.project_id ?? material.project_id;
    const nodeId = 'stems_' + snapshotHash(input.idempotency_key).slice(0, 24), sourceId = nodeId + '_source', jobKey = 'stems:' + input.idempotency_key;
    const params = { type_id: 'tool.audio.separate_stems', ...input.parameters, retain_raw_stems: true,
      stems_request_key: input.idempotency_key, stems_request_sha256: digest };
    const ports = portsForNodeConfig('tool.audio.separate_stems', { ...input.parameters, retain_raw_stems: true });
    return this.runtime.getStore().transaction(() => {
      if (createHash('sha256').update(this.runtime.readMaterialV2Bytes(input.source.material_id).bytes).digest('hex') !== input.source.sha256) conflict('分轨源在准备期间发生变化');
      // History retains the key even after archive or node removal; paged project lists cannot establish idempotency.
      const existing = this.runtime.getStore().db.prepare(`SELECT DISTINCT g.project_id FROM graph_revisions g,
        json_each(g.graph_json, '$.nodes') n WHERE json_extract(n.value, '$.params.stems_request_key')=?`).all(input.idempotency_key);
      if (existing.length > 1) conflict('同一个分轨请求键对应多个项目');
      let projectId: string, revision: number;
      if (existing.length) {
        const project = this.runtime.getProject(String(existing[0]!.project_id)), graph = this.graph.getGraph(project.project_id);
        const node = graph.nodes.find(n => n.id === nodeId);
        const source = graph.nodes.find(n => n.id === sourceId), edge = graph.edges.find(e => e.id === nodeId + '_input');
        if ((requestedProject && project.project_id !== requestedProject) || !node || snapshotHash(node.params) !== snapshotHash(params) ||
          snapshotHash(node.ports) !== snapshotHash(ports) || source?.material_id !== input.source.material_id || source.params.type_id !== 'material.audio' || source.params.mode !== 'import' ||
          snapshotHash(source.ports) !== snapshotHash(portsForNodeConfig('material.audio', { mode: 'import' })) || graph.edges.filter(e => e.to_node === nodeId).length !== 1 ||
          edge?.from_node !== sourceId || edge.from_port !== 'audio' || edge.to_node !== nodeId || edge.to_port !== 'audio') conflict('原分轨请求或冻结节点已经变化');
        projectId = project.project_id; revision = graph.revision;
      } else {
        assertRuntimeAcceptingNewWork(this.runtime.getStore(), '准备分轨');
        projectId = requestedProject ?? this.runtime.createProject(CreateProjectInput.parse({ name: '音轨分离' })).project_id;
        if (this.runtime.getProject(projectId).status !== 'active') conflict('分轨项目已归档');
        const graph = this.graph.getGraph(projectId);
        const next = this.graph.applyGraphPatch(projectId, { base_revision: graph.revision, note: '冻结分轨源和参数；尚未生成', ops: [
          { op: 'add_node', node: { id: sourceId, kind: 'material', title: '分轨原音频', material_id: input.source.material_id,
            params: { type_id: 'material.audio', mode: 'import' }, ports: portsForNodeConfig('material.audio', { mode: 'import' }) } },
          { op: 'add_node', node: { id: nodeId, kind: 'tool', title: '分离人声和伴奏', params, ports } },
          { op: 'add_edge', edge: { id: nodeId + '_input', from_node: sourceId, from_port: 'audio', to_node: nodeId, to_port: 'audio' } },
        ] });
        revision = next.revision;
      }
      const job = this.runtime.getStore().db.prepare('SELECT job_id,node_id FROM graph_jobs WHERE project_id=? AND idempotency_key=?').get(projectId, jobKey);
      if (job && job.node_id !== nodeId) conflict('原分轨任务键指向不同节点');
      return PreparedMusicStems.parse({ project_id: projectId, node_id: nodeId, source_node_id: sourceId, graph_revision: revision,
        request_sha256: digest, idempotency_key: input.idempotency_key, generation_submitted: false, job_idempotency_key: jobKey, job_id: job?.job_id ?? null });
    });
  }
}
