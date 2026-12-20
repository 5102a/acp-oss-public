/** `acp music-create dossier`: lyrics.txt, style.txt, lyrics-diction.json and the UNFROZEN creative dossier from one OMP reply.
 * The reviewers' merged review and the consensus receipt are embedded only while they are current (same brief, same lyrics, review.json
 * rebuilt from the final_review files); a stale one is left out and the reason is reported. Freezing (dimension_plan) is `freeze`. */
import { existsSync, mkdirSync, renameSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { MusicCreativeConsensusReceipt, OmpSongFinalResponse, mergeCreativeReviews as mergeReview, canonicalCreativeJson } from '@acp/contract/music';
export { mergeCreativeReviews as mergeReview } from '@acp/contract/music';

import { lintLyricsDiction } from '@acp/runtime/music-tools';
import { creativeBriefSha256 } from './creative-consensus.ts';
import {
  type Target, assertNotRendered, designOf, ensureDirs, ideaDesignFor, ideaDesignFromReply, isIdea, labelInfo, ompPaths, parseLabel, readStageReceipt, resolveTarget,
} from './create-core.ts';
import { policyOf } from './create-policy.ts';
import { collisionFrom, type Verdict } from './create-init.ts';
import {
  type Flags, type MusicCreateDeps, deepEqual, fromRecorded, pyStrip, readJson, readText, refuse, rel, repoOf, requireFlag, sha256, sha256File, tryReadJson, writeFileAtomic, writeJsonAtomic,
} from './create-util.ts';

const REQUIRED_KEYS = ['title', 'intent', 'central_conceit', 'release_genre', 'sections', 'style', 'lyrics_text', 'revision', 'design'] as const;
const PLATFORM_KEYS = ['listener_motivation', 'creative_lane'] as const;
const text = (v: unknown): string => typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v);

/** The brief both reviewers approve: the user-confirmed design verbatim, plus OMP's listener motivation, lane and voice. */
export function platformIntent(record: any, final: any, repo: string): Record<string, unknown> {
  const d = record.design ?? {}, policy = policyOf(record, repo);
  const writer = record.writer_source === 'host_agent' ? '当前执行Agent' : 'OMP';
  const need = ['douyin_use', 'genre_voice', 'chorus_hook_line', 'hook_design', 'story_seed', 'mv_concept'].filter(k => d[k] === undefined || d[k] === null);
  if (need.length) return refuse(`design.json 的设计缺 ${need.join('、')}`, '核对结构化设计（design-final.json）里这首歌的字段');
  const missing: string[] = PLATFORM_KEYS.filter(k => !pyStrip(text(final[k])));
  const voice = pyStrip(text((final.voice_choice ?? {}).voice));
  if (missing.length || !voice) return refuse(`OMP 定稿缺 ${JSON.stringify([...missing, ...(voice ? [] : ['voice_choice.voice'])])}`, '让主创补齐这些字段后重新 omp（新 label）');
  const ext = final.design?.extended;
  if (typeof ext?.structure !== 'string' || typeof ext?.arc !== 'string') return refuse('OMP 定稿缺 design.extended.structure / arc', '主创须写出完整歌曲发展');
  const reuse = text(d.reuse_scenarios).split(/[；;、]/).map(s => pyStrip(s)).filter(Boolean);
  const intent: Record<string, unknown> = {
    listening_or_usage_scene: d.douyin_use,
    listener_motivation: pyStrip(text(final.listener_motivation)),
    genre_and_voice_choice: `${d.genre_voice} 定稿演唱：${voice}`,
    lyrical_or_melodic_hook: `副歌金句「${d.chorus_hook_line}」；${d.hook_design}`,
    audience_evidence_level: 'hypothesis',
    audience_evidence: [
      `${policy.directionReference} 汽水／抖音新歌创作方向（2026-10-18 公开资料调研，用户认可的创作方向，不是平台官方算法规则）；无本账号画像与逐首试听数据。`,
      record.slot === 'idea'
        ? `用户的一句话想法「${record.idea.text}」；歌名与设计由${writer}主创起草，经两位评审审阅，用户没有确认过设计文档。`
        : `用户确认的统一设计文档 ${record.design_doc.path}（sha256 ${record.design_doc.sha256}）${record.slot} 方案。`,
    ],
    creative_lane: pyStrip(text(final.creative_lane)),
    concrete_scene_detail: d.story_seed,
    full_song_development: `${ext.structure} ${ext.arc}`,
    mv_concept: `${d.mv_concept}（概念暂定：截取段与镜头时间在成曲后按实际音频校准）`,
    reuse_scenarios: reuse,
  };
  if (!policy.lanes.includes(intent.creative_lane as string)) {
    if (!pyStrip(text(final.direction_rationale))) return refuse(`creative_lane ${intent.creative_lane} 不在策略赛道 ${JSON.stringify(policy.lanes)} 里，OMP 定稿须写 direction_rationale`, '让主创补 direction_rationale 或改用策略赛道');
    intent.direction_rationale = pyStrip(text(final.direction_rationale));
  }
  return intent;
}

