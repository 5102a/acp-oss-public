/** Layout and evidence reading of one song's creative stage: the target directory, OMP labels and their state, the reviewers' receipts, and the
 * references an `auto` run holds on creative files. Pure file reads; every state is derived from files, never from memory. */
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { MUSIC_CREATE_REVIEW_DIMENSIONS, MUSIC_CREATE_STAGES, MusicCreativeReviewerReceipt, MusicHostAuthorRecord, canonicalCreativeJson, creativeWriterGeneration } from '@acp/contract/music';

import { creativeOmpLockAlive, creativeOmpTerminalEvidence, eventsClosed } from '@acp/runtime/music-tools';
export { eventsClosed } from '@acp/runtime/music-tools';
import {
  type Flags, type MusicCreateDeps, flagInt, flagString, pathKey, pyResolve, pyStrip, readJson, refuse, repoOf, requireFlag, rel, sha256, sha256File, toPosix, tryReadJson,
} from './create-util.ts';

export type Stage = typeof MUSIC_CREATE_STAGES[number];
export type Kind = 'draft' | 'final' | 'revise';
export const DIMENSIONS: readonly string[] = MUSIC_CREATE_REVIEW_DIMENSIONS;

// ---- target ---------------------------------------------------------------------------------------------------------------------------
export interface Target {
  repo: string;
  /** realpath of the run root (junctions resolved) */
  runRoot: string;
  /** <run_root>/creative: the first version; design.json and the first dossier live here */
  rootCreative: string;
  /** the directory being worked on: rootCreative, or <run_root>/revision-K/creative */
  creative: string;
  revision: number | null;
  omp: string;
  consensus: string;
}
export function targetFor(repo: string, runRoot: string, revision: number | null): Target {
  const creative = revision === null ? join(runRoot, 'creative') : join(runRoot, `revision-${revision}`, 'creative');
  return { repo, runRoot, rootCreative: join(runRoot, 'creative'), creative, revision, omp: join(creative, 'omp'), consensus: join(creative, 'consensus') };
}
/** `--run-root R` plus `--revision K` or `--creative-dir C` (one of them at most; C must be the run's own creative or revision-K/creative directory). */
export function resolveTarget(flags: Flags, deps?: MusicCreateDeps): Target {
  const repo = repoOf(deps), given = requireFlag(flags, 'run-root');
  if (!existsSync(given) || !statSync(given).isDirectory()) return refuse(`run_root 不存在：${given}`, '先运行 acp music-create init 建立 run_root，或核对路径');
  const runRoot = realpathSync.native(given), revision = flagInt(flags, 'revision'), creativeDir = flagString(flags, 'creative-dir');
  if (revision !== undefined && creativeDir !== undefined) return refuse('--revision 与 --creative-dir 只能给一个', '用 --revision K 选返修版本，或 --creative-dir 指向它的 creative 目录');
  let k: number | null = null;
  if (revision !== undefined) {
    if (revision < 1) return refuse('--revision 须为正整数', '如 --revision 1');
    k = revision;
  } else if (creativeDir !== undefined) {
    const key = pathKey(creativeDir);
    if (key === pathKey(join(runRoot, 'creative'))) k = null;
    else {
      const m = /\/revision-(\d+)\/creative$/.exec(key), base = pathKey(runRoot);
      if (!m || !key.startsWith(base + '/')) return refuse(`--creative-dir 不属于这个 run_root：${creativeDir}`, `应为 ${toPosix(join(runRoot, 'creative'))} 或 ${toPosix(join(runRoot, 'revision-K', 'creative'))}`);
      k = Number(m[1]);
    }
  }
  const target = targetFor(repo, runRoot, k);
  if (k !== null && !existsSync(target.creative)) return refuse(`返修 ${k} 的 creative 目录不存在：${rel(target.creative, repo)}`, '先运行 acp music-create revise-init');
  return target;
}
export function designOf(target: Target): any {
  const path = join(target.rootCreative, 'design.json');
  if (!existsSync(path)) return refuse(`${rel(path, target.repo)} 不存在：这不是 acp music-create 建立的 run_root`, '先运行 acp music-create init');
  return readJson(path);
}
export const hasDesign = (runRoot: string): boolean => existsSync(join(runRoot, 'creative', 'design.json'));

