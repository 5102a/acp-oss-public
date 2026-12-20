import { systemConfigSpecs, systemDiscoverySpecs, SYSTEM_HUMAN_ONLY_FIX } from './system/specs.ts';
import { agentOperationSpecs } from './agent/specs.ts';
import { sopProfileSpecs } from './sop/specs.ts';
import { taskPaidSpecs, taskPlanSpecs, taskWorkbenchSpecs } from './tasks/specs.ts';
import { MV_HUMAN_ONLY_FIX, mvCommandSpecs, videoWorkbenchSpecs } from './video/specs.ts';
import { PLAN_HUMAN_ONLY_FIX } from './tasks/specs.ts';
import { PROJECTS_HUMAN_ONLY_FIX, BASELINE_HUMAN_ONLY_FIX } from './projects/specs.ts';
import { SOP_HUMAN_ONLY_FIX, STAGE_HUMAN_ONLY_FIX } from './sop/specs.ts';
import { MUSIC_CREATE_SPECS, P4_SPECS, P6_SPECS, MUSIC_EVAL_SPECS, SONG_SPECS, R_DIR, DATA_DIR, MUSIC_HUMAN_ONLY_FIX, MUSIC_LIBRARY_SPECS, musicWorkbenchSpecs } from './music/specs.ts';
import { imageCommandSpecs } from './image/specs.ts';
import { runsCommandSpecs } from './runs/specs.ts';
import { AUTOPILOT_HUMAN_ONLY_FIX, autopilotCommandSpecs } from './autopilot/specs.ts';
import { COMMON_COMMANDS } from './common-commands.ts';
import { commonExitCodes as ex, commonExitCodes as exSdk, tailorExitCodes } from './exit-codes.ts';
import { GENERAL_DOMAIN_SPECS } from './general-domain-specs.ts';
import { GENERAL_MEDIA_SPECS } from './general-media-specs.ts';
import { GENERAL_COMMON_SPECS } from './general-common-specs.ts';
import { isGeneralCliCommand } from './general-command-scope.ts';
import { OPERATION_EFFECT_ORDER, type OperationEffect } from '@acp/contract';
import { COMMAND_OPERATION_IDS } from './operation-projection.ts';
import { DISCOVERY_SPECS } from './discovery-specs.ts';
import type { CredentialKind, Locality } from './command-metadata.ts';
import type { PathContent, PathKind, PathMeta, PathRoot, PathTrust } from './path-kinds.ts';
import { BODY_PATH_FIELDS, FLAG_PATH_KINDS, POSITIONAL_PATH_KINDS } from './path-kinds.ts';
import { MV_SCHEMA_LINKS } from './video/mv-help.ts';
import { MUSIC_EVAL_SCHEMA_LINKS_A } from './music/eval-help-a.ts';
import { MUSIC_EVAL_SCHEMA_LINKS_B } from './music/eval-help-b.ts';

/**
 * CommandSpec: the machine-readable contract of one acp command (protocol_version 2 of `acp help`).
 * Commands with a spec are parsed strictly (see args.ts): unknown / repeated flags, bad ints, missing required flags,
 * wrong positional counts and an unsupported --dry-run are VALIDATION_FAILED before anything is called.
 * Global flags --base-url, --input-file, --help and --json are not repeated in `flags`.
 */
