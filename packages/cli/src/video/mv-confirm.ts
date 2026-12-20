/** `acp mv confirm`: for every prepared attempt, a fresh quote and then `POST /paid-authorizations`.
 * There is NO standing authorization for MV. Before any money is spent the user must have confirmed, on the page, the storyboard and the cost estimate of the frozen plan
 * (and, for a final-stage shot that still has to be generated, the sample MV); this command refuses until that confirmation exists on the Runtime. The authorization itself then uses the quote's own
 * confirm_token (source=token). A run without flow.json (made before the full-MV flow) has no page confirmation to rely on, so it needs the user's --token.
 * A server denial (PAID_*) is never retried: it is recorded in submission.json and returned as a refusal whose `next` follows the error code (mapped by name, not by number). */
import { resolve } from 'node:path';
import { shotNextAction } from '@acp/contract/video';

import { MvRefusal, done, errorStatus, errorText, flagString, orNotFound, requireFlag, type Flags, type Json, type MvDeps, type MvNext, type MvResult } from './mv-core.ts';
import { assertShotQuote, paidDenialCode, paidDenialRefusal, quoteNode, serverVideoSuccesses, type MvQuote } from './mv-gate.ts';
import { isLocalTarget } from './mv-graph.ts';
import { fetchRunCaps, flowActive, readFinalApproval, shotTargetKey, tagOf } from './mv-flow.ts';
import { acquireRunLock, ledgerEvent, readPlanCurrent, readProject, readShotLedger, readState, readSubmission, refreshRunState, runPaths, timeline, writeShotLedger, writeSubmission, orderedShotIds } from './mv-ledger.ts';

const SCHEMA = 'mv-confirm-result-v1';

/** `--token tok` (one shot) or `--token S1=tok,S2=tok`. */
function parseTokens(value: string | undefined, targets: string[]): Map<string, string> {
  const map = new Map<string, string>();
  if (!value) return map;
  if (value.includes('=')) { for (const part of value.split(',')) { const [shot, token] = part.split('='); if (shot && token) map.set(shot.trim(), token.trim()); } return map; }
  if (targets.length !== 1) throw new MvRefusal('MV_TOKEN_AMBIGUOUS', `--token ${value} 没有指明镜头，但有 ${targets.length} 个镜头待授权`, '每个镜头的确认码不同：写成 --token S1=<码>,S2=<码>，或用 --shots 只授权一个镜头。', { targets });
  map.set(targets[0]!, value);
  return map;
}

/** `local_free` is the basis of a shot that runs on this machine: no quote to confirm, no authorization to create (the Runtime's paid gate does not see it). */
interface Planned { shot: string; attempt: number; nodeId: string; key: string; quote: MvQuote; source: 'token' | 'retry_of' | 'local_free' | null; retryOf: string | null; blocked: string | null }

