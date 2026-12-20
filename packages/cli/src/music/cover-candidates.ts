/** `acp music-eval cover-candidates --song <song_id> --dir <dir> --provenance <json> [--candidate-ids a,b]`: the cover choices of one listening session.
 *
 * <dir> holds the generated images a.*, b.*, c.* (and optionally d.*), or the explicit 1..4 candidate ids from a/b/c/d, PNG or JPEG, square and at least 1024 px. Each is converted once with ffmpeg
 * (lanczos) to a 3000×3000 baseline JPEG (`-q:v 2`, about JPEG quality 95) kept as <dir>/<id>.3000.jpg, registered as a project image material
 * (type_id image, MIME image/jpeg, metadata source `music_cover_candidate`), recorded in <dir>/cover-candidates.json (refs + provenance + the provenance
 * file's SHA-256) and pushed to the song pipeline page as covers:<song_id>, where the user picks one ("选这张") and saves the release choice.
 *
 * The provenance file (written by whoever generated the images) is
 *   {"generator"?: string, "files": {"a": {"prompt", "model", "generated_at", "source_sha256"}, "b": {...}, "c": {...}}}
 * keyed by candidate id (or file name); `source_sha256` must be the SHA-256 of that very file. No model is called here. Re-running with the same bytes
 * is idempotent (same JPEG reused, same material returned by the Runtime's content dedup, same record). */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import type { HttpCreativePlatformApi } from '@acp/sdk/client';
import type { MusicApi, SongApi } from '@acp/sdk/music';
import { MUSIC_COVER_CANDIDATES_SCHEMA, MusicCoverCandidatesSummary } from '@acp/contract/music';

export const COVER_CANDIDATES_RESULT_SCHEMA = 'music-cover-candidates-result-v1';
export const COVER_CANDIDATES_FILE_SCHEMA = 'music-cover-candidates-file-v1';
export const COVER_CANDIDATES_FILE = 'cover-candidates.json';
export const COVER_MATERIAL_SOURCE = 'music_cover_candidate';
export const COVER_SIZE = 3000, COVER_MIN_INPUT = 1024;
/** The exact conversion (recorded in every record). */
export const COVER_CONVERSION = Object.freeze({ tool: 'ffmpeg', filter: `scale=${COVER_SIZE}:${COVER_SIZE}:flags=lanczos`, codec: 'mjpeg', qscale: 2, quality: 'q:v 2 (about JPEG quality 95)', pix_fmt: 'yuvj420p' });
const IDS = ['a', 'b', 'c', 'd'] as const, REQUIRED = ['a', 'b', 'c'] as const;
type CandidateId = typeof IDS[number];
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const isSha = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const posix = (p: string) => p.split(sep).join('/');
const stripBom = (s: string) => s.charCodeAt(0) === 0xFEFF ? s.slice(1) : s;

class Refusal extends Error { constructor(readonly missing: string, message: string) { super(message); } }
const refuse = (missing: string, message: string): never => { throw new Refusal(missing, message); };

export interface CoverCandidatesArgs { song?: string; dir?: string; provenance?: string; candidateIds?: string[] }
export interface CoverImageTools {
  probe(path: string): { width: number; height: number; codec: string };
  /** src → dest: exactly COVER_CONVERSION (3000×3000 lanczos JPEG). */
  convert(src: string, dest: string): void;
}
/** The Runtime calls of the command: a typed subset of the SDK client (no `pushPipelineRun` = an offline client: nothing is pushed to the page). */
export type CoverCandidatesApi = Pick<HttpCreativePlatformApi, 'registerMaterial'> & { songs: Pick<SongApi, 'get'>; music: Partial<Pick<MusicApi, 'pushPipelineRun'>> };
export interface CoverCandidatesDeps {
  api: CoverCandidatesApi;
  image?: CoverImageTools;
  now?(): string;
}
export interface CoverCandidatesResult {
  schema: typeof COVER_CANDIDATES_RESULT_SCHEMA; state: 'registered' | 'refused'; song_id: string | null; dir: string | null;
  missing?: string[]; message?: string; reused?: boolean;
  record?: { path: string; sha256: string; written: boolean };
  candidates?: Array<{ candidate_id: CandidateId; material_id: string; sha256: string; jpeg: string; source: string }>;
  page_push?: { run_key: string; state: 'pushed' | 'failed' | 'skipped'; reason?: string };
  next?: string; external_submission: false;
}