export const REVIEW_MERGE_RULE = 'lower score of the two reviewers; both reasons and all evidence kept';

export interface Embedding { review: any[] | null; consensus: any | null; skipped: string[] }
/** Which of review.json and the consensus receipt describe THIS brief and THESE lyrics. Never throws: every problem is a skipped reason. */
export function currentEmbeds(target: Target, digest: string, lyricsSha: string): Embedding {
  const skipped: string[] = [], out: Embedding = { review: null, consensus: null, skipped };
  const receiptPath = join(target.consensus, 'creative_consensus.json'), reviewPath = join(target.creative, 'review.json');
  const receiptRaw = existsSync(receiptPath) ? tryReadJson(receiptPath) : undefined;
  const parsed = receiptRaw === undefined ? undefined : MusicCreativeConsensusReceipt.safeParse(receiptRaw);
  let agents: [string, string] | null = null;
  if (receiptRaw !== undefined && !parsed?.success) skipped.push('consensus_receipt_invalid');
  if (parsed?.success) {
    const r = parsed.data;
    agents = r.participants.length === 2 ? [r.participants[0]!.agent_id, r.participants[1]!.agent_id] : null;
    const bound = new Set<string>();
    if (r.lyrics_sha256) bound.add(r.lyrics_sha256);
    for (const p of r.participants) {
      const approval = p.approval ? tryReadJson(join(dirname(receiptPath), p.approval.path.replace(/^consensus\//, ''))) : undefined;
      if (typeof approval?.approved_lyrics_sha256 === 'string') bound.add(approval.approved_lyrics_sha256);
    }
    if (r.brief_sha256 !== digest) skipped.push('consensus_brief_changed');
    else if (!bound.size) skipped.push('consensus_lyrics_binding_unknown');
    else if (bound.size > 1 || !bound.has(lyricsSha)) skipped.push('consensus_lyrics_changed');
    else out.consensus = r;
  }
  if (existsSync(reviewPath)) {
    const review = tryReadJson(reviewPath);
    if (!agents || !out.consensus) skipped.push('review_without_current_receipt');
    else if ((review?.brief_sha256 && review.brief_sha256 !== digest) || (review?.lyrics_sha256 && review.lyrics_sha256 !== lyricsSha)) skipped.push('review_json_for_other_lyrics');
    else {
      const finals: Record<string, any> = {};
      let ok = true;
      for (const agent of agents) {
        // the receipt names where each final_review is (live, or the archive of a best_of round); receipts from before the field existed use the live files
        const named = parsed?.success ? parsed.data.final_reviews?.find(x => x.agent_id === agent) : undefined;
        const f = readStageReceipt(target, agent, 'final_review', named ? dirname(join(target.creative, named.path)) : target.consensus);
        if (f.state !== 'ok' || !Array.isArray(f.data.review) || f.data.review.length !== 8) ok = false; else finals[agent] = f.data;
      }
      if (!ok) skipped.push('review_source_missing');
      else {
        const merged = mergeReview(finals, agents);
        if (Array.isArray(review?.review) && deepEqual(review.review, merged)) out.review = review.review; else skipped.push('review_json_stale');
      }
    }
  }
  return out;
}

function collisionVerdict(record: any, repo: string): { ref: any | null; verdict: Verdict | null; warnings: string[] } {
  const ref = record.title_collision_check, warnings: string[] = [];
  if (!ref) return { ref: null, verdict: null, warnings };
  let verdict: Verdict | undefined = ref.verdict;
  const file = fromRecorded(ref.path, repo);
  if (existsSync(file)) {
    const found = collisionFrom(file, record.title, repo);
    if (found && found.sha256 !== ref.sha256) warnings.push('title_collision_evidence_changed_since_init');
    if (!verdict && found) verdict = found.verdict;
  }
  verdict ??= 'unknown';
  if (verdict === 'avoid') return refuse(`平台查重证据（${ref.path}）判定《${record.title}》为 avoid`, '换歌名，或由用户确认后重新生成查重证据');
  if (verdict !== 'ok') warnings.push(`title_collision_${verdict}`);
  return { ref: { path: ref.path, sha256: ref.sha256, verdict }, verdict, warnings };
}

export interface BuiltDossier {
  dossier: any; path: string; lyricsPath: string; stylePath: string; briefSha: string; lyricsSha: string; label: string; embedded: Embedding; warnings: string[]; verdict: Verdict | null;
  dictionPath: string;
}
export function buildDossier(target: Target, label: string, deps?: MusicCreateDeps, write = true): BuiltDossier {
  const repo = target.repo, base = designOf(target), parsedLabel = parseLabel(label);
  if (!parsedLabel) return refuse(`label「${label}」不符合 <draft|final|revise>[-rN][-k]`, '核对host或历史omp目录的<label>-response.json');
  const wantKind = target.revision === null ? 'final' : 'revise';
  if (parsedLabel.kind !== wantKind) return refuse(`${target.revision === null ? '首版' : '返修'}档案只能由 ${wantKind} 回复生成（收到 ${label}）`, parsedLabel.kind === 'draft' ? '草稿只用于评审，定稿后再生成档案' : '核对 label 与 --revision');
  // A revision keeps the title; its current design is reviewed again under a fresh brief digest.
  let ideaDesign = isIdea(base) ? ideaDesignFor(target, base, label) : null;
  let record = base;
  const paths = ompPaths(target, label), info = labelInfo(target, parsedLabel), warnings: string[] = [...info.warnings];
  if (!existsSync(paths.response)) return refuse(`${rel(paths.response, repo)} 不存在`, `先核对主创原文来源，当前Agent稿件用author登记`);
  if (info.state === 'in_progress') return refuse(`${label} 的 OMP 还在运行`, '等它结束');
  const final = readJson(paths.response);
  const authorPath = join(target.creative, 'host', `${label}-author.json`), host = existsSync(authorPath);
  for (const key of REQUIRED_KEYS) if (!(key in final)) return refuse(`${rel(paths.response, repo)} 缺 ${key}`, '当前Agent按模板补齐，以新轮次author登记');
  const checked = OmpSongFinalResponse.safeParse(final);
  if (!checked.success) return refuse(`${rel(paths.response, repo)} 字段类型不符：${checked.error.issues.slice(0, 3).map(i => `${i.path.join('.')} ${i.message}`).join('；')}`, '让主创重写（新 label）');
  if (ideaDesign) {
    if (final.title !== ideaDesign.title) return refuse(`主创稿标题「${final.title}」与草稿的歌名「${ideaDesign.title}」不同`, '改歌名要重新评审：开新一轮 draft（--label draft-rN），或让主创保持原歌名（新 label 重试）');
    if (target.revision !== null && final.design_brief) ideaDesign = { ...ideaDesignFromReply({ ...base, title: ideaDesign.title }, final, label), draft_label: ideaDesign.draft_label, design_label: label };
    record = { ...base, title: ideaDesign.title, bpm: ideaDesign.bpm, design: ideaDesign.design, slot: 'idea', title_collision_check: collisionFrom(join(target.rootCreative, 'title-collision.json'), ideaDesign.title, repo) ?? null };
  }
  if (final.title !== record.title) return refuse(`主创稿标题「${final.title}」与设计「${record.title}」不同`, '改标题要重走共识；让主创保持原歌名');

  const lyrics = pyStrip(final.lyrics_text) + '\n', style = pyStrip(final.style);
  const first = target.revision === null ? undefined : (existsSync(join(target.rootCreative, 'creative-dossier.json')) ? readJson(join(target.rootCreative, 'creative-dossier.json')) : undefined);
  if (target.revision !== null && !first) return refuse('返修版本需要第一版的 creative/creative-dossier.json（保留历史与原始来源）', '先完成第一版的冻结');
  const intent = platformIntent({ ...record, writer_source: host ? 'host_agent' : 'local_OMP' }, final, repo);
  const digest = creativeBriefSha256(record.title, intent), lyricsSha = sha256(lyrics);
  const collision = collisionVerdict(record, repo);
  warnings.push(...collision.warnings);
  if (ideaDesign && !collision.ref) warnings.push('title_collision_missing: 主创起的歌名还没有平台查重证据，运行 acp music-eval title-check --title-file <歌名.txt> --platforms --out <R>/creative/title-collision.json');
  const embedded = currentEmbeds(target, digest, lyricsSha);
  const dictionPath = join(target.creative, 'lyrics-diction.json');
  const issuesPath = join(target.creative, 'revision-issues.json');
  const dossier: any = {
    schema_version: 1, title: record.title, kind: final.kind ?? 'sung', intent: final.intent, central_conceit: final.central_conceit,
    title_candidates: [{ title: record.title, reason: (host ? '当前执行Agent创作，主审与另一位Agent复核，具体结论见原回执；' : '由OMP主创提出，经两位评审智能体盲评、交叉评审与方案复核后保留，') + (ideaDesign ? '来自用户的一句话想法，用户没有确认过设计文档' : '并经用户确认统一设计文档') + (collision.ref ? `；平台查重证据 ${collision.ref.path}` : '') + '。' }],
    sections: final.sections, design: { musical_design_version: 1, ...final.design },
    revisions: [...(target.revision !== null ? (first.revisions ?? []) : []), { before: final.revision.before, after: final.revision.after, reason: final.revision.reason }],
    generation_input: { style, lyrics }, review: embedded.review ?? [],
    attempt_policy: { initial_full_generations: 1, maximum_additional_targeted_revision: 2, unknown_task_resubmission: false, stop_when_acceptable: true },
    source_records: {
      ...(collision.ref ? { title_collision_check: collision.ref } : {}),
      ...(ideaDesign
        ? { idea: { ...ideaDesign.idea, title: ideaDesign.title, bpm: ideaDesign.bpm, design: ideaDesign.design, draft_label: ideaDesign.draft_label, design_label: ideaDesign.design_label ?? null } }
        : { design_document: record.design_doc, structured_design: record.structured_design }),
      ...(host ? { host_agent_response: { path: rel(paths.response, repo), sha256: sha256File(paths.response) }, host_agent_author: { path: rel(authorPath, repo), sha256: sha256File(authorPath) } }
        : { omp_response: { path: rel(paths.response, repo), sha256: sha256File(paths.response) } }),
      ...(target.revision !== null ? { revision_issues: { path: rel(issuesPath, repo), sha256: sha256File(issuesPath) } } : {}),
      user_request: (host ? '当前执行Agent直接创作与主审，另一位Agent独立复核；不调用OMP，不声明已验证模型提供商' : (ideaDesign ? '用户给了一句话想法，用 /做歌 制作；OMP主创起草歌名、设计与歌词，两位评审盲评与交叉审阅' : '用户确认统一设计文档定稿后用 /做歌 制作；OMP主创写词与设计，两位评审交叉审阅')) + (target.revision !== null ? '；本版是听审或用户意见后的返修新版本（同一首歌）' : '') + '。',
    },
    production_intent: {
      full_song: true, master_target_lufs: -16, lufs_tolerance: 0.5, peak_ceiling_dbtp: -1.5, sample_rate: 48000, channels: 2, master_bits: 24,
      retain: ['original_score', 'native_artifacts', 'original_audio', 'version_audio', 'vocal', 'instrumental', 'mix', 'master', 'review_receipts'],
      human_review: 'pending', external_submission: false, release_genre: final.release_genre, platform_intent: intent,
      ...(embedded.consensus ? { creative_consensus: embedded.consensus } : {}),
    },
  };
  const out = join(target.creative, 'creative-dossier.unfrozen.json'), lyricsPath = join(target.creative, 'lyrics.txt'), stylePath = join(target.creative, 'style.txt');
  if (write) {
    // A frozen dossier or a render that already uses these files is never overwritten; a frozen dossier of other lyrics (not rendered) is set aside.
    assertNotRendered(target, [out, lyricsPath, stylePath, join(target.creative, 'creative-dossier.json')], '用新回复重写档案和歌词');
    const frozen = join(target.creative, 'creative-dossier.json');
    if (existsSync(frozen)) {
      const old = tryReadJson(frozen);
      if (!old || old.generation_input?.lyrics !== lyrics || old.generation_input?.style !== style) {
        const aside = join(target.creative, 'superseded', `creative-dossier.${sha256File(frozen).slice(0, 12)}.json`);
        mkdirSync(dirname(aside), { recursive: true });
        renameSync(frozen, aside);
        warnings.push(`frozen_dossier_superseded:${rel(aside, repo)}`);
      }
    }
    ensureDirs(target);
    writeFileAtomic(lyricsPath, lyrics);
    writeFileAtomic(stylePath, style);  // produce compares these bytes with generation_input.style exactly
    writeJsonAtomic(out, dossier);
    writeJsonAtomic(dictionPath, lintLyricsDiction(lyrics, { style }));
  }
  return { dossier, path: out, lyricsPath, stylePath, briefSha: digest, lyricsSha, label, embedded, warnings, verdict: collision.verdict, dictionPath };
}

export function runDossier(flags: Flags, deps?: MusicCreateDeps) {
  const target = resolveTarget(flags, deps), repo = repoOf(deps), label = requireFlag(flags, 'label');
  const built = buildDossier(target, label, deps);
  const embeddedSkipped = built.embedded.skipped;
  return {
    schema: 'music-create-dossier-result-v1' as const, ok: true as const, state: 'dossier_written' as const, dossier: rel(built.path, repo), lyrics: rel(built.lyricsPath, repo), style: rel(built.stylePath, repo),
    brief_sha256: built.briefSha, lyrics_sha256: built.lyricsSha, generation_sha256: sha256(canonicalCreativeJson(built.dossier.generation_input)), reviewed: built.embedded.review !== null, consensus: built.embedded.consensus !== null, frozen: false as const,
    embedded: { review: built.embedded.review !== null, consensus: built.embedded.consensus !== null, ...(embeddedSkipped.length ? { skipped_reason: embeddedSkipped } : {}) },
    title_collision_verdict: built.verdict, ...(built.warnings.length ? { warnings: built.warnings } : {}),
  };
}
void readText;
