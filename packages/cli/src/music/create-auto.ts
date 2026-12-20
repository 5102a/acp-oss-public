/** `acp music-create revise-init` (docs/product-spec.md 1.2): the next version's creative directory after the user pressed 不认可 on the song page.
 * It reads the user's reasons from the Runtime's production view (GET /songs/:id/production: round_opened.reasons / note, plus the pronunciation checks of the rejected
 * round), opens <run_root>/revision-K/creative and puts the reasons into the writer's brief (revision-issues.json, read by `prompt --kind revise`). The revision then
 * goes through the usual stages (writer, two reviewers, consensus) and ends in a new `freeze`. Nothing here depends on the retired auto-state.json. */
import { copyFileSync, existsSync, mkdirSync, readdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PlatformError } from '@acp/contract';
import { MusicRevisionIssues, SONG_REJECT_REASON_LABELS, type SongProductionView, creativeWriterResponseRef } from '@acp/contract/music';

import { type Target, targetFor } from './create-core.ts';
import { type FreezeApi, REGISTRATION_FILE, SONG_FILE, type SongRecord } from './create-register.ts';
import {
  type Flags, type MusicCreateDeps, defaultMusicCreateRunsDir, flagString, fromRecorded, jsonText, pyResolve, readJson, refuse, rel, repoOf, sha256, sha256File, tryReadJson, writeJsonAtomic,
} from './create-util.ts';

export interface ReviseDeps extends MusicCreateDeps { api?: Pick<FreezeApi, 'music'> }

const revisionNumbers = (runRoot: string): number[] => existsSync(runRoot)
  ? readdirSync(runRoot).map(n => /^revision-(\d+)$/.exec(n)).filter((m): m is RegExpExecArray => m !== null).map(m => Number(m[1])).sort((a, b) => a - b) : [];

