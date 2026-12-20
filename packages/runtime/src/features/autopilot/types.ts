/**
 * Interfaces of the autopilot (docs/plans/production-autopilot-20261111.md sections 3.1 to 3.7). Phase 0 only fixes the shapes; the implementations come later and are owned as follows
 * (section 14): the store, driver, executors, grants, exit map, view and service by the platform core; `mv/*` by the MV implementer; `drama/*` by the drama implementer.
 * A kind module (MV, drama) plugs in through `AutopilotKindModule`: it collects facts (read only), plans (a pure function) and names the jobs of its steps; it never writes a table or
 * calls a human-only route. Anything that this file cannot express is asked from its owner, not patched around it.
 *
 * Plain interfaces and unions only: no enums, namespaces or parameter properties.
 */
import type {
  AutopilotBrief, AutopilotCaps, AutopilotEndReason, AutopilotEstimate, AutopilotEvent, AutopilotEventPage, AutopilotEventsQuery, AutopilotGrantView, AutopilotJobCapability,
  AutopilotJobOutcome, AutopilotJobOwner, AutopilotJobState, AutopilotKind, AutopilotList, AutopilotListQuery, AutopilotProductionState, AutopilotProductionView, AutopilotRevisionInput,
  AutopilotWaiting, ConfirmAutopilotInput, ConfirmAutopilotResult, CreateAutopilotProductionInput, CreateAutopilotProductionResult, DriveAutopilotResult, EndAutopilotInput,
  EstimateAutopilotInput, MvPreparation, MvPreparationDecision,
} from "@acp/contract/autopilot";
import type { PipelineJob } from "@acp/contract";

// ---- rows: the shape of the tables of migration 0091, JSON columns already parsed -------------------------------------------------------------------------

/** What the production state carries besides its name: what it waits for and why. Free-form on purpose; the view reads `waiting`. */
export interface AutopilotStateDetail { waiting?: AutopilotWaiting | null; reason?: string; [extra: string]: unknown }

export interface AutopilotProductionRow {
  production_id: string;
  kind: AutopilotKind;
  title: string;
  state: AutopilotProductionState;
  state_detail: AutopilotStateDetail;
  brief: AutopilotBrief;
  brief_sha256: string;
  idempotency_key: string;
  request_sha256: string;
  created_via: "page" | "agent";
  /** A drama's project; for an MV the project that `mv source-lock` created. */
  project_id: string | null;
  sop_run_id: string | null;
  song_id: string | null;
  aspect: "9:16" | "16:9" | null;
  version_id: string | null;
  run_root: string | null;
  round: number;
  /** Bumped by every update; the optimistic lock of the user's decisions. */
  revision: number;
  end_reason: AutopilotEndReason | null;
  end_user_words: string | null;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
}

/** The outside thing a job started, written back as soon as it exists so a restart can find it again. */
export interface AutopilotExternalRef {
  graph_job_id?: string;
  image_work_project_id?: string;
  omp_session_id?: string;
  pid?: number;
  argv?: string[];
  sop_execution_id?: string;
  /** When the first of an unbroken run of transport failures happened (the 30 minute rule of plan section 11). */
  transport_since?: string;
}

export interface AutopilotJobRow {
  job_id: string;
  production_id: string;
  /** The wizard step id (song, window, cast, ... for an MV; brief, script, ... for a drama). */
  step: string;
  /** Stable name of the job inside its step, e.g. cast.director, cast.keyframe.S03, script.t1. */
  job_key: string;
  /** The label of the CI row, as the planner wrote it in `JobIntent.label` (kept in intent_json under a reserved key; `intent` is the planner's payload exactly). */
  label: string;
  round: number;
  attempt: number;
  max_attempts: number;
  capability: AutopilotJobCapability;
  owner: AutopilotJobOwner;
  state: AutopilotJobState;
  /** `ap:<production_id>:<job_key>:r<round>:a<attempt>`; the downstream key is derived from it (plan section 10.1). */
  idempotency_key: string;
  intent: JobIntentPayload;
  intent_sha256: string;
  external_ref: AutopilotExternalRef | null;
  result: unknown;
  outcome: AutopilotJobOutcome | null;
  transport_retries: number;
  not_before_ms: number | null;
  heartbeat_at: string | null;
  coins_estimate: number | null;
  coins_actual: number | null;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
}

