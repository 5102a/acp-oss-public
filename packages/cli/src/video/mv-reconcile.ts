/** `acp mv reconcile`: looks at what happened to a submission or a review whose outcome is unknown. It NEVER submits or re-runs anything.
 * Wraps `graph job-get`, `graph reconcile-cloud`, `media-review get` and `media-review reconcile-*` (its Runtime route; the CLI never opens the store). The identities `reconcile-cloud` needs: the node_run_ids come from the job itself
 * (job.run_ids); external_task_id and request_hash are not exposed by any Runtime HTTP route, so they must come from --identities-file (the provider receipt); what is missing is listed. */
import { resolve } from 'node:path';
import { NativeAVReconcileInput, NativeAVReconcileResult, PlatformError } from '@acp/contract';
import { submissionUnknown } from '../run-outcome.ts';
import { MvRefusal, done, errorCode, errorStatus, errorText, flagInt, flagString, providerTasksCommand, readJsonFile, requireFlag, type Flags, type Json, type MvDeps, type MvNext, type MvResult } from './mv-core.ts';
import { acquireRunLock, latestLedgerStatus, ledgerEvent, orderedShotIds, readLedgerEvents, readProject, readShotLedger, readState, readSubmission, refreshRunState, runPaths, setPhase, timeline, type RunPaths } from './mv-ledger.ts';
import { serverVideoSuccesses } from './mv-gate.ts';
import { fetchRunCaps } from './mv-flow.ts';
import { classifyFailedJob, updateAttempt } from './mv-resume.ts';
import { resolveUnknownReview } from './mv-review-run.ts';
import { runIsLocal } from './mv-target.ts';

const SCHEMA = 'mv-reconcile-result-v1';
type Item = { kind: 'attempt' | 'review' | 'native'; target: string; outcome: 'resolved' | 'in_progress' | 'still_unknown' | 'needs_identities' | 'none_found'; detail: string; data?: Json };

function readIdentities(file: string | undefined): Array<{ node_run_id: string; external_task_id: string; request_hash: string }> | null {
  if (!file) return null;
  let raw: Json;
  try { raw = readJsonFile(file); } catch (error) { throw new MvRefusal('MV_IDENTITIES_FILE', `--identities-file 无法读取：${errorText(error)}`, '文件内容形如 {"original_tasks":[{"node_run_id":"...","external_task_id":"...","request_hash":"<64位十六进制>"}]}。'); }
  const list: Json[] = Array.isArray(raw) ? raw : raw.original_tasks;
  if (!Array.isArray(list) || !list.length) throw new MvRefusal('MV_IDENTITIES_FILE', '--identities-file 里没有 original_tasks', '给出每个原运行的 node_run_id、external_task_id、request_hash。');
  for (const entry of list) if (typeof entry?.node_run_id !== 'string' || typeof entry?.external_task_id !== 'string' || !/^[a-f0-9]{64}$/.test(String(entry?.request_hash))) throw new MvRefusal('MV_IDENTITIES_FILE', '原始身份不完整：每项都需要 node_run_id、external_task_id 和 64 位十六进制的 request_hash', '从供应商回执里取这三个字段；不要编造。');
  return list as Array<{ node_run_id: string; external_task_id: string; request_hash: string }>;
}

type Verdict = Awaited<ReturnType<typeof classifyFailedJob>>;
/** A job that is `reconciling` without a task id is unknown like a failed one: the Runtime has nothing to collect. A shot on this machine is judged by its own ComfyUI receipt (mv-local-outcome.ts), also for such a job. */
const verdictOf = (deps: MvDeps, projectId: string, songId: string, shot: string, job: Json, local: boolean): Promise<Verdict> | Verdict =>
  local ? classifyFailedJob(deps, projectId, songId, shot, job, true)
    : submissionUnknown(job) ? { kind: 'unknown', code: job.error?.code ?? null, reason: job.error?.message ?? '外部提交未取得任务编号' } : classifyFailedJob(deps, projectId, songId, shot, job);

