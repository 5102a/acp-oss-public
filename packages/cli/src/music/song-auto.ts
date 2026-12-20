/** `acp music-workspace auto <project_id> --song <song_id> [--max-minutes N]` and `acp music-workspace production <song_id>` (docs/product-spec.md section 1).
 *
 * `auto` is a state machine over the Runtime's production view (GET /songs/:id/production): each pass reads the view and does the one thing its state asks for.
 *   needs_freeze    -> exit 2: the creative stage is not finished (acp music-create freeze).
 *   ready_to_render / needs_rework -> one render of the frozen brief + lyrics (music-workspace run machinery: receipt, site order, paid gate), then on.
 *   rendering       -> wait: this machine's unfinished render is resumed from its receipt (never a second paid render); a finished job that was never registered is
 *                      registered (idempotent); otherwise the view is polled.
 *   checking        -> start the free local pronunciation check of every version of the round that has none, then wait.
 *   post_production -> the `music-eval finish` logic with model review OFF (stems, mix/master -16 LUFS, MP3, technical QC). The MP3 is derived from the node outputs and
 *                      uploaded before the master version is created, so it is an asset of that version (summary.mp3.state = registered). A version cannot be changed
 *                      afterwards: if the native version already has a master version (made without the MP3), the MP3 stays in the post-production folder (state = local_only).
 *   awaiting_user   -> exit 21 with the summary: the user listens on the page and decides.
 *   finalized       -> exit 0.
 * The Runtime owns every count and refusal (3 renders per round, handover, freeze); this command never renders more than the Runtime allows and never takes a user decision.
 * Restart-safe: renders are resumed from their own receipts, finish resumes its run directory, and this command keeps one receipt per song so `acp workbench tasks`
 * lists it while it is waiting for the user, for the Runtime, or for a time budget.
 *
 * Exit codes: 0 finalized; 2 something to fix (not frozen, a failed render, finish blocked); 21 waiting for the user on the page (also SONG_ROUND_*); 22 HUMAN_ONLY;
 * 24 time budget over, still going (run the same command again); 25 outcome unknown (a render or finish whose result was not seen); 26 / 6 Runtime restarting / unreachable;
 * 27 / 28 / 29 paid gate (the render's own next.command continues it).
 * One driver per song: a local lock beside the receipt (this host) and a Runtime drive lease `song:<song_id>` (every host; drive-lease.ts). Another live driver -> exit 24 and
 * `lease` names it; an older Runtime without the lease routes leaves only the local lock, with a warning on stderr. */
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { PlatformError, songLeaseScope } from '@acp/contract';
import type { SongProductionView, SongVersion } from '@acp/contract/music';
import type { HttpCreativePlatformApi } from '@acp/sdk';
import { EXIT_RETRY_LATER, EXIT_RUNTIME_UNREACHABLE, runtimeWaitKind } from '../runtime-retry.ts';
import { findReceipt, outcomeUnfinished, readOutcome, receiptDirs, UNFINISHED_DAYS, writeOutcome } from '../run-receipts.ts';
import { acquireDriveLease, leaseBusyMessage, type DriveLeaseHandle } from '../drive-lease.ts';
import { runMusicWorkspace, FROZEN_REFUSALS, ROUND_REFUSALS } from './run.ts';

type Api = Pick<HttpCreativePlatformApi, 'baseUrl' | 'music' | 'listProjectGraphJobs' | 'paidQuote' | 'createPaidAuthorization' | 'submitGraphJob' | 'getGraphJob' | 'tasks'> & Partial<Pick<HttpCreativePlatformApi, 'system'>>;
type View = SongProductionView;
type ProductionVersion = View['versions'][number];
type RunResult = Awaited<ReturnType<typeof runMusicWorkspace>>;

export const AUTO_SCHEMA = 'acp-music-auto-v1';
export const DEFAULT_AUTO_MAX_MINUTES = 30;
const SIMPLE_RENDER_NODE_PREFIX = 'music_simple_';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const text = (value: unknown): string | null => typeof value === 'string' && value ? value : null;
const percent = (rate: number | null): string | null => rate === null ? null : `${Math.round(rate * 1000) / 10}%`;

