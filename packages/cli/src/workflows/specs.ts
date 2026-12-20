import type { CommandSpec, Effect, FlagSpec } from '../command-spec.ts';

const pos = (...names: string[]) => ({ min: names.length, max: names.length, names });
const str = (description: string, required = false): FlagSpec => ({ type: 'string', description, ...(required ? { required } : {}) });
const int = (description: string): FlagSpec => ({ type: 'int', description });

export function workflowCommonSpecs(errors: Record<string, string>): Record<string, CommandSpec> {
  const spec = (value: Pick<CommandSpec, 'usage' | 'description' | 'effect'> & Partial<CommandSpec>): CommandSpec => ({
    flags: {}, positional: pos(), mode: 'sync', resumable: false, dry_run: false, exit_codes: { '0': '命令执行成功；业务状态以 JSON 内容为准', ...errors }, ...value,
  });
  return {
  'workflows register-public': spec({ usage: 'workflows register-public --region <international|cn> --id <workflow_id> --name <name> --reason <text>', description: '只读回公开云图并将区域、ID和定义SHA登记到Runtime；不上传素材、不提交生成。', effect: 'runtime_write', flags: { region: str('站点：international 或 cn', true), id: str('公开工作流的完整十进制字符串ID（不可转为浮点数）', true), name: str('登记名称', true), reason: str('选用该工作流的理由', true) }, input_schema: 'RegisterPublicWorkflowInput', output_schema: 'RegisteredPublicWorkflow', stdin_mode: 'explicit' }),
  'workflows build-binding': spec({ usage: 'workflows build-binding --input-file <mapping.json> [--dry-run]', description: '按登记云图的实际节点ID和字段构建图片/视频绑定；dry-run只预览，保存须同库成功运行及实际产物资格，不覆盖已有不同绑定。', effect: 'runtime_write', flags: { 'dry-run': { type: 'bool', description: '仅返回端口映射与绑定草案，不写配置；无成功证据时保持未验收' } }, dry_run: true, input_schema: 'BuildPublicWorkflowBindingInput', output_schema: 'PublicWorkflowBindingPreview', stdin_mode: 'explicit' }),
  'workflows inline-binding': spec({ usage: 'workflows inline-binding --input-file <request.json> [--dry-run]', description: '把一个图片/视频绑定的平台原件图克隆到另一站（cn 或 international）或本机 ComfyUI（local）成内联绑定：按目标编译并核对节点目录（local 只读本机节点目录，不要载体，运行免费、不过付费闸门）；原件图不能编译时可在请求里给 replacement_graph（修正后的 API 格式图）代替源图，其中源绑定端口和视频尺寸所绑的节点须保留 ID 与 class_type；replacement_ports 把已有端口改绑到替换图的别的节点，replacement_new_inputs 新增源绑定没有的输入端口（绑定替换图里一个普通文本/数字输入；视频绑定里 role:"prompt" 把它设为 prompt_port 并改 prompt_mode 为 direct，例如公开动作迁移去掉自动描述节点后的提示词）；--dry-run 只预览编译计划和将写入的绑定，不保存；保存为待资格绑定，经一次成功的同处运行（proof_node_run_id；local 的证据是本机直连回执）才可用；不提交生成。', effect: 'runtime_write', flags: { 'dry-run': { type: 'bool', description: '仅返回编译计划与绑定草案，不写配置、不准备节点' } }, dry_run: true, input_schema: 'InlineBindingInput', output_schema: 'InlineBindingPreview', stdin_mode: 'explicit' }),
  'workflows cloud-readback': spec({ usage: 'workflows cloud-readback --input-file <request.json>', description: '由 Runtime 按指定区域核实自有云工作流并返回图 SHA、节点类型及缺失节点；不上传素材、不创建任务，节点存在不证明推理成功。', effect: 'read', input_schema: 'CloudWorkflowReadbackInput', output_schema: 'CloudWorkflowReadback' }),
  'capabilities list': spec({ usage: 'capabilities list', description: '读取平台能力分类、逻辑工作流实现和执行绑定目录；目录存在不证明后端当前可执行。', effect: 'read', output_schema: 'CapabilityCatalogResponse' }),
  'capabilities bindings': spec({ usage: 'capabilities bindings', description: '只读查看执行绑定的静态目录、列表可准备、节点核对、收录资格与历史推理；来源失败和未映射分别报告，不提交生成。', effect: 'read', output_schema: 'ExecutionBindingEvidenceList' }),
  'capabilities workflows': spec({ usage: 'capabilities workflows [--input-file <filters.json>]', description: '按 task_type、edit_scene、model、capability_id 过滤逻辑工作流；省略文件按空过滤读取，输出 {workflows:[...]}。', effect: 'read', input_schema: 'WorkflowCatalogQuery', output_schema: 'WorkflowsResponse' }),
  'capabilities execution-options': spec({ usage: 'capabilities execution-options <workflow_id> [--input-file <context.json>]', description: '为已选逻辑工作流预览执行绑定及阻塞原因；省略文件使用空上下文，不改变工作流或提交任务。', effect: 'read', positional: pos('workflow_id'), input_schema: 'WorkflowExecutionContext', output_schema: 'WorkflowExecutionResult' }),

  'canvas get': spec({ usage: 'canvas get <project_id>', description: '读取项目画布视图文档，以及执行图 revision 和独立的 view_revision。', effect: 'read', positional: pos('project_id'), output_schema: 'CanvasViewReadResult' }),
  'canvas save': spec({ usage: 'canvas save <project_id> --input-file <view.json>', description: '保存画布视图的 positions、collapsed、workflow、layout_mode、edge_style、avoid_nodes 或 workflow_views；仅传 layout_mode 时按该模式重新布局，默认 balanced；可带 expected_view_revision 做版本检查，此版本与执行图修订独立。', effect: 'runtime_write', positional: pos('project_id'), input_schema: 'CanvasViewWriteInput', output_schema: 'CanvasViewSaveResult' }),
  'canvas positions-save': spec({ usage: 'canvas positions-save <project_id> --input-file <positions.json>', description: '只保存 {positions:{...},expected_view_revision?:n}；输出 saved 为保存位置数量，版本冲突拒绝。', effect: 'runtime_write', positional: pos('project_id'), input_schema: 'CanvasPositionWriteInput', output_schema: 'CanvasViewPositionsSaveResult' }),
  'canvas workflow-get': spec({ usage: 'canvas workflow-get <project_id> [--revision <n>]', description: '读取可编辑的画布 ComfyUI 工作流；省略 revision 读取当前文档，指定时须为有效正整数；返回 doc、revision 和 document/legacy/empty 来源。', effect: 'read', positional: pos('project_id'), flags: { revision: int('已有工作流修订号，服务端要求正整数；省略读取当前文档') }, output_schema: 'CanvasWorkflowReadResult' }),
  'canvas workflow-save': spec({ usage: 'canvas workflow-save <project_id> --input-file <workflow.json>', description: '按 expected_revision 保存完整画布工作流 doc，返回新修订；与画布视图、执行图分开管理，不提交生成。', effect: 'runtime_write', positional: pos('project_id'), input_schema: 'CanvasWorkflowWriteInput', output_schema: 'CanvasWorkflowSaveResult' }),

  // With node-id the handler returns GraphNodeRunChoicesResponse; without it,
  // GraphRunHistoryResponse. There is no exported named union for this command.
  'node-runs list': spec({ usage: 'node-runs list <project_id> [--node-id <id>]', description: '无 node-id 时读取项目 GraphRunHistoryResponse；指定 node-id 时读取该节点 GraphNodeRunChoicesResponse。两种结果均保留各自封装，不是单个运行记录。', effect: 'read', positional: pos('project_id'), flags: { 'node-id': str('仅查询这个项目节点的运行选择记录') } }),
  };
}