export type Effect = OperationEffect;
/** Highest wins when a command has several side effects. */
export const EFFECT_ORDER: readonly Effect[] = OPERATION_EFFECT_ORDER;
export interface FlagSpec {
  type: 'string' | 'bool' | 'int';
  required?: boolean;
  description: string;
  /** Older spellings of this flag that still work (flag names without `--`). The parser maps each to this flag's name before anything is validated, so implementations read only the canonical key. */
  aliases?: string[];
  /** Host-path classification (path-kinds.ts FLAG_PATH_KINDS, copied here when the specs are built): what kind of path the value is, and how the MCP surface confines it. */
  path_kind?: PathKind;
  trust?: PathTrust;
  content?: PathContent;
  max_bytes?: number;
  root?: PathRoot;
}
export interface CommandSpec {
  operation_id?: string;
  usage: string;
  description: string;
  effect: Effect;
  flags: Record<string, FlagSpec>;
  positional: { min: number; max: number; names: string[] };
  /** Zod contract name readable with `acp schema get`; undefined when the command has no named contract. */
  input_schema?: string;
  output_schema?: string;
  /** job = the foreground command blocks and waits for the cloud / long work. */
  mode: 'sync' | 'job';
  resumable: boolean;
  /** true only when --dry-run is really implemented (and declared in `flags`). */
  dry_run: boolean;
  /** General commands that predate strict specs retain piped stdin for existing callers.
   * New commands and existing specialised specs require explicit --input-file -. */
  stdin_mode?: 'explicit' | 'legacy';
  /** Where the command can run. Derived by command-metadata.ts (local_write, host-bound flags, local-tool groups => runtime_host) unless set here to override a wrong derivation. */
  locality?: Locality;
  /** The out-of-band credential the command reads (ACP_SOP_HUMAN_TOKEN / ACP_SOP_OPERATOR_TOKEN). Declared in the CREDENTIAL_COMMANDS table of command-metadata.ts; may be set here instead. */
  requires_credential?: CredentialKind;
  /** Set when the credential is needed only for part of the inputs: the CLI then cannot refuse up front. */
  credential_when?: string;
  /** The date (YYYY-MM-DD) the command was added, when it is newer than this field. */
  since?: string;
  deprecated?: boolean;
  /** The command to use instead when `deprecated`. */
  replaced_by?: string;
  exit_codes: Record<string, string>;
  /** Host-path fields of the JSON request body (path-kinds.ts BODY_PATH_FIELDS): field path -> kind. Absent when the body has none. */
  body_paths?: Record<string, PathMeta>;
  /** Host-path positional arguments (path-kinds.ts POSITIONAL_PATH_KINDS): positional name -> kind. Absent when none is a path. */
  positional_paths?: Record<string, PathMeta>;
}
/** Groups whose every command must carry a CommandSpec (checked by `pnpm check:cli`). */
export const STRICT_GROUPS = ['music-eval', 'songs', 'production-plan', 'media-review', 'paid', 'music-create', 'mv', 'music-library', 'production-media'] as const;
/** Wording that means "nobody described this command"; check:cli rejects it. */
export const PLACEHOLDER_DESCRIPTION = '既有命令；参数与契约见 docs/cli-operations.md 及对应 Skill。';
export const PLACEHOLDER_USAGE = '[位置参数] [--input-file <JSON>]';
/** Fix text of a human_only refusal, per command (a generic text is used otherwise). */
export const HUMAN_ONLY_FIX: Record<string, string> = {
  'asset-generation select-image-version': '请用户在人物档案点击设为当前使用版本；CLI不能代替确认。',
  'asset-generation confirm-image': '请用户在资产库候选面板选定图片；CLI不能代替人工确认。',
  'material-library select-assets': '请在素材库页面由用户选择素材并点击“选入资产库”或“移出资产库”；原文件保留。',
  ...MUSIC_HUMAN_ONLY_FIX,
  ...MV_HUMAN_ONLY_FIX,
  ...PLAN_HUMAN_ONLY_FIX,
  ...PROJECTS_HUMAN_ONLY_FIX,
  ...BASELINE_HUMAN_ONLY_FIX,
  ...SOP_HUMAN_ONLY_FIX,
  ...STAGE_HUMAN_ONLY_FIX,
  ...SYSTEM_HUMAN_ONLY_FIX,
  ...AUTOPILOT_HUMAN_ONLY_FIX,
};

// Usage / description wording that predates the specs (moved here from command-registry.ts unchanged).
const HELP: Record<string, { usage: string; description: string }> = {
  'media-review run':{usage:'media-review run <project_id> <judge_node_id> [--out <report.json>]',description:'执行 native_av Judge 并读取报告：Gemini 与 Qwen 并行盲审完整原 MP4（schema acp-native-av-review-v4），冲突项用中性定向问题各复核一次，终局只看共识；任一方结果未知则整次 unknown，不自动重提；仅 pass 退出码为0'},
  'media-review get':{usage:'media-review get <node_run_id> [--out <report.json>]',description:'读取已有音画审查报告，不重复调用模型；v1–v4 报告均可读取，按阶段名而非顺序取主审与交叉审查'},
  'media-review compare':{usage:'media-review compare --input-file <{baseline_run_id,candidate_run_id}> [--out <comparison.json>]',description:'比较两份同量表、同标准、同参考、同评审模型的校准审查；v3 与 v4 因审查方式不同不可互比'},
  'media-review reconcile-gateway-lost':{usage:'media-review reconcile-gateway-lost --input-file <{data_root,node_run_id,expected_receipt_sha256,gateway_log?}>',description:'双模型音画审查的网关调用已完成但Runtime丢失响应：凭网关日志请求哈希（须为本次运行时间窗内的记录；旧日志按时间窗推断，候选数须等于同模型已完成阶段数加一；并行审查下阶段顺序无关）把unknown关闭为可重提的failed；不批准媒体'},
};
const H = (key: string) => HELP[key]!;

const NONE = { min: 0, max: 0, names: [] as string[] };
const pos = (...names: string[]) => ({ min: names.length, max: names.length, names });
const str = (description: string, required = false): FlagSpec => ({ type: 'string', description, ...(required ? { required } : {}) });
const bool = (description: string): FlagSpec => ({ type: 'bool', description });
const int = (description: string, required = false): FlagSpec => ({ type: 'int', description, ...(required ? { required } : {}) });

