import { createHash } from 'node:crypto';
import { COMMON_COMMANDS } from './common-commands.ts';
import { COMMAND_SPECS, effectOf } from './command-spec.ts';
import { describedFlags } from './flag-aliases.ts';
import { isGeneralCliCommand } from './general-command-scope.ts';
import { explainGeneralCommand } from './general-command-help.ts';
import { exitCodesFor } from './exit6-advice.ts';
import { EXIT_CODE_TABLE } from './exit-codes.ts';
import { RETIRED_COMMANDS, metadataOf } from './command-metadata.ts';
export { EXIT_CODE_TABLE } from './exit-codes.ts';
/** group -> sub-commands, derived from the command specs: a command exists in the catalog, the parser and the dispatch exactly when it has a CommandSpec.
 * Adding a command = adding its spec (and its handler); there is no second list to keep in step. Order: the order the specs are declared in. */
export const SUBS: Record<string, string[]> = groupSubs(Object.keys(COMMAND_SPECS));
function groupSubs(keys: readonly string[]): Record<string, string[]> {
  const groups: Record<string, string[]> = {};
  for (const key of keys) { const space = key.indexOf(' '); if (space > 0) (groups[key.slice(0, space)] ??= []).push(key.slice(space + 1)); }
  return groups;
}
export const DIRECT_COMMANDS=['describe','validate','plan','estimate','submit','status','events','cancel','reconcile','inspect','help','commands','doctor','whoami'] as const;
const BUILTIN_HELP:Record<string,{usage:string;description:string}>={
  describe:{usage:'describe <pipeline>',description:'查询生成管线和输入 JSON Schema'},
  validate:{usage:'validate --input-file <request.json>',description:'校验 SubmitRequest'},
  plan:{usage:'plan --input-file <request.json>',description:'生成任务执行计划'},
  estimate:{usage:'estimate --input-file <request.json>',description:'预估任务成本'},
  submit:{usage:'submit --input-file <request.json>',description:'提交原子任务，输入为 SubmitRequest'},
  status:{usage:'status <task_handle>',description:'读取原子任务状态'},
  events:{usage:'events <task_handle> [--since <seq>]',description:'读取原子任务事件'},
  cancel:{usage:'cancel <task_handle>',description:'取消原子任务'},
  reconcile:{usage:'reconcile',description:'对账原执行'},
  inspect:{usage:'inspect <run_id>',description:'检查原子执行回执'},
  'schema list':{usage:'schema list',description:'列出公共契约名称，无需 Runtime'},
  'schema get':{usage:'schema get <contract_name>',description:'输出实际 Zod 契约的 JSON Schema'},
  'schema example':{usage:'schema example <contract_name> [--optional] [--branch <n>]',description:'输出契约的最小 JSON 骨架（必填字段加类型占位值）'},
  'batch submit':{usage:'batch submit --input-file <batch.json> --state-file <journal.json>',description:'最多100项 SubmitRequest；持久记录原幂等键'},
  'batch resume':{usage:'batch resume --input-file <batch.json> --state-file <journal.json>',description:'使用原请求、Runtime 和幂等键续跑'},
  'batch get':{usage:'batch get --state-file <journal.json>',description:'读取批量提交记录'},
  'ops sop-operator':{usage:'ops sop-operator --input-file <operation.json> [--dry-run]',description:'参数化 DPAPI operator 执行，输入契约 SopOperatorOperation'},
  'ops sop-stage':{usage:'ops sop-stage --input-file <operation.json> [--dry-run]',description:'参数化当前阶段控制，输入契约 SopStageOperation'},
  'ops sop-video-plan':{usage:'ops sop-video-plan --input-file <operation.json> [--dry-run]',description:'只读构建 V1 计划，输入契约 SopVideoPlanOperation'},
  'production-media motion-duration-plan':{usage:'production-media motion-duration-plan --input-file <duration.json>',description:'输入 {frames:n}，真实24fps参考帧数；仅规划，不证明 Latent 执行'},
  'production-media promo-render':{usage:'production-media promo-render --job-root <目录> --input-file <request.json> --out <新相对目录>',description:'本地装配已有排版图、冻结母带和ASS字幕；可静止或缓慢拉远，核验SHA/区间/轨道/完整解码，不提交推理或公开发布'},
};

