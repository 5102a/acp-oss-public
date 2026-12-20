import { PlatformError } from '@acp/contract';

// Capability metadata of a command that is not part of its argument contract: where it can run, which out-of-band credential it needs, and the table of commands that were retired.
// Data and small pure functions only (command-spec.ts, command-registry.ts, discovery.ts and args.ts import it): no parameter properties, enums or namespaces, so index.ts keeps starting under plain node.

/** remote_ok: only talks to the Runtime over HTTP (or needs nothing at all), so any machine that can reach the Runtime can run it.
 * runtime_host: needs the Runtime host's own files, tools or processes (local_write effects, run-root / data-dir / job-root style flags, Python / ffmpeg tools, local services). */
export type Locality = 'remote_ok' | 'runtime_host';
export const LOCALITIES: readonly Locality[] = ['remote_ok', 'runtime_host'];

/** none: no out-of-band credential. sop_human: ACP_SOP_HUMAN_TOKEN, the user's own identity. sop_operator: ACP_SOP_OPERATOR_TOKEN, the configuration administrator. */
export type CredentialKind = 'none' | 'sop_human' | 'sop_operator';
export const CREDENTIAL_KINDS: readonly CredentialKind[] = ['none', 'sop_human', 'sop_operator'];
export const CREDENTIAL_ENV: Readonly<Record<Exclude<CredentialKind, 'none'>, string>> = { sop_human: 'ACP_SOP_HUMAN_TOKEN', sop_operator: 'ACP_SOP_OPERATOR_TOKEN' };
/** Who can provide each credential, for the fix text of CREDENTIAL_REQUIRED. */
const CREDENTIAL_OWNER: Readonly<Record<Exclude<CredentialKind, 'none'>, string>> = {
  sop_human: '这是用户本人的人工身份凭据：只有用户能提供，Agent 不得自行获取、代填或伪造；请用户在自己的终端里设置后执行，或改由用户在页面完成这一步。MCP 子进程不继承它',
  sop_operator: '这是独立配置管理员（运维）的凭据：只有用户或运维人员能提供，Agent 不得自行获取或代填；请用户 / 运维设置后执行。MCP 子进程不继承它',
};

/** What a command declares about itself beyond its arguments; every field optional, filled in by the derivation below. */
export interface CommandMetadataInput {
  effect: string;
  flags: Record<string, unknown>;
  locality?: Locality;
  requires_credential?: CredentialKind;
  /** Free text when the credential is needed only for part of the inputs (for example a formal publish), so the CLI cannot refuse up front. */
  credential_when?: string;
  since?: string;
  deprecated?: boolean;
  replaced_by?: string;
}

// ---- locality -----------------------------------------------------------------------------------------------------------------------

/** A flag that names a directory, file root or tool of the machine the command runs on: the command reads or writes the Runtime host's own files. */
const HOST_FLAGS: ReadonlySet<string> = new Set([
  'run-root', 'run-dir', 'data-dir', 'job-root', 'releases-dir', 'creative-dir', 'runs-dir', 'receipt-dir', 'work-dir', 'db-path', 'materials-root', 'covers-dir', 'catalog', 'python', 'dir',
]);
/** Groups whose commands run local tools or Runtime modules in-process (ffmpeg, Python workers, scripts, run roots, the data directory) whatever their flags say.
 * music-eval, music-create and mv keep their state in run roots and data directories; their HTTP-only views are the remote_ok overrides below. */
