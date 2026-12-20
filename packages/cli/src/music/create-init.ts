/** `acp music-create init` and `brief-sha`.
 * init extracts one song's confirmed design (a section of the design document plus the structured design) into <run_root>/creative. It is idempotent:
 * the same title and the same document change nothing, so the brief (which embeds design_doc.path) cannot drift under a running song.
 * `init --idea "<one sentence>"` is the other start (docs/product-spec.md 1.1): no design document; the creative dir records the idea (and the optional
 * title, style hint and language), and the OMP lead writer proposes title, theme, style and structure in its draft, which the two reviewers judge. */
import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { MUSIC_SONG_KEY_PATTERN } from '@acp/contract/music';

import { creativeBriefSha256 } from './creative-consensus.ts';
import { readMusicReleasePolicy } from './release-strategy.ts';
import { autoReferencedPaths, resolveTarget } from './create-core.ts';
import {
  type Flags, type MusicCreateDeps, deepEqual, defaultMusicCreateRunsDir, flagString, localIsoSeconds, nowOf, pyResolve, pySplitLines, pyStrip, readJson, readText, refuse, rel, repoOf, requireFlag,
  sha256, sha256File, tryReadJson, writeFileAtomic, writeJsonAtomic,
} from './create-util.ts';

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const VERDICTS = ['ok', 'caution', 'avoid', 'unknown'] as const;
export type Verdict = typeof VERDICTS[number];

export function titleOf(flags: Flags): string {
  const inline = flagString(flags, 'title'), file = flagString(flags, 'title-file');
  if ((inline === undefined) === (file === undefined)) return refuse('--title 与 --title-file 须给且只给一个', '中文标题建议用 --title-file <UTF-8 文件>，避免命令行编码问题');
  const title = inline !== undefined ? inline : pyStrip(readText(file!).replace(/^\uFEFF/, ''));
  if (!title.trim()) return refuse('标题为空', '给出歌名');
  return title;
}

/** Design-document section `### Sxx 《title》` up to the next `##`/`###` heading (Python doc_section). */
export function docSection(text: string, title: string): { slot: string; section: string } {
  const lines = pySplitLines(text), head = new RegExp('^###\\s+(S\\d+)\\s*《' + escapeRegExp(title) + '》');
  const start = lines.findIndex(line => head.test(line));
  if (start < 0) return refuse(`设计文档里没有《${title}》这一节（形如 "### S02 《${title}》"）`, '核对 --design-doc 与歌名');
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) if (lines[i]!.startsWith('### ') || lines[i]!.startsWith('## ')) { end = i; break; }
  return { slot: head.exec(lines[start]!)![1]!, section: pyStrip(lines.slice(start, end).join('\n')) + '\n' };
}

/** Files below dir whose name passes `test`, in Python sorted(rglob) order (compared part by part, case-folded like Windows paths). */
export function findFiles(dir: string, test: (name: string) => boolean): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const full = join(d, entry.name);
      if (entry.isDirectory()) walk(full); else if (test(entry.name)) out.push(full);
    }
  };
  if (existsSync(dir) && statSync(dir).isDirectory()) walk(dir);
  const parts = (p: string) => p.replaceAll('\\', '/').toLowerCase().split('/');
  return out.sort((a, b) => {
    const pa = parts(a), pb = parts(b);
    for (let i = 0; i < Math.min(pa.length, pb.length); i++) if (pa[i] !== pb[i]) return pa[i]! < pb[i]! ? -1 : 1;
    return pa.length - pb.length;
  });
}

