import { PROJECTS_DOMAIN_REQUEST_SCHEMAS, PROJECTS_DOMAIN_RESPONSE_SCHEMAS, PROJECTS_DOMAIN_HELP } from './projects/help.ts';
import { SYSTEM_DOMAIN_RESPONSE_SCHEMAS, SYSTEM_DOMAIN_HELP } from './system/help.ts';
import { AGENT_DOMAIN_REQUEST_SCHEMAS, AGENT_DOMAIN_RESPONSE_SCHEMAS, AGENT_DOMAIN_HELP } from './agent/help.ts';
import { SOP_DOMAIN_RESPONSE_SCHEMAS, SOP_DOMAIN_HELP } from './sop/help.ts';
import * as Contract from '@acp/contract';
import { z } from 'zod';
import type { GeneralHelpNote } from './general-help-types.ts';

/** Additional help for CLI bodies/results that are not a named HTTP contract.
 * These schemas only describe the CLI surface; importing this file never makes
 * a Runtime request, reads a user file, or executes an example. */
export const GENERAL_DOMAIN_REQUEST_SCHEMAS: Record<string, z.ZodTypeAny> = {
  ...PROJECTS_DOMAIN_REQUEST_SCHEMAS,
  'materials-v2 upload': Contract.RegisterBinaryMaterialQuery.omit({ sha256: true, size_bytes: true }),
  // index.ts forwards only text and refs, rather than the full AgentStepInput.
  ...AGENT_DOMAIN_REQUEST_SCHEMAS,
  // The HTTP patch accepts an omitted revision, while index.ts deliberately
  // requires an optimistic lock for this CLI entry point.
  'workflows update': Contract.UpdateWorkflowDocumentInput.extend({ expected_revision: z.number().int().positive() }),
};

const download = { kind: z.string(), bytes: z.number().int().nonnegative(), path: z.string() };
export const GENERAL_DOMAIN_RESPONSE_SCHEMAS: Record<string, z.ZodTypeAny> = {
  events: Contract.RunEvent.array(),
  ...PROJECTS_DOMAIN_RESPONSE_SCHEMAS,
  'workitems list': Contract.WorkItem.array(),
  'workitems events': Contract.RunEvent.array(),
  'attempts list': Contract.Attempt.array(),
  'materials list': Contract.MaterialView.array(),
  'materials download': z.object({ material_id: z.string(), ...download }).strict(),
  'materials-v2 list': Contract.MaterialDescriptor.array(),
  'materials-v2 media-info': z.object({ items: Contract.MediaInfo.extend({ summary: z.string() }).array() }).strict(),  'bindings list': Contract.MaterialBinding.array(),
  ...SYSTEM_DOMAIN_RESPONSE_SCHEMAS,
  ...SOP_DOMAIN_RESPONSE_SCHEMAS,

  'graph job-list': Contract.GraphJob.array(),
  'graph job-events': Contract.GraphJobEvent.array(),
  ...AGENT_DOMAIN_RESPONSE_SCHEMAS,



  'template-cases list': z.record(z.string(), z.array(z.string())),
};

type DomainHelpExample = NonNullable<GeneralHelpNote['examples']>[number];
const example = (description: string, args: string[], input?: Record<string, unknown>): DomainHelpExample => ({ description, args, ...(input ? { input } : {}) });
const bodies = (args: string[], input: Record<string, unknown>, description = '把 input 保存为 request.json，替换示例 ID 后运行；此处只展示，不会执行'): DomainHelpExample[] => [example(description, [...args, '--input-file', 'request.json'], input)];
const read = (args: string[]): DomainHelpExample[] => [example('替换示例 ID 后读取现有状态，不创建任务', args)];

/** Root help rendering may merge these details with the named contract schema.
 * Recovery instructions distinguish observing a request from resubmitting it. */
