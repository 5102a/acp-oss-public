/** Contracts of the P4 read-only views and recovery commands (docs/acp-cli/P4-readonly-views-spec.md): the view commands wrap existing GET
 * routes; `graph provider-tasks` is the read-only reconcile input; `service restart` and `service runtime-start` report what they did.
 * (`music-eval status`, `progress` and `reconcile-round` read the run_root of the T8 auto and were deleted with it, 2026-11-07.) */
import { z } from 'zod';

const Iso = z.string().min(1);

// ---- read-only views of the song page and the human records -----------------------------------------------------------------------
export const MUSIC_EVAL_VIEWS = ['pipeline-status', 'paid-confirmations', 'acceptances', 'cover-choice', 'release-authorizations', 'listening-report', 'lyrics-report'] as const;
export const MusicEvalView = z.object({
  schema: z.literal('music-eval-view-v1'), view: z.enum(MUSIC_EVAL_VIEWS), song_id: z.string().nullable(), version_id: z.string().nullable(),
  /** The GET routes this answer was built from (read-only; these commands never write). */
  routes: z.array(z.string().min(1)).min(1), data: z.unknown(), read_only: z.literal(true),
}).strict();
export type MusicEvalView = z.infer<typeof MusicEvalView>;

// ---- graph provider-tasks (the read-only input of a cloud reconcile) ---------------------------------------------------------------
/** What the provider reported for a failed task, read only from the saved receipt: RunningHub `provider_code`/`provider_message`/`provider_failure`
 * (source 'provider_failure'). Source 'terminal' was the normal YuE2 route's `terminal` record; that route was deleted on 2026-11-07 and the value is
 * no longer produced (kept so older answers still parse). Bounded and redacted: URLs, credentials and long digests are replaced, a traceback is cut
 * off; traceback, current_inputs and the raw receipt are never returned. */
export const GraphJobProviderFailure = z.object({
  source: z.enum(['provider_failure', 'terminal']),
  provider_code: z.number().int().nullable(), provider_message: z.string().min(1).max(200).nullable(),
  node_id: z.string().regex(/^[A-Za-z0-9_:.-]{1,64}$/).nullable(), node_name: z.string().min(1).max(200).nullable(),
  exception_type: z.string().min(1).max(200).nullable(), exception_message: z.string().min(1).max(1000).nullable(),
}).strict();
export type GraphJobProviderFailure = z.infer<typeof GraphJobProviderFailure>;
export const GraphJobProviderTask = z.object({
  node_run_id: z.string().min(1), run_status: z.string().nullable(),
  provider: z.string().nullable(), external_task_id: z.string().nullable(), request_hash: z.string().nullable(), state: z.string().nullable(),
  workflow_id: z.string().nullable(), workflow_revision: z.number().int().nullable(), updated_at: z.string().nullable(),
  /** RunningHub: where the task lives (receipt runninghub_site); null for other providers or an unreadable receipt. */
  site: z.object({ region: z.string(), origin: z.string() }).strict().nullable(),
  runninghub_workflow_id: z.string().nullable(),
  /** Present only when the saved receipt holds a usable failure; older Runtimes and tasks without one omit it. */
  failure: GraphJobProviderFailure.optional(),
  submission_error: z.string().min(1).max(1000).optional(),
  receipt_sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
}).strict();
export type GraphJobProviderTask = z.infer<typeof GraphJobProviderTask>;
export const GraphJobProviderTasks = z.object({
  schema: z.literal('acp-graph-job-provider-tasks-v1'), job_id: z.string().min(1), project_id: z.string().min(1), node_id: z.string().min(1),
  status: z.enum(['queued', 'running', 'reconciling', 'succeeded', 'failed', 'canceled']), tasks: z.array(GraphJobProviderTask),
}).strict();
export type GraphJobProviderTasks = z.infer<typeof GraphJobProviderTasks>;

// ---- service restart ---------------------------------------------------------------------------------------------------------------
export const RuntimeRestartStep = z.object({ step: z.string().min(1), detail: z.string(), at: Iso.nullable() }).strict();
export const RuntimeRestartResult = z.object({
  schema: z.literal('acp-runtime-restart-v1'),
  state: z.enum(['restarted', 'dry_run', 'drain_timeout', 'refused', 'failed']), dry_run: z.boolean(),
  task: z.string().min(1), base_url: z.string().min(1), steps: z.array(RuntimeRestartStep),
  /** 'draining' when the Runtime was left draining (failure after the drain, or --keep-draining-on-timeout). */
  maintenance_after: z.string().nullable(), resumed: z.boolean(), failed_step: z.string().nullable(), message: z.string().nullable(),
  exit_code: z.union([z.literal(0), z.literal(2), z.literal(25)]),
}).strict();
export type RuntimeRestartResult = z.infer<typeof RuntimeRestartResult>;
/** acp service runtime-start: bring up a Runtime that is down by running its scheduled task (nothing is started when one already answers). */
export const RuntimeStartResult = z.object({
  schema: z.literal('acp-runtime-start-v1'),
  state: z.enum(['started', 'already_running', 'dry_run', 'refused', 'failed']), dry_run: z.boolean(),
  task: z.string().min(1), base_url: z.string().min(1), steps: z.array(RuntimeRestartStep),
  /** What /healthz reports once the Runtime answers (null while it does not, or for a Runtime older than the field). */
  instance_role: z.string().nullable(), maintenance_after: z.string().nullable(),
  /** Where the Runtime host writes its logs (start-runtime.ps1: <ACP_DATA_DIR>/logs); the place to look when it does not come up. */
  log_file: z.string().nullable(),
  failed_step: z.string().nullable(), message: z.string().nullable(),
  exit_code: z.union([z.literal(0), z.literal(2), z.literal(25)]),
}).strict();
export type RuntimeStartResult = z.infer<typeof RuntimeStartResult>;