async function reconcileAttempt(deps: MvDeps, paths: RunPaths, projectId: string, songId: string, shot: string, attempt: number, identities: ReturnType<typeof readIdentities>, flags: Flags): Promise<Item> {
  const target = `${shot} a${attempt}`;
  const ledger = readShotLedger(paths, shot), entry = ledger.attempts.find(a => a.attempt === attempt);
  if (!entry) throw new MvRefusal('MV_UNKNOWN_ATTEMPT', `镜头 ${shot} 没有第 ${attempt} 次`, '核对 --attempt。');
  const submission = readSubmission(paths, shot, attempt);
  let jobId = entry.job_id;
  if (!jobId) {
    const list = { jobs: await deps.api.listProjectGraphJobs(projectId) };
    const since = Date.parse(entry.started_at ?? submission.prepared_at) - 2000;
    const found = (list.jobs ?? []).filter((job: Json) => job.node_id === submission.node_id && Date.parse(job.created_at) >= since);
    if (found.length > 1) return { kind: 'attempt', target, outcome: 'still_unknown', detail: `节点 ${submission.node_id} 有 ${found.length} 个候选任务，无法确定原任务` };
    if (!found.length) {
      // The Runtime never saw the submission: the same idempotency key can safely be sent again (it replays a job that exists, or creates the one job), so the attempt goes back to `authorized`.
      updateAttempt(paths, shot, attempt, { status: 'authorized', failure: null, started_at: null });
      ledgerEvent(paths, deps, { id: `reconcile-submit:${submission.idempotency_key}`, kind: 'graph_job_submit', status: 'reconciled', outcome: 'not_seen_by_runtime', shot, attempt });
      return { kind: 'attempt', target, outcome: 'resolved', detail: `Runtime 里没有节点 ${submission.node_id} 的任务：提交没有到达 Runtime。该次回到 authorized，acp mv resume 会以同一个幂等键重新提交（不会重复付费）` };
    }
    jobId = found[0]!.job_id;
    updateAttempt(paths, shot, attempt, { job_id: jobId });
  }
  const job = async (): Promise<Json> => deps.api.getGraphJob(jobId!);
  let current: Json;
  try { current = await job(); } catch (error) { if (errorStatus(error) === 404) return { kind: 'attempt', target, outcome: 'still_unknown', detail: `任务 ${jobId} 在 Runtime 里查不到` }; throw error; }
  const settle = (status: 'succeeded' | 'failed', failure: string | null): Item => {
    updateAttempt(paths, shot, attempt, { status, failure, finished_at: deps.now() });
    ledgerEvent(paths, deps, { id: `job:${jobId}`, kind: 'graph_job', status: 'reconciled', outcome: status, shot, attempt, reason: failure });
    return { kind: 'attempt', target, outcome: 'resolved', detail: status === 'succeeded' ? `任务 ${jobId} 已成功：下一步 acp mv fetch` : `任务 ${jobId} 已失败（${failure}）：失败不计版本数`, data: { job_id: jobId, job_status: current.status } };
  };
  const local = runIsLocal(paths);
  if (!submissionUnknown(current) && ['queued', 'running', 'reconciling'].includes(current.status)) return { kind: 'attempt', target, outcome: 'in_progress', detail: local && current.status === 'reconciling'
    ? `任务 ${jobId} 是 reconciling：Runtime 正在按本机回执接回原 ComfyUI prompt（最近更新 ${current.updated_at}）。不要重提；重跑 acp mv resume --until-change 等它结束，落定后会被取回`
    : `任务 ${jobId} 仍是 ${current.status}（最近更新 ${current.updated_at}）：不要重提，等它结束`, data: { job_id: jobId, job_status: current.status, ...(local ? { local: true } : {}) } };
  if (current.status === 'succeeded') return settle('succeeded', null);
  if (current.status === 'canceled') return settle('failed', 'canceled');
  let verdict = await verdictOf(deps, projectId, songId, shot, current, local);
  if (verdict.kind === 'failed') return settle('failed', verdict.reason.slice(0, 400));

  // A shot that ran on this machine has no cloud task to read back: graph reconcile-cloud is for RunningHub identities, and the Runtime only re-attaches a `reconciling` job to its original ComfyUI
  // prompt (that is the in-progress answer above). What is left is a job that has ended (or never got a prompt id) while its receipt does not say how the prompt ended:
  //  - no prompt id: nothing was accepted that could be collected. This settles as one failed attempt, so rework and retry can go on (a local run is free; it is not a resubmit of a known prompt);
  //  - a prompt id on a job the Runtime has already ended: nothing in the CLI can read ComfyUI, so it stays unknown with the id named for the check.
  if (local) {
    const promptId = verdict.prompt_id ?? null;
    if (!promptId) return settle('failed', `本机提交没有取得 ComfyUI prompt id，没有可接回的原任务：${verdict.reason}`.slice(0, 400));
    return { kind: 'attempt', target, outcome: 'still_unknown', detail: `任务 ${jobId} 在 Runtime 里已是 ${current.status}，但本机回执仍记着 ComfyUI prompt ${promptId} 没有落定：本机任务没有云端回执可对账（不走 reconcile-cloud），Runtime 也不会接回已结束的任务。到本机 ComfyUI 的历史里按这个 prompt id 核对产出，或交用户决定；不要重提`, data: { job_id: jobId, job_status: current.status, local: true, prompt_id: promptId } };
  }
  // failed, provider outcome unknown: graph reconcile-cloud with the original identities
  const runIds: string[] = current.run_ids ?? [];
  const inferred = { node_run_ids: runIds, external_task_id: 'not_exposed_over_http', request_hash: 'not_exposed_over_http' };
  if (!identities) return { kind: 'attempt', target, outcome: 'needs_identities', detail: `任务 ${jobId} ${current.status === 'failed' ? '失败但' : '没有拿到外部任务号，'}供应商结果未知，需要 graph reconcile-cloud。先只读 ${providerTasksCommand(jobId!, flags)} 看原提供方身份（不重提）。node_run_id 已从任务推出（${runIds.join('、') || '无'}）；external_task_id 和 request_hash 没有任何 Runtime HTTP 路由可读，只能来自供应商回执：写成 identities 文件后加 --identities-file 重跑`,
    data: { job_id: jobId, inferred, missing_fields: ['external_task_id', 'request_hash'], template: { original_tasks: runIds.map(id => ({ node_run_id: id, external_task_id: '<供应商回执里的任务编号>', request_hash: '<回执里的 64 位 request_hash>' })) } } };
  const given = new Map(identities.map(i => [i.node_run_id, i]));
  const missing = runIds.filter(id => !given.has(id)), extra = identities.filter(i => !runIds.includes(i.node_run_id)).map(i => i.node_run_id);
  if (missing.length || extra.length || !runIds.length) return { kind: 'attempt', target, outcome: 'needs_identities', detail: `identities 与任务的运行不一致：缺少 ${missing.join('、') || '无'}，多出 ${extra.join('、') || '无'}`, data: { job_id: jobId, expected_node_run_ids: runIds } };
  ledgerEvent(paths, deps, { id: `reconcile-cloud:${jobId}`, kind: 'graph_reconcile_cloud', status: 'started', shot, attempt });
  try { await deps.api.tasks.reconcileCloudGraphJob(jobId!, { confirmed: true, original_tasks: runIds.map(id => given.get(id)!) }); }
  catch (error) {
    ledgerEvent(paths, deps, { id: `reconcile-cloud:${jobId}`, kind: 'graph_reconcile_cloud', status: 'finished', outcome: 'error', code: errorCode(error), message: errorText(error) });
    return { kind: 'attempt', target, outcome: 'still_unknown', detail: `graph reconcile-cloud 被拒绝：${errorText(error)}`, data: { job_id: jobId, code: errorCode(error) } };
  }
  ledgerEvent(paths, deps, { id: `reconcile-cloud:${jobId}`, kind: 'graph_reconcile_cloud', status: 'finished', outcome: 'done' });
  current = await job();
  if (current.status === 'succeeded') return settle('succeeded', null);
  if (!submissionUnknown(current) && ['queued', 'running', 'reconciling'].includes(current.status)) return { kind: 'attempt', target, outcome: 'in_progress', detail: `对账后任务 ${jobId} 是 ${current.status}`, data: { job_id: jobId, job_status: current.status } };
  verdict = await verdictOf(deps, projectId, songId, shot, current, false);
  return verdict.kind === 'failed' ? settle('failed', verdict.reason.slice(0, 400)) : { kind: 'attempt', target, outcome: 'still_unknown', detail: `对账后任务 ${jobId} 仍无法确认：${verdict.reason}`, data: { job_id: jobId } };
}