/** The run directory of a song: the given --run-root, else the one under --runs-dir whose creative/song.json names the song. */
function locateRun(flags: Flags, repo: string, deps?: MusicCreateDeps): { runRoot: string; song: SongRecord } {
  const given = flagString(flags, 'run-root'), wanted = flagString(flags, 'song');
  if ((given === undefined) === (wanted === undefined)) return refuse('--run-root 与 --song 须给且只给一个', '--song <song_id>（在 runtime-data/music-auto 里按 song.json 找）或 --run-root <R>');
  if (given !== undefined) {
    if (!existsSync(given)) return refuse(`run_root 不存在：${given}`, '核对路径，或改用 --song <song_id>');
    const runRoot = realpathSync.native(given), song = tryReadJson(join(runRoot, 'creative', SONG_FILE));
    if (!song?.song_id) return refuse(`${rel(join(runRoot, 'creative', SONG_FILE), repo)} 不存在：这首歌还没有登记到 Runtime`, '先完成第一版的 acp music-create freeze（它会造歌并登记创作冻结）');
    return { runRoot, song };
  }
  const explicit = flagString(flags, 'runs-dir'), runsDirs = [...new Set((explicit ? [explicit] : [defaultMusicCreateRunsDir(deps), join(repo, 'runtime-data', 'music-auto')]).map(pyResolve))];
  const found: Array<{ runRoot: string; song: SongRecord }> = [];
  for (const runsDir of runsDirs) if (existsSync(runsDir)) for (const entry of readdirSync(runsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const song = tryReadJson(join(runsDir, entry.name, 'creative', SONG_FILE));
    if (song?.song_id === wanted) found.push({ runRoot: pyResolve(join(runsDir, entry.name)), song });
  }
  if (found.length > 1) return refuse(`${found.length} 个创作目录都登记了歌曲 ${wanted}：${found.map(item => rel(item.runRoot, repo)).join('、')}`, '用 --run-root 指定其中一个');
  if (!found.length) return refuse(`在 ${runsDirs.map(dir => rel(dir, repo)).join('、')} 里找不到歌曲 ${wanted} 的创作目录`, '创作目录在别处时用 --runs-dir <目录> 或 --run-root <R>；歌是别处创作的，先用 acp music-workspace production 看状态');
  return found[0]!;
}

/** The creative directory whose frozen dossier is the one the Runtime's latest freeze came from (a revision's directory, or the first one). */
function frozenSource(runRoot: string, freezeSha: string, repo: string): Target | null {
  const dirs: Array<number | null> = [null, ...revisionNumbers(runRoot)];
  for (const revision of dirs.reverse()) {
    const target = targetFor(repo, runRoot, revision), registration = tryReadJson(join(target.creative, REGISTRATION_FILE));
    if (registration?.freeze_sha256 === freezeSha && existsSync(join(target.creative, 'creative-dossier.json'))) return target;
  }
  return null;
}

/** What the user said and what the local checks heard, in the shape the revise prompt reads (MusicRevisionIssues, source user_reject). */
export function revisionIssues(view: SongProductionView) {
  const opened = view.round_opened!, previous = view.versions.filter(version => version.round === view.round - 1);
  const done = previous.filter(version => version.check?.state === 'done');
  const passing = done.find(version => version.check!.verdict === 'pass');
  let shown = passing ?? null;
  if (!shown) for (const version of done) if (shown === null || (version.check!.match_rate ?? -1) >= (shown.check!.match_rate ?? -1)) shown = version;
  const check = shown?.check ?? null;
  return MusicRevisionIssues.parse({
    schema: 'music-revision-issues-v1', source: opened.by,
    user_notes: opened.note, [opened.by]: { production_round: view.round, round_opened_at: opened.at, note: opened.note, reasons: opened.reasons.map(code => ({ code, label: SONG_REJECT_REASON_LABELS[code] })) },
    rejected_master_version_id: shown?.master_version_id ?? null, finish_run_dir: null,
    lyrics: check ? { source_version_id: shown!.version_id, match_rate: check.match_rate, weak_lines: check.weak_lines.map(line => ({ line_id: line.line_id, expected: line.text, heard: line.heard, match_rate: line.match_rate })) } : null,
    rendered_versions: previous.map(version => ({ version_id: version.version_id, match_rate: version.check?.match_rate ?? null, seed: version.seed, region: version.region })),
  });
}

export async function runReviseInit(flags: Flags, deps?: ReviseDeps) {
  const repo = repoOf(deps);
  for (const retired of ['issues', 'user-notes']) if (flags[retired] !== undefined) return refuse(`--${retired} 已退役：返修的原因直接取自用户在歌曲页面点“不认可”时的选择`, '用 acp music-create revise-init --song <song_id>；原因见 acp music-workspace production <song_id> 的 latest_reject');
  if (!deps?.api) throw new PlatformError('INTERNAL_ERROR', 'revise-init 需要 Runtime 客户端（读取用户不认可的原因）', '通过 acp 命令行运行，不要直接调用库函数', 500);
  const { runRoot, song } = locateRun(flags, repo, deps);
  const view = await deps.api.music.songProduction(song.song_id);
  if (view.song_id !== song.song_id || view.project_id !== song.project_id) throw new PlatformError('GRAPH_CONFLICT', `Runtime 里的歌曲 ${view.song_id} 与创作目录登记的 ${song.song_id} 不一致`, `核对 ${rel(join(runRoot, 'creative', SONG_FILE), repo)}`, 409);
  const opened = view.round_opened;
  if (!opened || !['user_reject', 'user_request'].includes(opened.by)) {
    const waiting = view.state === 'awaiting_user' ? '用户还在试听，没有点“不认可”：等用户在歌曲页面决定，Agent 不能代点'
      : view.state === 'finalized' ? '这首歌已经定稿，没有返修' : `这首歌现在是 ${view.state}（${view.next.action}）`;
    return refuse(`用户还没有不认可：${waiting}。返修只在用户不认可之后开始`, view.state === 'awaiting_user' ? '等用户的决定，再运行本命令' : `按 acp music-workspace production ${song.song_id} 的 next 走`);
  }
  if (!opened.reasons.length) return refuse('生产视图里这次“不认可”没有原因', '升级 Runtime 后重试；用户不认可必须选原因');
  if (!view.freeze) return refuse('生产视图没有创作冻结', `先 acp music-create freeze，再 acp music-workspace auto ${view.project_id} --song ${view.song_id}`);
  const source = frozenSource(runRoot, view.freeze.freeze_sha256, repo);
  if (!source) return refuse(`${rel(runRoot, repo)} 里没有生成 Runtime 最新冻结（${view.freeze.freeze_sha256.slice(0, 12)}…）的创作目录`, '这首歌的最新冻结不是在这个目录登记的：用 --run-root 指向登记它的目录');

  const existing = revisionNumbers(runRoot), latest = existing.length ? existing[existing.length - 1]! : 0;
  const issues = revisionIssues(view), issuesText = jsonText(issues), issuesSha = sha256(issuesText);
  const result = (state: 'initialized' | 'already_initialized', k: number) => {
    const creative = join(runRoot, `revision-${k}`, 'creative');
    return { schema: 'music-create-revise-init-result-v1' as const, ok: true as const, state, revision: k, creative: rel(creative, repo), revises_round: view.round - 1, issues: rel(join(creative, 'revision-issues.json'), repo),
      run_root: rel(runRoot, repo), song_id: view.song_id, project_id: view.project_id, production_round: view.round,
      reasons: opened.reasons.map(code => ({ code, label: SONG_REJECT_REASON_LABELS[code] })), note: opened.note,
      next: { command: `acp music-create author --run-root ${rel(runRoot, repo)} --revision ${k} --label revise --project ${view.project_id} --agent-id <当前Agent> --input-file <修改稿.json>`, why: '当前Agent读取用户不认可原因并直接改稿，另一Agent复核，共识后freeze；不调用OMP' } };
  };
  // One revision per production round: a rerun for the same reject returns the directory that already exists.
  if (latest > 0) {
    const previous = tryReadJson(join(runRoot, `revision-${latest}`, 'creative', 'revision-source.json'));
    if (previous?.production_round === view.round) return result('already_initialized', latest);
  }
  const previousDossier = readJson(join(source.creative, 'creative-dossier.json')), responseRef = creativeWriterResponseRef(previousDossier);
  if (!responseRef) return refuse(`${rel(source.creative, repo)} 的档案没有主创原文来源`, '这版档案不是由 acp music-create 生成的');
  const responseFile = fromRecorded(responseRef.path, repo);
  if (!existsSync(responseFile)) return refuse(`上一版主创回复不存在：${responseRef.path}`, '恢复该文件');

  const k = latest + 1, creative = join(runRoot, `revision-${k}`, 'creative');
  mkdirSync(join(creative, 'omp'), { recursive: true }); mkdirSync(join(creative, 'consensus'), { recursive: true });
  copyFileSync(responseFile, join(creative, 'previous-response.json'));
  writeJsonAtomic(join(creative, 'revision-issues.json'), issues);
  writeJsonAtomic(join(creative, 'revision-source.json'), { round: view.round - 1, production_round: view.round, reject_at: opened.at, issues_sha256: issuesSha, user_rejection: opened.by === 'user_reject', user_request: opened.by === 'user_request',
    creative_dir: rel(source.creative, repo), previous_response_sha256: sha256File(responseFile), freeze_sha256: view.freeze.freeze_sha256, song_id: view.song_id });
  return result('initialized', k);
}
