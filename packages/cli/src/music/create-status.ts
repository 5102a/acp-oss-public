/** `acp music-create review-status`: where one song's creative stage stands and the single next command, derived ONLY from files.
 * The one thing it writes is best_of.json, once, at the moment the third review round of a kind is still blocked (user rule 2026-10-23:
 * three rounds, then the best of them goes on). Everything else is a read. Legacy run_roots (made by scripts/music_make_song.py) are read the same way. */
import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { MusicCreateReviewStatus, canonicalCreativeJson, creativeWriterResponseRef } from '@acp/contract/music';

import { creativeBriefSha256, creativeConsensusProblems } from './creative-consensus.ts';
import { bestOfActive, bestOfReceiptDir } from './create-consensus.ts';
import { currentEmbeds, mergeReview } from './create-dossier.ts';
import {
  type Kind, type LabelInfo, type Stage, type Target, agentsOf, areaGaps, autoReferencedPaths, bestOfPath, checkApproval, checkFinalReview, historyDir, ideaTitleOf, isIdea, labelsOf, latestResponded,
  listLabels, mergeScores, ompPaths, readStageReceipt, resolveTarget, reviewRounds, roundLabel,
} from './create-core.ts';
import { autoArgs, currentRegistration } from './create-register.ts';
import { archiveRound, nextLabels } from './create-prompt.ts';
import { policyOf } from './create-policy.ts';
import {
  type Flags, type MusicCreateDeps, deepEqual, flagString, loadDefaults, localIsoSeconds, nowOf, pathKey, readJson, rel, repoOf, sha256, sha256File, tryReadJson, writeJsonAtomic,
} from './create-util.ts';

type State = ReturnType<typeof MusicCreateReviewStatus.parse>['state'];
type Next = { command: string | null; why: string };
export const BEST_OF_RULE = 'merged final_review score per round = sum over the eight dimensions of the lower of the two reviewers; highest wins, a tie goes to the later round; original scores and objections are retained';

interface Ctx {
  target: Target; repo: string; arg: string; defaults: ReturnType<typeof loadDefaults>;
  warnings: string[]; problems: string[]; extra: Record<string, unknown>;
}
const cmd = (ctx: Ctx, sub: string, rest = '') => `acp music-create ${sub} --run-root ${ctx.arg}${ctx.target.revision !== null ? ` --revision ${ctx.target.revision}` : ''}${rest ? ' ' + rest : ''}`;
const step = (ctx: Ctx, sub: string, rest: string, why: string): Next => ({ command: cmd(ctx, sub, rest), why });
const readText = (path: string): string | undefined => { try { return readFileSync(path, 'utf8'); } catch { return undefined; } };

function finish(ctx: Ctx, state: State, next: Next | null, extra: Record<string, unknown> = {}) {
  const { target, repo } = ctx;
  return MusicCreateReviewStatus.parse({
    schema: 'music-create-review-status-v1', ok: true, state, layout: state === 'foreign' ? 'foreign' : 'make-song', run_root: rel(target.runRoot, repo), creative_dir: rel(target.creative, repo),
    revision: target.revision, next, warnings: [...new Set(ctx.warnings)], problems: [...new Set(ctx.problems)], ...ctx.extra, ...extra,
  });
}

