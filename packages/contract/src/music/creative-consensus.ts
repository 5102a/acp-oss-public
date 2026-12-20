/** Pure evidence checks shared by the CLI file reader and the Runtime CAS reader. */
import { MusicCreativeConsensusReceipt, MusicCreativeReviewerReceipt } from './music-create.ts';
export const creativeWriterResponseRef = (dossier: any) => dossier?.source_records?.host_agent_response ?? dossier?.source_records?.omp_response;
function canonical(value: any): any {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])]));
  return value;
}
const DIMS = ['theme', 'title', 'lyric', 'development', 'prosody', 'motif', 'harmony', 'arrangement'];
const equal = (left: unknown, right: unknown) => JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
const text = (value: unknown): string => value == null ? '' : String(value);
function hasOpinion(value: unknown): boolean {
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.some(hasOpinion);
  return value !== null && typeof value === 'object' && Object.entries(value).some(([key, item]) => !['line_id', 'quote'].includes(key) && hasOpinion(item));
}

/** The original review text and evidence are retained; only the score uses the lower of the two. */
export function mergeCreativeReviews(finals: Record<string, any>, agents: [string, string]): any[] {
  const [a, b] = agents, byDim = (agent: string) => Object.fromEntries((finals[agent].review as any[]).map(row => [row.dimension, row]));
  const fa = byDim(a), fb = byDim(b);
  return DIMS.map(dimension => {
    const sa = fa[dimension].score ?? null, sb = fb[dimension].score ?? null, score = sa === null || sb === null ? null : Math.min(sa, sb);
    return { dimension, score, reason: `评审A（${a}，${sa}分）：${text(fa[dimension].reason)} 评审B（${b}，${sb}分）：${text(fb[dimension].reason)}`,
      evidence: [...(fa[dimension].evidence ?? []), ...(fb[dimension].evidence ?? [])],
      ...(score === 1 || score === 2 ? { residual: ([['A', fa, sa], ['B', fb, sb]] as const).filter(([, , s]) => s === 1 || s === 2)
        .map(([name, rows]) => `评审${name}原话：${text(rows[dimension].reason)}`).join('；') } : {}) };
  });
}

function finalReviewValid(evidence: any, dossier: any, lyrics: string, generation: string | undefined, roundLabel: string | undefined): boolean {
  if (!MusicCreativeReviewerReceipt.safeParse(evidence).success || evidence.stage !== 'final_review' || evidence.reviewed_lyrics_sha256 !== lyrics
    || generation !== undefined && evidence.reviewed_generation_sha256 !== generation || !roundLabel || evidence.round_label !== roundLabel) return false;
  const rows: any[] = evidence.review;
  if (rows.length !== 8 || new Set(rows.map(row => row.dimension)).size !== 8 || rows.some(row => !DIMS.includes(row.dimension) || !row.reason.trim() || !row.evidence.length)) return false;
  return rows.every(row => row.evidence.every((entry: any) => {
    if (!entry.pointer.startsWith('/') || entry.pointer.startsWith('/review') || !entry.quote) return false;
    let value = dossier;
    for (const raw of entry.pointer.slice(1).split('/')) value = value?.[raw.replaceAll('~1', '/').replaceAll('~0', '~')];
    return typeof value === 'string' && value.includes(entry.quote);
  }));
}

