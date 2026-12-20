import { z } from 'zod';
import { ExecutionActivity, ExecutionProgress } from './execution-progress.ts';

/**
 * Shared task observation (M02): a read-only projection over WorkItem, GraphJob and ProductionRun records.
 * The source record stays the authority: `source_status` is its own status verbatim, and `observation` only groups it for display.
 * Nothing here judges quality, version selection, user acceptance, finalization or release; those stay with their own services.
 */
const id = z.string().min(1).max(300);
const count = z.number().int().nonnegative();
const executionCounts = z.object({ running: count, queued: count, attention: count }).strict();

export const WorkbenchTaskSourceKind = z.enum(['workitem', 'graph_job', 'generation']);
export type WorkbenchTaskSourceKind = z.infer<typeof WorkbenchTaskSourceKind>;

/** Technical execution state only. `succeeded` means the run finished, never that its output is accepted. */
export const WorkbenchTaskObservation = z.enum([
  'queued', 'running', 'inspecting', 'reconciling',
  /** A cancel was requested and the backend has not confirmed it; the original task may still be running. */
  'cancel_requested',
  /** A submission's outcome or its source record cannot be verified: inspect/reconcile the original, never resubmit blindly. */
  'outcome_unknown',
  /** The run paused itself for a person to act (source reason in `pause_reason`). */
  'paused_for_human',
  'succeeded', 'failed', 'canceled',
]);
export type WorkbenchTaskObservation = z.infer<typeof WorkbenchTaskObservation>;

export const WorkbenchTaskError = z.object({ code: z.string().nullable(), message: z.string(), fix: z.string().nullable() }).strict();

/** Exact links only (material ids recorded by the song service), never guessed from titles. */
export const WorkbenchTaskSongVersionRef = z.object({ song_id: id, version_id: id, version: z.number().int().positive(), material_id: id }).strict();

const TaskDuration = z.object({
  milliseconds: z.number().int().nonnegative().nullable(), from: z.string().nullable(), to: z.string().nullable(),
  state: z.enum(['complete', 'elapsed', 'unknown']), source: z.string(), note: z.string(),
}).strict();
/** Optional read projection, requested with x-acp-task-metrics: v1; never estimates or settles a bill. */
export const WorkbenchTaskMetrics = z.object({
  observed_at: z.string().datetime(), queue: TaskDuration, execution: TaskDuration,
  cost: z.object({
    state: z.enum(['recorded', 'partial', 'unknown']), unknown_records: count, note: z.string(),
    charges: z.array(z.object({
      amount: z.number().finite().nonnegative(), currency: z.literal('RH_COIN'), region: z.enum(['cn', 'international']), external_task_id: id,
      receipts: z.array(z.object({ node_run_id: id, provider: z.string(), sha256: z.string().regex(/^[a-f0-9]{64}$/), field: z.string() }).strict()).min(1),
    }).strict()),
  }).strict(),
}).strict();
export type WorkbenchTaskMetrics = z.infer<typeof WorkbenchTaskMetrics>;

export const WorkbenchTaskSummary = z.object({
  activity: ExecutionActivity.nullable().optional(),
  task_id: id,
  source_kind: WorkbenchTaskSourceKind,
  source_id: id,
  project_id: id.nullable(),
  title: z.string(),
  source_status: z.string(),
  observation: WorkbenchTaskObservation,
  status_text: z.string(),
  /** Some external submission of this task has an unknown outcome, whatever the overall observation. */
  external_outcome_unknown: z.boolean(),
  /** Outputs exist although the task did not succeed (failed/canceled/still running with some results). */
  partial_outputs: z.boolean(),
  progress: z.object({ completed: count, total: count }).strict().nullable(),
  pause_reason: z.string().nullable(),
  error: WorkbenchTaskError.nullable(),
  related: z.object({
    node_id: id.nullable(), pipeline_id: id.nullable(), recipe_id: id.nullable(),
    material_ids: z.array(id), song_versions: z.array(WorkbenchTaskSongVersionRef), delivery_version: z.number().int().positive().nullable(),
  }).strict(),
  created_at: z.string(),
  updated_at: z.string(),
  finished_at: z.string().nullable(),
  metrics: WorkbenchTaskMetrics.optional(),
  execution: z.object({ location: z.enum(['cloud', 'local', 'api', 'mixed', 'unknown']), basis: z.enum(['recorded', 'planned', 'unknown']), backend: z.string().nullable() }).strict().optional(),
}).strict();
export type WorkbenchTaskSummary = z.infer<typeof WorkbenchTaskSummary>;

