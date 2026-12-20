/** `acp mv rework`: an explicit request to rework ONE shot (new prompt, new first frame and / or a new seed).
 * It builds the NEXT attempt (a<n+1>, status node_ready) through the same path as `mv prepare` (buildAttemptNodes + finalizeAttempts) with the inputs overridden for
 * that attempt only: the overrides live in that attempt's submission.json, the plan, the frozen prompt and the shot ledger's input_hash are untouched, so every earlier
 * version stays valid and keeps competing for the best. Afterwards the usual `mv confirm` -> `mv resume`. Nothing is authorized or paid here. */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { MV_CAPS, mvSubmissionKey, shotNextAction } from '@acp/contract/video';

import { MvRefusal, done, flagInt, flagString, readJsonFile, requireFlag, sha256Hex, writeJsonAtomic, type Flags, type MvDeps, type MvResult } from './mv-core.ts';
import { serverVideoSuccesses } from './mv-gate.ts';
import { fetchRunCaps } from './mv-flow.ts';
import { acquireRunLock, ledgerEvent, readFrozenPlan, readProject, readShotLedger, readSourceLock, readState, refreshRunState, runPaths, timeline } from './mv-ledger.ts';
import { attemptNodeId, buildAttemptNodes, ensureWorkflow, finalizeAttempts, runPromptCheck, shotSeed, unsupportedReason, type AttemptContext, type AttemptOverrides } from './mv-prepare.ts';

const SCHEMA = 'mv-rework-result-v1';

function refuseNotReworkable(shotId: string, next: ReturnType<typeof shotNextAction>): MvRefusal {
  const step = (action: string, detail: string) => ({ actor: 'agent' as const, action, detail });
  if (next.action === 'reconcile') return new MvRefusal('MV_REWORK_UNRECONCILED', `镜头 ${shotId} 第 ${next.attempt} 次提交的结果未知，没有对账前不能返修`, '先 acp mv reconcile（绝不重提）。', { shot: shotId, attempt: next.attempt }, 'refused', step('mv_reconcile', '运行 acp mv reconcile --run-root <run_root>。'));
  if (next.action === 'blocked') return new MvRefusal('MV_REWORK_SAFETY_VALVE', `镜头 ${shotId} 没有可用产物，当前被次数上限或失败安全阀阻断`, '先 acp mv status 核对；次数已满须在页面点名不认可，新建运行不会清空次数。', { shot: shotId }, 'refused', step('investigate_failures', '核对历史成功次数和失败回执。'));
  if (next.action === 'select' && next.reason === 'failure_safety_valve') return new MvRefusal('MV_REWORK_SAFETY_VALVE', `镜头 ${shotId} 连续失败触发了安全阀，不再返修；从已有版本里取最佳`, '运行 acp mv status 查看；已有版本会被取最佳。', { shot: shotId });
  if (next.action === 'select' && (next.reason === 'version_cap' || next.reason === 'server_cap')) return new MvRefusal('MV_REWORK_VERSION_CAP', `镜头 ${shotId} 已有 ${MV_CAPS.shot_video_successful_versions} 个成功版本，不能再返修；从已有版本里取最佳`, '每个镜头最多 3 个成功版本；第 3 版仍不通过时自动取最佳。', { shot: shotId });
  if (next.action === 'select' || next.action === 'done') return new MvRefusal('MV_REWORK_NOT_NEEDED', `镜头 ${shotId} 已经有可用结果（${next.action === 'done' ? `已选 v${next.version}` : `v${next.version} 通过`}），不需要返修`, '镜头结算后不再改动；要换镜头划分，新开一次 MV 运行。', { shot: shotId, version: next.version });
  return new MvRefusal('MV_REWORK_NOT_READY', `镜头 ${shotId} 现在的下一步是 ${next.action}，还轮不到返修`, '先完成原任务的 fetch / syncnet；未知任务先对账。', { shot: shotId, next_action: next.action });
}