// ---- idea mode (`init --idea`) ---------------------------------------------------------------------------------------------------------------
// The user gave one sentence, not a design document. design.json then records the idea (mode 'idea', title only when the user named one); the lead writer
// proposes title and design in its draft reply (title + design_brief), the two reviewers judge that draft, and the first dossier records the design the
// final reply was built on (source_records.idea), which every later step (revisions included) reads.
export interface IdeaInfo { text: string; title_hint: string | null; style_hint: string | null; language: string }
/** `design_label`: the final reply whose design_brief the design comes from (the writer updates it as the reviewers ask); null = the draft's. */
export interface IdeaDesign { title: string; bpm: number; design: Record<string, string>; draft_label: string | null; design_label?: string | null; idea: IdeaInfo }
/** The text fields of design_brief the platform intent is built from (the same names the design document's structured design uses). */
export const IDEA_BRIEF_TEXT_KEYS = ['douyin_use', 'genre_voice', 'chorus_hook_line', 'hook_design', 'story_seed', 'mv_concept', 'reuse_scenarios'] as const;
export const isIdea = (record: any): boolean => record?.mode === 'idea';
const flat = (value: unknown): string => Array.isArray(value) ? value.map(x => pyStrip(String(x ?? ''))).filter(Boolean).join('；') : typeof value === 'string' ? pyStrip(value) : '';

/** The title and design a draft reply proposes. Refuses (with the fix) when the reply has no title or no usable design_brief, or renames a title the user fixed. */
export function ideaDesignFromReply(record: any, reply: any, label: string): IdeaDesign {
  const title = flat(reply?.title);
  if (!title) return refuse(`${label} 的回复没有歌名`, '让主创按 omp-idea-draft-prompt 写 title（新 label 重试）');
  if (record.title && title !== record.title) return refuse(`${label} 的歌名《${title}》不是用户指定的《${record.title}》`, '用户用 --title 指定了歌名：让主创原样使用（新 label 重试）');
  const brief = reply?.design_brief;
  if (!brief || typeof brief !== 'object' || Array.isArray(brief)) return refuse(`${label} 的回复没有 design_brief`, '让主创补 design_brief（bpm、douyin_use、genre_voice、chorus_hook_line、hook_design、story_seed、mv_concept、reuse_scenarios；新 label 重试）');
  const bpm = Number(brief.bpm);
  if (!Number.isInteger(bpm) || bpm < 20 || bpm > 400) return refuse(`${label} 的 design_brief.bpm 须为 20 到 400 的整数（现在是 ${JSON.stringify(brief.bpm)}）`, '让主创给出速度（新 label 重试）');
  const design: Record<string, string> = {}, missing: string[] = [];
  for (const key of IDEA_BRIEF_TEXT_KEYS) { const value = flat((brief as Record<string, unknown>)[key]); if (value) design[key] = value; else missing.push(key); }
  if (missing.length) return refuse(`${label} 的 design_brief 缺 ${missing.join('、')}`, '让主创补齐这些字段（新 label 重试）');
  return { title, bpm, design, draft_label: label, idea: record.idea };
}
/** The design the first dossier (frozen, else unfrozen) of this run recorded; null before any dossier exists. */
export function storedIdeaDesign(target: Target): IdeaDesign | null {
  for (const name of ['creative-dossier.json', 'creative-dossier.unfrozen.json']) {
    const idea = tryReadJson(join(target.rootCreative, name))?.source_records?.idea;
    if (idea?.title && Number.isInteger(idea.bpm) && idea.design) return { title: idea.title, bpm: idea.bpm, design: idea.design, draft_label: idea.draft_label ?? null, design_label: idea.design_label ?? null,
      idea: { text: String(idea.text ?? ''), title_hint: idea.title_hint ?? null, style_hint: idea.style_hint ?? null, language: idea.language ?? 'zh' } };
  }
  return null;
}
/** The writer's design for the dossier of `label` (a final or revise reply): revisions read the first dossier's record; the first version reads the draft its final prompt was written from. */
export function ideaDesignFor(target: Target, record: any, label: string): IdeaDesign {
  if (target.revision !== null) return storedIdeaDesign(target) ?? refuse('返修版本需要第一版档案里记录的设计（source_records.idea）', '先完成第一版的档案与冻结');
  if (existsSync(join(target.creative, 'host', `${label}-author.json`))) return { ...ideaDesignFromReply(record, readJson(ompPaths(target, label).response), label), draft_label: null, design_label: label };
  const meta = tryReadJson(ompPaths(target, label).meta);
  const draftLabel: string | undefined = meta?.draft_label ?? latestResponded(labelsOf(listLabels(target), 'draft'))?.label;
  if (!draftLabel) return refuse(`${label} 之前没有成功的 draft 回复，找不到主创提出的设计`, '先完成 draft：prompt --kind draft，再 omp --label draft');
  const file = ompPaths(target, draftLabel).response;
  if (!existsSync(file)) return refuse(`${draftLabel} 的回复不存在：${rel(file, target.repo)}`, '恢复该文件，或重新 omp');
  return withFinalDesign(target, record, ideaDesignFromReply(record, readJson(file), draftLabel), label);
}
/**
 * The design is the writer's own and under review, so a final reply carries the whole design_brief again, updated as the reviewers asked (金句、故事种子、MV
 * 概念 …). The design of `label`: its own reply's design_brief, else the newest earlier-round final that has one, else the draft's. The title stays the draft's
 * (the one the platform checked for collisions and the reviewers judged); a final that renames the song is refused.
 */