function S(o: Partial<CommandSpec> & Pick<CommandSpec, 'usage' | 'description' | 'effect'>): CommandSpec {
  return { flags: {}, positional: NONE, mode: 'sync', resumable: false, dry_run: false, exit_codes: ex(), ...o };
}

export const COMMAND_SPECS: Record<string, CommandSpec> = {
  ...Object.fromEntries(Object.entries({...GENERAL_DOMAIN_SPECS,...GENERAL_MEDIA_SPECS,...GENERAL_COMMON_SPECS})
    .map(([key,spec])=>[key,{...spec,stdin_mode:['workflows sources','workflows import-library','workflows cloud-readback','workflows register-public','workflows build-binding','workflows inline-binding','distribution list','materials list','skills instructions'].includes(key)?'explicit':'legacy'} as CommandSpec])),
  ...DISCOVERY_SPECS,
  ...MUSIC_EVAL_SPECS,

  // ---- paid: server-side paid submission gate (read-only views and the graph job quote) ----------------------------------------------
  ...taskPaidSpecs(S,ex),

  ...MUSIC_CREATE_SPECS,
  ...P4_SPECS,
  ...P6_SPECS,
  ...mvCommandSpecs(DATA_DIR, R_DIR),
  ...SONG_SPECS,
  ...MUSIC_LIBRARY_SPECS,

  // ---- production-plan ----------------------------------------------------------------------------------------------------------
  ...taskPlanSpecs(S,exSdk),

  // ---- media-review ---------------------------------------------------------------------------------------------------------------
  'media-review configure': S({ usage: 'media-review configure --input-file <{data_root,source_data_root,project_id,authorization_id}>', effect: 'runtime_write', input_schema: 'ConfigureNativeReviewInput', output_schema: 'ConfigureNativeReviewResult',
    description: '由目标Runtime核验同库宿主、排空、项目配置管理员和真实源授权后只建不覆盖review-agent配置；凭据仅从ACP_SOP_OPERATOR_TOKEN传Bearer，MCP不继承。保留原configured/already_configured响应，需重启；不复制凭据、不批准媒体', exit_codes: exSdk() }),
  'media-review run': S({ ...H('media-review run'), effect: 'external_model', mode: 'job', positional: pos('project_id', 'judge_node_id'),
    flags: { out: str('把完整审查报告另存为 JSON 文件') }, exit_codes: ex('审查 verdict 不是 pass（stdout 仍是完整报告）') }),
  'media-review get': S({ ...H('media-review get'), effect: 'local_write', positional: pos('node_run_id'), flags: { out: str('把完整审查报告另存为 JSON 文件') }, exit_codes: ex('审查 verdict 不是 pass（stdout 仍是完整报告）') }),
  'media-review compare': S({ ...H('media-review compare'), effect: 'local_write', flags: { out: str('把比较结果另存为 JSON 文件') } }),
  'media-review rubric': S({ usage: 'media-review rubric [--out <rubric.json>]', effect: 'local_write', flags: { out: str('把量表另存为 JSON 文件') },
    description: '输出固定的 portrait-v1 六维权重、0-5 分锚点、公式与验收线（只用于历史兼容或明确选择该量表的任务）；纯读取，--out 才写文件' }),
  'media-review reconcile-lock': S({ usage: 'media-review reconcile-lock --input-file <{data_root,node_run_id,expected_receipt_sha256}>', effect: 'runtime_write',
    description: '通过目标 Runtime 维护操作凭原回执 SHA 关闭已证明的已知失败；data_root 仅核对目标，不打开客户端数据库；不重发未知模型调用、不批准媒体' }),
  'media-review reconcile-completed-image': S({ usage: 'media-review reconcile-completed-image --input-file <{data_root,node_run_id,expected_receipt_sha256}>', effect: 'runtime_write',
    description: '通过目标 Runtime 对账一次已返回但图片证明被拒绝的审查；须有完整进程终态与媒体证明；不打开客户端数据库、不重新调用模型、不批准媒体' }),
  'media-review reconcile-gateway-lost': S({ ...H('media-review reconcile-gateway-lost'), effect: 'runtime_write' }),
};

