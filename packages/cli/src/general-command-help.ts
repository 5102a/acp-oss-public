import { exportJsonSchema } from '@acp/contract';
import type { z } from 'zod';
import type { CommandSpec } from './command-spec.ts';
import type { GeneralHelpNote } from './general-help-types.ts';
import { commandSchema } from './schema-command.ts';
import { GENERAL_DOMAIN_HELP, GENERAL_DOMAIN_REQUEST_SCHEMAS, GENERAL_DOMAIN_RESPONSE_SCHEMAS } from './general-domain-help.ts';
import { GENERAL_COMMON_HELP, GENERAL_COMMON_REQUEST_SCHEMAS, GENERAL_COMMON_RESPONSE_SCHEMAS } from './general-common-help.ts';
import { GENERAL_MEDIA_HELP, GENERAL_MEDIA_REQUEST_SCHEMAS, GENERAL_MEDIA_RESPONSE_SCHEMAS } from './general-media-help.ts';
import { GENERAL_EXTRA_HELP, GENERAL_EXTRA_REQUEST_SCHEMAS, GENERAL_EXTRA_RESPONSE_SCHEMAS } from './general-extra-help.ts';
import { DISCOVERY_HELP } from './discovery-specs.ts';
import { MV_HELP } from './video/mv-help.ts';
import { MUSIC_EVAL_HELP_A } from './music/eval-help-a.ts';
import { MUSIC_EVAL_HELP_B } from './music/eval-help-b.ts';
import { MUSIC_HELP, MUSIC_REQUEST_SCHEMAS, MUSIC_RESPONSE_SCHEMAS } from './music/help.ts';
import { RUNS_HELP } from './runs/specs.ts';
import { AUTOPILOT_HELP } from './autopilot/specs.ts';
import { usageExampleArgs } from './usage-example.ts';
import { describedFlags } from './flag-aliases.ts';
import { skeletonOf } from './schema-example.ts';
import { CREDENTIAL_ENV, credentialOf, credentialWhenOf, localityOf } from './command-metadata.ts';

export const GENERAL_HELP_NOTES: Record<string,GeneralHelpNote> = {...GENERAL_DOMAIN_HELP,...GENERAL_COMMON_HELP,...GENERAL_MEDIA_HELP,...GENERAL_EXTRA_HELP,...DISCOVERY_HELP,...MV_HELP,...MUSIC_EVAL_HELP_A,...MUSIC_EVAL_HELP_B,...MUSIC_HELP,...RUNS_HELP,...AUTOPILOT_HELP};
const requestSchemas = {...GENERAL_DOMAIN_REQUEST_SCHEMAS,...GENERAL_COMMON_REQUEST_SCHEMAS,...GENERAL_MEDIA_REQUEST_SCHEMAS,...GENERAL_EXTRA_REQUEST_SCHEMAS,...MUSIC_REQUEST_SCHEMAS};
const responseSchemas = {...GENERAL_DOMAIN_RESPONSE_SCHEMAS,...GENERAL_COMMON_RESPONSE_SCHEMAS,...GENERAL_MEDIA_RESPONSE_SCHEMAS,...GENERAL_EXTRA_RESPONSE_SCHEMAS,...MUSIC_RESPONSE_SCHEMAS};
export const generalRequestSchema = (key:string,spec:CommandSpec):z.ZodTypeAny|undefined => requestSchemas[key] ?? commandSchema(spec.input_schema);
export const generalResponseSchema = (key:string,spec:CommandSpec):z.ZodTypeAny|undefined => responseSchemas[key] ?? commandSchema(spec.output_schema);

