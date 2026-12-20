/** `acp music-create prompt`: one OMP prompt from the skill templates (.agents/skills/make-song/references/omp-<kind>-prompt.md).
 * Placeholders are replaced in ONE pass (inserted text is never scanned again), a used label is never reused, and a new review round (N>=2)
 * first archives the previous round's reviewer receipts under consensus/history/<label>/. */
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { MusicCreatePromptMeta } from '@acp/contract/music';

import {
  DESIGN_HEADING_CONFIRMED, DESIGN_HEADING_IDEA, type IdeaDesign, type Kind, type LabelInfo, type LabelListing, type Target, assertNotRendered, bestOfPath, designOf, ensureDirs, historyDir,
  ideaDesignFor, ideaDesignFromReply, ideaDesignText, withFinalDesign, ideaSentenceLines, isIdea, labelOf, labelsOf, latestResponded, listLabels, ompPaths, parseLabel, resolveTarget, reviewRounds, rounds, roundLabel,
} from './create-core.ts';
import { collisionFrom } from './create-init.ts';
import { policyOf, templatesDir } from './create-policy.ts';
import {
  type Flags, type MusicCreateDeps, flagString, loadDefaults, localIsoSeconds, nowOf, pyFixed2, pyStrip, readJson, readText, refuse, rel, repoOf, requireFlag, sha256, sha256File, writeFileAtomic,
  writeJsonAtomic,
} from './create-util.ts';

const KINDS: readonly Kind[] = ['draft', 'final', 'revise'];
export const FIRST_ROUND_FINAL = '（首轮定稿，无上一版）';
/** Idea mode only: the final reply returns the whole (updated) design_brief, the same fields as the draft's. */
const DESIGN_BRIEF_JSON = `
 "design_brief":{"bpm":0,"douyin_use":"","genre_voice":"","chorus_hook_line":"","hook_design":"","story_seed":"","mv_concept":"","reuse_scenarios":"","theme":"","structure_plan":""},`;
export const FIRST_ROUND_REVISE = '（首轮返修，无上一版）';

/** Labels a caller may use next: another OMP attempt inside the latest round, or the next review round. null = not allowed (any more). */
export function nextLabels(listing: LabelListing, kind: Kind, target: Target, defaults = loadDefaults(target.repo)): { retry: string | null; new_round: string | null } {
  if (listing.labels.some(label => label.state === 'unknown' || label.state === 'in_progress')) return { retry: null, new_round: null };
  const labels = labelsOf(listing, kind);
  if (!labels.length) return { retry: null, new_round: roundLabel(kind, 1) };
  const latestRound = Math.max(...rounds(labels)), inRound = labels.filter(l => l.round === latestRound);
  const attempts = Math.max(...inRound.map(l => l.attempt));
  const latestAttempt = inRound.find(l => l.attempt === attempts)!;
  const retryable = latestAttempt.state === 'failed' && !inRound.some(l => l.state === 'responded') && attempts < defaults.omp.max_attempts_per_round;
  const capped = reviewRounds(labels).length >= defaults.review.max_rounds_per_kind || existsSync(bestOfPath(target, kind));
  const everyRoundFailed = !labels.some(l => l.state === 'responded');
  // A round with no reply never counts as a review round, but a fresh round after failed ones is bounded too: total failed rounds stay under the cap.
  const failedRounds = rounds(labels.filter(l => l.state === 'failed' || l.state === 'prompt_only')).length;
  const allowNew = !capped && !(everyRoundFailed && failedRounds >= defaults.review.max_rounds_per_kind);
  return { retry: retryable ? labelOf(kind, latestRound, attempts + 1) : null, new_round: allowNew ? roundLabel(kind, latestRound + 1) : null };
}

function receiptsText(target: Target, agents: string[], stages: string[]): string {
  const parts: string[] = [];
  agents.forEach((agent, i) => {
    for (const stage of stages) {
      const path = join(target.consensus, `${agent}-${stage}.json`);
      if (!existsSync(path)) return refuse(`缺评审${'AB'[i]}（${agent}）的 ${stage}：${rel(path, target.repo)}`, '评审回执只能由评审本人写；等两位评审写完这一阶段再生成 prompt');
      parts.push(`【评审${'AB'[i]}（${agent}）${stage}】\n${pyStrip(readText(path))}`);
    }
  });
  return parts.join('\n\n');
}