const WORKBENCH_EXITS = { '0': '请求完成；准备候选不等于已生成', '2': 'VALIDATION_FAILED：输入无效', '3': 'IDEMPOTENCY_CONFLICT：请求键冲突', '4': 'TASK_NOT_FOUND：工作区不存在', '6': 'ADAPTER_UNAVAILABLE：服务或绑定不可用，或 Runtime 不可达', '10': 'INTERNAL_ERROR：响应契约无效或未预期的内部异常', '26': 'RUNTIME_MAINTENANCE：Runtime 在维护排空，稍后重跑同一条命令', '16': 'GRAPH_CONFLICT：修订、资格或回执冲突', '17': 'GRAPH_INVALID：图结构无效' };
Object.assign(COMMAND_SPECS, systemDiscoverySpecs(S,WORKBENCH_EXITS));
Object.assign(COMMAND_SPECS, {
  ...systemConfigSpecs(S,WORKBENCH_EXITS),
  ...sopProfileSpecs(S,WORKBENCH_EXITS),
  ...musicWorkbenchSpecs(WORKBENCH_EXITS),
  ...agentOperationSpecs(S,WORKBENCH_EXITS),
  ...videoWorkbenchSpecs(WORKBENCH_EXITS),
  ...taskWorkbenchSpecs(S,WORKBENCH_EXITS),
  ...imageCommandSpecs(WORKBENCH_EXITS),
  ...runsCommandSpecs(S),
  ...autopilotCommandSpecs(S, ex),
});
COMMAND_SPECS['sop events']!.output_schema = 'DramaSopEventList';
for (const [command, operation_id] of Object.entries(COMMAND_OPERATION_IDS)) {
  const spec = COMMAND_SPECS[command]!;
  spec.operation_id = operation_id;
  if (command.startsWith('media-review reconcile-')) { spec.input_schema = 'NativeAVReconcileInput'; spec.output_schema = 'NativeAVReconcileResult'; }
}
// Contracts that describe a command's body or result without the spec having named them: linked here, never over a name the spec already carries.
for (const links of [MV_SCHEMA_LINKS, MUSIC_EVAL_SCHEMA_LINKS_A, MUSIC_EVAL_SCHEMA_LINKS_B]) for (const [command, link] of Object.entries(links)) {
  const spec = COMMAND_SPECS[command];
  if (!spec) throw new Error(`schema link for an unknown command: ${command}`);
  spec.input_schema ??= link.input_schema; spec.output_schema ??= link.output_schema;
}
// Each command lists the exit codes it can really return (exit-codes.ts tailorExitCodes), not the whole shared boilerplate set.
for (const [command, spec] of Object.entries(COMMAND_SPECS)) spec.exit_codes = tailorExitCodes(spec, command);
// Host-path classification (path-kinds.ts), copied onto the specs once they are complete. A table entry for a command, flag or positional that does not exist is a stale entry and stops the module load.
export interface PathKindTables {
  flags: Readonly<Record<string, Readonly<Record<string, PathMeta>>>>;
  positionals: Readonly<Record<string, Readonly<Record<string, PathMeta>>>>;
  body: Readonly<Record<string, Readonly<Record<string, PathMeta>>>>;
}
/** The flag specs of a command may be objects shared with other commands, so each classified flag becomes a new object on a copy of the command's flags. */
export function applyPathKinds(specs: Record<string, CommandSpec>, tables: PathKindTables): void {
  for (const [command, flags] of Object.entries(tables.flags)) {
    const spec = specs[command];
    if (!spec) throw new Error(`FLAG_PATH_KINDS names an unknown command: ${command}`);
    spec.flags = { ...spec.flags };
    for (const [flag, meta] of Object.entries(flags)) {
      const declared = spec.flags[flag];
      if (!declared) throw new Error(`FLAG_PATH_KINDS names an unknown flag: ${command} --${flag}`);
      if (declared.type !== 'string') throw new Error(`FLAG_PATH_KINDS names a flag that is not a string: ${command} --${flag}`);
      spec.flags[flag] = { ...declared, ...meta };
    }
  }
  for (const [command, positionals] of Object.entries(tables.positionals)) {
    const spec = specs[command];
    if (!spec) throw new Error(`POSITIONAL_PATH_KINDS names an unknown command: ${command}`);
    for (const name of Object.keys(positionals)) if (!spec.positional.names.includes(name)) throw new Error(`POSITIONAL_PATH_KINDS names an unknown positional: ${command} <${name}>`);
    spec.positional_paths = { ...positionals };
  }
  for (const [command, fields] of Object.entries(tables.body)) {
    const spec = specs[command];
    if (!spec) throw new Error(`BODY_PATH_FIELDS names an unknown command: ${command}`);
    spec.body_paths = { ...fields };
  }
}
applyPathKinds(COMMAND_SPECS, { flags: FLAG_PATH_KINDS, positionals: POSITIONAL_PATH_KINDS, body: BODY_PATH_FIELDS });
/** Compatibility projection; CommandSpec owns the effect for commands with a spec. */
export const COMMON_EFFECTS: Record<string, Effect> = Object.fromEntries(Object.keys(COMMON_COMMANDS).map(key => [key, COMMAND_SPECS[key]!.effect]));
export const effectOf = (key: string): Effect | undefined => COMMAND_SPECS[key]?.effect;