export const GENERAL_DOMAIN_HELP: Record<string, GeneralHelpNote> = {
  ...PROJECTS_DOMAIN_HELP,
  'workbench progress': {request_required:true, request_description:'指定 project_id 或 generation_id 二选一；offset 从 0 开始，limit 为 1–50，默认 50。',response_description:'分页任务摘要和真实当前步骤；细分过程由 workbench task 读取，查询不会重新提交生成。',examples:bodies(['workbench','progress'],{project_id:'proj_example',limit:50}),recovery:['读取失败后使用原项目或原批次再次查询，不创建新任务。']},
  'materials-v2 upload': {
    request_required: true,
    request_description: 'JSON必填type_id（image|video|audio|subtitle|latent|structured-data）、mime_type；retention_class默认project（durable|project|cache|ephemeral|quarantine），project_id默认null；name可选1..255字符，source可选1..80字符。不要填写sha256、size_bytes或metadata_json；SHA与字节数由--file内容计算。文件大小须为1字节至2GiB；--chunk-size范围1..8388608字节。',
    response_description: '成功时stdout为MaterialDescriptor（含material_id、sha256、size_bytes、mime_type等）。上传过程中stderr先输出{upload_id}，再输出{offset,size_bytes}；这些进度行不是最终素材回执。',
    recovery: ['保留stderr中的upload_id及原文件/元数据；用 uploads get <upload_id> 读取offset。', '重新运行本命令并传 --upload-id <原ID>，文件SHA、大小及全部元数据必须与会话一致；已完成会话返回原material_id，不重传。', '未知上传结果不要新建会话替代原会话；先查询原ID。需要结束未完成上传时用 uploads delete <upload_id>，该操作不等同删除已登记素材。'],
    examples: [example('首次上传本地参考图；只展示请求，替换真实文件及项目ID', ['materials-v2', 'upload', '--file', 'reference.png', '--input-file', 'request.json'], { type_id: 'image', mime_type: 'image/png', project_id: 'project_example', name: '角色参考图', source: 'manual_reference' }), example('续传同一文件，使用stderr返回的原上传ID', ['materials-v2', 'upload', '--file', 'reference.png', '--input-file', 'request.json', '--upload-id', 'upload_11111111-1111-4111-8111-111111111111'], { type_id: 'image', mime_type: 'image/png', project_id: 'project_example', name: '角色参考图', source: 'manual_reference' })],
  },
  ...AGENT_DOMAIN_HELP,
  events: { response_description: '裸RunEvent数组。每项seq为增量游标；空数组表示没有新事件，不等于任务已经完成。任务终态以status响应为准。', examples: read(['events', 'task_example', '--since', '12']) },
  'workitems list': { response_description: '裸WorkItem数组。workitem_id为控制命令的ID；current_run_id关联当前尝试。unknown/reconciling不是可直接重提的已知失败。', examples: read(['workitems', 'list', '--project-id', 'project_example']) },
  'workitems events': { response_description: '裸RunEvent数组，每项seq可用于下次--since；空数组只代表没有新增事件。', examples: read(['workitems', 'events', 'workitem_example', '--since', '12']) },
  'attempts list': { response_description: '裸Attempt数组，保留历史attempt_id、run_id、attempt_number、父尝试、错误信封及输入/输出素材；不会把失败历史替换为重试结果。', examples: read(['attempts', 'list', 'workitem_example']) },
  'materials list': { response_description: '裸MaterialView数组，字段包含material_id、kind、size_bytes、sha256、task_handle、created_at；不含媒体二进制。', examples: read(['materials', 'list']) },
  'materials download': { response_description: '本地下载回执{material_id:string,kind:string,bytes:非负整数,path:string}；kind为HTTP Content-Type，bytes为已写入字节数，path为--out路径。stdout没有媒体字节。', recovery: ['文件写入失败时先检查输出路径、权限与磁盘空间，再对同一素材重新下载；已有目标文件会覆盖。素材下载不会提交生成任务。'], examples: [example('下载已有素材；替换真实ID及目标文件路径', ['materials', 'download', 'material_example', '--out', 'reference.png'])] },
  'materials-v2 media-info': { response_description: '{items:[…]}，每个素材一项（按请求顺序，重复ID只出一项）：kind、width、height、aspect（如9:16；非精确时aspect_exact为false，真实比例在aspect_reduced）、megapixels、model{label,detail,site,based_on,source}、probe(ready|pending|failed|unavailable)，视频另有duration_seconds、fps、resolution_label；summary是可直接引用的一行文字。pending表示视频尺寸仍在后台读取，稍后重读同一命令；model.label为null表示导入素材，没有生成模型记录，不要猜。', recovery: ['只读命令，可重复运行；probe为pending时等几秒再读，failed说明文件不可解码，unavailable说明素材已过期清理、不存在或不是图片视频。'], examples: read(['materials-v2', 'media-info', 'material_example']) },
  'materials-v2 refine-options': { response_description: '{material_id, source_size, upscaled, is_2k, options:[…], refinements:[…]}。options 恒有两项（upscale、regenerate_2k）：available；不可用时 reason_code（NOT_IMAGE、ALREADY_UPSCALED、ALREADY_2K、NOT_GENERATED、NO_SEED、NO_BINDING、SIZE_UNKNOWN）与中文 reason；output_size 是输出像素尺寸，estimate_coins 是同一绑定最近成功任务的金币中位数（暂无历史为 null，不是报价），binding_id 与 model_label 说明用哪个绑定。refinements 是这张图已发起的全部精修，新的在前：state（submitted|running|succeeded|failed|unknown）读自图任务，成功后带 output_material_id 与 output_size，失败带 error。', recovery: ['只读命令，可重复运行；state 为 submitted/running 时稍后重读，succeeded 后用 output_material_id 取新图。', 'state 为 unknown 表示原任务结果未闭合：按 job_id 用 acp graph provider-tasks <job_id> 只读核对，不要换键重新精修。', '动作不可用时这张图仍可做另一个动作；NO_BINDING 先用 acp image-workspace bindings 看绑定是否就绪。'], examples: read(['materials-v2', 'refine-options', 'material_example']) },
  'materials-v2 refine': { response_description: '一次精修 {refinement_id, source_material_id, action, state, output_material_id, output_size, error, project_id, job_id, created_at, updated_at}。刚提交时 state 为 submitted（命令不等结果）；同一幂等键重跑返回同一条，不会再提交。用 acp materials-v2 refine-options <material_id> 看进度，成功后 output_material_id 是新图，进入名为“超分 · …”或“2K · …”的新图片作品（acp image-workspace get <project_id>）。退出码 2 的拒绝带 error.details.reason_code，说明该动作为什么不可用，没有创建作品、没有提交；退出码 27/28/29 是付费闸门：27 的 fix 给出带 --confirm 的同一条命令，28 额度满，29 安全停。退出码 25：这张图上的精修结果未知（state 为 unknown，可能已扣费），next 是 acp materials-v2 refine-options <material_id> 只读核对，没有重新提交；退出码 10 且 code=REFINE_FAILED：这次精修已失败。', recovery: ['结果未知（超时、断连，或退出码 25）时不要换幂等键：先 acp materials-v2 refine-options <material_id> 看 refinements，或原样重跑同一条命令（同键返回同一次精修）；原任务对账出结果前，同一张图同一动作的新键也会被拒绝（REFINE_RESULT_UNKNOWN）。', '上一次已 failed（退出码 10，REFINE_FAILED）想再做一次：先只读核对原任务确实没有产出、没有扣费，再换一个 --idempotency-key（重做会再花钱，先确认费用）。', '退出码 27 时由用户确认费用后，原样重跑并加 fix 里的 --confirm <token>。'], examples: [example('替换真实素材 ID；先用 refine-options 确认 upscale 可用，用户确认费用后再运行（付费）', ['materials-v2', 'refine', 'material_example', '--action', 'upscale']), example('同一张图再生成 2K（原提示词、原种子；付费）', ['materials-v2', 'refine', 'material_example', '--action', 'regenerate-2k'])] },
  'materials-v2 list': { response_description: '裸MaterialDescriptor数组，含类型、内容SHA、字节数、存储对象ID、metadata_json、项目归属与保留等级；默认最多1000项，按created_at及material_id降序，用最后一项的两个字段翻页。scope=public只返回公共素材，列表不读取二进制。', examples: read(['materials-v2', 'list', '--project-id', 'project_example', '--type-id', 'image']) },
  'bindings list': { response_description: '裸MaterialBinding数组，含binding_id、project_id、material_id、role、label及created_at；角色与素材ID用于后续输入绑定。', examples: read(['bindings', 'list', 'project_example']) },
  ...SYSTEM_DOMAIN_HELP,
  ...SOP_DOMAIN_HELP,

  'graph job-list': { response_description: '裸GraphJob数组，已解包HTTP的jobs字段；job_id用于job-get/events/cancel，run_ids用于检查原节点运行，不能把任务存在当作生成成功。', examples: read(['graph', 'job-list', 'project_example']) },
  'graph queue-load': {response_description:'国内 cn 与国际 international 的持久任务队列数量；包含排队、运行和对账，不等于正在推理的数量。',examples:read(['graph','queue-load'])},
  'graph job-events': { response_description: '裸GraphJobEvent数组，seq用于增量查询；任务是否终态以job-get的status为准。', examples: read(['graph', 'job-events', 'job_11111111-1111-4111-8111-111111111111', '--since', '12']) },




  'template-cases list': { response_description: '已解包HTTP cases字段的映射对象{模板ID:[图片引用字符串,...]}，不是{cases:{...}}；无案例时可能是空对象或空数组。', examples: read(['template-cases', 'list']) },

  submit: { response_description: '返回task_handle和estimate；此回执仅证明已接受任务，不证明生成完成。', recovery: ['保存原完整请求与idempotency_key；重复检查用 status <task_handle> 和 events <task_handle>。', '未收到回执时仅可保留原请求与原幂等键核对；更换键会创建新的生成任务，不能把它当作恢复。'], examples: bodies(['submit'], { pipeline: 'text-to-image', inputs: { text: '雨后街角的一盏暖灯' }, idempotency_key: 'example-image-001' }) },
  status: { response_description: 'TaskView.status为queued|running|succeeded|failed|canceled。命令退出0代表查询成功，仍须读取status/error判定业务结果；用run_id执行inspect查询最终material_id。', examples: read(['status', 'task_example']) },
  reconcile: { recovery: ['这是Runtime中断后的全局状态标记，会改变所有仍标记running的旧任务；不适合日常轮询。', '标记后的WorkItem须先 workitems get，再使用 workitems reconcile 对账其原provider任务；不要直接retry unknown/reconciling任务。'], examples: [example('仅在确认Runtime中断恢复场景后执行全局状态标记；示例不会运行', ['reconcile'])] },
  'workflows create': { recovery: ['结果未知时先 workflows list <project_id>，再get候选工作流核对文档；重新create可能得到另一个workflow_id。'] },
  'workflows update': { request_required: true, request_description: 'CLI必填expected_revision（大于0的整数）；name、doc、io_schema、case_images、preview_nodes为可选更新字段。此处比HTTP的UpdateWorkflowDocumentInput更严格，必须携带先前读取的修订。', recovery: ['先get读取当前revision，将它作为expected_revision。冲突或结果未知时再次get核对文档与revision，不得直接把expected_revision改成最新数字强行重放。'], examples: bodies(['workflows', 'update', 'project_example', 'workflow_example'], { expected_revision: 1, name: '参考图工作流' }) },
  'workflows sources': { response_description: '返回workflow_id、revision及sources；每个来源含project_id、project_status、doc_sha256。空sources表示找不到该固定修订，不应改用另一个修订冒充原来源。', examples: bodies(['workflows', 'sources'], { workflow_id: 'workflow_example', revision: 1 }) },
  'workflows inline-capabilities': {
    response_description: 'capabilities[] 每项：binding_id（节点 runninghub_inline_graph_ref 与回执里的名字）、state（qualified 已有本站该图该编译计划的真实成功内联运行；drift 只是编译计划变了，需再跑一次；pending 还没跑过；blocked 载体/开关/编译被拒，compile_problems 列出全部问题）、ready、carrier_workflow_id、expected_provider_prompt_sha256（准备好的节点钉的原件图哈希）、compile_plan_sha256、qualification（最新的合格运行）、probe（探测运行的准备命令和成本相关参数）。',
    recovery: ['state=pending：按 probe.command 在测试项目准备探测节点，acp paid quote 报价、经确认后 acp graph job-submit --confirm 提交一次；成功后本命令即显示 qualified，不需要另外登记。blocked：按 reason 与 compile_problems 修正登记表载体、compiled_inline.enabled 或原件图，不在这里绕过；未 qualified 的站点该能力继续走已保存工作流路线。'],
    examples: [example('看区域编辑在国内站的内联状态；可用 --kind、--site、--binding-id 缩小范围，不读取 JSON', ['workflows', 'inline-capabilities', '--kind', 'region_edit', '--site', 'cn'])],
  },
  'workflows import-library': { recovery: ['先workflows sources查明固定修订及doc_sha256，再将它填入expected_doc_sha256。结果未知可用同一目标项目、来源、工作流ID、revision和SHA重放；相同已导入内容返回already_present。', 'SHA不符或目标已有不同内容时停止覆盖，重新核对来源；不要删除目标工作流来规避冲突。'], examples: bodies(['workflows', 'import-library', 'project_target'], { source_project_id: 'project_source', workflow_id: 'workflow_example', revision: 1, expected_doc_sha256: 'a'.repeat(64) }, '先用workflows sources取得真实来源和SHA；示例SHA只是占位，不证明任何文件内容') },
  'workitems create': { recovery: ['保留原idempotency_key和请求；已取得workitem_id后只用get/events观察。', '断线后先按项目list核对原幂等键；unknown/reconciling使用reconcile，不通过更换幂等键重提。'] },
  'workitems retry': { recovery: ['仅已知终态succeeded/failed/canceled允许retry；它创建新Attempt并可能再次付费。先 attempts list <workitem_id> 保留来源，确认要重做后再调用。', '原结果未知先workitems reconcile；retry不是provider恢复入口。'] },
  'workitems reconcile': { response_description: '返回{workitem,provider_status,external_task_id,material_id}；provider_status=pending时原任务尚无终局，material_id可能为null。', recovery: ['仅unknown/reconciling且持久化原provider身份完整的WorkItem可对账。provider_status=pending时继续观察原任务，不提交新任务。', '无法恢复或缺少身份时保留原记录与错误信息，由操作者核对provider；不得伪造任务ID或直接转成成功。'] },



  'graph timeline-edit': { recovery: ['先graph get取得base_revision；批量编辑原子保存，失败不写入。超时先读graph核对，不盲目重放。原曲与冻结时间轴只读。'], examples: bodies(['graph','timeline-edit','project_example','timeline_example'], {base_revision:1,edits:[{op:'trim_clip',clip_id:'shot',start_frame:0,end_frame:240}]}) },
  'materials-v2 timeline-preview': { recovery: ['只生成可丢弃缓存，解码失败不会改原素材。'], examples: read(['materials-v2','timeline-preview','material_example']) },
  'graph patch': { recovery: ['base_revision必须来自graph get。超时后先graph get/revisions核对修改是否已经生效；没有请求幂等键，不要在新revision上盲目重放旧ops。'], examples: bodies(['graph', 'patch', 'project_example'], { base_revision: 1, ops: [{ op: 'rename_node', node_id: 'node_example', title: '参考图' }] }) },
  'graph run': { request_required: false, request_description: '请求体可省略或为{}；可选confirm_publish:boolean、retry_distribution_run_id:string、retry_platforms:平台数组、randomize_seed:boolean。再次run可能触发新的模型执行。', recovery: ['同步调用断线时先 graph run-latest <project_id> <node_id>，再用返回node_run_id执行graph run-get核对；不要自动再次run。', '付费enforce节点应使用graph job-submit及其付费报价/授权流程；不能用同步run绕过。'], examples: bodies(['graph', 'run', 'project_example', 'node_example'], {}) },
  'graph run-get': { response_description: 'GraphRunRecordResponse中的inputs_json、outputs_json、error_json是JSON字符串（error_json可为null），需解析后读取素材映射/错误；不要误当为已解析对象。', examples: read(['graph', 'run-get', 'node_run_example']) },
  'graph run-latest': { response_description: '返回最近运行摘要{node_run_id,status,outputs,stale}，无历史运行时返回null；stale=true表示结果针对旧图内容，不能当作当前配置的新结果。', examples: read(['graph', 'run-latest', 'project_example', 'node_example']) },
  'graph reconcile-cloud': { recovery: ['先 graph provider-tasks <job_id> 获取原node_run_id、external_task_id、request_hash；把实际身份逐项填入original_tasks，并明确confirmed:true。', '对账只取回原云任务，不创建新的生成。身份不完整或未知时保留unknown，不能捏造request_hash或重提。'], examples: bodies(['graph', 'reconcile-cloud', 'job_11111111-1111-4111-8111-111111111111'], { confirmed: true, original_tasks: [{ node_run_id: 'node_run_example', external_task_id: 'provider_task_example', request_hash: 'a'.repeat(64) }] }, '只展示原身份对账格式；必须用provider-tasks返回的真实ID和SHA替换占位值') },



  'distribution start': { response_description: 'DistributionRun.status为pending|running|succeeded|partially_failed|failed；逐平台receipts.status才区分uploaded、draft、published、failed。succeeded不等同全部公开发布。', recovery: ['保存distribution_run_id；回执未知先 distribution list --delivery-id <delivery_id> 定位原运行，再用get/specs核对实际平台回执。', '相同内容的成功意图返回原运行；在途、未知或已有失败的意图拒绝重复start。不要改变内容绕过原意图查重；正式发布仍须对应本次发布的明确确认。'] },
  'distribution list': { response_description: '返回{runs:[DistributionRun,...]}，保留HTTP的runs包装。用--delivery-id定位同一交付的所有历史分发；旧记录不因当前渠道离线而消失。', examples: read(['distribution', 'list', '--delivery-id', 'delivery_example']) },
};