export function workflowDomainSpecs(exits: Record<string, string>): Record<string, CommandSpec> {
  const spec = (usage: string, description: string, effect: Effect = 'read', extra: Partial<CommandSpec> = {}): CommandSpec => ({
    usage, description, effect, flags: {}, positional: pos(), mode: 'sync', resumable: false, dry_run: false, exit_codes: exits, ...extra,
  });
  return {
  'workflows create': spec('workflows create <project_id> --input-file <workflow.json>', '在项目工作流库创建工作流；输入 name、doc、io_schema 及可选案例图和预览节点', 'runtime_write', { positional: pos('project_id'), input_schema: 'CreateWorkflowDocumentInput', output_schema: 'CreateWorkflowDocumentResult' }),
  'workflows get': spec('workflows get <project_id> <workflow_id> [--revision <n>]', '读取本项目工作流的指定正整数修订；省略 revision 取当前修订', 'read', { positional: pos('project_id', 'workflow_id'), flags: { revision: int('工作流修订，必须大于 0；省略取当前修订') }, output_schema: 'WorkflowLibraryDetail' }),
  'workflows list': spec('workflows list <project_id>', '列出项目工作流库的名称、修订、节点数和输入输出接口', 'read', { positional: pos('project_id'), output_schema: 'WorkflowLibraryList' }),
  'workflows update': spec('workflows update <project_id> <workflow_id> --input-file <patch.json>', '按 expected_revision 更新本项目工作流；CLI 要求 expected_revision 为正整数，避免覆盖其他人的新修订', 'runtime_write', { positional: pos('project_id', 'workflow_id'), input_schema: 'UpdateWorkflowDocumentInput', output_schema: 'UpdateWorkflowDocumentResult' }),
  'workflows sources': spec('workflows sources --input-file <source-query.json>', '按 workflow_id 和固定 revision 查找各项目中的来源及文档 SHA；只查询，不复制', 'read', { input_schema: 'WorkflowLibrarySourcesInput', output_schema: 'WorkflowLibrarySources' }),
  'workflows import-library': spec('workflows import-library <project_id> --input-file <import.json>', '把来源项目的固定工作流修订导入目标项目；核验 expected_doc_sha256，保留工作流 ID 和修订，已有相同内容返回 already_present', 'runtime_write', { positional: pos('project_id'), input_schema: 'ImportLibraryWorkflowInput', output_schema: 'ImportLibraryWorkflowResult' }),
  'workflows inline-capabilities': spec('workflows inline-capabilities [--kind <region_edit|mv_shot|singing|sop_stage|music_plan|music_instrumental>] [--site <cn|international|local>] [--binding-id <id>]', '只读列出平台能力在各站和本机的内联路线状态：区域编辑、MV H3 镜头、H3 演唱、漫剧 SOP 阶段、纯音乐写谱及渲染各自的原件图哈希、站点载体、编译预检结果，以及是否已有该站该图的真实成功内联运行（qualified）、仅编译计划变了（drift）、还没跑过（pending）或被拒绝（blocked）；未 qualified 的站点该能力继续走已保存工作流路线。每项带探测运行的准备命令和成本相关参数。会读站点节点目录，不上传素材、不创建任务、不提交生成。', 'read', { flags: { kind: str('只看一种能力：region_edit、mv_shot、singing、sop_stage、music_plan 或 music_instrumental'), site: str('只看一个目标：cn、international 或 local（本机 ComfyUI：没有载体，免费，本机 GPU 关闭时为 blocked）'), 'binding-id': str('只看一个内联绑定 ID') }, output_schema: 'InlineCapabilityCatalog' }),

  };
}