export interface AutopilotGrantRow {
  grant_id: string;
  production_id: string;
  kind: "start" | "raise" | "retry_round";
  /** A start grant points at itself; a raise or retry_round at the start grant. */
  root_grant_id: string;
  estimate: AutopilotEstimate;
  estimate_digest: string;
  rate_card_sha256: string;
  /** The total caps after this grant (a raise writes the new totals). */
  caps: AutopilotCaps;
  actor: "user-web-autopilot";
  /** The facts of the verified human credential: request id and time, as api/human-only.ts does it. Never the credential. */
  human_auth: Record<string, unknown>;
  created_at: string;
}

export type AutopilotSpendKind = "model_call" | "keyframe";
export interface AutopilotSpendCounts { model_calls: number; keyframes: number }

// ---- planner: facts in, one decision out --------------------------------------------------------------------------------------------------------------

/** What every planner is given besides its kind's own facts. */
export interface FactsBase {
  production: AutopilotProductionRow;
  /** Every job row of the production, oldest first. */
  jobs: readonly AutopilotJobRow[];
  /** The start grant and the caps in force (the newest grant's totals); null before the user confirmed the start. */
  root_grant: AutopilotGrantRow | null;
  caps: AutopilotCaps | null;
  spend: AutopilotSpendCounts;
  now_ms: number;
}
/** Facts = the common part plus what the kind collected by reading its own runs and files. Collecting never writes. */
export interface Facts<K = unknown> extends FactsBase { kind_facts: K }

/** A job the planner wants run. The driver adds the round, attempt, idempotency key and row id, and writes the row before it does anything else. */
export interface JobIntent {
  step: string;
  job_key: string;
  /** The label of the CI row. */
  label: string;
  capability: AutopilotJobCapability;
  owner: AutopilotJobOwner;
  /** Attempts the planner allows for this job in this round (1 to 3, docs/product-spec.md 11.6). */
  max_attempts: number;
  /** Everything the executor needs; kept as intent_json. */
  payload: JobIntentPayload;
  coins_estimate?: number | null;
}
export type JobIntentPayload = Record<string, unknown>;

/**
 * The planner's answer, one per tick.
 * run: start this job. wait_job: an open job will report back (the driver wakes at `until_ms` at the latest). wait_user / wait_agent: stand still on a decision only that actor can make.
 * blocked: the environment needs fixing or an unknown outcome is being reconciled. delivered: the deliverables are ready (an MV package). done: completed. fail: the only other final state.
 */
export type Decision =
  | { kind: "run"; intent: JobIntent }
  | { kind: "wait_job"; detail: string; until_ms?: number }
  | { kind: "wait_user"; waiting: AutopilotWaiting }
  | { kind: "wait_agent"; waiting: AutopilotWaiting }
  | { kind: "blocked"; waiting: AutopilotWaiting; reason: string }
  | { kind: "delivered"; detail: string }
  | { kind: "done" }
  | { kind: "fail"; end_reason: AutopilotEndReason; reason: string; user_words?: string };

/** The planner of one kind: a pure function of the facts. Every branch of "what next" is tested by table. */
export type StepPlanner<K = unknown> = (facts: Facts<K>) => Decision;

export interface StepDefinition { id: string; label: string }

