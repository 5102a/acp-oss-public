import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readSkillReference } from '../../../system/skill-reference-loader.ts';
import { getNodeDefinition, portsForNodeConfig, projectLegacyNodeConfig, CreateProductionPlan, PlatformError, type GraphNode, type GraphPatchOp, type ProductionAssetRef, type CloudWorkflowReadback } from '@acp/contract';
import { normalizeCanonicalGraphNode } from '@acp/sdk';
import { validateSingingExecutionGraph, projectH3VideoStageConfiguration, validateH3VideoGenerationStage, validateVideoGenerationStage, withinVideoPixelBudget } from '@acp/adapter-comfyui';
import { PrepareSingingExecutionInput, PreparedSingingExecution, type AdvancedCreationPlan } from '@acp/contract';
import type { RuntimeService } from '../../../store.ts';
import type { ProductionPlanService } from '../../../tasks/production-plan-service.ts';
import { GraphService } from '../../../graph-service.ts';
import { WorkflowService } from '../../../workflows/workflow-service.ts';
import { SongService } from '../../../music/song-service.ts';
import { snapshotHash } from '../../../execution/json-snapshot.ts';
import { cloudWorkflowField } from '../../../execution/workflow-inputs.ts';
import { buildSingingPlan } from './singing-plan.ts';
import { planSingingSkill } from './singing-skill.ts';
import { probeImageDimensions } from '../../../media/image-dimensions.ts';
import { runACPTool } from '../../../media/acp-tools.ts';
import { assertRunningHubFrozenRequest } from '../../../execution/workflow-runner-cloud.ts';
import { findCapabilityBinding, graphCanonicalSha256, graphJsonSha256, singingInlineBindingId } from '../../../execution/capability-inline-graphs.ts';
import { DirectComfyTasks } from '../../../execution/direct-comfy-tasks.ts';
import { ProviderTaskReceipts } from '../../../execution/provider-task-receipts.ts';
import { InlineCapabilityService } from '../../../workflows/inline-capability-service.ts';
import { LOCAL_COMFY_DOWN_REASON } from '../../../execution/local-inline.ts';
import type { InlineGraphRef } from '../../../execution/runninghub-inline.ts';

function fail(message: string): never { throw new PlatformError('GRAPH_CONFLICT', message, '保留原计划及请求键，核对实际模板资格、素材和冻结窗口；本次不提交模型任务。', 409); }
const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
type TemplateRef = PrepareSingingExecutionInput['templates']['singing'];
type Template = ReturnType<SingingWorkbenchCompiler['template']>;
/** A template node that runs the platform's singing graph on this machine's ComfyUI (`inline_target: 'local'`); a cloud node never carries that key. */
const isLocalInline = (params: Record<string, unknown>) => params.inline_target === 'local';