export interface CollisionRef { path: string; sha256: string; verdict: Verdict }
const verdictOf = (v: unknown): Verdict => (VERDICTS as readonly string[]).includes(v as string) ? v as Verdict : 'unknown';
/** The platform title-collision evidence of one title in one report: its path, bytes and the report's own verdict for that title. */
export function collisionFrom(file: string, title: string, repo: string): CollisionRef | undefined {
  const data = tryReadJson(file);
  const entry = Array.isArray(data?.titles) ? data.titles.find((t: any) => t?.title === title) : undefined;
  return entry ? { path: rel(file, repo), sha256: sha256File(file), verdict: verdictOf(entry.verdict) } : undefined;
}
/** `--collision-file`, then <creative>/title-collision.json, then the design evidence directory: the first report that names the title. */
function collisionEvidence(title: string, explicit: string | undefined, creativeDir: string, evidenceDir: string, repo: string): CollisionRef | null {
  if (explicit !== undefined) {
    if (!existsSync(explicit)) return refuse(`--collision-file 不存在：${explicit}`, '核对路径，或用 acp music-eval title-check --platforms --out 生成');
    return collisionFrom(explicit, title, repo) ?? refuse(`${explicit} 里没有《${title}》的查重结果`, '用 acp music-eval title-check --platforms 为这首歌生成');
  }
  const own = join(creativeDir, 'title-collision.json');
  if (existsSync(own)) { const found = collisionFrom(own, title, repo); if (found) return found; }
  for (const file of findFiles(evidenceDir, n => /collision.*\.json$/i.test(n))) {
    const found = collisionFrom(file, title, repo);
    if (found) return found;
  }
  return null;
}
function structuredDesign(evidenceDir: string, title: string, repo: string): { design: any; path: string } {
  for (const file of findFiles(evidenceDir, n => n.toLowerCase() === 'design-final.json')) {
    const hit = (readJson(file).songs ?? []).find((s: any) => s?.title === title);
    if (hit) return { design: hit, path: file };
  }
  return refuse(`${rel(evidenceDir, repo)} 里没有《${title}》的结构化设计（design-final.json）`, '核对 --design-evidence 与歌名');
}

// ---- the one-sentence start ---------------------------------------------------------------------------------------------------------------------
const LANGUAGE_NAMES: Record<string, string[]> = {
  zh: ['zh', 'zh-cn', '中文', '汉语', '国语', '普通话', 'chinese', 'mandarin'], en: ['en', '英文', '英语', 'english'], ja: ['ja', '日文', '日语', 'japanese'],
  ko: ['ko', '韩文', '韩语', 'korean'], yue: ['yue', '粤语', '广东话', 'cantonese'],
};
export const IDEA_MAX_CHARS = 500;
/** The idea sentence: `--idea` or `--idea-file`; undefined when neither is given (the design-document start). */
export function ideaOf(flags: Flags): string | undefined {
  if (flags.idea === true) return refuse('--idea 需要一句话', '例：--idea "雨夜里没人接的电话"；中文想法建议用 --idea-file <UTF-8 文件>，避免命令行编码问题');
  const inline = flagString(flags, 'idea'), file = flagString(flags, 'idea-file');
  if (inline === undefined && file === undefined) return undefined;
  if (inline !== undefined && file !== undefined) return refuse('--idea 与 --idea-file 只能给一个', '中文想法建议用 --idea-file <UTF-8 文件>');
  const text = pyStrip(inline !== undefined ? inline : readText(file!).replace(/^\uFEFF/, ''));
  if (!text) return refuse('一句话想法为空', '写一句话：这首歌讲什么、给谁听');
  if ([...text].length > IDEA_MAX_CHARS) return refuse(`想法太长（最多 ${IDEA_MAX_CHARS} 字）：--idea 只收一句话`, '较长的完整设计请用 --design-doc 模式');
  return text;
}
function languageOf(flags: Flags): string {
  const given = flagString(flags, 'language');
  if (flags.language === true) return refuse('--language 需要一个值', `可用：${Object.keys(LANGUAGE_NAMES).join('、')}（默认 zh）`);
  if (given === undefined) return 'zh';
  const folded = pyStrip(given).toLowerCase(), found = Object.entries(LANGUAGE_NAMES).find(([, names]) => names.includes(folded));
  return found ? found[0] : refuse(`不支持的语言「${given}」`, `可用：${Object.keys(LANGUAGE_NAMES).join('、')}（默认 zh）`);
}

