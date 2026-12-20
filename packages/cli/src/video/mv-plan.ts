/** `acp mv plan`: freezes the director's v2 plan (plan/plan-v<k>.json + current.json) after checking it against the source lock, the window and the aspect record.
 * Once any shot has started paying, no shot may be renamed, added or removed. A plan upgrade invalidates only the shots whose input hash changed.
 * Full-MV rules (docs/product-spec.md section 3, 3.3): the MV has a type (`--type story|singing|dance`, frozen with the run in flow.json as mv_type; dance is refused this round) that only sets
 * the storyboard's default make-up; lip-sync is decided shot by shot, there is no share rule and nothing is refused for the number of lip-sync shots (a singing MV with none gets a soft
 * warning). The plan contract's own hard errors (sing shot at least half inside vocals, mouth inside face_visible, an empty shot has nobody) stay, so a frozen plan never holds the two page
 * warnings (lip-sync over an instrumental gap, lip-sync with nobody on screen); the page computes them again over the user's edits. The plan names the matched singer, whose character card
 * (from the singer library) every sing shot must use. After freezing, the storyboard (type, window, vocal segments, per-shot warnings) and its cost estimate are pushed to the page: the
 * user's 「确认分镜」 there is what lets `mv confirm` pay; edits the user made on the page wait for the agent's replan (acp mv storyboard-edits).
 * `--scene-only` (the user asked for a scene-only MV, no singer on camera) is the shorthand for "no singer, every shot without lip-sync" (a story MV): no shot may sing or lip-sync
 * (MV_SCENE_ONLY_HAS_SING) and no singer is named (MV_SCENE_ONLY_SINGER). The mode is recorded in flow.json (scene_only), the plan validation file, the result and, as a note, on the page's storyboard. */
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { MVWindowSelection, MV_CAPS, checkMVDirectionContext, checkMVLipSyncShots, checkMVSingerConsistency, checkShotLockAfterPayment, parseMVDirectionPlan, mvLipSyncShotWarnings, mvStoryboardShots, type MVDirectionPlanV2, type MVShotLedger, type MVShotV2, type MvFrameRange, type MvLipSyncSummary, type MvType, type PutMvStoryboardInput } from '@acp/contract/video';

import { MvRefusal, done, errorStatus, errorText, flagString, readJsonFile, requireFlag, sha256Hex, writeJsonAtomic, type Flags, type Json, type MvDeps, type MvResult } from './mv-core.ts';
import { EDITS_PENDING_STATE, assertEditsApplied, editsNext, editsSummary } from './mv-edits.ts';
import { MV_H3_CLOUD_WORKFLOWS, MV_SAMPLE_DIMENSIONS, type MvSite } from './mv-graph.ts';
import { emptyFlow, flowActive, patchFlow, persistMvType, readFlow, resolveMvType, tagOf, writeFlow } from './mv-flow.ts';
import { runIsLocal } from './mv-target.ts';
import { acquireRunLock, hasShotLedger, newShotLedger, readFrozenPlan, readInvalidated, readPlanCurrent, readProject, readShotLedger, readSourceLock, readState, refreshRunState, runPaths, setPhase, shotInputHash, timeline, writeShotLedger, writeState, type RunPaths } from './mv-ledger.ts';

const SCHEMA = 'mv-plan-result-v1';
const PLAN_PHASES = new Set(['window_selected', 'plan_needed', 'plan_frozen', 'prepared', 'generating', 'rework_needed', 'shots_settled', 'reconcile_required', 'blocked']);

/** The plan's prompt file: relative to the plan file first, then to the run_root; its SHA must equal the plan's. */
function locatePrompt(planDir: string, runRoot: string, shot: MVShotV2): string {
  const candidates = isAbsolute(shot.h3_prompt.path) ? [shot.h3_prompt.path] : [resolve(planDir, shot.h3_prompt.path), resolve(runRoot, shot.h3_prompt.path)];
  for (const candidate of candidates) if (existsSync(candidate)) {
    if (sha256Hex(readFileSync(candidate)) !== shot.h3_prompt.sha256) throw new MvRefusal('MV_PROMPT_SHA_MISMATCH', `镜头 ${shot.id} 的提示词文件 SHA 与方案不一致：${candidate}`, '方案里的 h3_prompt.sha256 必须等于提示词文件的 SHA-256：改了提示词就要更新方案。');
    return candidate;
  }
  throw new MvRefusal('MV_PROMPT_MISSING', `镜头 ${shot.id} 的提示词文件不存在：${shot.h3_prompt.path}`, '提示词路径相对方案文件所在目录（或 run_root）。');
}

