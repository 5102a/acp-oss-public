import type { CommandSpec, FlagSpec } from '../command-spec.ts';
import type { GeneralHelpNote } from '../general-help-types.ts';

// Metadata only (no handlers): the handlers are in runs/commands.ts, the recording of runs in operation-run.ts.
const pos = (...names: string[]) => ({ min: names.length, max: names.length, names });
const str = (description: string): FlagSpec => ({ type: 'string', description });
const int = (description: string): FlagSpec => ({ type: 'int', description });
type ObjectSpec = (value: Pick<CommandSpec, 'usage' | 'description' | 'effect'> & Partial<CommandSpec>) => CommandSpec;

const STATUS_NOTE = 'status：running 在跑；abandoned 在跑但心跳停了超过 ttl（进程被杀或机器断电，不再有人驱动）；succeeded（退出 0）、failed（失败类退出码）、waiting_user（21）、in_progress（24）、unknown（25）、retry_later（26）、paid_gate（27-29）是命令已结束时的结果类别';

/** `acp runs list|get`: the Runtime's operation runs, which long `acp` operation is running or how it ended. The CLI records them itself (operation-run.ts); these commands only read. */
export function runsCommandSpecs(spec: ObjectSpec): Record<string, CommandSpec> {
  return {
    'runs list': spec({ usage: 'runs list [--status <status>] [--command <command>] [--subject <id>] [--holder <label>] [--since <time>] [--limit <n>]', effect: 'read', since: '2026-11-05', output_schema: 'OperationRunListResponse',
      flags: {
        status: str('只看这个状态：running | abandoned | succeeded | failed | waiting_user | in_progress | unknown | retry_later | paid_gate'),
        command: str('只看这条命令（如 "music-workspace auto"），或整个命令组（如 music-workspace）'),
        subject: str('只看这个对象（歌曲 id、运行 id 等）的运行：命令的 --song 或第一个位置参数'),
        holder: str('只看这个持有者（ACP_LEASE_HOLDER 或 <用户>@<主机>#<pid>）的运行'),
        since: str('只看从这个时间（ISO 8601）起开始的运行'),
        limit: int('最多返回几条，1–200，默认 50'),
      },
      description: '只读：Runtime 记录的操作运行，即哪条长命令（spec 里 mode 为 job 的命令，如 music-workspace auto、mv auto、music-workspace run、media-review run）在跑、怎么结束的，最新的在前。每条有 run_id、command、argv（已隐去 token/secret/credential/cookie 等值）、subject、holder、host、pid、lease_id、status、exit_code、exit_class、error_code、fix_code、next（actor/action/command/detail）、result（小体量摘要）、started_at / heartbeat_at / finished_at。换 Agent、换 shell、换机器接手前先看它：谁在跑、上次怎么结束、下一步是什么。' }),
    'runs get': spec({ usage: 'runs get <run_id>', effect: 'read', since: '2026-11-05', positional: pos('run_id'), output_schema: 'OperationRun',
      description: '只读：一次操作运行的完整记录。status=running 表示进程还在心跳；abandoned 表示心跳已停（进程被杀、机器断电或失联），这次运行没有结果，按它的 command/argv 重跑或 acp leases get 查谁在驱动；已结束的运行读 exit_class 和 next：next.command 是命令当时给出的下一步（含 token 的参数已隐去为 <redacted>，要续跑用原命令重跑）。run_id 取自 runs list。' }),
  };
}

const example = (description: string, args: string[]): NonNullable<GeneralHelpNote['examples']>[number] => ({ description, args });
export const RUNS_HELP: Record<string, GeneralHelpNote> = {
  'runs list': {
    request_kind: 'none',
    response_description: '{runs:[OperationRun]}，最新的在前。数组为空就是没有符合条件的运行（旧 Runtime 没有这个路由时命令以 ADAPTER_UNAVAILABLE 退出，不是空数组）。',
    examples: [
      example('现在有哪些长命令在跑。', ['runs', 'list', '--status', 'running']),
      example('一首歌的 music-workspace auto 最近怎么结束的。', ['runs', 'list', '--command', 'music-workspace auto', '--subject', 'song_example', '--limit', '5']),
      example('找心跳已停、没人驱动的运行。', ['runs', 'list', '--status', 'abandoned']),
    ],
    recovery: [STATUS_NOTE + '。', '只读，不改任何东西。要接手一首歌或一次 MV 先看 acp leases get <scope>（谁持有驱动租约）和这里（上次怎么结束）；abandoned 的运行不会自己结束，用 command 和 argv 重跑，租约到期后才能接管。',
      '记录是尽力而为：Runtime 不可达或版本旧时命令照常执行、只是不记录；用环境变量 ACP_OPERATION_RUNS=0 可以关掉记录。'],
  },
  'runs get': {
    request_kind: 'none',
    response_description: 'OperationRun：一次运行的 run_id、command、argv、subject、holder、host、pid、lease_id、status、exit_code、exit_class、error_code、fix_code、next、result、时间戳。',
    examples: [example('读一次运行的完整记录。', ['runs', 'get', 'oprun_example'])],
    recovery: ['TASK_NOT_FOUND（退出 4）：run_id 写错，或记录已过保留期（保留最近 30 天、最新 5000 条）；acp runs list 找真实的 run_id。', STATUS_NOTE + '。'],
  },
};
