import { SOP_MEDIA_RESPONSE_SCHEMAS, SOP_MEDIA_HELP } from './sop/help.ts';
import { z } from 'zod';
import * as Contract from '@acp/contract';
import type { GeneralHelpNote } from './general-help-types.ts';
import { GENERAL_MEDIA_SPECS } from './general-media-specs.ts';
import { PRODUCTION_MEDIA_REQUEST_SCHEMAS, PRODUCTION_MEDIA_RESPONSE_SCHEMAS, PRODUCTION_MEDIA_HELP } from './general-production-media-help.ts';
import { RESOURCE_SERVICE_REQUEST_SCHEMAS, RESOURCE_SERVICE_RESPONSE_SCHEMAS, RESOURCE_SERVICE_HELP } from './general-resource-service-help.ts';

// These derived contracts document the CLI envelope, not a replacement Runtime validator.
// In particular the ForgePlanInput is strict: extend its object, never intersect a strict
// request with an unrelated catalogs object (that would reject the real CLI envelope).
const forgePlanRequest = Contract.ForgePlanInput.extend({ catalogs: z.array(z.string()).min(1) }).strict();
const path = z.string();
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const count = z.number().int().nonnegative();
const catalogSummary = z.object({ catalog_file: path, batch_id: z.string(), revision: z.number().int().positive(), assets: count, selections: count }).strict();
const recipeBinding = z.object({ candidate_id: z.string(), sha256: sha, path, material_id: z.string().optional() }).strict();
const planResponse = z.object({
  schema: z.literal('asset-forge-plan-v1'), seed: z.string(), status: z.enum(['ready', 'insufficient_compatible_combinations']),
  requested: z.number().int().positive(), available: count, incompatible: count, excluded: count, generation_submitted: z.literal(false),
  catalog_versions: z.array(z.object({ batch_id: z.string(), revision: z.number().int().positive(), snapshot_sha256: sha }).strict()),
  recipes: z.array(z.object({ recipe_id: z.string(), bindings: z.record(z.string(), recipeBinding) }).strict()),
  handoff: z.object({ image_skill: z.literal('image-edit-forge'), preserve_identity: z.literal(true),
    reference_roles: z.object({ person: z.literal('identity'), outfit: z.literal('clothing'), hairstyle: z.literal('hair'), accessory: z.literal('accessory'), scene: z.literal('environment') }).strict(),
    visual_review_required: z.literal(true),
  }).strict(), out_file: path,
}).strict();
const batchItem = z.object({ status: z.enum(['pending', 'intent', 'submitted']), result: Contract.SubmitResult.optional() }).strict();
const batchResultFields = { state_file: path, items: z.array(batchItem) };
const batchResult = z.union([
  z.object({ ...batchResultFields, execution_status: z.literal('submitted') }).strict(),
  z.object({ ...batchResultFields, execution_status: z.literal('blocked'), error: z.string(), recovery: z.string() }).strict(),
]);

export const GENERAL_MEDIA_REQUEST_SCHEMAS: Record<string, z.ZodTypeAny> = {
  'asset-forge plan': forgePlanRequest,
  ...PRODUCTION_MEDIA_REQUEST_SCHEMAS,
  ...RESOURCE_SERVICE_REQUEST_SCHEMAS,
};

export const GENERAL_MEDIA_RESPONSE_SCHEMAS: Record<string, z.ZodTypeAny> = {
  'asset-forge scan': catalogSummary,
  'asset-forge import': catalogSummary,
  'asset-forge annotate': catalogSummary,
  'asset-forge select': catalogSummary,
  'asset-forge verify': z.object({ valid: z.literal(true), batch_id: z.string(), revision: z.number().int().positive(), assets: count, visual_reviewed: z.literal(false) }).strict(),
  'asset-forge extract': z.object({ count, directory: path, gallery: path, manifest_file: path }).strict(),
  'asset-forge contact': z.object({ count, sheets: z.array(path), originals_changed: z.literal(false) }).strict(),
  'asset-forge plan': planResponse,
  'asset-forge register': z.object({ subject: z.object({ subject_id: z.string(), version: z.number().int().positive() }).strict().optional(), receipt_dir: path, generation_submitted: z.literal(false), production_approved: z.literal(false), catalog_file: path }).strict(),
  'h3-motion-sop list': Contract.H3MotionSopRun.array(),
  'h3-motion-sop events': Contract.H3MotionSopEvent.array(),
  ...SOP_MEDIA_RESPONSE_SCHEMAS,



  'batch submit': batchResult,
  'batch resume': batchResult,
  'schema list': z.object({ schemas: z.array(z.string()) }).strict(),
  ...PRODUCTION_MEDIA_RESPONSE_SCHEMAS,
  ...RESOURCE_SERVICE_RESPONSE_SCHEMAS,
};