const HOST_GROUPS: ReadonlySet<string> = new Set(['production-media', 'asset-forge', 'ops', 'resources', 'music-create', 'music-eval', 'mv']);
/** The derivation is wrong for these (reviewed one by one). */
const LOCALITY_OVERRIDES: Readonly<Record<string, Locality>> = {
  // HTTP only, although the spec writes a local file (--out) or takes a root flag for the request body
  'media-review get': 'remote_ok', 'media-review compare': 'remote_ok', 'media-review rubric': 'remote_ok',
  'materials download': 'remote_ok', 'music-library export': 'remote_ok',
  // pure offline computation on the request body (no file of the Runtime host)
  'production-media validate-mv': 'remote_ok', 'production-media motion-contract': 'remote_ok', 'production-media motion-geometry': 'remote_ok', 'production-media motion-duration-plan': 'remote_ok',
  // local process management of the machine, or review files on the Runtime host
  'service restart': 'runtime_host', 'service runtime-start': 'runtime_host', 'service start': 'runtime_host', 'service stop': 'runtime_host', 'service inspect': 'runtime_host', 'service status': 'runtime_host',
  // the HTTP-only views and refusals of the host-bound groups (music-eval / mv): they read the Runtime, or nothing at all
  'music-eval pipeline-status': 'remote_ok', 'music-eval paid-confirmations': 'remote_ok', 'music-eval acceptances': 'remote_ok', 'music-eval cover-choice': 'remote_ok',
  'music-eval release-authorizations': 'remote_ok', 'music-eval listening-report': 'remote_ok', 'music-eval lyrics-report': 'remote_ok', 'music-eval finalize': 'remote_ok',
  'music-eval rubric': 'remote_ok', 'music-eval benchmark': 'remote_ok', 'mv singer': 'remote_ok', 'mv approve': 'remote_ok',
  // offline and pure: any machine
  'h3 check-prompt': 'remote_ok', 'schema list': 'remote_ok', 'schema get': 'remote_ok', 'schema example': 'remote_ok',
};

/** Where this command can run. The spec's own `locality` wins, then the reviewed overrides, then: a local_write effect, a host-bound flag or a local-tool group means runtime_host; everything else remote_ok. */
export function localityOf(key: string, spec: Pick<CommandMetadataInput, 'effect' | 'flags' | 'locality'>): Locality {
  if (spec.locality) return spec.locality;
  const override = LOCALITY_OVERRIDES[key];
  if (override) return override;
  if (spec.effect === 'local_write') return 'runtime_host';
  if (HOST_GROUPS.has(key.split(' ')[0]!)) return 'runtime_host';
  return Object.keys(spec.flags).some(flag => HOST_FLAGS.has(flag)) ? 'runtime_host' : 'remote_ok';
}

// ---- credentials --------------------------------------------------------------------------------------------------------------------

/** Every command whose handler reads ACP_SOP_OPERATOR_TOKEN / ACP_SOP_HUMAN_TOKEN (found by grepping the handlers; the unit test keeps this table honest).
 * `conditional` ones need it for part of their inputs only (stated in credential_when), so the CLI does not refuse up front. */
export const CREDENTIAL_COMMANDS: Readonly<Record<string, { kind: Exclude<CredentialKind, 'none'>; when?: string }>> = {
  'media-review configure': { kind: 'sop_operator' },
  'sop profile-register': { kind: 'sop_operator' },
  'sop profile-refresh': { kind: 'sop_operator' },
  'sop budget-set': { kind: 'sop_operator' },
  'sop acceptance-standard-set': { kind: 'sop_operator' },
  'sop rework-policy-set': { kind: 'sop_operator' },
  'sop select-best': { kind: 'sop_operator' },
  'sop review-result-reconcile': { kind: 'sop_operator' },
  'sop review-abandon-unknown': { kind: 'sop_operator' },
  'sop review-resume-abandoned': { kind: 'sop_operator' },
  'sop checkpoint-policy-set': { kind: 'sop_operator' },
  'sop checkpoint-reconcile-preexecution': { kind: 'sop_operator' },
  'sop checkpoint-reconcile-native-error': { kind: 'sop_operator' },
  'sop checkpoint-adopt-verified-report': { kind: 'sop_operator' },
  'sop checkpoint-demo-review': { kind: 'sop_operator' },
  'music-workspace lyrics-resolve': { kind: 'sop_human' },
  'music-workspace human-record': { kind: 'sop_human' },
  'music-eval human-record': { kind: 'sop_human' },
  'music-eval lyrics-align': { kind: 'sop_human', when: '只有 --resolve（记录用户的歌词时码裁决）需要；默认的 ASR 时码草稿不需要' },
  'distribution start': { kind: 'sop_human', when: '只有正式发布（options.mode 不是 draft_only）需要；draft_only 草稿不需要' },
};