export type AutoState = 'finalized' | 'awaiting_user' | 'needs_freeze' | 'in_progress' | 'failed' | 'unknown' | 'retry_later' | 'awaiting_confirmation' | 'blocked_by_paid_gate';
export interface AutoSummary {
  song_id: string; project_id: string; title: string; production_state: View['state']; round: number;
  handover: { version_id: string; kind: 'pass' | 'best_of'; reason: string } | null;
  version_id: string | null; master_version_id: string | null;
  site: { region: 'cn' | 'international' | null; reason: string | null } | null;
  match_rate: number | null; match_rate_text: string | null; weak_lines_count: number | null; weak_lines: Array<{ text: string; heard: string | null; match_rate: number | null }>;
  renders_used: string; renders_in_flight: number; coins_in_round: number | null; coins_total: number | null;
  mp3: { state: 'registered' | 'local_only' | 'missing'; material_id?: string; path?: string; sha256?: string; note?: string };
  finalized_version_id: string | null; round_opened: View['round_opened']; post_production_dir: string | null;
}
export interface AutoStep { step: 'render' | 'resume_render' | 'register_render' | 'start_check' | 'post_production'; detail: Record<string, unknown> }
export interface AutoResult {
  schema: typeof AUTO_SCHEMA; task_id: string; project_id: string; song_id: string; state: AutoState; production_state: View['state'] | null; exit_code: number;
  summary: AutoSummary | null; steps: AutoStep[]; error: { code: string; message: string; fix: string } | null;
  next: { command: string | null; detail: string; actor: 'user' | 'agent' | 'system' }; elapsed_seconds: number; receipt_path: string;
  /** Set when another driver holds the song's Runtime lease (exit 24): who, and until when they keep it without a heartbeat. */
  lease?: { scope: string; holder: string; expires_at: string; retry_after_seconds: number };
}

/** The post-production run (`music-eval finish` with model review off). The real one is `runMusicFinish`; tests inject a fake. */
export type FinishRunner = (input: { run_dir: string; song_id: string; version_id: string; job_id: string }) => Promise<{ state: string; summary: any }>;
export interface AutoDeps {
  /** One version of the song (SDK `songs.version`). */
  version(songId: string, versionId: string): Promise<SongVersion>;
  finish: FinishRunner;
  /** Where the post-production run of one version lives (the same folder is used again after a restart). */
  finishDir(songId: string, versionId: string): string;
  sleep(ms: number): Promise<void>;
  now(): number;
  /** Pins the receipt folder (tests); otherwise receiptDirs('music') (run-receipts.ts). */
  receiptDir?: string;
  pollMs?: number;
  /** Progress lines (default: stderr, one JSON object per line). */
  log?(line: Record<string, unknown>): void;
  /** The label the Runtime drive lease is held under (tests); default `<user>@<host>#<pid>` or ACP_LEASE_HOLDER. */
  leaseHolder?: string;
  /** Heartbeat interval of that lease in ms (tests); default 30 s. */
  leaseHeartbeatMs?: number;
}

// ---- the summary ------------------------------------------------------------------------------------------------------------------------------
/** The local MP3 of a finish run directory (only used to say where it is when the Runtime does not hold it). */
export function localMp3(dir: string): { path: string; sha256: string } | null {
  try { const mp3 = JSON.parse(readFileSync(join(dir, 'finish.json'), 'utf8'))?.steps?.mp3?.result?.mp3; return mp3 && typeof mp3.path === 'string' ? { path: mp3.path, sha256: String(mp3.sha256 ?? '') } : null; }
  catch { return null; }
}
export function summarizeProduction(view: View, finishDir: string | null = null): AutoSummary {
  const handed = view.handover ? view.versions.find(version => version.version_id === view.handover!.version_id) ?? null : null;
  const finalized = view.finalized_version_id ? view.versions.find(version => version.version_id === view.finalized_version_id || version.master_version_id === view.finalized_version_id) ?? null : null;
  const shown: ProductionVersion | null = handed ?? finalized ?? view.versions.at(-1) ?? null;
  const check = shown?.check ?? null, local = !shown?.mp3 && finishDir ? localMp3(finishDir) : null;
  const rate = check?.match_rate ?? view.handover?.match_rate ?? null;
  return { song_id: view.song_id, project_id: view.project_id, title: view.title, production_state: view.state, round: view.round,
    handover: view.handover ? { version_id: view.handover.version_id, kind: view.handover.kind, reason: view.handover.reason } : null,
    version_id: shown?.version_id ?? null, master_version_id: shown?.master_version_id ?? null,
    site: shown ? { region: shown.region, reason: shown.site_reason } : null,
    match_rate: rate, match_rate_text: percent(rate),
    weak_lines_count: check ? check.weak_lines.length : null, weak_lines: (check?.weak_lines ?? []).slice(0, 8).map(line => ({ text: line.text, heard: line.heard, match_rate: line.match_rate })),
    renders_used: `${view.renders_in_round}/${view.render_cap}`, renders_in_flight: view.renders_in_flight, coins_in_round: view.coins_in_round, coins_total: view.coins_total,
    mp3: shown?.mp3 ? { state: 'registered', material_id: shown.mp3.material_id, sha256: shown.mp3.sha256 }
      : local ? { state: 'local_only', path: local.path, sha256: local.sha256, note: 'MP3 只在本机后期目录里：这一版的母带版本先于 MP3 创建（版本不可再改），Runtime 里没有把它挂到该版本的路由' } : { state: 'missing' },
    finalized_version_id: view.finalized_version_id, round_opened: view.round_opened, post_production_dir: finishDir };
}

