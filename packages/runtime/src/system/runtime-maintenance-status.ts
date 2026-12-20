/** GET /runtime/maintenance: drain state (and its purpose) plus what is still in flight in this process. `idle` = nothing in flight at all: no GraphJob
 * queued or running, no native audio review being sent, no active music provider task (activeRunningHubIntentRows, all sites) and no
 * restart blocker, so a running WorkItem or synchronous run is not idle and idle implies `restart_safe`. The compatible review bucket also counts local
 * MV validation and independent release observations, which must finish before shutdown.
 * `restart_safe` is the restart-oriented answer, built as an allowlist: it is true only when everything in flight is known to resume by itself.
 * While the Runtime drains for a restart (purpose "restart") queued jobs stay queued and start none; while it drains for `idle` they keep starting. A
 * running job is asked GraphJobService.restartPlan: "requeue" (nothing ordered yet, started over for free) and "recover" (its cloud task id is saved and
 * collected after the restart) pass; anything else is a blocker. Every other running graph run that this process is executing (a synchronous run, a SOP
 * child run; a stale `running` row nobody executes is cleared by the restart and does not count), every queued (in an active project, the only ones that
 * ever run) or running WorkItem (the older generation path, which keeps no receipt before its create) and every model review being sent is a blocker
 * too. `restart_blockers` says what the restart is waiting for. */
import type { RuntimeMaintenanceStatus, RuntimeRestartBlocker } from "@acp/contract";
import type { Store } from "../db.ts";
import { activeRunCheckerFor, restartPlannerFor, runtimeMaintenance, type RestartPlanJob } from "../runtime-maintenance.ts";
import { nativeAudioReviewsInFlight } from "../music/native-audio-review-service.ts";
import { musicModelReviewsInFlight } from '../music/music-model-boundary.ts';

const MAX_LISTED_BLOCKERS = 50;

/** RunningHub provider tasks (every site, every route) whose create may still be in flight: the task is submitting, submitted or unknown and its run or
 *  its GraphJob is still active. */
export function activeRunningHubIntentRows(store: Store): { receipt_json: string }[] {
 return store.db.prepare("SELECT p.receipt_json FROM graph_provider_tasks p WHERE (p.provider='runninghub' OR p.provider LIKE 'runninghub.%') AND p.state IN ('submitting','submitted','unknown') AND (EXISTS(SELECT 1 FROM graph_node_runs r WHERE r.node_run_id=p.node_run_id AND r.status IN ('queued','running')) OR EXISTS(SELECT 1 FROM graph_jobs j WHERE j.status IN ('queued','running','reconciling') AND EXISTS(SELECT 1 FROM json_each(j.run_ids_json) WHERE value=p.node_run_id)))").all() as {receipt_json:string}[];
}

/** How long after its last heartbeat an autopilot OMP job still counts as a live turn (the OMP turn timeout is 5 minutes, plus margin). */
const OMP_TURN_LIVE_MS = 7 * 60_000;