export function credentialOf(key: string, spec: Pick<CommandMetadataInput, 'requires_credential'>): CredentialKind {
  return spec.requires_credential ?? CREDENTIAL_COMMANDS[key]?.kind ?? 'none';
}
export function credentialWhenOf(key: string, spec: Pick<CommandMetadataInput, 'credential_when'>): string | undefined {
  return spec.credential_when ?? CREDENTIAL_COMMANDS[key]?.when;
}

/** The error of a missing credential: one stable code, exit 2, and a fix that says who can provide it. */
export function credentialRequiredError(key: string, kind: Exclude<CredentialKind, 'none'>): PlatformError {
  const env = CREDENTIAL_ENV[kind];
  return new PlatformError('CREDENTIAL_REQUIRED', `acp ${key} 需要环境变量 ${env}，当前环境没有设置`,
    `${CREDENTIAL_OWNER[kind]}（${env}）。只有这个凭据缺失才会得到本错误；参数本身是否正确，补上凭据后才会校验。`, 403);
}

/** Refuse a command whose credential is not in `env`, before any request exists. Commands that need it for part of their inputs only are not refused here. */
export function assertCredential(key: string, spec: Pick<CommandMetadataInput, 'requires_credential' | 'credential_when'>, env: Record<string, string | undefined> = process.env): void {
  const kind = credentialOf(key, spec);
  if (kind === 'none' || credentialWhenOf(key, spec)) return;
  if (!env[CREDENTIAL_ENV[kind]]?.trim()) throw credentialRequiredError(key, kind);
}

// ---- MCP access -------------------------------------------------------------------------------------------------------------------
// docs/plans/mcp-capability-boundary-plan-20261107.md item A2. MCP is the agent's complete platform entry, but three kinds of command never run through it:
// the user's own decisions (human_only), commands that need the user's or the operator's credential (the MCP server clears both tokens, so they could only fail), and production
// operations (drain, restart, migrations, the SOP operator scripts, host resource tooling: AGENTS.md section 4 keeps them with the user and the operator).

/** allowed: every MCP access profile may run it; elevated: only the full profile (the write profile leaves it out, plan A3); refused: no MCP tool runs it. */
export type McpAccess = 'allowed' | 'elevated' | 'refused';
export const MCP_ACCESS_VALUES: readonly McpAccess[] = ['allowed', 'elevated', 'refused'];
/** Why a refused command is refused: the user's decision, the user's credential, the operator's credential, or a production operation. */
export type McpRefusal = 'human_only' | 'user_credential' | 'operator_credential' | 'operator_operation';
export const MCP_REFUSAL_VALUES: readonly McpRefusal[] = ['human_only', 'user_credential', 'operator_credential', 'operator_operation'];

/** The groups whose every non-read command is reviewed one by one in MCP_ACCESS_REVIEW (a new non-read command there without an entry fails packages/cli/tests/mcp-access.test.ts). */
export const MCP_REVIEWED_GROUPS: readonly string[] = ['service', 'migration', 'ops', 'resources', 'leases', 'paid', 'skills', 'agent-bindings', 'projects'];

/**
 * The reviewed MCP access of the non-read commands of MCP_REVIEWED_GROUPS (human_only ones are refused by their effect and are not repeated here), and of the elevated commands
 * elsewhere. operator: a production operation, refused. The user decided on 2026-11-08 that `paid release` and the local ComfyUI `service start` / `service stop` stay on MCP in the
 * full profile only, and on 2026-11-05 that an agent may bring a Runtime that is down back up (`service runtime-start`).
 */