export function coverCandidatesArgs(flags: Record<string, string | boolean>): CoverCandidatesArgs {
  const value = (name: string) => { if (flags[name] === true) refuse(name, `--${name} 需要一个值`); return typeof flags[name] === 'string' ? String(flags[name]).trim() || undefined : undefined; };
  const rawIds = flags['candidate-ids'];
  const candidateIds = rawIds === undefined ? undefined : validateCandidateIds(typeof rawIds === 'string' ? rawIds.split(',').map(id => id.trim()) : rawIds);
  return { song: value('song'), dir: value('dir'), provenance: value('provenance'), ...(candidateIds === undefined ? {} : { candidateIds }) };
}

function validateCandidateIds(ids: unknown): CandidateId[] {
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > IDS.length || ids.some(id => !(IDS as readonly unknown[]).includes(id)) || new Set(ids).size !== ids.length)
    refuse('candidate-ids', '--candidate-ids 须为 a/b/c/d 中 1..4 个不重复的候选，以逗号分隔（例如 a,b）');
  return ids as CandidateId[];
}

export const defaultCoverImageTools: CoverImageTools = {
  probe(path) {
    const run = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,codec_name', '-of', 'json', path], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
    const stream = run.status === 0 ? (() => { try { return JSON.parse(run.stdout).streams?.[0]; } catch { return undefined; } })() : undefined;
    if (!stream || !Number.isInteger(stream.width) || !Number.isInteger(stream.height)) return refuse('image_probe', `无法用 ffprobe 读取图片尺寸：${path}`);
    return { width: stream.width, height: stream.height, codec: String(stream.codec_name ?? '') };
  },
  convert(src, dest) {
    const run = spawnSync('ffmpeg', ['-v', 'error', '-nostdin', '-y', '-i', src, '-vf', COVER_CONVERSION.filter, '-frames:v', '1', '-c:v', 'mjpeg', '-q:v', String(COVER_CONVERSION.qscale), '-pix_fmt', COVER_CONVERSION.pix_fmt, '-f', 'image2', dest],
      { encoding: 'utf8', windowsHide: true, timeout: 120000 });
    if (run.status !== 0) refuse('convert', `封面 lanczos 转换失败：${String(run.stderr ?? run.error ?? '').slice(0, 300)}`);
  },
};

type ProvenanceEntry = { prompt: string; model: string; generated_at: string; source_sha256: string };
function readProvenance(path: string): { bytes: Buffer; generator: string | null; entry(id: CandidateId, file: string): ProvenanceEntry | undefined; keys: string[] } {
  if (!existsSync(path) || !statSync(path).isFile()) refuse('provenance', `封面来源说明文件不存在：${path}`);
  const bytes = readFileSync(path);
  let doc: any; try { doc = JSON.parse(stripBom(bytes.toString('utf8'))); } catch { refuse('provenance', '封面来源说明不是有效 JSON'); }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || !doc.files || typeof doc.files !== 'object' || Array.isArray(doc.files))
    refuse('provenance', '封面来源说明须为 {"generator"?, "files": {"a": {prompt, model, generated_at, source_sha256}, ...}}');
  if (doc.generator !== undefined && (typeof doc.generator !== 'string' || !doc.generator.trim() || doc.generator.length > 200)) refuse('provenance', 'generator 须为 1..200 字的字符串');
  return { bytes, generator: typeof doc.generator === 'string' ? doc.generator.trim() : null, keys: Object.keys(doc.files), entry: (id, file) => doc.files[id] ?? doc.files[file] };
}