/** Recompute all three complete rounds from the original receipts, never from a self-reported total. */
export function validateBestOfSelection(best: any, dossier: any, ids: string[], reader: CreativeConsensusReader): void {
  if (ids.length !== 2 || new Set(ids).size !== 2 || !reader.hashText || best?.schema !== 'music-create-best-of-v1' || !['final', 'revise'].includes(best.kind)
    || !Array.isArray(best.rounds) || best.rounds.length !== 3) throw Error('three complete review rounds are required');
  const reviewDigests = new Set<string>();
  const rows = best.rounds.map((row: any, index: number) => {
    if (row.round !== index + 1 || typeof row.label !== 'string' || !new RegExp(`^${best.kind}${index ? `-r${index + 1}` : ''}(?:-[2-9][0-9]*)?$`).test(row.label)
      || !Array.isArray(row.final_reviews) || row.final_reviews.length !== 2) throw Error('wrong review round');
    const original = reader.load(row.dossier, false), finals: Record<string, any> = {};
    if (typeof original?.generation_input?.lyrics !== 'string' || typeof original?.generation_input?.style !== 'string') throw Error('round input missing');
    if (String(creativeWriterResponseRef(original)?.path ?? '').split(/[\\/]/).pop() !== `${row.label}-response.json`) throw Error('round writer response differs');
    const lyrics = reader.hashText!(original.generation_input.lyrics), generation = reader.hashText!(JSON.stringify(canonical({ style: original.generation_input.style, lyrics: original.generation_input.lyrics })));
    for (const id of ids) {
      const refs = row.final_reviews.filter((ref: any) => ref.agent_id === id);
      if (refs.length !== 1) throw Error('missing distinct reviewers');
      if (reviewDigests.has(refs[0].sha256)) throw Error('review bytes reused across rounds');
      reviewDigests.add(refs[0].sha256);
      const evidence = reader.load(refs[0], false);
      if (evidence.agent_id !== id || !finalReviewValid(evidence, original, lyrics, generation, row.label)) throw Error('invalid original final review');
      finals[id] = evidence;
    }
    const review = mergeCreativeReviews(finals, ids as [string, string]), merged = Object.fromEntries(review.map(item => [item.dimension, item.score]));
    const total = review.reduce((sum, item) => sum + item.score, 0);
    if (row.total !== total || !equal(row.merged, merged)) throw Error('round score changed');
    const approvals = (row.approvals ?? []).map((ref: any) => {
      if (!ids.includes(ref.agent_id)) throw Error('unknown approval author');
      const approval = reader.load(ref, false);
      if (!MusicCreativeReviewerReceipt.safeParse(approval).success || approval.agent_id !== ref.agent_id || approval.stage !== 'approval') throw Error('invalid approval');
      return approval;
    });
    return { ...row, original, finals, total, merged, approvals };
  });
  const selected = [...rows].sort((a, b) => b.total - a.total || b.round - a.round)[0]!;
  if (!equal(best.selected, { round: selected.round, label: selected.label, total: selected.total, merged: selected.merged })) throw Error('not the highest merged score');
  if (!equal(selected.original.generation_input, dossier.generation_input) || selected.original.title !== dossier.title
    || !equal(selected.original.production_intent?.platform_intent, dossier.production_intent?.platform_intent)
    || !equal(creativeWriterResponseRef(selected.original), creativeWriterResponseRef(dossier))) throw Error('selected round input changed');
  const third = rows[2]!, thirdDigest = reader.hashText(JSON.stringify(canonical({ title: third.original.title, platform_intent: third.original.production_intent?.platform_intent })));
  const thirdBlocked = Object.values(third.finals).some((final: any) => final.blocking.length) || Object.values(third.merged).some(score => score === 1)
    || third.approvals.some((approval: any) => approval.approved_lyrics_sha256 === reader.hashText!(third.original.generation_input.lyrics)
      && approval.approved_briefs?.some((brief: any) => brief.title === third.original.title && brief.brief_sha256 === thirdDigest)
      && (approval.decision !== 'agree' || approval.unresolved_objections?.length));
  if (!thirdBlocked) throw Error('third round is not blocked');
}

/** What a best_of receipt must carry verbatim: every final_review blocking item, and every approval that is missing, disagrees or lists objections.
 * Shared by the command that writes the receipt and by the gate that re-derives it from the referenced files. `approvals[agent]` is undefined when none was given. */
