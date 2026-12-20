import { createHash } from 'node:crypto';
import { EXIT6_GENERIC, exitCodesFor } from './exit6-advice.ts';
import { exitClassOf, type ExitClass } from '@acp/contract/system';
import { MV_EXIT } from '@acp/contract/video';

export const EXIT_CODE = {
  VALIDATION_FAILED: 2,
  IDEMPOTENCY_CONFLICT: 3,
  TASK_NOT_FOUND: 4,
  TASK_NOT_RUNNABLE: 5,
  ADAPTER_UNAVAILABLE: 6,
  RUNTIME_BUSY: 7,
  GENERATION_DISABLED_BY_POLICY: 8,
  COMFY_GEN_DISABLED: 8,
  COMFY_UNAVAILABLE: 9,
  H3_OUTPUT_LATENT: 11,
  TTS_GPU_FAILED: 12,
  PAUSE_BUDGET_EXCEEDED: 13,
  PAUSE_MISSING_MATERIAL: 14,
  PAUSE_BASELINE_LOCKED: 15,
  GRAPH_CONFLICT: 16,
  GRAPH_INVALID: 17,
  GRAPH_NOT_FOUND: 18,
  GRAPH_NODE_NOT_FOUND: 19,
  AGENT_BUDGET_EXCEEDED: 20,
  AGENT_BLOCKED_HUMAN: 21,
  AGENT_POLICY_VIOLATION: 22,
  AGENT_NOT_FOUND: 23,
  INTERNAL_ERROR: 10,
  // 24 / 25 are "in progress" / "outcome unknown" for the long-running command groups (music-create, music-workspace, mv): paid refusals must not look like either.
  // 26: the Runtime is draining; the same command can be run again later.
  RUNTIME_MAINTENANCE: 26,
  // A SOP write on a drama run that an autopilot production drives (plan section 3.7): the run is in progress under the Runtime, read the production (next.command = acp autopilot get <id>).
  AUTOPILOT_OWNS_RUN: MV_EXIT.in_progress,
  PAID_AUTHORIZATION_REQUIRED: MV_EXIT.awaiting_paid_confirmation,
  PAID_CAP_EXCEEDED: MV_EXIT.paid_cap_exceeded,
  // The 13th image of a work (docs/product-spec.md 4.1): a hard cap, reported like the other cap refusals.
  IMAGE_WORK_CAP: MV_EXIT.paid_cap_exceeded,
  PAID_SAFETY_STOP: MV_EXIT.paid_safety_stop,
  // Song production (docs/product-spec.md section 1): not frozen / frozen content differs = fix the input (2); the round is full or handed over = the user decides on the page (21);
  // the user's decision routes are web-only (22).
  CREATIVE_NOT_FROZEN: 2,
  CREATIVE_MISMATCH: 2,
  SONG_ROUND_RENDER_CAP: 21,
  SONG_ROUND_HANDED_OVER: 21,
  HUMAN_ONLY: 22,
  // A wrong call like VALIDATION_FAILED, with its own code: a missing credential that only the user / operator can provide, and a command that was retired.
  CREDENTIAL_REQUIRED: 2,
  RETIRED_COMMAND: 2,
  // MCP surface only (path-policy.ts): a path argument outside the sandbox / platform workspace, or one that is never a legitimate path. A wrong input like VALIDATION_FAILED, with its own code.
  PATH_NOT_ALLOWED: 2,
} as const satisfies Record<string, number>;
export const EXIT_IN_PROGRESS = MV_EXIT.in_progress;
export const EXIT_OUTCOME_UNKNOWN = MV_EXIT.unknown_outcome;