export function withFinalDesign(target: Target, record: any, draft: IdeaDesign, label: string): IdeaDesign {
  const parsed = parseLabel(label);
  if (!parsed || parsed.kind !== 'final') return draft;
  const finals = labelsOf(listLabels(target), 'final').filter(l => l.state === 'responded' && (l.label === label || l.round < parsed.round))
    .sort((a, b) => (a.label === label ? -1 : b.label === label ? 1 : (b.round - a.round) || (b.attempt - a.attempt)));
  for (const l of finals) {
    const reply = tryReadJson(ompPaths(target, l.label).response);
    if (!reply?.design_brief) continue;
    const d = ideaDesignFromReply(record, { ...reply, title: reply.title ?? draft.title }, l.label);
    if (d.title !== draft.title) return refuse(`${l.label} 的歌名《${d.title}》与草稿的《${draft.title}》不同`, '改歌名要重新查重和评审：开新一轮 draft（--label draft-rN），或让主创保持原歌名（新 label 重试）');
    return { ...d, draft_label: draft.draft_label, design_label: l.label };
  }
  return draft;
}
/** The user's sentence and the optional settings that came with it (what the draft prompt shows; the title is the writer's job unless the user named one). */
export const ideaSentenceLines = (idea: IdeaInfo): string[] => [`一句话想法（用户原话）：${idea.text}`, `用户指定的歌名：${idea.title_hint ?? '（没有指定，歌名由主创起）'}`, `风格提示：${idea.style_hint ?? '（没有，由主创定）'}`, `语言：${idea.language}`];
/** The song's title in idea mode: the first dossier's, else the latest draft's proposal, else the one the user named; null while nothing proposed one. */
export function ideaTitleOf(target: Target, record: any): string | null {
  const stored = storedIdeaDesign(target);
  if (stored) return stored.title;
  const draft = latestResponded(labelsOf(listLabels(target), 'draft'));
  const proposed = draft ? tryReadJson(ompPaths(target, draft.label).response)?.title : undefined;
  return typeof proposed === 'string' && proposed.trim() ? pyStrip(proposed) : record?.title ?? null;
}
/** The design as the prompts show it to the writer (and the reviewers read it back in the dossier): the user's sentence plus the writer's own design_brief. */
export function ideaDesignText(d: IdeaDesign): string {
  const source = d.design_label ? `主创在定稿 ${d.design_label} 里按评审意见更新的设计（design_brief）：` : '主创在草稿里提出的设计（design_brief）：';
  const lines = [...ideaSentenceLines(d.idea), '', source, `- 歌名：${d.title}`, `- 速度：${d.bpm} BPM`];
  for (const key of IDEA_BRIEF_TEXT_KEYS) lines.push(`- ${key}：${d.design[key]}`);
  return lines.join('\n') + '\n';
}
export const DESIGN_HEADING_CONFIRMED = '已定稿设计（用户已确认）';
export const DESIGN_HEADING_IDEA = '设计（主创从用户的一句话想法起草，经两位评审审阅；用户没有确认过这份设计）';
export const ensureDirs = (target: Target): void => { mkdirSync(target.omp, { recursive: true }); mkdirSync(target.consensus, { recursive: true }); };