// ---- receipts of the renders of this song -------------------------------------------------------------------------------------------------------
interface RenderReceipt { task_id: string; unfinished: boolean; version_id: string | null; job_id: string | null; mtime_ms: number }
/** The music `run` receipts of this song on this machine: unfinished ones are resumed (never a second paid render), finished ones tell which job made which version.
 * A render that was refused because the round is full or handed over (21) or by HUMAN_ONLY (22) created nothing and is not resumed. */
export function renderReceipts(dirs: string[], runtimeUrl: string, projectId: string, songId: string, now: number): RenderReceipt[] {
  const seen = new Set<string>(), found: RenderReceipt[] = [];
  for (const dir of dirs) {
    let names: string[] = [];
    try { names = readdirSync(dir).filter(name => name.endsWith('.json') && !name.endsWith('.outcome.json')); } catch { continue; }
    for (const name of names) {
      const file = join(dir, name);
      try {
        const data = JSON.parse(readFileSync(file, 'utf8'));
        if (data?.auto_song_id !== undefined || typeof data?.task_id !== 'string' || !UUID.test(data.task_id) || seen.has(data.task_id)) continue;
        seen.add(data.task_id);
        if (String(data.runtime_url ?? '').replace(/\/+$/, '') !== runtimeUrl || data.project_id !== projectId) continue;
        if ((data.request?.input?.song_id ?? data.song_id) !== songId) continue;
        const outcome = readOutcome(file), mtime_ms = statSync(file).mtimeMs;
        const unfinished = outcomeUnfinished(outcome) && !(outcome && [21, 22].includes(outcome.exit_code)) && now - mtime_ms <= UNFINISHED_DAYS * 86_400_000;
        found.push({ task_id: data.task_id, unfinished, version_id: text(data.version_id), job_id: text(data.job_id), mtime_ms });
      } catch { /* not a run receipt */ }
    }
  }
  return found.sort((a, b) => a.mtime_ms - b.mtime_ms);
}

// ---- one lock per song and machine: two auto processes must not both start the next render ----------------------------------------------------------
function takeLock(file: string): (() => void) | { busy: number } {
  const lock = file.replace(/\.json$/, '.lock');
  for (let attempt = 0; attempt < 2; attempt++) {
    try { writeFileSync(lock, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), { flag: 'wx' }); return () => { try { unlinkSync(lock); } catch { /* already gone */ } }; }
    catch (error: any) {
      if (error?.code !== 'EEXIST') throw error;
      let pid = 0; try { pid = Number(JSON.parse(readFileSync(lock, 'utf8')).pid); } catch { /* unreadable: treat as stale */ }
      let alive = false; if (pid > 0 && pid !== process.pid) { try { process.kill(pid, 0); alive = true; } catch (kill: any) { alive = kill?.code === 'EPERM'; } }
      if (alive) return { busy: pid };
      try { unlinkSync(lock); } catch { /* raced with the owner's cleanup */ }
    }
  }
  return { busy: 0 };
}

