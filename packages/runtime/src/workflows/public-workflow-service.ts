import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { BuildPublicWorkflowBindingInput, PublicWorkflowBindingPreview, RegisteredPublicWorkflow, RegisterPublicWorkflowInput,
  ImageBindingConfig, ImageExecutionBinding, VideoBindingConfig, VideoExecutionBinding, PlatformError, type GraphNode } from '@acp/contract';
import { assertRegisteredWorkflow, buildPublicWorkflowDocument, registerPublicWorkflow, runningHubDefinitionSha256, type PublicWorkflowPortMapping, type RegisteredWorkflowPolicy } from '@acp/adapter-runninghub';
import { defaultRunningHubClient, type RunningHubClientResolver } from '../execution/runninghub-sites.ts';
import { snapshotHash } from '../execution/json-snapshot.ts';
import { assertRunningHubFrozenRequest } from '../execution/workflow-runner-cloud.ts';
import { runtimeConfigDir } from '../system/runtime-config-dir.ts';
import { validateVideoBinding, videoBindingDefinitionSha256 } from '../features/video/workbench/video-binding.ts';
import type { RuntimeService } from '../store.ts';

const conflict = (message: string): never => { throw new PlatformError('GRAPH_CONFLICT', message, '保留现有绑定；核对云图、端口和同站成功运行证据，再预览。', 409); };
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** Register definitions and prepare bindings; never creates a provider task. */
export class PublicWorkflowService {
  constructor(private readonly runtime: RuntimeService, private readonly clients: RunningHubClientResolver = defaultRunningHubClient, private readonly folder?: string) {}
  private configDir(): string {
    if (this.folder) return this.folder;
    const file = this.runtime.getStore().db.prepare('PRAGMA database_list').all().find(row => row.name === 'main')?.file;
    if (typeof file !== 'string' || !file) conflict('登记公开工作流需要持久化 Runtime 数据库');
    return runtimeConfigDir(file as string);
  }
  async register(raw: RegisterPublicWorkflowInput): Promise<RegisteredPublicWorkflow> {
    const input = RegisterPublicWorkflowInput.parse(raw), file = join(this.configDir(), 'runninghub-owned-workflows.json');
    // Registry creation is explicit; malformed existing policy is never replaced.
    if (!existsSync(file)) { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify({ mode: 'registered_workflows', allow_inline_graph: false, workflows: [] }) + '\n', { flag: 'wx' }); }
    try {
      const client = this.clients(input.region), graph = await client.getWorkflowPrompt(input.workflow_id), digest = runningHubDefinitionSha256(graph);
      const policy = JSON.parse(readFileSync(file, 'utf8')) as RegisteredWorkflowPolicy;
      const previous = policy.workflows?.find(w => w.region === input.region && w.workflow_id === input.workflow_id);
      if (previous) assertRegisteredWorkflow(policy,input.region,{workflowId:input.workflow_id});
      if (previous && (previous.kind !== 'public_workflow' || previous.definition_sha256 !== digest || previous.name !== input.name || previous.reason !== input.reason)) conflict('该站点 ID 已登记为不同身份或定义，不能覆盖');
      const entry = previous ?? await registerPublicWorkflow({ baseUrl: client.baseUrl, getWorkflowPrompt: async () => graph }, file, input);
      const input_fields = Object.entries(graph).flatMap(([node_id, node]) => Object.entries(node.inputs).filter(([, value]) => ['string','number','boolean'].includes(typeof value)).map(([field, value]) => ({ node_id: Number(node_id), class_type: node.class_type, field, type: typeof value })));
      const output_nodes = Object.entries(graph).filter(([, node]) => /Save|Preview|Combine/.test(node.class_type)).map(([node_id,node]) => ({node_id:Number(node_id),class_type:node.class_type}));
      return RegisteredPublicWorkflow.parse({ ...entry, input_fields, output_nodes, generation_submitted: false });
    } catch (error) {
      if (error instanceof PlatformError) throw error;
      // Upstream errors can echo credentials or signed URLs.
      throw new PlatformError('ADAPTER_UNAVAILABLE', '公开工作流登记失败，未提交生成', '核对该站点的工作流 ID、已有登记及只读接口；保留原注册表，不自动换站。', 503);
    }
  }
  private qualification(input: BuildPublicWorkflowBindingInput, providerSha: string, outputPort: string) {
    if (!input.proof_node_run_id) return { external_task_id: null, provider_prompt_sha256: providerSha, output_sha256: null, observed_at: new Date().toISOString() };
    const store = this.runtime.getStore(), run = store.db.prepare('SELECT * FROM graph_node_runs WHERE node_run_id=?').get(input.proof_node_run_id);
    const provider = store.db.prepare('SELECT * FROM graph_provider_tasks WHERE node_run_id=?').get(input.proof_node_run_id);
    if (!run || run.status !== 'succeeded' || !provider || provider.provider !== 'runninghub' || provider.state !== 'succeeded' || !provider.external_task_id) conflict('绑定资格必须来自本库同一成功的节点和云端任务');
    const receipt = JSON.parse(String(provider!.receipt_json));
    assertRunningHubFrozenRequest(receipt, String(provider!.request_hash), String(provider!.workflow_id), Number(provider!.workflow_revision));
    if (receipt.runninghub_site?.region !== input.region || receipt.runninghub_workflow_id !== input.workflow_id || receipt.provider_prompt_sha256 !== providerSha) conflict('成功回执与当前站点、工作流或云图 SHA 不一致');
    const frozen = store.getGraphRevision(String(run!.project_id), Number(run!.graph_revision));
    const node: GraphNode | undefined = frozen && JSON.parse(frozen.graph_json).nodes.find((n: GraphNode) => n.id === run!.node_id);
    if (!node || node.params.runninghub_workflow_id !== input.workflow_id || node.params.runninghub_region !== input.region) conflict('原节点未固定本次公开工作流身份');
    const outputs = JSON.parse(String(run!.outputs_json)), materialId = outputs[outputPort];
    if (typeof materialId !== 'string') conflict(`成功回执没有 ${outputPort} 产物`);
    const material = this.runtime.getMaterialV2(materialId), bytes = this.runtime.readMaterialV2Bytes(materialId);
    if (material.project_id !== run!.project_id || material.type_id !== input.kind || material.sha256 !== sha(bytes.bytes) || material.size_bytes !== bytes.bytes.length
      || this.runtime.getLineage(materialId).produced_by !== input.proof_node_run_id) conflict('资格产物字节、类型、归属或血缘不一致');
    if (material.metadata_json.provider !== 'runninghub' || material.metadata_json.external_task_id !== provider!.external_task_id
      || String(material.metadata_json.runninghub_node_id) !== String(input.output.node_id) || material.metadata_json.runninghub_file_index !== input.output.file_index) conflict('资格产物不是本绑定选择的云端任务、文件节点和索引');
    return { external_task_id: String(provider!.external_task_id), provider_prompt_sha256: providerSha, output_sha256: material.sha256, observed_at: String(run!.finished_at ?? run!.created_at) };
  }
  async build(raw: BuildPublicWorkflowBindingInput): Promise<PublicWorkflowBindingPreview> {
    const input = BuildPublicWorkflowBindingInput.parse(raw), file = join(this.configDir(), 'runninghub-owned-workflows.json');
    if (!existsSync(file)) conflict('先登记公开工作流，再构建绑定');
    const policy = JSON.parse(readFileSync(file, 'utf8')) as RegisteredWorkflowPolicy;
    try { assertRegisteredWorkflow(policy,input.region,{workflowId:input.workflow_id}); } catch { conflict('公开工作流注册表无效或该区域 ID 未登记'); }
    const registered = policy.workflows?.find(entry => entry.region === input.region && entry.workflow_id === input.workflow_id);
    // A verified own workflow (workspace or own publication) is mapped the same way; it has no registration SHA, the proof run pins the definition.
    const owned = registered !== undefined && (registered.kind ?? 'owned') === 'owned';
    if (!(registered?.kind === 'public_workflow' || owned) || policy.allow_inline_graph !== false || (!owned && policy.mode !== 'registered_workflows')) conflict('本区域和 ID 没有公开工作流或自有工作流登记');
    const client = this.clients(input.region);
    let graph: Awaited<ReturnType<typeof client.getWorkflowPrompt>>, missing_nodes: string[];
    try { graph = await client.getWorkflowPrompt(input.workflow_id); missing_nodes = await client.missingWorkflowNodeTypes(graph); }
    catch { throw new PlatformError('ADAPTER_UNAVAILABLE', '无法只读核验公开云图和节点目录', '保留登记，检查该站点凭据和只读接口；不换站、不提交生成。', 503); }
    const providerSha = runningHubDefinitionSha256(graph);
    if (!owned && (registered!.kind !== 'public_workflow' || registered!.definition_sha256 !== providerSha)) conflict('公开工作流已改变，不能沿用旧登记');
    const types: Record<string, PublicWorkflowPortMapping['type']> = { prompt: 'scalar.text', source: 'material.image', width: 'scalar.number', height: 'scalar.number', duration: 'scalar.number', steps: 'scalar.number', seed: 'scalar.number', size: 'scalar.number', reference_video: 'material.video' };
    const mappings = Object.entries(input.ports).map(([port, mapping]) => ({ port, ...mapping!, type: types[port]! }));
    const built = buildPublicWorkflowDocument(graph, mappings, { ...input.output, type: input.kind });
    const qualification = this.qualification(input, providerSha, input.kind), qualified = qualification.external_task_id !== null && missing_nodes.length === 0;
    const base = { binding_id: input.binding_id, title: input.title, region: input.region, cloud_workflow_id: input.workflow_id, revision: 1,
      doc: built.doc, io_schema: built.io_schema, saved_api_graph: graph, qualification };
    let binding: Record<string, unknown>;
    if (input.kind === 'image') {
      const mode = input.mode;
      if (!mode || mode !== 'upscale' && !input.ports.prompt || mode !== 'generate' && !input.ports.source) conflict('图片绑定须声明 mode、实际提示词端口（放大除外）及编辑/放大源图');
      binding = { ...base, mode, ...(input.ports.prompt ? { prompt_port: 'prompt' } : {}), ...(input.ports.source ? { source_port: 'source' } : {}),
        ...(input.ports.seed ? { seed_port: 'seed' } : {}), ...(input.logical_workflow_id ? { logical_workflow_id: input.logical_workflow_id } : {}),
        ...(input.size_ports ? { size_ports: input.size_ports } : {}), ...(input.native_aspect ? { native_aspect: input.native_aspect } : {}),
        definition_sha256: snapshotHash({ doc: built.doc, io_schema: built.io_schema }) };
      const {qualification:_proof,...imageDefinition}=binding;
      ImageExecutionBinding.omit({qualification:true}).parse(imageDefinition);
      if (qualified) ImageExecutionBinding.parse(binding);
    } else {
      if (input.mode || input.size_ports || input.native_aspect) conflict('视频绑定不能携带图片 mode/size_ports/native_aspect');
      const geometry = (axis: 'width' | 'height') => { const p = input.ports[axis]!; return { node_id: String(p.node_id), class_type: graph[String(p.node_id)]!.class_type, field: p.field }; };
      const rolePorts = Object.fromEntries(Object.keys(input.ports).map(role => [`${role}_port`, role]));
      let definition: Omit<VideoExecutionBinding, 'definition_sha256'|'qualification'> & {qualification:typeof qualification};
      if (input.family === 'registered_public') {
        if (!input.ports.source || !input.ports.duration || !input.ports.steps || !input.ports.seed || !input.ports.size || !input.geometry_kind
          || input.input_mode === 'reference_video' && !input.ports.reference_video || input.prompt_mode !== 'auto_reference' && !input.ports.prompt) conflict('公开视频须声明实际源图、时长、步数、种子、size几何及对应提示词/参考视频端口');
        const p = input.ports.size!;
        definition = { ...base, ...rolePorts, family: input.family, input_mode: input.input_mode ?? 'first_frame', prompt_mode: input.prompt_mode ?? 'direct', steps_port:'steps',seed_port:'seed',
          geometry: {kind:input.geometry_kind!,size:{node_id:String(p.node_id),class_type:graph[String(p.node_id)]!.class_type,field:p.field},stride:input.stride} };
      } else if (input.input_mode === 'text') {
        // A prompt-only route: its frame count is fixed by the graph, so it has neither a source nor a duration port.
        if (['prompt','width','height','steps','seed'].some(port => !input.ports[port as keyof typeof input.ports]) || input.ports.source || input.ports.duration || input.ports.size || input.ports.reference_video || input.prompt_mode || input.geometry_kind) conflict('纯文本视频须映射 prompt/width/height/steps/seed 五个实际字段，且不能有源图、时长、参考视频端口');
        definition = { ...base, ...rolePorts, input_mode: 'text', steps_port:'steps',seed_port:'seed', geometry: { width: geometry('width'), height: geometry('height'), stride: input.stride } };
      } else {
        if (['prompt','source','duration','width','height','steps','seed'].some(port => !input.ports[port as keyof typeof input.ports]) || input.ports.size || input.ports.reference_video || input.input_mode || input.prompt_mode || input.geometry_kind) conflict('标准首帧视频须映射 prompt/source/duration/width/height/steps/seed 七个实际字段');
        definition = { ...base, ...rolePorts, steps_port:'steps',seed_port:'seed', geometry: { width: geometry('width'), height: geometry('height'), stride: input.stride } };
      }
      if (input.logical_workflow_id) definition = { ...definition, logical_workflow_id: input.logical_workflow_id };
      const { qualification: _qualification, ...hashable } = definition;
      binding = { ...definition, definition_sha256: videoBindingDefinitionSha256(hashable) };
      const parsed = VideoExecutionBinding.parse(binding);
      if (qualified || input.family === 'registered_public') validateVideoBinding(parsed);
    }
    const config_file = input.kind === 'image' ? 'workbench-images.json' : 'workbench-videos.json';
    if (!input.dry_run) {
      if (!qualified) conflict('没有同定义成功推理和完整节点资格，预览不能写入可执行绑定');
      const path = join(this.configDir(), config_file), schema = input.kind === 'image' ? ImageBindingConfig : VideoBindingConfig;
      const config = existsSync(path) ? schema.parse(JSON.parse(readFileSync(path, 'utf8'))) : { schema: input.kind === 'image' ? 'acp-image-bindings-v1' : 'acp-video-bindings-v1', bindings: [] };
      const old = config.bindings.find(b => b.binding_id === input.binding_id);
      if (old && snapshotHash(old) !== snapshotHash(binding)) conflict('绑定 ID 已存在且内容不同，不能覆盖运行中的版本');
      if (!old) { const next = schema.parse({ ...config, bindings: [...config.bindings, binding] }), tmp = path + '.' + process.pid + '.tmp'; writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n'); renameSync(tmp, path); }
    }
    const materialPorts = built.io_schema.inputs.filter(port => port.type.startsWith('material.'));
    const probe = { workflow_create: { method:'POST', path:'/projects/{project_id}/workflows', body:{name:input.title+' qualification probe',doc:built.doc,io_schema:built.io_schema} },
      node_template: {id:'public_workflow_probe',kind:'workflow',title:input.title+' qualification probe',params:{type_id:'workflow.new',execution_backend:'runninghub',backend:'runninghub',preferred_backend:'runninghub',workflow_id:'{workflow_id returned by workflows create}',workflow_revision:1,
        runninghub_region:input.region,runninghub_workflow_id:input.workflow_id,expected_provider_prompt_sha256:providerSha,instance_overrides:Object.fromEntries(built.io_schema.inputs.filter(p=>p.type.startsWith('scalar.')).map(p=>[p.port,p.default])),...(input.kind==='video'?{video_generation_stage:{stage:'sample'}}:{paid_image_project:'{project_id}'})},
        ports:[...materialPorts.map(p=>({name:p.port,kind:p.type,direction:'in',required:true})),...built.io_schema.outputs.map(p=>({name:p.port,kind:p.type,direction:'out',required:true}))]},
      material_ports:materialPorts.map(p=>p.port), steps:[
        '在专用测试项目中执行 acp workflows create <project_id> --input-file workflow.json；workflow.json 为 workflow_create.body，保存返回的 workflow_id/revision。',
        '用 acp materials-v2 upload 登记真实输入；按 material_ports 各建一个 material import 节点并连接到 node_template 的同名输入。替换 node_template 中的花括号占位符，使用 acp graph get 的最新 revision 执行 acp graph patch。',
        ...(input.kind==='video'?['视频探测只允许 sample；按真实参考图将 size/width/height 标量调整到约1MP（短边768，如9:16为768x1344），样片就是成片画质，禁止超出这个像素预算。']:[]),
        ...(input.mode==='local_edit'?['局部编辑首证据源图应为实际蒙版合成的绿色标注 PNG；保留原图与蒙版，不能把普通整图编辑算成局部编辑验收。']:[]),
        '运行 acp graph validate <project_id>、acp graph compile <project_id>，随后 acp paid quote <project_id> public_workflow_probe --idempotency-key <stable-key>。',
        '仅已获付费授权时，用同一key执行 acp graph job-submit <project_id> public_workflow_probe --input-file job.json --confirm <quote.confirm_token>；job.json={"idempotency_key":"<stable-key>"}。随后只观察原 job_id，unknown 不重投。',
        '原任务成功后，将 graph_node_runs 的 node_run_id 填入 proof_node_run_id，重新运行 workflows build-binding --dry-run；qualified=true 后去掉 --dry-run 保存绑定。',
      ] };
    return PublicWorkflowBindingPreview.parse({ binding, config_file, port_mapping: built.port_mapping, missing_nodes, qualified, saved: !input.dry_run, generation_submitted: false, probe,
      next: qualified ? input.dry_run ? '核对端口后移除 --dry-run，并将请求中的 dry_run 设为 false 保存；不会提交生成。' : '绑定已保存；读取对应工作区 bindings 后准备并报价。' : '仅预览：先用固定云图完成一次真实运行，再提供 proof_node_run_id；不得捏造任务或产物 SHA。' });
  }
}