export const MCP_ACCESS_REVIEW: Readonly<Record<string, 'allowed' | 'elevated' | 'operator'>> = {
  'service enhance-prompt': 'allowed',
  'service generate-prompts': 'allowed',
  'service reverse-prompt': 'allowed',
  // service: the local ComfyUI service (full profile only); bringing a down Runtime up (allowed); every Runtime maintenance step is the operator's
  'service start': 'elevated', 'service stop': 'elevated', 'service runtime-start': 'allowed',
  'service drain': 'operator', 'service resume': 'operator', 'service restart': 'operator', 'service configure-syncnet': 'operator',
  // migration: copying or rolling back project graphs is a production data operation
  'migration legacy-copy': 'operator', 'migration legacy-rollback': 'operator', 'migration canonical-copy': 'operator',
  // ops: the SOP operator scripts start a frozen older CLI and can obtain the operator credential on this machine
  'ops sop-operator': 'operator', 'ops sop-stage': 'operator', 'ops sop-video-plan': 'operator',
  // resources: host resource tooling (model downloads into the ComfyUI install, cloud inventory snapshots)
  'resources fetch-h3-control': 'operator', 'resources inspect-h3-cloud': 'operator', 'resources inspect-owned-h3-cloud': 'operator',
  // leases: driving a long flow is the agent's own work
  'leases acquire': 'allowed', 'leases heartbeat': 'allowed', 'leases release': 'allowed',
  // paid: lifting a paid safety stop (full profile only)
  'paid release': 'elevated',
  // skills: rewriting the Runtime skill registry changes what every slash command does (full profile only)
  'skills create': 'elevated', 'skills update': 'elevated', 'skills copy': 'elevated', 'skills restore-default': 'elevated', 'skills enable': 'elevated', 'skills disable': 'elevated', 'skills delete': 'elevated',
  // agent-bindings: get only reads (it persists the default bindings when the table is empty); update rewires which agent plays which role (full profile only)
  'agent-bindings get': 'allowed', 'agent-bindings update': 'elevated',
  // projects: the agent creates and files its own projects; purging is human_only
  'projects create': 'allowed', 'projects archive': 'allowed', 'projects trash': 'allowed', 'projects restore': 'allowed',
};

export interface McpAccessView { access: McpAccess; refusal?: McpRefusal }

/** The MCP access of one command: human_only, an unconditional credential and a reviewed operator command are refused (in that order); a reviewed elevated command is elevated. */
export function mcpAccessOf(key: string, spec: Pick<CommandMetadataInput, 'effect' | 'requires_credential' | 'credential_when'>): McpAccessView {
  if (spec.effect === 'human_only') return { access: 'refused', refusal: 'human_only' };
  const review = MCP_ACCESS_REVIEW[key];
  if (review === 'operator') return { access: 'refused', refusal: 'operator_operation' };
  const credential = credentialOf(key, spec);
  if (credential !== 'none' && !credentialWhenOf(key, spec)) return { access: 'refused', refusal: credential === 'sop_human' ? 'user_credential' : 'operator_credential' };
  return { access: review === 'elevated' ? 'elevated' : 'allowed' };
}

/** What an MCP-only agent does instead, per refusal kind (the fix text of the refusal, and the explanation the MCP adapter gives for a command outside its enums). */
export const MCP_REFUSAL_FIX: Readonly<Record<McpRefusal, string>> = {
  human_only: '这是用户本人的决定，只能由用户在页面完成；用只读命令查看状态，告诉用户去哪里点什么',
  user_credential: '这条命令要用户本人的人工凭据（ACP_SOP_HUMAN_TOKEN），MCP 不转交它：请用户在自己的终端运行，或在页面完成这一步',
  operator_credential: '这条命令要运维凭据（ACP_SOP_OPERATOR_TOKEN），MCP 不转交它：请用户或运维在自己的终端运行',
  operator_operation: '这是生产运维操作（排空、重启、迁移、运维脚本、主机资源工具），不经 MCP 执行：有 shell 的会话按维护流程直接运行 CLI，只挂 MCP 的智能体请用户执行',
};

