/** `acp autopilot estimate|create|list|get|events|drive|pause|resume|end|confirm` (specs.ts has the contracts): the production autopilot through the typed SDK. `confirm` is the user's button and is never run here. */
import { createHash } from 'node:crypto';
import { PlatformError } from '@acp/contract';
import { AutopilotBrief } from '@acp/contract/autopilot';
import type { CommandContext } from '../common-commands.ts';
import { autopilotExitCode, autopilotFingerprint, autopilotResult } from './result.ts';

const text = (c: CommandContext, flag: string): string | undefined => { const value = c.flags[flag]; return typeof value === 'string' && value ? value : undefined; };
const number = (c: CommandContext, flag: string): number | undefined => { const value = text(c, flag); return value === undefined ? undefined : Number(value); };
const required = (c: CommandContext, name: string): string => {
  const value = c.positional[0];
  if (!value) throw new PlatformError('VALIDATION_FAILED', `缺少 ${name}`, `运行 acp help autopilot 查看用法；${name} 取自 acp autopilot list。`, 400);
  return value;
};
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
/** Keys sorted at every level: the same brief always gives the same text, so the same brief always gives the same default idempotency key. */
const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical)
  : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => [key, canonical(item)])) : value;
const briefKey = (brief: unknown): string => `brief-${createHash('sha256').update(JSON.stringify(canonical(brief))).digest('hex').slice(0, 32)}`;

export async function runAutopilotCommand(sub: 'estimate' | 'create' | 'list' | 'get' | 'events' | 'drive' | 'pause' | 'resume' | 'end' | 'confirm', c: CommandContext): Promise<unknown> {
  if (sub === 'estimate') return c.api.autopilot.estimate({ brief: AutopilotBrief.parse(c.body()) });
  if (sub === 'create') {
    // The brief file is the whole request; without --idempotency-key the key is the brief's fingerprint, so running the same command again returns the same production (reused), never a second one.
    const brief = AutopilotBrief.parse(c.body());
    const created = await c.api.autopilot.create({ brief, idempotency_key: text(c, 'idempotency-key') ?? briefKey(brief), created_via: 'agent' });
    const mapped = autopilotResult(created.production);
    return { ...created, state: created.production.state, exit_code: mapped.exit_code, ...(mapped.next ? { next: mapped.next } : {}) };
  }
  if (sub === 'list') {
    const state = text(c, 'state'), kind = text(c, 'kind'), limit = number(c, 'limit');
    return c.api.autopilot.list({ ...(state ? { state: state as never } : {}), ...(kind ? { kind: kind as never } : {}), ...(limit !== undefined ? { limit } : {}) });
  }
  if (sub === 'events') {
    const after = number(c, 'after'), limit = number(c, 'limit');
    return c.api.autopilot.events(required(c, 'production_id'), { ...(after !== undefined ? { after } : {}), ...(limit !== undefined ? { limit } : {}) });
  }
  if (sub === 'get') {
    const id = required(c, 'production_id');
    let view = await c.api.autopilot.get(id);
    // --until-change: one progress line on stderr per read, back as soon as the state, the revision, the round or what it waits for changed, or when the time is up (then the result says it is still going).
    if (c.flags['until-change'] === true || text(c, 'max-minutes') !== undefined) {
      const first = autopilotFingerprint(view), deadline = Date.now() + (number(c, 'max-minutes') ?? 20) * 60_000, interval = Math.max(1, number(c, 'interval') ?? 15) * 1000;
      for (let reads = 1; autopilotFingerprint(view) === first && autopilotExitCode(view) !== 0 && Date.now() < deadline; reads++) {
        process.stderr.write(JSON.stringify({ at: new Date().toISOString(), event: 'autopilot', n: reads, production_id: id, state: view.state, revision: view.revision }) + '\n');
        await sleep(interval);
        view = await c.api.autopilot.get(id);
      }
    }
    return autopilotResult(view);
  }
  if (sub === 'drive') {
    const id = required(c, 'production_id');
    const driven = await c.api.autopilot.drive(id);
    const going = driven.accepted && (driven.state === 'queued' || driven.state === 'running');
    return { ...driven, exit_code: going ? 24 : 0, ...(going ? { next: { actor: 'system', action: 'wait', command: `acp autopilot get ${id} --until-change`, detail: 'Runtime 已被唤醒，正在自动制作：运行 next.command 等状态变化。' } } : {}) };
  }
  if (sub === 'pause' || sub === 'resume' || sub === 'end') {
    const id = required(c, 'production_id');
    // Without --expected-revision the revision is the one just read: the command acts on what the caller can see now.
    const expected_revision = number(c, 'expected-revision') ?? (await c.api.autopilot.get(id)).revision;
    if (sub === 'pause') return autopilotResult(await c.api.autopilot.pause(id, { expected_revision }), 0);
    if (sub === 'resume') return autopilotResult(await c.api.autopilot.resume(id, { expected_revision }), 0);
    return autopilotResult(await c.api.autopilot.end(id, { expected_revision, reason: text(c, 'reason') ?? '', user_words: text(c, 'user-words') ?? '' }), 0);
  }
  // confirm: human_only. The CLI refuses it before any request exists (assertRunnable); this is only the guard of a call that got past it.
  throw new PlatformError('AGENT_POLICY_VIOLATION', 'acp autopilot confirm 是 human_only 命令，CLI 一律拒绝执行', '只有用户本人能在「制作」页点「确认费用并开工」（加预算、再来一轮也一样）；用 acp autopilot get <production_id> 看现在等的是什么。', 403);
}
