/** `acp music-create consensus`: checks the four reviewer receipts of both reviewers against the CURRENT brief and lyrics, merges the eight dimensions
 * (lower of the two) into review.json, writes the consensus receipt and rebuilds the unfrozen dossier with both embedded. The receipts themselves are
 * written only by the reviewers; this command never writes one.
 * Two bases (receipt.consensus_basis): 'agreed' (both approvals agree, nothing blocking) and 'best_of' (review-status wrote best_of.json after the third
 * blocked round and this dossier is that round: approvals are optional, blocking items and every approval that is missing or does not agree are recorded
 * verbatim on the receipt; the original 1 scores are retained, while missing dimensions and stale or malformed receipts are refused). */
import { existsSync, readFileSync } from 'node:fs';
import { basename, join, relative, sep } from 'node:path';
import { MUSIC_CREATE_STAGES, validateBestOfSelection, creativeWriterResponseRef } from '@acp/contract/music';

import { bestOfObjections, creativeBriefSha256, creativeConsensusProblems } from './creative-consensus.ts';
import { REVIEW_MERGE_RULE, buildDossier, mergeReview } from './create-dossier.ts';
import {
  type Kind, type Stage, type Target, agentsOf, areaGaps, bestOfPath, checkApproval, checkFinalReview, historyDir, readStageReceipt, resolveTarget,
} from './create-core.ts';
import { type Flags, type MusicCreateDeps, readJson, refuse, rel, repoOf, sha256, sha256File, writeJsonAtomic } from './create-util.ts';

/** True when the dossier was built from the round that best_of.json picked: its blocking items are accepted (user rule 2026-10-23: 3 rounds, then best-of). */
export function bestOfActive(target: Target, kind: 'final' | 'revise', dossier: any, agents: string[]): boolean {
  const path = bestOfPath(target, kind);
  if (!existsSync(path)) return false;
  try {
    const best = readJson(path), ref = String(creativeWriterResponseRef(dossier)?.path ?? '');
    if (typeof best?.selected?.label !== 'string' || basename(ref) !== `${best.selected.label}-response.json`) return false;
    validateBestOfSelection(best, dossier, agents, {
      brief_sha256: creativeBriefSha256(String(dossier.title), dossier.production_intent?.platform_intent), lyrics_sha256: sha256(dossier.generation_input.lyrics), hashText: sha256,
      load: evidence => { const path = join(target.creative, evidence.path); if (sha256File(path) !== evidence.sha256) throw Error('round evidence changed'); return readJson(path); },
    });
    return true;
  } catch { return false; }
}

/** A best-of selection always uses the frozen round's original scores, never later edits to the live receipts. */
export function bestOfReceiptDir(target: Target, _kind: Kind, _unfrozen: any, _lyricsSha: string, _agents: string[], best: any): string {
  return historyDir(target, String(best?.selected?.label ?? ''));
}
const relFromCreative = (target: Target, path: string): string => relative(target.creative, path).split(sep).join('/');

const AWAITING = { independent_proposal: 'awaiting_independent', cross_review: 'awaiting_cross', final_review: 'awaiting_final_review', approval: 'awaiting_approval' } as const;