/** Receipts of the round being left, copied to consensus/history/<label>/ (with a manifest), then the live final_review/approval/consensus files are
 * removed so the next round's receipts cannot be confused with them. */
export function archiveRound(target: Target, label: string, clearLive = true): string[] {
  const dir = historyDir(target, label), moved: string[] = [];
  if (existsSync(dir)) return moved;
  mkdirSync(dir, { recursive: true });
  const files: Array<{ name: string; from: string }> = [];
  if (existsSync(target.consensus)) for (const name of readdirSync(target.consensus)) { const from = join(target.consensus, name); if (statSync(from).isFile()) files.push({ name, from }); }
  for (const name of ['review.json', 'creative-dossier.unfrozen.json', 'best_of.json']) { const from = join(target.creative, name); if (existsSync(from)) files.push({ name: `creative__${name}`, from }); }
  const manifest = files.map(f => { copyFileSync(f.from, join(dir, f.name)); return { name: f.name, sha256: sha256File(join(dir, f.name)) }; });
  writeJsonAtomic(join(dir, 'manifest.json'), { schema: 'music-create-history-v1', label, archived_at: localIsoSeconds(new Date()), files: manifest });
  const live = files.filter(f => /-(final_review|approval)\.json$/.test(f.name) || f.name === 'creative_consensus.json' || f.name === 'creative__review.json');
  if (clearLive) for (const f of live) { rmSync(f.from, { force: true }); moved.push(f.name); }
  return moved;
}