export const ERROR_EXIT_CODES: Record<string, string> = {
  [EXIT_CODE.VALIDATION_FAILED!]: 'VALIDATION_FAILED：未知、重复、缺失参数、位置参数个数错误或输入契约被拒绝',
  [EXIT_CODE.IDEMPOTENCY_CONFLICT!]: 'IDEMPOTENCY_CONFLICT：幂等键对应不同请求',
  [EXIT_CODE.TASK_NOT_FOUND!]: 'TASK_NOT_FOUND：任务、素材或其他请求对象不存在',
  [EXIT_CODE.TASK_NOT_RUNNABLE!]: 'TASK_NOT_RUNNABLE：当前状态不允许执行',
  [EXIT_CODE.ADAPTER_UNAVAILABLE!]: 'ADAPTER_UNAVAILABLE：Runtime 或 SDK 返回适配器不可用错误，或 Runtime 不可达（连接被拒绝、重置、超时）',
  [EXIT_CODE.RUNTIME_BUSY!]: 'RUNTIME_BUSY：Runtime 并发、维护或队列准入拒绝',
  [EXIT_CODE.GENERATION_DISABLED_BY_POLICY!]: 'GENERATION_DISABLED_BY_POLICY 或 COMFY_GEN_DISABLED：生成被策略禁止',
  [EXIT_CODE.COMFY_UNAVAILABLE!]: 'COMFY_UNAVAILABLE：ComfyUI 不可用',
  [EXIT_CODE.INTERNAL_ERROR!]: 'INTERNAL_ERROR：Runtime 错误或响应违反契约；文件读写等普通异常也是 10；未映射的服务端错误码保留原 code，退出 10',
  [EXIT_CODE.H3_OUTPUT_LATENT!]: 'H3_OUTPUT_LATENT：H3 输出仍为 latent',
  [EXIT_CODE.TTS_GPU_FAILED!]: 'TTS_GPU_FAILED：配音 GPU 执行失败',
  [EXIT_CODE.PAUSE_BUDGET_EXCEEDED!]: 'PAUSE_BUDGET_EXCEEDED：预算暂停',
  [EXIT_CODE.PAUSE_MISSING_MATERIAL!]: 'PAUSE_MISSING_MATERIAL：缺少素材',
  [EXIT_CODE.PAUSE_BASELINE_LOCKED!]: 'PAUSE_BASELINE_LOCKED：基线锁定',
  [EXIT_CODE.GRAPH_CONFLICT!]: 'GRAPH_CONFLICT：图或修订冲突',
  [EXIT_CODE.GRAPH_INVALID!]: 'GRAPH_INVALID：图校验失败',
  [EXIT_CODE.GRAPH_NOT_FOUND!]: 'GRAPH_NOT_FOUND：图或快照不存在',
  [EXIT_CODE.GRAPH_NODE_NOT_FOUND!]: 'GRAPH_NODE_NOT_FOUND：图节点不存在',
  [EXIT_CODE.AGENT_BUDGET_EXCEEDED!]: 'AGENT_BUDGET_EXCEEDED：Agent 预算超限',
  [EXIT_CODE.AGENT_BLOCKED_HUMAN!]: 'AGENT_BLOCKED_HUMAN：需要人工处理',
  [EXIT_CODE.AGENT_POLICY_VIOLATION!]: 'AGENT_POLICY_VIOLATION：Agent 策略拒绝',
  [EXIT_CODE.AGENT_NOT_FOUND!]: 'AGENT_NOT_FOUND：Agent 运行或会话不存在',
  [EXIT_CODE.RUNTIME_MAINTENANCE!]: 'RUNTIME_MAINTENANCE：Runtime 在维护排空，稍后重跑同一条命令',
  [EXIT_CODE.PAID_AUTHORIZATION_REQUIRED!]: 'PAID_AUTHORIZATION_REQUIRED：缺少付费授权',
  [EXIT_CODE.PAID_CAP_EXCEEDED!]: 'PAID_CAP_EXCEEDED：付费额度超限',
  [EXIT_CODE.PAID_SAFETY_STOP!]: 'PAID_SAFETY_STOP：付费安全门禁暂停',
};

export const E2 = ERROR_EXIT_CODES[EXIT_CODE.VALIDATION_FAILED!]!;
export const E6 = 'ADAPTER_UNAVAILABLE：Runtime 不可达（ECONNREFUSED、ECONNRESET、fetch failed、UND_ERR_*、ETIMEDOUT），或等待 Runtime 重启/维护超过 ACP_RUNTIME_RETRY_MAX_MIN（默认 10 分钟）；acp service maintenance-status 核对 Runtime（service status 查的是 ComfyUI，不是 Runtime；Runtime 进程不在线时用 acp service runtime-start 拉起，已在线时它什么都不做）后：' + EXIT6_GENERIC;
export const E1 = ERROR_EXIT_CODES[EXIT_CODE.INTERNAL_ERROR!]!;
export const E26 = ERROR_EXIT_CODES[EXIT_CODE.RUNTIME_MAINTENANCE!]!;

export const commonExitCodes = (two?: string, ok = '成功'): Record<string, string> => ({
  '0': ok, ...ERROR_EXIT_CODES, [EXIT_CODE.VALIDATION_FAILED!]: two ? `${E2}；${two}` : E2, [EXIT_CODE.ADAPTER_UNAVAILABLE!]: E6,
});

