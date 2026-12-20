import { machineConfig } from '../machine-config.ts';
/** `acp music-eval cover-provenance --song S [--slug L] [--releases-dir D] [--covers-dir C | --runs-dir R]` (effect read, nothing written).
 *
 * Checks the whole origin of a release cover, link by link, and lists every break instead of stopping at the first one:
 *   1. release_cover     the cover file of the release package: its bytes match the SHA the manifest recorded, and it is a 3000x3000 JPEG;
 *   2. candidate_record  a candidate of cover-candidates.json (written by `music-eval cover-candidates`) whose 3000x3000 JPEG has exactly those bytes;
 *   3. candidate_source  the generation note of that candidate (prompt, model, generated_at) and its source image: source_sha256 equals the source file's bytes;
 *   4. user_choice       the cover the user picked on the song pipeline page, read through the P4 `music-eval cover-choice` view (no route of its own),
 *                        names this same file, candidate and cover run.
 * Exit 0 only when all four hold; 2 with the breaks otherwise. A Runtime that cannot be reached is not a break of the chain (ADAPTER_UNAVAILABLE, exit 6). */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PlatformError } from '@acp/contract';
import { MusicCoverProvenanceReport, MUSIC_COVER_PROVENANCE_SCHEMA } from '@acp/contract/music';

import type { MusicCoverProvenanceBreak } from '@acp/contract/music';

import { runMusicView } from './views.ts';
import type { ViewApi, ViewFlags } from './views.ts';

const COVER_SIZE = 3000;
const SLUG = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const SONG_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const SHA = /^[a-f0-9]{64}$/;
const sha = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');
const stripBom = (text: string): string => (text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text);
const str = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value : null);
const short = (value: unknown): string => (typeof value === 'string' ? value.slice(0, 12) : String(value));

export const defaultReleasesDir = machineConfig().releasesDir;
export const defaultRunsDir = fileURLToPath(new URL('../../../../runtime-data/music-auto', import.meta.url));

/** Width and height of a baseline/progressive JPEG from its start-of-frame marker; null when the bytes are not a JPEG. */
export function jpegSize(bytes: Buffer): { width: number; height: number } | null {
  if (bytes.length < 4 || bytes[0] !== 0xFF || bytes[1] !== 0xD8) return null;
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xFF) return null;
    const marker = bytes[offset + 1]!;
    if (marker === 0xFF) { offset += 1; continue; }
    if (marker === 0xD8 || (marker >= 0xD0 && marker <= 0xD7) || marker === 0x01) { offset += 2; continue; }
    if (marker === 0xD9 || marker === 0xDA) return null;
    const length = bytes.readUInt16BE(offset + 2);
    if (length < 2) return null;
    if (marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
      if (offset + 9 > bytes.length) return null;
      return { height: bytes.readUInt16BE(offset + 5), width: bytes.readUInt16BE(offset + 7) };
    }
    offset += 2 + length;
  }
  return null;
}

const readJson = (path: string): { value: any } | { error: string } => {
  try { return { value: JSON.parse(stripBom(readFileSync(path, 'utf8'))) }; } catch (e) { return { error: String((e as Error).message ?? e).slice(0, 160) }; }
};
/** A file inside `dir` only (no escaping through `..` or an absolute path elsewhere). */
const insideDir = (dir: string, value: string): string | null => {
  const path = resolve(dir, value), rel = relative(resolve(dir), path);
  return rel && !rel.startsWith('..') && !isAbsolute(rel) ? path : null;
};
const isFile = (path: string): boolean => { try { return statSync(path).isFile(); } catch { return false; } };

type Report = MusicCoverProvenanceReport;
type Chain = Report['chain'];

export interface CoverProvenanceDeps { api: ViewApi; releasesDir: string; runsDir: string }
export interface CoverProvenanceOutcome { report: Report; exit_code: 0 | 2 }

