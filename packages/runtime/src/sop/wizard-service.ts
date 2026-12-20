import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { PlatformError, type MvAspectView } from "@acp/contract";
import {
  DramaSopRun, DramaSopWizardView, DramaSopRevisePreview, SopWizardIndex, SopStageExecution as SopStageExecutionSchema, DRAMA_SOP_STAGES, DRAMA_WIZARD_STEPS,
  type DramaSopArtifactRef, type DramaSopRevisePreviewRequest, type DramaSopStage, type SopRunningHubBudgetSummary, type SopStageExecution, type SopWizardIndexItem,
} from "@acp/contract/sop";
import { readCoinHistory, type CoinSite, type InlineCoinRef } from "../execution/coin-history.ts";
import { snapshotHash } from "../execution/json-snapshot.ts";
import type { DramaSopRepository } from "./repo.ts";
import type { SopReworkGovernance } from "./rework-governance.ts";
import { assertSopRunLive, sopInvalidationScope } from "./invalidation.ts";
import { isCheckpointStage, type WizardDecisionRecord, type WizardDecisionRecords } from "./wizard-decision.ts";
import { SOP_TERMINAL_CLOUD_TASK_STATES, SOP_TERMINAL_GRAPH_JOB_STATUSES, sopExecutionHasLiveWork, sopOwnedCancelScope } from "./owned-cancellation.ts";
import {
  autopilotRunKey, autopilotSummaryOfIndex, buildDramaWizardView, buildRevisePreview, dramaIndexItem, estimateRedoCoins, mvIndexItem, productionIndexItem, type AutopilotIndexSummary,
  type RedoTaskRef, type WizardDocs, type WizardExecutionFact, type WizardReworkFact, type WizardTaskFact,
} from "./wizard-view.ts";

/**
 * Reads for the unified SOP pages (docs/product-spec.md section 11): one request per page refresh, cheap enough to poll every few seconds. Everything here is a
 * SELECT or a file read of an immutable CAS blob: no command is committed, no revision moves, no checkpoint is recomputed, no budget is reconciled, no provider is
 * called. The pure mapping lives in wizard-view.ts; this class only gathers the facts.
 */
export interface WizardServiceDeps {
  db: DatabaseSync; runs: Pick<DramaSopRepository, "get" | "events">;
  cas: { readMaterialV2Bytes(materialId: string): { bytes: Buffer; mime: string } };
  projects: { getProject(projectId: string): { name: string }; listProjects(): { project_id: string; name: string; status: string }[] };
  governance?: Pick<SopReworkGovernance, "getReworkState">;
  /** The project budget; only `summary(project, false)` (no reconciliation) is ever called. */
  budget?: { summary(projectId: string, reconcileBefore?: boolean): SopRunningHubBudgetSummary };
  /** Started MV aspects across active, non-debug projects (wizard-mv.ts). */
  mv?: { listAspects(): { song: { song_id: string; title: string }; view: MvAspectView }[] };
  mvTypeLabel?: (view: MvAspectView) => string | null;
  /** The autopilot's productions (features/autopilot/view.ts summaryOf), newest first; reads only. Without it the list is what it was before the autopilot. */
  autopilot?: { list(): readonly AutopilotIndexSummary[] };
  now?: () => number;
}
const DOC_CACHE_MAX = 64, DOC_BYTES_MAX = 8 * 1024 * 1024;
const ATTEMPT_STAGES: readonly DramaSopStage[] = [...new Set(DRAMA_WIZARD_STEPS.map(def => def.attempt_stage))];
const SOP_STAGE_TASK_ROLE_LABEL: Record<string, string> = { character: "角色", scene: "场景", prop: "道具", voice: "音色", storyboard: "故事板", video: "镜头视频" };

export class DramaSopWizardService {
  private readonly now: () => number;
  /** sha256 -> document text. Documents are immutable by hash, so a hit never needs revalidating; the bytes are re-hashed once on the way in. */
  private readonly docCache = new Map<string, string>();
  constructor(private readonly deps: WizardServiceDeps) { this.now = deps.now ?? (() => Date.now()); }

