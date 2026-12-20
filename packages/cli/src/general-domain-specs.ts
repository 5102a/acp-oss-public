import { ERROR_EXIT_CODES } from './exit-codes.ts';
import { projectSpecs, baselineSpecs } from './projects/specs.ts';
import { systemProfileSpecs } from './system/specs.ts';
import { agentRunSpecs, agentSessionSpecs } from './agent/specs.ts';
import { sopRecipeSpecs, sopProductionSpecs } from './sop/specs.ts';
import { taskPipelineSpecs, taskWorkItemSpecs, taskGraphJobSpecs } from './tasks/specs.ts';
import { distributionSpecs } from './distribution/specs.ts';
import { workflowDomainSpecs } from './workflows/specs.ts';
import { assetsDomainSpecs } from './assets/specs.ts';
import type { CommandSpec, Effect, FlagSpec } from './command-spec.ts';

// Keep this module data-only: command-spec.ts imports it, so imports from that
// module must remain type-only. Specs describe the actual CLI, not the wider HTTP
// input surface. In particular, a list of T is not the named schema T.
const none = { min: 0, max: 0, names: [] as string[] };
const pos = (...names: string[]) => ({ min: names.length, max: names.length, names });
const str = (description: string, required = false): FlagSpec => ({ type: 'string', description, ...(required ? { required } : {}) });
const int = (description: string): FlagSpec => ({ type: 'int', description });

/** The shared index.ts error mapping. A fetch error without any HTTP answer (refused, reset, timed out) and an ADAPTER_UNAVAILABLE PlatformError exit 6;
 * any other raw error and any unmapped error code exit 10. */
const exits = { '0': '请求成功；任务、校验和发布的业务结果仍须读取响应中的状态或检查结果', ...ERROR_EXIT_CODES };
function spec(usage: string, description: string, effect: Effect = 'read', extra: Partial<CommandSpec> = {}): CommandSpec {
  return { usage, description, effect, flags: {}, positional: none, mode: 'sync', resumable: false, dry_run: false, exit_codes: exits, ...extra };
}