export async function runMvRework(flags: Flags, deps: MvDeps): Promise<MvResult> {
  const runRoot = resolve(requireFlag(flags, 'run-root')), paths = runPaths(runRoot), dryRun = flags['dry-run'] === true;
  const shotId = requireFlag(flags, 'shot'), promptFile = flagString(flags, 'prompt-file'), keyframeFile = flagString(flags, 'keyframe-file'), seedFlag = flagInt(flags, 'seed'), issuesText = flagString(flags, 'issues');
  const state = readState(paths), lock = readSourceLock(paths), project = readProject(paths), plan = readFrozenPlan(paths);
  if (state.aspect_ratio === null || state.plan === null) throw new MvRefusal('MV_NOT_PLANNED', '这次运行还没有冻结的方案或画幅', '先 acp mv plan。');
  const shot = plan.shots.find(s => s.id === shotId);
  if (!shot) throw new MvRefusal('MV_UNKNOWN_SHOT', `方案里没有镜头 ${shotId}`, `镜头：${plan.shots.map(s => s.id).join('、')}`);
  const unsupported = unsupportedReason(shot);
  if (unsupported) throw new MvRefusal('MV_SHOT_UNSUPPORTED', `镜头 ${shotId} 本期不能返修：${unsupported}`, '改方案里这个镜头的首帧路线或驱动音，再 acp mv plan（镜头 ID 不变）。', { unsupported: [{ shot: shotId, reason: unsupported }] });
  if (seedFlag !== undefined && (!Number.isInteger(seedFlag) || seedFlag < 0 || seedFlag > 2_000_000_000)) throw new MvRefusal('MV_REWORK_SEED', `--seed 必须是 0 到 2000000000 的整数，收到 ${String(flags.seed)}`, '例如 --seed 12345；不给就用 shotSeed(run_tag, 镜头, 次数)。');
  for (const [flag, file] of [['prompt-file', promptFile], ['keyframe-file', keyframeFile]] as const) if (file !== undefined && !existsSync(resolve(file))) throw new MvRefusal('MV_REWORK_FILE_MISSING', `--${flag} 指向的文件不存在：${file}`, '给出存在的文件。');
  const issues = (issuesText ?? '').split(/[;\n；]/).map(s => s.trim()).filter(Boolean);

  const ledger = readShotLedger(paths, shotId), caps = await fetchRunCaps(deps, paths, state, project.project_id, plan.shots.map(s => s.id)), successes = serverVideoSuccesses(caps);
  if (ledger.stage === 'final') throw new MvRefusal('MV_REWORK_FINAL_STAGE', `镜头 ${shotId} 已在成片阶段：你认可的样片已经直接定为成片，不再重新生成，换提示词、首帧或种子就是另一个镜头`, '你不认可成片里的某个镜头时，在页面「不认可」里点名镜头：它会带着新的 3 次额度回到样片阶段，再来 acp mv rework。', { shot: shotId }, 'refused', { actor: 'user', action: 'reject_shot_on_page', detail: '要换这个镜头的画面，请在页面不认可并点名镜头。' });
  const next = shotNextAction({ ...ledger, selected: null }, { server_video_successes: successes[shotId] ?? null });
  if (next.action !== 'agent_rework' && next.action !== 'select') throw refuseNotReworkable(shotId, next);
  // Only the attempts of the shot's current budget epoch count (a reject that named this shot opened a fresh one). Replacing a shot after a full MV exists is allowed:
  // the same run assembles and proposes again, and only the films of the new cycle compete.
  const live = ledger.attempts.filter(attempt => attempt.attempt > ledger.epoch_from_attempt);
  if (live.filter(attempt => attempt.status === 'succeeded').length >= MV_CAPS.shot_video_successful_versions || (successes[shotId] ?? 0) >= MV_CAPS.shot_video_successful_versions)
    throw new MvRefusal('MV_REWORK_VERSION_CAP', '原成功版本已达上限，不能继续返修', '保留现有版本，由用户决定。');
  const recent = live.slice(-MV_CAPS.shot_failure_safety_valve);
  if (recent.length === MV_CAPS.shot_failure_safety_valve && recent.every(attempt => attempt.status === 'failed'))
    throw new MvRefusal('MV_REWORK_SAFETY_VALVE', '连续失败已触发安全阀，不能继续返修', '先核对原失败原因。');
  const cap = caps.byShot[shotId];
  if (cap && cap.failure_streak >= cap.failure_safety_stop) throw new MvRefusal('MV_REWORK_SAFETY_VALVE', `镜头 ${shotId} 在服务端的连续失败数 ${cap.failure_streak} 已达安全阀 ${cap.failure_safety_stop}，不再返修`, '先查清失败原因（acp mv status），由用户决定。', { shot: shotId });

  const attempt = ledger.attempts.length + 1, planVersion = state.plan.version, seedOnly = promptFile === undefined && keyframeFile === undefined;
  const seed = seedFlag ?? shotSeed(state.run_tag, shotId, attempt);
  const overrides: AttemptOverrides = { seed, issues, ...(promptFile ? { prompt_file: resolve(promptFile) } : {}), ...(keyframeFile ? { keyframe_file: resolve(keyframeFile) } : {}) };
  const length = shot.deliver.end_frame - shot.deliver.start_frame + shot.handles.head_frames + shot.handles.tail_frames, key = mvSubmissionKey(state.run_tag, shotId, attempt), nodeId = attemptNodeId(shotId, planVersion, attempt);
  const last = ledger.versions.at(-1) ?? null;
  const reasons = next.action === 'agent_rework' ? next.reasons : last && last.review.status === 'completed' && last.review.verdict !== 'pass' ? [`review:${last.review.verdict}`] : ['explicit_rework'];
  const plannedView = { shot: shotId, attempt, after_version: last?.version ?? 0, reasons, node_id: nodeId, idempotency_key: key, seed, seed_only: seedOnly, sampling_frames: length,
    prompt_sha256: promptFile ? sha256Hex(readFileSync(resolve(promptFile))) : null, keyframe_sha256: keyframeFile ? sha256Hex(readFileSync(resolve(keyframeFile))) : null, issues };

  if (dryRun) {
    let promptCheck: { passed: boolean; error_count: number } | null = null;
    if (promptFile) { const result = await runPromptCheck(deps, shot, readFileSync(resolve(promptFile), 'utf8'), length); promptCheck = { passed: result.passed, error_count: result.error_count }; }
    return { schema: SCHEMA, ok: true, state: 'dry_run', dry_run: true, exit_code: 0, would_prepare: plannedView, prompt_check: promptCheck, writes: 'none', paid: false,
      next: done({ actor: 'cli', action: 'rerun_without_dry_run', detail: '确认后去掉 --dry-run：建这一次的节点（不授权、不付费）。' }) };
  }
  if (!project.workflow) throw new MvRefusal('MV_REWORK_NOT_PREPARED', '这次运行还没有注册 H3 工作流（还没有 prepare 过）', '先 acp mv prepare。');
  const runLock = acquireRunLock(paths, deps);
  try {
    const wf = await ensureWorkflow(deps, paths, project.project_id, project.workflow.site);
    const ctx: AttemptContext = { state, lock, project, plan, aspect: state.aspect_ratio, planVersion, wf, site: project.workflow.site };
    mkdirSync(paths.refs, { recursive: true });
    const manifestFile = join(paths.refs, 'manifest.json'), manifest = existsSync(manifestFile) ? readJsonFile(manifestFile) : {};
    const built = await buildAttemptNodes(deps, paths, ctx, { shot, ledger, attempt }, manifest, overrides);
    writeJsonAtomic(manifestFile, manifest);
    const finalized = await finalizeAttempts(deps, paths, ctx, [built]);
    ledgerEvent(paths, deps, { id: `rework:${shotId}:a${attempt}`, kind: 'rework', status: 'finished', shot: shotId, attempt, seed, seed_only: seedOnly, issues });
    const after = refreshRunState(paths, deps, readState(paths), successes);
    timeline(paths, deps, after.phase, 'rework', { shot: shotId, attempt, seed_only: seedOnly, issues });
    const prepared = finalized.prepared[0]!;
    return { schema: SCHEMA, ok: true, state: readState(paths).phase, exit_code: 0, ...plannedView, ...(built.overrides?.prompt_enhancement_id ? { original_prompt_sha256: built.overrides.original_prompt_sha256, prompt_sha256: built.overrides.prompt_sha256, prompt_enhancement_id: built.overrides.prompt_enhancement_id } : {}), status: prepared.status, quote: prepared.quote, paid: false,
      validation: { ok: finalized.validation.ok, issues: finalized.validation.issues ?? [] },
      next: done({ actor: 'cli', action: 'mv_confirm', detail: `镜头 ${shotId} 的第 ${attempt} 次已准备（${seedOnly ? '只换种子' : '带新输入'}，未提交视频；新提示词增强另计文本调用）：运行 acp mv confirm，再 acp mv resume。` }) };
  } finally { runLock.release(); }
}