export const GLOBAL_FLAGS_HELP={'base-url':'Runtime 地址，默认 ACP_URL 或 http://127.0.0.1:8789','input-file':'JSON 请求文件；传 - 明确读取 stdin。stdin_mode=legacy 的通用旧命令保留隐式管道兼容；其他有规格的命令须显式 --input-file -。推荐所有自动化调用明确指定。',json:'任何命令都接受的空操作（stdout 本来就是 JSON），与 CLI-Anything 约定对齐','dry-run':'只有声明了 dry-run 的命令支持（help 条目的 dry_run 为 true）；规格里没有声明的命令收到它会报 VALIDATION_FAILED（此命令不支持 --dry-run），不会静默忽略'};
/** protocol_version 2: commands with a CommandSpec also carry effect/flags/positional/schemas/mode/resumable/dry_run/exit_codes; COMMON_COMMANDS entries carry effect. */
let entriesCache:ReturnType<typeof buildCatalogEntries>|undefined;
/** The entries are built once per process and shared: callers read them, never change them. */
export function catalogEntries(){return entriesCache??=buildCatalogEntries();}
function buildCatalogEntries() {
  return [...DIRECT_COMMANDS.map(name=>{const spec=COMMAND_SPECS[name],base={command:name,...(spec??BUILTIN_HELP[name]!)};return spec?{...base,input_schema:spec.input_schema??null,output_schema:spec.output_schema??null,...metadataOf(name,spec)}:base;}),
    ...Object.entries(SUBS).flatMap(([g,subs])=>subs.map(s=>{const key=`${g} ${s}`,spec=COMMAND_SPECS[key],text=spec??COMMON_COMMANDS[key]??BUILTIN_HELP[key],base={command:key,usage:text?.usage??`${g} ${s} [位置参数] [--input-file <JSON>]`,description:text?.description??'既有命令；参数与契约见 docs/cli-operations.md 及对应 Skill。'};
      if(spec)return {...base,effect:spec.effect,flags:describedFlags(spec.flags),positional:spec.positional,input_schema:spec.input_schema??null,output_schema:spec.output_schema??null,mode:spec.mode,resumable:spec.resumable,dry_run:spec.dry_run,exit_codes:exitCodesFor(spec.exit_codes,spec),...(spec.operation_id?{operation_id:spec.operation_id}:{}),...(spec.stdin_mode?{stdin_mode:spec.stdin_mode}:{}),...(spec.body_paths?{body_paths:spec.body_paths}:{}),...(spec.positional_paths?{positional_paths:spec.positional_paths}:{}),...metadataOf(key,spec)};
      const effect=effectOf(key);return effect?{...base,effect,...metadataOf(key,{effect,flags:{}})}:base;}))];
}
export type CatalogEntry=ReturnType<typeof buildCatalogEntries>[number];
export const OUTPUT_TEXT='stdout=JSON; stderr=日志; 退出码非零不一定是失败：按 exit_codes 里该码的 class 处理（failure 失败；waiting_user 等用户；in_progress 按 next.command 续跑；unknown 只读对账；retry_later 稍后重跑；paid_gate 付费闸门）';
export const DISCOVERY_TEXT='acp help（总览）→ acp help <group> → acp help <group> <sub>；acp commands 是紧凑索引（--group / --effect / --grep / --fields 过滤，--full 才是全量目录）；acp <group> --help 同 acp help <group>；单条通用命令的 help 含完整输入/输出结构、示例和恢复说明，不执行示例';
let revision:string|undefined;
/** First 16 hex of the sha256 of the full catalog payload (every entry, the exit-code table, global flags): changes whenever a command, flag, schema name or exit text does, so an agent can cache what it read. */
export function catalogRevision():string{
  revision??=createHash('sha256').update(JSON.stringify({protocol_version:2,exit_codes:EXIT_CODE_TABLE,commands:catalogEntries(),retired:RETIRED_COMMANDS,global_flags:GLOBAL_FLAGS_HELP,output:OUTPUT_TEXT,discovery:DISCOVERY_TEXT})).digest('hex').slice(0,16);
  return revision;
}
/** The catalog payload of the commands of a group (all when none is given). Entries carry their full exit-code table; the discovery views (discovery.ts) reduce it. */
export function commandHelp(group?:string,sub?:string) {
  const entries=catalogEntries();
  const selected=entries.filter(e=>!group||e.command===group||e.command.startsWith(group+' ')).filter(e=>!sub||e.command===`${group} ${sub}`);
  const commands=group&&selected.length===1?selected.map(entry=>isGeneralCliCommand(entry.command)&&COMMAND_SPECS[entry.command]?{...entry,details:explainGeneralCommand(entry.command,COMMAND_SPECS[entry.command]!)}:entry):selected;
  // The tombstones of retired commands ride along with the whole catalog (and with a group's own retired commands), so an agent holding an old Skill learns what replaced them.
  const retired=RETIRED_COMMANDS.filter(entry=>!group||entry.command.startsWith(group+' ')).filter(entry=>!sub||entry.command===`${group} ${sub}`);
  return {protocol_version:2,catalog_revision:catalogRevision(),exit_codes:EXIT_CODE_TABLE,commands,...(retired.length?{retired}:{}),global_flags:GLOBAL_FLAGS_HELP,output:OUTPUT_TEXT,discovery:DISCOVERY_TEXT};
}