export function runConsensus(flags: Flags, deps?: MusicCreateDeps) {
  const target = resolveTarget(flags, deps), repo = repoOf(deps), unfrozenPath = join(target.creative, 'creative-dossier.unfrozen.json'), lyricsPath = join(target.creative, 'lyrics.txt');
  if (!existsSync(unfrozenPath) || !existsSync(lyricsPath)) return refuse(`${rel(target.creative, repo)} 还没有未冻结档案或 lyrics.txt`, '先运行 acp music-create dossier --label <定稿label>');
  const unfrozen = readJson(unfrozenPath), title = String(unfrozen.title), intent = unfrozen.production_intent?.platform_intent;
  if (!intent) return refuse('未冻结档案缺 production_intent.platform_intent', '重新运行 dossier');
  const agents = agentsOf(flags, target);
  if (agents.length !== 2) return refuse(`需要恰好两位评审，目前找到 ${agents.length} 位`, '用 --agents A,B 指定');
  const digest = creativeBriefSha256(title, intent), lyricsSha = sha256File(lyricsPath), kind = target.revision === null ? 'final' : 'revise';
  const sourceLabel = basename(String(creativeWriterResponseRef(unfrozen)?.path ?? '')).replace(/-response\.json$/, '');
  if (unfrozen.generation_input?.lyrics !== readFileSync(lyricsPath, 'utf8')) return refuse('lyrics.txt 与未冻结档案的 generation_input.lyrics 不一致', '重新运行 dossier');
  const waived = bestOfActive(target, kind, unfrozen, agents), warnings: string[] = [];
  if (existsSync(bestOfPath(target, kind)) && !waived) return refuse('最佳轮次的三轮原始证据不完整、已改变或排名不符', '保留原始评审回执与三轮档案；不能补分或自报best_of绕过评审');
  const reviewDir = waived ? bestOfReceiptDir(target, kind, unfrozen, lyricsSha, agents, readJson(bestOfPath(target, kind))) : target.consensus;
  if (waived && reviewDir !== target.consensus) warnings.push(`best_of_receipts_from_history:${relFromCreative(target, reviewDir)}`);
  const refs: Record<string, { path: string; sha256: string }> = {};
  const awaiting = (stage: Stage, who: string[], reason: string) => ({
    schema: 'music-create-consensus-result-v1' as const, ok: false as const, state: AWAITING[stage],
    reason, awaiting_agents: who, brief_sha256: digest, lyrics_sha256: lyricsSha,
  });

  const approvals: Record<string, any | undefined> = {};
  for (const stage of MUSIC_CREATE_STAGES) {
    const missing: string[] = [];
    if (stage === 'approval' && waived) {
      // best_of: an approval that is current is kept (and may agree); a missing, stale or disagreeing one is an objection on the receipt, not a wait.
      for (const agent of agents) {
        const rec = readStageReceipt(target, agent, 'approval', reviewDir);
        if (rec.state === 'invalid') return refuse(rec.problems.join('；'), `评审回执只能由评审本人写：让 ${agent} 重写 ${rel(rec.path, repo)}`);
        if (rec.state === 'missing') continue;
        const check = checkApproval(rec.data, title, digest, lyricsSha, true, agent);
        if (check.stale) { warnings.push(`best_of_approval_stale_ignored:${agent}`); continue; }
        refs[`${agent}/approval`] = { path: relFromCreative(target, rec.path), sha256: rec.sha! };
        approvals[agent] = rec.data;
      }
      continue;
    }
    for (const agent of agents) {
      const rec = readStageReceipt(target, agent, stage, stage === 'final_review' ? reviewDir : target.consensus);
      if (rec.state === 'missing') { missing.push(agent); continue; }
      if (rec.state === 'invalid') return refuse(rec.problems.join('；'), `评审回执只能由评审本人写：让 ${agent} 重写 ${rel(rec.path, repo)}`);
      refs[`${agent}/${stage}`] = { path: relFromCreative(target, rec.path), sha256: rec.sha! };
      const peer = agents.find(a => a !== agent)!;
      if (stage === 'cross_review' && !(rec.data.reviewed_agents as string[]).some(x => x === peer)) return refuse(`${rel(rec.path, repo)} 没有评审对方（${peer}）`, '交叉评审必须读对方的独立审阅');
      if (stage === 'final_review') {
        const check = checkFinalReview(rec.data, unfrozen, lyricsSha, agent);
        if (check.stale) { missing.push(agent); continue; }
        if (check.errors.length) return refuse(check.errors.slice(0, 4).join('；'), '让评审改正自己的 final_review（evidence 的 pointer 指向当前 creative-dossier.unfrozen.json，quote 须为原文子串）');
        if (check.blocking.length && !waived) return refuse(`评审 ${agent} 的定稿复核仍有阻断项：${JSON.stringify(check.blocking).slice(0, 400)}`, '用 acp music-create review-status 看下一步：返工新一轮，或满 3 轮后自动取最佳');
        if (check.blocking.length) warnings.push(`best_of_blocking_waived:${agent}`);
        warnings.push(...check.warnings);
      }
      if (stage === 'approval') {
        const check = checkApproval(rec.data, title, digest, lyricsSha, true, agent);
        if (check.stale) { missing.push(agent); continue; }
        if (!check.agree) return refuse(check.problems.join('；'), '评审没有同意：按 review-status 的 next 走返工，不能代签');
      }
    }
    if (missing.length) return awaiting(stage, missing, `缺少或已过期：${missing.join('、')} 的 ${stage}（歌词或 Brief 变化后须重写）`);
  }

  const finals: Record<string, any> = {};
  for (const a of agents) finals[a] = readStageReceipt(target, a, 'final_review', reviewDir).data;
  const review = mergeReview(finals, [agents[0]!, agents[1]!]);
  const bad = review.filter(r => r.score === null || r.score === 1).map(r => `${r.dimension}=${r.score}`);
  if (review.some(r => r.score === null) || !waived && bad.length) return refuse(`合并后的评分出现 1 分或缺分：${bad.join('、')}`, '未满三轮时1分须返修；缺维度不能自动取最佳');
  const gaps = areaGaps(review);
  if (gaps.length) return refuse(`合并后 ${gaps.join('、')} 的 evidence 仍没有指到要求的设计区域`, 'prosody 指向 /design/rhyme 与 /design/word_tones；motif 指向 /design/singability 与 /design/melody；harmony 指向 /design/melody/tonal_plan；arrangement 指向 /design/harmonic_instruments');
  const sources = agents.map(a => refs[`${a}/final_review`]!.path);
  writeJsonAtomic(join(target.creative, 'review.json'), { review, merge_rule: REVIEW_MERGE_RULE, sources, brief_sha256: digest, lyrics_sha256: lyricsSha });
  // Both approvals current, agreeing and nothing blocking: a plain agreement, even in a best_of round. Anything else in a best_of round is the best_of basis.
  const clean = !review.some(r => r.score === 1) && agents.every(a => approvals[a] !== undefined && checkApproval(approvals[a], title, digest, lyricsSha, true, a).agree && !(Array.isArray(finals[a].blocking) && finals[a].blocking.length));
  const basis: 'agreed' | 'best_of' = waived && !clean ? 'best_of' : 'agreed';
  const participants = agents.map(a => ({ agent_id: a, independent_proposal: refs[`${a}/independent_proposal`], cross_review: refs[`${a}/cross_review`], ...(refs[`${a}/approval`] ? { approval: refs[`${a}/approval`] } : {}) }));
  const bestFile = bestOfPath(target, kind);
  const receipt: Record<string, unknown> = {
    schema: 'music-creative-consensus-v1', status: 'agreed', consensus_basis: basis, brief_sha256: digest, participants,
    lyrics_sha256: lyricsSha, final_reviews: agents.map(a => ({ agent_id: a, ...refs[`${a}/final_review`] })),
  };
  let objections: Array<Record<string, unknown>> = [];
  if (basis === 'best_of') {
    const best = readJson(bestFile);
    objections = bestOfObjections(agents, finals, approvals);
    receipt.best_of = { path: basename(bestFile), sha256: sha256File(bestFile), selected_label: best.selected.label, selected_round: best.selected.round, total: best.selected.total };
    receipt.unresolved_objections = objections;
    warnings.push(`consensus_basis_best_of:${objections.length} 条未解决意见已原样记入共识回执`);
  }
  const receiptPath = join(target.consensus, 'creative_consensus.json');
  writeJsonAtomic(receiptPath, receipt);

  // Rebuild the unfrozen dossier so review and receipt are embedded, then prove the gate auto applies would accept it.
  const built = buildDossier(target, sourceLabel, deps);
  const problems = creativeConsensusProblems(built.dossier, title, built.path);
  if (problems.length || !built.embedded.consensus || !built.embedded.review) {
    return refuse(`共识已写入但重建的档案没有通过共识闸门：${[...problems, ...built.embedded.skipped].join('；')}`, '核对评审回执与 lyrics.txt；必要时重新运行 dossier');
  }
  return {
    schema: 'music-create-consensus-result-v1' as const, ok: true as const, state: 'consensus_written' as const,
    review: review.map(r => [r.dimension, r.score] as [string, number | null]), brief_sha256: digest, lyrics_sha256: lyricsSha, receipt: rel(receiptPath, repo),
    consensus_basis: basis, ...(basis === 'best_of' ? { unresolved_objections: objections.length } : {}), dossier: rel(built.path, repo), ...(warnings.length ? { warnings: [...new Set([...warnings, ...built.warnings])] } : built.warnings.length ? { warnings: built.warnings } : {}),
  };
}