  private hasTable(name: string): boolean { return Boolean(this.deps.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)); }
  private run(projectId: string, runId: string): DramaSopRun {
    const run = this.deps.runs.get(projectId, runId);
    if (!run) throw new PlatformError("TASK_NOT_FOUND", "SOP运行不存在或不属于本项目", "读取正确的项目运行。", 404);
    return run;
  }
  private docText(ref: DramaSopArtifactRef): string | null {
    const cached = this.docCache.get(ref.sha256);
    if (cached !== undefined) { this.docCache.delete(ref.sha256); this.docCache.set(ref.sha256, cached); return cached; }
    try {
      const { bytes } = this.deps.cas.readMaterialV2Bytes(ref.material_id);
      if (bytes.length > DOC_BYTES_MAX || createHash("sha256").update(bytes).digest("hex") !== ref.sha256) return null;
      const text = bytes.toString("utf8");
      this.docCache.set(ref.sha256, text);
      if (this.docCache.size > DOC_CACHE_MAX) this.docCache.delete(this.docCache.keys().next().value!);
      return text;
    } catch { return null; }
  }
  private docs(): WizardDocs {
    return { text: ref => this.docText(ref), json: ref => { const text = this.docText(ref); if (text === null) return null; try { return JSON.parse(text); } catch { return null; } } };
  }

  // ---- facts --------------------------------------------------------------------------------------------------------------------------------------
  private executions(projectId: string, runId: string): { fact: WizardExecutionFact; full: SopStageExecution | null }[] {
    if (!this.hasTable("drama_sop_stage_executions")) return [];
    const rows = this.deps.db.prepare("SELECT execution_id,stage,attempt,created_at,updated_at,state_json FROM drama_sop_stage_executions WHERE project_id=? AND sop_run_id=? ORDER BY created_at,execution_id").all(projectId, runId);
    const result: { fact: WizardExecutionFact; full: SopStageExecution | null }[] = [];
    for (const row of rows) {
      let raw: unknown; try { raw = JSON.parse(String(row.state_json)); } catch { continue; }
      const parsed = SopStageExecutionSchema.safeParse(raw), value = parsed.success ? parsed.data : null, loose = raw as { status?: unknown; error?: unknown; expected_revision?: unknown };
      const status = value?.status ?? (typeof loose.status === "string" ? loose.status : "failed") as SopStageExecution["status"];
      result.push({ full: value, fact: { execution_id: String(row.execution_id), stage: String(row.stage) as DramaSopStage, attempt: Number(row.attempt), status,
        expected_revision: value?.expected_revision ?? (Number.isInteger(loose.expected_revision) ? Number(loose.expected_revision) : 0), created_at: String(row.created_at), updated_at: String(row.updated_at),
        error: value?.error ?? (typeof loose.error === "string" ? loose.error : null), revoked: Boolean(value?.cancellation_receipts?.length) } });
    }
    return result;
  }
  private tasks(projectId: string, runId: string, executions: ReadonlyMap<string, SopStageExecution | null>): WizardTaskFact[] {
    if (!this.hasTable("drama_sop_cloud_tasks")) return [];
    const coins = new Map<string, number>();
    if (this.hasTable("drama_sop_rh_budget_reservations")) {
      for (const row of this.deps.db.prepare("SELECT child_run_id,actual_micros FROM drama_sop_rh_budget_reservations WHERE project_id=? AND actual_micros IS NOT NULL").all(projectId)) coins.set(String(row.child_run_id), Number(row.actual_micros) / 1_000_000);
    }
    const rows = this.deps.db.prepare("SELECT child_run_id,execution_id,stage,task_key,state,error,created_at,updated_at,node_json FROM drama_sop_cloud_tasks WHERE project_id=? AND sop_run_id=? ORDER BY created_at,child_run_id").all(projectId, runId);
    return rows.map(row => {
      let region: unknown = null; try { region = (JSON.parse(String(row.node_json)) as { params?: { runninghub_region?: unknown } }).params?.runninghub_region; } catch { /* the label and site stay unknown */ }
      const spec = executions.get(String(row.execution_id))?.profile.cloud_plan?.tasks.find(task => task.task_key === row.task_key), output = spec?.expected_outputs[0];
      const state = String(row.state) as WizardTaskFact["state"], marker = output?.state_id && output.state_id !== "default" ? `（${output.state_id}）` : "";
      const label = output ? `${SOP_STAGE_TASK_ROLE_LABEL[output.role] ?? output.role} ${output.role === "storyboard" || output.role === "video" ? output.segment_id ?? output.logical_id : output.logical_id}${marker}` : String(row.task_key);
      return { child_run_id: String(row.child_run_id), execution_id: String(row.execution_id), stage: String(row.stage) as DramaSopStage, task_key: String(row.task_key), state,
        created_at: String(row.created_at), updated_at: String(row.updated_at), error: typeof row.error === "string" && row.error ? row.error : null,
        site: region === "cn" || region === "international" ? region : null, label, segment_id: output?.segment_id ?? null, coins: coins.get(String(row.child_run_id)) ?? null };
    });
  }
  private rework(projectId: string, runId: string): Partial<Record<DramaSopStage, WizardReworkFact>> {
    const result: Partial<Record<DramaSopStage, WizardReworkFact>> = {};
    if (!this.deps.governance) return result;
    for (const stage of ATTEMPT_STAGES) {
      try {
        // readOnly: the governance reads rounds from the executions without writing its backfill events.
        const state = this.deps.governance.getReworkState(projectId, runId, stage, { readOnly: true });
        // One first round plus the policy's content reworks are the rounds the backend admits (rework-governance.ts assertAdmission).
        if (state.policy_sha256 !== null) result[stage] = { max_rounds: state.max_content_reworks + 1, round_execution_ids: state.rounds.map(round => round.execution_id) };
      } catch { /* no usable policy for this stage: the step shows no counter */ }
    }
    return result;
  }
  private materialMimes(ids: readonly string[]): Map<string, string> {
    const mimes = new Map<string, string>(), unique = [...new Set(ids)];
    if (!unique.length || !this.hasTable("materials_v2")) return mimes;
    for (let i = 0; i < unique.length; i += 400) {
      const part = unique.slice(i, i + 400);
      for (const row of this.deps.db.prepare(`SELECT material_id,mime_type FROM materials_v2 WHERE material_id IN (${part.map(() => "?").join(",")})`).all(...part)) mimes.set(String(row.material_id), String(row.mime_type));
    }
    return mimes;
  }
  /** The recorded mime of a material for the media rows: one indexed SELECT per distinct material, memoized for the request; unknown (no table, no row) never drops a row. */
  private mimeLookup(): (materialId: string) => string | null {
    if (!this.hasTable("materials_v2")) return () => null;
    const known = new Map<string, string | null>(), select = this.deps.db.prepare("SELECT mime_type FROM materials_v2 WHERE material_id=?");
    return materialId => {
      if (known.has(materialId)) return known.get(materialId)!;
      let mime: string | null = null;
      try { const row = select.get(materialId); mime = row ? String(row.mime_type) : null; } catch { /* unknown */ }
      known.set(materialId, mime);
      return mime;
    };
  }
  /** The checkpoint policy the run is under now (the stored policy, or the production default the governance derives): a decision counts only under the policy it was made in. */
  private checkpointPolicySha(run: DramaSopRun): string {
    if (this.hasTable("drama_sop_checkpoint_policies")) {
      const row = this.deps.db.prepare("SELECT policy_sha256 FROM drama_sop_checkpoint_policies WHERE project_id=? AND run_id=?").get(run.project_id, run.run_id);
      if (row) return String(row.policy_sha256);
    }
    return snapshotHash({ schema: "sop-checkpoint-default-production-v1", project_id: run.project_id, run_id: run.run_id });
  }
  /**
   * The user's recorded decisions on the checkpoint the run waits at (A1/E1), read from the stored approval records the checkpoint-approve route wrote: the job row
   * (status, time) and its receipt (which names the bundle's closure and parent seals, an immutable document the cache holds by sha). Only a real person's decision under
   * the current policy counts (a demo delegate's is not the user's), nothing is recomputed, and nothing is read unless the run waits at A1/E1.
   */
  private decisionRecords(run: DramaSopRun): WizardDecisionRecords {
    const stage = run.current_stage;
    if (!isCheckpointStage(stage) || run.stages[DRAMA_SOP_STAGES.indexOf(stage)]!.status !== "awaiting_human" || !this.hasTable("drama_sop_checkpoint_jobs")) return {};
    const records: WizardDecisionRecord[] = [];
    try {
      const rows = this.deps.db.prepare("SELECT status,receipt_json,bundle_sha256,created_at FROM drama_sop_checkpoint_jobs WHERE project_id=? AND run_id=? AND stage=? AND policy_sha256=? AND status IN ('approved','rejected') ORDER BY created_at DESC LIMIT 8")
        .all(run.project_id, run.run_id, stage, this.checkpointPolicySha(run));
      for (const row of rows) {
        let receipt: { actor_kind?: unknown; artifact?: { material_id?: unknown; revision?: unknown; sha256?: unknown } } | null = null;
        try { receipt = JSON.parse(String(row.receipt_json)); } catch { continue; }
        const artifact = receipt?.artifact;
        if (receipt?.actor_kind !== "human" || typeof artifact?.material_id !== "string" || typeof artifact.sha256 !== "string") continue;
        const decidedMs = Date.parse(String(row.created_at));
        if (!Number.isFinite(decidedMs) || !/^[a-f0-9]{64}$/.test(String(row.bundle_sha256))) continue;
        const bundle = (this.docs().json({ material_id: artifact.material_id, revision: Number(artifact.revision) || 1, sha256: artifact.sha256 }) as { bundle?: { closure_sha256?: unknown; parent_seals?: unknown } } | null)?.bundle;
        if (typeof bundle?.closure_sha256 !== "string" || !Array.isArray(bundle.parent_seals)) continue;
        records.push({ stage, status: row.status === "rejected" ? "rejected" : "approved", decided_at: new Date(decidedMs).toISOString(), bundle_sha256: String(row.bundle_sha256), closure_sha256: bundle.closure_sha256, parent_seals: JSON.stringify(bundle.parent_seals) });
      }
    } catch { /* an unreadable record shows the plain checkpoint form, as before */ }
    return { [stage]: records };
  }
  private budget(projectId: string): { spent_coins: number | null; ceiling_coins: number | null; basis: string } {
    try {
      const summary = this.deps.budget?.summary(projectId, false);
      if (summary) return { spent_coins: summary.spent_rh_coins, ceiling_coins: summary.authorization_id !== null ? summary.ceiling_rh_coins : null, basis: summary.cost_basis };
    } catch { /* an unreadable budget shows as unknown, never as zero */ }
    return { spent_coins: null, ceiling_coins: null, basis: "" };
  }

  // ---- the three reads ----------------------------------------------------------------------------------------------------------------------------
  /** Everything the per-run page needs, in one pass. */
  view(projectId: string, runId: string): DramaSopWizardView {
    const run = this.run(projectId, runId), executions = this.executions(projectId, runId), byId = new Map(executions.map(item => [item.fact.execution_id, item.full] as const));
    let projectName: string | null = null; try { projectName = this.deps.projects.getProject(projectId).name; } catch { /* the page falls back to the id */ }
    const count = this.hasTable("drama_sop_commands") ? Number(this.deps.db.prepare("SELECT COUNT(*) n FROM drama_sop_commands WHERE project_id=? AND run_id=?").get(projectId, runId)?.n ?? 0) : 0;
    return DramaSopWizardView.parse(buildDramaWizardView({ run, project_name: projectName, events: this.deps.runs.events(projectId, runId), executions: executions.map(item => item.fact),
      tasks: this.tasks(projectId, runId, byId), rework: this.rework(projectId, runId), material_mimes: this.materialMimes(run.stages.flatMap(stage => stage.outputs.map(output => output.artifact.material_id))),
      docs: this.docs(), budget: this.budget(projectId), history_count: count, now_ms: this.now(), checkpoint_decisions: this.decisionRecords(run), mime_of: this.mimeLookup() }));
  }

  /** What a rollback to `request.target_stage` would do. Refuses exactly what the rollback refuses; writes nothing. */
  revisePreview(projectId: string, runId: string, request: DramaSopRevisePreviewRequest): DramaSopRevisePreview {
    const run = this.run(projectId, runId);
    assertSopRunLive(run);
    const scope = sopInvalidationScope(run, request.target_stage), executions = this.executions(projectId, runId), tasks = this.tasks(projectId, runId, new Map(executions.map(item => [item.fact.execution_id, item.full] as const)));
    // The running work the real rollback cancels: owned-cancellation.ts is the rule execution-bridge.ts cancelOwned acts on (the rollback commits at the next revision and cancels with it as the cutoff).
    // A blocked execution is listed only while one of its GraphJobs or cloud tasks has not ended, since that is all there is left for the rollback to cancel in it.
    const cutoff = run.revision + 1, graphJobs = this.liveGraphJobs(executions);
    const cloudTasks = (executionId: string) => tasks.filter(task => task.execution_id === executionId && !SOP_TERMINAL_CLOUD_TASK_STATES.includes(task.state)).length;
    const active = executions.filter(item => sopOwnedCancelScope(item.fact, cutoff) === "cancel" && sopExecutionHasLiveWork(item.fact.status, graphJobs.get(item.fact.execution_id) ?? 0, cloudTasks(item.fact.execution_id)))
      .map(item => ({ execution_id: item.fact.execution_id, stage: item.fact.stage, status: item.fact.status,
        outcome_unknown: item.fact.status === "submission_unknown" || tasks.some(task => task.execution_id === item.fact.execution_id && task.state === "submission_unknown") }));
    return DramaSopRevisePreview.parse(buildRevisePreview({ run, target: request.target_stage, active_executions: active, estimate: this.estimate(scope.redo, executions) }));
  }
  /** Per blocked execution, how many of its GraphJobs have not ended yet (one SELECT of job status; only blocked executions need it). */
  private liveGraphJobs(executions: readonly { fact: WizardExecutionFact; full: SopStageExecution | null }[]): Map<string, number> {
    const live = new Map<string, number>();
    if (!this.hasTable("graph_jobs")) return live;
    for (const item of executions) {
      if (item.fact.status !== "blocked" || !item.full) continue;
      const ids = item.full.jobs.map(job => job.job_id).filter((id): id is string => Boolean(id));
      if (!ids.length) continue;
      const rows = this.deps.db.prepare(`SELECT status FROM graph_jobs WHERE job_id IN (${ids.map(() => "?").join(",")})`).all(...ids);
      live.set(item.fact.execution_id, rows.filter(row => !SOP_TERMINAL_GRAPH_JOB_STATUSES.includes(String(row.status))).length);
    }
    return live;
  }
  /** The cloud tasks of the newest execution of each redone cloud stage, priced from the coin history of the same workflow on the same site. */
  private estimate(redo: readonly DramaSopStage[], executions: readonly { fact: WizardExecutionFact; full: SopStageExecution | null }[]) {
    const refs: RedoTaskRef[] = [], inline = new Map<string, InlineCoinRef>();
    for (const stage of redo.filter(item => item === "A1" || item === "S1" || item === "V1")) {
      const latest = executions.filter(item => item.fact.stage === stage && item.full?.profile.cloud_plan).at(-1)?.full;
      for (const task of latest?.profile.cloud_plan?.tasks ?? []) {
        const params = task.workflow_node.params, site = params.runninghub_region, workflow = String(params.runninghub_workflow_id ?? "");
        const ref: RedoTaskRef = { workflow_id: workflow, site: site === "cn" ? "cn" : "international", inline_binding_id: task.inline_route?.binding_id ?? null };
        if (site !== "cn" && site !== "international") ref.workflow_id = "";
        // A SOP stage inline task is identified by its binding, not by the carrier workflow it shares with others (InlineCoinRef names only image/video).
        if (task.inline_route) inline.set(`${ref.site}|${workflow}|${ref.inline_binding_id}`, { kind: "sop_stage", binding_id: task.inline_route.binding_id } as unknown as InlineCoinRef);
        refs.push(ref);
      }
    }
    const cache = new Map<string, number[]>();
    return estimateRedoCoins(refs, ref => {
      if (!ref.workflow_id) return [];
      const key = `${ref.site}|${ref.workflow_id}|${ref.inline_binding_id}`, hit = cache.get(key);
      if (hit) return hit;
      let samples: number[] = [];
      try { samples = readCoinHistory(this.deps.db, ref.workflow_id, ref.site as CoinSite, inline.get(key)).map(sample => sample.coins); } catch { samples = []; }
      cache.set(key, samples);
      return samples;
    });
  }

  /**
   * The autopilot's productions join the list: one that drives a run listed above only adds its `autopilot` summary to that entry (the newest production of a run wins); one whose run is not built yet
   * (a draft waiting for the start confirmation, a queued one) is an entry of its own with a `production` ref. A production whose project is no longer active is not listed.
   */
  private mergeAutopilot(items: SopWizardIndexItem[], activeProjects: ReadonlySet<string>): void {
    const productions = [...(this.deps.autopilot?.list() ?? [])].sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    if (!productions.length) return;
    const byKey = new Map(items.map(item => [item.key, item] as const)), claimed = new Set<string>();
    for (const production of productions) {
      const runKey = autopilotRunKey(production), run = runKey ? byKey.get(runKey) : undefined;
      if (production.flow_version === "script_first") {
        if (run) { const index = items.indexOf(run); if (index >= 0) items.splice(index, 1); }
        if (production.refs.project_id && !activeProjects.has(production.refs.project_id)) continue;
        if (runKey && claimed.has(runKey)) continue;
        if (runKey) claimed.add(runKey);
        items.push(productionIndexItem(production));
        continue;
      }
      if (run) { if (!claimed.has(run.key)) { run.autopilot = autopilotSummaryOfIndex(production); claimed.add(run.key); } continue; }
      if (production.refs.project_id && !activeProjects.has(production.refs.project_id)) continue;
      items.push(productionIndexItem(production));
    }
  }

  /** Drama runs of active, non-debug projects plus the started MV aspects, newest first. No CAS read except the immutable receipt of a decision the user recorded at A1/E1 (cached by sha). */
  index(): SopWizardIndex {
    const nowMs = this.now(), items: SopWizardIndexItem[] = [];
    const names = new Map(this.deps.projects.listProjects().filter(project => project.status === "active").map(project => [project.project_id, project.name] as const));
    if (names.size && this.hasTable("drama_sop_runs")) {
      for (const row of this.deps.db.prepare("SELECT state_json FROM drama_sop_runs ORDER BY updated_at DESC").all()) {
        try {
          const run = DramaSopRun.parse(JSON.parse(String(row.state_json)));
          if (names.has(run.project_id)) items.push(dramaIndexItem(run, names.get(run.project_id) ?? null, nowMs, this.decisionRecords(run)));
        } catch { /* an unreadable run is skipped, not fatal for the list */ }
      }
    }
    for (const { song, view } of this.deps.mv?.listAspects() ?? []) items.push(mvIndexItem(song, view, this.deps.mvTypeLabel?.(view) ?? null));
    this.mergeAutopilot(items, new Set(names.keys()));
    items.sort((a, b) => (b.updated_at ?? "").localeCompare(a.updated_at ?? "") || a.key.localeCompare(b.key));
    return SopWizardIndex.parse({ schema: "acp-sop-wizard-index-v1", items: items.slice(0, 500) });
  }
}