// ---- labels ---------------------------------------------------------------------------------------------------------------------------
const LABEL = /^(draft|final|revise)(?:-r(\d+))?(?:-(\d+))?$/;
export interface ParsedLabel { kind: Kind; round: number; attempt: number; label: string }
/** `<kind>[-rN][-k]`: N is the review round (N>=2), k the OMP attempt inside the round (k>=2). Anything else is not a label. */
export function parseLabel(label: string): ParsedLabel | null {
  const m = LABEL.exec(label);
  if (!m) return null;
  const round = m[2] === undefined ? 1 : Number(m[2]), attempt = m[3] === undefined ? 1 : Number(m[3]);
  if ((m[2] !== undefined && round < 2) || (m[3] !== undefined && attempt < 2)) return null;
  return { kind: m[1] as Kind, round, attempt, label };
}
export const labelOf = (kind: Kind, round: number, attempt = 1): string => `${kind}${round > 1 ? `-r${round}` : ''}${attempt > 1 ? `-${attempt}` : ''}`;
export const roundLabel = (kind: Kind, round: number): string => labelOf(kind, round, 1);

export function ompPaths(target: Target, label: string) {
  const host = join(target.creative, 'host'), d = existsSync(join(host, `${label}-author.json`)) ? host : target.omp, f = (suffix: string) => join(d, `${label}-${suffix}`);
  return { prompt: f('prompt.txt'), meta: f('prompt.meta.json'), events: f('events.jsonl'), stderr: f('stderr.txt'), sessions: f('sessions'), run: f('run.json'), response: f('response.json'),
    raw: f('raw.txt'), proof: f('model-proof.json'), lock: f('omp.lock'), overlay: join(d, 'run-overlay.yml') };
}

export function pidAlive(pid: unknown): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === 'EPERM'; }
}
export type OmpLabelState = 'prompt_only' | 'responded' | 'failed' | 'in_progress' | 'unknown';
export interface LabelInfo extends ParsedLabel {
  state: OmpLabelState;
  reason?: string;
  /** failed only: the event stream is complete, so `omp --recover` may still extract a reply */
  recoverable?: boolean;
  has: { prompt: boolean; meta: boolean; events: boolean; run: boolean; response: boolean; raw: boolean; proof: boolean; lock: boolean };
  warnings: string[];
}
const OMP_SUFFIX = /^((?:draft|final|revise)(?:-r\d+)?(?:-\d+)?)-(prompt\.txt|prompt\.meta\.json|events\.jsonl|stderr\.txt|sessions|run\.json|response\.json|raw\.txt|model-proof\.json|omp\.lock)$/;