export function runtimeMaintenanceStatus(store: Store): RuntimeMaintenanceStatus {
  const state = runtimeMaintenance(store);
  const table = (name: string) => Boolean(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
  const jobs = (status: string) => table("graph_jobs") ? Number((store.db.prepare("SELECT count(*) AS n FROM graph_jobs WHERE status=?").get(status) as { n: number }).n) : 0;
  const blockers: RuntimeRestartBlocker[] = [];
  if (table("graph_jobs")) {
    const planner = restartPlannerFor(store);
    const running = store.db.prepare("SELECT job_id,project_id,node_id,idempotency_key,run_ids_json,snapshot_json FROM graph_jobs WHERE status='running' ORDER BY created_at").all() as RestartPlanJob[];
    for (const job of running) {
      let verdict: ReturnType<NonNullable<typeof planner>>;
      try { verdict = planner ? planner(job) : { plan: "blocked", reason: "此 Runtime 没有接入重启判定" }; }
      catch { verdict = { plan: "blocked", reason: "无法判断这项任务重启后能否接着跑" }; }
      if (verdict.plan === "blocked") blockers.push({ kind: "graph_job", id: job.job_id, reason: verdict.reason });
    }
  }
  if (table("graph_node_runs")) {
    // Runs owned by a running job were judged above; any other running run (a synchronous run, a SOP child run, a recovery collecting its result) blocks,
    // but only while this process is actually executing it: a stale `running` row nobody executes is cleared by the restart (reconcileInterruptedRuns).
    // Without a registered checker every such row counts.
    const active = activeRunCheckerFor(store);
    const loose = (store.db.prepare(`SELECT g.node_run_id FROM graph_node_runs g WHERE g.status='running' AND NOT EXISTS (SELECT 1 FROM graph_jobs j, json_each(j.run_ids_json) r
      WHERE j.status='running' AND r.value=g.node_run_id) ORDER BY g.created_at`).all() as Array<{ node_run_id: string }>).filter(run => !active || active(run.node_run_id));
    for (const run of loose) blockers.push({ kind: "node_run", id: run.node_run_id, reason: "不属于排队任务的运行（同步运行、SOP 子任务或结果回收）：重启会打断它" });
  }
  if (table("workitems")) {
    // A queued WorkItem of a project that is not active (archived, trashed or gone) is skipped by the worker (nextQueuedWorkItemFair) and never runs, so it
    // cannot block anything; one without a project still runs. Running and inspecting WorkItems block whatever their project.
    const items = store.db.prepare(`SELECT w.workitem_id FROM workitems w LEFT JOIN projects p ON p.project_id=w.project_id
      WHERE w.status IN ('running','inspecting') OR (w.status='queued' AND (w.project_id IS NULL OR p.status='active')) ORDER BY w.created_at`).all() as Array<{ workitem_id: string }>;
    for (const item of items) blockers.push({ kind: "workitem", id: item.workitem_id, reason: "旧生成通道的任务：提交前没有回执，重启后无法自动接回" });
  }
  if (table("autopilot_jobs")) {
    // An autopilot OMP turn (director, Bible, writer) that a restart cuts off ends `unknown` and freezes its production until a read-only reconciliation, so it
    // blocks while it is live. Live = running with a heartbeat in the last OMP_TURN_LIVE_MS (one turn times out after 5 min); a stale row is recovered by the driver.
    const since = new Date(Date.now() - OMP_TURN_LIVE_MS).toISOString();
    const turns = store.db.prepare(`SELECT job_id FROM autopilot_jobs WHERE capability='omp' AND state='running' AND COALESCE(heartbeat_at, updated_at) >= ? ORDER BY created_at`).all(since) as Array<{ job_id: string }>;
    for (const turn of turns) blockers.push({ kind: "model_review", id: turn.job_id, reason: "自动制作的模型调用正在进行：重启会打断它，结果只能对账" });
  }
  if (table('generation_tasks')) for (const task of store.db.prepare("SELECT task_id FROM generation_tasks WHERE state IN ('queued','running')").all()) blockers.push({ kind: 'model_review', id: String(task.task_id), reason: '文本生成正在排队或执行：重启会打断回执，先等待完成' });
  const nativeReviews = nativeAudioReviewsInFlight(), modelReviews = musicModelReviewsInFlight(store);
  if (nativeReviews) blockers.push({ kind: "model_review", id: "native_audio_review", reason: `${nativeReviews} 个原音审查正在发送给模型` });
  if (modelReviews) blockers.push({ kind: "model_review", id: "music_model_review", reason: `${modelReviews} 个模型观察/听审正在进行` });
  const in_flight = {
    graph_jobs_queued: jobs("queued"), graph_jobs_running: jobs("running"), native_audio_reviews_submitting: nativeReviews + modelReviews,
    music_provider_tasks_active: ["graph_provider_tasks", "graph_node_runs", "graph_jobs"].every(table) ? activeRunningHubIntentRows(store).length : 0,
    submitting: blockers.length,
  };
  // Idle means nothing is in flight at all, so it implies restart_safe: a running WorkItem or synchronous run (a blocker) is not idle.
  const idle = in_flight.graph_jobs_queued === 0 && in_flight.graph_jobs_running === 0 && in_flight.native_audio_reviews_submitting === 0 && in_flight.music_provider_tasks_active === 0 &&
    blockers.length === 0;
  return { schema: "acp-runtime-maintenance-v1", state: state.state, reason: state.reason, since: state.since, purpose: state.purpose, in_flight, idle,
    restart_safe: blockers.length === 0, restart_blockers: blockers.slice(0, MAX_LISTED_BLOCKERS) };
}