/** What a kind (MV or drama) contributes: its 8 steps, how to read its facts, how to plan, and how its own runs show as CI rows. */
export interface AutopilotKindModule<K = unknown> {
  readonly kind: AutopilotKind;
  /** Exactly 8 steps, in page order. */
  readonly steps: readonly StepDefinition[];
  collectFacts(production: AutopilotProductionRow, jobs: readonly AutopilotJobRow[]): Promise<K>;
  readonly plan: StepPlanner<K>;
  /** The CI rows the kind's own runs add to a step (an MV's samples and final cut, a drama's stage jobs), next to the autopilot jobs. Read only. */
  runJobs(facts: Facts<K>): Readonly<Record<string, readonly PipelineJob[]>>;
  /**
   * Called by `create` before the production row is written. May refuse the brief (throw a PlatformError, e.g. AUTOPILOT_MV_RUN_EXISTS or a song that is not finalized) and may give
   * the title and the run directory that the production starts with. It must not write anything.
   */
  prepareCreate?(brief: AutopilotBrief, productionId: string): { title?: string; run_root?: string | null; version_id?: string } | Promise<{ title?: string; run_root?: string | null; version_id?: string }>;
  /**
   * The references the facts reveal (the project `mv source-lock` made, the SOP run a drama setup created, the version the run is locked to, the run directory). The kind never writes the
   * production row: the driver writes what this returns (only values that are new) and plans from the updated production. Pure.
   */
  refs?(facts: Facts<K>): { project_id?: string; sop_run_id?: string; version_id?: string; run_root?: string };
  /**
   * The executor of this kind's `runtime` jobs (in-process calls: key frames, setting a drama up, ...). The driver routes a job with capability `runtime` to the executor of the
   * production's kind; `omp` and `cli` jobs go to the platform's own runners.
   */
  readonly runtimeExecutor?: Executor;
  /**
   * Called once after a production of this kind ended as `failed` (the user's 「结束」, a source that is gone, a defect), when its row is already final: the kind stops what it started, so that nothing
   * keeps running, and costing, unseen (a drama cancels its SOP run). Best effort and never a reason to undo the end: it may throw (the driver writes an `alert` event with the reason) and it is
   * safe to run again. Returns a short `detail` for the journal. Not called for a production that completed. A kind that leaves this out gets the platform's default for its kind
   * (kinds.ts: the drama's SOP cancel); an MV has none unless the MV kind provides one.
   */
  onEnd?(production: AutopilotProductionRow): Promise<{ detail?: string } | void> | { detail?: string } | void;
  /**
   * A row held for money (it waits for the user's raise) that the facts show is no longer wanted: the page moved the run elsewhere while it waited (a drama rolled back to an earlier stage).
   * The driver cancels such a row and plans instead of showing the raise card. Pure; a kind that leaves this out keeps every held row.
   */
  heldIsStale?(job: AutopilotJobRow, facts: Facts<K>): boolean;
}

// ---- executors: the only code that makes side effects --------------------------------------------------------------------------------------------------

/** Where a job stands after an executor looked at it or started it. `external_ref` and `result` are written back at once. */
export interface JobObservation {
  state: AutopilotJobState;
  external_ref?: AutopilotExternalRef;
  result?: unknown;
  outcome?: AutopilotJobOutcome;
  /** Do not look at or rerun this job before this time (milliseconds since the epoch). */
  not_before_ms?: number | null;
  /** The job reports it is alive (writes heartbeat_at). */
  heartbeat?: boolean;
  /** Counts as a model call or key frame of the grant; recorded once per `spend_key` (autopilot_spend). */
  spend?: { kind: AutopilotSpendKind; spend_key: string };
  coins_actual?: number | null;
  /**
   * The job did not reach the outside world (the Runtime was unreachable, OMP was busy, the route could not be verified): state is `queued`, the driver counts a transport retry,
   * backs off from 30 s to 5 min without a limit on the number of retries, and shows the production as `blocked` after 30 unbroken minutes. It never counts as an attempt.
   */
  transport_failure?: boolean;
  /** What this observation means for the production beyond the job (an exit 28 is a card for the user, an exit 22 a defect): the driver applies it and does not ask the planner in this tick. */
  production?: { state: AutopilotProductionState; reason?: string; waiting?: AutopilotWaiting; end_reason?: AutopilotEndReason; end_user_words?: string; halted?: boolean };
}

