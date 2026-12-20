import { createHash } from 'node:crypto';
import { PlatformError, SingingPlan, type ProductionAssetRef } from '@acp/contract';
import { AdvancedCreationOverview, AdvancedCreationPlan, AdvancedCreationPlanDocument, PrepareAdvancedCreationInput,
  PrepareSingingExecutionInput, PrepareReferenceExecutionInput, type AdvancedCreationRecord } from '@acp/contract';
import type { RuntimeService } from '../store.ts';
import type { ProductionPlanService } from '../tasks/production-plan-service.ts';
import type { DramaSopService } from '../sop/service.ts';
import { SongService } from '../music/song-service.ts';
import { mvProposalOf, SongMVConfirmationService } from '../features/video/services/song-mv-confirmation-service.ts';
import { planSingingSkill } from '../features/video/recipes/singing-skill.ts';
import { snapshotHash } from '../execution/json-snapshot.ts';
import { SopExecutionObserver } from '../sop/execution-observer.ts';
import { SingingWorkbenchCompiler } from '../features/video/recipes/singing-workbench.ts';
import { ReferenceWorkbenchCompiler } from '../features/video/recipes/reference-workbench.ts';
import type { WorkflowService } from '../workflows/workflow-service.ts';
import type { InlineCapabilityService } from '../workflows/inline-capability-service.ts';

const MIME = 'application/vnd.acp.advanced-creation-plan+json';
const LIMIT = 100;
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const enc = encodeURIComponent;
const conflict = (message: string): never => { throw new PlatformError('GRAPH_CONFLICT', message, '核对同一项目的原始素材、SHA和请求键；保留原记录，不重投任务。', 409); };
const action = (path: string, label: string, reason: string, operation_id: string | null = null): AdvancedCreationRecord['next_actions'][number] =>
  ({ path, method: 'GET', label, reason, operation_id });

