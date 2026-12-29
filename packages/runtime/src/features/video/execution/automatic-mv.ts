import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync, realpathSync, readdirSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { type SubtitleAppearance, type SubtitleStyleId } from '@acp/contract/subtitle-styles';
import { ApplySubtitleAppearanceInput, MvPublicationReceipt } from '@acp/contract/video';
import { PlatformError } from '@acp/contract';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { MVRunState, MVSourceLock, MVShotLedger, MVDirectionPlanV2, MvAspectTag, mvAspectOfTag, mvAspectTag, checkMVDirectionContext, mvStoryboardShots, type MVAspectRatio, type MvAspectView } from '@acp/contract';
import { machineConfig } from '../../../config/machine.ts';
import type { RuntimeService } from '../../../store.ts';
import { SongService, canonicalSongJson } from '../../../music/song-service.ts';
import { MvPipelineService } from '../services/mv-pipeline-service.ts';
import { SongMVConfirmationService } from '../services/song-mv-confirmation-service.ts';
import { assertZeroPaidAllowed } from '../../../execution/zero-paid-guard.ts';

export type AutomaticMvProgress = { decision_id: string; storyboard_id: string; plan_digest: string; version_id: string;
  state: 'queued' | 'running' | 'waiting_user' | 'agent' | 'blocked' | 'done' | 'delivered'; message: string; updated_at: string;
  subtitle_style_id?: SubtitleStyleId; subtitle_appearance?: SubtitleAppearance; restyle?: boolean };
type RunRow = { song_id: string; aspect: MVAspectRatio; run_root: string | null; progress_json: string };
type Result = { schema: string; exit_code: number; state: string; assembly?: number; message?: string; next?: { actor?: string; actor_raw?: string; detail?: string } };
const execute = promisify(execFile);
/**
 * The autopilot's ownership hook (docs/plans/production-autopilot-20261111.md 3.3 and 3.7). A run that an autopilot production drives gets two extra arguments (`--rework reseed_then_agent --skip-drafts`),
 * its `--skip-drafts` completion is mapped to the marker state `delivered` (the delivery package is ready, saving platform drafts needs a host agent), and every change of its marker is reported to the
 * driver. A run the hook does not own behaves exactly as before. The Runtime wires the driver in with `attachAutopilot`.
 */
export interface AutomaticMvAutopilotHook {
  /** The production that drives THIS run: the one of the song and aspect whose run folder is `runRoot` (a run of the same song and aspect that an agent drives is nobody's). */
  ownerOf(songId: string, aspect: MVAspectRatio, runRoot: string | null): { production_id: string } | null;
  changed(event: { production_id: string; song_id: string; aspect: MVAspectRatio; state: AutomaticMvProgress['state']; message: string; decision_id: string }): void;
}
/** The arguments an autopilot-owned `mv auto` call carries (the whole second half of the MV flow, up to the delivery package). */
export const AUTOPILOT_MV_AUTO_ARGS = ['--rework', 'reseed_then_agent', '--skip-drafts'] as const;
// mv auto inherits poll NDJSON from its inner resume command before the final JSON result.
export function parseAutomaticMvOutput(stdout: string): unknown {
  const lines=stdout.trim().split(/\r?\n/);let start=0;
  for(;start<lines.length;start++){
    let record;
    try { record=JSON.parse(lines[start]!); } catch { break; }
    if(record?.event!=='poll')break;
  }
  try { return JSON.parse(lines.slice(start).join('\n')); }
  catch { throw new Error('MV 执行器返回的结果格式无法读取，请核对原任务记录后继续'); }
}
async function runAuto(args: string[], signal: AbortSignal, command = 'auto'): Promise<unknown> {
  const config = machineConfig();
  let stdout: string;
  try { ({ stdout } = await execute(process.execPath, ['--import', 'tsx', join(config.repoRoot, 'packages/cli/src/index.ts'), 'mv', command, ...args],
    { cwd: config.repoRoot, windowsHide: true, shell: false, signal, timeout: 35 * 60_000, maxBuffer: 2 * 1024 * 1024 })); }
  catch (error) {
    if (signal.aborted || !(error as { stdout?: string }).stdout) throw error;
    stdout = (error as { stdout: string }).stdout;
  }
  return parseAutomaticMvOutput(stdout);
}
const read = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'));
const digest = (value: unknown) => createHash('sha256').update(canonicalSongJson(value)).digest('hex');
const inside = (parent: string, child: string) => { const path = relative(parent, child); return path !== '' && path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path); };