async function reconcileReview(deps: MvDeps, paths: RunPaths, ledgerId: string): Promise<Item> {
  const events = readLedgerEvents(paths).filter(e => e.id === ledgerId), started = events.find(e => e.status === 'started'), latest = latestLedgerStatus(paths, ledgerId);
  if (!started) return { kind: 'review', target: ledgerId, outcome: 'none_found', detail: `账本里没有 ${ledgerId} 的审查记录` };
  if (latest && latest.status !== 'unknown' && latest.status !== 'started') return { kind: 'review', target: ledgerId, outcome: 'resolved', detail: `${ledgerId} 的账本状态已是 ${latest.status}（${latest.outcome ?? ''}）：无需对账`, data: { ledger_status: latest.status, outcome: latest.outcome ?? null } };
  const attempt = await resolveUnknownReview(deps, paths, { projectId: started.project_id, judgeNode: started.judge_node, ledgerId, kind: started.kind, startedAt: started.at });
  if (attempt.kind === 'completed') return { kind: 'review', target: ledgerId, outcome: 'resolved', detail: `找到原审查运行 ${attempt.fetched.node_run_id} 的完整报告（${attempt.fetched.report.verdict}）：重跑发起这次审查的命令（如 acp mv window）即可继续，不会重审`, data: { node_run_id: attempt.fetched.node_run_id, report_material_id: attempt.fetched.report_material_id } };
  if (attempt.kind === 'technical_failure') return { kind: 'review', target: ledgerId, outcome: 'resolved', detail: `原审查运行已失败（${attempt.reason}）：算一次技术失败，重跑发起命令会按上限（最多再 2 次）重试`, data: {} };
  return { kind: 'review', target: ledgerId, outcome: 'still_unknown', detail: attempt.kind === 'unknown' ? attempt.reason : '审查忙', data: { node_run_id: attempt.kind === 'unknown' ? attempt.node_run_id : null, hint: '仍查不到时才用 --native lock|completed-image|gateway-lost 走 media-review reconcile-*（需 --native-input-file，且先确认没有进程在跑）' } };
}

