import type { CommandSpec, FlagSpec } from './command-spec.ts';
import type { GeneralHelpNote } from './general-help-types.ts';

// Data only (command-spec.ts and general-command-help.ts import it): the specs and help notes of the four meta commands.
// help / commands / doctor / whoami never write anything; help, commands and whoami need no Runtime, doctor only reads it.
const none = { min: 0, max: 0, names: [] as string[] };
const bool = (description: string): FlagSpec => ({ type: 'bool', description });
const str = (description: string): FlagSpec => ({ type: 'string', description });
const E2 = 'VALIDATION_FAILED：未知或重复的参数、参数值不合法，或命令不存在（fix 给出可用分组）';
const E10 = 'INTERNAL_ERROR：未预期的内部异常（看 stderr）';

const spec = (usage: string, description: string, extra: Partial<CommandSpec>): CommandSpec => ({
  usage, description, effect: 'read', flags: {}, positional: none, mode: 'sync', resumable: false, dry_run: false, stdin_mode: 'explicit',
  exit_codes: { '0': '请求完成', '2': E2, '10': E10 }, ...extra,
});

export const DISCOVERY_SPECS: Record<string, CommandSpec> = {
  help: spec('help [<group> [<sub>]] [--full] [--schema]',
    '离线帮助，不连 Runtime。无参数给总览（退出码表和 class、全部分组的命令数/副作用分布/用途）；help <group> 列出该组命令（每条的 exit_codes 只写与总表不同的码，并带 exit_code_set）；help <group> <sub> 给单条命令的完整详情（输入/输出结构、示例、恢复说明；Schema 使单条帮助超过 40000 字符时先省略）。--full 还原旧的内联退出码表和完整 Schema（无参数时输出全量目录）；--schema 只展开被省略的 Schema',
    { positional: { min: 0, max: 2, names: ['group', 'sub'] }, flags: { full: bool('还原内联退出码表和完整 Schema；无参数时等同 commands --full'), schema: bool('单条命令的帮助过大时展开被省略的 Schema（也可用 acp schema get 读命名契约）') } }),
  commands: spec('commands [--group <g[,g]>] [--effect <e[,e]>] [--locality <remote_ok|runtime_host>] [--grep <文本>] [--fields <a,b>] [--full]',
    '离线命令索引，不连 Runtime。默认是紧凑索引：每条命令一行（command、effect、描述首句；mode、resumable、dry_run、locality、requires_credential 只在不等于 defaults 时才写，没写就取 defaults 的值）。--group 按分组、--effect 按副作用（read、local_write、runtime_write、external_model、paid、human_only）、--locality 按运行位置（remote_ok 只与 Runtime 做 HTTP 往来，任何机器都能跑；runtime_host 需要 Runtime 所在机器的文件或工具）过滤，多个值用逗号分隔；--grep 在命令名和完整描述里找文本；--fields 把完整条目投影到指定键（command 总是包含）。--full 输出完整目录（每条命令的 flags、schema 名、退出码表、locality、requires_credential、since / deprecated / replaced_by，以及顶层 retired：已退役命令的退役日期、替代命令和原因），体积很大，先用过滤条件缩小范围',
    { flags: {
      group: str('只列这些分组的命令，逗号分隔，名称见 acp help'),
      effect: str('只列这些副作用的命令，逗号分隔'),
      locality: str('只列这些运行位置的命令：remote_ok、runtime_host，逗号分隔'),
      grep: str('命令名或描述含这段文本（不区分大小写）'),
      fields: str('把完整条目投影到这些键，逗号分隔，例如 command,flags,exit_codes'),
      full: bool('输出完整目录（协议 2 的全量载荷），可与 --group / --effect / --grep 组合'),
    } }),
  doctor: spec('doctor [--offline]',
    '自检：这台机器能不能用 acp、当前连的是哪个 Runtime。离线段：Node 版本、仓库根、协议版本与 catalog_revision、生效配置（目标 URL、数据目录、凭据令牌是否设置——只报有无，不显示值）、本次使用的入口；在线段（--offline 或不可达时跳过，不可达记为失败项而非崩溃）：/healthz、维护状态、build-info、实例角色（production / isolated / test）、协议是否匹配、付费闸门模式。输出 {ok, checks:[{id, ok, detail, fix, skipped?, warn?}], runtime:{url, role}}；所有未跳过的检查通过退出 0，否则 2',
    { flags: { offline: bool('只做离线检查，不连 Runtime') },
      exit_codes: { '0': '所有未跳过的检查通过', '2': 'VALIDATION_FAILED：参数错误，或至少一项检查未通过（checks[].fix 说明怎么修，Runtime 不可达也在这里）', '10': E10 } }),
  whoami: spec('whoami',
    '离线、瞬时：这条命令会连哪个 Runtime、数据目录、已知的实例角色（只按端口推断或 ACP_EXPECT_ROLE，未向 Runtime 核实）、协议版本与 catalog_revision、使用的入口。不连网；要核实 Runtime 用 acp doctor',
    {}),
};