/** Compile the immutable recipe into the existing graph and ProductionPlan, without dispatching either. */
export class SingingWorkbenchCompiler {
  private readonly graph: GraphService;
  private readonly workflows: WorkflowService;
  private inlineCapabilities: Pick<InlineCapabilityService, 'status'> | undefined;
  constructor(private readonly runtime: RuntimeService, private readonly plans: ProductionPlanService, workflows?: WorkflowService, inlineCapabilities?: Pick<InlineCapabilityService, 'status'>) {
    this.graph = new GraphService(runtime.getStore()); this.workflows = workflows ?? new WorkflowService(runtime.getStore()); this.inlineCapabilities = inlineCapabilities;
  }
  /**
   * An inline singing template submits its shots as the platform's own graph compiled for the site as it is today, and only a qualified route has a real successful run of that
   * compile plan: a drifted, pending or blocked site is refused (the image and video bindings refuse the same way), so the shots cannot be prepared and paid on an unverified plan.
   */
  private async requireInlineQualified(template: Template): Promise<void> {
    const local = isLocalInline(template.node.params);
    if (!local && template.node.params.runninghub_submit_mode !== 'inline') return;
    const def = findCapabilityBinding((local ? template.node.params.inline_graph_ref : template.node.params.runninghub_inline_graph_ref) as InlineGraphRef);
    if (!def) fail(local ? '内联演唱模板没有指向本机演唱绑定或其原件图' : '内联演唱模板没有指向本站演唱绑定或其原件图');
    this.inlineCapabilities ??= new InlineCapabilityService(this.runtime);
    let entry = await this.inlineCapabilities.status(def!);
    // A local entry read while ComfyUI is down is `qualified` from its last success alone, not from today's catalog. The shots run right after, so start ComfyUI and read
    // it again: a plan that drifted since the qualifying run is refused here instead of being run (and qualified) by production shots.
    if (local && entry.state === 'qualified' && entry.reason === LOCAL_COMFY_DOWN_REASON) { await this.runtime.ensureLocalGpuReady(); entry = await this.inlineCapabilities.status(def!); }
    if (entry.state === 'qualified') return;
    // The qualifying run of a local entry is free (no paid gate, no --confirm): the refusal names it, and nothing moves to the cloud.
    if (local) fail(`内联演唱路线在本机还不能用（${def!.binding_id}）：${entry.reason}。本机资格运行免费、不需要 --confirm：按 acp workflows inline-capabilities --binding-id ${def!.binding_id} 结果里 probe.steps 做一次；不会自动改用云端`);
    fail(`内联演唱路线在 ${def!.site} 站还不能用（${def!.binding_id}）：${entry.reason}`);
  }
  /**
   * A template whose qualifying run submitted the platform's singing graph inline on this machine (docs/portable-workflows-inline-capabilities.md): the node must name the
   * local singing binding of its kind and that graph, carry no runninghub_* parameter, and its run must be a succeeded `comfyui.direct` run whose frozen request (checked by
   * DirectComfyTasks: request digest, plan and compiled-graph hashes) says it was this graph, compiled for this machine and submitted inline, with the node's own singing
   * contract. Returns the graph that run submitted (the counterpart of a cloud receipt's validated prompt). Nothing is read from ComfyUI.
   */
  private localInlineEvidence(node: GraphNode, builtin: string, wf: { workflow_id: string; revision: number }, provider: Record<string, unknown> | undefined): Record<string, { class_type: string; inputs: Record<string, unknown> }> {
    const mode = builtin === 'h3_singing_single' ? 'single' : builtin === 'h3_singing_continuation' ? 'continuation' : null, params = node.params;
    const def = mode ? findCapabilityBinding({ kind: 'singing', binding_id: singingInlineBindingId(mode, 'local') }) : undefined;
    if (!def || !isLocalInline(params) || snapshotHash(params.inline_graph_ref) !== snapshotHash({ kind: 'singing', binding_id: def.binding_id }) || params.expected_provider_prompt_sha256 !== graphJsonSha256(def.graph())) fail('内联演唱模板没有指向本机演唱绑定或其原件图');
    if (Object.keys(params).some(key => key.startsWith('runninghub_'))) fail('本机内联演唱模板不能带 runninghub_* 参数');
    if (!provider || provider.provider !== 'comfyui.direct' || provider.state !== 'succeeded' || !provider.external_task_id || provider.workflow_id !== wf.workflow_id || provider.workflow_revision !== wf.revision) fail('本机内联演唱模板缺少同一固定工作流的成功本机任务回执');
    let context;
    try { context = new DirectComfyTasks(new ProviderTaskReceipts(this.store), () => undefined).context(String(provider!.node_run_id)); }
    catch { fail('本机内联演唱模板的资格回执损坏或不是完整的内联冻结请求'); }
    const inline = context!.inline;
    if (!inline || snapshotHash(inline.inline_graph_ref) !== snapshotHash(params.inline_graph_ref) || inline.provider_prompt_sha256 !== params.expected_provider_prompt_sha256 || inline.canonical_graph_sha256 !== graphCanonicalSha256(def.graph())) fail('内联演唱模板的资格回执不是本机该原件图的内联提交');
    const prompt = context!.prompt as Record<string, { class_type: string; inputs: Record<string, unknown> }>;
    const executions = Object.values(context!.outputs).map(output => output.metadata?.singing_execution);
    if (!executions.length || executions.some(execution => !execution || snapshotHash(execution) !== snapshotHash(params.singing_execution))) fail('演唱资格没有真实执行图及窗口');
    validateSingingExecutionGraph(prompt, params.singing_execution as Parameters<typeof validateSingingExecutionGraph>[1]);
    return prompt;
  }
  private get store() { return this.runtime.getStore(); }
  private material(project: string, ref: { material_id: string; sha256: string }) {
    const m = this.runtime.getMaterialV2(ref.material_id), bytes = this.runtime.readMaterialV2Bytes(ref.material_id);
    if (m.project_id !== project || m.sha256 !== ref.sha256 || sha(bytes.bytes) !== ref.sha256 || bytes.bytes.length !== m.size_bytes
      || this.store.db.prepare('SELECT 1 FROM material_soft_deletes WHERE material_id=?').get(ref.material_id)) fail('演唱素材必须是本项目内SHA匹配的真实字节');
    return { ...bytes, descriptor: m };
  }
  private replay(project: string, input: PrepareSingingExecutionInput, digest: string): PreparedSingingExecution | null {
    const row = this.store.db.prepare('SELECT plan_id FROM production_plans WHERE project_id=? AND idempotency_key=?').get(project, `singing-execution:${input.idempotency_key}`);
    if (!row) return null;
    const plan = this.plans.get(String(row.plan_id));
    const saved = this.store.db.prepare('SELECT node_snapshot_json FROM production_plan_stages WHERE plan_id=? AND node_snapshot_json IS NOT NULL ORDER BY rowid LIMIT 1').get(plan.plan_id);
    const snapshot = saved ? JSON.parse(String(saved.node_snapshot_json)) : null;
    const marker = Object.values(snapshot?.nodes ?? {}).map((node: any) => node.params?.singing_workbench_compile).find(Boolean) as { request_sha256: string; graph_revision: number; planning_material_id: string } | undefined;
    if (!marker || marker.request_sha256 !== digest || marker.planning_material_id !== input.plan_ref.material_id) fail('演唱执行请求键已绑定其他内容或原冻结记录损坏');
    return PreparedSingingExecution.parse({ project_id: project, planning_material_id: marker.planning_material_id, graph_revision: marker.graph_revision, production_plan: plan, generation_submitted: false });
  }
  private template(project: string, ref: TemplateRef, expected: string[]) {
    const sourceProject = ref.source_project_id ?? project;
    this.runtime.getProject(sourceProject);
    const run = this.store.db.prepare('SELECT * FROM graph_node_runs WHERE node_run_id=?').get(ref.qualification_run_id);
    if (!run || run.project_id !== sourceProject || run.node_id !== ref.node_id || run.status !== 'succeeded') fail('模板缺少指定来源项目的真实成功运行资格');
    const frozen = this.store.getGraphRevision(sourceProject, Number(run.graph_revision));
    const original: GraphNode | undefined = frozen ? JSON.parse(frozen.graph_json).nodes.find((n: GraphNode) => n.id === ref.node_id) : undefined;
    const current = ref.source_project_id ? original : this.graph.getGraph(project).nodes.find(node => node.id === ref.node_id);
    if (!current || snapshotHash(current) !== ref.node_sha256) fail('模板节点不存在或节点版本已漂移');
    const provider = this.store.db.prepare('SELECT * FROM graph_provider_tasks WHERE node_run_id=?').get(ref.qualification_run_id);
    let projected = current;
    if (ref.source_project_id && !current.config) {
      const backend = provider?.provider === 'runninghub' ? 'runninghub' : provider?.provider === 'comfyui.direct' ? 'comfyui' : null;
      if (!backend || provider?.state !== 'succeeded') fail('旧模板没有可核验的明确提供方成功回执');
      const legacyNode = current.kind === 'workflow' && current.params.type_id === undefined
        ? { ...current, params: { ...current.params, type_id: 'workflow.new' } } : current;
      const legacy = projectLegacyNodeConfig(legacyNode, { backend_locations: { local: 'comfyui', cloud: 'runninghub' } });
      if (legacy.definition?.type_id !== 'workflow.new' || !legacy.config || legacy.issues.length || legacy.config.backend_id && legacy.config.backend_id !== backend) fail('旧模板无法无歧义映射为固定工作流');
      const config = { ...legacy.config, backend_id: backend };
      projected = { ...current, type_id: 'workflow.new', config_version: 1, config, ports: portsForNodeConfig('workflow.new', config) };
    }
    const node = normalizeCanonicalGraphNode(projected);
    if (node.kind !== 'workflow' || !node.config || node.params.subject_id || node.params.sop_execution) fail('模板必须是没有其他执行所有权的固定原子工作流');
    const wf = this.workflows.getWorkflow(project, String(node.params.workflow_id), Number(node.params.workflow_revision));
    if (ref.source_project_id) {
      const sourceWorkflow = this.workflows.getWorkflow(sourceProject, wf.workflow_id, wf.revision);
      if (snapshotHash({ doc: sourceWorkflow.doc, io_schema: sourceWorkflow.io_schema }) !== snapshotHash({ doc: wf.doc, io_schema: wf.io_schema })) fail('目标项目工作流不等于原资格固定定义；使用明确来源的工作流导入');
    }
    let builtin = (wf.doc.extra as { acp?: { builtin_workflow_id?: string } } | undefined)?.acp?.builtin_workflow_id;
    if (!builtin) for (const id of expected.filter(id => ['rtx_video', 'vosr2_video'].includes(id))) {
      const root = `../../../../../adapter-comfyui/resources/upscale-native/${id}`;
      const doc = JSON.parse(readFileSync(new URL(`${root}.visual.json`, import.meta.url), 'utf8'));
      const io = JSON.parse(readFileSync(new URL(`${root}.io.json`, import.meta.url), 'utf8'));
      if (snapshotHash({ doc, io_schema: io }) === snapshotHash({ doc: wf.doc, io_schema: wf.io_schema })) builtin = id;
    }
    if (!builtin || !expected.includes(builtin) || wf.doc.execution_mode === 'adoption_only' || snapshotHash({ doc: wf.doc, io_schema: wf.io_schema }) !== ref.workflow_sha256 || snapshotHash(node.params.io_schema) !== snapshotHash(wf.io_schema)) fail('模板逻辑身份、定义SHA或固定IO不符');
    if (!original || snapshotHash(original) !== ref.node_sha256) fail('资格运行不是当前固定模板节点');
    const outputs = JSON.parse(String(run.outputs_json)) as Record<string, string>;
    for (const port of wf.io_schema.outputs.filter(port => !port.advanced && port.required)) {
      const id = outputs[port.port]; if (!id) fail('资格运行没有完整具名产物');
      const material = this.runtime.getMaterialV2(id!); this.material(sourceProject, material);
      if (this.runtime.getLineage(id!).produced_by !== ref.qualification_run_id) fail('资格产物不是原运行登记的血缘');
    }
    let providerPrompt: Record<string, { class_type: string; inputs: Record<string, unknown> }> | null = null;
    if (node.params.backend_id === 'runninghub') {
      // A cloud node never names a local target: its shots would carry both and the two routes would not agree on where they run.
      if (node.params.inline_target !== undefined || node.params.inline_graph_ref !== undefined) fail('云模板不能带本机内联参数（inline_target、inline_graph_ref）');
      const receipt = provider ? JSON.parse(String(provider.receipt_json)) : null;
      if (ref.source_project_id && provider && receipt) {
        assertRunningHubFrozenRequest(receipt, String(provider.request_hash), String(provider.workflow_id), Number(provider.workflow_revision));
        if (!/^[a-f0-9]{64}$/.test(String(receipt.provider_prompt_sha256)) || node.params.expected_provider_prompt_sha256 !== undefined && node.params.expected_provider_prompt_sha256 !== receipt.provider_prompt_sha256) fail('原资格图摘要缺失或与原节点不符');
        node.params.expected_provider_prompt_sha256 = receipt.provider_prompt_sha256;
      }
      if (!provider || provider.provider !== 'runninghub' || provider.state !== 'succeeded' || !provider.external_task_id || provider.workflow_id !== wf.workflow_id || provider.workflow_revision !== wf.revision ||
        !/^[a-f0-9]{64}$/.test(String(node.params.expected_provider_prompt_sha256)) || receipt.provider_prompt_sha256 !== node.params.expected_provider_prompt_sha256 ||
        receipt.runninghub_site?.region !== node.params.runninghub_region || receipt.runninghub_workflow_id !== node.params.runninghub_workflow_id) fail('云模板缺少同区域、同工作流和图SHA的真实成功回执');
      providerPrompt = receipt.validated_prompt ?? null;
      // A template whose qualifying run submitted the platform's own singing graph inline (docs/portable-workflows-inline-capabilities.md): the node must name that site's singing
      // binding and its graph, and the run's receipt must say it was this graph, compiled and submitted inline. Such a template has no saved cloud graph to read back.
      if (node.params.runninghub_submit_mode === 'inline') {
        const mode = builtin === 'h3_singing_single' ? 'single' : builtin === 'h3_singing_continuation' ? 'continuation' : null, site = node.params.runninghub_region;
        const def = mode && (site === 'cn' || site === 'international') ? findCapabilityBinding({ kind: 'singing', binding_id: singingInlineBindingId(mode, site) }) : undefined;
        if (!def || JSON.stringify(node.params.runninghub_inline_graph_ref) !== JSON.stringify({ kind: 'singing', binding_id: def.binding_id }) || node.params.expected_provider_prompt_sha256 !== graphJsonSha256(def.graph())) fail('内联演唱模板没有指向本站演唱绑定或其原件图');
        if (receipt.submit_mode !== 'inline' || JSON.stringify(receipt.inline_graph_ref) !== JSON.stringify(node.params.runninghub_inline_graph_ref) || receipt.canonical_graph_sha256 !== graphCanonicalSha256(def.graph()) || receipt.carrier_workflow_id !== node.params.runninghub_workflow_id) fail('内联演唱模板的资格回执不是本站该原件图的内联提交');
      }
      if (builtin.startsWith('h3_singing_')) {
        if (!providerPrompt || !receipt.singing_execution || snapshotHash(receipt.singing_execution) !== snapshotHash(node.params.singing_execution)) fail('演唱资格没有真实执行图及窗口');
        validateSingingExecutionGraph(providerPrompt, receipt.singing_execution);
      }
    } else if (node.params.backend_id !== 'comfyui') fail('模板没有明确执行后端');
    else {
      if (provider && provider.state !== 'succeeded') fail('本地模板原provider结果尚未成功结算');
      if (ref.source_project_id && (!provider || provider.provider !== 'comfyui.direct' || !provider.external_task_id || provider.workflow_id !== wf.workflow_id || provider.workflow_revision !== wf.revision)) fail('来源本地模板缺少同一固定工作流的成功任务回执');
      // A local template that names the platform's graph inline is the only local template this entry compiles; a saved local workflow is refused further down, as before.
      if (node.params.inline_target !== undefined || node.params.inline_graph_ref !== undefined) providerPrompt = this.localInlineEvidence(node, builtin, wf, provider);
    }
    const source = ref.source_project_id ? { project_id: sourceProject, node_run_id: ref.qualification_run_id, graph_revision: Number(run.graph_revision),
      node_sha256: ref.node_sha256, workflow_sha256: ref.workflow_sha256, provider_receipt_sha256: snapshotHash(JSON.parse(String(provider!.receipt_json))),
      qualification_sha256: snapshotHash({ run, provider, node: original, workflow: { doc: wf.doc, io_schema: wf.io_schema } }), cloud_readback: null as CloudWorkflowReadback | null } : null;
    return { node, wf, builtin, providerPrompt, source };
  }
  async prepare(project: string, raw: unknown, document: AdvancedCreationPlan): Promise<PreparedSingingExecution> {
    const input = PrepareSingingExecutionInput.parse(raw), digest = snapshotHash(input);
    const old = this.replay(project, input, digest); if (old) return old;
    const previous = this.store.db.prepare("SELECT DISTINCT p.plan_id,p.status FROM production_plans p JOIN json_each(p.definition_json,'$.source_refs') r WHERE p.project_id=? AND p.recipe_id='digital-human-singing@1' AND json_extract(r.value,'$.role')='singing_plan' AND json_extract(r.value,'$.material_id')=?")
      .all(project, input.plan_ref.material_id);
    for (const prior of previous) {
      const unsettled = this.store.db.prepare("SELECT 1 FROM production_plan_stages s JOIN graph_jobs j ON j.job_id=s.job_id JOIN json_each(j.run_ids_json) r JOIN graph_provider_tasks p ON p.node_run_id=r.value WHERE s.plan_id=? AND p.state IN ('unknown','submitting','submitted')").get(String(prior.plan_id));
      if (!['succeeded', 'failed', 'canceled'].includes(String(prior.status)) || unsettled) fail('同一冻结演唱计划已有未结算执行；读取原ProductionPlan，不换请求键重建');
    }
    if (this.runtime.getProject(project).status !== 'active') fail('归档项目不能编译新演唱执行');
    if (document.project_id !== project || document.material_id !== input.plan_ref.material_id || document.sha256 !== input.plan_ref.sha256 || document.payload.kind !== 'singing') fail('需要同项目的原冻结演唱计划及准确SHA');
    this.material(project, input.plan_ref);
    const plan = document.payload.plan;
    if (plan.shots.length > 90 || input.shots.length !== plan.shots.length || new Set(input.shots.map(s => s.shot_id)).size !== plan.shots.length || input.shots.some((s, i) => s.shot_id !== plan.shots[i]!.shot_id)) fail('每镜提示词条目必须与冻结计划逐项、按序一致');
    const budgets = plan.mode === 'cuts' ? [Math.max(24, ...plan.shots.map(shot => shot.delivery_frames))]
      : [...new Set(Array.from({ length: 17 }, (_, i) => Math.min(360, Math.max(39, plan.shots[0]!.delivery_frames) + i)))];
    const matched = budgets.find(frames => {
      const rebuilt = buildSingingPlan({ source: plan.source, ...(plan.source_window ? { source_window: plan.source_window } : {}), character: plan.character, stage: plan.stage, stage_map: plan.stage_map, max_shot_seconds: frames / 24, mode: plan.mode, profile: plan.profile, purpose: plan.purpose, upscale: plan.upscale });
      return snapshotHash(rebuilt.shots) === snapshotHash(plan.shots) && snapshotHash(rebuilt.stages) === snapshotHash(plan.stages) && rebuilt.total_frames === plan.total_frames;
    });
    if (!matched) fail('冻结演唱窗口或审核依赖与原配方不一致');
    const max = matched / 24;
    const sourceRefs: ProductionAssetRef[] = [{ ...input.plan_ref, role: 'singing_plan' }, ...document.source_refs];
    for (const ref of sourceRefs) this.material(project, ref);
    const probe = await planSingingSkill({ source_audio_material_id: plan.source.material_id, character_material_id: plan.character.material_id, stage_material_id: plan.stage.material_id,
      ...(plan.source_window ? { source_window: JSON.stringify(plan.source_window) } : {}),
      ...(plan.stage_map ? { stage_map_material_id: plan.stage_map.material_id } : {}), mode: plan.mode, max_shot_seconds: String(max), profile: plan.profile, purpose: plan.purpose, upscale: plan.upscale }, id => this.material(project, { material_id: id, sha256: sourceRefs.find(ref => ref.material_id === id)!.sha256 }));
    if (!('plan' in probe) || !probe.plan || snapshotHash(probe.plan.source) !== snapshotHash(plan.source)) fail('实际原音身份或样本时长已变化');
    const concurrent = this.replay(project, input, digest); if (concurrent) return concurrent;
    const current = this.graph.getGraph(project);
    if (current.revision !== input.base_graph_revision) fail('图修订已变化');
    const singing = this.template(project, input.templates.singing, ['h3_singing_single']);
    const continuation = input.templates.continuation ? this.template(project, input.templates.continuation, ['h3_singing_continuation']) : null;
    if (plan.shots.some(shot => shot.previous_shot_id) !== Boolean(continuation)) fail('连续镜头需要独立固定且具备资格的续接模板；cuts不能混入续接模板');
    const subtitle = this.template(project, input.templates.subtitle, ['r2t2_subtitle_audio']);
    const upscale = input.templates.upscale ? this.template(project, input.templates.upscale, [plan.upscale]) : null;
    if ((plan.upscale !== 'none') !== Boolean(upscale)) fail('超分模板必须与冻结配方一致，不能遗漏或增添');
    // The shots of one plan run on one target: a local inline singing template never mixes with a cloud one (the continuation takes its context from the previous shot on the same
    // machine), and nothing is moved to the cloud when the local route is refused.
    const shotTemplates = [singing, continuation].filter((template): template is Template => template !== null), onLocal = shotTemplates.map(template => isLocalInline(template.node.params));
    if (onLocal.some(Boolean) && !onLocal.every(Boolean)) fail('演唱单镜与续接模板必须在同一目标上：本机内联模板不能和云模板混用，也不会自动改到云端');
    for (const template of shotTemplates) await this.requireInlineQualified(template);
    for (const template of [singing, continuation, subtitle, upscale]) if (template?.source && template.node.params.backend_id === 'runninghub' && template.node.params.runninghub_submit_mode !== 'inline') {
      const readback = await this.workflows.readCloudWorkflow({ region: template.node.params.runninghub_region as 'cn' | 'international', cloud_workflow_id: String(template.node.params.runninghub_workflow_id) });
      if (readback.provider_prompt_sha256 !== template.node.params.expected_provider_prompt_sha256 || readback.missing_nodes.length) fail('来源资格与当前云图或节点登记不一致');
      template.source.cloud_readback = readback;
    }
    if (singing.node.params.backend_id !== 'runninghub' && !isLocalInline(singing.node.params) || !singing.providerPrompt) fail('本入口只编译有固定云图成功回执、或本机内联成功运行的演唱模板；不推定本机GPU资格，已保存的本机工作流模板不接受');
    if ((singing.node.params.singing_execution as { profile?: string; purpose?: string })?.profile !== plan.profile || (singing.node.params.singing_execution as { purpose?: string })?.purpose !== plan.purpose) fail('演唱profile或用途与资格模板不符');
    if (continuation && (continuation.node.params.backend_id !== 'runninghub' && !isLocalInline(continuation.node.params) || !continuation.providerPrompt ||
      (continuation.node.params.singing_execution as { profile?: string })?.profile !== plan.profile || (continuation.node.params.singing_execution as { purpose?: string })?.purpose !== plan.purpose ||
      continuation.providerPrompt['136']!.inputs.width !== singing.providerPrompt['136']!.inputs.width || continuation.providerPrompt['136']!.inputs.height !== singing.providerPrompt['136']!.inputs.height)) fail('续接模板的后端、profile、用途或采样尺寸不符');
    const character = this.material(project, plan.character), size = probeImageDimensions(character.bytes, character.mime, plan.character.sha256);
    const sourceBindings = this.store.db.prepare('SELECT DISTINCT v.song_id,v.version_id FROM song_version_materials m JOIN song_versions v ON v.version_id=m.version_id WHERE m.material_id=?').all(plan.source.material_id);
    if (sourceBindings.length && !input.song_version || !input.song_version && [singing, continuation, subtitle, upscale].some(t => t?.node.params.paid_target)) fail('歌曲或既有付费目标不能降级为无歌曲的generic节点；需要准确song_version');
    if (input.song_version) {
      const songs = new SongService(this.runtime), song = songs.get(input.song_version.song_id), version = songs.getVersion(song.song_id, input.song_version.version_id);
      if (song.project_id !== project || version.project_id !== project || song.selected_version_id !== version.version_id || song.finalized_version_id !== version.version_id || !version.assets.some(ref => ['audio', 'original_audio', 'master'].includes(ref.role) && ref.material_id === plan.source.material_id && ref.sha256 === plan.source.sha256)) fail('演唱原音必须对应当前选中且定稿的确切SongVersion音频');
    }
    const prefix = `singing_${snapshotHash(input.idempotency_key).slice(0, 16)}`, id = (stage: string) => `${prefix}_${stage}`;
    const nodes: GraphNode[] = [], edges: Array<{ id: string; from_node: string; from_port: string; to_node: string; to_port: string }> = [];
    const make = (key: string, type: Parameters<typeof portsForNodeConfig>[0], config: Record<string, unknown>, extra: Record<string, unknown> = {}, material_id?: string) => {
      const definition = getNodeDefinition(type)!, parsed = definition.config_schema.parse(config) as Record<string, unknown>;
      const node: GraphNode = { id: id(key), title: key, kind: definition.kind, type_id: type, config_version: 1, config: parsed, params: { ...extra }, ports: portsForNodeConfig(type, parsed), ...(material_id ? { material_id } : {}) };
      nodes.push(node); return node;
    };
    const edge = (from: string, from_port: string, to: string, to_port: string) => edges.push({ id: `${id(to)}__${to_port}`, from_node: id(from), from_port, to_node: id(to), to_port });
    const marker = { request_sha256: digest, planning_material_id: document.material_id, graph_revision: current.revision + 1 };
    make('source', 'material.audio', { mode: 'import' }, { singing_workbench_compile: marker }, plan.source.material_id);
    if (plan.source_window) {
      make('source_window_audio', 'tool.audio.trim', { start_seconds: plan.source_window.start_frame / 24, end_seconds: plan.source_window.end_frame / 24, format: 'wav', bit_depth: 24 });
      edge('source', 'audio', 'source_window_audio', 'audio');
    }
    for (const [key, ref] of Object.entries({ character: plan.character, stage: plan.stage, stage_map: plan.stage_map })) if (ref) make(key, 'material.image', { mode: 'import', aspect_ratio: '1:1', width: 640, height: 640, output_count: 1 }, {}, ref.material_id);
    const cloneWorkflow = (key: string, template: Template, overrides: Record<string, unknown>, params: Record<string, unknown> = {}) => {
      // A local inline template hands its shots the local target and graph reference (and nothing runninghub_*); a cloud template's keys are exactly what they were.
      const preserved = Object.fromEntries(['expected_provider_prompt_sha256', 'runninghub_instance_type', 'runninghub_submit_mode', 'runninghub_inline_graph_ref', ...(isLocalInline(template.node.params) ? ['inline_target', 'inline_graph_ref', 'execution_backend'] : [])]
        .filter(key => Object.hasOwn(template.node.params, key)).map(key => [key, template.node.params[key]]));
      const cfg = { ...template.node.config as Record<string, unknown>, instance_overrides: { ...template.node.params.instance_overrides as Record<string, unknown>, ...overrides } };
      return make(key, 'workflow.new', cfg, { ...preserved, ...(template.source ? { singing_template_source: template.source } : {}), ...params });
    };
    const inputBindings = new Map<string, Record<string, { stage_id: string; output_port: string }>>();
    for (const [index, shot] of plan.shots.entries()) {
      const prompt = this.material(project, input.shots[index]!.prompt);
      if (!prompt.mime.startsWith('text/') || !prompt.bytes.length || prompt.bytes.length > 50000 || prompt.bytes.toString('utf8').includes('\ufffd')) fail('每镜提示词必须为有效UTF-8文本素材');
      const template = shot.previous_shot_id ? continuation! : singing;
      const enhancement = await this.runtime.enhanceModelPrompt(project, `singing-prompt:${snapshotHash([input.idempotency_key, shot.shot_id])}`, prompt.bytes.toString('utf8'), {
        point: 'singing.shot_prompt', binding_id: template.builtin, model: plan.profile === 'official20' ? 'MiniMax H3 Ref2VA' : 'MiniMax H3 Singularity',
        identity: snapshotHash({ graph: template.providerPrompt, profile: plan.profile, purpose: plan.purpose }), max_length: 12000,
        context: { source: plan.source, source_window: plan.source_window, character: plan.character, stage: plan.stage, stage_map: plan.stage_map, shot },
        rules: readSkillReference('prompt-enhancement/references/h3.md')
          + '\n本点位输出标准六字段H3演唱提示词。Picture 1为实际首帧，Picture 2只提供人物身份；有Picture 3时是舞台空间图。保留已写歌词、台词、身份及参考职责，不更换唱歌者。续接镜头保留真实前镜latent与原音窗口的约束，不另写开场或在镜内切换场景。表演依据歌词情境自然变化，不机械重复小动作。',
        validate: async text => {
          const check = await runACPTool('check-prompt', { text, duration_seconds: shot.sampling_frames / 24, reference_counts: { Picture: plan.stage_map ? 3 : 2, Video: 0, Audio: 0 } });
          if (check.execution_status !== 'succeeded' || (check.result as { passed?: boolean })?.passed !== true) fail('增强后的演唱提示词未通过共享H3校验');
        },
      });
      const known = enhancement ? this.store.db.prepare("SELECT material_id FROM materials_v2 WHERE project_id=? AND json_extract(metadata_json,'$.source')='prompt_enhancement' AND json_extract(metadata_json,'$.enhancement_id')=? LIMIT 1").get(project, enhancement.enhancement_id) : null;
      const actual = known ? this.runtime.getMaterialV2(String(known.material_id)) : enhancement ? this.runtime.registerMaterial({ project_id: project, type_id: 'structured-data', mime_type: 'text/plain', retention_class: 'project',
        bytes_base64: Buffer.from(enhancement.prompt).toString('base64'), metadata_json: { source: 'prompt_enhancement', enhancement_id: enhancement.enhancement_id } }) : null;
      if (enhancement) sourceRefs.push({ ...input.shots[index]!.prompt, role: `${shot.shot_id}_prompt_original` });
      sourceRefs.push({ ...(actual ? { material_id: actual.material_id, sha256: actual.sha256 } : input.shots[index]!.prompt), role: `${shot.shot_id}_prompt` });
      make(`${shot.shot_id}_prompt`, 'material.text', { text: enhancement?.prompt ?? prompt.bytes.toString('utf8') },
        enhancement ? { prompt_enhancement_id: enhancement.enhancement_id, original_prompt_ref: input.shots[index]!.prompt } : {}, actual?.material_id ?? input.shots[index]!.prompt.material_id);
      make(`${shot.shot_id}_audio`, 'tool.audio.trim', { start_seconds: shot.audio_start_frame / 24, end_seconds: shot.audio_end_frame / 24, format: 'wav', bit_depth: 24 });
      edge('source', 'audio', `${shot.shot_id}_audio`, 'audio');
      const execution = { workflow_id: shot.workflow_id, profile: plan.profile, purpose: plan.purpose, sampling_frames: shot.sampling_frames, context_frames: shot.context_frames,
        delivery_frames: shot.delivery_frames, source_start_frame: shot.audio_start_frame, source_end_frame: shot.audio_end_frame, stage_map_required: Boolean(plan.stage_map) };
      const overrides = { length: shot.sampling_frames, delivery_frames: shot.delivery_frames, delivery_duration_seconds: shot.delivery_frames / 24, seed: input.shots[index]!.seed, ...(shot.previous_shot_id ? { context_frames: String(shot.context_frames) } : {}) };
      const effective = structuredClone(template.providerPrompt!);
      for (const [name, value] of Object.entries(overrides)) {
        const port = template.wf.io_schema.inputs.find(port => port.port === name); if (!port) fail('演唱模板缺少精确窗口具名端口');
        if (port!.bind.kind !== 'widget') fail('演唱窗口端口不是可写widget');
        effective[String(port!.bind.node_id)]!.inputs[cloudWorkflowField(template.wf, port!, effective)] = value;
      }
      const sourceHash = snapshotHash(plan.source_window ? { ...plan.source, source_window: plan.source_window } : plan.source);
      const facts = { current_source_sha256: sourceHash, reference_width: size.width, reference_height: size.height };
      if (!shot.previous_shot_id) validateH3VideoGenerationStage(effective, execution, { stage: 'sample', source_sha256: sourceHash }, projectH3VideoStageConfiguration(effective, execution), facts);
      // The fixed continuation template was fully validated above; future proof is resolved only from actual outputs by the existing runner.
      else validateVideoGenerationStage({ stage: 'sample', source_sha256: sourceHash }, { width: Number(effective['136']!.inputs.width), height: Number(effective['136']!.inputs.height) }, facts, 32);
      cloneWorkflow(shot.shot_id, template, overrides, { singing_execution: execution, video_generation_stage: { stage: 'sample' },
        ...(shot.previous_shot_id ? { singing_continuity: { previous_node_id: id(shot.previous_shot_id), source_audio: { material_id: plan.source.material_id, sha256: plan.source.sha256 }, expected_previous_window: plan.shots[index - 1]!.checkpoint_window } } : {}),
        singing_source_window: { material_id: plan.source.material_id, sha256: plan.source.sha256, start_frame: shot.audio_start_frame, end_frame: shot.audio_end_frame,
          ...(input.song_version ? { parent_song_id: input.song_version.song_id, parent_version_id: input.song_version.version_id, parent_material_id: plan.source.material_id } : {}) },
        // A local run is free and outside the paid gate: its shots name no paid target.
        ...(input.song_version && !isLocalInline(template.node.params) ? { paid_target: { song_id: input.song_version.song_id, shot_id: `singing_${shot.shot_id}`, stage: 'video' } } : {}) });
      edge('stage', 'image', shot.shot_id, 'stage_image'); edge('character', 'image', shot.shot_id, 'character_image');
      edge(`${shot.shot_id}_prompt`, 'text', shot.shot_id, 'text'); edge(`${shot.shot_id}_audio`, 'audio', shot.shot_id, 'source_audio');
      if (plan.stage_map) edge('stage_map', 'image', shot.shot_id, 'stage_map');
      const bindings: Record<string, { stage_id: string; output_port: string }> = { source_audio: { stage_id: `${shot.shot_id}_audio`, output_port: 'audio' } };
      if (shot.previous_shot_id) for (const port of ['video_latent', 'audio_latent']) {
        edge(shot.previous_shot_id, port, shot.shot_id, `context_${port}`); bindings[`context_${port}`] = { stage_id: shot.previous_shot_id, output_port: port };
      }
      inputBindings.set(shot.shot_id, bindings);
    }
    const dimensions = singing.node.params.instance_overrides as { width?: number; height?: number };
    if (!dimensions.width || !dimensions.height || !withinVideoPixelBudget(dimensions.width, dimensions.height)) fail('演唱模板必须固定约1MP（768x1344）样片尺寸');
    if (upscale) {
      const value = (key: string) => Number((upscale.node.params.instance_overrides as Record<string, unknown> | undefined)?.[key] ?? upscale.wf.io_schema.inputs.find(port => port.port === key)?.default);
      const width = value('width'), height = value('height');
      if (![width, height].every(Number.isSafeInteger) || width < dimensions.width || height < dimensions.height || Math.abs((width / height) / (dimensions.width / dimensions.height) - 1) > 0.02) fail('固定超分模板必须保持原画幅并达到源尺寸；不能静默变幅');
    }
    const originalSong = { material_id: plan.source.material_id, sha256: plan.source.sha256, duration_seconds: plan.source.duration_seconds, ...(plan.source_window ? { source_window: plan.source_window } : {}) };
    make('assemble', 'creative.timeline', { width: dimensions.width, height: dimensions.height, fps: 24, audio_mode: 'original_song', original_song: originalSong,
      tracks: [{ id: 'video', kind: 'video', clips: plan.shots.map(shot => ({ id: shot.shot_id, source_port: `video_${shot.shot_id}`, trim_start_frame: 0, trim_end_frame: shot.delivery_frames, song_start_frame: shot.start_frame, song_end_frame: shot.end_frame })) },
        { id: 'song', kind: 'audio', clips: [{ id: 'song', material_id: plan.source.material_id }] }] });
    inputBindings.set('assemble', Object.fromEntries(plan.shots.map(shot => [`video_${shot.shot_id}`, { stage_id: shot.shot_id, output_port: 'video' }])));
    for (const shot of plan.shots) edge(shot.shot_id, 'video', 'assemble', `video_${shot.shot_id}`);
    cloneWorkflow('subtitle', subtitle, { allow_partial: 0 }); edge(plan.source_window ? 'source_window_audio' : 'source', 'audio', 'subtitle', 'media');
    if (plan.source_window) inputBindings.set('subtitle', { media: { stage_id: 'source_window_audio', output_port: 'audio' } });
    if (upscale) {
      cloneWorkflow('upscale', upscale, {}, input.song_version ? { paid_target: { song_id: input.song_version.song_id, shot_id: 'singing_final', stage: 'upscale' } } : {});
      edge('assemble', 'video', 'upscale', 'video'); inputBindings.set('upscale', { video: { stage_id: 'assemble', output_port: 'video' } });
    }
    make('delivery', 'creative.timeline', { fps: 24, audio_mode: 'original_song', original_song: originalSong,
      tracks: [{ id: 'video', kind: 'video', clips: [{ id: 'assembled', source_port: 'video', trim_start_frame: 0, trim_end_frame: plan.total_frames, song_start_frame: 0, song_end_frame: plan.total_frames }] },
        { id: 'song', kind: 'audio', clips: [{ id: 'song', material_id: plan.source.material_id }] }, { id: 'subtitles', kind: 'subtitle', clips: [{ id: 'subtitles', source_port: 'subtitle' }] }] });
    const finalVideo = upscale ? 'upscale' : 'assemble'; edge(finalVideo, 'video', 'delivery', 'video'); edge('subtitle', 'srt', 'delivery', 'subtitle');
    inputBindings.set('delivery', { video: { stage_id: finalVideo, output_port: 'video' }, subtitle: { stage_id: 'subtitle', output_port: 'srt' } });
    const stages: CreateProductionPlan['stages'] = plan.stages.map(stage => stage.gate ? { stage_id: stage.id, capability_id: stage.capability_id, kind: 'review', scope: stage.review_scope!.kind, depends_on: stage.depends_on } : {
      stage_id: stage.id, capability_id: stage.capability_id, kind: 'node', node_id: id(stage.id),
      depends_on: [...new Set([...stage.depends_on, ...Object.values(inputBindings.get(stage.id) ?? {}).map(binding => binding.stage_id)])], input_bindings: inputBindings.get(stage.id) ?? {},
    });
    stages.push({ stage_id: 'delivery_final_review', capability_id: 'gate.review', kind: 'review', scope: 'final', depends_on: ['delivery', ...plan.stages.map(stage => stage.id)] });
    const request = CreateProductionPlan.parse({ idempotency_key: `singing-execution:${input.idempotency_key}`, recipe_id: plan.recipe_id, mode: 'production', source_refs: sourceRefs, stages, ...(input.skill_source ? { skill_source: input.skill_source } : {}) });
    return this.store.transaction(() => {
      const prior = this.replay(project, input, digest); if (prior) return prior;
      if (this.runtime.getProject(project).status !== 'active' || this.graph.getGraph(project).revision !== input.base_graph_revision) fail('准备期间项目或图修订已变化');
      for (const ref of sourceRefs) this.material(project, ref);
      for (const [key, template] of Object.entries({ singing, continuation, subtitle, upscale })) if (template?.source) {
        const ref = input.templates[key as keyof typeof input.templates]!;
        if (this.template(project, ref, [template.builtin]).source?.qualification_sha256 !== template.source.qualification_sha256) fail('云图核验期间原资格回执或定义已变化');
      }
      const ops: GraphPatchOp[] = [...nodes.map(node => ({ op: 'add_node' as const, node })), ...edges.map(edge => ({ op: 'add_edge' as const, edge }))];
      const graph = this.graph.applyGraphPatch(project, { base_revision: input.base_graph_revision, note: '编译冻结演唱计划；未提交生成', ops });
      this.graph.validateExecutionClosure(project, graph.revision, nodes.map(node => node.id));
      const production = this.plans.create(project, request);
      return PreparedSingingExecution.parse({ project_id: project, planning_material_id: document.material_id, graph_revision: graph.revision, production_plan: production, generation_submitted: false });
    });
  }
}