/** Every completed round keeps its original dossier and reviewer bytes in the history directory. */
function roundScores(ctx: Ctx, labels: LabelInfo[], agents: string[]) {
  const out: Array<{ round: number; label: string; total: number; merged: Record<string, number>; dossier: { path: string; sha256: string }; final_reviews: Array<{ agent_id: string; path: string; sha256: string }>; approvals: Array<{ agent_id: string; path: string; sha256: string }> }> = [];
  if (agents.length !== 2) return out;
  for (const round of reviewRounds(labels)) {
    const responded = latestResponded(labels.filter(l => l.round === round))!.label;
    const dir = historyDir(ctx.target, responded), dossierPath = join(dir, 'creative__creative-dossier.unfrozen.json');
    const dossier = tryReadJson(dossierPath);
    if (!dossier || typeof dossier.generation_input?.lyrics !== 'string') continue;
    const scores: Array<Record<string, number>> = [];
    const final_reviews: Array<{ agent_id: string; path: string; sha256: string }> = [], approvals: typeof final_reviews = [];
    const proof = (agent_id: string, path: string, digest: string) => ({ agent_id, path: rel(path, ctx.target.creative), sha256: digest });
    for (const agent of agents) {
      const rec = readStageReceipt(ctx.target, agent, 'final_review', dir);
      if (rec.state !== 'ok') continue;
      const check = checkFinalReview(rec.data, dossier, sha256(dossier.generation_input.lyrics), agent);
      if (check.stale || check.errors.length || !check.scores || !rec.data.reviewed_lyrics_sha256) continue;
      scores.push(check.scores); final_reviews.push(proof(agent, rec.path, rec.sha!));
      const approval = readStageReceipt(ctx.target, agent, 'approval', dir);
      if (approval.state === 'ok') approvals.push(proof(agent, approval.path, approval.sha!));
    }
    if (scores.length !== 2) continue;
    const { merged, total } = mergeScores(scores[0]!, scores[1]!);
    out.push({ round, label: responded, total, merged, dossier: { path: rel(dossierPath, ctx.target.creative), sha256: sha256File(dossierPath) }, final_reviews, approvals });
  }
  return out;
}
/** Highest merged total; a tie goes to the later round. */
export const pickBest = <T extends { round: number; total: number; merged?: Record<string, number> }>(rows: T[]): T | undefined => {
  return [...rows].sort((a, b) => b.total - a.total || b.round - a.round)[0];
};