/** The user's page confirmations that must exist before this run pays: the storyboard + cost estimate (every shot) and, for a shot in the final stage, the sample MV. */
export async function assertUserConfirmed(deps: MvDeps, paths: ReturnType<typeof runPaths>, state: ReturnType<typeof readState>, shots: ReadonlyArray<{ shot: string; stage: 'sample' | 'final' }>): Promise<{ storyboard_confirmation_id: string }> {
  const current = readPlanCurrent(paths);
  if (!current) throw new MvRefusal('MV_NO_PLAN', '这次运行还没有冻结的导演方案', '先运行 acp mv plan --plan-file <方案.json>。');
  let view: Awaited<ReturnType<typeof deps.api.video.mvStoryboard>>;
  try { view = await deps.api.video.mvStoryboard(state.song_id, tagOf(state)); }
  catch (error) {
    if (errorStatus(error) === 404) throw new MvRefusal('MV_STORYBOARD_NOT_PUSHED', '分镜还没有交给页面：用户看不到要确认的分镜和费用估算', '运行 acp mv plan --plan-file <方案.json> 把分镜和费用估算交给页面。', {}, 'refused', { actor: 'cli', action: 'mv_plan', detail: '重新运行 acp mv plan，把冻结的分镜推到页面。' });
    throw error;
  }
  if (view.plan_digest !== current.sha256 || view.current !== true)
    throw new MvRefusal('MV_STORYBOARD_STALE', '页面上的分镜不是当前冻结的方案（方案升了版）：用户确认的是旧分镜', '运行 acp mv plan --plan-file <方案.json> 重新交给页面，等用户确认新的分镜和费用估算。', { page_plan_digest: view.plan_digest ?? null, plan_sha256: current.sha256 }, 'refused', { actor: 'user', action: 'confirm_storyboard_on_page', detail: '请在 MV 页面确认新的分镜和费用估算。' });
  if (!view.confirmation)
    throw new MvRefusal('MV_STORYBOARD_NOT_CONFIRMED', '用户还没有在页面上确认分镜和费用估算：不能付费生成', '等用户在 MV 页面点「确认分镜」；Agent 不能代替用户确认。确认后重跑同一条命令。', { estimate: view.estimate?.total ?? null }, 'awaiting_storyboard_confirmation',
      { actor: 'user', action: 'confirm_storyboard_on_page', detail: `请在歌曲流水线页面看过分镜和费用估算（全部镜头约 ${view.estimate?.total?.expected_coins ?? '暂无历史估算'} 金币，仅为估算）后点「确认分镜」。` });
  const finals = shots.filter(item => item.stage === 'final');
  if (finals.length) {
    const sample = await orNotFound(deps.api.video.mvSample(state.song_id, tagOf(state)));
    const confirmation = sample?.confirmation;
    for (const item of finals) {
      const approval = readFinalApproval(paths, item.shot), stored = confirmation?.decision === 'approve' ? (confirmation.approvals as Json[]).find(a => a.shot_id === item.shot) : undefined;
      if (!approval || !stored || stored.approval_id !== approval.approval_id)
        throw new MvRefusal('MV_SAMPLE_NOT_CONFIRMED', `镜头 ${item.shot} 的成片需要你先认可样片：页面上没有对应的「确认样片」记录`, '等用户在 MV 页面看过样片后点「确认样片」，然后运行 acp mv final。', { shot: item.shot }, 'awaiting_sample_confirmation',
          { actor: 'user', action: 'confirm_sample_on_page', detail: '请在歌曲流水线页面观看样片 MV，点「确认样片」或「不认可」（不认可要点名镜头）。' });
    }
  }
  return { storyboard_confirmation_id: String(view.confirmation.confirmation_id) };
}