type NativeKind = 'lock' | 'completed-image' | 'gateway-lost';
const NATIVE_INPUT_FIX = '内容就是 media-review reconcile-* 的输入：node_run_id、expected_receipt_sha256，可选 data_root（只用于核对目标 Runtime）和 gateway_log（须在目标 Runtime 数据目录内）；不接受其他字段。';

/** --native-input-file is exactly the body of `media-review reconcile-*` (NativeAVReconcileInput, strict). */
function readNativeInput(file: string): NativeAVReconcileInput {
  let raw: unknown;
  try { raw = readJsonFile(file); } catch (error) { throw new MvRefusal('MV_NATIVE_INPUT', `--native-input-file 无法读取：${errorText(error)}`, NATIVE_INPUT_FIX); }
  const parsed = NativeAVReconcileInput.safeParse(raw);
  if (!parsed.success) throw new MvRefusal('MV_NATIVE_INPUT', `--native-input-file 不符合 NativeAVReconcileInput：${parsed.error.issues.map(i => `${i.path.join('.') || '(根)'} ${i.message}`).join('；')}`, NATIVE_INPUT_FIX);
  return parsed.data;
}

/** `media-review reconcile-*` through the Runtime's own route, which checks host ownership, the active run and the database. One POST, never retried; a lost answer stays unknown. */
async function reconcileNative(deps: MvDeps, paths: RunPaths, kind: NativeKind, input: NativeAVReconcileInput): Promise<Item> {
  const id = `native-reconcile:${kind}:${Date.now()}`, route = `/runtime/media-review/reconcile-${kind}`, base = { id, kind: 'media_review_reconcile', native: kind, node_run_id: input.node_run_id };
  ledgerEvent(paths, deps, { ...base, status: 'started' });
  let answer: unknown;
  try { answer = kind === 'lock' ? await deps.api.reconcileNativeAVLock(input) : kind === 'completed-image' ? await deps.api.reconcileNativeAVCompletedImage(input) : await deps.api.reconcileNativeAVGatewayLost(input); }
  catch (error) {
    // Only a client-error response proves refusal; parsing failures and server errors can follow a committed write.
    if (!(error instanceof PlatformError) || error.httpStatus < 400 || error.httpStatus >= 500) {
      ledgerEvent(paths, deps, { ...base, status: 'unknown', reason: errorText(error) });
      return { kind: 'native', target: kind, outcome: 'still_unknown', detail: `POST ${route} 没有可信的完成结果（${errorText(error)}）：对账可能已执行也可能没有，不自动重试、不改用本地写库。先检查原回执和Runtime日志，再决定是否用同一 --native-input-file 对账`, data: { node_run_id: input.node_run_id, route } };
    }
    ledgerEvent(paths, deps, { ...base, status: 'finished', outcome: 'refused', code: errorCode(error), message: errorText(error) });
    const fix = error instanceof PlatformError && error.fix ? `${error.fix}；` : '';
    throw new MvRefusal('MV_NATIVE_RECONCILE_FAILED', `media-review reconcile-${kind} 失败：${errorText(error)}`, `${fix}按错误处理；它不会重新发起审查。`, { runtime_code: errorCode(error), runtime_status: errorStatus(error) });
  }
  const result = NativeAVReconcileResult.safeParse(answer);
  if (!result.success || result.data.node_run_id !== input.node_run_id) {
    ledgerEvent(paths, deps, { ...base, status: 'unknown', reason: 'response_contract' });
    return { kind: 'native', target: kind, outcome: 'still_unknown', detail: `POST ${route} 的应答不符合 NativeAVReconcileResult 或运行身份不符：不能确认对账结果，不自动重试`, data: { node_run_id: input.node_run_id, route } };
  }
  ledgerEvent(paths, deps, { ...base, status: 'finished', outcome: 'resolved' });
  return { kind: 'native', target: kind, outcome: 'resolved', detail: `media-review reconcile-${kind} 已执行`, data: { result: result.data as Json } };
}

