/** `acp mv auto`: one command that drives a finalized song's MV through the whole flow of docs/product-spec.md section 3, stopping (exit 21) at every decision that is the user's:
 *   source-lock (short form by default) -> window -> plan (pushes the storyboard + cost estimate to the page)
 *   -> [user: 确认分镜] -> sample shots (prepare -> confirm -> resume -> fetch -> syncnet -> select/rework) -> subtitles -> assemble -> qc -> sample (registered on the page)
 *   -> [user: 确认样片 | 不认可 naming shots] -> final (adopt the approved sample, no new render) -> assemble -> qc -> propose
 *   -> [user: 确认 MV | 不认可 naming shots] -> attach -> drafts (full-song runs still cut clips and wait for selection first).
 * A reject names shots: each gets a fresh 3-version budget, the rest keep their chosen versions, and the same run goes round again.
 * Each real command keeps its own limits, shot freeze, unknown-outcome rule and run.lock. Model review is explicit and optional; unknown records are never replayed.
 * The orchestrator continues from saved files, ledgers and the page's decisions, with one driver at a time (run.lock). */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { MVAutoInput, MVProposal, MV_RUN_CLOSURE_LABELS, shotNextAction, type MVShotNextAction, type MvRunClosure } from '@acp/contract/video';
import { mvLeaseScope } from '@acp/contract/system';
import { acquireDriveLease, leaseBusyMessage, type DriveLeaseHandle } from '../drive-lease.ts';

import { MvLeased, MvRefusal, canonicalSha, errorStatus, flagInt, flagString, orNotFound, providerTasksCommand, readJsonFile, requireFlag, sameCommand, writeJsonAtomic, type Flags, type Json, type MvDeps, type MvResult } from './mv-core.ts';
import { MV_LEGACY_TARGET_CODE, serverVideoSuccesses } from './mv-gate.ts';
import { EDITS_PENDING_STATE, editsNext, editsSummary } from './mv-edits.ts';
import { fetchRunCaps, flowActive, flowMvType, persistMvType, readFlow, reportProgress, resolveMvType, runStage, tagOf } from './mv-flow.ts';
import { collectRejects } from './mv-final.ts';
import { acquireRunLock, blockedShotReason, readFrozenPlan, readPlanCurrent, readProject, readShotLedger, readSourceLock, readState, refreshRunState, runPaths, setPhase, stateExists, writeState, type RunPaths } from './mv-ledger.ts';
import { assemblyReviewReceiptFile, decideFinalAssembly, listAssemblies, nextPickSet, readAssemblyQc, settleShots } from './mv-settle.ts';
import { requestRunTarget } from './mv-prepare.ts';
import { runIsLocal } from './mv-target.ts';
import { proposalFiles } from './mv-propose.ts';
import { subtitleFiles } from './mv-subtitles.ts';

const SCHEMA = 'mv-auto-result-v1';
const MAX_ROUNDS = 400, MAX_CYCLES = 40;
export type MvRunner = (sub: string, flags: Flags, deps: MvDeps) => Promise<MvResult>;
interface Step { step: string; exit_code: number; state: string; code?: string }
interface AutoState { schema: 'mv-auto-state-v1'; reseeded: string[]; runs: number; last_run_at: string | null }
const autoStateFile = (paths: RunPaths) => `${paths.root}/auto-state.json`;
const readAuto = (paths: RunPaths): AutoState => existsSync(autoStateFile(paths)) ? readJsonFile(autoStateFile(paths)) : { schema: 'mv-auto-state-v1', reseeded: [], runs: 0, last_run_at: null };
const formatPicks = (picks: Record<string, number>): string => Object.entries(picks).map(([shot, version]) => `${shot}=v${version}`).join(',');

/** The aspect's end record (acp mv close), or null. A Runtime that cannot say (older, or unreachable: the inner steps report that themselves) counts as not ended. */
async function endedRun(deps: MvDeps, songId: string, aspect: string, runRoot: string): Promise<MvRunClosure | null> {
  try {
    const view = (await deps.api.video.mvPipeline(songId)).aspects.find(item => item.aspect === aspect);
    return view?.storyboard && resolve(view.storyboard.run_root) !== runRoot ? null : view?.closure ?? null;
  } catch { return null; }
}