const noBody: GeneralHelpNote = { request_required: false };
const registerRecovery = [
  '失败后先检查 receipt-dir 中 scope.json、*.intent.json 和 *.result.json；继续使用相同素材、目标 Runtime 和回执目录。',
  '已成功的 result 回执会与 Runtime 核对后复用；只有 intent、没有 result 表示结果未知，须先查询服务端，命令不会自动重发。',
  '--out 必须不存在；完整成功后直接使用输出 catalog。已存在的旧目录修订不能覆盖，不能借换输出文件绕过未决 intent。',
];
const batchRecovery = [
  '先用 batch get 查看 journal，并用 status <task_handle> 核对已返回的原任务。intent 不表示服务端没有提交成功。',
  'batch resume 必须使用完全相同的 BatchSubmitInput、--base-url 和 --state-file；跳过 submitted，对未决 intent 仍复用原请求的幂等键。',
  '活动或遗留 .lock、.tmp 不会自动清除；先核对原进程及文件，不创建新批次或替代键来绕过未知结果。',
];
const opsResult = 'stdout 是外层操作信封：--dry-run 返回 {execution_status:"planned",executable:string,argv:string[],launch:false}；真正执行返回 {operation:string,exit_code:number|null,result:子脚本原JSON}。CLI 退出码取子进程 exit_code（null 映射1）；result 不是固定 SOP Run。非JSON子进程输出会转为 INTERNAL_ERROR(10)，但不证明操作未执行。';