export interface ExecutorContext {
  now_ms: number;
  /** Aborted when the Runtime shuts down. */
  signal: AbortSignal;
  /** The Runtime a spawned `acp` points back at (`--base-url`). */
  base_url: string;
  /** false while the Runtime drains (exit 26): no new side effect may be started. */
  acceptingNewWork(): boolean;
  /**
   * Writes the outside thing the job just started (OMP session id, process id, GraphJob id) onto the job row at once, before the long wait, so a restart can find it again.
   * Merged into the existing `external_ref`. An executor calls it as soon as the reference exists, never at the end only.
   */
  record(ref: AutopilotExternalRef): void;
  /** The job is alive: writes heartbeat_at and renews the production's lease. */
  heartbeat(): void;
}

export interface Executor {
  readonly capability: AutopilotJobCapability;
  /**
   * Does the one side effect of a job whose intent row is already written. A job-level failure is a returned observation (failed, unknown), not a throw;
   * an outcome that cannot be known is `unknown` and never retried here.
   */
  start(job: AutopilotJobRow, production: AutopilotProductionRow, context: ExecutorContext): Promise<JobObservation>;
  /** Read only: where is this open job now (a GraphJob, an OMP session receipt, a spawned process). Called before every plan. */
  observe(job: AutopilotJobRow, production: AutopilotProductionRow, context: ExecutorContext): Promise<JobObservation>;
  /** After a restart: classify a job that was running when the process ended (plan section 10.2). Read only; defaults to `observe`. */
  recover?(job: AutopilotJobRow, production: AutopilotProductionRow, context: ExecutorContext): Promise<JobObservation>;
}

/** What a spawned `acp` exit code means (plan section 3.6, exit-map.ts); a pure table. */
export interface ExitMapping {
  job_state: AutopilotJobState;
  /** null = the planner decides from the result. */
  production_state: AutopilotProductionState | null;
  /** Set when the production ends with this exit (the production state is then `failed`). */
  end_reason?: AutopilotEndReason;
  /** The outcome of a job that did not plainly pass: code, how to go on, and what a rerun may do. */
  outcome?: { code: string; message: string; fix: string; retryable: boolean; recoverable: boolean };
  /** Milliseconds to wait before the next look or rerun; null = none. */
  rerun_after_ms: number | null;
  /** none: nothing more to do; rerun_same_argv: continue with the same command (24 and 26 are continuations, not resubmissions); reconcile_read_only: run the read-only command from next.argv, then continue; alert: write an alert event. */
  action: "none" | "rerun_same_argv" | "reconcile_read_only" | "alert";
}

// ---- store, driver, service ---------------------------------------------------------------------------------------------------------------------------------

export interface NewProduction {
  production_id: string;
  kind: AutopilotKind;
  title: string;
  brief: AutopilotBrief;
  brief_sha256: string;
  idempotency_key: string;
  request_sha256: string;
  created_via: "page" | "agent";
  song_id: string | null;
  aspect: "9:16" | "16:9" | null;
  run_root: string | null;
  version_id?: string;
}
export interface ProductionPatch {
  state?: AutopilotProductionState;
  state_detail?: AutopilotStateDetail;
  project_id?: string | null;
  sop_run_id?: string | null;
  version_id?: string | null;
  run_root?: string | null;
  round?: number;
  end_reason?: AutopilotEndReason | null;
  end_user_words?: string | null;
  /** Moves the revision although no field that readers watch changed (a raised cap). A change of state, round or the waiting card bumps it without this. */
  bump?: boolean;
}
export interface JobPatch {
  state?: AutopilotJobState;
  external_ref?: AutopilotExternalRef | null;
  result?: unknown;
  outcome?: AutopilotJobOutcome | null;
  transport_retries?: number;
  not_before_ms?: number | null;
  heartbeat_at?: string | null;
  coins_actual?: number | null;
}
export interface NewGrant {
  production_id: string;
  kind: "start" | "raise" | "retry_round";
  root_grant_id: string | null;
  estimate: AutopilotEstimate;
  caps: AutopilotCaps;
  human_auth: Record<string, unknown>;
}

