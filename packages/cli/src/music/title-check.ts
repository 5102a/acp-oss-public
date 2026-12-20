import { machineConfig } from '../machine-config.ts';
/** `acp music-eval title-check --platforms`: the title against the Runtime's songs, released songs AND the public music platforms.
 * Platform search is the existing script (.agents/skills/music-production/scripts/title_collision_check.py, run with a UTF-8 titles file because Chinese
 * does not survive a Windows command line). Without --platforms the old title-check (music-auto.ts) is untouched. */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { MusicTitleCheckResultV2, MusicTitleCollisionReport } from '@acp/contract/music';
import { PlatformError } from '@acp/contract';
import { normalizeTitle, titleCollisions } from './auto.ts';
import { isConnectionFailure } from '../music-eval.ts';
import { pyStrip, readText, refuse, REPO_ROOT, rel, sha256File, writeFileAtomic } from './create-util.ts';
import { pyResolve } from './create-util.ts';

export type CollisionRunner = (titlesFile: string, outputFile: string) => void;
export interface TitleCheckDeps {
  repo?: string;
  runCollision?: CollisionRunner;
  /** the Runtime's songs; throws when the Runtime cannot be reached */
  runtimeSongs?: () => Promise<Array<{ song_id: string; title: string }>>;
  releaseTitles?: () => Array<{ slug: string; title: string }>;
  baseUrl?: string; dataDir?: string;
}

export function defaultCollisionRunner(repo: string): CollisionRunner {
  return (titlesFile, outputFile) => {
    const script = join(repo, '.agents', 'skills', 'music-production', 'scripts', 'title_collision_check.py');
    const run = spawnSync(machineConfig().python, ['-X', 'utf8', script, '--titles-file', titlesFile, '--output', outputFile],
      { timeout: 120000, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8' });
    if (run.error || run.status !== 0) throw new PlatformError('INTERNAL_ERROR', `平台查重脚本失败：${String(run.error?.message ?? run.stderr).slice(-300)}`, '检查 Python 环境；脚本只用标准库，需要联网', 500);
  };
}

export function titleFromFlags(flags: Record<string, string | boolean>): string {
  const inline = typeof flags.title === 'string' ? flags.title : undefined, file = typeof flags['title-file'] === 'string' ? flags['title-file'] : undefined;
  if ((inline === undefined) === (file === undefined)) return refuse('title-check 需要 --title <标题> 或 --title-file <UTF-8 文件>（二选一）', '中文标题建议用 --title-file');
  const title = pyStrip(inline ?? readText(file!).replace(/^\uFEFF/, ''));
  return title || refuse('标题为空', '给出歌名');
}

export async function runTitleCheckPlatforms(flags: Record<string, string | boolean>, deps: TitleCheckDeps = {}) {
  const repo = deps.repo ?? REPO_ROOT, title = titleFromFlags(flags), songId = typeof flags.song === 'string' ? flags.song : undefined;
  const out = typeof flags.out === 'string' ? flags.out : undefined, runRoot = typeof flags['run-root'] === 'string' ? flags['run-root'] : undefined;
  if (out !== undefined && runRoot !== undefined) return refuse('--out 与 --run-root 只能给一个', '--out 给文件路径；--run-root R 写入 <R>/creative/title-collision.json');
  const target = out !== undefined ? resolve(out) : runRoot !== undefined ? join(pyResolve(runRoot), 'creative', 'title-collision.json') : null;

  // Runtime songs and released songs (the same rule as the plain title-check).
  let songs: Array<{ song_id: string; title: string }> = [], runtimeError: string | undefined;
  const runtime: { checked: boolean; collisions: string[]; error?: string } = { checked: false, collisions: [] };
  try { songs = await (deps.runtimeSongs ?? (async () => {
    const { DOCTOR_TIMEOUT_MS } = await import('./auto.ts'), { failFastRuntimeApi } = await import('../runtime-client.ts');
    const api = failFastRuntimeApi(deps.baseUrl ?? machineConfig().runtimeUrl, DOCTOR_TIMEOUT_MS);
    return (await api.music.pipelineSongs()).songs.map(s => ({ song_id: String(s.song_id), title: String(s.title ?? '') }));
  }))(); runtime.checked = true; }
  catch (e) { runtimeError = isConnectionFailure(e) ? 'Runtime 不可达' : String(e instanceof Error ? e.message : e).slice(0, 200); runtime.error = runtimeError; }
  let released: Array<{ slug: string; title: string }> = [];
  try {
    released = (deps.releaseTitles ?? (() => []))();
    if (!deps.releaseTitles) { const { localDoctorDeps } = await import('./auto.ts'); released = (await localDoctorDeps({ dataDir: deps.dataDir ?? machineConfig().dataDir })).releaseTitles(); }
  } catch { released = []; }
  const hits = titleCollisions(title, { songs, releases: released, ownSongId: songId ?? null });
  runtime.collisions = hits.filter(h => h.startsWith('Runtime歌曲'));
  const releasedHits = hits.filter(h => h.startsWith('已发行'));

  // Public platforms.
  const dir = mkdtempSync(join(tmpdir(), 'acp-title-collision-'));
  let report: ReturnType<typeof MusicTitleCollisionReport.parse>, entry: any;
  try {
    const titles = join(dir, 'titles.txt'), output = join(dir, 'collision.json');
    writeFileSync(titles, title + '\n', 'utf8');
    (deps.runCollision ?? defaultCollisionRunner(repo))(titles, output);
    report = MusicTitleCollisionReport.parse(JSON.parse(readFileSync(output, 'utf8').replace(/^\uFEFF/, '')));
    entry = report.titles.find(t => t.title === title);
    if (!entry) throw new PlatformError('INTERNAL_ERROR', `查重报告里没有《${title}》`, '核对 title_collision_check.py 的输出', 500);
    if (target) writeFileAtomic(target, JSON.stringify(report, null, 2) + '\n');
  } finally { try { rmSync(dir, { recursive: true, force: true }); } catch { /* temp dir */ } }

  const verdict = entry.verdict as 'ok' | 'caution' | 'avoid' | 'unknown';
  const collided = runtime.collisions.length > 0 || releasedHits.length > 0;
  const exit_code = collided || verdict === 'avoid' ? 2 : verdict === 'caution' || verdict === 'unknown' || !runtime.checked ? 21 : 0;
  return MusicTitleCheckResultV2.parse({
    schema: 'music-title-check-result-v2', ok: exit_code === 0, title, normalized: normalizeTitle(title), exit_code, verdict, runtime, released: { collisions: releasedHits },
    platforms: { verdict, same_title: Array.isArray(entry.same_title) ? entry.same_title.length : 0, report: target ? rel(target, repo) : null, ...(target ? { report_sha256: sha256File(target) } : {}) },
    detail: collided ? `标题「${title}」与 ${[...runtime.collisions, ...releasedHits].join('、')} 重名`
      : verdict === 'avoid' ? `平台上已有热门同名歌曲（verdict=avoid）` : verdict === 'caution' ? '平台上有较热的同名歌曲或热门前缀匹配（caution）：由用户决定是否保留'
      : verdict === 'unknown' ? '平台数据缺失（unknown）：不能当作通过' : !runtime.checked ? `Runtime 未核对（${runtimeError}）：在制歌曲重名没有检查` : '未与在制、已发行歌曲及平台热门歌曲重名',
  });
}
