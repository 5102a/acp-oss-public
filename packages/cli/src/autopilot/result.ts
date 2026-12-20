/**
 * What an autopilot production means for the result protocol (docs/plans/production-autopilot-20261111.md section 6): the exit code and the next move of a production view.
 * Pure functions of the view, so `acp autopilot get`, `create` and `drive` read a production the same way. Exit codes: 21 the user has to decide (the start confirmation, a human gate,
 * more budget, another round, a singer image), 24 the Runtime is driving it, 25 an unknown outcome is being reconciled read-only, 0 everything else (the state says the rest).
 */
import type { AutopilotProductionView } from '@acp/contract/autopilot';

export type AutopilotNext = { actor: 'user' | 'agent' | 'system'; action: string; command: string | null; detail: string };

const watch = (id: string): string => `acp autopilot get ${id} --until-change`;

export function autopilotExitCode(view: Pick<AutopilotProductionView, 'state' | 'waiting'>): 0 | 21 | 24 | 25 {
  if (view.state === 'draft' || view.state === 'waiting_user') return 21;
  if (view.state === 'queued' || view.state === 'running') return 24;
  if (view.state === 'blocked' && view.waiting?.kind === 'reconcile') return 25;
  return 0;
}

/** The next move for the caller; null when there is none (completed, failed, a delivered production without an open draft job). */
export function autopilotNext(view: Pick<AutopilotProductionView, 'production_id' | 'state' | 'waiting'> & Partial<Pick<AutopilotProductionView, 'mv_preparation'>>): AutopilotNext | null {
  const id = view.production_id, waiting = view.waiting;
  switch (view.state) {
    case 'draft':
      if (view.mv_preparation?.scope === null) return { actor: 'user', action: 'choose_scope_on_page', command: watch(id), detail: `请本人在制作页面选择推荐片段或整首歌，再查看费用；决定后运行 ${watch(id)} 看进展。` };
      return { actor: 'user', action: 'confirm_start_on_page', command: watch(id),
        detail: `${waiting?.label ?? '确认费用并开工'}：只有用户本人能在「制作」页点「确认费用并开工」，Agent 不能代点；用户点了以后，运行 ${watch(id)} 看进展。` };
    case 'waiting_user':
      return { actor: 'user', action: waiting?.kind ?? 'decide_on_page', command: watch(id),
        detail: `${waiting?.label ?? '等用户在页面上做决定'}${waiting?.href ? `（${waiting.href}）` : ''}：只能由用户在页面决定，不催、不代做；决定后运行 ${watch(id)} 看进展。` };
    case 'queued':
    case 'running':
      return { actor: 'system', action: 'wait', command: watch(id), detail: `Runtime 正在自动制作：运行 ${watch(id)} 等状态变化，不要自己重复推进同一个流程。` };
    case 'blocked':
      if (waiting?.kind === 'reconcile')
        return { actor: 'system', action: 'wait_reconcile', command: waiting.command ?? watch(id), detail: `${waiting.label}：只读对账中，不会重提；等对账结束再看。` };
      return { actor: 'agent', action: 'fix_environment', command: waiting?.command ?? `acp autopilot drive ${id}`, detail: `${waiting?.label ?? '制作被挡住了'}：修好环境后运行 acp autopilot drive ${id} 续跑，Runtime 的 60 秒巡检也会自己接上。` };
    case 'waiting_agent':
      return { actor: 'agent', action: 'agent_step', command: waiting?.command ?? null, detail: `${waiting?.label ?? '这一步只能由宿主 Agent 做'}。` };
    case 'paused':
      return { actor: 'agent', action: 'resume', command: `acp autopilot resume ${id}`, detail: `制作已暂停：运行 acp autopilot resume ${id} 继续。` };
    case 'delivered':
      return waiting?.kind === 'agent' ? { actor: 'agent', action: 'agent_step', command: waiting.command, detail: `${waiting.label}。` } : null;
    default:
      return null;
  }
}

/** The view with the protocol fields a caller switches on: `exit_code`, and `next` when there is a move to make. Every field of the view is kept. */
export function autopilotResult<T extends Pick<AutopilotProductionView, 'production_id' | 'state' | 'waiting'>>(view: T, exitCode: number = autopilotExitCode(view)): T & { exit_code: number; next?: AutopilotNext } {
  const next = autopilotNext(view);
  return { ...view, exit_code: exitCode, ...(next ? { next } : {}) };
}

/** What changed between two reads of the same production: `--until-change` returns on the first difference. */
export const autopilotFingerprint = (view: Pick<AutopilotProductionView, 'state' | 'revision' | 'round' | 'waiting'>): string =>
  JSON.stringify([view.state, view.revision, view.round, view.waiting?.kind ?? null]);

/**
 * A SOP write refused with AUTOPILOT_OWNS_RUN (plan section 3.7): the run is driven by an autopilot production, so the caller is told to read that production (exit 24, in progress, which the
 * code is mapped to in exit-codes.ts). The Runtime's error carries `details.production_id`; null for an answer that does not.
 */
export function ownsRunNext(error: { code: string; fix: string; details?: unknown }): { next: AutopilotNext } | null {
  if (error.code !== 'AUTOPILOT_OWNS_RUN') return null;
  const details = error.details, id = typeof details === 'object' && details !== null ? (details as { production_id?: unknown }).production_id : undefined;
  if (typeof id !== 'string' || id.length === 0) return null;
  return { next: { actor: 'agent', action: 'read_production', command: `acp autopilot get ${id}`, detail: error.fix } };
}
