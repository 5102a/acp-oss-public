import { z } from "zod";
import { ProjectStatus } from "./project.ts";

/**
 * Project lifecycle after the recycle bin (docs/product-spec.md 7.5): a project in the bin is removed for good after the retention days
 * (default 30) or earlier when the user presses 「彻底删除」 on the page. A project that holds a released work is never removed
 * automatically and cannot be removed by hand either. "Removed" means the project's materials (rows and bytes) and its canvas documents
 * are erased; the project row stays as a tombstone, together with the append-only decision and spend records that reference it.
 */

/**
 * Why a project is not (yet) removed. `released_work` is permanent; `running_work` clears when the work ends; `purge_in_progress` says a permanent delete
 * has started and is not finished (it erases in small steps; the next run or the next 「彻底删除」 continues it, and the project cannot be restored meanwhile);
 * the others are state facts.
 */
export const ProjectPurgeReasonCode = z.enum(["released_work", "running_work", "not_in_trash", "already_purged", "purge_unavailable", "purge_in_progress"]);
export type ProjectPurgeReasonCode = z.infer<typeof ProjectPurgeReasonCode>;

export const ProjectPurgeReason = z.object({
  code: ProjectPurgeReasonCode,
  /** What the user or the agent reads. */
  message: z.string().min(1),
  /** Number of records behind the reason (release authorizations, imported release packages, tasks in flight ...). */
  count: z.number().int().nonnegative().optional(),
  /** A few identifiers behind the reason (song ids, task ids), at most 10. */
  evidence: z.array(z.string()).max(10).default([]),
}).strict();
export type ProjectPurgeReason = z.infer<typeof ProjectPurgeReason>;

/**
 * - not_in_trash: active or archived; nothing is scheduled.
 * - scheduled: in the bin, the retention days have not elapsed.
 * - due: in the bin, retention elapsed; the next automatic run removes it.
 * - protected: holds a released work; the automatic run never touches it and the manual removal is refused.
 * - blocked: has work in flight; neither removal runs until it ends.
 * - purged: already removed (the project row remains as a tombstone and is hidden from the project list).
 */
export const ProjectPurgeState = z.enum(["not_in_trash", "scheduled", "due", "protected", "blocked", "purged"]);
export type ProjectPurgeState = z.infer<typeof ProjectPurgeState>;

export const ProjectPurgeCounts = z.object({
  materials: z.number().int().nonnegative(),
  material_bytes: z.number().int().nonnegative(),
  /** Canvas, workflow and graph documents (rows) that are erased with the project. */
  documents: z.number().int().nonnegative(),
}).strict();
export type ProjectPurgeCounts = z.infer<typeof ProjectPurgeCounts>;

export const ProjectPurgePlan = z.object({
  project_id: z.string().min(1),
  name: z.string(),
  project_status: ProjectStatus,
  state: ProjectPurgeState,
  retention_days: z.number().int().positive(),
  /** When the project entered the bin (null when it is not in the bin). */
  trashed_at: z.string().nullable(),
  /** trashed_at + retention days (null when it is not in the bin or is protected). */
  purge_at: z.string().nullable(),
  /** Whole days left until purge_at, 0 when due; null when no automatic removal is scheduled. */
  days_left: z.number().int().nonnegative().nullable(),
  /** true = holds a released work: never removed automatically, not removable by hand. */
  protected: z.boolean(),
  /** true = the page may offer 「彻底删除」 now (in the bin, not protected, nothing in flight, not removed yet). */
  can_purge_now: z.boolean(),
  reasons: z.array(ProjectPurgeReason),
  /** What the removal erases. */
  will_remove: ProjectPurgeCounts,
  /** Materials that stay because an append-only record (a song version, an acceptance, a confirmation ...) references them. */
  will_keep: ProjectPurgeCounts.pick({ materials: true, material_bytes: true }),
  purged_at: z.string().nullable(),
}).strict();
export type ProjectPurgePlan = z.infer<typeof ProjectPurgePlan>;

export const ProjectPurgeSchedulerStatus = z.object({
  /** false = the automatic removal is switched off by configuration or is not running in this process. */
  enabled: z.boolean(),
  interval_hours: z.number().positive(),
  last_run_at: z.string().nullable(),
  last_purged: z.array(z.string()),
  last_error: z.string().nullable(),
}).strict();
export type ProjectPurgeSchedulerStatus = z.infer<typeof ProjectPurgeSchedulerStatus>;

/** `acp projects purge-plan` without an id and `GET /projects/purge-plan`: everything the automatic removal looks at. */
export const ProjectPurgePlanList = z.object({
  retention_days: z.number().int().positive(),
  checked_at: z.string(),
  scheduler: ProjectPurgeSchedulerStatus,
  plans: z.array(ProjectPurgePlan),
}).strict();
export type ProjectPurgePlanList = z.infer<typeof ProjectPurgePlanList>;

export const ProjectPurgeMode = z.enum(["manual", "auto"]);
export type ProjectPurgeMode = z.infer<typeof ProjectPurgeMode>;

export const ProjectPurgeResult = z.object({
  purge_id: z.string().min(1),
  project_id: z.string().min(1),
  mode: ProjectPurgeMode,
  purged_at: z.string(),
  removed: ProjectPurgeCounts,
  kept: ProjectPurgeCounts.pick({ materials: true, material_bytes: true }),
  /** Bytes of material files actually deleted from disk. */
  bytes_deleted: z.number().int().nonnegative(),
  /** Material files left on disk (shared with another project, or too new); the orphan sweep removes them later. */
  bytes_left_on_disk: z.number().int().nonnegative(),
}).strict();
export type ProjectPurgeResult = z.infer<typeof ProjectPurgeResult>;