/** Exactly one source per explicit id; omitted ids retain a/b/c required and d optional. Converted JPEGs are excluded. */
function sourceImages(dir: string, candidateIds?: CandidateId[]): Array<{ id: CandidateId; file: string; path: string }> {
  const names = readdirSync(dir).filter(name => statSync(join(dir, name)).isFile());
  const out: Array<{ id: CandidateId; file: string; path: string }> = [];
  for (const id of candidateIds ?? IDS) {
    const matches = names.filter(name => new RegExp(`^${id}\\.(png|jpe?g)$`, 'i').test(name));
    if (matches.length > 1) refuse('dir', `候选 ${id} 有多个源文件（${matches.join('、')}）：每个候选只放一张`);
    if (matches.length === 1) out.push({ id, file: matches[0]!, path: join(dir, matches[0]!) });
    else if (candidateIds || (REQUIRED as readonly string[]).includes(id)) refuse('dir', `目录缺少候选 ${id}.png / ${id}.jpg：${dir}`);
  }
  return out;
}

const canonical = (value: unknown): string => JSON.stringify(sortKeys(value));
const sortKeys = (value: unknown): unknown => Array.isArray(value) ? value.map(sortKeys)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value as object).sort().map(k => [k, sortKeys((value as any)[k])])) : value;