export const WorkbenchTaskListQuery = z.object({
  project_id: id.optional(),
  source_kind: WorkbenchTaskSourceKind.optional(),
  observation: WorkbenchTaskObservation.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(200),
  cursor: z.string().min(1).max(1000).optional(),
  offset: z.coerce.number().int().nonnegative().max(1000000).optional(),
  active_only: z.union([z.boolean(), z.enum(['true', 'false']).transform(value => value === 'true')]).optional(),
  execution_view: z.enum(['queue', 'unresolved']).optional(),
}).strict();
export type WorkbenchTaskListQuery = z.infer<typeof WorkbenchTaskListQuery>;
/** Detail of one task; with project_id, a task of another project answers 404 like a missing one. */
export const WorkbenchTaskDetailQuery = z.object({ project_id: id.optional() }).strict();

export const WorkbenchTaskSourceReport = z.object({
  source_kind: WorkbenchTaskSourceKind,
  available: z.boolean(),
  /** Records of this source (within the project filter) that exist; null when the source cannot count them. */
  total: count.nullable(),
  /** Newest records actually read; the list and counts cover only these. */
  scanned: count,
  truncated: z.boolean(),
  reason: z.string().nullable(),
}).strict();

export const WorkbenchTaskList = z.object({
  schema: z.literal('acp-workbench-task-list-v1'),
  project_id: id.nullable(),
  tasks: z.array(WorkbenchTaskSummary),
  next_cursor: z.string().nullable(),
  /** Over every scanned record matching project_id/source_kind (before the observation filter and paging). */
  counts: z.object({
    total: count,
    by_source: z.object({ workitem: count, graph_job: count, generation: count.optional() }).strict(),
    by_observation: z.partialRecord(WorkbenchTaskObservation, count),
    external_outcome_unknown: count,
    partial_outputs: count,
    by_execution: z.object({ cloud: executionCounts, local: executionCounts, api: executionCounts.optional(), mixed: executionCounts, unknown: executionCounts }).strict().optional(),
  }).strict(),
  sources: z.array(WorkbenchTaskSourceReport),
}).strict();
export type WorkbenchTaskList = z.infer<typeof WorkbenchTaskList>;

/** An existing Runtime entry point for this exact task. Listing it is not a promise that the Runtime will accept the call. */
export const WorkbenchTaskAction = z.object({
  action: z.enum(['inspect', 'events', 'steps', 'provider_tasks', 'cancel', 'reconcile_original', 'retry_new_attempt', 'resume_run',
    'download_delivery', 'inspect_song_version', 'inspect_song_pipeline', 'inspect_music_job']),
  method: z.enum(['GET', 'POST']),
  path: z.string().min(1),
  /** True when the call may submit new (possibly paid) generation; never offered for an unknown outcome. */
  submits_new_work: z.boolean(),
  note: z.string(),
}).strict();
export type WorkbenchTaskAction = z.infer<typeof WorkbenchTaskAction>;

export const WorkbenchTaskStep = z.object({
  activity: ExecutionProgress.nullable().optional(),
  step_id: id,
  kind: z.enum(['attempt', 'node_run', 'recipe_node', 'generation']),
  /** Source stage or attempt label (recipe stage, attempt number). */
  label: z.string().nullable(),
  status: z.string(),
  provider_state: z.string().nullable(),
  external_task_recorded: z.boolean(),
  output_material_ids: z.array(id),
  error: WorkbenchTaskError.nullable(),
  created_at: z.string().nullable(),
  finished_at: z.string().nullable(),
}).strict();

export const WorkbenchTaskEvent = z.object({ seq: z.number().int().nonnegative(), type: z.string(), at: z.string(), payload: z.record(z.string(), z.unknown()) }).strict();

export const WorkbenchTaskDetail = z.object({
  schema: z.literal('acp-workbench-task-v1'),
  task: WorkbenchTaskSummary,
  steps: z.array(WorkbenchTaskStep),
  /** The newest events in ascending order; `events_truncated` when older ones exist (read them from the `events` action). */
  events: z.array(WorkbenchTaskEvent),
  events_truncated: z.boolean(),
  actions: z.array(WorkbenchTaskAction),
  /** Where the domain decision lives when it is not a technical state (song selection, listening review, finalization). */
  domain_note: z.string().nullable(),
  context: z.object({ project_name: z.string().nullable(), request_summary: z.string().nullable() }).strict().optional(),
}).strict();
export type WorkbenchTaskDetail = z.infer<typeof WorkbenchTaskDetail>;
export const WorkbenchExecutionPage = z.object({tasks:WorkbenchTaskSummary.array(),total:count,offset:count,limit:count}).strict();
export type WorkbenchExecutionPage = z.infer<typeof WorkbenchExecutionPage>;

export { ExecutionProgressQuery } from './execution-progress.ts';
