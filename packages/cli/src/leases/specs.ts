import type { CommandSpec, FlagSpec } from '../command-spec.ts';
import type { GeneralHelpNote } from '../general-help-types.ts';

// Metadata only (no handlers): the handlers are in common-commands.ts, the lease logic in drive-lease.ts.
const pos = (...names: string[]) => ({ min: names.length, max: names.length, names });
const str = (description: string, required = false): FlagSpec => ({ type: 'string', description, ...(required ? { required } : {}) });
const int = (description: string): FlagSpec => ({ type: 'int', description });
const bool = (description: string): FlagSpec => ({ type: 'bool', description });
type ObjectSpec = (value: Pick<CommandSpec, 'usage' | 'description' | 'effect'> & Partial<CommandSpec>) => CommandSpec;

const SCOPE_NOTE = 'scope 形如 <kind>:<id>：song:<song_id>（music-workspace auto）、mv:<song_id>:<9x16|16x9>（mv auto）或自拟的 <kind>:<id>';

/** `acp leases ...`: the Runtime's drive leases, who drives a long flow right now. The auto drivers take and release theirs themselves; these commands read them and let an agent hold or free one by hand. */
export function leaseCommonSpecs(spec: ObjectSpec, exits: (ok: string) => Record<string, string>): Record<string, CommandSpec> {
  return {
    'leases list': spec({ usage: 'leases list [--scope <scope>] [--all]', effect: 'read', output_schema: 'DriveLeaseListResponse',
      flags: { scope: str('只列这个 scope 的租约'), all: bool('也列出已过期、还没被接管的租约（默认只列有效的）') },
      description: '只读：Runtime 里的驱动租约，即现在谁在驱动哪个长流程（一首歌的 music-workspace auto、一次 mv auto、自拟的 <kind>:<id>）。每条有 scope、持有者 holder、租约号 lease_id、acquired_at、heartbeat_at、expires_at 和 state（live 有效 / expired 已过期可被接管）。租约是协作约定：持有者定时心跳，停了就到期，别的驱动才能接手。' }),
    'leases get': spec({ usage: 'leases get <scope>', effect: 'read', positional: pos('scope'), output_schema: 'DriveLeaseGetResult',
      description: '只读：一个 scope 现在是谁在驱动。lease 为 null 表示没人持有（可以放心开始）；state=expired 表示持有者已停止心跳、租约到期，下一个 acquire 会接管。开始长流程前先看它，避免与别的 Agent 或别的机器重复驱动同一首歌/同一次 MV。' }),
    'leases acquire': spec({ usage: 'leases acquire <scope> [--holder <label>] [--ttl-seconds <seconds>]', effect: 'runtime_write', positional: pos('scope'), output_schema: 'AcquireDriveLeaseResult',
      flags: { holder: str('持有者标签（Agent 或会话名）；默认 ACP_LEASE_HOLDER，否则 <用户>@<主机>'), 'ttl-seconds': int('租约有效秒数 10–3600，默认 120；之后每隔不到这个时间 leases heartbeat 一次') },
      exit_codes: { ...exits('租约已拿到（acquired:true，含接管已过期的租约和重复拿自己的租约）：把 lease_id 留给 heartbeat / release'),
        '24': '进行中：scope 正被另一个持有者驱动（acquired:false，result.current_holder 写明是谁、到何时到期）；不要并发驱动，按 next.command 稍后重试' },
      description: '为一个长流程拿驱动租约：scope 空闲或租约已过期就归你（返回 lease_id 与 expires_at）；被别的持有者占着且未过期则不拿，退出 24 并在 current_holder 写明是谁。通常不用手动拿：music-workspace auto 和 mv auto 自己拿、自己心跳、结束时释放；这条给自己编排的长流程（非 auto）用，用完必须 leases release。' }),
    'leases heartbeat': spec({ usage: 'leases heartbeat <lease_id> [--ttl-seconds <seconds>]', effect: 'runtime_write', positional: pos('lease_id'), output_schema: 'DriveLease',
      flags: { 'ttl-seconds': int('把有效期改成这么多秒（10–3600）；省略沿用原有效期') },
      description: '为自己持有的租约续期（从现在起再有效 ttl 秒）。租约号不存在（已释放，或过期后被别的驱动接管）返回 TASK_NOT_FOUND（退出 4）：这时停止推进这个流程，leases get <scope> 看现在是谁在驱动。过期但没人接管的租约仍可续期。' }),
    'leases release': spec({ usage: 'leases release <lease_id>', effect: 'runtime_write', positional: pos('lease_id'), output_schema: 'ReleaseDriveLeaseResult',
      description: '释放一个租约，让别的驱动立刻能拿。幂等：租约已不存在（已释放，或过期后被接管）也退出 0，released:false。租约号取自 leases acquire 的结果或 leases list；持有者进程已死又等不及到期时，可用 list 里的 lease_id 释放它。' }),
  };
}