export async function runMvAuto(flags: Flags, deps: MvDeps, run: MvRunner): Promise<MvResult> {
  const runRoot = resolve(requireFlag(flags, 'run-root')), paths = runPaths(runRoot), songId = requireFlag(flags, 'song');
  const aspectFlag = flagString(flags, 'aspect'), recordFlag = flagString(flags, 'aspect-record'), planFile = flagString(flags, 'plan-file'), slugFlag = flagString(flags, 'slug'), siteFlag = flagString(flags, 'site'), releasesDir = flagString(flags, 'releases-dir'), styleFlag = flagString(flags, 'style');
  const scopeFlag = flagString(flags, 'scope'), singerFlag = flagString(flags, 'singer'), rangesFlag = flagString(flags, 'ranges'), noDrafts = flags['skip-drafts'] === true, sceneOnly = flags['scene-only'] === true, typeFlag = flagString(flags, 'type');
  const mvType = resolveMvType(paths, typeFlag, sceneOnly);   // a dance MV (this round) or another type than the run started with is refused before anything is done
  const existing = stateExists(paths) ? readState(paths) : null;
  if (existing && existing.song_id !== songId) throw new MvRefusal('MV_RUN_OTHER_SONG', `这个 run_root 属于歌曲 ${existing.song_id}，不是 ${songId}`, '一次运行只做一首歌：换一个 --run-root。');
  const aspectKnown = aspectFlag ?? existing?.aspect_ratio ?? (recordFlag ? undefined : existsSync(paths.aspect) ? readJsonFile(paths.aspect).aspect_ratio : undefined);
  if (aspectKnown === undefined && recordFlag === undefined) throw new MvRefusal('MV_ASPECT_MISSING', '没有画幅：既没有 --aspect / --aspect-record，这次运行也没有记录过画幅（画幅不使用默认值）', '先问用户：抖音竖屏（9:16）还是 B 站横屏（16:9），再带 --aspect 运行。', {}, 'aspect_missing', { actor: 'agent', action: 'ask_user_aspect', detail: '去问用户画幅（抖音竖屏 9:16 / B 站横屏 16:9），不要猜。' });
  const input = MVAutoInput.parse({ schema: 'mv-auto-v1', run_root: runRoot, song_id: songId, ...(aspectKnown ? { aspect: aspectKnown } : {}), ...(recordFlag ? { aspect_record: recordFlag } : {}), ...(planFile ? { plan_path: planFile } : {}),
    rework: flagString(flags, 'rework') ?? 'agent', watch_minutes: flagInt(flags, 'max-minutes') ?? 30 });

  const lockHandle = acquireRunLock(paths, deps);
  // The Runtime drive lease (`mv:<song>:<aspect>`) is what other hosts and agents see; the run.lock above is the precise guard on this host. A Runtime without lease routes: run.lock alone.
  let lease: DriveLeaseHandle | null = null;
  const leaseLost = (): void => { if (lease?.lost()) throw new MvLeased(`这次 MV 运行的 Runtime 驱动租约已被别的驱动接管（${lease.scope}）`, { scope: lease.scope, holder: 'unknown', expires_at: lease.expires_at, retry_after_seconds: 1 }, true); };
  const steps: Step[] = [];
  const deadline = Date.parse(deps.now()) + input.watch_minutes * 60_000;
  // The inner steps talk to the same Runtime as this command, so the commands they print (provider-tasks, ...) name it too.
  const call = async (sub: string, extra: Flags = {}): Promise<MvResult> => {
    const result = await run(sub, { 'run-root': runRoot, ...(typeof flags['base-url'] === 'string' ? { 'base-url': flags['base-url'] } : {}), ...extra }, deps); steps.push({ step: sub + (extra.shot ? `:${String(extra.shot)}` : extra.assembly ? `:a${String(extra.assembly)}` : ''), exit_code: result.exit_code, state: result.state, ...(result.code ? { code: String(result.code) } : {}) }); return result; };
  const progress = (): Json => {
    if (!stateExists(paths)) return {};
    const state = readState(paths);
    return { phase: state.phase, stage: readFlowStage(paths), shots: state.shots, assemblies: state.assemblies, ...(flowActive(paths) ? { mv_type: flowMvType(readFlow(paths)) } : {}), ...(readFlow(paths).scene_only ? { scene_only: true } : {}) };
  };
  // The Runtime was unreachable (6) or draining (26) during an inner step: that step's own next.command (`acp mv resume ...`) has neither `auto` nor --base-url, so the
  // command to run again is this whole `acp mv auto ...` invocation, and the fix text names it instead of the inner step.
  const halt = (result: MvResult, at: string): MvResult => {
    const runtimeDown = result.exit_code === 6 || result.exit_code === 26;
    const again = sameCommand('auto', flags), inner = typeof result.next?.command === 'string' ? result.next.command : null;
    const fix = runtimeDown && typeof result.fix === 'string' && inner ? result.fix.split(inner).join(again) : result.fix;
    return { schema: SCHEMA, ok: result.ok, state: result.state, exit_code: result.exit_code, ...(result.code ? { code: result.code } : {}), ...(result.message ? { message: result.message } : {}), ...(fix ? { fix } : {}),
      ...Object.fromEntries(['proposal', 'decision', 'note', 'record', 'ledger_id', 'alerts', 'slots', 'attached', 'sample', 'clips', 'outcomes', 'storyboard'].filter(key => result[key] !== undefined).map(key => [key, result[key]])),
      stopped_at: at, stopped_result: result.schema, steps, progress: progress(), next: runtimeDown ? { ...result.next, command: again } : result.next };
  };
  const stalled = (message: string): MvResult => ({ schema: SCHEMA, ok: false, state: 'stalled', exit_code: 2, code: 'MV_AUTO_STALLED', message, fix: '运行 acp mv status 查看每个镜头的下一步。', steps, progress: progress(), next: { actor: 'agent', action: 'mv_status', detail: 'acp mv status' } });
  const tolerated = (result: MvResult, ...states: string[]): boolean => result.exit_code === 0 || (result.exit_code === 2 && states.includes(result.state));
  try {
    const taken = await acquireDriveLease(deps.leases, mvLeaseScope(songId, aspectKnown ?? 'new'));
    if (taken.kind === 'busy') throw new MvLeased(leaseBusyMessage('这次 MV 运行', taken), { scope: taken.scope, holder: taken.holder, expires_at: taken.expires_at, retry_after_seconds: taken.retry_after_seconds });
    if (taken.kind === 'held') lease = taken.handle;
    // A run the user ended (acp mv close) goes on only when the user asked for it again (--reopen); the first progress report then reopens it on the Runtime.
    if (existing?.aspect_ratio) {
      const ended = await endedRun(deps, songId, existing.aspect_ratio, runRoot);
      if (ended && flags.reopen !== true) return { schema: SCHEMA, ok: false, state: 'run_closed', exit_code: 2, code: 'MV_RUN_CLOSED',
        message: `这首歌 ${existing.aspect_ratio} 的 MV 运行已于 ${ended.created_at} 结束（${MV_RUN_CLOSURE_LABELS[ended.reason]}：${ended.note}），不续跑`,
        fix: '结束是用户的决定：用户明确要重新做这个 MV 时，才带 --reopen 重跑这条命令（会继续花生成费用）。', steps, progress: progress(),
        next: { actor: 'user', action: 'ask_user_reopen', detail: '这个 MV 已按用户的话结束；只有用户说要重新做，才带 --reopen 续跑。' } };
      if (ended) { try { await reportProgress(deps, paths, existing, readProject(paths), existing.phase, '按用户要求重新打开已结束的 MV 运行'); } catch { /* best effort: the next report reopens it */ } }
    }
    // `--site local` is written into the run_root before anything else: this command stops at the user's 确认分镜 (exit 21) long before the first prepare pins the run, and whoever continues it
    // (the Runtime's automatic execution, the skill's 「继续」) calls `mv auto` without --site. The record is what keeps those continuations on this machine (mv-target.ts).
    requestRunTarget(paths, deps, siteFlag);
    const auto = readAuto(paths);
    writeJsonAtomic(autoStateFile(paths), { ...auto, runs: auto.runs + 1, last_run_at: deps.now() });

    // ---- 1. the run: doctor, source-lock -----------------------------------------------------------------------------------------------------
    if (!existing || existing.aspect_ratio === null || existing.phase === 'aspect_missing') {
      if (!existing) { const doctor = await call('doctor'); if (doctor.exit_code !== 0) return halt(doctor, 'doctor'); }
      const sourceFlags: Flags = { song: songId, ...(aspectFlag ? { aspect: aspectFlag } : {}), ...(recordFlag ? { 'aspect-record': recordFlag } : {}), ...(slugFlag ? { slug: slugFlag } : {}), ...(scopeFlag ? { scope: scopeFlag } : {}) };
      const locked = await call('source-lock', sourceFlags);
      if (locked.exit_code !== 0) return halt(locked, 'source-lock');
    }
    // The type the user chose is recorded with the run now (this call stops at plan_needed long before any plan exists), so the call that brings the plan keeps it.
    if (typeFlag !== undefined) persistMvType(paths, mvType);
    // ---- 2. window and plan (the plan pushes the storyboard and its cost estimate to the page) ---------------------------------------------------------------
    if (!existsSync(paths.windowSelection)) { const windowed = await call('window'); if (windowed.exit_code !== 0) return halt(windowed, 'window'); }
    const planFlags: Flags = { ...(planFile ? { 'plan-file': planFile } : {}), ...(singerFlag ? { singer: singerFlag } : {}), ...(typeFlag ? { type: typeFlag } : {}), ...(sceneOnly ? { 'scene-only': true } : {}), ...(siteFlag && siteFlag !== 'local' ? { site: siteFlag } : {}) };
    if (planFile) { const planned = await call('plan', planFlags); if (planned.exit_code !== 0) return halt(planned, 'plan'); }
    else if (!readPlanCurrent(paths)) return { schema: SCHEMA, ok: true, state: 'plan_needed', exit_code: 0, steps, progress: progress(), next: { actor: 'agent', action: 'director_plan', detail: sceneOnly ? '窗口已选定：按该窗口出纯场景 v2 分镜方案（全是 act 镜头，不出歌手、没有口型镜头），再带 --plan-file <方案.json> --scene-only 继续（有 --type 时一并带上）。开头完整稳定，从建立、推进到高潮和收束，不借上一段尾巴。'
        : '窗口已选定：把窗口、画幅、MV 类型和人物参考交给导演 Skill（mv-storyboard-director），只覆盖该窗口（演唱 MV 默认约三分之一镜头对口型，故事 MV 只有过场、演唱会这类镜头对口型，逐镜由方案定）。开头完整稳定，从建立、推进到高潮和收束，不借上一段尾巴；带 --plan-file <方案.json> 继续（有 --type 时一并带上）。' } };

    // ---- 3. the cycles: each pass does what the files and the user's decisions say is next -----------------------------------------------------------------
    for (let cycle = 0; cycle < MAX_CYCLES; cycle++) {
      leaseLost();
      const state = readState(paths), lock = readSourceLock(paths), project = readProject(paths), legacy = !flowActive(paths);

      // 3a. the user's rejects (sample MV or finished MV) name shots: each gets 3 fresh versions and goes back to the sample stage
      if (!legacy && (await collectRejects(deps, paths, state, lock)).length) { const r = await call('apply-reject'); if (r.exit_code !== 0) return halt(r, 'apply-reject'); continue; }

      // 3b. before any money: the user confirms the storyboard and its cost estimate on the page
      if (!legacy) {
        const current = readPlanCurrent(paths)!;
        const board = await orNotFound(deps.api.video.mvStoryboard(state.song_id, tagOf(state)));
        if (!board || board.plan_digest !== current.sha256 || board.current !== true) {
          if (!planFile) return { schema: SCHEMA, ok: true, state: 'plan_needed', exit_code: 0, steps, progress: progress(), next: { actor: 'agent', action: 'mv_plan', detail: '页面上没有当前方案的分镜：acp mv plan --plan-file <方案.json> 重新交给页面。' } };
          const again = await call('plan', planFlags); if (again.exit_code !== 0) return halt(again, 'plan');
          continue;
        }
        // The user changed the storyboard on the page: nothing is paid and nothing waits for a click; the agent replans the named shots and pushes the new plan.
        if (board.edits?.status === 'pending' && !board.confirmation) {
          await reportProgress(deps, paths, state, project, 'awaiting_storyboard_replan', '等 Agent 按你在页面上的修改重排分镜');
          return { schema: SCHEMA, ok: true, state: EDITS_PENDING_STATE, exit_code: 0, steps, progress: progress(), storyboard: { storyboard_id: board.storyboard_id, edits: editsSummary(board.edits) }, next: editsNext(board.edits) };
        }
        if (!board.confirmation) {
          await reportProgress(deps, paths, state, project, 'awaiting_storyboard_confirmation', '分镜和费用估算等你确认');
          return { schema: SCHEMA, ok: true, state: 'awaiting_storyboard_confirmation', exit_code: 21, steps, progress: progress(), storyboard: { storyboard_id: board.storyboard_id, estimate: board.estimate?.total ?? null, lip_sync: board.lip_sync },
            next: { actor: 'user', action: 'confirm_storyboard_on_page', detail: `请在歌曲流水线页面看过分镜和费用估算（全部镜头约 ${board.estimate?.total?.expected_coins ?? '暂无历史估算'} 金币，最多 ${board.estimate?.total?.max_coins ?? '暂无'}，仅为估算${runIsLocal(paths) ? '；这次运行指定在本机执行，免费，不会产生这笔费用' : ''}）后点「确认分镜」；确认后重跑 acp mv auto。` } };
        }
      }

      // 3c. every shot (sample or final stage) to a settled outcome
      const shotsStop = await settleAllShots();
      if (shotsStop) return shotsStop;

      // 3d. subtitles, films and deterministic QC of this cycle
      const filmStop = await assembleAndCheck();
      if (filmStop) return filmStop;

      // 3e. sample stage: the sample MV goes to the user; their approval moves every shot to the final stage
      if (!legacy && runStage(paths) === 'sample') {
        const sampled = await call('sample');
        if (sampled.exit_code === 2 && sampled.code === 'MV_SAMPLE_REJECTED') continue;
        if (sampled.exit_code !== 0) return halt(sampled, 'sample');
        const finalized = await call('final');
        if (finalized.exit_code !== 0) return halt(finalized, 'final');
        continue;
      }

      // 3f. final stage (or a legacy run): propose, read the user's decision, attach, clips, drafts
      const files = proposalFiles(runRoot), selected = readState(paths).assemblies.selected;
      if (existsSync(files.proposal) && MVProposal.parse(readJsonFile(files.proposal)).assembly === selected) {
        const decision = await call('confirmation', { song: songId });
        if (decision.exit_code === 2 && decision.code === 'MV_USER_REJECTED' && !legacy) { const r = await call('apply-reject'); if (r.exit_code !== 0) return halt(r, 'apply-reject'); continue; }
        if (decision.exit_code !== 0) return halt(decision, 'confirmation');
      } else {
        const proposed = await call('propose');
        if (proposed.exit_code !== 0) return halt(proposed, 'propose');
      }
      const slug = slugFlag ?? readSourceLock(paths).slug;
      if (!slug) return { schema: SCHEMA, ok: true, state: 'confirmed', exit_code: 0, steps, progress: progress(), next: { actor: 'agent', action: 'mv_attach', detail: '用户已确认，但不知道发行目录名：acp mv attach --run-root <R> --slug <slug>。' } };
      const attached = await call('attach', { slug, ...(releasesDir ? { 'releases-dir': releasesDir } : {}) });
      if (attached.exit_code !== 0) return halt(attached, 'attach');
      if (legacy) return { schema: SCHEMA, ok: true, state: 'done', exit_code: 0, steps, progress: progress(), attached: { slug, video: attached.video, attachment: attached.attachment }, next: attached.next };

      // A new excerpt is already the short deliverable; keep previously registered clip sets on their original flow.
      const shortForm = state.scope === 'excerpt' && !readFlow(paths).clips;
      const clips = shortForm ? null : await call('clips', rangesFlag ? { ranges: rangesFlag } : {});
      if (clips && clips.exit_code !== 0) return halt(clips, 'clips');
      if (noDrafts) return { schema: SCHEMA, ok: true, state: 'done', exit_code: 0, steps, progress: progress(), attached: { slug, video: attached.video, attachment: attached.attachment }, clips: clips?.clips ?? [], next: { actor: 'cli', action: 'mv_drafts', detail: '已跳过存草稿（--skip-drafts）：要存时 acp mv drafts --run-root <R>。' } };
      const drafts = await call('drafts', { 'browser-plugin': true });
      if (drafts.exit_code !== 0) return halt(drafts, 'drafts');
      await reportProgress(deps, paths, readState(paths), project, 'done', drafts.state === 'published' ? '平台已核实发布完成' : '已存草稿，等你在平台点发布');
      return { schema: SCHEMA, ok: true, state: 'done', exit_code: 0, steps, progress: progress(), attached: { slug, video: attached.video, attachment: attached.attachment }, outcomes: drafts.outcomes, next: drafts.next };
    }
    return stalled('流程转了太多轮仍没有收敛');
  } finally { lockHandle.release(); await lease?.release(); }

  // ---- helpers (closures over the run) -------------------------------------------------------------------------------------------------------------------
  /** Drives every shot to a settled outcome. Returns the result to stop with, or null when all shots are done. */
  async function settleAllShots(): Promise<MvResult | null> {
    const project = readProject(paths), plan = readFrozenPlan(paths), ids = plan.shots.map(s => s.id), state0 = readState(paths);
    let signature = '', stuck = 0, reported = '', legacyRebuilt = false;
    for (let round = 0; round < MAX_ROUNDS; round++) {
      leaseLost();
      const caps = await fetchRunCaps(deps, paths, state0, project.project_id, ids), successes = serverVideoSuccesses(caps);
      refreshRunState(paths, deps, readState(paths), successes);
      const nexts = new Map<string, MVShotNextAction>(ids.map(id => [id, shotNextAction(readShotLedger(paths, id), { server_video_successes: successes[id] ?? null })]));
      // A final re-generates the approved sample exactly, so a final that is not clean is not reworked: the best of what exists is taken (settleShots does it).
      const kind = (id: string): string => { const n = nexts.get(id)!, ledger = readShotLedger(paths, id); return n.action === 'agent_rework' && ledger.stage === 'final' && ledger.versions.length > 0 ? 'select' : n.action; };
      const by = (...actions: string[]) => ids.filter(id => actions.includes(kind(id)));
      const mark = JSON.stringify(ids.map(id => [id, readShotLedger(paths, id).stage, kind(id)]));
      const allDone = ids.every(id => nexts.get(id)!.action === 'done');
      if (mark !== reported && !allDone) { reported = mark; await reportProgress(deps, paths, readState(paths), project, runStage(paths) === 'final' ? 'final_generation' : 'sample_generation'); }
      if (by('select', 'blocked').length) {
        settleShots(paths, deps, successes);
        refreshRunState(paths, deps, readState(paths), successes);
        const blocked = ids.filter(id => readShotLedger(paths, id).blocked);
        if (blocked.length) return { schema: SCHEMA, ok: false, state: 'blocked', exit_code: 2, code: 'MV_BLOCKED', message: blockedShotReason(blocked, successes), fix: 'acp mv status 核对次数和失败回执；历史次数已满时，在页面查看上版样片并点名不认可。', steps, progress: progress(), next: { actor: 'agent', action: 'investigate_failures', detail: blockedShotReason(blocked, successes) } };
        continue;
      }
      if (by('reconcile').length) {
        // Read-only first: provider-tasks prints the original provider identity of the frozen attempt.
        const jobIds = by('reconcile').flatMap(id => readShotLedger(paths, id).attempts.filter(a => a.status === 'unknown' && a.job_id).map(a => a.job_id!));
        const command = jobIds[0] ? providerTasksCommand(jobIds[0], flags) : undefined;
        return { schema: SCHEMA, ok: true, state: 'reconcile_required', exit_code: 25, code: 'MV_OUTCOME_UNKNOWN', message: `镜头 ${by('reconcile').join('、')} 的提交结果未知，已冻结，没有重提`, steps, progress: progress(),
          next: { actor: 'agent', action: 'mv_reconcile', detail: `${command ? `先只读 ${command} 看原提供方身份；` : ''}运行 acp mv reconcile --run-root <R>（绝不重提），再重新运行 acp mv auto。`, ...(command ? { command } : {}) } };
      }
      const sig = JSON.stringify([...nexts.entries()]);
      if (allDone) return null;

      let acted = false;
      if (by('prepare_keyframe', 'prepare_node').length) { const r = await call('prepare', siteFlag ? { site: siteFlag } : {}); if (r.exit_code !== 0) return halt(r, 'prepare'); acted = true; }
      else if (by('authorize').length) {
        const r = await call('confirm');
        // A node prepared by the version before the aspect-scoped paid targets: prepare rebuilds it (nothing was authorized), then it is confirmed like any other. Once per run: a second time means it did not help.
        if (r.code === MV_LEGACY_TARGET_CODE && !legacyRebuilt) { legacyRebuilt = true; const rebuilt = await call('prepare', siteFlag ? { site: siteFlag } : {}); if (rebuilt.exit_code !== 0) return halt(rebuilt, 'prepare'); acted = true; continue; }
        if (r.exit_code !== 0) return halt(r, 'confirm');
        acted = true;
      }
      else if (by('submit', 'poll', 'fetch').length) {
        const minutes = Math.max(1, Math.ceil((deadline - Date.parse(deps.now())) / 60_000));
        const r = await call('resume', { 'until-change': true, 'max-minutes': String(minutes) });
        const alerts = (r.alerts as unknown[] | undefined)?.length ?? 0;
        if (r.exit_code === 24 && !(r.changed === true && alerts === 0 && r.timed_out !== true && Date.parse(deps.now()) < deadline)) return halt(r, 'resume');
        if (r.exit_code !== 0 && r.exit_code !== 24) return halt(r, 'resume');
        acted = true;
      } else if (by('syncnet').length) {
        for (const id of by('syncnet')) { const next = nexts.get(id) as Extract<MVShotNextAction, { action: 'syncnet' }>; const r = await call('syncnet', { shot: id, version: String(next.version) }); if (!tolerated(r, 'syncnet_fail')) return halt(r, 'syncnet'); }
        acted = true;
      } else if (by('agent_rework').length) {
        // A shot the USER rejected is never re-seeded blindly: the user's reasons and note decide how it is redone (new prompt / first frame), and a blind new seed would spend
        // one of the 3 fresh versions of the new budget without using any of the user's input. So auto stops with rework_needed for every shot of a user-reject budget, whatever --rework says.
        const auto2 = readAuto(paths), userRejected = (id: string): boolean => readShotLedger(paths, id).epoch?.reason === 'user_reject';
        const fresh = input.rework === 'reseed_then_agent' ? by('agent_rework').filter(id => !auto2.reseeded.includes(id) && !userRejected(id)) : [];
        if (fresh.length) {
          for (const id of fresh) { const r = await call('rework', { shot: id, issues: '自动返修：只换种子（第一次返修）' }); writeJsonAtomic(autoStateFile(paths), { ...readAuto(paths), reseeded: [...readAuto(paths).reseeded, id] }); if (r.exit_code !== 0) return halt(r, 'rework'); }
          acted = true;
        } else {
          refreshRunState(paths, deps, readState(paths), successes);
          const pending = by('agent_rework').map(id => { const n = nexts.get(id) as Extract<MVShotNextAction, { action: 'agent_rework' }>; return { shot: id, after_version: n.after_version, reasons: n.reasons, seed_only_possible: n.seed_only_possible }; });
          return { schema: SCHEMA, ok: true, state: 'rework_needed', exit_code: 0, shots: pending, steps, progress: progress(),
            next: { actor: 'agent', action: 'mv_rework', detail: `镜头 ${pending.map(p => p.shot).join('、')} 要返修（${pending.map(p => `${p.shot}: ${p.reasons.join(',') || '未通过'}`).join('；')}）：为每个镜头写新提示词或换首帧，运行 acp mv rework --run-root <R> --shot <S> [--prompt-file …] [--keyframe-file …] [--seed …] --issues "…"，然后重新运行 acp mv auto。每个镜头每轮最多 3 个成功版本，第 3 版仍不通过时自动取最佳；你在页面不认可并点名的镜头会重新获得 3 次。` } };
        }
      }
      stuck = sig === signature && !acted ? stuck + 1 : 0; signature = sig;
      if (!acted || stuck > 2) return stalled(`自动流程没有可执行的下一步：${JSON.stringify([...nexts.entries()].map(([id, n]) => [id, n.action]))}`);
    }
    return stalled('镜头流程转了太多轮仍没有收敛');
  }

  /** Subtitles, then assemble / QC until one film of the current cycle is selected. Returns the result to stop with, or null when a film is selected. */
  async function assembleAndCheck(): Promise<MvResult | null> {
    refreshRunState(paths, deps, readState(paths));
    if (readState(paths).phase !== 'shots_settled' && listAssemblies(paths).length === 0) setPhase(paths, deps, readState(paths), 'shots_settled', { blocked_reason: null }, 'shots_settled');
    if (!existsSync(subtitleFiles(runRoot).json)) { const r = await call('subtitles', styleFlag ? { style: styleFlag } : {}); if (r.exit_code !== 0) return halt(r, 'subtitles'); }
    const minAssembly = flowActive(paths) ? readFlow(paths).min_assembly : 1;
    for (let round = 0; round < 12; round++) {
      const state = readState(paths), used = state.assemblies.count, decision = decideFinalAssembly(paths);
      if (decision.settled && decision.selected !== null) {
        const bestFile = `${paths.root}/assembly/best-of.json`;
        if (!existsSync(bestFile) || canonicalSha(readJsonFile(bestFile)) !== canonicalSha(decision.best)) writeJsonAtomic(bestFile, decision.best);
        if (state.assemblies.selected !== decision.selected) { writeState(paths, deps, state, { assemblies: { count: state.assemblies.count, selected: decision.selected } }); setPhase(paths, deps, readState(paths), 'final_selected', { blocked_reason: null }, `final_${decision.basis}`); }
        return null;
      }
      const latest = listAssemblies(paths).filter(r => r.purpose === 'release_candidate' && r.assembly >= minAssembly).at(-1);
      const latestQc = latest ? readAssemblyQc(paths, latest.assembly) : null;
      if (!latest || (latestQc && (!latestQc.passed || existsSync(assemblyReviewReceiptFile(paths, latest.assembly))))) {
        const picks = nextPickSet(paths, used);
        if (!picks) return stalled('整片没有可再组装的镜头版本组合，也没有可取的成片');
        const r = await call('assemble', { pick: formatPicks(picks) });
        if (r.exit_code !== 0) return halt(r, 'assemble');
        continue;
      }
      if (!latestQc) { const r = await call('qc', { assembly: String(latest.assembly) }); if (r.exit_code !== 0) return halt(r, 'qc'); continue; }
      return stalled('已有成片未能进入确定性QC后的选择阶段（检查原QC与显式审核记录，不自动发起模型审核）');
    }
    return readState(paths).assemblies.selected === null ? stalled('整片流程没有收敛到一版成片') : null;
  }
}

function readFlowStage(paths: RunPaths): string | null {
  try { return flowActive(paths) ? runStage(paths) : null; } catch { return null; }
}