function runIdeaInit(flags: Flags, deps: MusicCreateDeps | undefined, idea: string) {
  const repo = repoOf(deps);
  if (flags['design-doc'] !== undefined || flags['design-evidence'] !== undefined) return refuse('--idea 不与 --design-doc / --design-evidence 同用', '一句话起手不需要设计文档；要按设计文档做歌，去掉 --idea');
  const hasTitle = flags.title !== undefined || flags['title-file'] !== undefined, title = hasTitle ? titleOf(flags) : null;
  const styleRaw = flagString(flags, 'style-hint');
  if (flags['style-hint'] === true) return refuse('--style-hint 需要一个值', '例：--style-hint "木吉他民谣，男声"');
  const styleHint = styleRaw === undefined ? null : pyStrip(styleRaw) || null, language = languageOf(flags);
  const key = flagString(flags, 'key') ?? `i${sha256(idea + '\n' + (title ?? '')).slice(0, 10)}`;
  if (!MUSIC_SONG_KEY_PATTERN.test(key)) return refuse('key 须为小写字母数字连字符，最多24个字符', '如 yuye、ye-gui；不给 --key 时由想法自动生成');
  const runsDir = resolve(flagString(flags, 'runs-dir') ?? defaultMusicCreateRunsDir(deps));
  const policyPath = resolve(flagString(flags, 'policy') ?? join(repo, 'docs', 'music-qishui-douyin-policy.json'));
  if (!existsSync(policyPath)) return refuse(`策略文件不存在：${policyPath}`, '核对 --policy');
  const policy = readMusicReleasePolicy(policyPath);
  const reference = policy.creative_direction?.reference;
  if (!reference) return refuse('策略文件缺 creative_direction.reference', '新创作需要带创作方向的策略（docs/music-qishui-douyin-policy.json）');
  if ((policy.creative_consensus as any)?.lead_designer?.executor !== 'host_agent' && !(policy.creative_consensus as any)?.lead_designer?.verified_selector) return refuse('策略文件缺 creative_consensus.lead_designer.verified_selector', 'OMP 主创的模型只读这一项，不写死在命令里');

  const runRoot = pyResolve(join(runsDir, key)), creative = join(runRoot, 'creative'), designJson = join(creative, 'design.json');
  const existing = existsSync(designJson) ? readJson(designJson) : undefined;
  if (existing && existing.mode !== 'idea') return refuse(`${rel(runRoot, repo)} 已属于另一首歌《${existing.title}》（按设计文档做的）；换一个 key`, '每首歌用自己的 run_root');
  const idea_record = { text: idea, title_hint: title, style_hint: styleHint, language };
  if (existing && !deepEqual(existing.idea, idea_record) && (existing.idea?.text !== idea || (existing.idea?.title_hint ?? null) !== title)) {
    return refuse(`${rel(runRoot, repo)} 已属于另一个想法「${String(existing.idea?.text).slice(0, 40)}」`, '不给 --key 时由想法自动生成 key；要重做同一个想法的另一首歌，指定新的 --key');
  }
  const warnings: string[] = [];
  const collision = title ? collisionEvidence(title, flagString(flags, 'collision-file') ? resolve(flagString(flags, 'collision-file')!) : undefined, creative, join(creative, 'no-evidence-dir'), repo) : null;
  if (title && collision?.verdict === 'avoid') return refuse(`平台查重证据显示《${title}》已有热门同名歌曲（verdict=avoid，${collision.path}）`, '换歌名，或不指定歌名让主创起；确需保留须由用户决定并重新生成查重证据');
  if (title && collision?.verdict === 'caution') warnings.push(`标题《${title}》查重结论是 caution：有较热的同名歌曲或热门前缀匹配（${collision.path}）`);
  if (title && collision?.verdict === 'unknown') warnings.push(`标题《${title}》查重结论是 unknown：平台数据缺失（${collision.path}）`);
  if (title && !collision) warnings.push('没有找到这首歌的平台查重证据：运行 acp music-eval title-check --platforms --out <R>/creative/title-collision.json 后重跑 init');
  if (!title) warnings.push('歌名由主创起：草稿回复后，把歌名写进 UTF-8 文件，运行 acp music-eval title-check --title-file <歌名.txt> --platforms --out <R>/creative/title-collision.json 查重（avoid 要换名，caution/unknown 交用户决定）');

  const dossierExists = [join(creative, 'creative-dossier.unfrozen.json'), join(creative, 'creative-dossier.json')].some(existsSync);
  const rendered = autoReferencedPaths(runRoot).size > 0;
  const result = (state: 'initialized' | 'already_initialized' | 'updated') => ({
    schema: 'music-create-init-result-v1' as const, ok: true as const, state, mode: 'idea' as const, run_root: rel(runRoot, repo), creative: rel(creative, repo), key, slot: 'idea',
    /** 0 = not decided: the lead writer picks the tempo in the draft (design_brief.bpm). */
    bpm: 0, idea: idea_record, title_collision_check: collision, ...(warnings.length ? { warnings } : {}),
    next: (policy.creative_consensus as any)?.lead_designer?.executor === 'host_agent'
      ? { command: null, why: '当前Agent直接起草完整host-song-final-v1；先建或沿用创作项目，再music-create author登记，不调用OMP' }
      : { command: `acp music-create prompt --run-root ${rel(runRoot, repo)} --kind draft`, why: '历史创作策略：准备草稿提示' },
  });
  if (existing) {
    if (deepEqual(existing.idea, idea_record) && (!collision || existing.title_collision_check?.sha256 === collision.sha256)) return result('already_initialized');
    if (dossierExists || rendered) {
      if (deepEqual(existing.idea, idea_record)) { warnings.push('新的查重证据没有写入已有的 design.json（档案已生成）'); return result('already_initialized'); }
      return refuse(`想法的补充设定（风格提示、语言）已变化，但 ${rel(creative, repo)} 已生成档案或已渲染`, '换一个 key 重新做，或由用户确认后手工处理');
    }
  }
  const record = {
    schema: 'make-song-design-v1', mode: 'idea', title, key, slot: 'idea', bpm: null, started_at: existing?.started_at ?? localIsoSeconds(nowOf(deps)),
    idea: idea_record, design_doc: null, structured_design: null, design: {}, title_collision_check: collision,
    direction_reference: existing?.direction_reference ?? reference, policy: existing?.policy ?? { path: rel(policyPath, repo), sha256: sha256File(policyPath) },
  };
  writeFileAtomic(join(creative, 'design.md'), `# 一句话想法\n\n${idea}\n\n- 用户指定的歌名：${title ?? '没有指定，由主创起'}\n- 风格提示：${styleHint ?? '没有，由主创定'}\n- 语言：${language}\n`);
  writeJsonAtomic(designJson, record);
  mkdirSync(join(creative, 'omp'), { recursive: true }); mkdirSync(join(creative, 'consensus'), { recursive: true });
  return result(existing ? 'updated' : 'initialized');
}