export function labelInfo(target: Target, parsed: ParsedLabel): LabelInfo {
  const p = ompPaths(target, parsed.label), has = {
    prompt: existsSync(p.prompt), meta: existsSync(p.meta), events: existsSync(p.events), run: existsSync(p.run), response: existsSync(p.response),
    raw: existsSync(p.raw), proof: existsSync(p.proof), lock: existsSync(p.lock),
  };
  const info: LabelInfo = { ...parsed, state: 'prompt_only', has, warnings: [] };
  const author = join(target.creative, 'host', `${parsed.label}-author.json`);
  if (existsSync(author)) {
    try {
      const record = MusicHostAuthorRecord.parse(readJson(author)), response = readJson(p.response);
      if (record.declaration.label !== parsed.label || record.declaration.response_sha256 !== sha256File(p.response)
        || record.declaration.generation_sha256 !== sha256(canonicalCreativeJson(creativeWriterGeneration(response)))) throw Error('host source changed');
      info.state = 'responded'; info.warnings.push('host_agent_provider_unverified');
    } catch { info.state = 'failed'; info.reason = 'host_author_source_invalid'; }
    return info;
  }
  const run = has.run ? tryReadJson(p.run) : undefined, lock = has.lock ? tryReadJson(p.lock) : undefined;
  const technical = (): string | undefined => {
    if (!run) return undefined;
    if (run.outcome && run.outcome !== 'ok') return String(run.outcome);
    if (run.validation && run.validation.ok === false) return String(run.validation.code ?? 'validation_failed');
    if (typeof run.exit_code === 'number' && run.exit_code !== 0) return 'exit_nonzero';
    return undefined;
  };
  // The OMP child may outlive a host that ended and still finish its reply: the label is in progress while either process lives.
  if (has.lock && creativeOmpLockAlive(lock)) { info.state = 'in_progress'; return info; }
  if (has.lock && !run && !has.response) { info.state = 'unknown'; info.reason = 'lock_orphaned'; return info; }
  if (has.response) {
    const failure = technical();
    if (failure) { info.state = 'failed'; info.reason = failure; }
    else info.state = 'responded';
    if (!has.run) info.warnings.push(`response_without_run_record:${parsed.label}`);
    // The reply must be what OMP returned: danzhutai's reply was edited by hand after OMP, which is visible here and only warned.
    const proof = has.proof ? tryReadJson(p.proof) : undefined;
    try { if (proof?.response_sha256 && proof.response_sha256 !== sha256File(p.response)) info.warnings.push(`response_edited_after_omp:${parsed.label}`); } catch { /* unreadable response is reported elsewhere */ }
    try { if (has.events && proof?.source_events_sha256 && proof.source_events_sha256 !== sha256File(p.events)) info.warnings.push(`events_changed_after_omp:${parsed.label}`); } catch { /* ignore */ }
    try { if (has.prompt && run?.prompt_sha256 && run.prompt_sha256 !== sha256File(p.prompt)) info.warnings.push(`prompt_changed_after_run:${parsed.label}`); } catch { /* ignore */ }
    return info;
  }
  if (has.run) {
    if (!creativeOmpTerminalEvidence(run, p.events)) { info.state = 'unknown'; info.reason = 'process_outcome_unknown'; info.recoverable = eventsClosed(p.events); return info; }
    info.state = 'failed'; info.reason = technical() ?? (has.raw ? 'invalid_json' : 'no_response');
    info.recoverable = has.events && eventsClosed(p.events);
    return info;
  }
  if (has.events) {
    info.state = 'unknown'; info.reason = 'events_without_run_record'; info.recoverable = eventsClosed(p.events);
    return info;
  }
  info.state = 'prompt_only';
  return info;
}