/** The meaning of each exit code every command group shares, one key per code. The codes that need an explanation for an agent (0, 2, 6, 10, 21, 22, 24-29) carry it here;
 * every other code keeps its standard wording (ERROR_EXIT_CODES). `acp help <group> <sub>` lists the codes of one command; per-command text that differs from this is shown there. */
export const EXIT_CODE_TEXT: Readonly<Record<string, string>> = {
  '0': '成功/达成', '2': '输入或规则被拒绝；任务明确失败（原任务保留）',
  '3': ERROR_EXIT_CODES['3']!, '4': ERROR_EXIT_CODES['4']!, '5': ERROR_EXIT_CODES['5']!,
  '6': 'Runtime 不可达或等待重启/维护超过 ACP_RUNTIME_RETRY_MAX_MIN（默认10分钟，ADAPTER_UNAVAILABLE）：acp service maintenance-status 核对 Runtime（service status 查的是 ComfyUI，不是 Runtime；Runtime 进程不在线时用 acp service runtime-start 拉起，已在线时它什么都不做）后：' + EXIT6_GENERIC,
  '7': ERROR_EXIT_CODES['7']!, '8': ERROR_EXIT_CODES['8']!, '9': ERROR_EXIT_CODES['9']!,
  '10': '内部错误（INTERNAL_ERROR）或未映射的服务端错误码（原码保留）',
  '11': ERROR_EXIT_CODES['11']!, '12': ERROR_EXIT_CODES['12']!, '13': ERROR_EXIT_CODES['13']!, '14': ERROR_EXIT_CODES['14']!, '15': ERROR_EXIT_CODES['15']!,
  '16': ERROR_EXIT_CODES['16']!, '17': ERROR_EXIT_CODES['17']!, '18': ERROR_EXIT_CODES['18']!, '19': ERROR_EXIT_CODES['19']!, '20': ERROR_EXIT_CODES['20']!,
  '21': '等用户：要用户在页面决定或授权，读状态后告诉用户点什么，不重试、不代点',
  '22': '只能由人做（human_only）：CLI 拒绝代办且不发请求，按 fix 里的只读命令查状态',
  '23': ERROR_EXIT_CODES['23']!,
  [EXIT_IN_PROGRESS]: '进行中：按 next.command 续跑，不重新生成',
  [EXIT_OUTCOME_UNKNOWN]: '结果未知：只读对账，不重新提交',
  [EXIT_CODE.RUNTIME_MAINTENANCE!]: '稍后重试：Runtime 正在维护排空（RUNTIME_MAINTENANCE），没有创建任务，重跑同一命令',
  [EXIT_CODE.PAID_AUTHORIZATION_REQUIRED!]: '等你确认付费报价（awaiting_confirmation）',
  [EXIT_CODE.PAID_CAP_EXCEEDED!]: '付费额度已满（PAID_CAP_EXCEEDED，blocked_by_paid_gate）：先 acp paid caps',
  [EXIT_CODE.PAID_SAFETY_STOP!]: '付费安全停（PAID_SAFETY_STOP，blocked_by_paid_gate）：先 acp paid caps',
};

/** The exit codes every command group shares, each with its class (exit-classes.ts: ok, failure, waiting_user, in_progress, unknown, retry_later, paid_gate). */
export const EXIT_CODE_TABLE: Readonly<Record<string, { class: ExitClass; meaning: string }>> = Object.fromEntries(
  Object.entries(EXIT_CODE_TEXT).map(([code, meaning]) => [code, { class: exitClassOf(Number(code)), meaning }]));
/** Id of the shared table: an entry of `acp help <group>` lists only the codes that differ from it and names this id as `exit_code_set`. */
export const EXIT_CODE_SET: string = createHash('sha256').update(JSON.stringify(EXIT_CODE_TABLE)).digest('hex').slice(0, 8);
/**
 * `exit_codes` of one command reduced to what the shared table does not already say: a code is left out when its text is the table's wording, or the standard wording every spec
 * starts from (commonExitCodes: the boilerplate set, E2, and the exit-6 advice of this command's effect). What remains is the command's own wording (a code the table does not list, or one this command explains differently).
 */