const specificHelp: Record<string, GeneralHelpNote> = {
  'asset-forge scan': { response_description: 'stdout 是目录摘要，assets/selections 是数量，不是数组；完整 ForgeCatalog 写入 catalog_file 的绝对路径，可用 schema get ForgeCatalog 查文件格式。metadata_file 默认 metadata.jsonl，manual_only=false，categories/source_ids=[]；scan 不代替视觉审核。', recovery: ['输出文件必须不存在；失败先检查输出和来源，勿覆盖已保存目录修订。'] },
  'asset-forge import': { response_description: 'stdout 是目录摘要；完整 ForgeCatalog 写入 catalog_file。仅接受真实 PNG/JPEG/WebP 文件，并保存文件 SHA；不会返回或生成图片字节。' },
  'asset-forge annotate': { request_description: 'body 为 ForgeAnnotateInput；expected_revision 必须等于 --catalog 当前修订，candidate_id 必须存在。空 annotations 或来源字节已变会拒绝；新修订写 --out。', response_description: 'stdout 是目录摘要；完整目录修订保存在 catalog_file，原 --catalog 文件不覆盖。' },
  'asset-forge select': { request_description: 'body 为 ForgeSelectInput；expected_revision 对应当前目录。choices 的 aspect 默认 candidate，decision 为 shortlist/exclude/hold；evidence_ref 只记录选角来源，不能冒充生产审批。', response_description: 'stdout 是目录摘要，selections 为当前累计选择记录数；完整记录在 catalog_file。' },
  'asset-forge verify': { ...noBody, response_description: 'valid:true 仅说明目录契约及素材文件身份校验通过；assets 为候选数量，visual_reviewed 固定 false。输入 --catalog 文件为 ForgeCatalog。' },
  'asset-forge extract': { request_description: 'body 仅含 candidate_ids:string[]（非空）；候选必须属于 --catalog，输出目录必须不存在。manifest 与图库保留原字节及来源。', response_description: '返回 count 和绝对路径 directory/gallery/manifest_file。manifest_file 为 asset-forge-extract-v1：{schema,batch_id,catalog_revision,assets:[ForgeAsset 加 original_path,path,filename]}；此文件可直接交给 asset-forge contact。', recovery: ['没有续跑入口；先核对已生成文件，不覆盖既有目录。另选新目录前核实是否需要重新导出。'] },
  'asset-forge contact': { ...noBody, response_description: '返回 {count:素材数,sheets:联系表绝对路径数组,originals_changed:false}；每页最多5个原比例缩略图，不裁切原图。无 JSON body；--manifest 必须是 asset-forge extract 的非空 asset-forge-extract-v1 清单，assets 中需有 path、sha256、candidate_id、name，framing 默认 unknown、manual_keep 默认 false、score 可缺省。先核对每张真实图片 SHA，输出目录须不存在；--python 默认 ACP_PYTHON 或 python。', recovery: ['失败可能留下本次新目录；先核对源素材与目录，不覆盖、不宣称已通过视觉审核。'] },
  'asset-forge plan': {
    request_required: true,
    request_description: 'CLI body 是 ForgePlanInput 加必填 catalogs:string[] 路径数组。seed 和 count 必填；count 1..100，pools.person 非空，其余角色池可省略；locks={}、context_tags=[]、excluded_recipe_ids=[]、require_shortlisted=true。每个已提供的池必须非空且无重复，锁定候选必须属于相应池；跨目录 candidate_id 不能重复。默认要求候选已为用途 shortlist，排除项不可复用；候选组合空间最多100000。所引用素材必须真实存在且 SHA 不变。',
    response_description: 'stdout 为 asset-forge-plan-v1 加绝对 out_file；写入文件的计划不含 out_file。requested 为目标数量，available 为过滤后的可用组合总数，recipes 最多 requested 条；status=insufficient_compatible_combinations 仍写计划并返回退出码2。generation_submitted=false，handoff 只是生成交接说明。',
    examples: [{ description: '规划一个已选人物的组合；路径和候选ID须替换为真实目录内容', args: ['asset-forge', 'plan', '--input-file', '-', '--out', 'C:/ACP/plan-v1.json'], input: { catalogs: ['C:/ACP/catalog.json'], seed: 'preview-1', count: 1, pools: { person: ['person-a'] } } }],
    recovery: ['计划不足时检查 available/incompatible/excluded 和池约束，修改请求后输出新计划文件；不要把部分计划当生成完成。'],
  },
  'asset-forge register': { request_description: 'body 为 ForgeRegisterInput；candidate_ids 非空。subject 可省略；若提供，person_candidate_ids 必须都是本次 candidate_ids 中的 person 素材，仅创建一个主体。登记前核对文件 SHA；--receipt-dir 绑定本次输入和 Runtime，--out 必须为新文件。', response_description: 'stdout 返回 catalog_file 和 receipt_dir 绝对路径、generation_submitted:false、production_approved:false；只有请求包含 subject 时返回 subject:{subject_id,version}。素材ID写入新 ForgeCatalog，不在 stdout 单独列出；catalog 对象不会内嵌输出。', recovery: registerRecovery },
  'h3-motion-sop list': { ...noBody, response_description: '直接返回 H3MotionSopRun 数组，没有 runs/data 外层；空项目返回 []。列表不会推进执行。' },
  'h3-motion-sop events': { ...noBody, response_description: '直接返回 H3MotionSopEvent 数组，没有 events/data 外层；读取修订历史，不推进阶段。' },
  ...SOP_MEDIA_HELP,











  'batch submit': { request_description: 'body 为 BatchSubmitInput：requests 数组1..100，每项 SubmitRequest 的 idempotency_key 必须互不重复；这个跨项去重规则不在导出的JSON Schema里。--state-file 父目录须存在，文件必须尚不存在。', response_description: '返回 submitted 或 blocked 信封；items 的 pending/intent/submitted 对应原请求顺序，submitted.result 是 SubmitResult（task_handle 和 estimate）。submitted 仅表示全部已提交，不表示任务完成。blocked 仍可能有已提交或结果未知项，并包含 error/recovery。', recovery: batchRecovery },
  'batch resume': { request_description: '必须提供与原批次相同的 BatchSubmitInput；请求哈希、Runtime URL、项数与状态必须吻合。复用原幂等键，不支持在原 journal 中改请求或追加任务。', response_description: '返回结构同 batch submit；pending/intent 不保证提供方没有任务，必须结合原 task_handle 或幂等记录对账。', recovery: batchRecovery },
  'batch get': { ...noBody, response_description: '直接 JSON.parse(--state-file) 后输出；命令本身不验证文件内容。正常 CLI journal 为 {schema:"acp-batch-v1",request_sha256:string,base_url:string,items:[{status:"pending"|"intent"|"submitted",result?:SubmitResult}]}，这里没有 execution_status 或 state_file 外层。不可把任意读入文件当已验证批次。', recovery: batchRecovery },
  'schema list': { ...noBody, response_description: '返回 {schemas:string[]}，名称排序；只列实际导出的 Zod 契约，包括 CLI 批次和 ops 契约。' },
  'schema example': { ...noBody, response_description: '直接输出 JSON 骨架（不是信封）：对象契约是只含必填字段的对象，字符串为 "<...>" 占位，数字取最小值，布尔 false，数组放一个元素；联合契约取 --branch 指定的分支（默认 0）。骨架可 > file.json 后改写；占位值不保证通过校验，写完用对应命令的 --dry-run 或 schema get 的 JSON Schema 核对。', examples: [{ description: '看一个输入契约的骨架。', args: ['schema', 'example', 'SubmitRequest'] }, { description: '联合契约的第 2 个分支，并带可选字段。', args: ['schema', 'example', 'MusicCreativeReviewerReceipt', '--branch', '2', '--optional'] }] },
  'schema get': { ...noBody, response_description: '返回 JSON Schema draft-07 文档，通常为 {$ref:"#/definitions/<name>",definitions:{[name]:JSONSchema},$schema:"http://json-schema.org/draft-07/schema#"}。JSON Schema 无法表达全部 Zod refine/superRefine、文件存在和来源身份约束，需结合命令的语义说明；未知契约名退出2。' },
  'ops sop-operator': {
    request_description: '外层body为SopOperatorOperation。input_file 是被调用 sop 子命令的业务请求JSON文件：rework-policy-set→SopReworkPolicySetRequest；select-best→SopBestAvailableSelectionRequest；review-result-reconcile→SopReviewResultReconcileRequest；cross-review→DramaSopReviewRequest；checkpoint-policy-set→SopCheckpointPolicySetRequest；checkpoint-demo-review→SopCheckpointActionRequest；checkpoint-reconcile-preexecution→SopCheckpointReconcileRequest；checkpoint-reconcile-native-error→SopCheckpointNativeErrorReconcileRequest；review-abandon-unknown→SopReviewAbandonUnknownRequest；review-resume-abandoned→SopReviewResumeAbandonedRequest；acceptance-standard-set→SopAcceptanceStandardSetRequest；checkpoint-adopt-verified-report→SopCheckpointAdoptVerifiedReportRequest。可用 schema get 查询每个契约。secret_file 为已配置的DPAPI凭据文件，不在请求中填明文令牌；--dry-run不解密或读取内层业务JSON。',
    response_description: `${opsResult} sop-operator 的 result 为所选 sop 子命令的返回契约或错误信封，具体结构见相应 acp help sop <command>，不会新增一层批准状态。`,
    recovery: ['先核对对应 SOP 运行、原命令键和回执；未知执行结果不自动重跑，--dry-run 只证明包装参数能组装。'],
  },
  'ops sop-stage': {
    request_description: 'body为SopStageOperation。非B0阶段可省略node_id：只有当前阶段恰好匹配一个真实producer时才自动选择；多匹配必须显式指定。可省略output_ports并使用经过真实端口核验的标准映射；自定义映射为{slot:port}，键集合必须完整匹配当前阶段required_output_slots，值必须是真实输出端口；不猜未核验的节点。poll_minutes默认120、范围1..1440。cloud_plan_file按该阶段要求提供既有可信SopCloudPlan。只操作所请求阶段，current_stage必须吻合；恢复时节点、端口、冻结输入和execution身份不得改变。',
    response_description: `${opsResult} 成功result={project_id,run_id,handled_stage,current_stage,status,evidence:string,next_stage_executed:false}；停止result={project_id?:string,run_id?:string,status:string,reason:string,evidence?:string,no_new_attempt:true}。status= submission_unknown 对应25，其它阻断通常2；命令完成不自动执行下一阶段。`,
    recovery: ['先读取 evidence 下原请求和 controller.json，沿原 execution_id 对账。参数漂移、未知提交、人工等待均应停止，不创建新尝试。'],
  },
  'ops sop-video-plan': {
    request_description: 'body为SopVideoPlanOperation：新方式workflow_catalog_file与旧one/two明细六字段二选一，不能混用；seed_base默认0，region默认cn。目录文件格式严格为 {schema:"drama-sop-video-workflows-v1",workflows:[{detail_file:string,readback_file:string}]}（1..100项）；路径相对目录文件，detail_file是WorkflowLibraryDetail，readback_file是对应真实ComfyUI API图，SHA与注册绑定须一致。run_file是当前DramaSopRun；计划读取已接受P1/R1/F1等来源，不改原规格。局部返修须同时提供repair_segments、source_execution_id和repair_round(1..3)；segments可逗号分隔string或string[]，必须是实际段ID的无重复真子集。out必须为data_root之外的新目录；返修out还须在evidence_root内（默认仓库runtime-data/evidence）。',
    response_description: `${opsResult} 成功result={out:string,tasks:number,sha256:string,generated_tasks:0,profile_registered:false}，out内有cloud-plan.json(SopCloudPlan)和build-evidence.json；拒绝result={code:"VALIDATION_FAILED",message,fix,generated_tasks:0,profile_registered:false}。tasks为计划条目数，不是已生成数量。`,
    recovery: ['只有计划文件写入，没有提交任务；输出目录不可覆盖。修正输入后使用新目录，仍保留原已接受内容和原执行来源。'],
  },
};

// Distinguish truly absent bodies from commands whose body contract is described below.
// Named contracts are expanded by the shared help builder; these notes add semantic rules.
export const GENERAL_MEDIA_HELP: Record<string, GeneralHelpNote> = Object.fromEntries(
  Object.entries(GENERAL_MEDIA_SPECS).map(([key, value]) => [key, {
    ...(value.input_schema ? { request_required: true } : noBody),
    ...specificHelp[key], ...PRODUCTION_MEDIA_HELP[key], ...RESOURCE_SERVICE_HELP[key],
  }]),
);
