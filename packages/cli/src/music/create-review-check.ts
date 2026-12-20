/** `acp music-create review-check --run-root <R> --file <receipt.json>`: check ONE hand-written reviewer receipt before the agent spends a review round on it.
 * Offline and read-only: nothing is written, no Runtime request is made. It applies the same checks `review-status` / `consensus` apply later:
 * the receipt contract (MusicCreativeReviewerReceipt), then for a final_review the eight dimensions, the evidence pointers and quotes against the CURRENT
 * unfrozen dossier and its lyrics sha256, and for an approval the brief sha256 (title + platform_intent) and the lyrics sha256. */
import { existsSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { MusicCreativeReviewerReceipt, canonicalCreativeJson, creativeWriterResponseRef } from '@acp/contract/music';
import { creativeBriefSha256 } from './creative-consensus.ts';
import { checkApproval, checkFinalReview, resolveTarget } from './create-core.ts';
import { type Flags, type MusicCreateDeps, readJson, refuse, rel, repoOf, requireFlag, sha256, sha256File } from './create-util.ts';

const issueText = (issue: { path: PropertyKey[]; message: string }): string => `${issue.path.map(String).join('.') || '(root)'} ${issue.message}`;

export function runReviewCheck(flags: Flags, deps?: MusicCreateDeps) {
  const repo = repoOf(deps), target = resolveTarget(flags, deps), given = requireFlag(flags, 'file'), file = resolve(given), runRootArg = requireFlag(flags, 'run-root');
  if (!existsSync(file)) return refuse(`回执文件不存在：${given}`, '--file 指向评审写好的回执 JSON（如 <creative>/consensus/<评审>-final_review.json）');
  const bytes = readFileSync(file), errors: string[] = [], warnings: string[] = [];
  let data: any;
  let parseError: string | null = null;
  try { data = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')); } catch (e) { parseError = String((e as Error).message).slice(0, 120); }
  const base = { schema: 'music-create-review-check-v1' as const, file: rel(file, repo), file_sha256: sha256(bytes), run_root: rel(target.runRoot, repo), creative_dir: rel(target.creative, repo), revision: target.revision };
  const verdict = (state: 'valid' | 'invalid' | 'stale', extra: Record<string, unknown> = {}) => ({
    ...base, ok: state === 'valid', state, stage: typeof data?.stage === 'string' ? data.stage : null, agent_id: typeof data?.agent_id === 'string' ? data.agent_id : null,
    errors, warnings, ...extra,
  });

  if (parseError !== null) {
    errors.push(`不是合法 JSON：${parseError}`);
    return verdict('invalid', { next: { command: null, why: '回执必须是一个 JSON 对象；骨架：acp schema example MusicCreativeReviewerReceipt --branch <序号>' } });
  }

  // ---- the contract ---------------------------------------------------------------------------------------------------------------------------------------
  const parsed = MusicCreativeReviewerReceipt.safeParse(data);
  if (!parsed.success) {
    errors.push(...parsed.error.issues.slice(0, 8).map(issueText));
    return verdict('invalid', { next: { command: null, why: '按契约改回执后重跑 review-check；契约：acp schema get MusicCreativeReviewerReceipt，骨架：acp schema example MusicCreativeReviewerReceipt --branch <序号>' } });
  }
  const receipt = parsed.data as any, stage: string = receipt.stage, agent: string = receipt.agent_id;
  const expectedName = `${agent}-${stage}.json`;
  if (basename(file) !== expectedName) warnings.push(`file_name_differs: review-status / consensus 只读 consensus/${expectedName}；这个文件叫 ${basename(file)}，放进 consensus/ 时请改名`);
  const placeNext = { command: null as string | null, why: `回执通过检查：存为 ${rel(join(target.consensus, expectedName), repo)}（不覆盖已有的别人的回执），再按 acp music-create review-status 的 next 走` };

  if (stage === 'independent_proposal' || stage === 'cross_review') {
    return verdict('valid', { checks: ['receipt_contract'], next: placeNext });
  }

  // ---- final_review / approval: bound to the CURRENT unfrozen dossier -----------------------------------------------------------------------------------
  const unfrozenPath = join(target.creative, 'creative-dossier.unfrozen.json');
  if (!existsSync(unfrozenPath)) {
    errors.push(`还没有未冻结档案 ${rel(unfrozenPath, repo)}：${stage} 要对照当前档案和歌词的 sha256，现在无法核对`);
    return verdict('invalid', { next: { command: `acp music-create dossier --run-root ${runRootArg} --label <定稿label>`, why: '先由定稿 label 生成未冻结档案，再检查评审回执' } });
  }
  const unfrozen = readJson(unfrozenPath), lyrics = unfrozen?.generation_input?.lyrics, intent = unfrozen?.production_intent?.platform_intent;
  if (typeof lyrics !== 'string' || typeof unfrozen?.title !== 'string' || !intent) {
    errors.push('未冻结档案缺 title、production_intent.platform_intent 或 generation_input.lyrics');
    return verdict('invalid', { next: { command: null, why: '重新运行 acp music-create dossier' } });
  }
  const lyricsFile = join(target.creative, 'lyrics.txt');
  if (existsSync(lyricsFile) && readFileSync(lyricsFile, 'utf8') !== lyrics) warnings.push('lyrics_file_differs: lyrics.txt 与未冻结档案的歌词不一致；review-status 会要求重新运行 dossier');
  const lyricsSha = existsSync(lyricsFile) && readFileSync(lyricsFile, 'utf8') === lyrics ? sha256File(lyricsFile) : sha256(lyrics);
  const briefSha = creativeBriefSha256(unfrozen.title, intent), generationSha = sha256(canonicalCreativeJson(unfrozen.generation_input));
  const bound = { brief_sha256: briefSha, lyrics_sha256: lyricsSha, generation_sha256: generationSha, dossier_label: basename(String(creativeWriterResponseRef(unfrozen)?.path ?? '')).replace(/-response\.json$/, '') || null };

  if (stage === 'final_review') {
    const check = checkFinalReview(receipt, unfrozen, lyricsSha, agent);
    errors.push(...check.errors); warnings.push(...check.warnings);
    let stale = check.stale;
    if (check.stale) errors.push(`final_review 针对的是另一版歌词（reviewed_lyrics_sha256 应为 ${lyricsSha}）`);
    if (receipt.reviewed_generation_sha256 === undefined) warnings.push('final_review_missing_reviewed_generation_sha256: 缺 reviewed_generation_sha256；三轮仍被阻断走 best_of 时会被拒');
    else if (receipt.reviewed_generation_sha256 !== generationSha) { stale = true; errors.push(`reviewed_generation_sha256 不是当前 generation_input 的值（应为 ${generationSha}）`); }
    if (receipt.round_label === undefined) warnings.push('final_review_missing_round_label: 缺 round_label；三轮仍被阻断走 best_of 时会被拒');
    else if (bound.dossier_label && receipt.round_label !== bound.dossier_label) warnings.push(`round_label_differs: round_label=${receipt.round_label}，当前档案来自 ${bound.dossier_label}`);
    const state = stale ? 'stale' : errors.length ? 'invalid' : 'valid';
    return verdict(state, { checks: ['receipt_contract', 'eight_dimensions', 'evidence_pointers_and_quotes', 'bound_to_current_lyrics'], bound_to: bound, scores: check.scores, blocking: check.blocking.length,
      next: state === 'valid' ? placeNext : { command: null, why: '按 errors 改回执后重跑 review-check（评分只能是 1/2/3，每维要有 reason 和 evidence，quote 须是指针处原文的子串）' } });
  }

  // approval
  const check = checkApproval(receipt, unfrozen.title, briefSha, lyricsSha, true, agent);
  errors.push(...check.problems);
  const state = check.stale ? 'stale' : errors.length ? 'invalid' : 'valid';
  return verdict(state, { checks: ['receipt_contract', 'decision_agree', 'bound_to_current_brief', 'bound_to_current_lyrics'], bound_to: bound,
    next: state === 'valid' ? placeNext : { command: null, why: `approval 要写 decision:"agree"、unresolved_objections:[]、approved_briefs:[{title:"${unfrozen.title}", brief_sha256:"${briefSha}"}]、approved_lyrics_sha256:"${lyricsSha}"` } });
}