export const GENERAL_DOMAIN_SPECS: Record<string, CommandSpec> = {
  'screenwriting list':spec('screenwriting list','列出可持续维护的编剧项目；产物默认长期进入素材库','read',{output_schema:'ScreenwritingList'}),
  'screenwriting create':spec('screenwriting create --input-file <request.json>','创建编剧项目，支持MV、短片、长篇影视、短视频、短剧、漫剧、小说；按idempotency_key恢复','runtime_write',{input_schema:'CreateScreenwritingInput',output_schema:'ScreenwritingWorkspace'}),
  'screenwriting get':spec('screenwriting get <project_id>','读取编剧项目、大纲正文版本、评测及跨模块引用','read',{positional:pos('project_id'),output_schema:'ScreenwritingWorkspace'}),
  'screenwriting read':spec('screenwriting read <project_id> <document_id> [--version <n>]','读取指定编剧文档版本原文；省略version读取最新版本','read',{positional:pos('project_id','document_id'),flags:{version:int('文档版本号')},output_schema:'ScreenwritingRead'}),
  'screenwriting calls':spec('screenwriting calls <project_id>','核对编剧原请求、模型回复、失败原因和素材；失败不盲目重投','read',{positional:pos('project_id'),output_schema:'ScreenwritingCalls'}),
  'screenwriting save':spec('screenwriting save <project_id> --input-file <request.json>','保存正文为新版本，核对expected_revision并保留旧稿；默认长期素材','runtime_write',{positional:pos('project_id'),input_schema:'SaveScreenwritingInput',output_schema:'ScreenwritingWorkspace'}),
  'screenwriting import':spec('screenwriting import <project_id> --input-file <request.json>','解析已登记的TXT、Markdown、DOCX或PDF资料并保留原文件；跨项目须使用资产','runtime_write',{positional:pos('project_id'),input_schema:'ImportScreenwritingInput',output_schema:'ScreenwritingWorkspace'}),
  'screenwriting generate':spec('screenwriting generate <project_id> --input-file <request.json>','按工业化阶段生成、定向改稿或续写；复用文本队列与费用准入，保留原调用；不代确认制作','external_model',{positional:pos('project_id'),input_schema:'GenerateScreenwritingInput',output_schema:'ScreenwritingWorkspace'}),
  'screenwriting review':spec('screenwriting review <project_id> --input-file <request.json>','发展编辑与独立连续性复核按类型多维评测；核验逐字原文证据，绑定当前版本，不能代替人工确认','external_model',{positional:pos('project_id'),input_schema:'ReviewScreenwritingInput',output_schema:'ScreenwritingWorkspace'}),
  'screenwriting reuse':spec('screenwriting reuse <project_id> --input-file <request.json>','引用已选入资产库的固定剧本版本；正式制作须当前评测通过，目标模块仍需用户确认','runtime_write',{positional:pos('project_id'),input_schema:'ReuseScreenwritingInput',output_schema:'ScreenwritingReuse'}),
  describe: spec('describe <pipeline>', '查询管线描述及输入 JSON Schema，不提交任务', 'read', { positional: pos('pipeline'), output_schema: 'DescribeResult' }),
  validate: spec('validate --input-file <request.json>', '校验 SubmitRequest；读取响应 ok 与 errors 判断是否通过，返回报告本身不等于生成成功', 'read', { input_schema: 'SubmitRequest', output_schema: 'ValidationResult' }),
  plan: spec('plan --input-file <request.json>', '解析 SubmitRequest 并生成执行计划，不提交任务', 'read', { input_schema: 'SubmitRequest', output_schema: 'PlanResult' }),
  estimate: spec('estimate --input-file <request.json>', '预估 SubmitRequest 的执行成本，不提交任务', 'read', { input_schema: 'SubmitRequest', output_schema: 'Estimate' }),
  ...taskPipelineSpecs(spec),

  ...projectSpecs(spec),

  ...workflowDomainSpecs(exits),
  ...baselineSpecs(spec),

  ...taskWorkItemSpecs(spec),

  ...assetsDomainSpecs(exits),
  ...systemProfileSpecs(spec),

  ...sopRecipeSpecs(spec),

  'graph get': spec('graph get <project_id>', '读取项目当前图及其修订，不执行图节点', 'read', { positional: pos('project_id'), output_schema: 'ProjectGraph' }),
  'graph revisions': spec('graph revisions <project_id>', '读取项目图修订历史及摘要', 'read', { positional: pos('project_id'), output_schema: 'GraphRevisionListResponse' }),
  'graph timeline-edit': spec('graph timeline-edit <project_id> <node_id> --input-file <edits.json>', '以人机共用操作原子编辑时间线：增删轨道/片段、裁切、分割、重排、叠化、画中画、静音与锁定；不导出、不推进人工决定', 'runtime_write', { positional: pos('project_id', 'node_id'), input_schema: 'TimelineEditInput', output_schema: 'ProjectGraph' }),
  'graph patch': spec('graph patch <project_id> --input-file <patch.json>', '按 GraphPatch 的基准修订和操作列表写入项目图；冲突时拒绝覆盖', 'runtime_write', { positional: pos('project_id'), input_schema: 'GraphPatch', output_schema: 'ProjectGraph' }),
  'graph validate': spec('graph validate <project_id>', '校验当前图的类型、连接和执行约束；读取响应中的校验结果判断是否通过', 'read', { positional: pos('project_id'), output_schema: 'GraphValidationResult' }),
  'graph compile': spec('graph compile <project_id> [--revision <n>]', '把指定图修订编译并保存为不可变执行快照；省略 revision 取当前修订，不执行节点', 'runtime_write', { positional: pos('project_id'), flags: { revision: int('图修订号；省略取当前修订') }, output_schema: 'ExecutionSnapshot' }),
  'graph impact': spec('graph impact <project_id> --input-file <changes.json>', '计算变更节点对下游的影响；输入 {changed_node_ids:[...]}，不执行或修改节点', 'read', { positional: pos('project_id'), input_schema: 'GraphImpactInput', output_schema: 'ImpactAnalysis' }),
  'graph inspect': spec('graph inspect <snapshot_id>', '读取已保存的不可变图执行快照', 'read', { positional: pos('snapshot_id'), output_schema: 'ExecutionSnapshot' }),
  'graph run-snapshot': spec('graph run-snapshot <project_id> <node_id>', '读取节点将使用的输入、引用及配置快照，不提交执行', 'read', { positional: pos('project_id', 'node_id'), output_schema: 'GraphNodeRunSnapshot' }),
  'graph run': spec('graph run <project_id> <node_id> [--input-file <request.json>]', '同步执行指定图节点并等待结果，节点可能调用模型；付费 enforce 域会拒绝没有 Graph Job 授权的付费节点', 'paid', { positional: pos('project_id', 'node_id'), input_schema: 'GraphRunInput', output_schema: 'GraphRunResult', mode: 'job' }),
  'graph run-get': spec('graph run-get <node_run_id>', '读取指定节点运行的记录和回执，不重复执行', 'read', { positional: pos('node_run_id'), output_schema: 'GraphRunRecordResponse' }),
  'graph run-latest': spec('graph run-latest <project_id> <node_id>', '读取指定项目节点最近一次运行', 'read', { positional: pos('project_id', 'node_id'), output_schema: 'GraphRunLatestResponse' }),
  ...taskGraphJobSpecs(spec),
  'graph gate-resolve': spec('graph gate-resolve <project_id> <node_id> --input-file <decision.json>', '记录指定图节点的门禁决定；输入 GateResolveInput，必须以真实审核决定为依据', 'runtime_write', { positional: pos('project_id', 'node_id'), input_schema: 'GateResolveInput', output_schema: 'GateResolveResponse' }),
  'graph stylist-apply': spec('graph stylist-apply <project_id> <node_id> --input-file <choice.json>', '将已有造型建议中的选择应用到项目图', 'runtime_write', { positional: pos('project_id', 'node_id'), input_schema: 'StylistApplyInput', output_schema: 'StylistApplyResponse' }),
  'graph writer-preview': spec('graph writer-preview <project_id> <node_id> --input-file <target.json>', '预览已有编剧建议对目标的修改；输入 {target:...}，不重新调用编剧模型', 'read', { positional: pos('project_id', 'node_id'), input_schema: 'WriterPreviewInput', output_schema: 'WriterPreviewResponse' }),
  'graph writer-apply': spec('graph writer-apply <project_id> <node_id> --input-file <proposal.json>', '把已生成的编剧建议按目标与修订约束应用到项目图', 'runtime_write', { positional: pos('project_id', 'node_id'), input_schema: 'WriterApplyInput', output_schema: 'WriterApplyResponse' }),
  'graph director-preview': spec('graph director-preview <project_id> <node_id>', '预览已有导演建议对项目图的修改，不重新调用导演模型', 'read', { positional: pos('project_id', 'node_id'), output_schema: 'DirectorPreviewResponse' }),
  'graph director-apply': spec('graph director-apply <project_id> <node_id> --input-file <proposal.json>', '把已生成的导演建议应用到项目图并返回修改结果', 'runtime_write', { positional: pos('project_id', 'node_id'), input_schema: 'DirectorApplyInput', output_schema: 'DirectorApplyResponse' }),
  'graph distribution-preflight': spec('graph distribution-preflight <project_id> <node_id>', '检查已有交付节点的分发准入和素材状态，不上传或发布', 'read', { positional: pos('project_id', 'node_id'), output_schema: 'GraphDeliveryPreflightResponse' }),

  ...agentRunSpecs(spec),
  ...sopProductionSpecs(spec),
  ...agentSessionSpecs(spec),

  ...distributionSpecs(exits),
  'template-cases list': spec('template-cases list', '读取模板案例图映射，输出为 {模板ID:[图片引用,...]}；已解包 HTTP cases 字段'),
  'template-cases set': spec('template-cases set <template_id> --input-file <cases.json>', '设置指定模板的案例图列表，输入 {case_images:[字符串引用,...]}', 'runtime_write', { positional: pos('template_id'), input_schema: 'TemplateCasesInput', output_schema: 'TemplateCasesSaveResponse' }),
};