export async function runMvConfirm(flags: Flags, deps: MvDeps): Promise<MvResult> {
  const runRoot = resolve(requireFlag(flags, 'run-root')), paths = runPaths(runRoot), dryRun = flags['dry-run'] === true;
  const state = readState(paths), project = readProject(paths);
  const wanted = flagString(flags, 'shots')?.split(',').map(s => s.trim()).filter(Boolean);
  const all = orderedShotIds(paths);
  if (wanted) for (const id of wanted) if (!all.includes(id)) throw new MvRefusal('MV_UNKNOWN_SHOT', `没有镜头 ${id}`, `镜头：${all.join('、')}`);
  const caps = await fetchRunCaps(deps, paths, state, project.project_id, all);
  const successes = serverVideoSuccesses(caps);
  const todo: Array<{ shot: string; attempt: number }> = [], already: Array<{ shot: string; attempt: number }> = [];
  for (const id of all) {
    if (wanted && !wanted.includes(id)) continue;
    const next = shotNextAction(readShotLedger(paths, id), { server_video_successes: successes[id] ?? null });
    if (next.action === 'authorize') todo.push({ shot: id, attempt: next.attempt });
    else if (next.action === 'submit') already.push({ shot: id, attempt: next.attempt });
  }
  if (!todo.length) {
    return { schema: SCHEMA, ok: true, state: state.phase, exit_code: 0, authorized: [], already_authorized: already, note: already.length ? '所有已准备的镜头都已授权' : '没有待授权的镜头', next: already.length ? done({ actor: 'cli', action: 'mv_resume', detail: '已授权：运行 acp mv resume 提交并等待结果。' }) : done({ actor: 'cli', action: 'mv_prepare', detail: '没有待授权的镜头：先 acp mv prepare。' }) };
  }
  // A run pinned to this machine (`mv prepare --site local`) pays nothing: there is no confirm token and no paid authorization. What stays is every human gate: the page's storyboard
  // confirmation (and the sample confirmation of a final-stage shot) is checked exactly as for a cloud run, and the Runtime's own quote must agree that the node is free.
  const local = project.workflow !== null && isLocalTarget(project.workflow.site);
  const tokens = local ? new Map<string, string>() : parseTokens(flagString(flags, 'token'), todo.map(t => t.shot));
  const fullFlow = flowActive(paths);
  // New-style runs: the user's page confirmation comes first. (A dry run only shows the quotes and needs none.)
  const confirmed = fullFlow && !dryRun ? await assertUserConfirmed(deps, paths, state, todo.map(item => ({ shot: item.shot, stage: readShotLedger(paths, item.shot).stage }))) : null;

  // ---- fresh quotes (read-only) and the basis for each ----------------------------------------------------------------------------------------------------
  const planned: Planned[] = [];
  for (const item of todo) {
    const sub = readSubmission(paths, item.shot, item.attempt), quote = await quoteNode(deps, project.project_id, sub.node_id, sub.idempotency_key);
    assertShotQuote(local, quote, shotTargetKey(state, item.shot, readShotLedger(paths, item.shot).stage), item.shot, item.attempt);
    if (local) { planned.push({ shot: item.shot, attempt: item.attempt, nodeId: sub.node_id, key: sub.idempotency_key, quote, source: 'local_free', retryOf: null, blocked: null }); continue; }
    const given = tokens.get(item.shot);
    let source: Planned['source'] = null, blocked: string | null = null;
    if (!quote.token_allowed) blocked = `${quote.domain} 领域不接受确认码授权`;
    else if (given !== undefined && given !== quote.confirm_token) blocked = '--token 与当前报价的 confirm_token 不符（图、输入或幂等键已变化）：重新 --dry-run 取最新报价';
    else if (given !== undefined || fullFlow) source = 'token';
    else blocked = `这次运行没有页面分镜确认（不是完整 MV 流程的运行），不能自动授权：需要用户确认报价后带 --token ${item.shot}=${quote.confirm_token}`;
    const prior = readShotLedger(paths, item.shot).attempts.filter(a => a.attempt < item.attempt).at(-1);
    const retryOf = source && prior?.status === 'failed' && /^(not_submitted|released_no_provider_task):/.test(prior.failure ?? '')
      ? readSubmission(paths, item.shot, prior.attempt).authorization?.authorization_id ?? null : null;
    if (retryOf) source = 'retry_of';
    planned.push({ shot: item.shot, attempt: item.attempt, nodeId: sub.node_id, key: sub.idempotency_key, quote, source, retryOf, blocked });
  }
  const view = planned.map(p => ({ shot: p.shot, attempt: p.attempt, node_id: p.nodeId, idempotency_key: p.key, basis: p.source, blocked: p.blocked, mode: p.quote.mode, target_key: p.quote.target_key, expected_submissions: p.quote.expected_submissions, token_allowed: local ? false : p.quote.token_allowed, confirm_token: local ? null : p.quote.confirm_token, cap: p.quote.cap, ...(local ? { paid: false } : {}) }));
  if (dryRun) return { schema: SCHEMA, ok: true, state: 'dry_run', dry_run: true, exit_code: 0, quotes: view, would_authorize: planned.filter(p => p.source).length, blocked: planned.filter(p => p.blocked).map(p => ({ shot: p.shot, reason: p.blocked })),
    next: done({ actor: 'cli', action: 'rerun_without_dry_run', detail: '这只是报价，没有授权、没有付费。确认后去掉 --dry-run。' }) };
  const blocked = planned.filter(p => p.blocked);
  if (blocked.length) throw new MvRefusal('MV_CONFIRM_BLOCKED', `不能授权：${blocked.map(b => `${b.shot}（${b.blocked}）`).join('；')}`, '修正后重跑；没有授权任何镜头。', { quotes: view }, 'refused', { actor: 'user', action: 'confirm_paid_quote', detail: '常设授权不被允许时，需要用户确认报价后带 --token。' });

  const lock = acquireRunLock(paths, deps);
  try {
    const authorized: Json[] = [], warnings: Json[] = [];
    if (local && flagString(flags, 'token') !== undefined) warnings.push({ note: '本机镜头免费、没有确认码：--token 被忽略' });
    for (const p of planned) {
      const key = `authorize:${p.key}`;
      if (p.source === 'local_free') {
        // Nothing is paid and nothing is authorized on the Runtime: the attempt moves to `authorized` on the record of this call alone, so `mv resume` submits it (a local node needs no authorization to be submitted).
        ledgerEvent(paths, deps, { id: key, kind: 'local_authorization', status: 'finished', outcome: 'local_free', shot: p.shot, attempt: p.attempt, basis: p.source });
        writeSubmission(paths, { ...readSubmission(paths, p.shot, p.attempt), quote: p.quote as unknown as Json, rejection: null, authorization: { authorization_id: null, source: 'local_free', reused: false, would_deny: null, at: deps.now() } });
        const ledger = readShotLedger(paths, p.shot);
        writeShotLedger(paths, { ...ledger, attempts: ledger.attempts.map(a => a.attempt === p.attempt && a.status === 'node_ready' ? { ...a, status: 'authorized' } : a) });
        authorized.push({ shot: p.shot, attempt: p.attempt, authorization_id: null, basis: p.source, reused: false, mode: null, would_deny: null, max_submissions: null });
        continue;
      }
      ledgerEvent(paths, deps, { id: key, kind: 'paid_authorization', status: 'started', shot: p.shot, attempt: p.attempt, basis: p.source });
      let result: Json;
      try {
        result = await deps.api.createPaidAuthorization({ project_id: project.project_id, node_id: p.nodeId, idempotency_key: p.key, request_digest: p.quote.request_digest, source: p.source!,
          source_ref: { ...(p.retryOf ? { authorization_id: p.retryOf } : { confirm_token: p.quote.confirm_token }), via: 'acp mv confirm', ...(confirmed ? { storyboard_confirmation_id: confirmed.storyboard_confirmation_id } : {}) } });
      } catch (error) {
        const denied = paidDenialRefusal(error, { shot: p.shot, attempt: p.attempt });
        ledgerEvent(paths, deps, { id: key, kind: 'paid_authorization', status: 'finished', outcome: denied ? 'denied' : 'error', code: paidDenialCode(error), message: errorText(error) });
        if (denied) {
          const sub = readSubmission(paths, p.shot, p.attempt);
          writeSubmission(paths, { ...sub, rejection: { code: denied.code, message: denied.message.slice(0, 400), at: deps.now() } });
          throw new MvRefusal(denied.code, denied.message, denied.fix, { ...denied.extra, authorized_before_denial: authorized.map(a => `${a.shot} a${a.attempt}`) }, 'refused', denied.next);
        }
        throw error;
      }
      ledgerEvent(paths, deps, { id: key, kind: 'paid_authorization', status: 'finished', outcome: 'authorized', authorization_id: result.authorization?.authorization_id, reused: result.reused === true, would_deny: result.would_deny ?? null });
      const sub = readSubmission(paths, p.shot, p.attempt);
      writeSubmission(paths, { ...sub, quote: p.quote as unknown as Json, rejection: null, authorization: { authorization_id: result.authorization?.authorization_id ?? null, source: p.source!, reused: result.reused === true, would_deny: result.would_deny ?? null, at: deps.now() } });
      const ledger = readShotLedger(paths, p.shot);
      writeShotLedger(paths, { ...ledger, attempts: ledger.attempts.map(a => a.attempt === p.attempt && a.status === 'node_ready' ? { ...a, status: 'authorized' } : a) });
      authorized.push({ shot: p.shot, attempt: p.attempt, authorization_id: result.authorization?.authorization_id ?? null, basis: p.source, reused: result.reused === true, mode: result.mode, would_deny: result.would_deny ?? null, max_submissions: result.authorization?.max_submissions ?? null });
      if (result.would_deny) warnings.push({ shot: p.shot, attempt: p.attempt, would_deny: result.would_deny, note: '服务端处于 audit 模式：现在放行，但在 enforce 下会被拒绝' });
    }
    const next = refreshRunState(paths, deps, readState(paths), successes);
    timeline(paths, deps, next.phase, 'confirm', { authorized: authorized.map(a => `${a.shot}a${a.attempt}`) });
    const nextNext: MvNext = done({ actor: 'cli', action: 'mv_resume', detail: local ? `已记录 ${authorized.length} 个本机镜头（免费，没有付费授权，还没有提交）：运行 acp mv resume 提交并等待结果。` : `已授权 ${authorized.length} 次提交（还没有提交）：运行 acp mv resume 提交并等待结果。` });
    return { schema: SCHEMA, ok: true, state: readState(paths).phase, exit_code: 0, authorized, already_authorized: already, warnings, ...(local ? { local: true, paid: false } : {}), next: nextNext };
  } finally { lock.release(); }
}