export function runReviewStatus(flags: Flags, deps?: MusicCreateDeps) {
  const repo = repoOf(deps), arg = flagString(flags, 'run-root') ?? '<R>';
  const target = resolveTarget(flags, deps), defaults = loadDefaults(repo);
  const ctx: Ctx = { target, repo, arg, defaults, warnings: [], problems: [], extra: {} };
  const listing = listLabels(target);
  if (listing.unrecognized.length) ctx.extra.unrecognized_files = listing.unrecognized;

  // ---- not a make-song layout: report only ----------------------------------------------------------------------------------------------------------
  if (!existsSync(join(target.rootCreative, 'design.json'))) {
    ctx.warnings.push('no_design_json: 这个 run_root 不是 acp music-create / make-song 建立的布局，只报告，不推进');
    const foreign = tryReadJson(join(target.runRoot, 'auto-state.json'));
    if (foreign?.phase) ctx.extra.auto_phase = foreign.phase;
    return finish(ctx, 'foreign', null);
  }
  const design = readJson(join(target.rootCreative, 'design.json'));
  const hostAgent = policyOf(design, repo).hostAgent || listing.labels.some(row => existsSync(join(target.creative, 'host', `${row.label}-author.json`)));
  ctx.extra.title = isIdea(design) ? ideaTitleOf(target, design) : design.title;
  if (isIdea(design)) ctx.extra.mode = 'idea';
  const auto = tryReadJson(join(target.runRoot, 'auto-state.json'));
  if (auto?.phase) ctx.extra.auto_phase = auto.phase;

  const frozenPath = join(target.creative, 'creative-dossier.json'), unfrozenPath = join(target.creative, 'creative-dossier.unfrozen.json');
  const revise = target.revision !== null, kind: Kind = revise ? 'revise' : 'final';
  const draftLabels = revise ? [] : labelsOf(listing, 'draft'), kindLabels = labelsOf(listing, kind), all = [...draftLabels, ...kindLabels];
  // e.g. response_edited_after_omp (a reply changed by hand after OMP wrote it): reported whatever the state is.
  for (const l of all) ctx.warnings.push(...l.warnings);
  if (existsSync(frozenPath) && autoReferencedPaths(target.runRoot).has(pathKey(frozenPath))) {
    const next: Next = auto?.phase === 'revision_needed' ? step(ctx, 'revise-init', '', '本版已渲染且听审要求返修：开新的返修版本')
      : auto?.phase === 'user_rejected' ? step(ctx, 'revise-init', '--user-notes', '用户在页面不认可：带备注开返修版本')
      : { command: null, why: '这份创作已由已删除的旧 T8 路线渲染过（2026-11-07 删除），原任务只保留查看；新候选用 acp music-workspace bindings 和 run' };
    return finish(ctx, 'rendered', next);
  }

  const busy = all.find(l => l.state === 'in_progress');
  if (busy) return finish(ctx, 'omp_in_progress', { command: null, why: `${busy.label} 的 OMP 正在运行（锁文件对应的进程还活着）；看 stderr 的进度行，等它结束或停滞报警` }, { label: busy.label });
  for (const l of all) {
    if (l.state === 'unknown') {
      return finish(ctx, 'omp_unknown', step(ctx, 'omp', `--label ${l.label} --recover`, `${l.label} 的 OMP 缺少终态证据；只恢复原回执，不改为失败或换label重试`), { label: l.label });
    }
  }

  /** The newest label of a kind when it is not a reply yet: the command that moves it on. null when the newest label responded. */
  const pending = (k: Kind): ReturnType<typeof finish> | null => {
    const ls = labelsOf(listing, k), active = ls[ls.length - 1];
    const needs: State = k === 'draft' ? 'needs_draft' : k === 'final' ? 'needs_final' : 'needs_revise';
    if (hostAgent && (!active || active.state !== 'responded')) return finish(ctx, needs, step(ctx, 'author', `--label ${k === 'draft' ? 'final' : k} --project ${design.runtime_project_id ?? '<project_id>'} --agent-id <当前Agent> --input-file <完整创作稿.json>`, '由当前Agent直接创作或修改，按host-song-final-v1提交完整稿件；不调用OMP'));
    if (!active) return finish(ctx, needs, step(ctx, 'prompt', `--kind ${k}${k === 'final' ? ' --agents <A>,<B>' : ''}`, `还没有 ${k} 的 OMP 提示`));
    if (active.state === 'prompt_only') return finish(ctx, needs, step(ctx, 'omp', `--label ${active.label}`, `${active.label} 的提示已写好，还没有调用 OMP`), { label: active.label });
    if (active.state !== 'failed') return null;
    const next = nextLabels(listing, k, target, defaults), failed = ls.filter(l => l.round === active.round && l.state === 'failed').length;
    ctx.extra.next_labels = next;
    if (failed > 2) ctx.warnings.push(`omp_attempts_over_recommended:${active.label}（本轮已失败 ${failed} 次，建议不超过 2 次）`);
    const hint = active.recoverable ? `；事件流是完整的，可先 omp --label ${active.label} --recover` : '';
    return finish(ctx, 'omp_failed', next.retry
      ? step(ctx, 'omp', `--label ${next.retry}`, `${active.label} 失败（${active.reason ?? 'unknown'}），技术失败不占评审轮次；这是本轮第 ${failed + 1} 次尝试${hint}`)
      : { command: cmd(ctx, 'omp', `--label ${active.label} --recover`), why: `${active.label} 失败（${active.reason}），本轮 OMP 尝试已用满 ${defaults.omp.max_attempts_per_round} 次：检查 OMP 与已配置的评审网关${hint}` }, { label: active.label });
  };

  // ---- reviewers --------------------------------------------------------------------------------------------------------------------------------------
  const agents = agentsOf(flagString(flags, 'agents') ? { agents: flagString(flags, 'agents')! } : {}, target);
  ctx.extra.agents = agents;
  const firstTwo = (): ReturnType<typeof finish> | null => {
    const ind = agents.map(agent => ({ agent, rec: readStageReceipt(target, agent, 'independent_proposal') }));
    for (const r of ind) if (r.rec.state === 'invalid') ctx.problems.push(...r.rec.problems);
    if (agents.length < 2 || ind.some(r => r.rec.state !== 'ok')) {
      return finish(ctx, 'awaiting_independent', { command: null, why: '两位评审各自独立审阅，互不看对方，写 consensus/<id>-independent_proposal.json（主会话不代写）' },
        { awaiting_agents: agents.length < 2 ? [] : ind.filter(r => r.rec.state !== 'ok').map(r => r.agent) });
    }
    const cross = agents.map(agent => ({ agent, rec: readStageReceipt(target, agent, 'cross_review') }));
    for (const r of cross) {
      if (r.rec.state === 'invalid') ctx.problems.push(...r.rec.problems);
      if (r.rec.state !== 'ok') continue;
      const peer = agents.find(a => a !== r.agent)!, peerInd = ind.find(x => x.agent === peer)!;
      if (!(r.rec.data.reviewed_agents as string[]).includes(peer)) { ctx.problems.push(`${r.agent}: cross_review 没有评审对方（${peer}）`); r.rec.state = 'invalid'; continue; }
      if (r.rec.mtimeMs !== undefined && peerInd.rec.mtimeMs !== undefined && r.rec.mtimeMs < peerInd.rec.mtimeMs) ctx.warnings.push(`cross_review_before_peer_independent:${r.agent}`);
    }
    if (cross.some(r => r.rec.state !== 'ok')) {
      return finish(ctx, 'awaiting_cross', { command: null, why: '两位都写完独立审阅后，通知各自读对方的文件，写 consensus/<id>-cross_review.json' }, { awaiting_agents: cross.filter(r => r.rec.state !== 'ok').map(r => r.agent) });
    }
    return null;
  };

  // First version, before the lead's final: draft -> independent -> cross -> final prompt.
  if (!hostAgent && !revise && !kindLabels.length) {
    const draft = pending('draft');
    if (draft) return draft;
    const reviewing = firstTwo();
    if (reviewing) return reviewing;
    return finish(ctx, 'needs_final', step(ctx, 'prompt', `--kind final --agents ${agents.join(',')}`, '草稿已评完：让主创按两位评审的意见写定稿'));
  }

  const best = existsSync(bestOfPath(target, kind)) ? tryReadJson(bestOfPath(target, kind)) : undefined;
  if (!best) { const p = pending(kind); if (p) return p; }

  // ---- dossier -----------------------------------------------------------------------------------------------------------------------------------------
  const active = kindLabels[kindLabels.length - 1]!;
  const current = best?.selected?.label ? kindLabels.find(l => l.label === best.selected.label) : latestResponded(kindLabels.filter(l => l.round === active.round));
  if (!current || current.state !== 'responded') return finish(ctx, 'needs_dossier', step(ctx, 'dossier', `--label ${active.label}`, '没有可用回复'));
  const dossierCmd = step(ctx, 'dossier', `--label ${current.label}`, `用 ${current.label} 的回复生成（或刷新）未冻结档案`);
  const unfrozen = existsSync(unfrozenPath) ? tryReadJson(unfrozenPath) : undefined;
  if (!unfrozen) return finish(ctx, 'needs_dossier', dossierCmd);
  const ref = creativeWriterResponseRef(unfrozen);
  if (!ref || basename(String(ref.path)) !== `${current.label}-response.json` || ref.sha256 !== sha256File(ompPaths(target, current.label).response)) {
    ctx.problems.push('unfrozen 档案不是由当前回复生成的'); return finish(ctx, 'needs_dossier', dossierCmd);
  }
  const lyricsFile = join(target.creative, 'lyrics.txt'), styleFile = join(target.creative, 'style.txt');
  if (readText(lyricsFile) !== unfrozen.generation_input?.lyrics || readText(styleFile) !== unfrozen.generation_input?.style) {
    ctx.problems.push('lyrics.txt / style.txt 与未冻结档案不一致'); return finish(ctx, 'needs_dossier', dossierCmd);
  }
  const title = String(unfrozen.title), intent = unfrozen.production_intent?.platform_intent, digest = creativeBriefSha256(title, intent), lyricsSha = sha256File(lyricsFile);
  ctx.extra.brief_sha256 = digest; ctx.extra.lyrics_sha256 = lyricsSha; ctx.extra.dossier_label = current.label;
  if (best) ctx.extra.best_of = { label: best.selected.label, round: best.selected.round, total: best.selected.total };
  if (revise || hostAgent) { const reviewing = firstTwo(); if (reviewing) return reviewing; }

  // ---- final_review and approval of THIS dossier ----------------------------------------------------------------------------------------------
  const waived = !!best && bestOfActive(target, kind, unfrozen, agents);
  if (best && !waived) return finish(ctx, 'rework_required', { command: null, why: 'best_of 的三轮原始证据不完整、已改变或排名不符；保留原回执核对，不改分绕过' });
  const reviewDir = waived ? bestOfReceiptDir(target, kind, unfrozen, lyricsSha, agents, best) : target.consensus;
  if (waived && reviewDir !== target.consensus) ctx.warnings.push('best_of_receipts_from_history');
  const awaitFinal: string[] = [], blockedBy: string[] = [], finals: Record<string, any> = {};
  for (const agent of agents) {
    const rec = readStageReceipt(target, agent, 'final_review', reviewDir);
    if (rec.state !== 'ok') { awaitFinal.push(agent); if (rec.state === 'invalid') ctx.problems.push(...rec.problems); continue; }
    const check = checkFinalReview(rec.data, unfrozen, lyricsSha, agent);
    ctx.warnings.push(...check.warnings);
    if (check.stale) { awaitFinal.push(agent); ctx.problems.push(`${agent}: final_review 针对的是另一版歌词（reviewed_lyrics_sha256 不是当前值）`); continue; }
    if (check.errors.length) { awaitFinal.push(agent); ctx.problems.push(...check.errors); continue; }
    finals[agent] = rec.data;
    if (check.blocking.length) { if (waived) ctx.warnings.push(`best_of_blocking_waived:${agent}`); else blockedBy.push(agent); }
  }
  const roundNo = current.round, nextRound = nextLabels(listing, kind, target, defaults), done = reviewRounds(kindLabels).length;
  ctx.extra.round = roundNo; ctx.extra.review_rounds = done; ctx.extra.next_labels = nextRound;
  const wantFinal: Next = { command: null, why: `两位评审按 reviewer-brief 写 consensus/<id>-final_review.json：8 维、evidence 指向当前 creative-dossier.unfrozen.json、reviewed_lyrics_sha256=${lyricsSha}、reviewed_generation_sha256=${sha256(canonicalCreativeJson(unfrozen.generation_input))}；每轮写明 round_label=${current.label}` };
  if (awaitFinal.length || agents.length !== 2) return finish(ctx, 'awaiting_final_review', wantFinal, { awaiting_agents: awaitFinal.length ? awaitFinal : agents });

  const merged = mergeReview(finals, [agents[0]!, agents[1]!]), mergedBad = merged.filter(r => r.score === null || r.score === 1).map(r => `${r.dimension}=${r.score}`);
  const gaps = areaGaps(merged);
  if (gaps.length) ctx.problems.push(`合并后 ${gaps.join('、')} 的 evidence 仍没有指到要求的设计区域`);
  if (mergedBad.length) ctx.problems.push(`合并后评分出现 1 分或缺分：${mergedBad.join('、')}`);
  if (waived && mergedBad.length) ctx.warnings.push('best_of_original_low_scores_retained');
  if (gaps.length && !blockedBy.length && !mergedBad.length) return finish(ctx, 'awaiting_final_review', wantFinal, { awaiting_agents: agents });

  const awaitApproval: string[] = [], objecting: string[] = [];
  // best_of: the flow does not wait for approvals (user rule 2026-10-23); consensus records the missing or disagreeing ones as unresolved objections.
  if (!blockedBy.length && !mergedBad.length && !waived) {
    for (const agent of agents) {
      const rec = readStageReceipt(target, agent, 'approval');
      if (rec.state !== 'ok') { awaitApproval.push(agent); if (rec.state === 'invalid') ctx.problems.push(...rec.problems); continue; }
      const check = checkApproval(rec.data, title, digest, lyricsSha, false, agent);
      if (rec.data.approved_lyrics_sha256 === undefined) ctx.warnings.push(`approval_unbound_lyrics:${agent}`);
      if (check.stale) { awaitApproval.push(agent); ctx.problems.push(...check.problems); continue; }
      if (!check.agree) { objecting.push(agent); ctx.problems.push(...check.problems); }
    }
  }
  if (!waived && (blockedBy.length || mergedBad.length || objecting.length)) {
    const why = blockedBy.length ? `评审 ${blockedBy.join('、')} 的 final_review 仍有阻断项` : mergedBad.length ? `合并评分出现 1 分或缺分（${mergedBad.join('、')}）` : `评审 ${objecting.join('、')} 没有同意`;
    if (done >= defaults.review.max_rounds_per_kind) {
      archiveRound(target, current.label, false);
      const rows = roundScores(ctx, kindLabels, agents), picked = pickBest(rows);
      if (!picked || rows.length !== 3 || rows.some((row, index) => row.round !== index + 1)) {
        ctx.problems.push('三轮须各有两位评审对对应档案的完整有效 final_review，不能用缺失的轮次自动取最佳');
        return finish(ctx, 'rework_required', { command: null, why: `${why}；无法自动取最佳，请用户决定` });
      }
      const path = bestOfPath(target, kind);
      if (!existsSync(path)) {
        writeJsonAtomic(path, { schema: 'music-create-best-of-v1', kind, selected: { round: picked.round, label: picked.label, total: picked.total, merged: picked.merged },
          rounds: rows, rule: BEST_OF_RULE, decided_at: localIsoSeconds(nowOf(deps)) });
      }
      const chosen = readJson(path);
      ctx.extra.best_of = { label: chosen.selected.label, round: chosen.selected.round, total: chosen.selected.total, rounds: rows.map(r => [r.round, r.total]) };
      return finish(ctx, 'best_of_selected', step(ctx, 'dossier', `--label ${chosen.selected.label}`, `${why}；${defaults.review.max_rounds_per_kind} 轮用满，按合并分自动取最佳：第 ${chosen.selected.round} 轮（${chosen.selected.label}，合计 ${chosen.selected.total}）。`
        + '流程自动继续：重建这一版档案后直接 consensus（用该轮已有的 final_review，不再等 approval；阻断项和未同意的 approval 原样记入共识回执，consensus_basis=best_of）'));
    }
    return finish(ctx, 'rework_required', step(ctx, hostAgent ? 'author' : 'prompt', hostAgent
      ? `--label ${nextRound.new_round ?? roundLabel(kind, done + 1)} --project ${design.runtime_project_id ?? '<project_id>'} --agent-id <当前Agent> --input-file <修改稿.json>`
      : `--kind ${kind} --agents ${agents.join(',')} --label ${nextRound.new_round ?? roundLabel(kind, done + 1)} --note <分歧说明.md>`,
      `${why}。把两人的 final_review 阻断项写进 note 交主创；已用 ${done}/${defaults.review.max_rounds_per_kind} 轮，满 ${defaults.review.max_rounds_per_kind} 轮后自动取最佳`));
  }
  if (awaitApproval.length) {
    return finish(ctx, 'awaiting_approval', { command: null, why: `没有阻断项：两位评审写 consensus/<id>-approval.json，approved_briefs 含 brief_sha256=${digest}，approved_lyrics_sha256=${lyricsSha}` }, { awaiting_agents: awaitApproval });
  }

  // ---- consensus, freeze, preflight, auto --------------------------------------------------------------------------------------------------------
  const embeds = currentEmbeds(target, digest, lyricsSha);
  const embedded = embeds.consensus !== null && embeds.review !== null && creativeConsensusProblems(unfrozen, title, unfrozenPath).length === 0
    && Array.isArray(unfrozen.review) && unfrozen.review.length === 8 && deepEqual(unfrozen.review, embeds.review);
  if (!embedded) {
    ctx.warnings.push(...embeds.skipped.map(s => `consensus_not_embedded:${s}`));
    return finish(ctx, 'ready_for_consensus', step(ctx, 'consensus', `--agents ${agents.join(',')}`, waived
      ? '自动取最佳的这一版：不再等 approval。校验两位的 final_review、合并评分，把阻断项和未同意的 approval 原样记入共识回执（consensus_basis=best_of）并重建档案'
      : '两位评审都同意：校验回执、合并评分、写共识回执并重建档案'));
  }
  ctx.extra.consensus_basis = embeds.consensus?.consensus_basis ?? 'agreed';
  const frozen = existsSync(frozenPath) ? tryReadJson(frozenPath) : undefined;
  const stripPlan = (d: any) => { const { dimension_plan: _plan, ...rest } = d ?? {}; return rest; };
  if (!frozen?.dimension_plan || !deepEqual(stripPlan(frozen), unfrozen)) return finish(ctx, 'needs_freeze', step(ctx, 'freeze', '', '共识已就绪：由未冻结档案生成 43 维计划并校验后冻结，并向 Runtime 登记歌曲和创作冻结'));
  // Frozen on disk, but the Runtime has not been told (or was told about other files): freeze again, it is idempotent.
  const registration = currentRegistration(target);
  if (!registration) return finish(ctx, 'needs_freeze', step(ctx, 'freeze', '', '冻结档案已写好，但还没有向 Runtime 登记（或登记之后文件变了）：重跑 freeze，幂等'));
  ctx.extra.song_id = registration.song_id; ctx.extra.project_id = registration.project_id; ctx.extra.freeze_sha256 = registration.freeze_sha256;
  const pre = tryReadJson(join(target.creative, 'preflight.result.json'));
  if (!pre || pre.passed !== true || pre.bound?.dossier_sha256 !== sha256File(frozenPath) || pre.bound?.style_sha256 !== sha256File(styleFile) || pre.bound?.lyrics_sha256 !== lyricsSha) {
    return finish(ctx, 'needs_preflight', step(ctx, 'preflight', '', '冻结档案还没有对应的通过结果：运行共享创作预检'));
  }
  return finish(ctx, 'ready_for_auto', { command: `acp ${autoArgs(registration)}`, why: '创作冻结已登记且预检已通过：auto 按冻结的歌词和风格渲染、本机发音检查、后期，然后交用户在歌曲页面试听' });
}
export type { Stage };