/**
 * Reads and writes the autopilot tables. Every write is one transaction; `updateProduction` is an optimistic lock (a wrong `expected_revision` throws AUTOPILOT_REVISION_CONFLICT,
 * an update of a final production AUTOPILOT_PRODUCTION_FINAL). Final rows are guarded by triggers as well.
 */
export interface AutopilotStore {
  mvPreparation?(productionId: string): MvPreparation | null;
  setMvScope?(productionId: string, scope: "excerpt" | "full", digest: string, actor: Record<string, unknown>): void;
  confirmMvOutline?(productionId: string, sourceDigest: string, outline: MvPreparation["outline"], outlineDigest: string, actor: Record<string, unknown>): void;
  regenerateMvOutline?(productionId: string, round: number, attempt: number): void;
  /**
   * Brings the confirmed outline's people and scenes into the assets, matched by text. A person or scene described anew keeps its asset (its shot assignments and history) and loses its
   * picture: with `previous`, the structured outline confirmed before, every entry whose text changed takes over the asset of its old text; otherwise a single changed text of a kind
   * does. Any other new text gets a new asset; an asset no text matches any more is retired.
   */
  syncMvAssets?(productionId: string, outline: NonNullable<MvPreparation["outline"]>, previous?: MvPreparation["outline"]): void;
  changeMvAsset?(productionId: string, input: Extract<MvPreparationDecision, { kind: "asset_add" | "asset_change" | "asset_remove" | "asset_generate" | "asset_select" | "asset_select_version" }>): void;
  confirmMvAssets?(productionId: string, outlineDigest: string, assetsDigest: string, actor: Record<string, unknown>): void;
  /** Creates the production, or returns the existing one for the same idempotency key and request (reused). A different request under the same key throws AUTOPILOT_IDEMPOTENCY_CONFLICT. */
  createProduction(input: NewProduction): { production: AutopilotProductionRow; reused: boolean };
  getProduction(productionId: string): AutopilotProductionRow | null;
  /** The production a create with this idempotency key made, if any (so a repeated create does not run the kind's prepareCreate again). */
  findProductionByKey(idempotencyKey: string): AutopilotProductionRow | null;
  listProductions(query: { state?: AutopilotProductionState; kind?: AutopilotKind; limit?: number }): AutopilotProductionRow[];
  /** Productions that are not final, oldest first: what a restart wakes. */
  unfinishedProductions(): AutopilotProductionRow[];
  /** The unfinished production that works on this project (a drama's project, or the project `mv source-lock` made for an MV), if any. */
  productionOfProject(projectId: string): AutopilotProductionRow | null;
  /** Runs `work` in one transaction (a confirmation writes a grant and moves the production together). */
  transaction<T>(work: () => T): T;
  updateProduction(productionId: string, expectedRevision: number | null, patch: ProductionPatch): AutopilotProductionRow;
  /** Writes the intent row (state queued) with the idempotency key derived from the production, job key, round and attempt. */
  insertJob(production: AutopilotProductionRow, intent: JobIntent, round: number, attempt: number): AutopilotJobRow;
  updateJob(jobId: string, patch: JobPatch): AutopilotJobRow;
  getJob(jobId: string): AutopilotJobRow | null;
  jobs(productionId: string): AutopilotJobRow[];
  passedWindowJob(productionId: string): boolean;
  openJobs(productionId: string): AutopilotJobRow[];
  insertGrant(grant: NewGrant): { grant: AutopilotGrantRow; reused: boolean };
  grants(productionId: string): AutopilotGrantRow[];
  rootGrant(productionId: string): AutopilotGrantRow | null;
  /** The caps in force: the totals of the newest grant, or null before the start grant. */
  currentCaps(productionId: string): AutopilotCaps | null;
  /** true when the key was new; the same key is counted once. */
  recordSpend(productionId: string, kind: AutopilotSpendKind, spendKey: string, grantId: string): boolean;
  hasSpend(productionId: string, kind: AutopilotSpendKind, spendKey: string): boolean;
  /**
   * Gives one counted spend back: the call it counted never reached the outside world (a drama stage whose OMP turn was refused as busy before anything was sent). The ledger stays append-only
   * (the table's triggers refuse an update or a delete): the refund is a second row, and the counts and `hasSpend` read the pair as nothing. true when a live spend was refunded; a key that
   * was never counted, or was refunded already, returns false. A refunded key is void for good: it is never counted again, so a caller refunds only a key that no later call can reuse.
   */
  removeSpend(productionId: string, kind: AutopilotSpendKind, spendKey: string): boolean;
  spendCounts(productionId: string): AutopilotSpendCounts;
  appendEvent(productionId: string, type: string, data: Record<string, unknown>): AutopilotEvent;
  eventsAfter(productionId: string, after: number, limit: number): AutopilotEventPage;
}