const deterministicId = (...parts: string[]): string => {
  const hex = createHash('sha256').update(parts.join('\n')).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

// ---- the command ----------------------------------------------------------------------------------------------------------------------------------
export async function runMusicAuto(api: Api, projectId: string, flags: Record<string, string | boolean>, deps: AutoDeps): Promise<AutoResult> {
  const songId = typeof flags.song === 'string' ? flags.song.trim() : '';
  if (!projectId?.trim() || !songId) throw new PlatformError('VALIDATION_FAILED', 'auto 需要 <project_id> 和 --song <song_id>', '例：acp music-workspace auto <project_id> --song <song_id>；project_id 和 song_id 取自 acp music-create freeze 的输出或 acp music-workspace production <song_id>。', 422);
  const minutes = flags['max-minutes'] === undefined ? DEFAULT_AUTO_MAX_MINUTES : Number(flags['max-minutes']);
  if (!Number.isSafeInteger(minutes) || minutes < 0) throw new PlatformError('VALIDATION_FAILED', '--max-minutes 须为非负整数；0只做当前能立刻做的一步就返回。', '例：--max-minutes 30', 422);
  const confirm = typeof flags.confirm === 'string' ? flags.confirm : undefined;
  const runtimeUrl = api.baseUrl.replace(/\/+$/, '');
  const dirs = deps.receiptDir ? { write: resolve(deps.receiptDir), read: [resolve(deps.receiptDir)] } : receiptDirs('music');
  const taskId = deterministicId('acp-music-auto', runtimeUrl, projectId, songId);
  // One receipt (and one local lock beside it) per song: an existing one in any folder receiptDirs() reads is kept, whichever shell asks; a new one goes to the write folder.
  const file = findReceipt(dirs.read, taskId) ?? resolve(dirs.write, taskId + '.json');
  mkdirSync(dirname(file), { recursive: true });
  const command = `acp music-workspace auto ${projectId} --song ${songId} --base-url ${JSON.stringify(runtimeUrl)}`;
  const started = deps.now(), deadline = started + minutes * 60_000;
  const log = deps.log ?? ((line: Record<string, unknown>) => process.stderr.write(JSON.stringify(line) + '\n'));
  const pollMs = deps.pollMs ?? 5000;
  const steps: AutoStep[] = [];
  const elapsed = () => Math.round((deps.now() - started) / 100) / 10;
  const remainingMinutes = () => Math.max(0, Math.ceil((deadline - deps.now()) / 60_000));

  // The receipt: one per song and Runtime, rewritten by every call, so `acp workbench tasks` lists it while it has not ended (resume command = this command).
  const receipt = { task_id: taskId, runtime_url: runtimeUrl, project_id: projectId, song_id: songId, auto_song_id: songId, node_id: null, job_id: null,
    request: { project_id: projectId, song_id: songId }, updated_at: new Date().toISOString() };
  const temporary = file + '.' + randomUUID() + '.tmp'; writeFileSync(temporary, JSON.stringify(receipt, null, 2), { flag: 'wx' }); renameSync(temporary, file);

  let view: View | null = null, lastLog = '', lastLogAt = 0, postDir: string | null = null;
  const finishDirOf = (versionId: string) => deps.finishDir(songId, versionId);
  const finish = (state: AutoState, exit: number, extra: { error?: AutoResult['error']; next?: AutoResult['next']; lease?: AutoResult['lease'] } = {}): AutoResult => {
    try { writeOutcome(file, { state, exit_code: exit, at: new Date().toISOString() }); } catch { /* the result is still printed */ }
    return { schema: AUTO_SCHEMA, task_id: taskId, project_id: projectId, song_id: songId, state, production_state: view?.state ?? null, exit_code: exit,
      summary: view ? summarizeProduction(view, postDir) : null, steps, error: extra.error ?? null,
      next: extra.next ?? { command, detail: '重跑同一条命令继续', actor: 'agent' }, elapsed_seconds: elapsed(), receipt_path: file, ...(extra.lease ? { lease: extra.lease } : {}) };
  };
  const lock = takeLock(file);
  if (typeof lock !== 'function') return finish('in_progress', 24, { error: { code: 'GRAPH_CONFLICT', message: `这首歌已有另一个 auto 在本机运行${lock.busy ? `（pid ${lock.busy}）` : ''}`, fix: '等它结束后重跑同一条命令；不要同时跑两个，避免重复渲染。' },
    next: { command, detail: '另一个 auto 在跑：等它结束后再运行', actor: 'system' } });

  const tick = (note?: string) => {
    const key = `${view?.state}|${view?.renders_in_round}|${view?.renders_in_flight}|${note ?? ''}`, at = deps.now();
    if (key === lastLog && at - lastLogAt < 30_000) return;
    lastLog = key; lastLogAt = at;
    log({ auto: true, song_id: songId, state: view?.state ?? null, round: view?.round ?? null, renders: view ? `${view.renders_in_round}/${view.render_cap}` : null, in_flight: view?.renders_in_flight ?? null, elapsed_s: elapsed(), ...(note ? { note } : {}) });
  };
  /** Wait for the Runtime to move on: false once the time budget is used up. */
  const wait = async (): Promise<boolean> => {
    if (deps.now() >= deadline) return false;
    await deps.sleep(Math.min(pollMs, Math.max(0, deadline - deps.now())));
    return true;
  };
  const stillGoing = (): AutoResult => finish('in_progress', 24, { next: { command, detail: `时间预算（${minutes} 分钟）用完，流程仍在进行：用同一条命令继续，不会重复渲染`, actor: 'agent' } });
  /** A render (new or resumed) that did not end with a registered version. */
  const renderStop = (run: RunResult): AutoResult => {
    const error = run.error ?? { code: 'RENDER_NOT_FINISHED', message: `渲染没有完成（${run.state}）`, fix: run.next.command ?? '重跑本命令' };
    const next = { command: run.next.command, detail: run.next.detail, actor: run.next.actor };
    switch (run.exit_code) {
      case 24: return finish('in_progress', 24, { next: { command, detail: '渲染还在 Runtime 里进行：用同一条命令继续等待并取结果，不会重新渲染', actor: 'agent' } });
      case 25: return finish('unknown', 25, { error, next });
      case 26: case 6: return finish('retry_later', run.exit_code, { error, next: { command, detail: 'Runtime 暂时不可用（重启或维护）：恢复后用同一条命令沿用原渲染继续', actor: 'agent' } });
      case 27: {
        // The user's confirmation token comes from the render's own next.command; auto passes it on to the resumed render.
        const token = /--confirm\s+("(?:[^"\\]|\\.)*"|\S+)/.exec(run.next.command ?? '')?.[1];
        return finish('awaiting_confirmation', 27, { error, next: { command: token ? `${command} --confirm ${token}` : null, detail: run.next.detail, actor: 'user' } });
      }
      case 28: case 29: return finish('blocked_by_paid_gate', run.exit_code, { error, next });
      case 21: return finish('awaiting_user', 21, { error, next: { command: null, detail: '等用户在歌曲页面决定（确认定稿或不认可）；Agent 不要再渲染', actor: 'user' } });
      case 22: return finish('failed', 22, { error, next });
      default: return finish('failed', 2, { error, next });
    }
  };

  const finishedHere = new Set<string>(), registeredJobs = new Set<string>(), checkRestarts = new Map<string, number>();
  let masterWaits = 0;
  /** Finished render jobs whose version was never registered (the registering process died): register them now (idempotent). True when something new was registered. */
  const registerFinishedJobs = async (): Promise<boolean> => {
    let registered = false;
    for (const job of await api.listProjectGraphJobs(projectId)) {
      if (!job.node_id.startsWith(SIMPLE_RENDER_NODE_PREFIX) || job.status !== 'succeeded' || registeredJobs.has(job.job_id)) continue;
      registeredJobs.add(job.job_id);
      const known = new Set(view!.versions.map(version => version.version_id));
      const version = await api.music.completeSimple(projectId, job.node_id, { job_id: job.job_id });
      if (version.song_id === songId && !known.has(version.version_id)) { registered = true; steps.push({ step: 'register_render', detail: { job_id: job.job_id, node_id: job.node_id, version_id: version.version_id } }); }
    }
    return registered;
  };
  /** The render job of a version: from this machine's receipts, else the finished job whose output is the version's audio. */
  const jobOfVersion = async (versionId: string): Promise<string | null> => {
    const known = renderReceipts(dirs.read, runtimeUrl, projectId, songId, deps.now()).find(item => item.version_id === versionId && item.job_id);
    if (known) return known.job_id;
    const version = await deps.version(songId, versionId), audio = new Set(version.assets.filter(asset => ['audio', 'original_audio'].includes(asset.role)).map(asset => asset.material_id));
    return (await api.listProjectGraphJobs(projectId)).find(job => job.node_id.startsWith(SIMPLE_RENDER_NODE_PREFIX) && Object.values(job.outputs).some(id => audio.has(id)))?.job_id ?? null;
  };

  let lease: DriveLeaseHandle | null = null;
  try {
    const taken = await acquireDriveLease(api.system, songLeaseScope(songId), { holder: deps.leaseHolder, heartbeatMs: deps.leaseHeartbeatMs, warn: log });
    if (taken.kind === 'busy') return finish('in_progress', 24, { error: { code: 'LEASE_HELD', message: leaseBusyMessage('这首歌', taken), fix: `等 ${taken.retry_after_seconds} 秒后重跑同一条命令；acp leases get ${songLeaseScope(songId)} 看现在的持有者。不要并发驱动，避免重复渲染。` },
      lease: { scope: taken.scope, holder: taken.holder, expires_at: taken.expires_at, retry_after_seconds: taken.retry_after_seconds },
      next: { command, detail: `${leaseBusyMessage('这首歌', taken)}：等它结束或租约到期后再运行同一条命令（没有做任何改动）`, actor: 'system' } });
    if (taken.kind === 'held') lease = taken.handle;
    for (;;) {
      // The lease ran out and another driver took the song over: stop here, the next run reads the state from the Runtime.
      if (lease?.lost()) return finish('in_progress', 24, { error: { code: 'LEASE_LOST', message: `这首歌的 Runtime 驱动租约已被别的驱动接管（${lease.scope}）`, fix: `acp leases get ${lease.scope} 看现在谁在驱动；要接手就等它结束后重跑同一条命令。` },
        next: { command, detail: '别的驱动接管了这首歌：停止推进，等它结束后用同一条命令继续', actor: 'system' } });
      view = await api.music.songProduction(songId);
      if (view.project_id !== projectId) throw new PlatformError('VALIDATION_FAILED', `歌曲 ${songId} 属于项目 ${view.project_id}，不是 ${projectId}`, `用 acp music-workspace auto ${view.project_id} --song ${songId}`, 422);
      const handed = view.handover ? view.versions.find(version => version.version_id === view!.handover!.version_id) ?? null : null;
      if (handed) postDir = finishDirOf(handed.version_id);
      tick();
      switch (view.state) {
        case 'finalized': return finish('finalized', 0, { next: { command: null, detail: '已定稿；发行准备见 make-song 技能的发行部分（music-eval release-prepare）', actor: 'system' } });
        case 'awaiting_user': return finish('awaiting_user', 21, { next: { command: null, detail: '请试听后决定；用户在对话中明确要求重生成时用 songs regenerate 核验消息开新轮，不再要求点不认可。页面不认可后：acp music-workspace production 读原因，music-create revise-init 返修，freeze 后重跑本命令', actor: 'user' } });
        case 'needs_freeze': return finish('needs_freeze', 2, { error: { code: 'CREATIVE_NOT_FROZEN', message: '这首歌还没有创作冻结', fix: view.next.action },
          next: { command: null, detail: '先完成写词评审并 acp music-create freeze --creative-dir <目录>，再运行本命令', actor: 'agent' } });

        case 'failed': return finish('failed', 2, { error: { code: 'SONG_DURATION_FAILED', message: view.next.action, fix: '保留原任务和次数，先诊断时长控制；不继续提交或用超时版本定稿。' }, next: { command: null, detail: view.next.action, actor: 'agent' } });
        case 'ready_to_render': case 'needs_rework': case 'rendering': {
          const open = renderReceipts(dirs.read, runtimeUrl, projectId, songId, deps.now()).find(receipt => receipt.unfinished);
          if (open) {
            const resumed = await runMusicWorkspace(api, projectId, undefined, { resume: open.task_id, 'max-minutes': String(remainingMinutes()), ...(confirm ? { confirm } : {}) }, deps.receiptDir);
            steps.push({ step: 'resume_render', detail: { task_id: open.task_id, exit_code: resumed.exit_code, state: resumed.state, job_id: resumed.job_id, version_id: resumed.candidate?.version_id ?? null } });
            if (resumed.exit_code === 0) continue;
            return renderStop(resumed);
          }
          if (view.state === 'rendering') {
            // Rendering on another machine, or a render whose receipt is gone: register finished jobs of this song (idempotent), otherwise wait for the view to change.
            if (await registerFinishedJobs()) continue;
            tick('渲染中（本机没有这次渲染的回执）：等 Runtime 完成并登记');
            if (!await wait()) return stillGoing();
            continue;
          }
          if (!view.freeze) throw new PlatformError('CREATIVE_NOT_FROZEN', '生产视图没有创作冻结', view.next.action, 409);
          const rendered = await runMusicWorkspace(api, projectId, { brief: view.freeze.brief, lyrics: view.freeze.lyrics, song_id: songId, freeze_sha256: view.freeze.freeze_sha256 },
            { 'max-minutes': String(remainingMinutes()), ...(confirm ? { confirm } : {}) }, deps.receiptDir);
          steps.push({ step: 'render', detail: { task_id: rendered.task_id, exit_code: rendered.exit_code, state: rendered.state, job_id: rendered.job_id, version_id: rendered.candidate?.version_id ?? null,
            site: rendered.site, round: view.round, renders_before: view.renders_in_round } });
          if (rendered.exit_code === 0) continue;
          return renderStop(rendered);
        }

        case 'checking': {
          for (const version of view.versions.filter(item => item.round === view!.round && item.duration_accepted !== false)) {
            const state = version.check?.state ?? null;
            if (state === 'done' || state === 'running') continue;
            if (state === 'failed') {
              const restarts = (checkRestarts.get(version.version_id) ?? 0) + 1; checkRestarts.set(version.version_id, restarts);
              if (restarts > 2) return finish('failed', 2, { error: version.check?.error ?? { code: 'PRONUNCIATION_CHECK_FAILED', message: '本机发音检查失败', fix: '看 Runtime 日志；本机 R2T2 引擎不可用时检查 ACP_R2T2_PYTHON，再重跑本命令' } });
            }
            const check = await api.music.startPronunciationCheck(songId, version.version_id);
            steps.push({ step: 'start_check', detail: { version_id: version.version_id, state: check.state, restarted: state === 'failed' } });
          }
          tick(view.freeze?.brief.kind === 'instrumental' ? '等器乐语音检查完成（免费，不使用发音匹配率）' : '等本机发音检查完成（免费，约 1 分钟）');
          if (!await wait()) return stillGoing();
          continue;
        }

        case 'post_production': {
          if (!handed) throw new PlatformError('INTERNAL_ERROR', '生产视图在 post_production 却没有交接版本', '重跑本命令；仍复现请反馈', 500);
          if (finishedHere.has(handed.version_id)) {
            // The post-production finished in this call but the view does not show the mastered version yet: give the Runtime a moment.
            if (++masterWaits > 6) return finish('failed', 2, { error: { code: 'MASTER_NOT_VISIBLE', message: '后期已完成，但 Runtime 的生产视图仍看不到母带版本', fix: `acp music-workspace production ${songId} 看 versions；后期目录 ${postDir}` } });
            if (!await wait()) return stillGoing();
            continue;
          }
          const jobId = await jobOfVersion(handed.version_id);
          if (!jobId) return finish('failed', 2, { error: { code: 'RENDER_JOB_NOT_FOUND', message: `找不到版本 ${handed.version_id} 的渲染任务，无法做后期`, fix: '后期需要该版本的渲染 Job：核对 acp graph job-list，或在渲染它的机器上重跑本命令' } });
          tick('后期：分轨、混音母带（-16 LUFS）、MP3、技术质检（不做模型审核）');
          const run_dir = postDir!;
          mkdirSync(run_dir, { recursive: true });
          const done = await deps.finish({ run_dir, song_id: songId, version_id: handed.version_id, job_id: jobId });
          steps.push({ step: 'post_production', detail: { version_id: handed.version_id, job_id: jobId, run_dir, state: done.state, model_review: false, mp3_asset: done.summary?.mp3_asset ?? null } });
          if (done.state === 'awaiting_human_listening') { finishedHere.add(handed.version_id); continue; }
          if (done.state === 'finish_incomplete') return finish('in_progress', 24, { next: { command, detail: `后期还在进行（${String(done.summary?.reason ?? done.summary?.next ?? '').slice(0, 200)}）：同一条命令继续同一个后期任务，不会重复提交`, actor: 'agent' } });
          return finish('failed', 2, { error: { code: String(done.state).toUpperCase(), message: String(done.summary?.next ?? done.summary?.reason ?? '后期没有完成').slice(0, 600),
            fix: `看 ${run_dir} 里 finish.json 的 blocking_gaps；修复后重跑本命令（同一后期目录续跑）` } });
        }
        default: throw new PlatformError('INTERNAL_ERROR', `未知的生产状态 ${String((view as View).state)}`, '升级 CLI 后重试', 500);
      }
    }
  } catch (error) {
    const waiting = runtimeWaitKind(error);
    if (waiting) return finish('retry_later', waiting === 'maintenance' ? EXIT_RETRY_LATER : EXIT_RUNTIME_UNREACHABLE, {
      error: { code: 'ADAPTER_UNAVAILABLE', message: error instanceof Error ? error.message : String(error), fix: `acp service maintenance-status --base-url ${JSON.stringify(runtimeUrl)} 看 Runtime 是否在维护或重启；恢复后重跑本命令，不会重复渲染` },
      next: { command, detail: 'Runtime 暂时不可用（重启或维护）：恢复后用同一条命令沿用原渲染继续', actor: 'agent' } });
    if (error instanceof PlatformError) {
      const failed = { code: error.code, message: error.message, fix: error.fix };
      if ((FROZEN_REFUSALS as readonly string[]).includes(error.code)) return finish('failed', 2, { error: failed, next: { command: null, detail: error.fix, actor: 'agent' } });
      if ((ROUND_REFUSALS as readonly string[]).includes(error.code)) return finish('awaiting_user', 21, { error: failed, next: { command: null, detail: '等用户在歌曲页面决定（确认定稿或不认可）', actor: 'user' } });
      if (error.code === 'HUMAN_ONLY') return finish('failed', 22, { error: failed, next: { command: null, detail: '这是用户在页面上做的决定，Agent 不能代做', actor: 'user' } });
      return error.httpStatus < 500 ? finish('failed', 2, { error: failed })
        : finish('in_progress', 24, { error: failed, next: { command, detail: 'Runtime 返回了服务端错误：稍后重跑同一条命令', actor: 'agent' } });
    }
    return finish('unknown', 25, { error: { code: 'INTERNAL_ERROR', message: error instanceof Error ? error.message : String(error), fix: `先 acp music-workspace production ${songId} 看当前状态，再重跑本命令；不要手动重新渲染` } });
  } finally {
    lock();
    await lease?.release();
  }
}

