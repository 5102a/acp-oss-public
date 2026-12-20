import { z } from "zod";


/**
 * Runtime-side safety for code changes and restarts while a song is in production (design 2026-10-18 §4):
 * the running process's cloud-pin view and drain (maintenance) mode for safe restarts.
 * Both are in-memory state of ONE Runtime process; a restarted process starts in `normal`.
 */
const iso = z.string().min(1);
const count = z.number().int().nonnegative();

// ---- /runtime/maintenance --------------------------------------------------------------------------------------------------
export const RuntimeMaintenanceState = z.enum(["normal", "draining"]);
export type RuntimeMaintenanceState = z.infer<typeof RuntimeMaintenanceState>;
/** Why the Runtime drains. "restart": a restart follows, so the queue is fenced (queued jobs stay queued, a job's first paid create is held) and the
 * restart carries them over. "idle": the caller waits for the Runtime to become idle (configuration maintenance, `service restart --wait-idle`), so queued
 * jobs keep starting and paid creates proceed; only NEW work is refused. Omitted means "idle" (the behaviour before the fence existed). */
export const RuntimeMaintenancePurpose = z.enum(["restart", "idle"]);
export type RuntimeMaintenancePurpose = z.infer<typeof RuntimeMaintenancePurpose>;
/** Not strict: unknown keys are stripped (like the status object), so a newer client can talk to this Runtime. */
export const RuntimeMaintenanceRequest = z.object({ action: z.enum(["drain", "resume"]), reason: z.string().trim().min(1).max(500), purpose: RuntimeMaintenancePurpose.optional() });
export type RuntimeMaintenanceRequest = z.infer<typeof RuntimeMaintenanceRequest>;
/** Something in flight that would not resume by itself after a restart, so a restart waits for it to finish. */
export const RuntimeRestartBlocker = z.object({
  kind: z.enum(["graph_job", "node_run", "workitem", "model_review"]), id: z.string().min(1), reason: z.string().min(1).max(300),
});
export type RuntimeRestartBlocker = z.infer<typeof RuntimeRestartBlocker>;
/** `idle` = nothing in flight at all: no queued or running job, no active music provider task or model review, and no restart blocker (a running
 * WorkItem or synchronous run is not idle), so idle implies `restart_safe`. `restart_safe` = everything in flight is known to resume by itself after a restart
 * (`restart_blockers` is empty): queued jobs stay queued, a running job that has not ordered anything yet is started over for free, and a
 * cloud job holding its external task id is collected from that id. Anything else blocks. The newer fields are optional so a client that
 * reads an older Runtime (which sends none of them) still parses its answer; such a client falls back to `idle`. Unknown keys are dropped,
 * not refused, so an older client keeps reading a newer Runtime. */
export const RuntimeMaintenanceStatus = z.object({
  schema: z.literal("acp-runtime-maintenance-v1"), state: RuntimeMaintenanceState, reason: z.string().nullable(), since: iso,
  /** Why the Runtime drains (null when normal). Optional so a client that reads an older Runtime still parses its answer. */
  purpose: RuntimeMaintenancePurpose.nullable().optional(),
  in_flight: z.object({ graph_jobs_queued: count, graph_jobs_running: count, native_audio_reviews_submitting: count, music_provider_tasks_active: count,
    /** Restart blockers (the length of `restart_blockers`, which lists at most 50 of them). */
    submitting: count.optional() }),
  idle: z.boolean(),
  restart_safe: z.boolean().optional(),
  restart_blockers: z.array(RuntimeRestartBlocker).max(50).optional(),
});
export type RuntimeMaintenanceStatus = z.infer<typeof RuntimeMaintenanceStatus>;
