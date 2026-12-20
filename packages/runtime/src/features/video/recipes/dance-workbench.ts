import { readFileSync } from 'node:fs';
import { assertH3RGBMotionSingleSegment, H3RGBMotionInputs, PlatformError, PrepareVideoMotionInput, VideoMotionWorkspace, type H3MotionSopRun } from '@acp/contract';
import type { RuntimeService } from '../../../store.ts';
import type { GraphService } from '../../../graph-service.ts';
import type { H3MotionSopService } from '../../../sop/h3-motion-service.ts';
import { h3MotionSopHash } from '../../../sop/h3-motion-service.ts';
import { resolveMotionSourceInputs } from '../../../sop/h3-motion-executor.ts';
import { productionFile } from '../../../media/production-media.ts';
import { snapshotHash } from '../../../execution/json-snapshot.ts';

const fail = (message: string): never => { throw new PlatformError('GRAPH_CONFLICT', message, '保留原SOP与素材；核对确切分支、闭包及受管执行资格，不改绑或重新生成。', 409); };
const asset = (value: unknown): { path: string; sha256: string } => {
  const v = value as { path?: unknown; sha256?: unknown } | undefined;
  if (typeof v?.path !== 'string' || typeof v.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(v.sha256)) return fail('原SOP缺少固定文件与SHA证据');
  return { path: v.path, sha256: v.sha256 };
};

/** Only the existing RGB SOP has this managed binding. A depth/skeleton label cannot change what its executor consumes. */
function qualifiedRGB(run: H3MotionSopRun) {
  if (run.config.diagnostic_only === true || run.config.backend !== 'local' || (run.inputs.reference_kind !== undefined && run.inputs.reference_kind !== 'rgb'))
    fail('只可关联正常RGB本地受管SOP，诊断或其他参考子类不能冒充执行资格');
  if (run.input_config_sha256 !== h3MotionSopHash({ job_root: run.job_root, inputs: run.inputs, config: run.config })) fail('原SOP的输入配置摘要不一致');
  for (const id of ['S0', 'S1', 'S2', 'S3']) {
    const stage = run.stages.find(s => s.stage === id);
    if (stage?.status !== 'passed' || stage.input_config_sha256 !== run.input_config_sha256) fail('原SOP的S0–S3素材、几何、参考和执行绑定尚未通过或已失效');
  }
  try { assertH3RGBMotionSingleSegment(Number(run.stages.find(s => s.stage === 'S0')!.outputs.frames)); }
  catch { fail('RGB参考须为已核验的24fps单段且不超过10秒；长片尚缺精确Latent续写绑定'); }
  const source = resolveMotionSourceInputs(run.inputs, run.config), expected = run.inputs.source_sha256 as Record<string, string> | undefined;
  const sources = source.keys.map(role => {
    const identity = asset({ path: run.inputs[role], sha256: expected?.[role] });
    productionFile(run.job_root, identity.path, identity.sha256);
    return { role, ...identity };
  });
  const s1 = run.stages.find(s => s.stage === 'S1')!.outputs, s2 = run.stages.find(s => s.stage === 'S2')!.outputs, s3 = run.stages.find(s => s.stage === 'S3')!.outputs;
  for (const evidence of [s1.first_frame_asset, s1.character_card_asset, s2.video, s2.audio]) {
    const identity = asset(evidence); productionFile(run.job_root, identity.path, identity.sha256);
  }
  const binding = asset(s3.binding_asset);
  if (s3.binding !== 'h3-rgb-four-assets-local-v1') fail('原SOP不是已登记的RGB四素材执行绑定');
  const receipt = JSON.parse(readFileSync(productionFile(run.job_root, binding.path, binding.sha256), 'utf8'));
  const checked = H3RGBMotionInputs.parse(receipt.inputs);
  if (checked.first_frame !== s1.first_frame || checked.first_frame !== asset(s1.first_frame_asset).path
    || checked.character_card !== s1.character_card || checked.character_card !== asset(s1.character_card_asset).path || checked.reference_video !== asset(s2.video).path
    || checked.original_audio !== asset(s2.audio).path || checked.config.backend !== 'local' || receipt.promptCheck?.execution_status !== 'succeeded')
    fail('原SOP绑定回执与实际四素材或提示词核验不一致');
  return { binding_id: s3.binding, binding_sha256: binding.sha256, sources };
}