async function measuredVocalSegments(paths: RunPaths, deps: MvDeps, vocalSha: string): Promise<{ start_frame: number; end_frame: number }[]> {
  const file = join(paths.window, 'vocal-segments.json');
  if (existsSync(file)) { const cached = readJsonFile(file); if (cached.vocal_sha256 === vocalSha) return cached.segments; }
  const envelope = await deps.engine.measureVocalEnvelope(join(paths.source, 'vocal.wav'));
  const segments = deps.engine.vocalSegmentsInFrames(envelope);
  mkdirSync(paths.window, { recursive: true });
  writeJsonAtomic(file, { schema: 'mv-vocal-segments-v1', vocal_sha256: vocalSha, segments });
  return segments;
}

/** The singer the plan names, checked against the singer library: ready card, same card version, every sing shot uses the singer and only the singer's references. */
export async function checkPlanSinger(deps: MvDeps, plan: MVDirectionPlanV2, wanted: string | undefined): Promise<{ subject_id: string; name: string; card_version: number } | null> {
  const sings = plan.shots.some(shot => shot.performance === 'sing');
  if (wanted !== undefined && plan.singer && plan.singer.subject_id !== wanted) throw new MvRefusal('MV_SINGER_MISMATCH', `--singer ${wanted} 与方案里写的歌手 ${plan.singer.subject_id} 不一致`, '方案的 singer.subject_id 与 --singer 必须是同一位歌手。');
  const id = plan.singer?.subject_id ?? wanted;
  if (!id) {
    if (!sings) return null;
    throw new MvRefusal('MV_SINGER_REQUIRED', '方案里有演唱镜头，却没有写这首歌匹配的歌手', '每首歌匹配一位歌手：先按声线和角色从人物资产库里挑（acp mv singer --action list），把 singer { subject_id, card_version, match_reason } 写进方案；人物资产库里没有合适的就先新建（acp mv singer --action create）。', {}, 'refused', { actor: 'agent', action: 'match_singer', detail: '从人物资产库里匹配一位歌手写进方案；没有合适的就新建，由用户在页面挑形象。' });
  }
  let singer: Json;
  try { singer = await deps.api.assets.getSinger(id); }
  catch (error) { if (errorStatus(error) === 404) throw new MvRefusal('MV_SINGER_NOT_FOUND', `人物资产库里没有歌手 ${id}（或已被删除）`, '用 acp mv singer --action list 看人物资产库；已删除的歌手要先在页面恢复。'); throw error; }
  if (singer.deleted_at) throw new MvRefusal('MV_SINGER_DELETED', `歌手 ${singer.name} 已被删除`, '在人物资产库页面恢复，或换一位歌手。');
  if (singer.state !== 'ready' || !singer.card) throw new MvRefusal('MV_SINGER_NOT_READY', `歌手 ${singer.name} 还没有人物规范卡（状态 ${singer.state}）`, singer.state === 'awaiting_pick' ? '等用户在人物资产库页面挑定形象；挑定后补写人物规范卡（acp mv singer --action card）。' : '先完成这位歌手的形象和人物规范卡。', { missing: singer.missing ?? [] });
  if (plan.singer && plan.singer.card_version !== singer.card.version) throw new MvRefusal('MV_SINGER_CARD_VERSION', `方案按人物规范卡第 ${plan.singer.card_version} 版写，歌手现在是第 ${singer.card.version} 版`, '按最新的人物规范卡更新方案里的参考图和 card_version。');
  const issues = checkMVSingerConsistency(plan, { subject_id: singer.subject_id, reference_sha256s: (singer.card.references as Json[]).map(ref => ref.sha256) });
  if (issues.length) throw new MvRefusal('MV_SINGER_INCONSISTENT', `方案里的演唱镜头没有用匹配的歌手：${issues.slice(0, 4).join('；')}`, '整首歌所有唱歌镜头都要用同一位歌手的人物规范卡参考图（写进 identity_pack 与镜头 references）。', { issues });
  return { subject_id: String(singer.subject_id), name: String(singer.name), card_version: Number(singer.card.version) };
}

