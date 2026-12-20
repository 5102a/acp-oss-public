/** What an exit code means for the caller: the one table the catalog (`acp help`), the MCP adapter (isError) and every other reader share, so no wrapper keeps its own list.
 * Dependency-free. The numbers are the ones the CLI returns (packages/cli/src/exit-codes.ts EXIT_CODE, MV_EXIT); packages/cli/tests/exit-code-table.test.ts keeps the two in step.
 * Every code is `failure` unless it is listed here: a signal, a stray exit or a code nobody maps never reads as a state to wait for. */
export const EXIT_CLASSES = ['ok', 'failure', 'waiting_user', 'in_progress', 'unknown', 'retry_later', 'paid_gate'] as const;
export type ExitClass = (typeof EXIT_CLASSES)[number];

/** Codes that are not a plain failure; every other code, including a signal or a code nobody maps, is `failure`. */
const NON_FAILURE_CLASS: Readonly<Record<number, ExitClass>> = {
  0: 'ok',
  21: 'waiting_user',
  24: 'in_progress',
  25: 'unknown',
  26: 'retry_later',
  27: 'paid_gate', 28: 'paid_gate', 29: 'paid_gate',
};

export function exitClassOf(exitCode: number): ExitClass {
  return NON_FAILURE_CLASS[exitCode] ?? 'failure';
}

/** What a caller does with each class. */
export const EXIT_CLASS_MEANING: Readonly<Record<ExitClass, string>> = {
  ok: '完成；业务状态读返回的 state',
  failure: '没有达成：读 error.code 和 fix，改输入或先查状态；不原样重试写命令',
  waiting_user: '等用户在页面决定或授权：告诉用户点什么，读状态确认，不重试、不代点',
  in_progress: '进行中：运行 next.command 续跑，不重新开始',
  unknown: '结果未知：只读对账原任务或回执，绝不重新提交',
  retry_later: 'Runtime 在维护排空，没有创建任务：稍后重跑同一条命令',
  paid_gate: '付费闸门：27 等用户确认报价；28/29 额度满或安全停，先 acp paid caps；不换幂等键重提',
};

/** Whether an MCP client should be told the call failed. Only `failure` is an error: every other class is a state the agent acts on, and a client that sees an error may retry or give up. */
export function exitClassIsError(exitClass: ExitClass): boolean {
  return exitClass === 'failure';
}