/** Project graph metadata links to the existing durable SOP; its stages, execution, cancellation and original-audio checks stay authoritative. */
export class DanceWorkbenchService {
  constructor(private readonly runtime: RuntimeService, private readonly graph: GraphService, private readonly sop?: H3MotionSopService) {}
  private workspace(projectId: string) {
    this.runtime.getProject(projectId);
    const graph = this.graph.getGraph(projectId);
    if (!graph.nodes.some(n => n.id === 'video_workspace' && n.params.workbench_kind === 'video-v1')) fail('动作迁移只能关联到已有视频作品');
    return graph;
  }
  get(projectId: string): VideoMotionWorkspace {
    const graph = this.workspace(projectId);
    const routes: VideoMotionWorkspace['routes'] = [
      { reference_kind: 'rgb', input_roles: ['first_frame', 'character_card', 'reference_video', 'original_audio'], first_frame: 'required', original_audio: 'preserve_source',
        can_link_qualified_run: Boolean(this.sop), generation_ready: false, reason: this.sop ? '可关联S0–S3已核验的既有RGB受管运行；执行与资源检查仍走原SOP，关联不会生成' : '目标Runtime未接入已有H3动作迁移SOP服务' },
      { reference_kind: 'depth', input_roles: ['empty_background', 'character_card', 'depth_video', 'original_audio'], first_frame: 'forbidden', original_audio: 'preserve_source',
        can_link_qualified_run: false, generation_ready: false, reason: '此入口仅关联既有RGB运行；深度迁移使用独立cloud入口，须核验当前云图和资源资格；禁止首帧、Guide和RGB替代' },
      { reference_kind: 'skeleton', input_roles: ['first_frame', 'face_reference', 'background', 'skeleton_video', 'original_audio'], first_frame: 'required', original_audio: 'preserve_source',
        can_link_qualified_run: false, generation_ready: false, reason: '缺少纯黑底骨骼专用受管执行器与版本资格；不复用RGB输入语义' },
    ];
    const links = graph.nodes.filter(n => n.params.workbench_motion_link === true).map(node => {
      const frozen = node.params.workbench_motion as Omit<VideoMotionWorkspace['links'][number], 'node_id' | 'current_run' | 'references_verified' | 'reason'>;
      let current: H3MotionSopRun | null = null, verified = false, reason = '目标Runtime未接入原SOP，冻结引用保留';
      try {
        if (this.sop) {
          current = this.sop.get(projectId, frozen.run_id);
          if (current.input_config_sha256 !== frozen.input_config_sha256) fail('原SOP闭包已改变，当前运行不能替代已关联版本');
          const binding = qualifiedRGB(current);
          if (binding.binding_sha256 !== frozen.binding_sha256 || snapshotHash(binding.sources) !== snapshotHash(frozen.sources)) fail('原SOP绑定或来源版本已改变');
          verified = true; reason = '原SOP与来源字节符合冻结引用；生成、原音装配与内容审阅以原阶段状态为准';
        }
      } catch (error) { reason = error instanceof PlatformError ? error.message : '原SOP或固定文件证据当前无法核验，保留冻结引用'; }
      return { node_id: node.id, ...frozen, current_run: current, references_verified: verified, reason };
    });
    return VideoMotionWorkspace.parse({ project_id: projectId, graph_revision: graph.revision, routes, links, generation_submitted: false });
  }
  prepare(projectId: string, raw: unknown): VideoMotionWorkspace {
    const input = PrepareVideoMotionInput.parse(raw), graph = this.workspace(projectId), key = 'motion_' + snapshotHash(input.idempotency_key).slice(0, 24), digest = snapshotHash(input);
    const existing = graph.nodes.find(n => n.id === key);
    if (existing) { if (existing.params.workbench_motion_request_sha256 !== digest) fail('同一动作关联请求键的内容已改变'); return this.get(projectId); }
    if (this.runtime.getProject(projectId).status !== 'active') fail('项目不是活动状态');
    if (graph.revision !== input.expected_revision) fail('视频作品修订已改变');
    if (input.reference_kind !== 'rgb') fail(this.get(projectId).routes.find(r => r.reference_kind === input.reference_kind)!.reason);
    if (!this.sop) fail('目标Runtime未接入已有H3动作迁移SOP服务');
    const run = this.sop!.get(projectId, input.run_id);
    if (run.revision !== input.run_revision || run.input_config_sha256 !== input.input_config_sha256) fail('原SOP修订或输入配置摘要已改变');
    const binding = qualifiedRGB(run);
    this.graph.applyGraphPatch(projectId, { base_revision: input.expected_revision, note: '关联既有已核验RGB动作迁移SOP；不提交生成或记录内容接受', ops: [{ op: 'add_node', node: {
      id: key, kind: 'material', title: input.shot_title, ports: [], params: { type_id: 'material.text', mode: 'import', workbench_motion_link: true,
        workbench_motion_request_sha256: digest, workbench_motion: { shot_id: input.shot_id, shot_title: input.shot_title, reference_kind: 'rgb', run_id: run.run_id,
          linked_run_revision: run.revision, input_config_sha256: run.input_config_sha256, ...binding } },
    } }] });
    return this.get(projectId);
  }
}