const positionalHints:Record<string,string> = {
  group:'分组名，来自 acp help 总览的 groups；省略则给总览。',
  sub:'该分组下的子命令，来自 acp help <group>；省略则列出整个分组。',
  pipeline:'管线 ID；通过 describe 查询其输入与执行选项，例如 text-to-image。',
  project_id:'项目 ID，来自 projects list/create。',
  timeline_id:'已准备的视频时间线 ID，来自 video-timeline prepare/list；导出后保留原 ID 查询。',
  task_handle:'原子任务句柄，来自 submit 返回值；不要用 Graph Job ID 代替。',
  node_id:'项目图节点 ID，来自 graph get 的 nodes。',
  judge_node_id:'项目图中的审核节点 ID，来自 graph get。',
  job_id:'原 Graph Job ID，来自 graph job-submit/job-list。',
  node_run_id:'原节点运行 ID，来自 graph job-get/run-get 或 node-runs list。',
  run_id:'对应命令领域的原运行 ID，来自该领域 create/start/list；不同领域的 ID 不可互换。',
  execution_id:'原 SOP 执行 ID，来自 sop execute；不是 sop run_id。',
  workflow_id:'逻辑或库工作流 ID；按本命令用途从 capabilities workflows 或 workflows list 取得。',
  proposal_id:'基线变更提案 ID，来自 baselines propose/proposal-list。',
  workitem_id:'工作项 ID，来自 workitems create/list。',
  attempt_id:'原执行尝试 ID，来自 attempts list。',
  material_id:'实际素材 ID，来自素材注册或相应素材列表。',
  profile_id:'执行配置 ID，来自 profiles list。',
  snapshot_id:'不可变图快照 ID，来自 graph compile。',
  agent_run_id:'原 Agent 运行 ID，来自 agent start/list。',
  session_id:'原对话会话 ID，来自 agent-session create。',
  template_id:'已有模板 ID，来自模板目录或 template-cases list。',
  contract_name:'真实契约名，来自 schema list；例如 SubmitRequest。',
  'receipt.json':'本地既有服务回执 JSON 文件；不要伪造进程身份。',
  port:'实际服务端口，例如 8188；需结合 --host 核对目标。',
  pid:'需管理的实际进程 ID；优先使用原回执核验归属。',
  upload_id:'原上传会话 ID，来自 uploads create 或 materials-v2 upload 的进度回执。',
  skill_id:'已配置 Skill ID，来自 skills list；不是自然语言显示名称。',
  transcription_id:'原转写记录 ID，来自 speech transcribe/subtitles。',
  subject_id:'人物主体 ID，来自 subjects list/create。',
  version:'该主体的正整数版本号，来自 subjects versions。',
};
const effectMeaning:Record<CommandSpec['effect'],string> = {
  read:'读取或检查，不代表业务结果已通过；以返回状态为准。',
  local_write:'可能写入本地文件或管理本地进程；具体影响见用途与参数说明。',
  runtime_write:'会修改 Runtime 记录或发出状态变更请求。',
  external_model:'可能执行模型或外部审查；不要用重复执行代替状态查询。',
  paid:'可能推进付费任务；实际授权和额度仍由现有服务端门禁核验。',
  human_only:'保留给真实用户决定，CLI 不代办。',
};
function syntaxExample(key:string,spec:CommandSpec,body:boolean) {
  // Built from the usage line (first alternative of the required part) plus the flags the spec marks required; only commands with an implemented dry run receive the switch.
  return {description:'调用格式示例；将大写 ID/路径占位值和 request.json 换成实际内容。示例不会执行。',args:usageExampleArgs(key,spec,body)};
}
/** The host-path classification a flag carries (path-kinds.ts): only the fields it has. */
const pathFields=(info:{path_kind?:string;trust?:string;content?:string;max_bytes?:number;root?:string})=>info.path_kind===undefined?{}:{path_kind:info.path_kind,...(info.trust?{trust:info.trust}:{}),...(info.content?{content:info.content}:{}),...(info.max_bytes===undefined?{}:{max_bytes:info.max_bytes}),...(info.root?{root:info.root}:{})};
const quote=(token:string)=>/^[a-zA-Z0-9_./:=@-]+$/.test(token)?token:`'${token.replaceAll("'","''")}'`;
const jsonSchema=(schema:z.ZodTypeAny|undefined,key:string)=>schema?exportJsonSchema(schema,{name:'CLI_'+key.replace(/[^a-zA-Z0-9_]/g,'_')}):null;

