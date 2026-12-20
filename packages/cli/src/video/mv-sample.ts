/** `acp mv sample`: registers the assembled SAMPLE MV (every shot at sample resolution) on the page for the user to watch.
 * The user then clicks 「确认样片」 (the approved sample becomes the final: no regeneration, no extra payment) or 「不认可」 (names shots; each gets 3 fresh versions). The CLI only writes the registration
 * (PUT .../sample) and reads the decision; it never writes a decision. Exit 21 waits for the user, 0 once the user approved, 2 for a reject. */
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { RegisterMvSampleInput } from '@acp/contract/video';

import { MvRefusal, done, errorStatus, flagInt, requireFlag, sha256Hex, type Flags, type Json, type MvDeps, type MvResult } from './mv-core.ts';
import { flowActive, patchFlow, readFinalApproval, readFlow, reportProgress, runStage, tagOf } from './mv-flow.ts';
import { acquireRunLock, ensureMaterial, orderedShotIds, readProject, readShotLedger, readSourceLock, readState, runPaths, setPhase, timeline } from './mv-ledger.ts';
import { qcNotes } from './mv-propose.ts';
import { decideFinalAssembly, listAssemblies, readAssemblyQc, readAssemblyRecord } from './mv-settle.ts';

const SCHEMA = 'mv-sample-result-v1';