export function bestOfObjections(agents: string[], finals: Record<string, any>, approvals: Record<string, any | undefined>): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const agent of agents) {
    const blocking = finals[agent]?.blocking;
    if (Array.isArray(blocking) && blocking.length) out.push({ agent_id: agent, stage: 'final_review', blocking });
    const low = (finals[agent]?.review ?? []).filter((row: any) => row.score === 1);
    if (low.length) out.push({ agent_id: agent, stage: 'final_review', review: low });
    const approval = approvals[agent];
    if (approval === undefined) { out.push({ agent_id: agent, stage: 'approval', decision: 'missing' }); continue; }
    const objections = Array.isArray(approval?.unresolved_objections) ? approval.unresolved_objections : [];
    if (approval?.decision !== 'agree' || objections.length) {
      out.push({ agent_id: agent, stage: 'approval', decision: approval?.decision ?? null, unresolved_objections: objections, ...(approval?.note !== undefined ? { note: approval.note } : {}) });
    }
  }
  return out;
}

export interface CreativeConsensusReader {
  brief_sha256: string;
  lyrics_sha256: string | null;
  load(ref: { path: string; sha256: string }, distinct?: boolean): any;
  requireFinalReviews?: boolean;
  hashText?(text: string): string;
}
export function validateCreativeConsensus(dossier: any, title: string, reader: CreativeConsensusReader, minimumAgents = 2): string[] {
  const parsed = MusicCreativeConsensusReceipt.safeParse(dossier?.production_intent?.creative_consensus);
  if (!parsed.success) return ['creative_consensus.receipt_missing_or_invalid'];
  const r = parsed.data, problems: string[] = [], bestOf = r.consensus_basis === 'best_of';
  const digest = reader.brief_sha256;
  if (digest !== r.brief_sha256) problems.push('creative_consensus.brief_changed');
  const ids = r.participants.map(p => p.agent_id);
  if (ids.length < minimumAgents || new Set(ids).size !== ids.length || (bestOf || reader.requireFinalReviews) && ids.length !== 2) problems.push('creative_consensus.distinct_agents');
  // Lyrics binding (P3): checked only where the record names the lyrics, so receipts written before the field existed keep passing.
  // A best_of receipt must name them (the schema requires it) and the check is the same.
  const lyrics = reader.lyrics_sha256;
  if (lyrics && r.lyrics_sha256 && r.lyrics_sha256 !== lyrics) problems.push('creative_consensus.lyrics_changed');
  if (bestOf && !lyrics) problems.push('creative_consensus.best_of_lyrics_unbound');
  if (reader.requireFinalReviews && (!lyrics || r.lyrics_sha256 !== lyrics)) problems.push('creative_consensus.lyrics_changed');
  const load = reader.load;
  const finals: Record<string, any> = {}, approvals: Record<string, any | undefined> = {};
  for (const participant of r.participants) {
    for (const stage of ['independent_proposal', 'cross_review', 'approval'] as const) {
      const label = `creative_consensus.${participant.agent_id}.${stage}`;
      const ref = participant[stage];
      if (!ref) { if (stage !== 'approval' || !bestOf) problems.push(label); continue; }
      try {
        const evidence = load(ref);
        if (evidence.agent_id !== participant.agent_id || evidence.stage !== stage) throw Error('wrong author/stage');
        if (bestOf || reader.requireFinalReviews) {
          if (!MusicCreativeReviewerReceipt.safeParse(evidence).success) throw Error('invalid reviewer receipt');
          const fields = stage === 'independent_proposal' ? ['blocking', 'minor', 'keep', 'style_notes', 'note']
            : stage === 'cross_review' ? ['agree_with_peer', 'disagree_with_peer', 'merged_must_fix', 'merged_minor', 'open_disagreements', 'note'] : null;
          if (fields && !fields.some(field => hasOpinion(evidence[field]))) throw Error('review contains no opinion');
        }
        if (stage === 'cross_review' && (!Array.isArray(evidence.reviewed_agents)
          || !evidence.reviewed_agents.some((id: unknown) => typeof id === 'string' && id !== participant.agent_id && ids.includes(id)))) throw Error('no peer reviewed');
        if (stage === 'approval') {
          approvals[participant.agent_id] = evidence;
          // 'agreed': the approval must agree for this brief. 'best_of': it is recorded whatever it says (see unresolved_objections), only the lyrics it names must be these.
          if (!bestOf && (evidence.decision !== 'agree' || !Array.isArray(evidence.unresolved_objections)
            || evidence.unresolved_objections.length || !Array.isArray(evidence.approved_briefs)
            || !evidence.approved_briefs.some((b: any) => b.title === title && b.brief_sha256 === digest))) throw Error('no agreement for this brief');
        }
        if (stage === 'approval' && lyrics && typeof evidence.approved_lyrics_sha256 === 'string' && evidence.approved_lyrics_sha256 !== lyrics) throw Error('approved other lyrics');
        if (stage === 'approval' && reader.requireFinalReviews && evidence.approved_lyrics_sha256 !== lyrics) throw Error('approval does not bind these lyrics');
      } catch { problems.push(label); }
    }
  }
  if (!bestOf && !reader.requireFinalReviews) return problems;

  // ---- consensus_basis best_of: the third round was still blocked and the best round goes on -----------------------------------------------------
  const sourceLabel = String(creativeWriterResponseRef(dossier)?.path ?? '').split(/[\\/]/).pop()?.replace(/-response\.json$/, '');
  let selectedReviews: any[] | undefined;
  if (bestOf) try {
    const best = load(r.best_of!, false);
    if (best?.schema !== 'music-create-best-of-v1' || best?.selected?.label !== r.best_of!.selected_label || best.selected.label !== sourceLabel) throw Error('best_of round is not this dossier');
    if (best.selected.round !== r.best_of!.selected_round || best.selected.total !== r.best_of!.total) throw Error('best_of summary differs');
    validateBestOfSelection(best, dossier, ids, reader);
    selectedReviews = best.rounds.find((row: any) => row.round === best.selected.round).final_reviews;
  } catch { problems.push('creative_consensus.best_of'); }
  if (r.final_reviews?.length !== ids.length || new Set(r.final_reviews?.map(ref => ref.agent_id)).size !== ids.length) problems.push('creative_consensus.final_reviews');
  for (const participant of r.participants) {
    const label = `creative_consensus.${participant.agent_id}.final_review`, ref = r.final_reviews?.find(f => f.agent_id === participant.agent_id);
    if (!ref) { problems.push(label); continue; }
    try {
      const evidence = load(ref);
      const generation = reader.hashText?.(JSON.stringify(canonical({ style: dossier?.generation_input?.style, lyrics: dossier?.generation_input?.lyrics })));
      if (evidence.agent_id !== participant.agent_id || !lyrics || !generation || !finalReviewValid(evidence, dossier, lyrics, generation, sourceLabel)) throw Error('wrong author, input, round or review');
      if (bestOf && selectedReviews?.find(item => item.agent_id === participant.agent_id)?.sha256 !== ref.sha256) throw Error('selected review replaced');
      if (!bestOf && (evidence.blocking.length || evidence.review.some((row: any) => row.score === 1))) throw Error('agreed review is blocked');
      finals[participant.agent_id] = evidence;
    } catch { problems.push(label); }
  }
  if (ids.length !== 2 || Object.keys(finals).length !== ids.length || !equal(dossier.review, mergeCreativeReviews(finals, ids as [string, string])))
    problems.push(bestOf ? 'creative_consensus.best_of_review_scores' : 'creative_consensus.review_scores');
  // Every objection left open is on the receipt exactly as the reviewers wrote it (anything dropped or edited shows here).
  if (bestOf && Object.keys(finals).length === ids.length) {
    const expected = bestOfObjections(ids, finals, approvals);
    if (JSON.stringify(canonical(expected)) !== JSON.stringify(canonical(r.unresolved_objections ?? []))) problems.push('creative_consensus.best_of_objections');
  }
  return problems;
}