/** The refusal of an operator command on the MCP surface: AGENT_POLICY_VIOLATION (exit 22), before anything runs (an `ops` command never starts its child process). */
export function mcpOperatorRefusalError(key: string): PlatformError {
  return new PlatformError('AGENT_POLICY_VIOLATION', `acp ${key} 不经 MCP 执行`, `${MCP_REFUSAL_FIX.operator_operation}：acp ${key} …（acp help ${key} 看参数）。没有发出任何请求。`, 403);
}

/** The metadata fields a catalog entry carries: always locality and requires_credential, the rest only when set (mcp_access only when it is not allowed). */
export function metadataOf(key: string, spec: CommandMetadataInput): Record<string, unknown> {
  const when = credentialWhenOf(key, spec);
  const mcp = mcpAccessOf(key, spec);
  return {
    locality: localityOf(key, spec), requires_credential: credentialOf(key, spec),
    ...(when ? { credential_when: when } : {}),
    ...(mcp.access !== 'allowed' ? { mcp_access: mcp.access } : {}),
    ...(mcp.refusal ? { mcp_refusal: mcp.refusal } : {}),
    ...(spec.since ? { since: spec.since } : {}),
    ...(spec.deprecated ? { deprecated: true } : {}),
    ...(spec.replaced_by ? { replaced_by: spec.replaced_by } : {}),
  };
}

// ---- retired commands (tombstones) ----------------------------------------------------------------------------------------------------

export interface RetiredCommand {
  /** `<group> <sub>` as it was typed. */
  command: string;
  /** The date the command stopped existing (the commit that removed it). */
  retired_at: string;
  /** What to run instead; null when nothing replaces it. */
  replacement: string | null;
  reason: string;
}