export function runInit(flags: Flags, deps?: MusicCreateDeps) {
  const idea = ideaOf(flags);
  if (idea !== undefined) return runIdeaInit(flags, deps, idea);
  if (flags['style-hint'] !== undefined || flags.language !== undefined) return refuse('--style-hint、--language 只用于 --idea 起手', '按设计文档起手时，风格和语言来自设计');
  const repo = repoOf(deps), title = titleOf(flags), key = requireFlag(flags, 'key');
  if (!MUSIC_SONG_KEY_PATTERN.test(key)) return refuse('key 须为小写字母数字连字符，最多24个字符', '如 lixi、yuzhi-yuanliang');
  const docPath = resolve(requireFlag(flags, 'design-doc')), evidenceDir = resolve(requireFlag(flags, 'design-evidence'));
  if (!existsSync(docPath)) return refuse(`设计文档不存在：${docPath}`, '核对 --design-doc');
  if (!existsSync(evidenceDir)) return refuse(`设计证据目录不存在：${evidenceDir}`, '核对 --design-evidence');
  const runsDir = resolve(flagString(flags, 'runs-dir') ?? defaultMusicCreateRunsDir(deps));
  const policyPath = resolve(flagString(flags, 'policy') ?? join(repo, 'docs', 'music-qishui-douyin-policy.json'));
  if (!existsSync(policyPath)) return refuse(`策略文件不存在：${policyPath}`, '核对 --policy');
  const policy = readMusicReleasePolicy(policyPath);
  const reference = policy.creative_direction?.reference;
  if (!reference) return refuse('策略文件缺 creative_direction.reference', '新创作需要带创作方向的策略（docs/music-qishui-douyin-policy.json）');
  if ((policy.creative_consensus as any)?.lead_designer?.executor !== 'host_agent' && !(policy.creative_consensus as any)?.lead_designer?.verified_selector) return refuse('策略文件缺 creative_consensus.lead_designer.verified_selector', 'OMP 主创的模型只读这一项，不写死在命令里');

  const { slot, section } = docSection(readText(docPath), title);
  const { design, path: designPath } = structuredDesign(evidenceDir, title, repo);
  const bpm = /(\d{2,3})\s*BPM/.exec(section) ?? /(\d{2,3})\s*BPM/.exec(JSON.stringify(design));
  if (!bpm) return refuse('设计里找不到速度（xx BPM）', '设计文档该节或结构化设计里须写明 xx BPM');

  const runRoot = pyResolve(join(runsDir, key)), creative = join(runRoot, 'creative'), designJson = join(creative, 'design.json');
  const existing = existsSync(designJson) ? readJson(designJson) : undefined;
  if (existing && existing.title !== title) return refuse(`${rel(runRoot, repo)} 已属于另一首歌《${existing.title}》；换一个 key`, '每首歌用自己的 run_root');
  const collision = collisionEvidence(title, flagString(flags, 'collision-file') ? resolve(flagString(flags, 'collision-file')!) : undefined, creative, evidenceDir, repo);
  const warnings: string[] = [];
  if (collision?.verdict === 'avoid') return refuse(`平台查重证据显示《${title}》已有热门同名歌曲（verdict=avoid，${collision.path}）`, '换歌名；确需保留须由用户决定并重新生成查重证据');
  if (collision?.verdict === 'caution') warnings.push(`标题《${title}》查重结论是 caution：有较热的同名歌曲或热门前缀匹配（${collision.path}）`);
  if (collision?.verdict === 'unknown') warnings.push(`标题《${title}》查重结论是 unknown：平台数据缺失（${collision.path}）`);
  if (!collision) warnings.push('没有找到这首歌的平台查重证据：运行 acp music-eval title-check --platforms --out <R>/creative/title-collision.json 后重跑 init');

  const docSha = sha256File(docPath);
  const result = (state: 'initialized' | 'already_initialized' | 'updated', record: any) => ({
    schema: 'music-create-init-result-v1' as const, ok: true as const, state, run_root: rel(runRoot, repo), creative: rel(creative, repo), slot: record.slot as string, bpm: record.bpm as number,
    title_collision_check: record.title_collision_check ?? null, ...(warnings.length ? { warnings } : {}),
  });
  const ensureDirs = () => { mkdirSync(join(creative, 'omp'), { recursive: true }); mkdirSync(join(creative, 'consensus'), { recursive: true }); };
  const dossierExists = [join(creative, 'creative-dossier.unfrozen.json'), join(creative, 'creative-dossier.json')].some(existsSync);
  const rendered = autoReferencedPaths(runRoot).size > 0;
  if (existing) {
    if (existing.design_doc?.sha256 !== docSha) {
      if (dossierExists || rendered) return refuse(`设计文档已变化（sha256 ${String(existing.design_doc?.sha256).slice(0, 12)} → ${docSha.slice(0, 12)}），但 ${rel(creative, repo)} 已生成档案或已渲染`,
        '设计文档的改动会让 brief 漂移、使评审认可作废：换一个 key 重新做，或由用户确认后手工处理');
      warnings.push('设计文档已变化，档案尚未生成：重写 design.json 和 design.md');
    } else if (!collision || existing.title_collision_check?.sha256 === collision.sha256) {
      // Same song, same document: nothing is written (the brief embeds design_doc.path, so a rewrite could move it).
      return result('already_initialized', existing);
    } else if (dossierExists || rendered) {
      warnings.push('新的查重证据没有写入已有的 design.json（档案已生成）；查重结论只影响 title_candidates 的说明，不影响 brief');
      return result('already_initialized', existing);
    }
  }
  const record = {
    schema: 'make-song-design-v1', title, key, slot, bpm: Number(bpm[1]),
    started_at: existing?.started_at ?? localIsoSeconds(nowOf(deps)),
    design_doc: existing?.design_doc?.sha256 === docSha ? existing.design_doc : { path: rel(docPath, repo), sha256: docSha },
    structured_design: { path: rel(designPath, repo), sha256: sha256File(designPath) },
    design, title_collision_check: collision,
    direction_reference: existing?.direction_reference ?? reference, policy: existing?.policy ?? { path: rel(policyPath, repo), sha256: sha256File(policyPath) },
  };
  if (existing && deepEqual(existing, record)) return result('already_initialized', existing);
  writeFileAtomic(join(creative, 'design.md'), section);
  writeJsonAtomic(designJson, record);
  ensureDirs();
  return result(existing ? 'updated' : 'initialized', record);
}

export function runBriefSha(flags: Flags, deps?: MusicCreateDeps) {
  const file = flagString(flags, 'dossier'), runRoot = flagString(flags, 'run-root');
  if ((file === undefined) === (runRoot === undefined)) return refuse('--dossier 与 --run-root 须给且只给一个', '--dossier <档案路径>，或 --run-root R [--revision K]');
  let path = file;
  if (path === undefined) {
    const target = resolveTarget(flags, deps), frozen = join(target.creative, 'creative-dossier.json'), unfrozen = join(target.creative, 'creative-dossier.unfrozen.json');
    path = existsSync(frozen) ? frozen : unfrozen;
  }
  if (!existsSync(path)) return refuse(`档案不存在：${path}`, '先运行 acp music-create dossier');
  const d = readJson(path), intent = d?.production_intent?.platform_intent;
  if (typeof d?.title !== 'string' || !intent) return refuse(`${path} 缺 title 或 production_intent.platform_intent`, '这不是创作档案');
  return { schema: 'music-create-brief-sha-result-v1' as const, ok: true as const, state: 'computed' as const, brief_sha256: creativeBriefSha256(d.title, intent), title: d.title as string };
}