// ---- production (read-only) ------------------------------------------------------------------------------------------------------------------------
/** `acp music-workspace production <song_id>`: the Runtime's production view plus what an agent usually needs from it (summary, the user's latest reject reasons in words). */
export async function readProduction(api: Pick<Api, 'music'>, songId: string) {
  if (!songId?.trim()) throw new PlatformError('VALIDATION_FAILED', 'production 需要 <song_id>', '例：acp music-workspace production <song_id>', 422);
  const view = await api.music.songProduction(songId);
  const { SONG_REJECT_REASON_LABELS } = await import('@acp/contract/music');
  const opened = view.round_opened;
  const reasons = opened?.by === 'user_reject' ? opened.reasons.map(code => ({ code, label: SONG_REJECT_REASON_LABELS[code] })) : [];
  return { ...view, summary: summarizeProduction(view),
    latest_reject: opened?.by === 'user_reject' ? { round_opened_at: opened.at, reasons, note: opened.note,
      revise_with: `acp music-create revise-init --song ${view.song_id}（返修起手：把这些原因写进写作简报；返修后 music-create freeze，再 acp music-workspace auto ${view.project_id} --song ${view.song_id}）` } : null };
}

// ---- the real dependencies ------------------------------------------------------------------------------------------------------------------------
/** Folder of the post-production runs: runtime-data/music-production/<song_id>/<version_id> (ACP_MUSIC_PRODUCTION_DIR moves it). Resumed with the same path after a restart. */
export function productionRunDir(songId: string, versionId: string, env: NodeJS.ProcessEnv = process.env): string {
  const root = env.ACP_MUSIC_PRODUCTION_DIR?.trim() ? resolve(env.ACP_MUSIC_PRODUCTION_DIR) : resolve(import.meta.dirname, '../../../../runtime-data/music-production');
  return join(root, songId, versionId);
}
/** What `auto` hands to `music-eval finish`: model review stays OFF (the user listens on the page) and the MP3 becomes an asset of the master version. */
export const autoFinishInput = (input: Parameters<FinishRunner>[0]) => ({ ...input, model_review: false as const, attach_mp3: true as const });
export async function realAutoDeps(baseUrl: string, flags: Record<string, string | boolean>): Promise<AutoDeps> {
  const { waitingRuntimeApi } = await import('../runtime-client.ts'), api = waitingRuntimeApi(baseUrl);
  const base = typeof flags['work-dir'] === 'string' ? resolve(flags['work-dir']) : null;
  return {
    version: (songId, versionId) => api.songs.version(songId, versionId),
    // Model review stays off (the user listens on the page); the MP3 becomes an asset of the master version (attach_mp3).
    finish: async input => { const { runMusicFinish } = await import('./finish.ts'); return await runMusicFinish(autoFinishInput(input), { baseUrl }); },
    finishDir: (songId, versionId) => base ? join(base, songId, versionId) : productionRunDir(songId, versionId),
    sleep: ms => new Promise(done => setTimeout(done, ms)), now: () => Date.now(),
  };
}