export interface LabelListing { labels: LabelInfo[]; unrecognized: string[] }
export function listLabels(target: Target): LabelListing {
  const seen = new Set<string>(), unrecognized: string[] = [];
  if (existsSync(target.omp)) {
    for (const name of readdirSync(target.omp)) {
      if (name === 'run-overlay.yml') continue;
      const m = OMP_SUFFIX.exec(name);
      if (m && parseLabel(m[1]!)) seen.add(m[1]!);
      else unrecognized.push(`omp/${name}`);
    }
  }
  const host = join(target.creative, 'host');
  if (existsSync(host)) for (const name of readdirSync(host)) { const m = /^(.*)-author\.json$/.exec(name); if (m && parseLabel(m[1]!)) seen.add(m[1]!); }
  const labels = [...seen].map(l => parseLabel(l)!).sort((a, b) => a.kind.localeCompare(b.kind) || a.round - b.round || a.attempt - b.attempt).map(p => labelInfo(target, p));
  return { labels, unrecognized };
}
export const labelsOf = (listing: LabelListing, kind: Kind): LabelInfo[] => listing.labels.filter(l => l.kind === kind);
export const rounds = (labels: LabelInfo[]): number[] => [...new Set(labels.map(l => l.round))].sort((a, b) => a - b);
/** The newest label that carries a usable reply. */
export const latestResponded = (labels: LabelInfo[]): LabelInfo | undefined => [...labels].filter(l => l.state === 'responded').sort((a, b) => a.round - b.round || a.attempt - b.attempt).at(-1);
/** Rounds that produced a reply count as review rounds; technical failures (no reply) never do. */
export const reviewRounds = (labels: LabelInfo[]): number[] => rounds(labels.filter(l => l.state === 'responded'));

// ---- auto-state references ------------------------------------------------------------------------------------------------------------
/** Paths an auto run holds on creative files (rounds and the frozen identity). Overwriting any of them would change what was rendered or is about to be. */
export function autoReferencedPaths(runRoot: string): Set<string> {
  const out = new Set<string>(), state = tryReadJson(join(runRoot, 'auto-state.json'));
  if (!state || typeof state !== 'object') return out;
  const add = (v: unknown) => { if (typeof v === 'string' && v) out.add(pathKey(v)); };
  for (const r of Array.isArray(state.rounds) ? state.rounds : []) { add(r?.dossier_path); add(r?.source?.dossier_path); add(r?.source?.style_path); add(r?.source?.lyrics_path); }
  add(state.identity?.dossier?.path); add(state.identity?.style?.path); add(state.identity?.lyrics?.path);
  return out;
}
export const isReferencedByAuto = (runRoot: string, path: string): boolean => autoReferencedPaths(runRoot).has(pathKey(path));
/** Refuses to touch creative files an auto run already uses. */
export function assertNotRendered(target: Target, paths: string[], what: string): void {
  const referenced = autoReferencedPaths(target.runRoot);
  for (const p of paths) if (referenced.has(pathKey(p))) refuse(`${rel(p, target.repo)} 已被 auto-state 引用（该版本已进入渲染），不能${what}`, '已渲染的版本只能经 acp music-create revise-init 开新的返修版本');
}

// ---- reviewers' receipts ----------------------------------------------------------------------------------------------------------------
export const receiptFile = (target: Target, agent: string, stage: Stage): string => join(target.consensus, `${agent}-${stage}.json`);
const RECEIPT_NAME = new RegExp(`^(.+)-(${MUSIC_CREATE_STAGES.join('|')})\\.json$`);
/** Reviewer ids found in a consensus directory (file names `<agent_id>-<stage>.json`). */
export function inferAgents(consensusDir: string): string[] {
  if (!existsSync(consensusDir)) return [];
  const ids = new Set<string>();
  for (const name of readdirSync(consensusDir)) { const m = RECEIPT_NAME.exec(name); if (m) ids.add(m[1]!); }
  return [...ids].sort();
}
/** `--agents A,B` or the ids the files name; more than two is ambiguous and the caller must say who the reviewers are. */
export function agentsOf(flags: Flags, target: Target, dir: string = target.consensus): string[] {
  const given = flagString(flags, 'agents');
  if (given !== undefined) {
    const ids = given.split(',').map(s => s.trim()).filter(Boolean);
    if (ids.length !== 2 || ids[0] === ids[1]) return refuse('--agents 需要两个不同的 agent_id（A,B）', '例如 --agents a374c3a4585feea27,abcb9182a259db378');
    return ids;
  }
  const ids = inferAgents(dir);
  if (ids.length > 2) return refuse(`${rel(dir, target.repo)} 里有 ${ids.length} 个评审 id（${ids.join('、')}）`, '用 --agents A,B 指定本版的两位评审');
  return ids;
}