export function runPrompt(flags: Flags, deps?: MusicCreateDeps) {
  const target = resolveTarget(flags, deps), repo = repoOf(deps), design = designOf(target), defaults = loadDefaults(repo);
  const kind = requireFlag(flags, 'kind') as Kind;
  if (!KINDS.includes(kind)) return refuse(`--kind 须为 ${KINDS.join('|')}`, '例如 --kind draft');
  if (target.revision !== null && kind !== 'revise') return refuse(`返修目录只写 revise 提示（收到 ${kind}）`, '返修版本用 --kind revise；首版用不带 --revision 的 draft/final');
  if (target.revision === null && kind === 'revise') return refuse('revise 提示属于返修目录', '先 acp music-create revise-init，再加 --revision K');
  const listing = listLabels(target), ofKind = labelsOf(listing, kind), usedRounds = rounds(ofKind), maxRound = usedRounds.length ? Math.max(...usedRounds) : 0;
  const label = flagString(flags, 'label') ?? roundLabel(kind, 1), parsed = parseLabel(label);
  if (!parsed || parsed.kind !== kind) return refuse(`label「${label}」不符合 ${kind}[-rN][-k]（N≥2 是评审轮次，k≥2 是同一轮内的 OMP 重试次数）`, `本版可用：${JSON.stringify(nextLabels(listing, kind, target, defaults))}`);
  if (parsed.attempt > 1) return refuse(`${label} 是同一轮内的 OMP 重试标签`, `直接运行 acp music-create omp --label ${label}：它会复制本轮的 prompt 并记录 retry_of`);
  const paths = ompPaths(target, label);
  if ([paths.prompt, paths.meta, paths.events, paths.run, paths.response, paths.raw, paths.lock].some(existsSync)) return refuse(`label ${label} 已经用过，不能再用`, `换新 label：${JSON.stringify(nextLabels(listing, kind, target, defaults))}`);
  if (parsed.round !== maxRound + 1) return refuse(`${kind} 的下一轮应为 ${roundLabel(kind, maxRound + 1)}（收到 ${label}）`, '轮次连续递增；同一轮内重试用 omp --label <轮label>-k');
  if (maxRound >= 1 && (reviewRounds(ofKind).length >= defaults.review.max_rounds_per_kind || existsSync(bestOfPath(target, kind)))) {
    return { schema: 'music-create-prompt-result-v1' as const, ok: false as const, state: 'round_cap_reached' as const, label: null, round: parsed.round,
      next_labels: { retry: null, new_round: null }, reason: `${kind} 已用满 ${defaults.review.max_rounds_per_kind} 轮评审；用 acp music-create review-status 看是否已自动取最佳` };
  }

  const agents = (flagString(flags, 'agents') ?? '').split(',').map(s => s.trim()).filter(Boolean);
  if (kind === 'final' && agents.length !== 2) return refuse('final 需要 --agents A,B（两位评审的 agent_id）', '例如 --agents a374c3a4585feea27,abcb9182a259db378');
  if (agents.length && (agents.length !== 2 || agents[0] === agents[1])) return refuse('--agents 需要两个不同的 agent_id', '例如 --agents A,B');
  const ideaMode = isIdea(design);
  // From a one-sentence idea the draft has its own template (nothing is user-confirmed); final and revise use the usual ones with the design heading changed.
  const template = join(templatesDir(repo, flagString(flags, 'templates')), ideaMode && kind === 'draft' ? 'omp-idea-draft-prompt.md' : `omp-${kind}-prompt.md`);
  if (!existsSync(template)) return refuse(`模板不存在：${template}`, '核对 --templates 与 .agents/skills/make-song/references/');
  const policy = policyOf(design, repo);
  const noteFlag = flagString(flags, 'note');
  if (noteFlag !== undefined && !existsSync(noteFlag)) return refuse(`--note 文件不存在：${noteFlag}`, '把分歧说明写进一个文件再传入');
  const values: Record<string, string> = { LANES: policy.lanes.join('、'), LEAD_NOTE: noteFlag ? pyStrip(readText(noteFlag)) : '（没有需要说明的分歧）', DESIGN_HEADING: DESIGN_HEADING_CONFIRMED };
  if (!ideaMode) Object.assign(values, { TITLE: design.title, BPM: String(design.bpm), BAR_SECONDS: pyFixed2(240 / Number(design.bpm)), DESIGN: pyStrip(readText(join(target.rootCreative, 'design.md'))) });
  else if (kind === 'draft') values.DESIGN = ideaSentenceLines(design.idea).join('\n');
  /** Idea mode, final and revise: the writer's own title and design from its draft (or from the first dossier for a revision). */
  const useIdeaDesign = (d: IdeaDesign) => {
    const collision = collisionFrom(join(target.rootCreative, 'title-collision.json'), d.title, repo);
    if (collision?.verdict === 'avoid') return refuse(`平台查重证据（${collision.path}）判定主创起的歌名《${d.title}》为 avoid（热门同名歌）`, '让主创换名：开新一轮 draft（--label draft-rN，--note 写明哪个名字撞了热门同名歌），再继续');
    Object.assign(values, { TITLE: d.title, BPM: String(d.bpm), BAR_SECONDS: pyFixed2(240 / d.bpm), DESIGN: ideaDesignText(d), DESIGN_HEADING: DESIGN_HEADING_IDEA });
  };
  let draftLabel: string | null = null, previousLabel: string | null = null;
  const earlier = ofKind.filter(l => l.round < parsed.round);
  const previous: LabelInfo | undefined = latestResponded(earlier);
  // The blocked reply of the previous review round of THIS kind: {{PREVIOUS_FINAL}} in final prompts, {{PREVIOUS_REVISE}} in revise prompts (the lead edits it instead of starting over).
  const previousText = previous ? pyStrip(readText(ompPaths(target, previous.label).response)) : null;
  if (kind === 'revise') values.PREVIOUS_REVISE = previousText ?? FIRST_ROUND_REVISE;
  else values.PREVIOUS_FINAL = previousText ?? FIRST_ROUND_FINAL;
  if (kind === 'final') {
    const drafts = labelsOf(listing, 'draft'), wanted = flagString(flags, 'draft-label');
    const draft = wanted ? drafts.find(l => l.label === wanted) : latestResponded(drafts);
    if (!draft || draft.state !== 'responded') return refuse(wanted ? `草稿 ${wanted} 没有可用回复` : '还没有成功的 draft 回复', '先完成 draft：prompt --kind draft，再 omp --label draft');
    draftLabel = draft.label;
    if (ideaMode) useIdeaDesign(withFinalDesign(target, design, ideaDesignFromReply(design, readJson(ompPaths(target, draft.label).response), draft.label), label));
    values.DRAFT = pyStrip(readText(ompPaths(target, draft.label).response));
    values.REVIEWS = receiptsText(target, agents, ['independent_proposal', 'cross_review']);
  }
  if (kind === 'revise') {
    if (ideaMode) useIdeaDesign(ideaDesignFor(target, design, label));
    const prev = join(target.creative, 'previous-response.json'), issues = join(target.creative, 'revision-issues.json');
    if (!existsSync(prev) || !existsSync(issues)) return refuse(`${rel(target.creative, repo)} 缺 previous-response.json 或 revision-issues.json`, '先运行 acp music-create revise-init');
    values.PREVIOUS = pyStrip(readText(prev)); values.ISSUES = pyStrip(readText(issues));
    values.REVIEWS = agents.length ? receiptsText(target, agents, ['independent_proposal', 'cross_review']) : '（本轮评审尚未开始：先按问题清单修订）';
  }
  // A user-confirmed design is fixed; from a one-sentence idea the design is the writer's own and changes with the reviews (returned as design_brief).
  const ideaFinal = ideaMode && kind === 'final';
  values.TITLE_AND_HOOK = ideaFinal
    ? `- 歌名《${values.TITLE}》原样保留（已查重、经评审）。设计（下文的 design_brief：副歌金句、故事种子、MV 概念等）是你在草稿里起草的，不是用户确认的：评审意见涉及设计时照改，并在输出的 design_brief 里写出改后的完整设计（全部字段都写，没改的原样照抄）；副歌金句单独成行，与 design_brief.chorus_hook_line 逐字一致。`
    : `- 歌名《${values.TITLE}》和设计里的副歌金句原样保留；金句单独成行。`;
  values.DESIGN_BRIEF_FIELD = ideaFinal ? DESIGN_BRIEF_JSON : '';
  const templateText = readText(template);
  const unknown = [...new Set([...templateText.matchAll(/\{\{([A-Z_]+)\}\}/g)].map(m => m[1]!))].filter(k => !Object.hasOwn(values, k)).sort();
  if (unknown.length) return refuse(`模板还有未填的占位符：${JSON.stringify(unknown)}`, `${rel(template, repo)} 的占位符必须是 ${Object.keys(values).join('、')} 之一`);
  const text = templateText.replace(/\{\{([A-Z_]+)\}\}/g, (_m, k: string) => values[k]!);

  ensureDirs(target);
  if (parsed.round >= 2 && kind !== 'draft' && previous) {
    assertNotRendered(target, [join(target.creative, 'creative-dossier.json'), join(target.creative, 'lyrics.txt'), join(target.creative, 'style.txt')], '开新一轮评审');
    previousLabel = previous.label;
    archiveRound(target, previous.label);
  }
  writeFileAtomic(paths.prompt, text);
  const noteRef = noteFlag ? { path: rel(noteFlag, repo), sha256: sha256File(noteFlag) } : null;
  const meta = MusicCreatePromptMeta.parse({
    schema: 'music-create-prompt-meta-v1', kind, label, round: parsed.round, attempt: 1, agents, note: noteRef, template: { path: rel(template, repo), sha256: sha256File(template) },
    draft_label: draftLabel, previous_label: previousLabel, retry_of: null, revision: target.revision, prompt_sha256: sha256(text), created_at: localIsoSeconds(nowOf(deps)),
  });
  writeJsonAtomic(paths.meta, meta);
  return { schema: 'music-create-prompt-result-v1' as const, ok: true as const, state: 'prompt_written' as const, label, round: parsed.round, attempt: 1, prompt: rel(paths.prompt, repo), meta: rel(paths.meta, repo),
    chars: [...text].length, next_labels: { retry: labelOf(kind, parsed.round, 2), new_round: roundLabel(kind, parsed.round + 1) }, ...(previousLabel ? { archived_round: previousLabel } : {}) };
}