/** What the page's storyboard says about the lip-sync line of a scene-only MV (the page shows `lip_sync.warnings` as they are). */
export const MV_SCENE_ONLY_NOTE = '纯场景 MV（不出歌手）：按你的要求，这份分镜没有口型镜头，也不出歌手';
/** Scene-only MV: every shot that has someone sing or lip-sync on screen (a sing shot, a sing audio mode, or any lip-sync drive track), with why. The contract ties these together, each is checked anyway. */
export function sceneOnlyViolations(plan: Pick<MVDirectionPlanV2, 'shots'>): Array<{ shot: string; reason: string }> {
  const out: Array<{ shot: string; reason: string }> = [];
  for (const shot of plan.shots) {
    const reasons: string[] = [];
    if (shot.performance !== 'act') reasons.push(`performance=${shot.performance}`);
    if (shot.audio_mode === 'sing') reasons.push('audio_mode=sing');
    if (shot.lip_drive.track !== 'none') reasons.push(`lip_drive.track=${shot.lip_drive.track}`);
    if (reasons.length) out.push({ shot: shot.id, reason: reasons.join('，') });
  }
  return out;
}

/** The measured vocal segments the page needs (absolute song frames), cut to the window. More than the Runtime accepts (400) is left out: unknown means no instrumental check, never a silent cut. */
export function windowVocalSegments(vocal: readonly MvFrameRange[], window: { start_frame: number; end_frame: number }): MvFrameRange[] | undefined {
  const clipped = vocal.map(range => ({ start_frame: Math.max(range.start_frame, window.start_frame), end_frame: Math.min(range.end_frame, window.end_frame) })).filter(range => range.end_frame > range.start_frame);
  return clipped.length <= 400 ? clipped : undefined;
}

/** What the page's storyboard says about lip-sync: the counts, the soft plan-level warning (or the scene-only note) and the per-shot warnings (instrumental gap, nobody on screen; none for a frozen plan). */
export function lipSyncSummary(plan: MVDirectionPlanV2, mvType: MvType, sceneOnly: boolean, vocal: readonly MvFrameRange[]): MvLipSyncSummary {
  const check = checkMVLipSyncShots(plan, { mv_type: mvType, has_vocals: vocal.length > 0 });
  return { shots: check.shots, lip_sync_shots: check.lip_sync_shots, share: check.share, warnings: sceneOnly ? [MV_SCENE_ONLY_NOTE] : check.warnings, mv_type: mvType,
    shot_warnings: mvLipSyncShotWarnings(mvStoryboardShots(plan), windowVocalSegments(vocal, plan.window) ?? null) };
}

/** `acp mv plan` printed `lip_sync.refusal` (always null since the share rule went); outputs only add fields, so it stays in the printed result (never in the push body, the contract is strict). */
export const lipSyncOutput = (summary: MvLipSyncSummary): MvLipSyncSummary & { refusal: null } => ({ ...summary, refusal: null });

/** Pushes the frozen storyboard and asks the Runtime for the cost estimate; the user confirms both on the page. Idempotent per plan digest. */
export async function pushStoryboard(deps: MvDeps, paths: RunPaths, plan: MVDirectionPlanV2, planSha: string, planVersion: number, site: MvSite, singer: { subject_id: string; name: string; card_version: number } | null,
  facts: { mv_type: MvType; scene_only: boolean; vocal: readonly MvFrameRange[] }): Promise<Json> {
  const state = readState(paths), lock = readSourceLock(paths), project = readProject(paths);
  const frames = plan.window.end_frame - plan.window.start_frame, vocalSegments = windowVocalSegments(facts.vocal, plan.window);
  const body: PutMvStoryboardInput = {
    ...(plan.preparation ? { preparation: plan.preparation } : {}),
    version_id: lock.version_id, plan_digest: planSha, plan_version: planVersion, scope: state.scope, duration_seconds: Math.max(frames / 24, 0.1), run_root: paths.root, mv_project_id: project.project_id, singer,
    site, runninghub_workflow_id: MV_H3_CLOUD_WORKFLOWS[site], sample: MV_SAMPLE_DIMENSIONS[state.aspect_ratio!],
    shots: mvStoryboardShots(plan),
    lyric_cues: deps.engine.parseSrt(readFileSync(join(paths.source, 'lyrics.srt'), 'utf8').replace(/^\uFEFF/, '')).map(cue => ({ start_frame: Math.round(cue.start_sample / 2000), end_frame: Math.round(cue.end_sample / 2000), text: cue.text })).filter(cue => cue.end_frame > plan.window.start_frame && cue.start_frame < plan.window.end_frame),
    lip_sync: lipSyncSummary(plan, facts.mv_type, facts.scene_only, facts.vocal),
    mv_type: facts.mv_type, window: { start_frame: plan.window.start_frame, end_frame: plan.window.end_frame }, ...(vocalSegments ? { vocal_segments: vocalSegments } : {}),
  };
  const view = await deps.api.video.putMvStoryboard(state.song_id, tagOf(state), body);
  const known = readFlow(paths).storyboard, same = known !== null && known.plan_digest === planSha && known.storyboard_id === (view?.storyboard_id ?? null);
  patchFlow(paths, { site, mv_type: facts.mv_type, storyboard: { plan_digest: planSha, estimate_digest: view?.estimate_digest ?? null, storyboard_id: view?.storyboard_id ?? null, pushed_at: same ? known!.pushed_at : deps.now() }, scene_only: facts.scene_only ? true : undefined });
  return view;
}