export interface StageReceipt { agent: string; stage: Stage; path: string; state: 'missing' | 'invalid' | 'ok'; data?: any; sha?: string; mtimeMs?: number; problems: string[] }
export function readStageReceipt(target: Target, agent: string, stage: Stage, dir: string = target.consensus): StageReceipt {
  const path = join(dir, `${agent}-${stage}.json`), base: StageReceipt = { agent, stage, path, state: 'missing', problems: [] };
  if (!existsSync(path)) return base;
  try {
    const bytes = readFileSync(path), data = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
    const parsed = MusicCreativeReviewerReceipt.safeParse(data);
    const problems: string[] = [];
    if (data?.agent_id !== agent || data?.stage !== stage) problems.push(`${agent}/${stage}: agent_id 或 stage 与文件名不符`);
    else if (!parsed.success) problems.push(`${agent}/${stage}: ${parsed.error.issues.slice(0, 3).map(i => `${i.path.join('.') || '(root)'} ${i.message}`).join('；')}`);
    return { ...base, state: problems.length ? 'invalid' : 'ok', data, sha: sha256(bytes), mtimeMs: statSync(path).mtimeMs, problems };
  } catch (e) {
    return { ...base, state: 'invalid', problems: [`${agent}/${stage}: 不是合法 JSON（${String((e as Error).message).slice(0, 80)}）`] };
  }
}

/** JSON Pointer lookup as the Python preflight does it (list indexes, ~1 and ~0 escapes). Undefined when it does not resolve. */
export function resolvePointer(doc: unknown, pointer: unknown): unknown {
  if (typeof pointer !== 'string' || !pointer.startsWith('/')) return undefined;
  let value: any = doc;
  for (const raw of pointer.slice(1).split('/')) {
    const key = raw.replaceAll('~1', '/').replaceAll('~0', '~');
    if (Array.isArray(value)) { if (!/^\d+$/.test(key) || Number(key) >= value.length) return undefined; value = value[Number(key)]; }
    else if (value && typeof value === 'object' && Object.hasOwn(value, key)) value = value[key];
    else return undefined;
  }
  return value;
}
/** Per dimension, the dossier areas its evidence must point into (creative_preflight.py evidence_requirements). */
export const EVIDENCE_AREAS: Record<string, string[]> = { prosody: ['rhyme', 'word_tones'], motif: ['singability', 'melody'], harmony: ['melody/tonal_plan'], arrangement: ['harmonic_instruments'] };
export const pointsInto = (pointers: string[], area: string): boolean => pointers.some(p => p === `/design/${area}` || p.startsWith(`/design/${area}/`));
/** Dimensions whose evidence misses a required dossier area. */
export function areaGaps(review: any[]): string[] {
  return review.filter(r => EVIDENCE_AREAS[r?.dimension]).filter(r => {
    const pointers = (Array.isArray(r.evidence) ? r.evidence : []).map((e: any) => e?.pointer).filter((p: unknown): p is string => typeof p === 'string');
    return EVIDENCE_AREAS[r.dimension]!.some(area => !pointsInto(pointers, area));
  }).map(r => r.dimension);
}