export function exitCodeDelta(exitCodes: Record<string, string>, command: { effect?: string; resumable?: boolean } = {}): Record<string, string> {
  const standard = exitCodesFor(commonExitCodes(), command);
  return Object.fromEntries(Object.entries(exitCodes).filter(([code, text]) => text !== EXIT_CODE_TEXT[code] && !(code !== '0' && text === standard[code])));
}

/** Error codes a group's Runtime routes raise beyond the common ones (contract ErrorCode), by the first word of the command: graph routes raise GRAPH_*, agent routes AGENT_*, and so on. */
const GROUP_EXIT_CODES: Readonly<Record<string, readonly string[]>> = {
  graph: ['16', '17', '18', '19'], 'node-runs': ['18', '19'], canvas: ['16', '17', '18'],
  agent: ['20', '21', '23'], 'agent-session': ['20', '21', '23'], 'agent-bindings': ['23'],
  production: ['13', '14', '15'], recipe: ['13', '14', '15'], stage: ['13', '14', '15'], workitems: ['13', '14', '15'], evaluation: ['13', '14', '15'],
  baselines: ['15'], projects: ['15'],
  h3: ['11'], 'production-media': ['11'], 'dance-motion': ['11'], speech: ['12'],
};

/**
 * The exit codes one command can really return, from what it does and what it says itself.
 * Most general commands never wrote their own table: they carry the shared boilerplate set (every code 3-23 and 26-29 with the standard wording). For those this keeps
 *   - the codes every command has: 0, 2 (an input the CLI rejects), 6 (Runtime unreachable), 10 (internal error);
 *   - 4 (an object that does not exist) when the command names one or writes; 3, 5, 7 (idempotency conflict, state does not allow it, Runtime busy) and 26 (a draining Runtime refuses new work) for a write;
 *     8 and 9 (generation disabled, ComfyUI unavailable) for a command that generates; the codes of its group's routes (GROUP_EXIT_CODES);
 *   - 24 and 25 for a job or a resumable command (it waits for long work: still running, outcome unknown), 27-29 for a paid command (the paid gate), and only 22 for a human_only command
 *     (the CLI refuses it before anything else happens);
 *   - every code the command words itself (text that is not the standard wording): it knows better than the table.
 * and drops every other boilerplate code: a read command does not return 28. A table the command wrote itself is kept as it is (an offline command lists 0 and 2 only);
 * only the codes the protocol requires are added when they are missing (a job declares 24 and 25, a paid command 27-29, a human_only command 22).
 */
export function tailorExitCodes(spec: { effect: string; mode: string; resumable: boolean; exit_codes: Record<string, string>; positional?: { max: number } }, command = ''): Record<string, string> {
  const codes = spec.exit_codes;
  const boilerplate = Object.keys(commonExitCodes()).every(code => code in codes);
  const required = new Set<string>(spec.effect === 'human_only' ? ['22'] : []);
  if (spec.effect !== 'human_only') {
    if (spec.mode === 'job' || spec.resumable) { required.add('24'); required.add('25'); }
    if (spec.effect === 'paid') for (const code of ['27', '28', '29']) required.add(code);
  }
  const result: Record<string, string> = {};
  if (boilerplate) {
    const standard = (code: string): Set<string> => new Set([ERROR_EXIT_CODES[code], commonExitCodes()[code], EXIT_CODE_TEXT[code], exitCodesFor(commonExitCodes(), spec)[code]].filter((text): text is string => text !== undefined));
    const writes = ['runtime_write', 'external_model', 'paid'].includes(spec.effect), generates = ['external_model', 'paid'].includes(spec.effect);
    const derived = new Set<string>(spec.effect === 'human_only' ? ['22'] : ['0', '2', '6', '10', ...required, ...(GROUP_EXIT_CODES[command.split(' ')[0] ?? ''] ?? [])]);
    if (spec.effect !== 'human_only') {
      if (writes || (spec.positional?.max ?? 0) > 0) derived.add('4');
      if (writes) for (const code of ['3', '5', '7', '26']) derived.add(code);
      if (generates) { derived.add('8'); derived.add('9'); }
    }
    for (const [code, text] of Object.entries(codes)) if (derived.has(code) || (spec.effect !== 'human_only' && !standard(code).has(text))) result[code] = text;
    for (const code of derived) result[code] ??= EXIT_CODE_TEXT[code]!;
  } else {
    Object.assign(result, codes);
    for (const code of required) result[code] ??= EXIT_CODE_TEXT[code]!;
  }
  return Object.fromEntries(Object.entries(result).sort(([a], [b]) => Number(a) - Number(b)));
}