export const DISCOVERY_HELP: Record<string, GeneralHelpNote> = {
  help: {
    request_kind: 'none',
    response_description: '总览：protocol_version、catalog_revision、exit_codes（每个码带 class）、exit_classes、groups（名称、命令数、副作用分布、用途）、direct_commands、global_flags、discovery。help <group> 与 help <group> <sub> 返回 commands 数组。',
    examples: [
      { description: '总览：先看退出码表和分组清单。', args: ['help'] },
      { description: '列出一个分组的全部命令。', args: ['help', 'mv'] },
      { description: '看单条命令的完整详情。', args: ['help', 'mv', 'status'] },
    ],
    recovery: ['命令名不对时先 acp help 看分组清单，再 acp commands --grep <关键字> 搜索。', 'help 不连 Runtime，也不执行任何示例。'],
  },
  commands: {
    request_kind: 'none',
    response_description: '紧凑索引：catalog_revision、total、matched、defaults、commands 数组（每项 command、effect、description，其余字段只在不等于 defaults 时才写）；--fields 时每项是完整条目的投影；--full 时是完整目录，另有顶层 retired（已退役命令及替代命令）。',
    examples: [
      { description: '只看 mv 分组的命令索引。', args: ['commands', '--group', 'mv'] },
      { description: '列出会花钱或只能由人做的命令。', args: ['commands', '--effect', 'paid,human_only'] },
      { description: '按关键字搜索，并只取命令的 flags。', args: ['commands', '--grep', 'release', '--fields', 'command,flags'] },
    ],
    recovery: ['过滤条件没有匹配时 commands 为空数组，不是错误；放宽条件或 acp help 看分组名。', 'catalog_revision 不变时，之前读到的目录仍然有效。'],
  },
  doctor: {
    request_kind: 'none',
    response_description: '{ok, checks:[{id, ok, detail, fix?, skipped?, warn?}], runtime:{url, role}, offline}：checks 先离线后在线；role 是 Runtime 自报的实例角色（未连上为 null）。',
    examples: [
      { description: '完整自检（离线段 + 连目标 Runtime）。', args: ['doctor'] },
      { description: '只做离线检查，不连 Runtime。', args: ['doctor', '--offline'] },
    ],
    recovery: ['按失败项 checks[].fix 修复后重跑 acp doctor。', '目标不对时用 ACP_URL 或 --base-url 指向正确的 Runtime，再自检；写命令前可设 ACP_EXPECT_ROLE 防止连错实例。'],
  },
  whoami: {
    request_kind: 'none',
    response_description: '{target_url, data_dir, role:{value, source}, protocol_version, catalog_revision, entry}：role.source 是 expected_env（ACP_EXPECT_ROLE）、inferred_from_port 或 unknown，都不是向 Runtime 核实的结果。',
    examples: [{ description: '看当前连哪个 Runtime、用哪个数据目录。', args: ['whoami'] }],
    recovery: ['需要核实 Runtime 的真实角色和协议时运行 acp doctor。'],
  },
};