/** Commands that existed once and are gone. Found in git history (command-registry.ts SUBS) and docs/cli-operations.md; an unknown subcommand that matches fails with RETIRED_COMMAND. */
export const RETIRED_COMMANDS: readonly RetiredCommand[] = [
  ...['recipe instantiate', 'recipe get', 'recipe list', 'recipe stages', 'recipe advance', 'stage accept', 'stage reject', 'stage retry', 'stage gate'].map(command => ({
    command, retired_at: '2026-12-02', replacement: command === 'recipe instantiate' ? 'video-workspace run' : null,
    reason: '旧单镜头配方已退役；新镜头用视频工作区，候选的认可和定版仍由用户在页面处理' })),
  { command: 'distribution attention-record', retired_at: '2026-12-02', replacement: 'release-eval start', reason: '新评测统一走内容质量和平台入口双轴；历史报告可继续查看' },
  { command: 'distribution attention-check', retired_at: '2026-12-02', replacement: 'release-eval check', reason: '发行准出统一为双轴评测检查' },
  ...['start', 'list', 'get', 'reconcile', 'cancel', 'download'].map(sub => ({ command: 'production ' + sub, retired_at: '2026-12-02',
    replacement: sub === 'start' ? 'autopilot create' : sub === 'list' ? 'autopilot list' : null,
    reason: '旧短剧配方已退役；在「漫剧与 MV」创建新制作，后续按同一制作 ID 查看进度或处理' })),
  { command: 'ops sop-continuation', retired_at: '2026-12-01', replacement: 'sop get',
    reason: '历史专用 SOP 续跑入口已关闭；查询继续使用原项目、运行和回执' },
  { command: 'music-eval auto', retired_at: '2026-10-24', replacement: 'music-workspace auto',
    reason: '旧 T8 音乐生成路线已整体移除；新歌一律走「music-create init --idea → music-create freeze → music-workspace auto <song_id>」，看状态用 music-workspace production <song_id>' },
  { command: 'music-eval produce', retired_at: '2026-10-24', replacement: 'music-workspace auto',
    reason: '批量制作命令已移除；付费渲染由 music-workspace auto / run 经服务端付费闸门报价并确认' },
  { command: 'music-create auto-input', retired_at: '2026-10-24', replacement: 'music-create freeze',
    reason: '不再写 auto.json / auto-state.json；创作冻结（music-create freeze）后直接 music-workspace auto <song_id>' },
  { command: 'music-eval local-pins', retired_at: '2026-10-24', replacement: null,
    reason: '旧 T8 本机渲染的源码钉住维护已随 T8 路线移除；对已应用配置的对账（service config-reconcile）也已于 2026-11-07 随旧音乐路线（Music 3、T8、普通 YuE2、MuLaCover）一起删除，没有等价命令' },
  { command: 'music-eval cloud-pins', retired_at: '2026-10-24', replacement: null,
    reason: '旧 T8 云渲染的源码钉住维护已随 T8 路线移除；对已应用配置的对账（service config-reconcile）也已于 2026-11-07 随旧音乐路线（Music 3、T8、普通 YuE2、MuLaCover）一起删除，没有等价命令' },
  { command: 'music-eval operator-relocate', retired_at: '2026-10-24', replacement: null,
    reason: '旧 T8 operator 配置迁移已随 T8 路线移除；对已应用迁移的对账（service config-reconcile）也已于 2026-11-07 随旧音乐路线（Music 3、T8、普通 YuE2、MuLaCover）一起删除，没有等价命令' },
  { command: 'music-eval local-services', retired_at: '2026-10-24', replacement: null,
    reason: '本机音乐 worker 与计划恢复服务已随 T8 本机渲染路线移除；渲染只走云端（music-workspace auto / run），没有等价命令' },
  { command: 'service config-apply', retired_at: '2026-10-24', replacement: null,
    reason: '配置应用入口已移除；对已有 apply 的对账（service config-reconcile）也已于 2026-11-07 随旧音乐路线（Music 3、T8、普通 YuE2、MuLaCover）一起删除，没有等价命令' },
  { command: 'songs music-version', retired_at: '2026-10-24', replacement: 'songs version-create',
    reason: 'POST /songs/:song_id/music-versions 已随 T8 路线移除（404）；歌曲版本由渲染流程登记，手动补版本用 songs version-create' },
  { command: 'music-eval title-reserve', retired_at: '2026-10-18', replacement: 'music-eval title-check',
    reason: '歌名预占只服务多首并行制作，已随「一次一首歌」移除；查重用 music-eval title-check' },
  { command: 'service config-reconcile', retired_at: '2026-11-07', replacement: null,
    reason: '它只对账旧 T8 本机渲染、普通 YuE2 云端源码钉住和 T8 operator 配置三种 apply（POST /runtime/config-maintenance/reconcile 已删除，404）；旧音乐路线（Music 3、T8、普通 YuE2、MuLaCover）已于 2026-11-07 整体删除，没有等价命令' },
  { command: 'songs music-job', retired_at: '2026-11-07', replacement: 'songs version-get',
    reason: 'GET /songs/:song_id/music-jobs/:job_id 只认旧 T8 / 普通 YuE2 音乐 Job，已删除（404）；旧音乐路线（Music 3、T8、普通 YuE2、MuLaCover）已于 2026-11-07 整体删除，历史版本用 songs versions / songs version-get 查看' },
  { command: 'music-eval cloud-preflight', retired_at: '2026-11-07', replacement: 'music-workspace bindings',
    reason: '它核对旧 T8 云渲染（给定谱 / 改谱）的前置条件；旧音乐路线（Music 3、T8、普通 YuE2、MuLaCover）已于 2026-11-07 整体删除，新歌的原生 YuE2 云端绑定用 music-workspace bindings 查看' },
  { command: 'music-eval cloud-render-verify', retired_at: '2026-11-07', replacement: null,
    reason: '它复核旧 T8 云渲染（给定谱 / 改谱）的原任务；旧音乐路线（Music 3、T8、普通 YuE2、MuLaCover）已于 2026-11-07 整体删除，历史版本只保留查看，不再复核' },
  { command: 'music-eval local-preflight', retired_at: '2026-11-07', replacement: null,
    reason: '它检查旧 T8 本机渲染的前置条件；旧音乐路线（Music 3、T8、普通 YuE2、MuLaCover）已于 2026-11-07 整体删除，渲染只走原生 YuE2 云端（music-workspace auto）' },
  { command: 'music-eval local-render-verify', retired_at: '2026-11-07', replacement: null,
    reason: '它复核旧 T8 本机计划 / 改谱渲染的原任务；旧音乐路线（Music 3、T8、普通 YuE2、MuLaCover）已于 2026-11-07 整体删除，历史版本只保留查看，不再复核' },
  { command: 'music-eval gpu-preflight', retired_at: '2026-11-07', replacement: null,
    reason: '它为旧 T8 本机音乐 worker 预检 GPU；旧音乐路线（Music 3、T8、普通 YuE2、MuLaCover）已于 2026-11-07 整体删除，渲染只走原生 YuE2 云端，没有本机音乐 worker' },
  { command: 'music-eval status', retired_at: '2026-11-07', replacement: 'music-workspace production',
    reason: '它只读旧 T8 auto 的运行目录（auto-state.json、批次日志）；旧音乐路线（Music 3、T8、普通 YuE2、MuLaCover）已于 2026-11-07 整体删除，那些过程数据不再保留；一首歌现在在哪看 music-workspace production <song_id>' },
  { command: 'music-eval progress', retired_at: '2026-11-07', replacement: 'music-workspace production',
    reason: '它轮询旧 T8 auto 的运行目录；旧音乐路线（Music 3、T8、普通 YuE2、MuLaCover）已于 2026-11-07 整体删除；一首歌现在在哪看 music-workspace production <song_id>，续跑用 music-workspace auto' },
  { command: 'music-eval reconcile-round', retired_at: '2026-11-07', replacement: 'graph reconcile-cloud',
    reason: '它对账旧 T8 auto 批次日志里结果未知的云任务；旧音乐路线（Music 3、T8、普通 YuE2、MuLaCover）已于 2026-11-07 整体删除；现行任务结果未知时按 graph provider-tasks 读原身份，再用 graph reconcile-cloud 对账' },
  { command: 'graph reconcile-local-plan', retired_at: '2026-11-07', replacement: null,
    reason: '它取回旧 T8 本机计划渲染的原任务（POST /graph/jobs/:id/reconcile-local-plan 已删除，404）；旧音乐路线（Music 3、T8、普通 YuE2、MuLaCover）已于 2026-11-07 整体删除，没有本机音乐 worker，原任务只保留查看' },
  { command: 'mv classic-cd', retired_at: '2026-10-26', replacement: null,
    reason: '经典 CD 宣传片流程（卡片、艺术字、全曲加高潮）已移除，没有等价命令；已有排版图与母带的本地宣传片装配仍可用 production-media promo-render' },
];

/** The tombstone of `<group> <sub>`, if there is one. */
export function retiredCommand(group: string | undefined, sub: string | undefined): RetiredCommand | undefined {
  if (!group || !sub) return undefined;
  return RETIRED_COMMANDS.find(entry => entry.command === `${group} ${sub}`);
}

/** The error for a command that was retired: names the date, the reason and the replacement. */
export function retiredCommandError(entry: RetiredCommand): PlatformError {
  const instead = entry.replacement ? `改用 acp ${entry.replacement}（acp help ${entry.replacement} 看用法）` : '没有等价的替代命令';
  return new PlatformError('RETIRED_COMMAND', `acp ${entry.command} 已于 ${entry.retired_at} 退役`, `${entry.reason}。${instead}；全部退役命令见 acp commands --full 的 retired。`, 410);
}