const example = (description: string, args: string[]): NonNullable<GeneralHelpNote['examples']>[number] => ({ description, args });
export const LEASE_COMMON_HELP: Record<string, GeneralHelpNote> = {
  'leases list': {
    response_description: '{leases:[{lease_id,scope,holder,ttl_seconds,acquired_at,heartbeat_at,expires_at,state}]}：默认只含有效租约，--all 含已过期未被接管的。数组为空就是现在没有任何长流程被驱动。',
    examples: [example('列出现在有效的驱动租约。', ['leases', 'list']), example('只看一首歌的租约，含已过期的。', ['leases', 'list', '--scope', 'song:song_example', '--all'])],
    recovery: [SCOPE_NOTE + '。', '租约是只读观察的协作约定：list 不改任何东西；要接手一个流程，先看 holder 是否还在心跳（heartbeat_at 很旧、state=expired 才可接管）。'],
  },
  'leases get': {
    response_description: '{scope, lease}：lease 是 DriveLease（含 state live/expired），或 null（没人持有）。',
    examples: [example('开始 music-workspace auto 之前，看这首歌有没有别人在驱动。', ['leases', 'get', 'song:song_example'])],
    recovery: [SCOPE_NOTE + '。', 'lease 为 null 或 state=expired：可以开始；state=live：另一个驱动在跑，等它结束，不要并发。'],
  },
  'leases acquire': {
    request_kind: 'none',
    response_description: '{acquired,scope,holder,lease_id,expires_at,taken_over?,current_holder?}。acquired:true 时 lease_id 是后续 heartbeat/release 的凭据（taken_over 写明被接管的过期持有者）；acquired:false 时 current_holder 写明现任持有者，命令退出 24。',
    examples: [example('为自己编排的长流程拿 2 分钟的驱动租约。', ['leases', 'acquire', 'song:song_example', '--holder', 'agent-example', '--ttl-seconds', '120'])],
    recovery: [SCOPE_NOTE + '。', '退出 24：别人正在驱动，等 current_holder.expires_at 之后或它释放后重试，不要换 scope 绕过。', '拿到后每隔不到 ttl 的时间 leases heartbeat 一次，结束 leases release；忘记释放只会让租约在 ttl 之后自己到期。'],
  },
  'leases heartbeat': {
    request_kind: 'none',
    response_description: '返回续期后的 DriveLease（expires_at 已推到现在 + ttl）。',
    examples: [example('续期自己的租约。', ['leases', 'heartbeat', 'lease_example', '--ttl-seconds', '120'])],
    recovery: ['TASK_NOT_FOUND（退出 4）：租约已被释放或被别的驱动接管，停止推进该流程；acp leases get <scope> 看现任持有者。'],
  },
  'leases release': {
    request_kind: 'none',
    response_description: '{released, lease_id}：released:false 表示租约本来就不在了（幂等，不是错误）。',
    examples: [example('流程结束，释放自己的租约。', ['leases', 'release', 'lease_example'])],
    recovery: ['重复释放安全。别人的租约也能按 lease_id 释放，所以只在确认持有者已死（心跳停了、进程不在）时这样做。'],
  },
};