/** The release folder bound to `song` (acp_binding.song_id) when --slug is not given. */
function findSlug(song: string, releasesDir: string): { slug: string | null; problem: string | null } {
  const bound: string[] = [];
  if (existsSync(releasesDir)) for (const entry of readdirSync(releasesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifest = readJson(join(releasesDir, entry.name, 'metadata', 'release_manifest.json'));
    if ('value' in manifest && manifest.value?.acp_binding?.song_id === song) bound.push(entry.name);
  }
  if (bound.length === 1) return { slug: bound[0]!, problem: null };
  if (bound.length === 0) return { slug: null, problem: `发行目录里没有绑定歌曲 ${song} 的发行包（${releasesDir}）；用 --slug 指定` };
  return { slug: null, problem: `多个发行包绑定了歌曲 ${song}（${bound.join('、')}）；用 --slug 指定其一` };
}

/** cover-candidates.json of the song: --covers-dir, else the covers folder of the one run_root whose auto-state.json names the song. */
function findCandidateRecord(song: string, flags: ViewFlags, runsDir: string): { path: string | null; problem: string | null } {
  const explicit = typeof flags['covers-dir'] === 'string' ? flags['covers-dir'] : undefined;
  if (explicit !== undefined) {
    const path = join(resolve(explicit), 'cover-candidates.json');
    return isFile(path) ? { path, problem: null } : { path: null, problem: `封面候选目录里没有 cover-candidates.json：${resolve(explicit)}` };
  }
  const found: string[] = [];
  if (existsSync(runsDir)) for (const entry of readdirSync(runsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const state = readJson(join(runsDir, entry.name, 'auto-state.json'));
    const record = join(runsDir, entry.name, 'covers', 'cover-candidates.json');
    if ('value' in state && state.value?.song_id === song && isFile(record)) found.push(record);
  }
  if (found.length === 1) return { path: found[0]!, problem: null };
  if (found.length === 0) return { path: null, problem: `找不到歌曲 ${song} 的 cover-candidates.json（在 ${runsDir} 的各 run_root 里按 auto-state.json 的 song_id 查找）；用 --covers-dir <R>/covers 指定` };
  return { path: null, problem: `多个 run_root 登记了歌曲 ${song} 的封面候选：${found.join('、')}；用 --covers-dir 指定其一` };
}

export async function buildCoverProvenance(flags: ViewFlags, deps: CoverProvenanceDeps): Promise<CoverProvenanceOutcome> {
  const text = (name: string): string | undefined => { const v = flags[name]; return typeof v === 'string' && v ? v : undefined; };
  const song = text('song');
  if (song === undefined || !SONG_ID.test(song)) throw new PlatformError('VALIDATION_FAILED', 'cover-provenance 需要 --song <song_id>', 'acp help music-eval cover-provenance', 422);
  const releasesDir = resolve(text('releases-dir') ?? deps.releasesDir), runsDir = resolve(text('runs-dir') ?? deps.runsDir);
  const breaks: MusicCoverProvenanceBreak[] = [], routes: string[] = [];
  const chain: Chain = { release_cover: null, candidate: null, source: null, user_choice: null };
  const links: Report['links'] = [];
  const fail = (link: MusicCoverProvenanceBreak['link'], code: string, message: string) => { breaks.push({ link, code, message }); };
  const count = (link: MusicCoverProvenanceBreak['link']) => breaks.filter(b => b.link === link).length;
  const close = (link: MusicCoverProvenanceBreak['link'], okDetail: string, skipped?: string) => {
    links.push({ link, ok: skipped === undefined && count(link) === 0, detail: skipped ?? (count(link) === 0 ? okDetail : breaks.filter(b => b.link === link).map(b => b.message).join('；')) });
  };

  // ---- 1. the cover file of the release package ---------------------------------------------------------------------------------------------------------
  let slug = text('slug') ?? null, versionId: string | null = null, manifest: any = null, releaseDir: string | null = null;
  if (slug !== null && !SLUG.test(slug)) throw new PlatformError('VALIDATION_FAILED', '--slug 只允许字母、数字、下划线和连字符（首字符为字母或数字）', 'acp help music-eval cover-provenance', 422);
  if (slug === null) { const found = findSlug(song, releasesDir); slug = found.slug; if (found.problem) fail('release_cover', 'release_not_found', found.problem); }
  let coverSha: string | null = null, coverBytes: Buffer | null = null;
  if (slug !== null) {
    releaseDir = join(releasesDir, slug);
    const manifestPath = ['metadata/release_manifest.json', 'manifest.json'].map(p => join(releaseDir!, p)).find(isFile);
    const parsed = manifestPath ? readJson(manifestPath) : { error: '没有 metadata/release_manifest.json' };
    if ('error' in parsed) fail('release_cover', 'release_manifest_unreadable', `发行清单读不到（${releaseDir}）：${parsed.error}`);
    else {
      manifest = parsed.value;
      versionId = str(manifest?.acp_binding?.version_id);
      if (manifest?.acp_binding?.song_id !== undefined && manifest.acp_binding.song_id !== song)
        fail('release_cover', 'release_other_song', `发行包 ${slug} 绑定的歌曲是 ${manifest.acp_binding.song_id}，不是 ${song}`);
      const entry = manifest?.release_assets?.cover_artwork?.platform_master_3000;
      const rel = typeof entry === 'string' ? entry : str(entry?.path) ?? str(entry?.filename);
      const recorded = typeof entry === 'object' && entry !== null && typeof entry.sha256 === 'string' ? entry.sha256 : null;
      if (!rel) fail('release_cover', 'release_cover_unrecorded', '发行清单没有登记封面（release_assets.cover_artwork.platform_master_3000）');
      else {
        const path = insideDir(releaseDir, rel.includes('/') || rel.includes('\\') ? rel : join('artwork', rel));
        const provenanceSource = str(entry?.provenance?.source);
        if (path === null) fail('release_cover', 'release_cover_outside', `封面路径越出发行目录：${rel}`);
        else if (!isFile(path)) fail('release_cover', 'release_cover_missing', `发行包里没有封面文件：${path}`);
        else {
          coverBytes = readFileSync(path); coverSha = sha(coverBytes);
          const size = jpegSize(coverBytes);
          chain.release_cover = { path: relative(releaseDir, path).split(sep).join('/'), sha256: coverSha, recorded_sha256: recorded !== null && SHA.test(recorded) ? recorded : null, size_bytes: coverBytes.length, width: size?.width ?? null, height: size?.height ?? null, provenance_source: provenanceSource };
          if (recorded === null || !SHA.test(recorded)) fail('release_cover', 'release_cover_sha_unrecorded', '发行清单没有登记封面的 SHA256，封面来源无法绑定到字节');
          else if (recorded !== coverSha) fail('release_cover', 'release_cover_bytes_changed', `封面文件字节（${short(coverSha)}…）与发行清单登记的 SHA（${short(recorded)}…）不符：封面被改动或替换`);
          if (!size || size.width !== COVER_SIZE || size.height !== COVER_SIZE) fail('release_cover', 'release_cover_not_3000_jpeg', `发行封面不是 ${COVER_SIZE}×${COVER_SIZE} 的 JPEG（${size ? `${size.width}×${size.height}` : '不是 JPEG'}）`);
        }
      }
    }
  }
  close('release_cover', `发行封面 ${chain.release_cover?.path ?? ''} 的字节与清单登记的 SHA 一致，是 ${COVER_SIZE}×${COVER_SIZE} JPEG`);

  // ---- 2. the registered candidate (cover-candidates.json) ----------------------------------------------------------------------------------------------
  let record: any = null, recordPath: string | null = null, candidate: any = null, recordDir: string | null = null;
  const located = findCandidateRecord(song, flags, runsDir);
  if (located.path === null) fail('candidate_record', 'candidate_record_not_found', located.problem!);
  else {
    recordPath = located.path; recordDir = resolve(recordPath, '..');
    const parsed = readJson(recordPath);
    if ('error' in parsed) fail('candidate_record', 'candidate_record_unreadable', `cover-candidates.json 读不到：${parsed.error}`);
    else {
      record = parsed.value;
      if (record?.schema !== 'music-cover-candidates-file-v1' || !Array.isArray(record?.candidates)) fail('candidate_record', 'candidate_record_invalid', 'cover-candidates.json 不是 music-cover-candidates-file-v1 格式');
      else if (record.song_id !== song) fail('candidate_record', 'candidate_record_other_song', `cover-candidates.json 属于歌曲 ${record.song_id}，不是 ${song}`);
      else if (coverSha === null) fail('candidate_record', 'release_cover_unavailable', '发行封面字节不可用，无法在候选里找对应的那张');
      else {
        candidate = record.candidates.find((c: any) => c?.sha256 === coverSha) ?? null;
        if (candidate === null) fail('candidate_record', 'candidate_not_registered', `发行封面（${short(coverSha)}…）不是 cover-candidates.json 登记的任何候选（已登记：${record.candidates.map((c: any) => `${c?.candidate_id}=${short(c?.sha256)}…`).join('、') || '无'}）`);
      }
    }
  }
  if (candidate !== null && record !== null && recordDir !== null) {
    const file = str(candidate.file), jpegPath = file && basename(file) === file ? insideDir(recordDir, file) : null;
    const runKey = str(record.run_key);
    chain.candidate = { candidate_id: String(candidate.candidate_id), material_id: String(candidate.material_id ?? ''), sha256: candidate.sha256, file: file ?? '', record_path: recordPath!, run_key: runKey };
    if (!str(candidate.material_id)) fail('candidate_record', 'candidate_material_missing', `候选 ${candidate.candidate_id} 没有登记的素材编号 material_id`);
    if (jpegPath === null || !isFile(jpegPath)) fail('candidate_record', 'candidate_jpeg_missing', `候选 ${candidate.candidate_id} 的 ${COVER_SIZE}×${COVER_SIZE} JPEG 不在封面候选目录里：${file ?? '(未登记文件名)'}`);
    else {
      const bytes = readFileSync(jpegPath), size = jpegSize(bytes);
      if (sha(bytes) !== candidate.sha256) fail('candidate_record', 'candidate_jpeg_changed', `候选 ${candidate.candidate_id} 的 JPEG 字节（${short(sha(bytes))}…）与 cover-candidates.json 登记的 SHA（${short(candidate.sha256)}…）不符`);
      if (!size || size.width !== COVER_SIZE || size.height !== COVER_SIZE || candidate.width !== COVER_SIZE || candidate.height !== COVER_SIZE)
        fail('candidate_record', 'candidate_jpeg_not_3000', `候选 ${candidate.candidate_id} 不是 ${COVER_SIZE}×${COVER_SIZE} 的 JPEG`);
    }
    if (runKey !== `covers:${song}`) fail('candidate_record', 'candidate_run_key_mismatch', `cover-candidates.json 的 run_key 是 ${runKey ?? '(空)'}，应为 covers:${song}`);
    const digest = str(record.provenance_file?.sha256), summaryDigest = str(record.provenance?.cover_provenance_sha256);
    if (!digest || digest !== summaryDigest) fail('candidate_record', 'record_provenance_digest_mismatch', '来源说明文件的 SHA（provenance_file.sha256）与封面候选摘要里的 cover_provenance_sha256 不一致');
    else if (typeof record.provenance_file?.path === 'string' && isFile(record.provenance_file.path) && sha(readFileSync(record.provenance_file.path)) !== digest)
      fail('candidate_record', 'provenance_file_changed', `来源说明文件 ${record.provenance_file.path} 的字节已不是登记时的 SHA（${short(digest)}…）`);
    const summary = (record.page_summary?.candidates ?? []).find((c: any) => c?.candidate_id === candidate.candidate_id);
    if (!summary || summary.sha256 !== candidate.sha256 || summary.material_id !== candidate.material_id || summary.source_sha256 !== candidate.source_sha256 || summary.prompt !== candidate.prompt)
      fail('candidate_record', 'record_page_summary_mismatch', `候选 ${candidate.candidate_id} 在 cover-candidates.json 的 page_summary 里缺失或与候选条目不一致`);
  }
  close('candidate_record', `候选 ${chain.candidate?.candidate_id ?? ''} 登记在 ${recordPath ?? ''}，JPEG 字节与发行封面相同`, candidate === null && count('candidate_record') === 0 ? '未核验' : undefined);

  // ---- 3. the generation note and the source image ----------------------------------------------------------------------------------------------------
  if (candidate !== null && recordDir !== null) {
    const prompt = str(candidate.prompt), model = str(candidate.model), generatedAt = str(candidate.generated_at);
    for (const [name, value] of [['prompt', prompt], ['model', model], ['generated_at', generatedAt]] as const)
      if (value === null) fail('candidate_source', 'source_note_incomplete', `候选 ${candidate.candidate_id} 的来源说明缺少 ${name}`);
    if (generatedAt !== null && (Number.isNaN(Date.parse(generatedAt)) || !/(Z|[+-]\d{2}:\d{2})$/.test(generatedAt)))
      fail('candidate_source', 'source_note_invalid_time', `候选 ${candidate.candidate_id} 的 generated_at 不是带时区的时间：${generatedAt}`);
    const sourceFile = str(candidate.source?.file), recordedSource = str(candidate.source_sha256);
    let matches = false;
    if (!recordedSource || !SHA.test(recordedSource)) fail('candidate_source', 'source_sha_unrecorded', `候选 ${candidate.candidate_id} 没有登记 source_sha256`);
    else if (sourceFile === null || basename(sourceFile) !== sourceFile) fail('candidate_source', 'source_file_unrecorded', `候选 ${candidate.candidate_id} 没有登记源图文件名`);
    else {
      const sourcePath = insideDir(recordDir, sourceFile);
      if (sourcePath === null || !isFile(sourcePath)) fail('candidate_source', 'source_file_missing', `候选 ${candidate.candidate_id} 的源图 ${sourceFile} 不在封面候选目录里`);
      else {
        const actual = sha(readFileSync(sourcePath));
        matches = actual === recordedSource && (candidate.source?.sha256 === undefined || candidate.source.sha256 === recordedSource);
        if (!matches) fail('candidate_source', 'source_sha_mismatch', `候选 ${candidate.candidate_id} 的 source_sha256（${short(recordedSource)}…）不是源图 ${sourceFile} 的字节（实际 ${short(actual)}…）`);
      }
    }
    chain.source = { file: sourceFile ?? '', sha256: recordedSource !== null && SHA.test(recordedSource) ? recordedSource : null, prompt: prompt ?? '', model: model ?? '', generated_at: generatedAt ?? '', source_bytes_match: matches };
  }
  close('candidate_source', `来源说明完整（${chain.source?.model ?? ''}，${chain.source?.generated_at ?? ''}），source_sha256 与源图字节一致`, candidate === null ? '未核验（上游缺环）' : undefined);

  // ---- 4. the cover the user picked on the page (the P4 cover-choice view) ----------------------------------------------------------------------------
  const view = await runMusicView('cover-choice', { song, ...(versionId !== null ? { version: versionId } : {}) }, deps.api);
  routes.push(...view.routes);
  const data: any = view.data ?? {}, chosen = data.cover ?? null;
  if (chosen === null) fail('user_choice', 'user_choice_missing', str(data.note) ?? '用户还没有在页面「保存发行选择」选定封面');
  else {
    const sameCover = coverSha !== null && chosen.sha256 === coverSha;
    if (coverSha !== null && !sameCover) fail('user_choice', 'user_choice_other_cover', `用户在页面选的封面（${short(chosen.sha256)}…）不是发行包里的封面（${short(coverSha)}…）`);
    if (candidate !== null) {
      if (chosen.material_id !== candidate.material_id) fail('user_choice', 'user_choice_material_mismatch', `用户选的素材 ${chosen.material_id} 不是登记候选 ${candidate.candidate_id} 的素材 ${candidate.material_id}`);
      if (chosen.candidate_id !== candidate.candidate_id) fail('user_choice', 'user_choice_candidate_mismatch', `用户选的是候选 ${chosen.candidate_id}，发行封面对应候选 ${candidate.candidate_id}`);
      if (chosen.covers_run_key !== (record?.run_key ?? null)) fail('user_choice', 'user_choice_run_mismatch', `用户选择记录的封面候选批次 ${chosen.covers_run_key} 不是 cover-candidates.json 的 ${record?.run_key}`);
      if (chosen.cover_provenance_sha256 !== (record?.provenance?.cover_provenance_sha256 ?? null))
        fail('user_choice', 'user_choice_provenance_mismatch', `用户选择记录的来源说明摘要（${short(chosen.cover_provenance_sha256)}…）与 cover-candidates.json 的（${short(record?.provenance?.cover_provenance_sha256)}…）不符`);
    }
    // the audio candidate the choice was made on must be the release's finalized master
    const binding = manifest?.acp_binding;
    if (data.candidate && binding && ((str(binding.audio_sha256) && data.candidate.sha256 !== binding.audio_sha256) || (str(binding.audio_material_id) && data.candidate.material_id !== binding.audio_material_id)))
      fail('user_choice', 'user_choice_other_master', '用户的封面选择是针对另一版母带做的，不是这个发行包绑定的定稿母带');
    // what the release manifest recorded about the cover when it was prepared from that choice
    const prepared = typeof manifest?.release_assets?.cover_artwork?.platform_master_3000 === 'object' ? manifest.release_assets.cover_artwork.platform_master_3000.provenance : null;
    if (prepared && prepared.source === 'song_pipeline_page_release_choice') {
      const mismatched = [['candidate_id', chosen.candidate_id], ['covers_run_key', chosen.covers_run_key], ['cover_provenance_sha256', chosen.cover_provenance_sha256]]
        .filter(([key, value]) => prepared[key as string] !== value).map(([key]) => key);
      if (prepared.release_choice?.sha256 !== chosen.sha256 || (data.choice_id && prepared.release_choice?.choice_id !== data.choice_id)) mismatched.push('release_choice');
      if (mismatched.length) fail('user_choice', 'release_provenance_mismatch', `发行清单封面登记的来源（${mismatched.join('、')}）与用户在页面的选择不一致`);
    }
    // the page's own copy of the candidates: if it still holds this cover run, it has to agree with the record
    let pageState: 'matched' | 'run_replaced' | 'missing' = 'missing';
    const run = data.cover_candidates;
    if (run && run.run_key === chosen.covers_run_key && run.provenance?.cover_provenance_sha256 === chosen.cover_provenance_sha256) {
      const shown = (run.candidates ?? []).find((c: any) => c?.material_id === chosen.material_id && c?.sha256 === chosen.sha256);
      if (!shown) fail('user_choice', 'page_candidate_missing', '页面上的封面候选批次里已找不到用户选的那张');
      else if (candidate !== null && (shown.source_sha256 !== candidate.source_sha256 || shown.prompt !== candidate.prompt))
        fail('user_choice', 'page_candidate_mismatch', '页面上的封面候选（prompt 或 source_sha256）与 cover-candidates.json 不一致');
      else pageState = 'matched';
    } else if (run) pageState = 'run_replaced';
    if (SHA.test(String(chosen.sha256)) && SHA.test(String(chosen.cover_provenance_sha256)) && typeof chosen.material_id === 'string' && typeof chosen.candidate_id === 'string' && typeof chosen.covers_run_key === 'string')
      chain.user_choice = { choice_id: str(data.choice_id), chosen_at: str(data.chosen_at), candidate_id: chosen.candidate_id, material_id: chosen.material_id, sha256: chosen.sha256,
        covers_run_key: chosen.covers_run_key, cover_provenance_sha256: chosen.cover_provenance_sha256, page_candidates: pageState };
    else fail('user_choice', 'user_choice_incomplete', '页面的封面选择记录缺少 sha256、material_id、candidate_id、covers_run_key 或 cover_provenance_sha256');
  }
  close('user_choice', `用户在页面选了候选 ${chain.user_choice?.candidate_id ?? ''}，与登记候选和发行封面一致`);

  const report = MusicCoverProvenanceReport.parse({ schema: MUSIC_COVER_PROVENANCE_SCHEMA, song_id: song, slug, version_id: versionId, state: breaks.length === 0 ? 'complete' : 'broken',
    links, breaks, chain, routes, read_only: true, external_submission: false, model_calls: 0 });
  return { report, exit_code: breaks.length === 0 ? 0 : 2 };
}

/** CLI entry: flags only; the Runtime client comes from index.ts (the same fail-fast one the other views use). */
export async function runMusicCoverProvenance(flags: ViewFlags, api: ViewApi): Promise<CoverProvenanceOutcome> {
  return buildCoverProvenance(flags, { api, releasesDir: defaultReleasesDir, runsDir: defaultRunsDir });
}