/** The driver that pushes productions forward inside the Runtime process. It is not installed where the Runtime runs in the cloud plane (plan section 3.1). */
export interface AutopilotDriver {
  /** onListen: continue every unfinished production (plan section 10.2). */
  start(): Promise<void>;
  /** onClose: no new work; running calls end by themselves. */
  stop(): Promise<void>;
  /** Debounced; the hooks of the human routes, the AutomaticMvExecution result callback, GraphJob completion and the 60 s sweep call it. */
  wake(productionId: string, reason: string): void;
  /** Wakes every production that is not idle (the human route hooks do not know which production a decision belongs to; a tick is a cheap read when nothing changed). */
  wakeAll(reason: string): void;
  /** `acp autopilot drive`: wake now and say whether the production is being driven (accepted false = idle). It also lifts a halt (a defect the user has fixed). */
  drive(productionId: string): Promise<DriveAutopilotResult>;
  /** Resolves when no tick is running, no job is in flight and no wake is pending (tests, and `stop`). */
  idle(): Promise<void>;
  /**
   * The clean-up of a production that was just made final outside the driver (the user's 「结束」): the kind's `onEnd` runs in the background, like the driver's own ends, so the request that
   * ended it returns at once (an MV's clean-up may wait behind other MV drives). `idle()` waits for it.
   */
  cleanUpEnded?(production: AutopilotProductionRow): void;
}

/**
 * The convention of an `omp` job (the platform's omp runner executes it). `payload.project_id` must be the production's own project: the model admission looks up the grant by project.
 * The result of a passed job is `OmpJobResult`; the kind's planner parses `reply_text` (the runner only checks the size).
 */
export interface OmpJobPayload { project_id: string; prompt: string; role?: string; title?: string; max_reply_chars?: number }
export interface OmpJobResult { reply_text: string; session_id: string; model?: string; provider_request_id?: string }
/** The convention of a `cli` job: the arguments of `acp` (without the node/tsx prefix); the runner appends `--base-url` pointing back at this Runtime. */
/** `ok_exit_codes`: exit codes that mean this job did what it was for (default only 0). `mv auto --plan-file` exits 21 once the storyboard is on the page: the push
 * succeeded; the user decision it stops at is the production's state, read by the planner, not this job's. */
/** `rejection_is_attempt`: an exit 2 (input or rule rejected, not a source-gone code) is one failed attempt of this job, not a halt of the production. */
export interface CliJobPayload { command: string[]; timeout_ms?: number; ok_exit_codes?: number[]; rejection_is_attempt?: boolean }
/** The result of a passed `cli` job: the parsed result JSON of the command, as it printed it, plus the exit code. */
export interface CliJobResult { exit_code: number; result: Record<string, unknown> | null }