export async function runMvSample(flags: Flags, deps: MvDeps): Promise<MvResult> {
  const runRoot = resolve(requireFlag(flags, 'run-root')), paths = runPaths(runRoot), dryRun = flags['dry-run'] === true, given = flagInt(flags, 'assembly');
  const state = readState(paths), lock = readSourceLock(paths), project = readProject(paths);
  if (!flowActive(paths)) throw new MvRefusal('MV_NOT_FULL_FLOW', '这次运行不是完整 MV 流程（没有 flow.json），没有样片阶段', '用 acp mv plan 冻结方案后再走完整流程。');
  if (state.aspect_ratio === null || state.plan === null) throw new MvRefusal('MV_NOT_PLANNED', '这次运行还没有冻结的方案或画幅', '先 acp mv plan。');
  if (runStage(paths) !== 'sample') throw new MvRefusal('MV_SAMPLE_STAGE_OVER', '镜头已经在成片阶段，样片已经过去了', '成片用 acp mv propose 交给用户确认。');
  const decision = decideFinalAssembly(paths), k = given ?? decision.selected;
  if (k === null || k === undefined) throw new MvRefusal('MV_SAMPLE_NO_ASSEMBLY', `还没有可交给用户的样片整片：${decision.reason}`, '先 acp mv subtitles、acp mv assemble、acp mv qc（样片只做确定性检查，不需要模型审核）。', {}, 'refused', { actor: 'cli', action: 'mv_assemble', detail: '运行 acp mv auto 按流程推进。' });
  const record = readAssemblyRecord(paths, k), qc = readAssemblyQc(paths, k);
  if (!record || record.purpose !== 'release_candidate') throw new MvRefusal('MV_SAMPLE_ASSEMBLY', `第 ${k} 版不是可交付的整片（--upscale local 的 release_candidate）`, '用 --upscale local 重新组装。');
  if (!qc || !qc.passed) throw new MvRefusal('MV_QC_REQUIRED', `第 ${k} 版没有通过 QC`, `先 acp mv qc --run-root <R> --assembly ${k}。`);
  if (k < readFlow(paths).min_assembly) throw new MvRefusal('MV_SAMPLE_OLD_CYCLE', `第 ${k} 版是不认可/换方案之前组装的，不能再交给用户`, '用新的镜头组装一版再交样片。');
  const mvFile = join(paths.root, record.outputs.mv.path);
  if (!existsSync(mvFile) || sha256Hex(readFileSync(mvFile)) !== record.outputs.mv.sha256) throw new MvRefusal('MV_ASSEMBLY_CHANGED', `第 ${k} 版成片缺失或与记录的 SHA 不符`, '不要手工改成片；重新组装。');

  // ---- every shot's sample: its job, its run, its output material (the Runtime re-checks all of it) --------------------------------------------------------
  // After the user rejected the FINISHED MV naming some shots, the unnamed shots are still in the final stage (they keep their final versions, and the film shown is built from
  // them). The Runtime only takes sample-stage runs as sample shots, so those shots are registered with the sample run the user already approved (final-approval.json names
  // its attempt, the ledger keeps its version and bytes); the Runtime does not ask for a second approval of a run it already approved.
  const shots: Json[] = [];
  for (const id of orderedShotIds(paths)) {
    const ledger = readShotLedger(paths, id), approval = ledger.stage === 'final' ? readFinalApproval(paths, id) : null;
    let entry: { version: number; attempt: number; sha256: string };
    if (ledger.stage === 'final') {
      if (!approval || !ledger.sample_selected || approval.sample_version !== ledger.sample_selected.version) throw new MvRefusal('MV_SAMPLE_VERSION', `镜头 ${id} 在成片阶段，但找不到你认可过的样片版本记录（final-approval.json / sample_selected）`, '不要手工改镜头目录；这个镜头需要重新出样片：让用户在页面点名它不认可，再 acp mv apply-reject。', { shot: id });
      entry = { version: approval.sample_version, attempt: approval.sample_attempt, sha256: ledger.sample_selected.raw_sha256 };
    } else {
      const version = ledger.versions.find(v => v.version === record.picks[id]);
      if (!version) throw new MvRefusal('MV_SAMPLE_VERSION', `第 ${k} 版整片用的镜头 ${id} 版本 ${record.picks[id]} 已不在账本里`, '重新组装当前选定的版本。', { shot: id });
      entry = { version: version.version, attempt: version.attempt, sha256: version.raw_sha256 };
    }
    const attempt = ledger.attempts.find(a => a.attempt === entry.attempt);
    if (!attempt?.job_id) throw new MvRefusal('MV_SAMPLE_NO_JOB', `镜头 ${id} 的样片版本没有任务记录`, 'acp mv reconcile 核对。', { shot: id });
    const job = await deps.api.getGraphJob(attempt.job_id), runId: string | undefined = (job.run_ids ?? []).at(-1), video: string | undefined = job.outputs?.video;
    if (!runId || !video) throw new MvRefusal('MV_SAMPLE_JOB_OUTPUT', `镜头 ${id} 的任务 ${attempt.job_id} 没有成功的运行或视频输出`, '先让任务收尾（acp mv resume / acp mv reconcile）。', { shot: id });
    shots.push({ shot_id: id, version: entry.version, attempt: entry.attempt, job_id: attempt.job_id, node_run_id: runId, sample_material_id: video, sample_sha256: entry.sha256 });
  }
  const planned = { assembly: k, mv_sha256: record.outputs.mv.sha256, duration_seconds: record.total_frames / 24, shots: shots.length };
  if (dryRun) return { schema: SCHEMA, ok: true, state: 'dry_run', dry_run: true, exit_code: 0, would_register: { ...planned, shot_versions: Object.fromEntries(shots.map(s => [s.shot_id, s.version])) }, writes: 'none',
    next: done({ actor: 'cli', action: 'rerun_without_dry_run', detail: '确认后去掉 --dry-run：登记样片 MV，由用户在页面确认。' }) };

  const lockHandle = acquireRunLock(paths, deps);
  try {
    const song = await deps.songs.get(state.song_id);
    if (!song?.finalized_version_id || song.finalized_version_id !== lock.version_id) throw new MvRefusal('MV_FINAL_VERSION_CHANGED', `当前定稿版本不是这次运行锁定的版本 ${lock.version_id}`, '定稿被改动：对当前定稿新开一次 MV 运行。');
    const upload = await ensureMaterial(deps, paths, song.project_id, `sample_${song.project_id}_a${k}_${record.outputs.mv.sha256.slice(0, 8)}`, mvFile, { type_id: 'video', mime_type: 'video/mp4', name: `${lock.slug ?? state.song_id}-mv-sample-a${k}.mp4`, source: 'mv-sample' });
    const input = RegisterMvSampleInput.parse({ version_id: lock.version_id, plan_digest: state.plan.sha256, mv_project_id: project.project_id, assembly: k, mv_material_id: upload.material_id, mv_sha256: record.outputs.mv.sha256,
      duration_seconds: record.total_frames / 24, qc_notes: qcNotes(qc).slice(0, 30), shots });
    let view: Awaited<ReturnType<typeof deps.api.video.registerMvSample>>;
    try { view = await deps.api.video.registerMvSample(state.song_id, tagOf(state), input); }
    catch (error) {
      if (errorStatus(error) === 409) throw new MvRefusal('MV_SAMPLE_STALE', '页面上的分镜不是这次方案的最新确认（方案升了版，或还没有确认分镜）', '先让用户在页面确认当前的分镜，再登记样片。', {}, 'refused', { actor: 'user', action: 'confirm_storyboard_on_page', detail: '请在 MV 页面确认分镜和费用估算。' });
      throw error;
    }
    patchFlow(paths, { sample: { sample_digest: view.sample_digest, assembly: k, registered_at: deps.now() } });
    const confirmation = view.current ? view.confirmation : null;
    if (!confirmation) {
      setPhase(paths, deps, readState(paths), 'awaiting_sample_confirmation', { blocked_reason: null }, 'sample_registered');
      timeline(paths, deps, 'awaiting_sample_confirmation', 'sample_registered', { assembly: k, sample_digest: view.sample_digest });
      await reportProgress(deps, paths, readState(paths), project, 'awaiting_sample_confirmation', '样片 MV 已交给页面，等你确认');
      return { schema: SCHEMA, ok: true, state: 'awaiting_sample_confirmation', exit_code: 21, sample: { sample_id: view.sample_id, sample_digest: view.sample_digest, ...planned }, final_estimate: view.final_estimate,
        next: { actor: 'user', action: 'confirm_sample_on_page', detail: `请在歌曲流水线页面观看样片 MV。点「确认样片」后，你看到的样片直接定为成片，不再重新生成，不额外付费（成片阶段 ${view.final_estimate?.expected_coins ?? 0} 金币）；不认可要点名镜头。确认后重跑 acp mv auto。` } };
    }
    if (confirmation.decision === 'reject') throw new MvRefusal('MV_SAMPLE_REJECTED', `用户不认可样片：镜头 ${(confirmation.rejected_shots as string[]).join('、')}${confirmation.note ? `（${confirmation.note}）` : ''}`, '先 acp mv apply-reject：点名的镜头各获得 3 次新额度，其余镜头保留。',
      { shots: confirmation.rejected_shots, reasons: confirmation.reasons, note: confirmation.note }, 'user_rejected', { actor: 'cli', action: 'mv_apply_reject', detail: 'acp mv apply-reject --run-root <R>' });
    return { schema: SCHEMA, ok: true, state: 'sample_confirmed', exit_code: 0, sample: { sample_id: view.sample_id, sample_digest: view.sample_digest, ...planned }, confirmation: { confirmation_id: confirmation.confirmation_id, created_at: confirmation.created_at, shots: (confirmation.approvals as Json[]).length },
      next: done({ actor: 'cli', action: 'mv_final', detail: '你已确认样片：acp mv final 把认可的样片定为成片（不重新生成，不付费）。' }) };
  } finally { lockHandle.release(); }
}