/** Drives only an existing, page-confirmed frozen run; the CLI retains every paid gate, receipt and unknown-outcome stop. */
export class AutomaticMvExecution {
  private readonly active = new Map<string, Promise<void>>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private tail = Promise.resolve();
  private stopping = false;
  private receiptTimer?: ReturnType<typeof setInterval>;
  private autopilot: AutomaticMvAutopilotHook | null = null;
  /** `onResult`: called once when a drive of a run has ended (whatever its result) and when a publication receipt added platform drafts, so that the autopilot looks at the run at once instead of at its next sweep. */
  constructor(private readonly runtime: RuntimeService, private readonly options: { root?: string; run?: typeof runAuto; onResult?: (songId: string, aspect: MVAspectRatio) => void } = {}) {}
  private get db() { return this.runtime.getStore().db; }
  private row(songId: string, aspect: MVAspectRatio): RunRow | undefined {
    return this.db.prepare('SELECT song_id,aspect,run_root,progress_json FROM mv_runs WHERE song_id=? AND aspect=?').get(songId, aspect) as RunRow | undefined;
  }
  private marker(row: RunRow): AutomaticMvProgress | undefined { return JSON.parse(row.progress_json).automatic; }
  private decisionId(songId: string, view: MvAspectView): string | null {
    const board = view.storyboard;
    if (!board?.confirmation) return null;
    const decisions = [board.confirmation, view.sample?.current && view.sample.plan_digest === board.plan_digest ? view.sample.confirmation : null];
    const records = decisions.filter(item => !!item).map(item => ({ id: item!.confirmation_id, at: item!.created_at }));
    const mv = new SongMVConfirmationService(this.runtime).latestOnFinalized(songId, new SongService(this.runtime).get(songId), view.aspect);
    if (mv && mv.proposal_digest === view.proposal?.proposal_digest) records.push({ id: mv.confirmation_id, at: mv.created_at });
    if (view.clip_set?.current && view.clip_set.selection) records.push({ id: view.clip_set.selection.selection_id, at: view.clip_set.selection.created_at });
    return records.sort((a, b) => a.at.localeCompare(b.at)).at(-1)?.id ?? null;
  }
  /** The autopilot driver of this Runtime (once it exists): which runs it owns, and where every marker change is reported. */
  attachAutopilot(hook: AutomaticMvAutopilotHook | null): void { this.autopilot = hook; }
  private save(row: RunRow, marker: AutomaticMvProgress): void {
    this.db.prepare("UPDATE mv_runs SET progress_json=json_set(progress_json,'$.automatic',json(?)),updated_at=? WHERE song_id=? AND aspect=?")
      .run(JSON.stringify(marker), marker.updated_at, row.song_id, row.aspect);
    try {
      const owner = this.autopilot?.ownerOf(row.song_id, row.aspect, row.run_root);
      if (owner) this.autopilot!.changed({ production_id: owner.production_id, song_id: row.song_id, aspect: row.aspect, state: marker.state, message: marker.message, decision_id: marker.decision_id });
    } catch (error) { console.error('[runtime] autopilot hook failed', { song_id: row.song_id, error: String(error) }); }
  }
  schedule(songId: string, tag: string, retry = false): void {
    assertZeroPaidAllowed("automatic_mv_schedule", `AutomaticMvExecution.schedule(${songId}:${tag})`);
    if (this.stopping) return;
    const parsed = MvAspectTag.safeParse(tag);
    if (!parsed.success) return;
    const aspect = mvAspectOfTag(parsed.data), row = this.row(songId, aspect);
    if (!row) return;
    try {
      const view = new MvPipelineService(this.runtime).pipeline(songId).aspects.find(item => item.aspect === aspect)!, board = view.storyboard;
      if (!board?.confirmation || board.version_id !== new SongService(this.runtime).get(songId).finalized_version_id) return;
      // A run that was ended (closeRun: the user ended the production, or an agent closed the run) is not an ordinary run to go on with.
      if (view.closure) return;
      const decisionId = this.decisionId(songId, view)!;
      const old = this.marker(row);
      if (old?.decision_id === decisionId && (!retry || !['blocked', 'agent'].includes(old.state))) return;
      this.save(row, { ...(old?.subtitle_style_id ? { subtitle_style_id: old.subtitle_style_id, subtitle_appearance: old.subtitle_appearance } : {}), ...(retry && old?.restyle ? { restyle: true } : {}), decision_id: decisionId, storyboard_id: board.storyboard_id, plan_digest: board.plan_digest, version_id: board.version_id,
        state: 'queued', message: '决定已保存，系统按原运行继续处理', updated_at: new Date().toISOString() });
      this.dispatch(songId, aspect);
    } catch (error) { console.error('[runtime] cannot schedule MV', { song_id: songId, error: String(error) }); }
  }
  scheduleSubtitleStyle(songId: string, tag: string, raw: unknown): void {
    assertZeroPaidAllowed("automatic_mv_schedule", `AutomaticMvExecution.scheduleSubtitleStyle(${songId}:${tag})`);
    const parsed = ApplySubtitleAppearanceInput.safeParse(raw);
    if (!parsed.success)
      throw new PlatformError('VALIDATION_FAILED', '请选择有效的字幕风格', '刷新后重新选择。', 422);
    const body = parsed.data, { style_id, sample_digest, ...appearance } = body;
    const aspect = mvAspectOfTag(MvAspectTag.parse(tag)), row = this.row(songId, aspect);
    const view = new MvPipelineService(this.runtime).pipeline(songId).aspects.find(item => item.aspect === aspect)!;
    const board = view.storyboard, sample = view.sample, old = row && this.marker(row);
    if (!row || !board?.confirmation || !sample?.current || sample.confirmation?.decision === 'reject' || view.proposal?.decision === 'approve' || sample.sample_digest !== body.sample_digest)
      throw new PlatformError('GRAPH_CONFLICT', '当前样片已变化或成片已确认', '成片确认前可以选用字幕，请刷新后操作。', 409);
    if (old && ['queued', 'running'].includes(old.state)) throw new PlatformError('RUNTIME_BUSY', '当前任务仍在处理', '处理结束后再修改字幕风格。', 409);
    this.save(row, { decision_id: this.decisionId(songId, view)!, storyboard_id: board.storyboard_id, plan_digest: board.plan_digest, version_id: board.version_id,
      state: 'queued', message: '正在本地更换字幕风格，保留原音和全部分镜', updated_at: new Date().toISOString(), subtitle_style_id: style_id as SubtitleStyleId, subtitle_appearance: appearance, restyle: true });
    this.dispatch(songId, aspect);
  }
  resumeInterrupted(): void {
    this.reconcilePublicationReceipts();
    if (!this.receiptTimer && !this.stopping) this.receiptTimer = setInterval(() => this.reconcilePublicationReceipts(), 30_000).unref();
    const rows = this.db.prepare("SELECT song_id,aspect FROM mv_runs WHERE json_extract(progress_json,'$.automatic.state') IN ('queued','running')").all() as RunRow[];
    for (const row of rows) this.dispatch(row.song_id, row.aspect);
  }
  private draftCount(songId: string, aspect: MVAspectRatio): number {
    try { return (this.db.prepare('SELECT COUNT(*) AS n FROM mv_drafts WHERE song_id=? AND aspect=?').get(songId, aspect) as { n: number }).n; } catch { return 0; }
  }
  reconcilePublicationReceipts(): void {
    if (this.stopping) return;
    const base = this.options.root ?? join(dirname(machineConfig().dataDir), 'mv');
    if (!existsSync(base)) return;
    const root = realpathSync(base), service = new MvPipelineService(this.runtime);
    const rows = this.db.prepare('SELECT song_id,aspect,run_root,progress_json FROM mv_runs WHERE run_root IS NOT NULL').all() as RunRow[];
    for (const row of rows) {
      try {
        const file = join(row.run_root!, 'publishing', 'publication-receipt.json');
        if (!existsSync(file)) continue;
        const runRoot = realpathSync(row.run_root!), receiptFile = realpathSync(file);
        if (!inside(root, runRoot) || !inside(runRoot, receiptFile) || realpathSync(service.storyboard(row.song_id, mvAspectTag(row.aspect))!.run_root) !== runRoot) throw new Error('发布回执不在原运行的受管目录中');
        if (statSync(receiptFile).size > 1024 * 1024) throw new Error('发布回执过大');
        const receipt = MvPublicationReceipt.parse(read(receiptFile));
        if (receipt.song_id !== row.song_id || receipt.aspect !== row.aspect) throw new Error('发布回执的歌曲或画幅不匹配');
        const before = this.draftCount(row.song_id, row.aspect);
        this.runtime.getStore().transaction(() => {
          for (const record of receipt.records) service.recordDraft(row.song_id, mvAspectTag(row.aspect), record);
        });
        // New drafts are the end of an autopilot production's delivery: it looks at the run now (the wake of a finished drive) instead of at its next sweep.
        if (this.draftCount(row.song_id, row.aspect) > before) {
          try { this.options.onResult?.(row.song_id, row.aspect); } catch (error) { console.error('[runtime] automatic MV result hook failed', { song_id: row.song_id, error: String(error) }); }
        }
      } catch (error) { console.error('[runtime] publication receipt sync failed; retained for retry', { song_id: row.song_id, aspect: row.aspect, error: String(error) }); }
    }
  }
  private dispatch(songId: string, aspect: MVAspectRatio): void {
    const key = `${songId}:${aspect}`;
    if (this.stopping || this.active.has(key)) return;
    const row = this.row(songId, aspect), marker = row && this.marker(row);
    if (!marker || !['queued', 'running'].includes(marker.state)) return;
    const controller = new AbortController(); this.controllers.set(key, controller);
    const done = this.tail.then(() => new Promise<void>(resolve => setImmediate(resolve))).then(() => this.drive(songId, aspect, controller.signal))
      .catch(error => console.error('[runtime] MV queue failed', { song_id: songId, error: String(error) }))
      .finally(() => {
        this.active.delete(key); this.controllers.delete(key);
        if (!this.stopping) { try { this.options.onResult?.(songId, aspect); } catch (error) { console.error('[runtime] automatic MV result hook failed', { song_id: songId, error: String(error) }); } }
        const latest = this.row(songId, aspect);
        if (!this.stopping && latest && this.marker(latest)?.state === 'queued') this.dispatch(songId, aspect);
      });
    this.active.set(key, done); this.tail = done;
  }
  /**
   * The production that drove this run ended (the user's 「结束」, a source that is gone, a defect): the drive in flight is stopped like at a Runtime stop (its call is aborted, the original paid
   * tasks stay as they are and are never resubmitted) and the marker says the run is not processed any more, so nothing new starts on it (no video generation, no platform drafts). The run itself
   * is closed by `closeRun` (which refuses while the marker is queued or running, so this comes first). Delivered and done runs are left as they are.
   */
  async cancel(songId: string, aspect: MVAspectRatio): Promise<{ stopped: boolean /* a drive was in flight and was aborted */ }> {
    const key = `${songId}:${aspect}`, blocked = (): boolean => {
      const row = this.row(songId, aspect), marker = row && this.marker(row);
      if (!row || !marker || ['delivered', 'done', 'blocked'].includes(marker.state)) return false;
      this.save(row, { ...marker, state: 'blocked', message: '这次自动制作已被结束，这次运行不再继续处理', updated_at: new Date().toISOString() });
      return true;
    };
    // Blocked first: a drive that ends now must not queue itself again; blocked once more after it settled: a call that ignored the abort may have written its own result meanwhile.
    const stopped = this.controllers.has(key);
    blocked();
    this.controllers.get(key)?.abort();
    await this.active.get(key)?.catch(() => undefined);
    blocked();
    return { stopped };
  }
  async idle(): Promise<void> { while (this.active.size) await Promise.allSettled(this.active.values()); }
  async stop(): Promise<void> {
    this.stopping = true;
    if (this.receiptTimer) clearInterval(this.receiptTimer);
    for (const timer of this.timers) clearTimeout(timer);
    for (const controller of this.controllers.values()) controller.abort();
    await this.idle();
  }
  private async drive(songId: string, aspect: MVAspectRatio, signal: AbortSignal): Promise<void> {
    assertZeroPaidAllowed("automatic_mv_schedule", `AutomaticMvExecution.drive(${songId}:${aspect})`);
    const row = this.row(songId, aspect), marker = row && this.marker(row);
    if (!row || !marker || signal.aborted) return;
    const update = (state: AutomaticMvProgress['state'], message: string) => {
      const current = this.row(songId, aspect);
      if (current && this.marker(current)?.decision_id === marker.decision_id)
        this.save(current, { ...marker, state, message: message.slice(0, 600), updated_at: new Date().toISOString() });
    };
    try {
      const service = new MvPipelineService(this.runtime), viewBefore = service.pipeline(songId).aspects.find(item => item.aspect === aspect)!, board = viewBefore.storyboard;
      const song = new SongService(this.runtime).get(songId);
      if (this.runtime.getProject(song.project_id).status !== 'active' || !board?.confirmation || board.storyboard_id !== marker.storyboard_id ||
        board.plan_digest !== marker.plan_digest || board.version_id !== song.finalized_version_id || marker.version_id !== song.finalized_version_id || this.decisionId(songId, viewBefore) !== marker.decision_id)
        throw new Error('当前项目、定稿或已确认分镜已经变化，请核对最新内容');
      if (!row.run_root || !isAbsolute(row.run_root)) throw new Error('缺少原 MV 运行目录');
      const config = machineConfig(), root = realpathSync(this.options.root ?? join(dirname(config.dataDir), 'mv')), runRoot = realpathSync(row.run_root);
      if (!inside(root, runRoot) || realpathSync(board.run_root) !== runRoot) throw new Error('MV 运行目录不在本机受管目录中');
      const state = MVRunState.parse(read(join(runRoot, 'mv-state.json'))), lockBytes = readFileSync(join(runRoot, 'source-lock.json'));
      const lock = MVSourceLock.parse(JSON.parse(lockBytes.toString('utf8')));
      const current = read(join(runRoot, 'plan/current.json')) as { path: string; sha256: string };
      const planPath = realpathSync(join(runRoot, current.path));
      if (!inside(runRoot, planPath)) throw new Error('冻结方案路径越界');
      const planBytes = readFileSync(planPath), plan = MVDirectionPlanV2.parse(JSON.parse(planBytes.toString('utf8')));
      const flow = read(join(runRoot, 'flow.json')) as { schema: string; site: string; storyboard?: { storyboard_id: string; plan_digest: string; estimate_digest: string } };
      const project = read(join(runRoot, 'mv-project.json')) as { project_id: string };
      if (state.song_id !== songId || state.aspect_ratio !== aspect || lock.song_id !== songId || lock.version_id !== board.version_id ||
        lock.master.material_id !== song.finalization?.candidate?.material_id || lock.master.sha256 !== song.finalization?.candidate?.sha256 ||
        state.source_lock_sha256 !== createHash('sha256').update(lockBytes).digest('hex') || state.plan?.sha256 !== board.plan_digest || current.sha256 !== board.plan_digest || createHash('sha256').update(planBytes).digest('hex') !== board.plan_digest ||
        checkMVDirectionContext(plan, { aspect_ratio: aspect, source_lock: lock }).length || board.scope !== state.scope || board.scope !== plan.window.scope ||
        board.duration_seconds !== (plan.window.end_frame - plan.window.start_frame) / 24 || digest(board.shots) !== digest(mvStoryboardShots(plan)) ||
        (board.singer?.subject_id ?? null) !== (plan.singer?.subject_id ?? null) || (board.singer?.card_version ?? null) !== (plan.singer?.card_version ?? null) ||
        flow.schema !== 'mv-flow-v1' || flow.site !== board.site || flow.storyboard?.storyboard_id !== board.storyboard_id ||
        flow.storyboard.plan_digest !== board.plan_digest || flow.storyboard.estimate_digest !== board.estimate_digest || project.project_id !== board.mv_project_id)
        throw new Error('原 MV 运行的歌曲、画幅、来源或冻结方案不一致');
      update('running', '系统正在按已确认方案处理，到下一处本人决定时停止');
      const owned = this.autopilot?.ownerOf(songId, aspect, row.run_root) != null;
      let result: Result;
      if (marker.restyle && marker.subtitle_style_id) {
        const target = viewBefore.sample?.confirmation?.decision === 'approve' ? 'final' : 'sample';
        const subtitles = read(join(runRoot, 'subtitles/subs.json')) as { font: { file: string }; timing_srt?: { path: string }; ass: { sha256: string } };
        const styleFile = join(runRoot, 'subtitles/style-selected.json');
        writeFileSync(styleFile, JSON.stringify({ schema: 'mv-subtitle-style-v1', font_file: join(runRoot, 'subtitles/fonts', subtitles.font.file),
          style: { style_id: marker.subtitle_style_id, ...marker.subtitle_appearance }, ...(subtitles.timing_srt ? { timing_srt: join(runRoot, 'subtitles/timing-source.srt') } : {}) }));
        const run = async (command: string, args: string[] = []) => {
          update('running', ({ final: '正在沿用已确认样片准备成片', subtitles: '正在生成所选字幕', assemble: '正在本地合成字幕与原画面', qc: '正在核验画面、原音和字幕', sample: '正在登记新样片', propose: '正在登记所选字幕的成片' } as Record<string, string>)[command] ?? '正在处理字幕');
          const result = await (this.options.run ?? runAuto)(['--run-root', runRoot, '--base-url', config.runtimeUrl, ...args], signal, command) as Result;
          if (![0, 21].includes(result.exit_code)) throw new Error(result.message ?? `字幕${command}失败，原样片已保留`);
          return result;
        };
        if (target === 'final') await run('final');
        await run('subtitles', ['--style', styleFile]);
        const updated = read(join(runRoot, 'subtitles/subs.json')) as typeof subtitles;
        const picks = Object.fromEntries(Object.entries(MVRunState.parse(read(join(runRoot, 'mv-state.json'))).shots).map(([id, shot]) => [id, shot.selected_version]));
        const existing = readdirSync(join(runRoot, 'assembly')).filter(name => /^a\d+$/.test(name) && existsSync(join(runRoot, 'assembly', name, 'assembly.json')))
          .map(name => read(join(runRoot, 'assembly', name, 'assembly.json')) as { assembly: number; stage?: string; plan_version: number; purpose: string; picks: unknown; subtitles: { ass_sha256: string } })
          .filter(item => item.plan_version === state.plan!.version && item.purpose === 'release_candidate' && (item.stage ?? 'sample') === target && canonicalSongJson(item.picks) === canonicalSongJson(picks) && item.subtitles.ass_sha256 === updated.ass.sha256)
          .sort((a, b) => b.assembly - a.assembly)[0];
        const assembly = existing?.assembly ?? (await run('assemble')).assembly;
        if (!assembly) throw new Error('没有可核验的字幕样片，原样片已保留');
        await run('qc', ['--assembly', String(assembly)]);
        result = { ...await run(target === 'final' ? 'propose' : 'sample', ['--assembly', String(assembly)]), schema: 'mv-auto-result-v1' };
        marker.restyle = false;
        update('running', '所选字幕已合成完成，正在更新确认内容');
      } else result = await (this.options.run ?? runAuto)(['--song', songId, '--aspect', aspect, '--run-root', runRoot, '--base-url', config.runtimeUrl, ...(owned ? AUTOPILOT_MV_AUTO_ARGS : [])], signal) as Result;
      if (result?.schema !== 'mv-auto-result-v1' || !Number.isInteger(result.exit_code) || typeof result.state !== 'string') throw new Error('MV 执行器没有返回有效的原运行结果');
      const view = service.pipeline(songId).aspects.find(item => item.aspect === aspect)!;
      if (result.exit_code === 21 && view.stages.some(stage => stage.state === 'waiting_user')) update('waiting_user', result.next?.detail ?? '下一步需要你确认');
      else if (result.exit_code === 0 && result.state === 'done' && view.stages.every(stage => ['done', 'skipped'].includes(stage.state))) update('done', '已存草稿，等你在平台发布');
      // an autopilot-owned run stops at `--skip-drafts`: everything but the platform drafts is finished, so the delivery package is ready
      else if (owned && result.exit_code === 0 && result.state === 'done' && view.stages.every(stage => stage.key === 'platform_drafts' || ['done', 'skipped'].includes(stage.state))) update('delivered', '交付包已就绪；存平台草稿需要能操作浏览器的 Agent');
      else if (result.exit_code === 24) {
        const latest = MVRunState.parse(read(join(runRoot, 'mv-state.json')));
        const jobIds = Object.keys(latest.shots).flatMap(id => {
          const ledger = MVShotLedger.parse(read(join(runRoot, 'shots', id, 'ledger.json')));
          if (ledger.shot_id !== id) throw new Error('原镜头回执与镜头不一致');
          return ledger.attempts.flatMap(attempt => attempt.status === 'submitted' && attempt.job_id ? [attempt.job_id] : []);
        });
        const live = jobIds.some(id => this.db.prepare("SELECT 1 FROM graph_jobs WHERE job_id=? AND project_id=? AND status IN ('queued','running')").get(id, board.mv_project_id));
        if (live) {
          update('running', '原任务仍在执行，系统将继续查询原结果');
          const timer = setTimeout(() => { this.timers.delete(timer); if (!this.stopping) this.dispatch(songId, aspect); }, 30_000);
          this.timers.add(timer);
        } else update('blocked', '未找到仍在执行的原任务，请核对原回执后继续');
      } else update((result.next?.actor_raw ?? result.next?.actor) === 'agent' ? 'agent' : 'blocked', result.message ?? result.next?.detail ?? `流程停在 ${result.state}，请查看原运行记录`);
    } catch (error) {
      if (!signal.aborted) {
        const message = error instanceof Error && error.name === 'Error' && !('code' in error) ? error.message : '原 MV 运行文件或本地执行条件不完整，请核对原运行后继续';
        update('blocked', message);
        console.error('[runtime] automatic MV stopped', { song_id: songId, aspect, error: String(error) });
      }
    }
  }
}
