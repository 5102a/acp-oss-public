/** Drain (maintenance) mode for safe Runtime restarts (design 2026-10-18 §4 row 7). In-memory, per Runtime process:
 * while draining, NEW paid or model work is refused with 503 RUNTIME_MAINTENANCE (a new GraphJob idempotency key, a new
 * native-audio-review key, a production-plan stage approve, a new admission lease); every read, poll, replayed key and
 * in-flight job continues. A restarted process starts in `normal`. */
import { PlatformError, RuntimeMaintenanceRequest, type RuntimeMaintenancePurpose, type RuntimeMaintenanceState } from "@acp/contract";
import type { Store } from "./db.ts";

export type RuntimeMaintenance = { state: RuntimeMaintenanceState; reason: string | null; since: string; purpose: RuntimeMaintenancePurpose | null };
const PROCESS_STARTED_AT = new Date().toISOString();
const states = new WeakMap<Store, RuntimeMaintenance>();

export function runtimeMaintenance(store: Store): RuntimeMaintenance {
  let state = states.get(store);
  if (!state) { state = { state: "normal", reason: null, since: PROCESS_STARTED_AT, purpose: null }; states.set(store, state); }
  return { ...state };
}
/** drain is idempotent (a repeated drain keeps its original `since`, updates the reason and the purpose to the latest request's; an omitted purpose is "idle");
 * resume returns to normal. */
export function setRuntimeMaintenance(store: Store, raw: RuntimeMaintenanceRequest): RuntimeMaintenance {
  const input = RuntimeMaintenanceRequest.parse(raw), current = runtimeMaintenance(store);
  const next: RuntimeMaintenance = input.action === "drain"
    ? { state: "draining", reason: input.reason, since: current.state === "draining" ? current.since : new Date().toISOString(), purpose: input.purpose ?? "idle" }
    : { state: "normal", reason: input.reason, since: current.state === "normal" ? current.since : new Date().toISOString(), purpose: null };
  states.set(store, next);
  console.error(`[runtime] maintenance ${input.action}: ${input.reason}${next.purpose ? ` [purpose: ${next.purpose}]` : ""}`);
  return { ...next };
}
export const isRuntimeDraining = (store: Store) => runtimeMaintenance(store).state === "draining";
/** The queue fence applies only to a drain that precedes a restart. A drain whose caller waits for `idle` (purpose "idle") lets queued jobs start and paid
 * creates proceed, otherwise `idle` could never be reached: it needs no queued or running job. New work is refused for both purposes. */
export const isRuntimeRestartFence = (store: Store) => { const state = runtimeMaintenance(store); return state.state === "draining" && state.purpose === "restart"; };

/** The running-job half of restart_safe, registered by this process's GraphJobService (restartPlan). Without one, every running job blocks a restart. */
export type RestartPlanJob = { job_id: string; project_id: string; node_id: string; idempotency_key: string; run_ids_json: string; snapshot_json: string };
export type RestartPlanner = (job: RestartPlanJob) => { plan: "requeue" | "recover" } | { plan: "blocked"; reason: string };
const planners = new WeakMap<Store, RestartPlanner>();
export const setRestartPlanner = (store: Store, planner: RestartPlanner) => { planners.set(store, planner); };
export const restartPlannerFor = (store: Store): RestartPlanner | null => planners.get(store) ?? null;
/** Whether this process is executing a graph run right now, registered by this process's GraphNodeExecutor. A node run still marked `running` that nobody
 * executes is a leftover of a dead process: the restart's reconcileInterruptedRuns clears it, so it must not block that restart. Without a checker every
 * running run counts as in flight. */
export type ActiveRunChecker = (runId: string) => boolean;
const activeRunCheckers = new WeakMap<Store, ActiveRunChecker>();
export const setActiveRunChecker = (store: Store, checker: ActiveRunChecker) => { activeRunCheckers.set(store, checker); };
export const activeRunCheckerFor = (store: Store): ActiveRunChecker | null => activeRunCheckers.get(store) ?? null;
/** Whether this run is the first paid create of a running GraphJob that a restart cut would start over for free: exactly when the registered restart
 * planner says "requeue" for the run's job (the hold and the plan use the same predicate, so a held run is always one a restart starts over). No planner,
 * no job (a synchronous run), a SOP job, a job that already ordered or was already requeued, and a node that orders through something other than the
 * receipt-first RunningHub workflow create all answer false. */
function firstPaidCreateOfJob(store: Store, runId: string): boolean {
  const planner = restartPlannerFor(store);
  if (!planner) return false;
  const job = store.db.prepare(`SELECT j.job_id,j.project_id,j.node_id,j.idempotency_key,j.run_ids_json,j.snapshot_json FROM graph_jobs j WHERE j.status='running'
    AND EXISTS (SELECT 1 FROM json_each(j.run_ids_json) r WHERE r.value=?)`).get(runId) as RestartPlanJob | undefined;
  if (!job) return false;
  try { return planner(job).plan === "requeue"; } catch { return false; }
}
/** Restart fence for paid creates. While draining for a restart, the first paid create of a GraphJob waits here (before its receipt is opened) until the
 * drain ends or the process is restarted; a restart then requeues the job and nothing was ordered. Runs outside a GraphJob, SOP child runs, later items of
 * a batch and nodes the restart plan does not requeue are not held: they block the restart instead (restart_blockers) and must be able to finish. A drain
 * for `idle` holds nothing. */
export async function holdFirstPaidCreateWhileDraining(store: Store, runId: string, pollMs = 1000): Promise<void> {
  let held = false;
  while (isRuntimeRestartFence(store) && firstPaidCreateOfJob(store, runId)) {
    if (!held) { held = true; console.error(`[runtime] maintenance: paid create of ${runId} held until the drain ends or the Runtime restarts`); }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}
/** Refuse NEW work while draining. `what` names the refused work in the message. */
export function assertRuntimeAcceptingNewWork(store: Store, what: string): void {
  const state = runtimeMaintenance(store);
  if (state.state !== "draining") return;
  throw new PlatformError("RUNTIME_MAINTENANCE", `Runtime正在维护排空（${state.reason ?? "未说明原因"}），暂不接受新的${what}`,
    "未创建任务，平台恢复后用同一幂等键重试即可（GET /runtime/maintenance 回到 normal，或 Runtime 重启完成后）；在途任务与查询不受影响。", 503);
}