/** Immutable preparation plus projections of existing owners. No scheduler, provider or new task state. */
export class AdvancedCreationService {
  constructor(private readonly runtime: RuntimeService, private readonly plans?: ProductionPlanService, private readonly sop?: DramaSopService, private readonly workflows?: WorkflowService, private readonly inlineCapabilities?: Pick<InlineCapabilityService, 'status'>) {}
  private get store() { return this.runtime.getStore(); }
  async prepareSingingExecution(projectId: string, raw: unknown) {
    if (!this.plans) throw new PlatformError('ADAPTER_UNAVAILABLE', '制作计划服务尚未接入', '接入已有ProductionPlan服务。', 503);
    const input = PrepareSingingExecutionInput.parse(raw);
    return new SingingWorkbenchCompiler(this.runtime, this.plans, this.workflows, this.inlineCapabilities).prepare(projectId, input, this.get(projectId, input.plan_ref.material_id));
  }
  async prepareReferenceExecution(projectId: string, raw: unknown) {
    if (!this.plans) throw new PlatformError('ADAPTER_UNAVAILABLE', '制作计划服务尚未接入', '接入已有ProductionPlan服务。', 503);
    const input = PrepareReferenceExecutionInput.parse(raw);
    return new ReferenceWorkbenchCompiler(this.runtime, this.plans).prepare(projectId, input, this.get(projectId, input.plan_ref.material_id));
  }
  private hasTable(name: string) { return Boolean(this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)); }
  private active(projectId: string) {
    if (this.runtime.getProject(projectId).status !== 'active') throw new PlatformError('TASK_NOT_RUNNABLE', '项目不是活动状态', '历史计划仍可读取；恢复项目后才能准备新计划。', 409);
  }
  private material(projectId: string, id: string, expected?: string) {
    const descriptor = this.runtime.getMaterialV2(id);
    if (descriptor.project_id !== projectId && descriptor.project_id !== null) conflict('引用素材属于其他项目');
    const result = this.runtime.readMaterialV2Bytes(id);
    if (result.bytes.length !== descriptor.size_bytes || hash(result.bytes) !== descriptor.sha256 || expected && expected !== descriptor.sha256) conflict('素材实际字节与冻结SHA不一致');
    return { ...result, descriptor };
  }
  private prior(projectId: string, key: string, digest: string): AdvancedCreationPlan | null {
    const rows = this.store.db.prepare("SELECT material_id FROM materials_v2 WHERE project_id=? AND mime_type=? AND json_extract(metadata_json,'$.advanced_creation_key')=?")
      .all(projectId, MIME, key);
    if (rows.length > 1) conflict('同一准备请求键存在多个记录');
    if (!rows.length) return null;
    const previous = this.get(projectId, String(rows[0]!.material_id));
    if (previous.request_sha256 !== digest) conflict('准备请求键已绑定其他内容');
    return previous;
  }
  get(projectId: string, materialId: string): AdvancedCreationPlan {
    this.runtime.getProject(projectId);
    const { descriptor, bytes } = this.material(projectId, materialId);
    if (descriptor.project_id !== projectId || descriptor.mime_type !== MIME) throw new PlatformError('TASK_NOT_FOUND', '该素材不是本项目的高级创作计划', '使用准备结果中的material_id。', 404);
    let document: ReturnType<typeof AdvancedCreationPlanDocument.parse>;
    try { document = AdvancedCreationPlanDocument.parse(JSON.parse(bytes.toString('utf8'))); }
    catch { return conflict('冻结计划正文无法读取'); }
    if (document.project_id !== projectId || document.idempotency_key !== descriptor.metadata_json.advanced_creation_key ||
      document.request_sha256 !== descriptor.metadata_json.request_sha256 || document.payload.kind !== descriptor.metadata_json.advanced_creation_kind) conflict('冻结计划身份与素材记录不一致');
    return AdvancedCreationPlan.parse({ ...document, material_id: descriptor.material_id, sha256: descriptor.sha256, created_at: descriptor.created_at });
  }
  async prepare(projectId: string, raw: unknown): Promise<AdvancedCreationPlan> {
    const input = PrepareAdvancedCreationInput.parse(raw), digest = snapshotHash(input);
    this.runtime.getProject(projectId);
    const prior = this.prior(projectId, input.idempotency_key, digest);
    if (prior) return prior;
    this.active(projectId);
    let payload: ReturnType<typeof AdvancedCreationPlanDocument.parse>['payload'];
    const refs = new Map<string, ProductionAssetRef>();
    const verify = (id: string, sha256: string, role: string) => {
      this.material(projectId, id, sha256);
      const priorRef = [...refs.values()].find(ref => ref.material_id === id);
      if (priorRef && priorRef.sha256 !== sha256) conflict('同一计划对同一素材使用了不同SHA');
      refs.set(role, { material_id: id, sha256, role });
    };
    if (input.kind === 'singing') {
      const kv = Object.fromEntries(Object.entries(input).filter(([key]) => !['kind', 'idempotency_key'].includes(key)).map(([key, value]) => [key, key === 'source_window' ? JSON.stringify(value) : String(value)]));
      const result = await planSingingSkill(kv, id => this.material(projectId, id));
      if (!('plan' in result)) conflict('演唱计划缺少必需素材');
      const plan = SingingPlan.parse(result.plan);
      for (const [role, ref] of Object.entries({ source: plan.source, character: plan.character, stage: plan.stage, stage_map: plan.stage_map })) if (ref) verify(ref.material_id, ref.sha256, role);
      payload = { kind: 'singing', plan };
    } else if (input.kind === 'reference_video') {
      verify(input.plan.source.asset.reference, input.plan.source.asset.sha256, 'reference_source');
      if (['video', 'mixed'].includes(input.plan.source.evidence) && !this.runtime.getMaterialV2(input.plan.source.asset.reference).mime_type.startsWith('video/'))
        conflict('视频观察声明必须引用真实登记的视频素材；文字来源应使用prompt_only或transcript_only');
      for (const [index, ref] of input.plan.source.observations.entries()) verify(ref.reference, ref.sha256, `observation_${index + 1}`);
      payload = { kind: input.kind, plan: input.plan };
    } else {
      // Both versioned MV contracts express media identities as material_id + sha256.
      const visit = (value: unknown, role: string) => {
        if (!value || typeof value !== 'object') return;
        const object = value as Record<string, unknown>;
        if (typeof object.material_id === 'string' && typeof object.sha256 === 'string') verify(object.material_id, object.sha256, role);
        for (const [key, child] of Object.entries(object)) if (child && typeof child === 'object') visit(child, `${role}.${key}`);
      };
      visit(input.plan, 'mv');
      payload = { kind: input.kind, plan: input.plan };
    }
    const document = AdvancedCreationPlanDocument.parse({ schema: 'advanced-creation-plan-v1', project_id: projectId,
      idempotency_key: input.idempotency_key, request_sha256: digest, payload, source_refs: [...refs.values()],
      verification: 'source_bytes_and_contract', generation_submitted: false, no_execution_permit: true });
    return this.store.transaction(() => {
      const previous = this.prior(projectId, input.idempotency_key, digest);
      if (previous) return previous;
      this.active(projectId);
      const material = this.runtime.registerMaterial({ type_id: 'structured-data', project_id: projectId, mime_type: MIME,
        retention_class: 'project', bytes_base64: Buffer.from(JSON.stringify(document)).toString('base64'),
        metadata_json: { advanced_creation_key: input.idempotency_key, advanced_creation_kind: input.kind, request_sha256: digest } });
      this.store.insertLineage({ lineage_id: `lin_${material.material_id}`, material_id: material.material_id, derived_from: JSON.stringify([...new Set([...refs.values()].map(ref => ref.material_id))]),
        produced_by: null, input_bindings: JSON.stringify(Object.fromEntries([...refs.values()].map(ref => [ref.role, ref.material_id]))) });
      return this.get(projectId, material.material_id);
    });
  }
  overview(projectId: string): AdvancedCreationOverview {
    const project = this.runtime.getProject(projectId), base = `/projects/${enc(projectId)}`, records: AdvancedCreationRecord[] = [];
    const sources: AdvancedCreationOverview['sources'] = [];
    const report = (source_kind: AdvancedCreationRecord['source_kind'], available: boolean, count: number, reason: string | null = null) =>
      sources.push({ source_kind, available, returned: Math.min(count, LIMIT), truncated: count > LIMIT, limit: LIMIT, reason });
    const prepared = this.store.db.prepare('SELECT material_id FROM materials_v2 WHERE project_id=? AND mime_type=? ORDER BY created_at DESC, material_id DESC LIMIT ?').all(projectId, MIME, LIMIT + 1);
    for (const row of prepared.slice(0, LIMIT)) {
      const plan = this.get(projectId, String(row.material_id));
      records.push({ kind: plan.payload.kind, source_kind: 'planning_material', source_id: plan.material_id, status: 'planned', stage: 'planning',
        song_version: null,
        updated_at: plan.created_at, source_refs: plan.source_refs, job_ids: [], qualification: 'planning_validated', human_decision: 'not_recorded',
        blockers: ['仅冻结创作正文及来源；未核验当前生成绑定、资源、模型遵循或人工认可。'],
        next_actions: [action(`${base}/advanced-creation/plans/${enc(plan.material_id)}`, '读取冻结计划', '取回确切正文与素材SHA，交由已有受控执行路径。', 'advanced-creation.get')] });
    }
    report('planning_material', true, prepared.length);
    const planAvailable = Boolean(this.plans && this.hasTable('production_plans'));
    const planRows = planAvailable ? this.store.db.prepare("SELECT plan_id FROM production_plans WHERE project_id=? AND recipe_id IN ('digital-human-singing@1','reference-video-remix@1') ORDER BY updated_at DESC, plan_id DESC LIMIT ?").all(projectId, LIMIT + 1) : [];
    for (const row of planRows.slice(0, LIMIT)) {
      const plan = this.plans!.get(String(row.plan_id));
      if (plan.project_id !== projectId) conflict('制作计划项目身份不一致');
      const pending = plan.stages.find(stage => stage.status !== 'succeeded');
      const blocked = plan.stages.flatMap(stage => stage.error ? [`${stage.definition.stage_id}: ${stage.error}`] : []);
      const jobIds = plan.stages.flatMap(stage => stage.job_id ? [stage.job_id] : []);
      for (const jobId of jobIds) {
        const job = this.store.db.prepare('SELECT project_id FROM graph_jobs WHERE job_id=?').get(jobId);
        if (!job || job.project_id !== projectId) conflict('制作计划任务不存在或属于其他项目');
        if (this.store.db.prepare("SELECT 1 FROM graph_jobs j JOIN json_each(j.run_ids_json) r JOIN graph_provider_tasks p ON p.node_run_id=r.value WHERE j.job_id=? AND p.state='unknown'").get(jobId))
          blocked.push(`任务 ${jobId} 的外部提交结果未知；只能读取并对账原任务。`);
      }
      if (plan.status === 'blocked' || plan.stages.some(stage => stage.status === 'submitting')) blocked.push('原提交可能尚未结算；先读取原任务，不新建或重投。');
      records.push({ kind: plan.recipe_id === 'reference-video-remix@1' ? 'reference_video' : 'singing', source_kind: 'production_plan', source_id: plan.plan_id, status: plan.status, stage: pending?.definition.stage_id ?? null,
        song_version: null,
        updated_at: plan.updated_at, source_refs: plan.source_refs, job_ids: jobIds,
        qualification: 'not_evaluated', human_decision: pending?.status === 'waiting_review' && ['final', 'delivery'].includes(pending.definition.scope ?? '') && plan.mode === 'production' ? 'required' : 'recorded_separately',
        blockers: blocked, next_actions: [action(`/production-plans/${enc(plan.plan_id)}`, '读取制作计划与原任务', '原ProductionPlan拥有审核、预算和执行状态；技术完成不表示人工接受。', 'production-plan.get'),
          ...jobIds.map(id => action(`/graph/jobs/${enc(id)}/provider-tasks`, '读取原任务回执', '检查原provider身份和状态；结果未知不重投。'))] });
    }
    report('production_plan', planAvailable, planRows.length, planAvailable ? null : 'ProductionPlan服务或迁移尚未接入');
    const sopAvailable = Boolean(this.sop && this.hasTable('drama_sop_runs'));
    const sopRows = sopAvailable ? this.store.db.prepare('SELECT run_id FROM drama_sop_runs WHERE project_id=? ORDER BY updated_at DESC, run_id DESC LIMIT ?').all(projectId, LIMIT + 1) : [];
    for (const row of sopRows.slice(0, LIMIT)) {
      const run = this.sop!.get(projectId, String(row.run_id)), stage = run.stages.find(item => item.stage === run.current_stage)!;
      if (run.project_id !== projectId) conflict('SOP项目身份不一致');
      const execution = this.hasTable('drama_sop_stage_executions') ? this.store.db.prepare('SELECT execution_id FROM drama_sop_stage_executions WHERE project_id=? AND sop_run_id=? AND stage=? AND attempt=?')
        .get(projectId, run.run_id, stage.stage, stage.attempt) : undefined;
      const observation = execution ? new SopExecutionObserver(this.store.db).observe(projectId, String(execution.execution_id)) : null;
      records.push({ kind: 'drama', source_kind: 'drama_sop', source_id: run.run_id, status: run.status, stage: run.current_stage, updated_at: run.updated_at,
        song_version: null,
        source_refs: [{ ...run.plan_ref, role: 'sop_plan' }, { ...run.baseline_ref, role: 'baseline' }].map(({ material_id, sha256, role }) => ({ material_id, sha256, role })),
        job_ids: observation?.jobs.flatMap(job => job.job_id ? [job.job_id] : []) ?? [],
        blockers: [...(stage.reason ? [stage.reason] : []), ...(observation?.has_unknown ? ['当前SOP执行存在未知提交；保留原execution_id，先对账，不新开执行。'] : [])],
        qualification: 'not_evaluated', human_decision: run.status === 'awaiting_human' ? 'required' : 'recorded_separately',
        next_actions: [action(`${base}/sop-runs/${enc(run.run_id)}`, '读取SOP阶段', '复用已有十一阶段、门禁、修订和评审记录。'),
          ...(observation ? [action(`${base}/sop-executions/${enc(observation.execution_id)}/observe`, '读取原阶段执行', '已有执行仅观察或对账，不重复启动。')]
            : [action(`${base}/sop-runs/${enc(run.run_id)}/entry-check`, '检查当前阶段入口', '原SOP检查固定来源和上游阶段，不执行生成。')])] });
    }
    report('drama_sop', sopAvailable, sopRows.length, sopAvailable ? null : 'SOP服务或迁移尚未接入');
    const mvAvailable = this.hasTable('music_pipeline_runs') && this.hasTable('songs');
    const mvRows = mvAvailable ? this.store.db.prepare("SELECT song_id,run_key,version_id,state,updated_at FROM music_pipeline_runs WHERE project_id=? AND kind='mv_candidate' ORDER BY updated_at DESC,run_key DESC LIMIT ?").all(projectId, LIMIT + 1) : [];
    const mv = new SongMVConfirmationService(this.runtime), songs = new SongService(this.runtime);
    for (const row of mvRows.slice(0, LIMIT)) {
      const song = songs.get(String(row.song_id)), run = mv.mvRun(song.song_id), proposal = mvProposalOf(run);
      if (song.project_id !== projectId || run?.project_id !== projectId || run.run_key !== row.run_key) conflict('MV提议项目身份不一致');
      const version = songs.getVersion(song.song_id, String(row.version_id));
      if (version.project_id !== projectId) conflict('MV提议歌曲版本不属于当前项目');
      const blocker = SongMVConfirmationService.blocker(song, run);
      records.push({ kind: 'mv', source_kind: 'mv_proposal', source_id: String(row.run_key), status: String(row.state), stage: 'proposal', updated_at: String(row.updated_at),
        song_version: { song_id: song.song_id, version_id: version.version_id },
        source_refs: proposal ? [{ material_id: proposal.mv_material_id, sha256: proposal.mv_sha256, role: 'proposed_mv' }] : [], job_ids: [],
        blockers: [...(blocker ? [blocker] : []), ...(['reconcile_required', 'unknown', 'submission_unknown'].includes(String(row.state)) ? ['MV原运行需要对账；提议读模型不恢复或重投CLI账本中的任务。'] : [])],
        qualification: 'not_evaluated', human_decision: mv.latestOnFinalized(song.song_id, song) ? 'recorded_separately' : 'required',
        next_actions: [action(`/songs/${enc(song.song_id)}/mv-confirmations`, '读取MV决定', `歌曲 ${song.song_id}，版本 ${String(row.version_id)}；提议不等于用户认可或发行。`)] });
    }
    report('mv_proposal', mvAvailable, mvRows.length, mvAvailable ? null : '歌曲/MV提议持久层尚未迁移');
    return AdvancedCreationOverview.parse({ project_id: projectId, project_status: project.status, read_only: true, no_execution_permit: true,
      scenes: [
        { kind: 'singing', title: '数字人演唱', prepare_path: `${base}/advanced-creation/plans`, execution_qualification: 'not_evaluated', reason: '冻结计划可经singing-executions编译到原ProductionPlan；需要准确模板资格，实际推理与口型仍待验收。' },
        { kind: 'reference_video', title: '参考片重构', prepare_path: `${base}/advanced-creation/plans`, execution_qualification: 'not_evaluated', reason: 'reference-executions可将完整时码策略、原视频工作区镜头和明确音轨编译为ProductionPlan与硬切装配；实际层级保留须逐镜及最终审查。' },
        { kind: 'mv', title: 'MV创作', prepare_path: `${base}/advanced-creation/plans`, execution_qualification: 'not_evaluated', reason: '复用v1/v2导演契约；现有CLI拥有多镜运行账本，工作台不推测未导入的运行。' },
        { kind: 'drama', title: '漫剧/短剧', prepare_path: sopAvailable ? '/production/sop-prepare' : null, execution_qualification: 'not_evaluated', reason: '复用持久SOP与执行桥；当前阶段资格通过原entry-check读取。' },
      ], records, sources });
  }
}