export interface FinalReviewCheck { errors: string[]; warnings: string[]; scores: Record<string, number> | null; blocking: any[]; stale: boolean; gaps: string[] }
/** final_review: exactly the eight dimensions, scores 1/2/3, a reason each, evidence that resolves in the current unfrozen dossier (quote is a substring, never under /review). */
export function checkFinalReview(data: any, unfrozen: any, lyricsSha: string | null, agent: string): FinalReviewCheck {
  const errors: string[] = [], warnings: string[] = [], review: any[] = Array.isArray(data?.review) ? data.review : [];
  const blocking = Array.isArray(data?.blocking) ? data.blocking : [];
  let stale = false;
  if (typeof data?.reviewed_lyrics_sha256 === 'string') { if (lyricsSha && data.reviewed_lyrics_sha256 !== lyricsSha) stale = true; }
  else warnings.push(`final_review_unbound:${agent}`);
  const dims = review.map(r => r?.dimension);
  if (review.length !== 8 || new Set(dims).size !== 8 || !dims.every((d: unknown) => typeof d === 'string' && DIMENSIONS.includes(d))) errors.push(`${agent}: final_review.review 须恰好覆盖 ${DIMENSIONS.join('、')}`);
  const scores: Record<string, number> = {};
  for (const r of review) {
    const dim = String(r?.dimension);
    if (!Number.isInteger(r?.score) || ![1, 2, 3].includes(r.score)) { errors.push(`${agent}/${dim}: score 须为 1、2 或 3`); continue; }
    scores[dim] = r.score;
    if (typeof r.reason !== 'string' || !r.reason.trim()) errors.push(`${agent}/${dim}: reason 不能为空`);
    const evidence: any[] = Array.isArray(r.evidence) ? r.evidence : [];
    if (!evidence.length) errors.push(`${agent}/${dim}: 须给出 evidence`);
    for (const e of evidence) {
      const where = `${agent}/${dim}`;
      if (typeof e?.pointer !== 'string' || e.pointer.startsWith('/review')) { errors.push(`${where}: evidence 指针无效或指向 /review`); continue; }
      const value = resolvePointer(unfrozen, e.pointer);
      if (typeof value !== 'string') errors.push(`${where}: 指针 ${e.pointer} 在当前 unfrozen 档案里不存在或不是文本`);
      else if (typeof e.quote !== 'string' || !e.quote || !value.includes(e.quote)) errors.push(`${where}: quote 不是 ${e.pointer} 的原文子串`);
    }
  }
  const gaps = areaGaps(review);
  if (gaps.length) warnings.push(`${agent}: ${gaps.join('、')} 的 evidence 没有指到要求的设计区域`);
  return { errors, warnings, scores: Object.keys(scores).length === 8 ? scores : null, blocking, stale, gaps };
}
/** The reviewers' merged scores (lower of the two) and the sum used to pick the best round. */
export function mergeScores(a: Record<string, number>, b: Record<string, number>): { merged: Record<string, number>; total: number } {
  const merged = Object.fromEntries(DIMENSIONS.map(d => [d, Math.min(a[d]!, b[d]!)]));
  return { merged, total: Object.values(merged).reduce((s, v) => s + v, 0) };
}

export interface ApprovalCheck { agree: boolean; stale: boolean; problems: string[] }
export function checkApproval(data: any, title: string, digest: string, lyricsSha: string | null, strictLyrics: boolean, agent: string): ApprovalCheck {
  const problems: string[] = [];
  const objections = Array.isArray(data?.unresolved_objections) ? data.unresolved_objections.length : 0;
  const agree = data?.decision === 'agree' && objections === 0;
  if (!agree) problems.push(`${agent}: 没有同意（decision=${data?.decision}，未解决异议 ${objections} 条）`);
  let stale = false;
  if (!(Array.isArray(data?.approved_briefs) && data.approved_briefs.some((b: any) => b?.title === title && b?.brief_sha256 === digest))) { stale = true; problems.push(`${agent}: 认可的不是当前 Brief（应为 ${digest}）`); }
  if (typeof data?.approved_lyrics_sha256 === 'string') { if (lyricsSha && data.approved_lyrics_sha256 !== lyricsSha) { stale = true; problems.push(`${agent}: 认可的不是当前歌词（应为 ${lyricsSha}）`); } }
  else if (strictLyrics) { stale = true; problems.push(`${agent}: approval 缺 approved_lyrics_sha256`); }
  return { agree, stale, problems };
}

/** Copies of receipts kept when a new review round starts: consensus/history/<label>/. */
export const historyDir = (target: Target, label: string): string => join(target.consensus, 'history', label);
export const bestOfPath = (target: Target, kind: Kind): string => join(target.creative, kind === 'draft' ? 'best_of.draft.json' : 'best_of.json');
export const posixRel = (path: string, target: Target): string => toPosix(rel(path, target.repo));
export { resolve };
