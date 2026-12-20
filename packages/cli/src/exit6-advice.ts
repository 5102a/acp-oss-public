/** What to do after exit 6 (Runtime unreachable, or still restarting after the wait budget), by what the command does. The request may have reached the Runtime
 * before the answer was lost, so only commands that cannot do the work twice are told to run again: read commands, and commands that resume by task id or
 * idempotency key (the run commands with --resume, mv auto / resume). Any other write: look at the state first. */
export const EXIT6_READ = '重跑同一条命令';
export const EXIT6_RESUMABLE = '重跑同一条命令（输出里有 next.command 时以它为准，它带着原 task_id）';
export const EXIT6_CHECK_FIRST = '先查状态（acp workbench tasks，或本命令的 status / get 命令）确认没有生效，再决定是否重跑';
/** The wording for a command we know nothing about (the global exit table, the raw spec text, commands without a spec or effect). */
export const EXIT6_GENERIC = '读取类命令和按 task_id / 幂等键续跑的命令（run 的 --resume、mv auto/resume）重跑同一条命令；其它写命令先查状态（acp workbench tasks 或本命令的 status/get）再决定是否重跑';

export function exit6Advice(command?: { effect?: string; resumable?: boolean }): string {
  if (!command?.effect) return EXIT6_GENERIC;
  return command.effect === 'read' ? EXIT6_READ : command.resumable ? EXIT6_RESUMABLE : EXIT6_CHECK_FIRST;
}
/** `exit_codes` of one command for `acp help`: the generic exit-6 advice in its text is replaced by the wording for this command. */
export function exitCodesFor<T extends Record<string, string>>(exitCodes: T, command: { effect?: string; resumable?: boolean }): T {
  const six = exitCodes['6'];
  return six?.endsWith(EXIT6_GENERIC) ? { ...exitCodes, '6': six.slice(0, -EXIT6_GENERIC.length) + exit6Advice(command) } : exitCodes;
}