export interface PlanDiff { unchanged: string[]; changed: string[]; added: string[]; removed: string[] }

export async function runMvPlan(flags: Flags, deps: MvDeps): Promise<MvResult> {
  const runRoot = resolve(requireFlag(flags, 'run-root')), planFile = resolve(requireFlag(flags, 'plan-file')), dryRun = flags['dry-run'] === true, paths = runPaths(runRoot);
  const mvType = resolveMvType(paths, flagString(flags, 'type'), flags['scene-only'] === true);   // dance is refused here (this round), and a run keeps the type it started with
  const state = readState(paths), lock = readSourceLock(paths);
  if (flagString(flags, 'type') !== undefined && !dryRun) persistMvType(paths, mvType);   // recorded with the run on the first call that names it, even if this plan is refused below (a dry run writes nothing)
  if (state.aspect_ratio === null || !existsSync(paths.aspect)) throw new MvRefusal('MV_ASPECT_MISSING', '运行里没有画幅选择记录', '先问用户画幅，再运行 acp mv source-lock --aspect ...。', {}, 'aspect_missing', { actor: 'agent', action: 'ask_user_aspect', detail: '去问用户画幅（16:9 或 9:16）。' });
  const wantedAspect = flagString(flags, 'aspect');
  if (wantedAspect !== undefined && wantedAspect !== state.aspect_ratio) throw new MvRefusal('MV_ASPECT_CHANGED', `--aspect ${wantedAspect} 与这次运行已记录的画幅 ${state.aspect_ratio} 不一致`, '画幅不能中途变更：新开一次 MV 运行。');
  if (!existsSync(paths.windowSelection)) throw new MvRefusal('MV_WINDOW_MISSING', '还没有选定窗口', '先运行 acp mv window。', {}, 'window_needed', { actor: 'cli', action: 'mv_window', detail: '先运行 acp mv window 选窗口。' });
  const phaseOpen = PLAN_PHASES.has(state.phase);
  // (a later phase refuses a CHANGED plan below; repeating the same command with the plan already frozen is always fine)
  const selection = MVWindowSelection.parse(readJsonFile(paths.windowSelection));

  if (!existsSync(planFile)) throw new MvRefusal('MV_PLAN_FILE_MISSING', `方案文件不存在：${planFile}`, '--plan-file 指向导演 Skill 产出的 v2 方案 JSON。');
  let raw: unknown;
  try { raw = readJsonFile(planFile); } catch (error) { throw new MvRefusal('MV_PLAN_NOT_JSON', `方案文件不是 JSON：${errorText(error)}`, '重新生成方案。'); }
  let plan: MVDirectionPlanV2;
  try {
    const parsed = parseMVDirectionPlan(raw);
    if (parsed.version !== 2) throw new MvRefusal('MV_PLAN_V1', '这是 v1 方案；MV 运行只接受 schema_version=2 的方案', '让导演 Skill 按 v2 交接契约重出方案（.agents/skills/mv-storyboard-director/references/handoff.md）。');
    plan = parsed.plan;
  } catch (error) {
    if (error instanceof MvRefusal) throw error;
    const issues = (error as { issues?: Array<{ path: ReadonlyArray<PropertyKey>; message: string }> }).issues;
    throw new MvRefusal('MV_PLAN_INVALID', `方案不符合 v2 契约：${issues ? issues.slice(0, 6).map(i => `${i.path.join('.')}: ${i.message}`).join('；') : errorText(error)}`, '按 handoff.md 修正方案后重交；全部问题见 issues。',
      { issues: issues?.slice(0, 40).map(i => ({ path: i.path.join('.'), message: i.message })) ?? [] });
  }

  // ---- context checks: aspect, source lock, window, SRT, measured vocal ----------------------------------------------------------------------------
  const srtText = readFileSync(join(paths.source, 'lyrics.srt'), 'utf8');
  const cues = deps.engine.parseSrt(srtText.charCodeAt(0) === 0xFEFF ? srtText.slice(1) : srtText).map(cue => ({ index: cue.index, text: cue.text, start_frame: Math.round(cue.start_sample / 2000), end_frame: Math.round(cue.end_sample / 2000) }));
  const vocal = await measuredVocalSegments(paths, deps, lock.vocal.sha256);
  const issues = checkMVDirectionContext(plan, { aspect_ratio: state.aspect_ratio, source_lock: lock, srt_cues: cues, vocal_segments: vocal });
  if (plan.window.start_frame !== selection.selected.start_frame || plan.window.end_frame !== selection.selected.end_frame || plan.window.scope !== selection.scope)
    issues.push(`方案窗口 ${plan.window.scope} [${plan.window.start_frame},${plan.window.end_frame}) 与已选窗口 ${selection.scope} [${selection.selected.start_frame},${selection.selected.end_frame}) 不一致`);
  if (plan.window.scope !== state.scope) issues.push(`方案范围 ${plan.window.scope} 与运行范围 ${state.scope} 不一致`);
  if (issues.length) throw new MvRefusal('MV_PLAN_CONTEXT', `方案与锁定的源、窗口或画幅不一致：${issues.slice(0, 5).join('；')}`, '按 issues 修正方案（歌曲、母带、画幅和窗口必须是 source-lock / window / 画幅记录里的那一份）。', { issues });
  const planDir = dirname(planFile), promptFiles = new Map(plan.shots.map(shot => [shot.id, locatePrompt(planDir, runRoot, shot)]));

  // ---- full-MV rules: scene-only, lip-sync per shot, the matched singer, the site ----------------------------------------------------------------------------
  const sceneOnly = flags['scene-only'] === true;
  if (sceneOnly) {
    const violating = sceneOnlyViolations(plan);
    if (violating.length) throw new MvRefusal('MV_SCENE_ONLY_HAS_SING', `纯场景 MV（--scene-only）不出歌手，但方案里有演唱或口型镜头：${violating.slice(0, 6).map(v => `${v.shot}（${v.reason}）`).join('；')}${violating.length > 6 ? `等 ${violating.length} 个` : ''}`,
      '纯场景 MV 的镜头全部写成 performance:"act"、audio_mode:"act"、lip_drive.track:"none"、on_screen:[]；要有人唱歌的镜头就不要带 --scene-only（那时约三分之一口型镜头，并要匹配歌手）。', { shots: violating });
    const named = plan.singer?.subject_id ?? flagString(flags, 'singer');
    if (named) throw new MvRefusal('MV_SCENE_ONLY_SINGER', `纯场景 MV（--scene-only）不出歌手，但指定了歌手 ${named}`, '去掉 --singer 和方案顶层的 singer 字段（identity_pack 里不放歌手）。要出歌手就不要带 --scene-only。', { singer: named });
  }
  // The vocal segments the page checks lip-sync shots against: the plan's own phrase-level ones, else the measured ones.
  const pageVocal: readonly MvFrameRange[] = plan.vocal_segments?.length ? plan.vocal_segments : vocal;
  const lipSync = lipSyncSummary(plan, mvType, sceneOnly, pageVocal);
  if (plan.preparation) {
    if (!deps.api.autopilot) throw new MvRefusal('MV_PREPARATION_UNAVAILABLE', '当前客户端无法核验制作确认', '使用当前版本 ACP 客户端。');
    const production = await deps.api.autopilot.get(plan.preparation.production_id), prepared = production.mv_preparation;
    if (!prepared?.assets_confirmed || prepared.assets_digest !== plan.preparation.assets_digest || prepared.outline_version_id !== plan.preparation.outline_version_id || production.refs.song_id !== plan.source.song_id || production.refs.project_id !== readProject(paths).project_id || resolve(production.refs.run_root ?? "") !== paths.root)
      throw new MvRefusal('MV_PREPARATION_CHANGED', '人物与场景没有当前制作的有效确认', '回到制作页面重新确认。');
  }
  const singer = sceneOnly || plan.preparation ? null : await checkPlanSinger(deps, plan, flagString(flags, 'singer'));
  const siteFlag = flagString(flags, 'site'), recordedSite = readFlow(paths).site;
  if (siteFlag !== undefined && siteFlag !== 'international' && siteFlag !== 'cn') throw new MvRefusal('MV_SITE_INVALID', `--site 只能是 international 或 cn，收到 ${siteFlag}`,
    siteFlag === 'local' ? '方案的站点只是页面上费用估算的依据（按该站已保存工作流的历史金币估算），本机运行免费、没有估算：在 acp mv prepare --site local 选本机，这里不带 --site 或写估算用的站点。' : 'RunningHub 默认用国际站 international。');
  if (siteFlag !== undefined && recordedSite !== null && siteFlag !== recordedSite) throw new MvRefusal('MV_SITE_CHANGED', `这次运行已按 ${recordedSite} 站点估算，不能换成 ${siteFlag}`, '站点在首次 plan 时定下；要换站点新开一次 MV 运行。');
  const site = (siteFlag ?? recordedSite ?? 'international') as MvSite;
  // A run that was asked to execute on this machine (`mv auto --site local`) is free: the page can only price a RunningHub site, so its estimate is a comparison, not a cost.
  const runTarget = runIsLocal(paths) ? { run_target: { target: 'local', paid: false, note: `这次运行指定在本机执行（免费）：页面上的费用估算按 ${site} 站已保存工作流的历史金币算出，仅作对照，本机运行不会产生这笔费用` } } : {};

  // ---- diff against the current plan --------------------------------------------------------------------------------------------------------------------
  const current = readPlanCurrent(paths);
  const previous: MVDirectionPlanV2 | null = current ? readFrozenPlan(paths) : null;
  const samePlan = Boolean(current && previous && sha256Hex(JSON.stringify(plan)) === sha256Hex(JSON.stringify(previous)));
  if (!phaseOpen && !samePlan && !plan.preparation) throw new MvRefusal('MV_PHASE', `当前阶段 ${state.phase} 不能冻结方案`, '先完成 acp mv source-lock 和 acp mv window。');
  const nextIds = plan.shots.map(shot => shot.id), previousIds = previous ? previous.shots.map(shot => shot.id) : [];
  const ledgers = new Map<string, MVShotLedger>(previousIds.filter(id => hasShotLedger(paths, id)).map(id => [id, readShotLedger(paths, id)]));
  const violations = previous ? checkShotLockAfterPayment(previousIds, nextIds, [...ledgers.values()]) : [];
  if (violations.length) throw new MvRefusal('MV_SHOT_LOCKED_AFTER_PAYMENT', `已有镜头开始付费，不能改名、新增或删除镜头：${violations.map(v => `${v.kind} ${v.shot_id}${v.replaced_by ? ` -> ${v.replaced_by}` : ''}`).join('；')}`,
    '付费开始后镜头集合锁定（用户 2026-10-23 决定）。要改镜头划分：新开一次 MV 运行（新的 --run-root）；只改镜头内容（提示词、首帧）且保持镜头 ID 不变是允许的。', { violations }, 'refused',
    { actor: 'agent', action: 'new_mv_run', detail: '新开一次 MV 运行（新的 --run-root），重新 source-lock / window / plan。' });

  const hashes = Object.fromEntries(plan.shots.map(shot => [shot.id, shotInputHash(shot, state.aspect_ratio!, lock)]));
  const diff: PlanDiff = { unchanged: [], changed: [], added: [], removed: previousIds.filter(id => !nextIds.includes(id)) };
  for (const shot of plan.shots) {
    const old = ledgers.get(shot.id);
    if (!old) diff.added.push(shot.id);
    else if (old.input_hash !== hashes[shot.id] || old.performance !== shot.performance) diff.changed.push(shot.id);
    else diff.unchanged.push(shot.id);
  }
  // A changed shot with an attempt that is submitted / unknown / authorized cannot be upgraded under its feet.
  const blockers: Array<{ shot: string; attempt: number; status: string }> = [];
  for (const id of diff.changed) for (const attempt of ledgers.get(id)!.attempts) {
    if (attempt.status === 'submitted' || attempt.status === 'unknown' || attempt.status === 'authorized' || (attempt.status === 'succeeded' && attempt.fetch === 'pending')) blockers.push({ shot: id, attempt: attempt.attempt, status: attempt.status });
  }
  if (blockers.length) throw new MvRefusal('MV_PLAN_INFLIGHT', `镜头 ${[...new Set(blockers.map(b => b.shot))].join('、')} 有已授权、进行中或结果未知的提交，不能在它们完成前换输入：${blockers.map(b => `${b.shot} a${b.attempt}(${b.status})`).join('、')}`,
    '先 acp mv resume 让这些提交跑完并取回（或 acp mv reconcile 处理未知结果），再升版方案。', { blockers });

  const version = (current?.version ?? 0) + 1;
  if (current && previous && dryRun && sha256Hex(JSON.stringify(plan)) === sha256Hex(JSON.stringify(previous))) {
    return { schema: SCHEMA, ok: true, state: state.phase, exit_code: 0, reused: true, plan_version: current.version, plan_sha256: current.sha256, shots: nextIds.length, diff, scene_only: sceneOnly, mv_type: mvType, ...runTarget,
      next: done({ actor: 'cli', action: 'mv_prepare', detail: '方案没有变化。运行 acp mv prepare 做免费准备并取报价。' }) };
  }
  if (current && previous && sha256Hex(JSON.stringify(plan)) === sha256Hex(JSON.stringify(previous)) && !dryRun) {
    // Unchanged plan: make sure the page has this storyboard (the push is idempotent per plan digest).
    const storyboard = await pushStoryboard(deps, paths, plan, current.sha256, current.version, site, singer, { mv_type: mvType, scene_only: sceneOnly, vocal: pageVocal });
    const pending = storyboard?.edits?.status === 'pending' ? storyboard.edits : null;
    return { schema: SCHEMA, ok: true, state: pending ? EDITS_PENDING_STATE : state.phase, exit_code: 0, reused: true, plan_version: current.version, plan_sha256: current.sha256, shots: nextIds.length, diff, scene_only: sceneOnly, mv_type: mvType, ...runTarget, lip_sync: lipSyncOutput(lipSync), singer,
      storyboard: { storyboard_id: storyboard?.storyboard_id ?? null, confirmed: Boolean(storyboard?.confirmation), estimate: storyboard?.estimate?.total ?? null, ...(pending ? { edits: editsSummary(pending) } : {}) },
      next: pending ? editsNext(pending) : storyboard?.confirmation ? done({ actor: 'cli', action: 'mv_prepare', detail: '方案没有变化，你已确认过这版分镜。运行 acp mv prepare 做免费准备并取报价。' }) : { actor: 'user', action: 'confirm_storyboard_on_page', detail: '方案没有变化。请用户在 MV 页面确认分镜和费用估算；确认后 Agent 才能付费生成。' } };
  }
  // A new plan answers the user's page edits: refuse before anything is written or pushed when it does not do what they set (the Runtime refuses the same push too).
  await assertEditsApplied(deps, state.song_id, tagOf(state), mvStoryboardShots(plan));
  const generation = plan.shots.map(shot => ({ shot: shot.id, performance: shot.performance, deliver_frames: shot.deliver.end_frame - shot.deliver.start_frame, head_frames: shot.handles.head_frames, tail_frames: shot.handles.tail_frames,
    sampling_frames: shot.deliver.end_frame - shot.deliver.start_frame + shot.handles.head_frames + shot.handles.tail_frames, lip_drive: shot.lip_drive.track, keyframe: shot.keyframe.route }));
  const warnings: Array<{ shot: string; code: string; message: string }> = [];
  for (const shot of plan.shots) {
    if (shot.lip_drive.track === 'dialogue') warnings.push({ shot: shot.id, code: 'DIALOGUE_DRIVE_UNSUPPORTED', message: '本期不处理 dialogue 驱动音（需要外部配音素材）' });
    if (shot.lip_drive.track === 'song_vocal') warnings.push({ shot: shot.id, code: 'VOCAL_DRIVE_NOT_PARENT_BOUND', message: 'song_vocal 驱动音无法绑定父素材，Runtime 的演唱门禁会拒绝；请用 song_mix' });
  }
  const summary = { schema: SCHEMA, plan_version: version, shots: plan.shots.length, window: plan.window, aspect_ratio: state.aspect_ratio, generation, warnings, diff, input_hashes: hashes,
    max_paid_submissions: plan.shots.length * MV_CAPS.shot_video_successful_versions, lip_sync: lipSyncOutput(lipSync), singer, site, scene_only: sceneOnly, mv_type: mvType,
    ...runTarget,
    estimate: { available: true, note: '费用估算由 Runtime 按同工作流的历史金币算出，随分镜推到页面由用户确认；仅为估算' } };
  if (dryRun) return { ...summary, ok: true, state: 'dry_run', dry_run: true, exit_code: 0, next: done({ actor: 'cli', action: 'rerun_without_dry_run', detail: '确认后去掉 --dry-run 冻结方案。' }) };

  // ---- write ---------------------------------------------------------------------------------------------------------------------------------------------------------
  const runLock = acquireRunLock(paths, deps);
  try {
    mkdirSync(paths.plan, { recursive: true });
    const planPath = join(paths.plan, `plan-v${version}.json`);
    if (existsSync(planPath)) throw new MvRefusal('MV_PLAN_EXISTS', `plan-v${version}.json 已存在但不是当前方案`, '检查 plan/current.json；不要手工改 plan 目录。');
    writeJsonAtomic(planPath, plan);
    const planSha = sha256Hex(readFileSync(planPath));
    writeJsonAtomic(join(paths.plan, `plan-v${version}.validation.json`), { schema: 'mv-plan-validation-v1', plan_version: version, plan_sha256: planSha, checked_at: deps.now(), source_plan_file: planFile, issues: [], warnings, diff, input_hashes: hashes, generation, ...(sceneOnly ? { scene_only: true } : {}) });
    const invalidatedNow: string[] = [];
    for (const shot of plan.shots) {
      const dir = paths.shotDir(shot.id);
      mkdirSync(join(dir, 'prompt'), { recursive: true });
      copyFileSync(promptFiles.get(shot.id)!, join(dir, 'prompt', `v${version}.txt`));
      const old = ledgers.get(shot.id);
      if (!old) { writeShotLedger(paths, newShotLedger(shot, hashes[shot.id]!)); continue; }
      if (diff.unchanged.includes(shot.id)) continue;
      // Changed input: finished versions are archived (not deleted), unpaid prepared attempts are superseded, the paid history stays.
      const archived = readInvalidated(paths, shot.id);
      for (const v of old.versions) archived.push({ version: v, plan_version: current?.version ?? 0, reason: `方案升到 v${version}：镜头输入哈希变化`, invalidated_at: deps.now() });
      writeJsonAtomic(paths.invalidated(shot.id), archived);
      for (const attempt of old.attempts.filter(a => a.status === 'node_ready')) {
        const submission = paths.submission(shot.id, attempt.attempt);
        if (existsSync(submission)) renameSync(submission, join(dirname(submission), `submission.superseded-v${version}.json`));
      }
      writeShotLedger(paths, { ...old, input_hash: hashes[shot.id]!, performance: shot.performance, versions: [], selected: null, blocked: null, attempts: old.attempts.filter(a => a.status !== 'node_ready'),
        ...(plan.preparation ? { stage: 'sample', sample_selected: null } : {}),
        keyframe: { status: 'pending', paid: old.keyframe.paid } });
      invalidatedNow.push(shot.id);
    }
    for (const id of diff.removed) { const file = paths.shotLedger(id); if (existsSync(file)) renameSync(file, join(paths.shotDir(id), `ledger.removed-v${version}.json`)); }
    writeJsonAtomic(paths.planCurrent, { version, sha256: planSha, path: `plan/plan-v${version}.json` });
    let next = writeState(paths, deps, readState(paths), { plan: { version, sha256: planSha }, assemblies: { ...state.assemblies, selected: previous ? null : state.assemblies.selected } });
    next = setPhase(paths, deps, next, plan.preparation || ['window_selected', 'plan_needed'].includes(next.phase) ? 'plan_frozen' : next.phase, { blocked_reason: null }, current ? 'plan_upgraded' : 'plan_frozen');
    next = refreshRunState(paths, deps, next);
    timeline(paths, deps, next.phase, 'plan', { version, sha256: planSha, diff, invalidated: invalidatedNow });
    // The new plan starts a new cycle for the films: earlier assemblies were built from the old shots.
    if (!flowActive(paths)) writeFlow(paths, emptyFlow());
    patchFlow(paths, { min_assembly: readState(paths).assemblies.count + 1, sample: null, scene_only: sceneOnly ? true : undefined, mv_type: mvType });
    const storyboard = await pushStoryboard(deps, paths, plan, planSha, version, site, singer, { mv_type: mvType, scene_only: sceneOnly, vocal: pageVocal });
    return { ...summary, ok: true, state: next.phase, exit_code: 0, plan_sha256: planSha, plan_path: `plan/plan-v${version}.json`, invalidated_shots: invalidatedNow,
      storyboard: { storyboard_id: storyboard?.storyboard_id ?? null, confirmed: Boolean(storyboard?.confirmation), estimate: storyboard?.estimate?.total ?? null },
      next: warnings.length ? done({ actor: 'cli', action: 'mv_prepare', detail: `方案已冻结，但有 ${warnings.length} 条本期不支持的警告（见 warnings）：先处理，再运行 acp mv prepare。` })
        : lipSync.shot_warnings.length ? { actor: 'agent', action: 'fix_lip_sync_warnings', detail: `分镜检查有 ${lipSync.shot_warnings.length} 条对口型提示，处理前用户不能确认分镜：${lipSync.shot_warnings.slice(0, 4).map(item => item.message).join('；')}。关掉这些镜头的对口型，或让镜头里有人物，重出方案后再 acp mv plan。` }
        : storyboard?.confirmation ? done({ actor: 'cli', action: 'mv_prepare', detail: '方案已冻结，你已确认过这版分镜：运行 acp mv prepare 做免费准备（上传素材、建节点、取报价）。' })
        : { actor: 'user', action: 'confirm_storyboard_on_page', detail: '方案已冻结，分镜和费用估算已交给页面。请用户在 MV 页面确认分镜（费用仅为估算）；确认后 Agent 才能 acp mv prepare / confirm 付费生成。' } };
  } finally { runLock.release(); }
}