export async function runMvReconcile(flags: Flags, deps: MvDeps): Promise<MvResult> {
  const runRoot = resolve(requireFlag(flags, 'run-root')), paths = runPaths(runRoot), state = readState(paths), project = readProject(paths);
  const shotFilter = flagString(flags, 'shot'), attemptFilter = flagInt(flags, 'attempt'), reviewId = flagString(flags, 'review'), native = flagString(flags, 'native');
  const identities = readIdentities(flagString(flags, 'identities-file'));
  if (native !== undefined && !['lock', 'completed-image', 'gateway-lost'].includes(native)) throw new MvRefusal('MV_NATIVE_KIND', `--native 只能是 lock、completed-image 或 gateway-lost，收到 ${native}`, '对应 media-review reconcile-lock / reconcile-completed-image / reconcile-gateway-lost。');
  if (native !== undefined && !flagString(flags, 'native-input-file')) throw new MvRefusal('MV_NATIVE_INPUT', '--native 需要 --native-input-file <JSON>', 'JSON 内容按对应 media-review reconcile-* 命令的输入契约。');
  const nativeInput = native !== undefined ? readNativeInput(flagString(flags, 'native-input-file')!) : null;
  const ids = orderedShotIds(paths).filter(id => !shotFilter || id === shotFilter);
  if (shotFilter && !ids.length) throw new MvRefusal('MV_UNKNOWN_SHOT', `没有镜头 ${shotFilter}`, `镜头：${orderedShotIds(paths).join('、')}`);
  const attempts: Array<{ shot: string; attempt: number }> = [];
  if (!reviewId && native === undefined) for (const id of ids) for (const a of readShotLedger(paths, id).attempts) {
    if (attemptFilter !== undefined ? a.attempt === attemptFilter && (shotFilter !== undefined) : a.status === 'unknown') attempts.push({ shot: id, attempt: a.attempt });
  }
  const reviews: string[] = [];
  if (reviewId) reviews.push(reviewId);
  else if (!shotFilter && native === undefined) { const seen = new Set<string>(); for (const e of readLedgerEvents(paths)) if (e.kind === 'window_review' && !seen.has(e.id)) { seen.add(e.id); if (latestLedgerStatus(paths, e.id)?.status === 'unknown') reviews.push(e.id); } }
  if (!attempts.length && !reviews.length && native === undefined) return { schema: SCHEMA, ok: true, state: state.phase, exit_code: 0, items: [], note: '没有结果未知的提交或审查', next: done({ actor: 'cli', action: 'mv_status', detail: '没有需要对账的项：acp mv status 查看进度。' }) };

  const lock = acquireRunLock(paths, deps);
  try {
    const items: Item[] = [];
    for (const a of attempts) items.push(await reconcileAttempt(deps, paths, project.project_id, state.song_id, a.shot, a.attempt, identities, flags));
    for (const id of reviews) items.push(await reconcileReview(deps, paths, id));
    if (native !== undefined) items.push(await reconcileNative(deps, paths, native as NativeKind, nativeInput!));
    // A lost native answer means the Runtime may be gone: no further request; the run is left reconcile_required below.
    const nativeLost = items.some(i => i.kind === 'native' && i.outcome === 'still_unknown');
    let after = nativeLost ? readState(paths) : refreshRunState(paths, deps, readState(paths), serverVideoSuccesses(await fetchRunCaps(deps, paths, state, project.project_id, orderedShotIds(paths))));
    const stillUnknown = items.some(i => i.outcome === 'still_unknown' || i.outcome === 'needs_identities'), progress = items.some(i => i.outcome === 'in_progress');
    if (stillUnknown && after.phase !== 'reconcile_required') after = setPhase(paths, deps, after, 'reconcile_required', { blocked_reason: '有提交或审查的结果仍未知' }, 'reconcile_incomplete');
    timeline(paths, deps, after.phase, 'reconcile', { items: items.map(i => `${i.kind}:${i.target}:${i.outcome}`) });
    const exit = stillUnknown ? 25 : progress ? 24 : 0;
    const next: MvNext = exit === 25 ? { actor: 'agent', action: 'mv_reconcile', detail: items.filter(i => i.outcome === 'needs_identities' || i.outcome === 'still_unknown').map(i => `${i.target}：${i.detail}`).join('；') }
      : exit === 24 ? { actor: 'none', action: 'wait', detail: '原任务仍在运行：不要重提；稍后 acp mv status / acp mv resume --until-change。' }
      : done({ actor: 'cli', action: 'mv_resume', detail: '已对账：运行 acp mv resume 继续（成功的任务会被取回）。' });
    return { schema: SCHEMA, ok: exit !== 25, state: after.phase, exit_code: exit, items, resubmitted: false, next };
  } finally { lock.release(); }
}