/** Standalone help only: no file inspection, Runtime requests, subprocesses or examples are executed. */
export function explainGeneralCommand(key:string,spec:CommandSpec,note:GeneralHelpNote=GENERAL_HELP_NOTES[key]??{}) {
  const request=generalRequestSchema(key,spec),response=generalResponseSchema(key,spec);
  const readsBody=note.request_kind==='none'?false:note.request_kind==='json'||Boolean(request||/--input-file\b/.test(spec.usage));
  const required=readsBody?(note.request_required??(request?!request.safeParse({}).success:!/\[--input-file\b/.test(spec.usage))):false;
  const requestDescription=note.request_description??(readsBody?'JSON 输入结构如下；必填字段、枚举、默认值和组合分支以 Schema 为准，跨字段及真实资源约束仍由执行时校验。':'此命令不读取 JSON 请求体；无需 --input-file。');
  const responseDescription=note.response_description??(response?'返回下方 JSON Schema 描述的结果；任务状态、审核结论和错误字段须分别读取。':spec.description);
  const examples=note.examples?.length?note.examples:[syntaxExample(key,spec,readsBody)];
  const requestJsonSchema=jsonSchema(request,key+'_request');
  const credential=credentialOf(key,spec),credentialWhen=credentialWhenOf(key,spec);
  const recovery=note.recovery??(spec.effect==='read'?['可再次查询原对象；命令退出 0 仅表示取得结果，仍须读取业务状态。']:spec.resumable?
    ['保留原请求、幂等键、运行 ID 及状态文件，按本命令描述恢复原执行。','提交结果未知时先查原记录；不要换键创建新任务。']:
    ['此命令未声明通用自动续跑能力。失败或超时后先核对原记录/产物，再决定下一步。','不得仅凭网络错误重复提交模型、付费、发布或审核操作。']);
  return {
    explanation_version:1,
    purpose:spec.description,
    // host-path classification (path-kinds.ts): the positional arguments and JSON body fields that name a path; the flags carry theirs below
    ...(spec.positional_paths?{positional_paths:spec.positional_paths}:{}),...(spec.body_paths?{body_paths:spec.body_paths}:{}),
    positional_arguments:spec.positional.names.map((name,index)=>({name,required:index<spec.positional.min,description:positionalHints[name]??'按 usage 提供的实际标识；结合命令用途选择所属对象。'})),
    request:{kind:readsBody?(request?'schema':'fields'):'none',required,description:requestDescription,schema_name:requestSchemas[key]?null:spec.input_schema??null,base_contract:spec.input_schema??null,schema_source:requestSchemas[key]?'derived_cli':spec.input_schema?'named_contract':null,json_schema:requestJsonSchema,
      // the same skeleton `acp schema example` prints, for a request contract that has a schema (placeholder values: replace them)
      ...(requestJsonSchema?{skeleton:skeletonOf(requestJsonSchema as Record<string,unknown>).value}:{}),
      flags:Object.entries(describedFlags(spec.flags)).map(([name,info])=>({name:'--'+name,type:info.type,required:info.required===true,description:info.description,...(info.aliases?.length?{aliases:info.aliases.map(alias=>'--'+alias)}:{}),...pathFields(info)})),
      input_file:readsBody?'--input-file request.json；管道推荐 --input-file -':null,stdin_mode:readsBody?(spec.stdin_mode??'explicit'):null},
    response:{description:responseDescription,schema_name:responseSchemas[key]?null:spec.output_schema??null,base_contract:spec.output_schema??null,schema_source:responseSchemas[key]?'derived_cli':spec.output_schema?'named_contract':null,json_schema:jsonSchema(response,key+'_response'),format:'stdout=JSON；stderr=日志',error:{code:'机器错误码',message:'具体原因',fix:'建议修正或核对步骤'}},
    execution:{effect:spec.effect,description:effectMeaning[spec.effect],mode:spec.mode,resumable:spec.resumable,dry_run:spec.dry_run,
      dry_run_behavior:spec.dry_run?'本命令支持 --dry-run，行为以 flags 中说明为准。':'不支持 --dry-run；传入会在执行前拒绝。',help_is_read_only:true,
      locality:localityOf(key,spec),requires_credential:credential,...(credential!=='none'?{credential_env:CREDENTIAL_ENV[credential]}:{}),...(credentialWhen?{credential_when:credentialWhen}:{}),
      ...(spec.since?{since:spec.since}:{}),...(spec.deprecated?{deprecated:true}:{}),...(spec.replaced_by?{replaced_by:spec.replaced_by}:{})},
    examples:examples.map(example=>({...example,command_line:'acp '+example.args.map(quote).join(' '),executed:false,placeholder_policy:'示例 ID、SHA、路径和修订必须换成实际值；结构校验通过不代表真实资源存在或已有授权。',...('input' in example?{input_destination:example.args.includes('-')?'通过 --input-file - 传入标准输入':'保存到 --input-file 指定的 JSON 文件'}:{})})),
    next_steps:credential==='none'?recovery:[`需要环境变量 ${CREDENTIAL_ENV[credential]}${credentialWhen?`（${credentialWhen}）`:''}：它由用户或运维提供，Agent 不得自行获取；缺失时命令以 CREDENTIAL_REQUIRED（退出码 2）拒绝，未发出任何请求。`,...recovery],
  };
}