export async function runCoverCandidates(args: CoverCandidatesArgs, deps: CoverCandidatesDeps): Promise<CoverCandidatesResult> {
  const base: CoverCandidatesResult = { schema: COVER_CANDIDATES_RESULT_SCHEMA, state: 'refused', song_id: args.song ?? null, dir: args.dir ? resolve(args.dir) : null, external_submission: false };
  const image = deps.image ?? defaultCoverImageTools, now = deps.now?.() ?? new Date().toISOString();
  try {
    if (!args.song || !ID.test(args.song)) refuse('song', '需要 --song <song_id>');
    if (!args.dir) refuse('dir', '需要 --dir <候选图片目录>（a.*、b.*、c.*）');
    if (!args.provenance) refuse('provenance', '需要 --provenance <来源说明json>（每个文件的 prompt、model、generated_at、source_sha256）');
    const candidateIds = args.candidateIds === undefined ? undefined : validateCandidateIds(args.candidateIds);
    const dir = resolve(args.dir!), songId = args.song!;
    if (!existsSync(dir) || !statSync(dir).isDirectory()) refuse('dir', `候选图片目录不存在：${dir}`);
    const provenancePath = resolve(args.provenance!), provenance = readProvenance(provenancePath), provenanceSha = sha(provenance.bytes);
    const sources = sourceImages(dir, candidateIds);
    const known = new Set(sources.flatMap(s => [s.id, s.file]));
    const extra = provenance.keys.filter(key => !known.has(key));
    if (extra.length) refuse('provenance', `封面来源说明列出了目录里没有的候选：${extra.join('、')}`);

    // ---- every source: its provenance (byte-bound), square, >= 1024 px, PNG/JPEG -------------------------------------------------------------------------
    const checked = sources.map(source => {
      const bytes = readFileSync(source.path), sourceSha = sha(bytes), entry = provenance.entry(source.id, source.file);
      if (!entry || typeof entry !== 'object') refuse('provenance', `封面来源说明缺少候选 ${source.id}（${source.file}）`);
      for (const key of ['prompt', 'model', 'generated_at'] as const) if (typeof entry![key] !== 'string' || !entry![key].trim()) refuse('provenance', `候选 ${source.id} 的来源说明缺少 ${key}`);
      if (entry!.prompt.length > 4000 || entry!.model.length > 200) refuse('provenance', `候选 ${source.id} 的 prompt（≤4000 字）或 model（≤200 字）过长`);
      if (!INSTANT.test(entry!.generated_at) || Number.isNaN(Date.parse(entry!.generated_at))) refuse('provenance', `候选 ${source.id} 的 generated_at 须为带时区的 ISO 时间`);
      if (!isSha(entry!.source_sha256) || entry!.source_sha256 !== sourceSha) refuse('provenance', `候选 ${source.id} 的 source_sha256 不是 ${source.file} 的字节（实际 ${sourceSha.slice(0, 12)}…）`);
      const dims = image.probe(source.path);
      if (!['png', 'mjpeg', 'jpeg'].includes(dims.codec)) refuse('image', `候选 ${source.id} 不是 PNG/JPEG（${dims.codec || '未知编码'}）`);
      if (dims.width !== dims.height) refuse('image', `候选 ${source.id} 不是正方形（${dims.width}×${dims.height}）：不裁切、不拉伸`);
      if (dims.width < COVER_MIN_INPUT) refuse('image', `候选 ${source.id} 只有 ${dims.width}×${dims.height}：至少 ${COVER_MIN_INPUT}×${COVER_MIN_INPUT}`);
      return { ...source, sourceSha, entry: entry!, dims };
    });

    // ---- the song (project) -------------------------------------------------------------------------------------------------------------------------------
    const song = await deps.api.songs.get(songId);
    if (song.song_id !== songId || typeof song.project_id !== 'string') refuse('song', `Runtime 没有歌曲 ${songId}`);
    const projectId: string = song.project_id;
    const recordPath = join(dir, COVER_CANDIDATES_FILE);
    const previous = (() => { try { return existsSync(recordPath) ? JSON.parse(stripBom(readFileSync(recordPath, 'utf8'))) : null; } catch { return null; } })();

    // ---- convert (reused when the kept JPEG is the recorded product of these source bytes) and register ----------------------------------------------------
    const candidates = [];
    for (const c of checked) {
      const jpegPath = join(dir, `${c.id}.${COVER_SIZE}.jpg`);
      const recorded = (previous?.candidates ?? []).find((x: any) => x?.candidate_id === c.id && x?.source?.sha256 === c.sourceSha && canonical(x?.conversion ?? previous?.conversion) === canonical(COVER_CONVERSION));
      if (!(recorded && existsSync(jpegPath) && sha(readFileSync(jpegPath)) === recorded.sha256)) {
        const tmp = join(dir, `.${c.id}.${process.pid}.tmp.jpg`);
        try { image.convert(c.path, tmp); if (!existsSync(tmp)) refuse('convert', `转换没有生成文件：${c.file}`); renameSync(tmp, jpegPath); }
        finally { if (existsSync(tmp)) unlinkSync(tmp); }
      }
      const out = image.probe(jpegPath);
      if (out.width !== COVER_SIZE || out.height !== COVER_SIZE || !['mjpeg', 'jpeg'].includes(out.codec)) refuse('convert', `${c.id}.${COVER_SIZE}.jpg 不是 ${COVER_SIZE}×${COVER_SIZE} JPEG（${out.width}×${out.height} ${out.codec}）`);
      const bytes = readFileSync(jpegPath), jpegSha = sha(bytes);
      // Deterministic metadata (fixed key order): the same bytes register to the same material (Runtime content dedup).
      const metadata = { source: COVER_MATERIAL_SOURCE, song_id: songId, candidate_id: c.id, source_sha256: c.sourceSha, width: COVER_SIZE, height: COVER_SIZE, conversion: COVER_CONVERSION.filter };
      const material = await deps.api.registerMaterial({ type_id: 'image', mime_type: 'image/jpeg', bytes_base64: bytes.toString('base64'), retention_class: 'project', project_id: projectId, metadata_json: metadata });
      if (typeof material.material_id !== 'string' || material.sha256 !== jpegSha || material.mime_type !== 'image/jpeg' || material.type_id !== 'image' || material.project_id !== projectId)
        refuse('register', `登记候选 ${c.id} 后 Runtime 返回的素材与字节不符`);
      candidates.push({ candidate_id: c.id, material_id: material.material_id as string, sha256: jpegSha, width: COVER_SIZE, height: COVER_SIZE, file: `${c.id}.${COVER_SIZE}.jpg`,
        prompt: c.entry.prompt, model: c.entry.model, generated_at: c.entry.generated_at, source_sha256: c.sourceSha,
        source: { file: c.file, sha256: c.sourceSha, width: c.dims.width, height: c.dims.height, codec: c.dims.codec } });
    }

    // ---- page summary (strict) and the record ---------------------------------------------------------------------------------------------------------------
    const models = [...new Set(candidates.map(c => c.model))], latestAt = [...candidates].sort((a, b) => Date.parse(b.generated_at) - Date.parse(a.generated_at))[0]!.generated_at;
    const summaryProvenance = { generator: provenance.generator ?? 'unspecified', model: models.join(' + ').slice(0, 200), generated_at: latestAt, cover_provenance_sha256: provenanceSha };
    const summary = MusicCoverCandidatesSummary.parse({ schema: MUSIC_COVER_CANDIDATES_SCHEMA, provenance: summaryProvenance,
      candidates: candidates.map(c => ({ candidate_id: c.candidate_id, material_id: c.material_id, sha256: c.sha256, width: COVER_SIZE, height: COVER_SIZE, prompt: c.prompt, source_sha256: c.source_sha256 })) });
    const runKey = `covers:${songId}`;
    const body = { schema: COVER_CANDIDATES_FILE_SCHEMA, song_id: songId, project_id: projectId, run_key: runKey, dir: posix(dir),
      provenance_file: { path: posix(provenancePath), sha256: provenanceSha }, provenance: summaryProvenance, conversion: COVER_CONVERSION, candidates, page_summary: summary };
    const same = previous && canonical({ ...previous, created_at: null }) === canonical({ ...body, created_at: null });
    const record = same ? previous : { ...body, created_at: now };
    const recordBytes = Buffer.from(JSON.stringify(record, null, 2) + '\n', 'utf8');
    if (!same) { mkdirSync(dir, { recursive: true }); const tmp = `${recordPath}.${process.pid}.tmp`; writeFileSync(tmp, recordBytes); renameSync(tmp, recordPath); }
    let page_push: NonNullable<CoverCandidatesResult['page_push']>;
    if (!deps.api.music.pushPipelineRun) page_push = { run_key: runKey, state: 'skipped', reason: '离线客户端：未推送页面' };
    else try { await deps.api.music.pushPipelineRun(runKey, { kind: 'cover_candidates', project_id: projectId, song_id: songId, state: 'ready', summary }); page_push = { run_key: runKey, state: 'pushed' }; }
    catch (e) { page_push = { run_key: runKey, state: 'failed', reason: String(e instanceof Error ? e.message : e).slice(0, 300) }; }
    return { ...base, state: 'registered', reused: !!same, record: { path: recordPath, sha256: sha(readFileSync(recordPath)), written: !same },
      candidates: candidates.map(c => ({ candidate_id: c.candidate_id, material_id: c.material_id, sha256: c.sha256, jpeg: join(dir, c.file), source: join(dir, c.source.file) })), page_push,
      next: page_push.state === 'pushed' ? '封面候选已上歌曲页：由用户在试听卡片里「选这张」并保存发行选择；release-prepare 会使用用户选的那张' : '封面候选已登记但页面没有更新：Runtime 可用后重跑本命令（幂等）' };
  } catch (e) {
    if (e instanceof Refusal) return { ...base, state: 'refused', missing: [e.missing], message: e.message };
    throw e;
  }
}

export async function runMusicCoverCandidates(flags: Record<string, string | boolean>, o: { baseUrl: string }): Promise<CoverCandidatesResult> {
  let args: CoverCandidatesArgs;
  try { args = coverCandidatesArgs(flags); } catch (e) { if (e instanceof Refusal) return { schema: COVER_CANDIDATES_RESULT_SCHEMA, state: 'refused', song_id: null, dir: null, missing: [e.missing], message: e.message, external_submission: false }; throw e; }
  const { waitingRuntimeApi } = await import('../runtime-client.ts');
  return runCoverCandidates(args, { api: waitingRuntimeApi(o.baseUrl) });
}