/** The operations behind the routes. The routes call this and nothing else; without a service every route answers 501 (phase 0). */
export interface AutopilotService {
  decideMvPreparation?(productionId: string, input: MvPreparationDecision, humanAuth: Record<string, unknown>): Promise<AutopilotProductionView>;
  estimate(input: EstimateAutopilotInput): Promise<AutopilotEstimate> | AutopilotEstimate;
  create(input: CreateAutopilotProductionInput): Promise<CreateAutopilotProductionResult> | CreateAutopilotProductionResult;
  /** The human-only route: the Runtime has checked the web credential before it gets here. */
  confirm(productionId: string, input: ConfirmAutopilotInput, humanAuth: Record<string, unknown>): Promise<ConfirmAutopilotResult> | ConfirmAutopilotResult;
  list(query: AutopilotListQuery): Promise<AutopilotList> | AutopilotList;
  get(productionId: string): Promise<AutopilotProductionView> | AutopilotProductionView;
  events(productionId: string, query: AutopilotEventsQuery): Promise<AutopilotEventPage> | AutopilotEventPage;
  drive(productionId: string): Promise<DriveAutopilotResult> | DriveAutopilotResult;
  pause(productionId: string, input: AutopilotRevisionInput): Promise<AutopilotProductionView> | AutopilotProductionView;
  resume(productionId: string, input: AutopilotRevisionInput): Promise<AutopilotProductionView> | AutopilotProductionView;
  end(productionId: string, input: EndAutopilotInput): Promise<AutopilotProductionView> | AutopilotProductionView;
}

// ---- ownership and grants: what other Runtime modules ask --------------------------------------------------------------------------------------------------

/**
 * Who drives a run. The SOP write routes (start, advance, revise, execute, reconcile, ...) of a drama run that an autopilot production drives refuse every caller but the driver with
 * AUTOPILOT_OWNS_RUN (exit 24, next.command `acp autopilot get <id>`); the human routes (checkpoint approval, decide) are not affected. An MV run needs no guard: its only writers are `acp mv`
 * commands, which the run's own lease already keeps apart (plan section 3.7).
 */
export interface AutopilotOwnership {
  /** The unfinished production that drives this SOP run (or this project, when `runId` is omitted), or null. */
  ownerOfRun(projectId: string, runId?: string): { production_id: string; state: AutopilotProductionState } | null;
}

export type AutopilotAdmission = { admitted: true; grant_id: string } | { admitted: false; code: string; message: string };
/**
 * What the paid and model gates ask of the grants (plan section 7.3): a project owned by an autopilot production with a valid start grant is admitted for model calls and key frames while
 * the counts are under the caps. A file of the operator (paid-consent.json, review-agent.json) always wins; a grant never widens which provider or model is used.
 */
export interface AutopilotGrants {
  /**
   * The production that owns this project and holds a valid start grant, with the caps in force; null when none. With `sopRunId` the grant covers only that SOP run: it is given when the
   * production drives exactly that run (a drama production's own run), never for another run of the same project and never while the production has not bound its run yet.
   */
  grantFor(projectId: string, sopRunId?: string): { production_id: string; grant: AutopilotGrantRow; caps: AutopilotCaps } | null;
  /** Admits one model call or key frame submission and records it once per `spendKey`; the same key is admitted again without a second count. `sopRunId` as in `grantFor`. */
  admit(projectId: string, kind: AutopilotSpendKind, spendKey: string, sopRunId?: string): AutopilotAdmission;
  /** Read only: is there a valid grant for this project and is the count of `kind` still within the caps? Records nothing. `sopRunId` as in `grantFor`. */
  check(projectId: string, kind: AutopilotSpendKind, sopRunId?: string): AutopilotAdmission;
}

/** The view of a grant as the routes return it. */
export type AutopilotGrantSummary = AutopilotGrantView;
