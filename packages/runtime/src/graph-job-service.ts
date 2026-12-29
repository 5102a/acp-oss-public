import { RUNNINGHUB_SITE_CONCURRENCY } from '@acp/adapter-runninghub';
import { createHash, randomUUID } from "node:crypto";
import { PlatformError, SkillExecutionSource } from "@acp/contract";
import type { Store } from "./db.ts";
import { RUN_INTERRUPTED_BY_RESTART, type GraphNodeExecutor } from "./graph-node-executor.ts";
import type { RuntimeService } from "./store.ts";
import { assertHistoryNotExecuted } from "./music/song-import-history.ts";
import { RecoverCloudGraphJobInput, type RecoverCloudGraphJobInput as CloudRecoveryInput } from "@acp/contract";
import { parseRunningHubBinding } from "./execution/runninghub-sites.ts";
import { assertRuntimeAcceptingNewWork, isRuntimeRestartFence, setRestartPlanner } from "./runtime-maintenance.ts";
import { SongProductionService } from "./music/song-production-service.ts";
import { classifyPaidNode, paidGateFor } from "./execution/paid-submission-gate.ts";
import { assertZeroPaidAllowed, isZeroPaidMode } from "./execution/zero-paid-guard.ts";
import { GraphService } from "./graph-service.ts";
import type { CreatePaidAuthorizationInput, PaidAuthorizationResult, PaidQuote } from "@acp/contract";
import { GraphJobProviderFailure, type GraphJobProviderTask, type GraphJobProviderTasks } from "@acp/contract";
import { captureSkillOrigin, planSkillOrigin, readSkillReceipt, skillReceipt } from "./agent/skill-provenance.ts";
import { snapshotHash } from "./execution/json-snapshot.ts";
import { ProviderTaskReceipts } from "./execution/provider-task-receipts.ts";
import { DIRECT_COMFY_PROVIDER, isLocalRunDeadline } from "./execution/direct-comfy-tasks.ts";

export type GraphJobOptions = { confirm_publish?: boolean; retry_distribution_run_id?: string; retry_platforms?: string[]; randomize_seed?: boolean; skill_source?: SkillExecutionSource };
type JobStatus = "queued" | "running" | "reconciling" | "succeeded" | "failed" | "canceled";
type JobRow = { job_id: string; project_id: string; node_id: string; idempotency_key: string; request_hash: string;
  snapshot_json: string; options_json: string; status: JobStatus; priority: number; run_ids_json: string; outputs_json: string;
  error_json: string | null; created_at: string; updated_at: string; finished_at: string | null };
export type GraphJobView = { job_id: string; project_id: string; node_id: string; status: JobStatus;
  run_ids: string[]; outputs: Record<string, string>; error: { code?: string; message: string; fix?: string } | null;
  created_at: string; updated_at: string; finished_at: string | null };
export type GraphJobEvent = { job_id: string; seq: number; type: string; payload: Record<string, unknown>; at: string };
const terminal = new Set<JobStatus>(["succeeded", "failed", "canceled"]);
/** Providers whose submitted task the startup reconcile collects from its external task id (resumeRecoveredProviderRun), never re-creating it. */
const RESTART_RECOVERABLE_PROVIDERS = new Set(["runninghub"]);
/** A provider row with no external task id that nothing can collect: an open or unknown submission, or a "submitted" call of a provider that keeps
 * no task id (a native-AV model review). The job stays reconciling with a visible manual-check error instead of looping silently. */
const unknownSubmission = (provider: { provider: string; external_task_id: string | null; state: string }) => !provider.external_task_id &&
  (["submitting", "unknown"].includes(provider.state) || (provider.state === "submitted" && !RESTART_RECOVERABLE_PROVIDERS.has(provider.provider)));
const nowIso = () => new Date().toISOString();
const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === "object" && !Array.isArray(value));
const isHash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
function verifiedDirectRecovery(requestHash: string, receipt: Record<string, unknown>, proof: Record<string, unknown>): boolean {
  const context = receipt.context;
  const hashes = proof.output_hashes;
  const verification = proof.backend_graph_verification;
  const recorded = receipt.backend_graph_verification;
  if (!isRecord(context) || !isRecord(context.outputs) || !isRecord(context.prompt) || !isRecord(hashes) || !isRecord(verification) || !isRecord(recorded) ||
      proof.kind !== "direct-comfy-owned-terminal" || typeof context.client_id !== "string" || !context.client_id || proof.client_id !== context.client_id ||
      !isHash(requestHash) || proof.request_hash !== requestHash || !isHash(verification.original_prompt_hash) || !isHash(verification.backend_prompt_hash) ||
      recorded.original_prompt_hash !== verification.original_prompt_hash || recorded.backend_prompt_hash !== verification.backend_prompt_hash ||
      !Array.isArray(verification.verified_rewrite_nodes) || !Array.isArray(recorded.verified_rewrite_nodes)) return false;
  const ports = Object.keys(context.outputs).sort();
  if (!ports.length || JSON.stringify(ports) !== JSON.stringify(Object.keys(hashes).sort()) || Object.values(hashes).some((hash) => !isHash(hash)) ||
      Object.values(context.outputs).some((binding) => !isRecord(binding) || typeof binding.node_id !== "string" || !binding.node_id)) return false;
  const rewritten = verification.verified_rewrite_nodes;
  const prompt = context.prompt;
  if (rewritten.some((nodeId) => typeof nodeId !== "string" || !nodeId || !isRecord(prompt[nodeId]) || prompt[nodeId].class_type !== "SaveImage") ||
      new Set(rewritten).size !== rewritten.length || JSON.stringify(rewritten) !== JSON.stringify(recorded.verified_rewrite_nodes)) return false;
  // Without a verified restricted rewrite, the two exact graph digests must agree.
  return rewritten.length > 0 || verification.original_prompt_hash === verification.backend_prompt_hash;
}
// Replay compares the submitted command, never the current mutable graph.
const normalizedOptions = (options: GraphJobOptions): GraphJobOptions => ({
  ...(options.confirm_publish ? { confirm_publish: true } : {}),
  ...(options.retry_distribution_run_id ? { retry_distribution_run_id: options.retry_distribution_run_id } : {}),
  ...(options.retry_platforms?.length ? { retry_platforms: [...new Set(options.retry_platforms)].sort() } : {}),
  ...(options.randomize_seed ? { randomize_seed: true } : {}),
  ...(options.skill_source !== undefined ? { skill_source: SkillExecutionSource.parse(options.skill_source) } : {}),
});

/** A provider diagnostic as it may leave the Runtime: the RunningHub client's capture rules (URLs, long hex digests) plus credential
 * patterns; a traceback is cut off, control characters collapse, and the text is bounded. Anything but a non-empty string is null. */
function safeDiagnostic(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const text = value.split(/Traceback \(most recent call last\)/u)[0]!
    .replace(/\b(?:https?|wss?):\/\/\S+/giu, "[url]")
    .replace(/\bBearer\s+\S+/giu, "[redacted]")
    .replace(/\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|authorization|client[_-]?id)\b["']?\s*[:=]\s*\S+/giu, "[redacted]")
    .replace(/\beyJ[A-Za-z0-9_.-]{20,}/gu, "[redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/gu, "[redacted]")
    .replace(/\b[a-fA-F0-9]{32,}\b/gu, "[redacted]")
    .replace(/[\u0000-\u001f\u007f]+/gu, " ").replace(/\s{2,}/gu, " ").trim();
  if (!text) return null;
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * The failure a provider reported, from the saved receipt only (no cloud query): RunningHub receipts keep provider_code/provider_message/
 * provider_failure at the top level. Only those fields are read, never traceback, current_inputs or anything else. Success codes, other providers
 * (including the deleted normal YuE2 route's `terminal` records) and unusable records give undefined.
 */
function providerFailure(provider: string | undefined, receipt: Record<string, unknown>): GraphJobProviderFailure | undefined {
  const saved = provider === "runninghub" ? { source: "provider_failure" as const, code: receipt.provider_code, message: receipt.provider_message, failure: receipt.provider_failure }
    : null;
  if (!saved) return undefined;
  const code = typeof saved.code === "number" && Number.isSafeInteger(saved.code) ? saved.code : null;
  if (code === 0 || code === 200) return undefined;
  const detail = isRecord(saved.failure) ? saved.failure : {};
  const rawNode = typeof detail.node_id === "number" && Number.isSafeInteger(detail.node_id) ? String(detail.node_id) : typeof detail.node_id === "string" ? detail.node_id.replace(/^#/u, "") : "";
  const safeNode = safeDiagnostic(rawNode, 64);
  const summary = { source: saved.source, provider_code: code, provider_message: safeDiagnostic(saved.message, 200),
    node_id: safeNode && /^[A-Za-z0-9_:.-]{1,64}$/u.test(safeNode) ? safeNode : null, node_name: safeDiagnostic(detail.node_name, 200),
    exception_type: safeDiagnostic(detail.exception_type, 200), exception_message: safeDiagnostic(detail.exception_message, 1000) };
  if (Object.entries(summary).every(([key, value]) => key === "source" || value === null)) return undefined;
  const checked = GraphJobProviderFailure.safeParse(summary);
  return checked.success ? checked.data : undefined;
}

/** Durable graph-node queue. The graph run and any provider WorkItem retain their own receipts. */
export class GraphJobService {
  private admissionHook: ((job: GraphJobView) => Promise<void>) | null = null;
  /** Additional admission for managed callers, preserving ordinary graph jobs. */
  setAdmissionHook(hook: (job: GraphJobView) => Promise<void>): void { this.admissionHook = hook; }
  private running = false;
  private wake: () => void = () => {};
  private reconcileTimer: ReturnType<typeof setInterval> | null = null;
  private readonly activeJobs = new Set<string>();
  private readonly activeRecovery = new Set<string>();
  private readonly activeCancellation = new Set<string>();
  private generation = 0;
  private readonly providerReceipts: ProviderTaskReceipts;
  private readonly cloudBackoff = new Map<string, number>();

  constructor(private readonly store: Store, private readonly executor: GraphNodeExecutor, private readonly runtime: RuntimeService) {
    this.providerReceipts = new ProviderTaskReceipts(store);
    for (const row of store.db.prepare("SELECT json_extract(payload_json,'$.region') region,MAX(json_extract(payload_json,'$.retry_at_ms')) retry_at FROM graph_job_events WHERE type='queue_deferred' GROUP BY region").all()) {
      if (typeof row.region === 'string' && typeof row.retry_at === 'number' && row.retry_at > Date.now()) this.cloudBackoff.set(row.region, row.retry_at);
    }
    setRestartPlanner(store, (job) => this.restartPlan(job));
  }

  private row(id: string): JobRow {
    const row = this.store.db.prepare("SELECT * FROM graph_jobs WHERE job_id=?").get(id) as JobRow | undefined;
    if (!row) throw new PlatformError("TASK_NOT_FOUND", "图任务不存在", "使用提交接口返回的 job_id。", 404);
    return row;
  }

  private verifySkill(row: JobRow): void {
    const options = JSON.parse(row.options_json);
    const receipt = readSkillReceipt(this.store, { kind: "graph_job", id: row.job_id, project_id: row.project_id, operation_id: "graph.job-submit",
      request_sha256: row.request_hash, execution_sha256: snapshotHash(JSON.parse(row.snapshot_json)) }, options.skill_source);
    if (receipt && createHash("sha256").update(JSON.stringify({ projectId: row.project_id, nodeId: row.node_id, options })).digest("hex") !== row.request_hash) {
      throw new PlatformError("GRAPH_CONFLICT", "Skill任务的原节点或运行选项与请求摘要不一致", "保留原任务来源，不覆盖请求或补签冻结事件。", 409);
    }
  }

  private view(row: JobRow): GraphJobView {
    return { job_id: row.job_id, project_id: row.project_id, node_id: row.node_id, status: row.status,
      run_ids: JSON.parse(row.run_ids_json) as string[], outputs: JSON.parse(row.outputs_json) as Record<string, string>,
      error: row.error_json ? JSON.parse(row.error_json) as GraphJobView["error"] : null,
      created_at: row.created_at, updated_at: row.updated_at, finished_at: row.finished_at };
  }

  private event(id: string, type: string, payload: Record<string, unknown>, at = nowIso()): void {
    const next = this.store.db.prepare("SELECT COALESCE(MAX(seq),0)+1 AS seq FROM graph_job_events WHERE job_id=?").get(id) as { seq: number };
    this.store.db.prepare("INSERT INTO graph_job_events (job_id,seq,type,payload_json,at) VALUES (?,?,?,?,?)")
      .run(id, next.seq, type, JSON.stringify(payload), at);
    if (this.observers.size) queueMicrotask(() => {
      try {
        // The transaction has settled by this boundary; rolled-back events must not be advertised.
        if (!this.store.db.prepare('SELECT 1 FROM graph_job_events WHERE job_id=? AND seq=? AND at=?').get(id, next.seq, at)) return;
        const job = this.get(id);
        for (const observer of this.observers) try { observer(job); } catch { /* UI observation never changes execution. */ }
      } catch { /* Server shutdown can close the store before this microtask. */ }
    });
  }
  private readonly observers = new Set<(job: GraphJobView) => void>();
  subscribe(observer: (job: GraphJobView) => void): () => void {
    this.observers.add(observer); return () => { this.observers.delete(observer); };
  }

  cloudQueueLoad(): Map<string, number> {
    const load = new Map<string, number>();
    for (const row of this.store.db.prepare("SELECT project_id,node_id FROM graph_jobs WHERE status IN ('queued','running','reconciling')").all()) {
      try {
        const region = this.executor.runningHubQueueRegion(String(row.project_id), String(row.node_id));
        if (region) load.set(region, (load.get(region) ?? 0) + 1);
      } catch { /* Invalid old nodes are diagnosed by their own job. */ }
    }
    return load;
  }

  async submit(projectId: string, nodeId: string, idempotencyKey: string, options: GraphJobOptions = {}, originPlan?: { plan_id: string; stage_id: string }): Promise<GraphJobView> {
    if (typeof idempotencyKey !== "string" || !idempotencyKey.trim() || idempotencyKey.length > 200) throw new PlatformError("VALIDATION_FAILED", "幂等键须为 1–200 字符", "为每次新的运行使用唯一键。", 400);
    options = normalizedOptions(options);
    const created = this.store.transaction(() => {
      const inherited = originPlan ? planSkillOrigin(this.store, originPlan.plan_id, originPlan.stage_id, projectId, nodeId, idempotencyKey) : undefined;
      if (inherited) {
        if (options.skill_source && snapshotHash(options.skill_source) !== snapshotHash(inherited.source)) throw new PlatformError("GRAPH_CONFLICT", "子任务不能替换原计划Skill来源", "保留原冻结来源。", 409);
        options = normalizedOptions({ ...options, skill_source: inherited.source });
      }
      const existing = this.store.db.prepare("SELECT * FROM graph_jobs WHERE project_id=? AND idempotency_key=?")
        .get(projectId, idempotencyKey) as JobRow | undefined;
      if (existing) {
        if (existing.node_id !== nodeId || JSON.stringify(normalizedOptions(JSON.parse(existing.options_json))) !== JSON.stringify(options)) {
          throw new PlatformError("IDEMPOTENCY_CONFLICT", "幂等键已用于不同的节点或运行选项", "新的运行请使用新的幂等键。", 409);
        }
        return { row: existing, inserted: false };
      }
      // A replayed key above still returns its job; only a NEW job is refused while the Runtime drains.
      assertRuntimeAcceptingNewWork(this.store, "图任务");
      this.runtime.assertProjectWritable(projectId);
      // Song production (spec section 1): a NEW render of a native song needs the latest creative freeze and a round with room - independent of the paid gate's mode.
      new SongProductionService(this.runtime).assertSubmitAllowed(projectId, nodeId);
      const snapshot = this.executor.snapshotRunInput(projectId, nodeId);
      const skill = inherited ?? (options.skill_source ? captureSkillOrigin(this.store, options.skill_source, "graph.job-submit") : undefined);
      // Paid gate: a NEW paid job needs a stored authorization (enforce refuses with 409 PAID_*; audit only records the would-deny as a job event).
      const gate = paidGateFor(this.store);
      if (!gate && isZeroPaidMode()) {
        const graphNode = new GraphService(this.store).getGraph(projectId).nodes.find(entry => entry.id === nodeId);
        if (graphNode) {
          const info = classifyPaidNode(graphNode as unknown as { id?: string; kind: string; params: Record<string, unknown> }, nodeId);
          if (info.paid && !info.zero_paid_verified) {
            assertZeroPaidAllowed("cloud_task_submit", `GraphJobService.submit(${nodeId})`);
          }
        }
      }
      const paid = gate?.assertJobSubmittable(projectId, nodeId, idempotencyKey);
      const requestHash = createHash("sha256").update(JSON.stringify({ projectId, nodeId, options })).digest("hex");
      const id = `job_${randomUUID()}`;
      const at = nowIso();
      this.store.db.prepare(`INSERT INTO graph_jobs
        (job_id,project_id,node_id,idempotency_key,request_hash,snapshot_json,options_json,status,priority,run_ids_json,outputs_json,error_json,created_at,updated_at,finished_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(id, projectId, nodeId, idempotencyKey, requestHash, JSON.stringify(snapshot), JSON.stringify(options),
          "queued", snapshot.foreground_local ? 1 : 0, "[]", "{}", null, at, at, null);
      if (skill) this.event(id, "skill_frozen", skillReceipt({ kind: "graph_job", id, project_id: projectId, operation_id: "graph.job-submit",
        request_sha256: requestHash, execution_sha256: snapshotHash(snapshot) }, skill), at);
      this.event(id, "queued", { graph_revision: snapshot.graph_revision, input_material_ids: snapshot.input_material_ids }, at);
      if (paid?.would_deny) this.event(id, "paid_gate_would_deny", { reason: paid.would_deny, domain: paid.domain, target_key: paid.target_key, detail: paid.detail, mode: "audit" }, at);
      return { row: this.row(id), inserted: true };
    });
    if (created.inserted) {
      if (created.row.priority === 1) {
        const stale = this.store.db.prepare("SELECT job_id FROM graph_jobs WHERE priority=1 AND status IN ('queued','running') AND job_id!=?")
          .all(created.row.job_id) as Array<{ job_id: string }>;
        for (const old of stale) {
          try { await this.cancel(old.job_id, "preempted_by_foreground_run", created.row.job_id); }
          catch (error) {
            // The new command is already durable. Return its receipt even when an
            // interrupted provider task cannot yet be confirmed as canceled.
            this.store.transaction(() => this.event(created.row.job_id, "preemption_deferred", {
              previous_job_id: old.job_id,
              code: error instanceof PlatformError ? error.code : "INTERNAL_ERROR",
            }));
          }
        }
      }
      this.wake();
    }
    return this.get(created.row.job_id);
  }

  snapshotCandidateInputs(projectId: string, nodeId: string) { return this.executor.snapshotRunInput(projectId, nodeId).input_material_ids; }

  get(id: string): GraphJobView { const row = this.row(id); this.verifySkill(row); return this.view(row); }

  /**
   * Read-only: the provider identity of every node run of a job (provider, external task id, request hash, state, site). It is the input a
   * cloud reconcile needs (`graph reconcile-cloud` original_tasks), so nobody has to read the SQLite file by hand. A failure the provider reported is
   * summarized from the saved receipt (redacted, bounded); a missing or malformed one is simply omitted. Writes nothing and queries no provider.
   */
  providerTasks(id: string, includeFailure = false, includeReceiptHash = false, includeSubmissionError = false): GraphJobProviderTasks {
    const job = this.row(id);
    const tasks = (JSON.parse(job.run_ids_json) as string[]).map((runId): GraphJobProviderTask => {
      const run = this.store.db.prepare("SELECT status FROM graph_node_runs WHERE node_run_id=?").get(runId) as { status: string } | undefined;
      const provider = this.store.db.prepare("SELECT provider,external_task_id,request_hash,state,workflow_id,workflow_revision,receipt_json,updated_at FROM graph_provider_tasks WHERE node_run_id=?")
        .get(runId) as { provider: string; external_task_id: string | null; request_hash: string; state: string; workflow_id: string; workflow_revision: number; receipt_json: string; updated_at: string } | undefined;
      let receipt: Record<string, unknown> = {};
      try { const parsed = provider ? JSON.parse(provider.receipt_json) : {}; receipt = isRecord(parsed) ? parsed : {}; } catch { /* unreadable receipt: identity columns still answer */ }
      const site = isRecord(receipt.runninghub_site) && typeof receipt.runninghub_site.region === "string" && typeof receipt.runninghub_site.origin === "string"
        ? { region: receipt.runninghub_site.region, origin: receipt.runninghub_site.origin } : null;
      const submissionError = includeSubmissionError ? safeDiagnostic(receipt.submit_error, 1000) : null;
      let failure: GraphJobProviderFailure | undefined;
      try { if (includeFailure) failure = providerFailure(provider?.provider, receipt); } catch { /* a diagnostic never blocks the identity */ }
      return { node_run_id: runId, run_status: run?.status ?? null, provider: provider?.provider ?? null, external_task_id: provider?.external_task_id ?? null,
        request_hash: provider?.request_hash ?? null, state: provider?.state ?? null, workflow_id: provider?.workflow_id ?? null,
        workflow_revision: provider?.workflow_revision ?? null, updated_at: provider?.updated_at ?? null, site,
        runninghub_workflow_id: typeof receipt.runninghub_workflow_id === "string" ? receipt.runninghub_workflow_id : null, ...(failure ? { failure } : {}), ...(submissionError ? { submission_error: submissionError } : {}),
        ...(includeReceiptHash && provider ? { receipt_sha256: createHash("sha256").update(provider.receipt_json).digest("hex") } : {}) };
    });
    return { schema: "acp-graph-job-provider-tasks-v1", job_id: job.job_id, project_id: job.project_id, node_id: job.node_id, status: job.status, tasks };
  }

  /** Read-only quote of what a job on this node would cost in paid submissions (POST .../paid-quote). */
  paidQuote(projectId: string, nodeId: string, idempotencyKey: string): PaidQuote {
    this.runtime.getProject(projectId);
    const gate = paidGateFor(this.store);
    if (!gate) throw new PlatformError("ADAPTER_UNAVAILABLE", "付费提交闸门未安装", "使用已安装闸门的版本化 Runtime。", 503);
    return gate.quote(projectId, nodeId, idempotencyKey, this.executor.snapshotRunInput(projectId, nodeId));
  }

  /** POST /paid-authorizations: the server recomputes the request digest from the node's current snapshot. */
  createPaidAuthorization(input: CreatePaidAuthorizationInput): PaidAuthorizationResult {
    this.runtime.assertProjectWritable(input.project_id);
    const gate = paidGateFor(this.store);
    if (!gate) throw new PlatformError("ADAPTER_UNAVAILABLE", "付费提交闸门未安装", "使用已安装闸门的版本化 Runtime。", 503);
    assertRuntimeAcceptingNewWork(this.store, "付费授权");
    return gate.authorize(input, this.executor.snapshotRunInput(input.project_id, input.node_id));
  }

  /** Explicitly resume query/download of a timed-out original RunningHub job. */
  async recoverCloudFailedJob(id: string, input: CloudRecoveryInput): Promise<GraphJobView> {
    return this.recoverProviderFailedJob(id, input);
  }

  private async recoverProviderFailedJob(id: string, input: CloudRecoveryInput): Promise<GraphJobView> {
    input = RecoverCloudGraphJobInput.parse(input);
    assertHistoryNotExecuted(this.runtime, "graph_jobs", id);
    const ids = this.store.transaction(() => {
      const job = this.row(id);
      this.verifySkill(job);
      if (job.status !== "failed" || this.activeJobs.has(id) || this.activeRecovery.has(id)) {
        throw new PlatformError("TASK_NOT_RUNNABLE", "只有已结束的原失败生成任务可以对账", "核对原任务编号；不重新提交推理。", 409);
      }
      const runIds = JSON.parse(job.run_ids_json) as string[];
      const snapshot = JSON.parse(job.snapshot_json) as { expected_run_count?: number; graph_revision: number; node_hash: string; input_material_ids: Record<string, string> };
      const current = this.executor.snapshotRunInput(job.project_id, job.node_id);
      // The project revision rises with every graph patch of the project (another candidate, a bound selected version), so it is not compared: the node's own
      // fingerprint and its input ids pin what the original task belongs to.
      if (current.node_hash !== snapshot.node_hash || JSON.stringify(current.input_material_ids) !== JSON.stringify(snapshot.input_material_ids)) {
        throw new PlatformError("GRAPH_CONFLICT", "原云任务的当前图或输入已变化", "保留原结果，不覆盖已修改的节点。", 409);
      }
      const requests = new Map(input.original_tasks.map(entry => [entry.node_run_id, entry]));
      if (!runIds.length || runIds.length !== Number(snapshot.expected_run_count ?? 1) ||
          requests.size !== input.original_tasks.length || requests.size !== runIds.length || runIds.some(runId => !requests.has(runId))) {
        throw new PlatformError("TASK_NOT_RUNNABLE", "原云任务批次和确认编号不完整", "逐项核对原运行，不补造任务或重复提交。", 409);
      }
      for (const runId of runIds) {
        assertHistoryNotExecuted(this.runtime, "graph_node_runs", runId);
        const run = this.store.db.prepare("SELECT * FROM graph_node_runs WHERE node_run_id=?").get(runId) as {
          status: string; project_id: string; node_id: string; graph_revision: number; node_hash: string; inputs_json: string;
        } | undefined;
        const provider = this.store.db.prepare("SELECT * FROM graph_provider_tasks WHERE node_run_id=?").get(runId) as {
          provider: string; state: string; external_task_id: string | null; request_hash: string; receipt_json: string;
        } | undefined;
        const expected = requests.get(runId)!;
        // run.graph_revision is not compared with the frozen snapshot either: a job that waited in the queue across an unrelated patch (execute() accepts that)
        // ran at a later project revision than the one it was submitted at.
        if (!run || !["failed", "succeeded"].includes(run.status) || run.project_id !== job.project_id || run.node_id !== job.node_id ||
            run.node_hash !== snapshot.node_hash ||
            run.inputs_json !== JSON.stringify(snapshot.input_material_ids) || !provider ||
            provider.provider !== "runninghub" ||
            !["submitted", "succeeded"].includes(provider.state) || !provider.external_task_id ||
            expected.external_task_id !== provider.external_task_id || expected.request_hash !== provider.request_hash) {
          throw new PlatformError("TASK_NOT_RUNNABLE", "原云任务编号、快照或回执不一致", "保留原失败记录，不将其他任务结果覆盖当前节点。", 409);
        }
        const receipt = JSON.parse(provider.receipt_json) as Record<string, unknown>;
        const binding = parseRunningHubBinding(receipt.runninghub_site);
        if (binding.region === "legacy" || !/^\d{12,25}$/.test(String(receipt.runninghub_workflow_id ?? ""))) {
          throw new PlatformError("TASK_NOT_RUNNABLE", "原云任务缺少明确站点或工作流绑定", "核对原区域及固定版本；不能换站对账。", 409);
        }
      }
      const at = nowIso();
      // The automatic observation budget (an exhausted one included) measures an outage of the automatic query; a human-requested reconcile starts with a fresh one.
      // Only the budget is removed from the receipt: the task id, state and every other field stay, and no task is created here or by the query that follows.
      let budgetReset = false;
      for (const runId of runIds) budgetReset = this.providerReceipts.clearObservationRecovery(runId) || budgetReset;
      this.store.db.prepare("UPDATE graph_jobs SET status='reconciling',error_json=NULL,updated_at=?,finished_at=NULL WHERE job_id=? AND status='failed'").run(at, id);
      this.event(id, "recovery_requested", { reason: "query_original_cloud_tasks", gpu_resubmitted: false,
        original_tasks: input.original_tasks, prior_error: job.error_json ? JSON.parse(job.error_json) : null, prior_finished_at: job.finished_at,
        ...(budgetReset ? { observation_budget_reset: true } : {}) }, at);
      return runIds;
    });
    this.activeRecovery.add(id);
    try { await this.tryRecover(id, ids); }
    finally { this.activeRecovery.delete(id); }
    return this.get(id);
  }

  /** Internal, explicit correction of a verified original-output false failure. Never resubmit. */
  async recoverFailedJob(id: string, confirmation: { confirmed: true }): Promise<GraphJobView> {
    assertHistoryNotExecuted(this.runtime,"graph_jobs",id);
    const ids = this.store.transaction(() => {
      const job = this.row(id);
      this.verifySkill(job);
      if (confirmation?.confirmed !== true || job.status !== "failed" || this.activeJobs.has(id) || this.activeRecovery.has(id)) {
        throw new PlatformError("TASK_NOT_RUNNABLE", "只有明确确认的原失败任务可以恢复", "先核对原任务及真实产物回执。", 409);
      }
      const runIds = JSON.parse(job.run_ids_json) as string[];
      const expected = Number((JSON.parse(job.snapshot_json) as { expected_run_count?: number }).expected_run_count ?? 1);
      if (!runIds.length || runIds.length !== expected) throw new PlatformError("TASK_NOT_RUNNABLE", "原任务批次不完整，不能自动恢复", "核对已有产物，不要重复提交推理。", 409);
      for (const runId of runIds) {
        const run = this.store.db.prepare("SELECT status,project_id,node_id FROM graph_node_runs WHERE node_run_id=?").get(runId) as { status: string; project_id: string; node_id: string } | undefined;
        const provider = this.store.db.prepare("SELECT provider,state,external_task_id,receipt_json,request_hash FROM graph_provider_tasks WHERE node_run_id=?").get(runId) as { provider: string; state: string; external_task_id: string | null; receipt_json: string; request_hash: string } | undefined;
        const receipt = provider ? JSON.parse(provider.receipt_json) as Record<string, unknown> : {};
        const proof = receipt.verified_recovery as Record<string, unknown> | undefined;
        const verifiedStylist = provider?.provider === "comfy-cli.stylist" && proof && Array.isArray(proof.verified_prompt_ids) && proof.verified_prompt_ids.length === 4 &&
          proof.verified_prompt_ids.every((promptId) => typeof promptId === "string" && promptId) && new Set(proof.verified_prompt_ids).size === 4 &&
          Array.isArray(proof.verified_output_hashes) && proof.verified_output_hashes.length === 4 && proof.verified_output_hashes.every(isHash);
        const verifiedDirect = provider?.provider === "comfyui.direct" && proof && verifiedDirectRecovery(provider.request_hash, receipt, proof);
        if (!run || run.status !== "failed" || run.project_id !== job.project_id || run.node_id !== job.node_id ||
            !provider || provider.state !== "succeeded" || !provider.external_task_id ||
            !proof || proof.task_id !== provider.external_task_id || proof.gpu_resubmitted !== false ||
            (!verifiedStylist && !verifiedDirect)) {
          throw new PlatformError("TASK_NOT_RUNNABLE", "原失败运行缺少已验证的完整产物回执", "核对原任务归属、完整具名产物及文件哈希后恢复。", 409);
        }
      }
      const at = nowIso();
      this.store.db.prepare("UPDATE graph_jobs SET status='reconciling',error_json=NULL,updated_at=?,finished_at=NULL WHERE job_id=? AND status='failed'").run(at, id);
      this.event(id, "recovery_requested", { reason: "verified_original_outputs", run_ids: runIds, prior_error: job.error_json ? JSON.parse(job.error_json) : null, prior_finished_at: job.finished_at }, at);
      return runIds;
    });
    this.activeRecovery.add(id);
    try { await this.tryRecover(id, ids); }
    finally { this.activeRecovery.delete(id); }
    return this.get(id);
  }

  listProject(projectId: string, nodeId?: string): GraphJobView[] {
    this.runtime.getProject(projectId);
    return (this.store.db.prepare("SELECT * FROM graph_jobs WHERE project_id=? AND (? IS NULL OR node_id=?) ORDER BY created_at DESC LIMIT 100")
      .all(projectId,nodeId??null,nodeId??null) as JobRow[]).map((row) => this.view(row));
  }

  findSubmission(projectId: string, idempotencyKey: string): GraphJobView | null {
    this.runtime.getProject(projectId);
    const row = this.store.db.prepare("SELECT * FROM graph_jobs WHERE project_id=? AND idempotency_key=?").get(projectId, idempotencyKey) as JobRow | undefined;
    return row ? this.view(row) : null;
  }

  events(id: string, since = 0): GraphJobEvent[] {
    this.row(id);
    if (!Number.isSafeInteger(since) || since < 0) throw new PlatformError("VALIDATION_FAILED", "since 须为非负整数", "传入上次事件序号。", 400);
    return (this.store.db.prepare("SELECT * FROM graph_job_events WHERE job_id=? AND seq>? ORDER BY seq")
      .all(id, since) as Array<{ job_id: string; seq: number; type: string; payload_json: string; at: string }> )
      .map((row) => ({ job_id: row.job_id, seq: row.seq, type: row.type, payload: JSON.parse(row.payload_json), at: row.at }));
  }

  async cancel(id: string, reason = "requested", preemptedBy?: string): Promise<GraphJobView> {
    const initial = this.row(id);
    if (terminal.has(initial.status)) return this.view(initial);
    const runIds = JSON.parse(initial.run_ids_json) as string[];
    // Only the deleted normal YuE2 route could stop a reconciling (timed-out) Task; every other reconciling Job is observed to its end.
    if (initial.status === "reconciling") throw new PlatformError("TASK_NOT_RUNNABLE", "对账中的任务不能取消", "保留原Job/Task并观察到终态；未知ACK、其他provider和历史执行不可取消。", 409);
    for (const runId of runIds) {
      const workitem = this.store.getWorkItemByIdempotency(`graph_${runId}`);
      const provider = this.providerTask(runId);
      if ((workitem && ["unknown", "reconciling"].includes(workitem.status)) ||
          (provider && ["submitting", "unknown"].includes(provider.state) && !provider.external_task_id)) {
        throw new PlatformError("TASK_NOT_RUNNABLE", "外部任务正在对账，暂不能确认取消", "核对原任务凭据后再取消。", 409);
      }
    }
    if (runIds.length) {
      if (this.activeCancellation.has(id)) return this.get(id);
      this.activeCancellation.add(id);
      try {
        this.store.transaction(() => {
          const at = nowIso();
          this.store.db.prepare("UPDATE graph_jobs SET status='reconciling',updated_at=? WHERE job_id=? AND status='running'").run(at, id);
          this.event(id, "cancel_requested", { reason }, at);
        });
      } catch (error) { this.activeCancellation.delete(id); throw error; }
      try { await this.executor.cancelJobRuns(id); }
      catch (error) {
        this.store.transaction(() => {
          const at = nowIso();
          this.store.db.prepare("UPDATE graph_jobs SET error_json=?,updated_at=? WHERE job_id=? AND status='reconciling'")
            .run(JSON.stringify({ code: "ADAPTER_UNAVAILABLE", message: "后端尚未确认取消，保留原任务继续对账", fix: "核对原任务状态，不要重复提交。" }), at, id);
          this.event(id, "cancel_deferred", { code: error instanceof PlatformError ? error.code : "INTERNAL_ERROR" }, at);
        });
        return this.get(id);
      } finally { this.activeCancellation.delete(id); }
      const expectedCount = Number((JSON.parse(initial.snapshot_json) as { expected_run_count?: number }).expected_run_count ?? 1);
      if (runIds.length >= expectedCount && runIds.every((runId) =>
        (this.store.db.prepare("SELECT status FROM graph_node_runs WHERE node_run_id=?").get(runId) as { status: string } | undefined)?.status === "succeeded")) {
        // Completion can win the race while a remote cancel acknowledgment is
        // in flight. Preserve its committed receipt instead of inventing cancel.
        this.reconcileOne(id);
        return this.get(id);
      }
    }
    this.store.transaction(() => {
      const job = this.row(id);
      if (terminal.has(job.status)) return false;
      const at = nowIso();
      this.store.db.prepare("UPDATE graph_jobs SET status='canceled',error_json=?,updated_at=?,finished_at=? WHERE job_id=?")
        .run(JSON.stringify({ code: "TASK_NOT_RUNNABLE", message: "用户取消图任务" }), at, at, id);
      this.event(id, "canceled", { reason, ...(preemptedBy ? { preempted_by: preemptedBy } : {}) }, at);
      return true;
    });
    this.wake();
    return this.get(id);
  }

  private providerTask(runId: string): { provider: string; external_task_id: string | null; state: string } | undefined {
    if (!this.store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='graph_provider_tasks'").get()) return undefined;
    return this.store.db.prepare("SELECT provider,external_task_id,state FROM graph_provider_tasks WHERE node_run_id=?")
      .get(runId) as { provider: string; external_task_id: string | null; state: string } | undefined;
  }

  /** Only a complete provider rejection with no task identity is safe to queue again. */
  private requeueCloudRefusal(job: JobRow, ids: string[]): boolean {
    if (job.status !== 'running' || ids.length !== 1 || JSON.parse(job.snapshot_json).expected_run_count > 1) return false;
    const receipt = this.providerReceipts.get(ids[0]!);
    if (!receipt || receipt.provider !== 'runninghub' || receipt.state !== 'failed' || receipt.external_task_id) return false;
    const details = JSON.parse(receipt.receipt_json), evidence = details.admission_rejected;
    if (details.provider_task_created !== false || details.automatic_resubmit_allowed !== true || !evidence || evidence.code !== 421 ||
      evidence.message !== 'TASK_QUEUE_MAXED' || evidence.no_task_identity !== true || !Number.isInteger(evidence.http_status) || evidence.http_status < 200 || evidence.http_status >= 300 ||
      !isHash(evidence.response_sha256) || !Number.isInteger(evidence.response_bytes) || evidence.response_bytes <= 0) return false;
    const region = this.executor.runningHubQueueRegion(job.project_id, job.node_id);
    if (!region) return false;
    const retryAt = Date.now() + 5000;
    const queued = this.store.transaction(() => {
      const at = nowIso();
      const changed = this.store.db.prepare("UPDATE graph_jobs SET status='queued',run_ids_json='[]',error_json=NULL,updated_at=?,finished_at=NULL WHERE job_id=? AND status='running'").run(at, job.job_id).changes;
      if (!changed) return false;
      this.event(job.job_id, 'queue_deferred', { region, retry_at_ms: retryAt, rejected_node_run_ids: ids, provider_task_created: false }, at);
      this.event(job.job_id, 'queued', { reason: 'cloud_capacity', region, retry_at_ms: retryAt }, at);
      return true;
    });
    if (queued) this.cloudBackoff.set(region, retryAt);
    return queued;
  }

  /**
   * A running job whose only work was a local, free node (local post-production, FFmpeg assembly, CPU transcription) and which a restart cut off is queued
   * again on the same job, once: nothing was handed to a provider, so repeating it costs nothing. The same holds for a RunningHub cloud node cut before
   * its provider receipt existed (the create was never sent). The second cut, a model node, a SOP job, or anything that already reached a provider or
   * WorkItem keeps the old reconcile. Records one `restart_requeue` event.
   */
  /**
   * What a restart would do to this running job. "requeue": nothing was ordered yet (no run, or no run holds a provider receipt or WorkItem, on a node
   * that only works locally or orders only through a receipt-first RunningHub create), so the job is queued again once, for free. "recover": one cloud
   * run holds its external task id, and the startup reconcile collects the result from that id without a new create. Anything else is "blocked": a
   * restart would fail it or leave it for a manual check, so /runtime/maintenance reports it and the restart waits for it to finish.
   * Shared by restart_safe and the startup requeue so the two can never disagree.
   */
  restartPlan(job: Pick<JobRow, "job_id" | "project_id" | "node_id" | "idempotency_key" | "run_ids_json" | "snapshot_json">):
    { plan: "requeue" | "recover" } | { plan: "blocked"; reason: string } {
    const blocked = (reason: string) => ({ plan: "blocked" as const, reason });
    if (job.idempotency_key.startsWith("sop:")) return blocked("SOP 阶段任务：重启后不会自动接着跑");
    const ids = JSON.parse(job.run_ids_json) as string[];
    if (!ids.length) return { plan: "requeue" };
    if (ids.some((runId) => this.store.getWorkItemByIdempotency(`graph_${runId}`))) return blocked("经旧生成通道提交的任务：重启后只能人工核对");
    const receipts = ids.map((runId) => this.providerTask(runId));
    if (receipts.every((receipt) => !receipt)) {
      if (this.store.db.prepare("SELECT 1 FROM graph_job_events WHERE job_id=? AND type='restart_requeue' LIMIT 1").get(job.job_id))
        return blocked("已因重启重排过一次，再被打断会失败");
      if (this.executor.isRestartRepeatable(job.project_id, job.node_id) || this.executor.isRunningHubCloudNode(job.project_id, job.node_id)) return { plan: "requeue" };
      return blocked("模型、智能体或旧生成通道的任务进行中：重启后不会自动接着跑");
    }
    let expected = 1;
    try { expected = Number((JSON.parse(job.snapshot_json) as { expected_run_count?: number }).expected_run_count ?? 1); } catch { /* old snapshot: one run */ }
    if (expected > 1) return blocked("多项批量任务进行中：重启会中断剩余项");
    const receipt = receipts.length === 1 ? receipts[0] : undefined;
    // recover() rebuilds the inputs by workflow port names, so only a RunningHub workflow node can be collected after a restart; a material node that orders
    // through the cloud runner (a native high-res edit) would have its task failed by that rebuild.
    if (receipt && RESTART_RECOVERABLE_PROVIDERS.has(receipt.provider) && receipt.external_task_id && ["submitted", "succeeded"].includes(receipt.state)) {
      return this.executor.isRunningHubCloudNode(job.project_id, job.node_id) ? { plan: "recover" } : blocked("云端任务不属于可在重启后接回的工作流节点：重启会让它失败");
    }
    if (receipt && !receipt.external_task_id) return blocked("云端任务正在提交，还没拿到任务编号");
    return blocked("任务状态无法在重启后自动接回");
  }

  private requeueInterruptedLocalJob(job: JobRow, runIds: string[]): boolean {
    if (job.status !== "running") return false;
    const last = this.store.db.prepare("SELECT status,error_json FROM graph_node_runs WHERE node_run_id=?").get(runIds.at(-1)!) as { status: string; error_json: string | null } | undefined;
    let interrupted = false;
    try { interrupted = last?.status === "failed" && JSON.parse(last.error_json ?? "null")?.message === RUN_INTERRUPTED_BY_RESTART.message; } catch { /* unreadable error: not a restart cut */ }
    if (!interrupted) return false;
    // A RunningHub node with no provider receipt was cut before its create: the receipt is written before the create is sent, so nothing was ordered.
    if (this.restartPlan(job).plan !== "requeue") return false;
    // The cut run stays in graph_node_runs (failed) and in this event; the job's own run list starts empty, so a second cut is judged on its own run.
    return this.store.transaction(() => {
      const at = nowIso();
      const changed = this.store.db.prepare("UPDATE graph_jobs SET status='queued',run_ids_json='[]',updated_at=? WHERE job_id=? AND status='running'").run(at, job.job_id).changes;
      if (changed) this.event(job.job_id, "restart_requeue", { reason: "local_node_interrupted_by_restart", node_id: job.node_id, interrupted_node_run_ids: runIds, attempt: 1 }, at);
      return changed === 1;
    });
  }

  /** Run after graph/WorkItem startup reconciliation. No provider is resubmitted blindly. */
  reconcileStartup(): { requeued: number; reconciling: number; finished: number } {
    const jobs = this.store.db.prepare("SELECT * FROM graph_jobs WHERE status IN ('running','reconciling') ORDER BY created_at")
      .all() as JobRow[];
    let requeued = 0; let reconciling = 0; let finished = 0;
    for (const job of jobs) {
      if (this.activeJobs.has(job.job_id)) continue;
      try { this.verifySkill(job); }
      catch (error) {
        const diagnostic = error instanceof PlatformError ? error.toEnvelope() : { code: "GRAPH_CONFLICT", message: "Skill冻结记录无效，原任务未恢复", fix: "核对原冻结事件，不补签新来源。" };
        this.store.transaction(() => {
          const at = nowIso();
          this.store.db.prepare("UPDATE graph_jobs SET error_json=?,updated_at=? WHERE job_id=?").run(JSON.stringify(diagnostic), at, job.job_id);
          this.event(job.job_id, "skill_provenance_rejected", diagnostic, at);
        });
        continue;
      }
      const ids = JSON.parse(job.run_ids_json) as string[];
      if (!ids.length) {
        const at = nowIso();
        this.store.transaction(() => {
          const changed = this.store.db.prepare("UPDATE graph_jobs SET status='queued',updated_at=? WHERE job_id=? AND status IN ('running','reconciling')").run(at, job.job_id).changes;
          if (changed) this.event(job.job_id, "queued", { reason: "restart_before_provider_submit" }, at);
        });
        requeued++;
        continue;
      }
      if (this.requeueCloudRefusal(job, ids) || this.requeueInterruptedLocalJob(job, ids)) { requeued++; continue; }
      const outcome = this.reconcileOne(job.job_id);
      if (outcome === "reconciling") reconciling++; else if (outcome) finished++;
    }
    return { requeued, reconciling, finished };
  }

  /** Return the new state if a persisted provider/graph result settled. */
  reconcileOne(id: string): JobStatus | null {
    const job = this.row(id);
    this.verifySkill(job);
    if (terminal.has(job.status) || this.activeCancellation.has(id)) return null;
    const ids = JSON.parse(job.run_ids_json) as string[];
    if (!ids.length) return null;
    const runs = ids.map((runId) => this.store.db.prepare("SELECT status,outputs_json,error_json FROM graph_node_runs WHERE node_run_id=?")
      .get(runId) as { status: string; outputs_json: string; error_json: string | null } | undefined);
    if (runs.every((run) => run?.status === "succeeded")) {
      const expectedCount = Number((JSON.parse(job.snapshot_json) as { expected_run_count?: number }).expected_run_count ?? 1);
      if (ids.length < expectedCount) {
        this.finish(id, "failed", JSON.parse(runs.at(-1)!.outputs_json) as Record<string, string>,
          { code: "BATCH_INTERRUPTED", message: `批次中断，仅完成 ${ids.length}/${expectedCount} 项，未自动重提剩余任务`, fix: "核对已有输出后以新幂等键运行剩余数量。" },
          { source: "partial_batch", completed: ids.length, expected: expectedCount });
        return "failed";
      }
      this.finish(id, "succeeded", JSON.parse(runs.at(-1)!.outputs_json) as Record<string, string>, null, { source: "graph_reconciled" });
      return "succeeded";
    }
    if (runs.some((run) => run?.status === "canceled")) {
      this.finish(id, "canceled", {}, { code: "TASK_NOT_RUNNABLE", message: "图运行已取消" }, { source: "graph_reconciled" });
      return "canceled";
    }
    const workitems = ids.map((runId) => this.store.getWorkItemByIdempotency(`graph_${runId}`));
    const providers = ids.map((runId) => this.providerTask(runId));
    if (workitems.some((workitem) => workitem?.status === "canceled") || providers.some((provider) => provider?.state === "canceled")) {
      this.finish(id, "canceled", {}, { code: "TASK_NOT_RUNNABLE", message: "外部任务已取消" }, { source: "provider_reconciled" });
      return "canceled";
    }
    const providerPending = workitems.some((workitem, index) => runs[index]?.status !== "succeeded" &&
      workitem && ["queued", "running", "unknown", "reconciling", "inspecting", "succeeded"].includes(workitem.status)) ||
      providers.some((provider, index) => runs[index]?.status !== "succeeded" && provider && ["submitting", "submitted", "succeeded", "unknown"].includes(provider.state));
    if (providerPending) {
      if (job.status !== "reconciling") {
        const at = nowIso();
        this.store.transaction(() => {
          const changed = this.store.db.prepare("UPDATE graph_jobs SET status='reconciling',updated_at=? WHERE job_id=? AND status='running'").run(at, id).changes;
          if (changed) this.event(id, "reconciling", { reason: "provider_result_pending" }, at);
        });
      }
      if (providers.some((provider) => provider && unknownSubmission(provider))) {
        this.store.db.prepare("UPDATE graph_jobs SET error_json=? WHERE job_id=? AND status='reconciling'")
          .run(JSON.stringify({ code: "PROVIDER_SUBMISSION_UNKNOWN", message: "外部提交未取得任务编号，需人工核对，未自动重新提交", fix: "核对后端任务与扣费记录。" }), id);
      }
      return "reconciling";
    }
    const runError = runs.find((run) => run?.status === "failed" && run.error_json)?.error_json;
    this.finish(id, "failed", {}, runError ? JSON.parse(runError) as GraphJobView["error"] :
      { code: "ADAPTER_UNAVAILABLE", message: "Runtime 中断后，此图运行没有可安全恢复的外部任务", fix: "核对运行历史后使用新幂等键重试。" }, { source: "startup_reconcile" });
    return "failed";
  }

  private finish(id: string, status: "succeeded" | "failed" | "canceled", outputs: Record<string, string>, error: GraphJobView["error"], payload: Record<string, unknown> = {}): void {
    this.store.transaction(() => {
      const current = this.row(id);
      if (terminal.has(current.status)) return;
      const at = nowIso();
      this.store.db.prepare("UPDATE graph_jobs SET status=?,outputs_json=?,error_json=?,updated_at=?,finished_at=? WHERE job_id=?")
        .run(status, JSON.stringify(outputs), error ? JSON.stringify(error) : null, at, at, id);
      this.event(id, status, payload, at);
    });
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const generation = ++this.generation;
    const recovered = this.reconcileStartup();
    if (recovered.requeued || recovered.reconciling || recovered.finished) console.log(`[graph-jobs] startup recovery: ${recovered.requeued} requeued, ${recovered.reconciling} reconciling, ${recovered.finished} settled`);
    this.reconcileTimer = setInterval(() => {
      const jobs = this.store.db.prepare("SELECT job_id,run_ids_json FROM graph_jobs WHERE status='reconciling'").all() as Array<{ job_id: string; run_ids_json: string }>;
      for (const job of jobs) {
        if (this.activeRecovery.has(job.job_id) || this.activeCancellation.has(job.job_id)) continue;
        this.activeRecovery.add(job.job_id);
        void this.tryRecover(job.job_id, JSON.parse(job.run_ids_json) as string[])
          .catch((error) => console.error("[graph-jobs] reconciliation failed", { job_id: job.job_id, error_name: error instanceof Error ? error.name : typeof error }))
          .finally(() => this.activeRecovery.delete(job.job_id));
      }
    }, 5000);
    this.reconcileTimer.unref?.();
    void this.loop(generation);
  }

  stop(): void {
    this.running = false;
    this.generation++;
    if (this.reconcileTimer) clearInterval(this.reconcileTimer);
    this.reconcileTimer = null;
    this.wake();
  }

  private async tryRecover(id: string, ids: string[]): Promise<void> {
    const original = this.row(id); this.verifySkill(original);
    if (this.activeCancellation.has(id) || terminal.has(original.status)) return;
    let unrecoverablePaidResult = false;
    for (const runId of ids) {
      const existingRun = this.store.db.prepare("SELECT status FROM graph_node_runs WHERE node_run_id=?").get(runId) as { status: string } | undefined;
      if (existingRun?.status === "succeeded") continue;
      const provider = this.providerTask(runId);
      if (provider && unknownSubmission(provider)) {
        this.store.transaction(() => this.store.db.prepare("UPDATE graph_jobs SET error_json=? WHERE job_id=? AND status='reconciling'")
          .run(JSON.stringify({ code: "PROVIDER_SUBMISSION_UNKNOWN", message: "外部提交未取得任务编号，需人工核对，未自动重新提交", fix: "核对后端任务与扣费记录。" }), id));
        continue;
      }
      if (provider?.external_task_id && ["submitting", "submitted", "succeeded", "unknown"].includes(provider.state)) {
        try { await this.executor.resumeRecoveredProviderRun(runId); }
        catch (error) {
          if (error instanceof PlatformError && ["GRAPH_CONFLICT", "TASK_NOT_RUNNABLE"].includes(error.code)) {
            this.finish(id, "failed", {}, error.toEnvelope(), { source: "provider_snapshot_mismatch" });
            return;
          }
          // The automatic observation budget ran out: stop querying, keep the original task (nothing was resubmitted) and leave a visible, manually reconcilable
          // failure instead of a job that stays reconciling with no error and no exit. `acp graph reconcile-cloud` queries the task again with a fresh budget.
          if (error instanceof PlatformError && error.code === "PROVIDER_OBSERVATION_EXHAUSTED") {
            this.finish(id, "failed", {}, error.toEnvelope(), { source: "provider_observation_exhausted", node_run_id: runId, external_task_id: provider.external_task_id, gpu_resubmitted: false });
            return;
          }
          console.error("[graph-jobs] provider query deferred", { job_id: id, error_name: error instanceof Error ? error.name : typeof error });
        }
      }
      const workitem = this.store.getWorkItemByIdempotency(`graph_${runId}`);
      if (workitem?.status === "succeeded") {
        try {
          const run = this.store.db.prepare("SELECT status FROM graph_node_runs WHERE node_run_id=?").get(runId) as { status: string } | undefined;
          if (run?.status !== "succeeded" && !this.executor.isRunActive(runId) && !(await this.executor.resumeRecoveredWorkItem(workitem.workitem_id))) {
            const settled = this.store.db.prepare("SELECT status FROM graph_node_runs WHERE node_run_id=?").get(runId) as { status: string } | undefined;
            if (settled?.status !== "succeeded" && !this.executor.isRunActive(runId)) unrecoverablePaidResult = true;
          }
        }
        catch (error) { console.error("[graph-jobs] paid result resume deferred", { job_id: id, error_name: error instanceof Error ? error.name : typeof error }); }
      }
    }
    if (unrecoverablePaidResult) {
      this.finish(id, "failed", {}, { code: "GRAPH_CONFLICT", message: "已付费结果与当前图快照不匹配，未重复提交外部任务", fix: "核对旧运行输出后手动决定是否重试。" }, { source: "snapshot_mismatch" });
      return;
    }
    this.reconcileOne(id);
  }

  private async loop(generation: number): Promise<void> {
    while (this.running && this.generation === generation) {
      // Restart fence: queued jobs stay queued (they survive a restart as they are) instead of starting while the Runtime drains for a restart. A drain that
      // waits for `idle` does not fence: its queued jobs must be able to start and finish, or idle could never be reached.
      const hasQueued = !isRuntimeRestartFence(this.store) && !!this.store.db.prepare("SELECT 1 FROM graph_jobs WHERE status='queued' LIMIT 1").get();
      const occupied = new Map<string, number>();
      let otherActive = 0;
      for (const row of hasQueued ? this.store.db.prepare("SELECT job_id,project_id,node_id FROM graph_jobs WHERE status IN ('running','reconciling')").all() : []) {
        let region: string | null = null;
        try { region = this.executor.runningHubQueueRegion(String(row.project_id), String(row.node_id)); } catch { /* stale graph is diagnosed by its own job */ }
        if (region) occupied.set(region, (occupied.get(region) ?? 0) + 1); else if (this.activeJobs.has(String(row.job_id))) otherActive++;
      }
      let queued: JobRow | undefined;
      if (hasQueued) for (const row of this.store.db.prepare("SELECT * FROM graph_jobs WHERE status='queued' ORDER BY priority DESC,created_at,rowid").iterate()) {
        const candidate = row as JobRow;
        let region: string | null = null;
        try { region = this.executor.runningHubQueueRegion(candidate.project_id, candidate.node_id); } catch { /* executor reports invalid nodes */ }
        if (region ? (occupied.get(region) ?? 0) >= RUNNINGHUB_SITE_CONCURRENCY || (this.cloudBackoff.get(region) ?? 0) > Date.now() : otherActive >= 8 && candidate.priority === 0) continue;
        queued = candidate; break;
      }
      if (!queued) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 5000);
          this.wake = () => { clearTimeout(timer); resolve(); };
        });
        continue;
      }
      const claimed = this.store.transaction(() => {
        const at = nowIso();
        const changed = this.store.db.prepare("UPDATE graph_jobs SET status='running',updated_at=? WHERE job_id=? AND status='queued'")
          .run(at, queued.job_id).changes;
        if (changed) this.event(queued.job_id, "started", {}, at);
        return changed === 1;
      });
      if (!claimed) continue;
      this.activeJobs.add(queued.job_id);
      void this.execute(queued.job_id)
        .catch((error) => console.error("[graph-jobs] unexpected execution failure", { job_id: queued.job_id, error_name: error instanceof Error ? error.name : typeof error }))
        .finally(() => {
        this.activeJobs.delete(queued.job_id);
        this.wake();
        });
    }
  }

  private async execute(jobId: string): Promise<void> {
      try {
        const current = this.row(jobId);
        this.verifySkill(current);
        if (current.status !== "running") return;
        if (this.admissionHook) await this.admissionHook(this.view(current));
        else if (current.idempotency_key.startsWith("sop:sop_exec_")) throw new PlatformError("TASK_NOT_RUNNABLE", "SOP图任务缺少当前阶段执行授权hook", "接入SOP受管admission，不能仅凭排队时授权执行。", 409);
        // Admission may decode media or await source checks. Cancellation can win
        // during that wait; never enter the executor on the earlier row snapshot.
        const admitted = this.row(jobId); this.verifySkill(admitted);
        if (admitted.status !== "running") return;
        const expected = JSON.parse(current.snapshot_json);
        const actual = this.executor.snapshotRunInput(current.project_id, current.node_id);
        // Receipts written before the batch-count field remain readable.
        if (expected.expected_run_count === undefined) expected.expected_run_count = actual.expected_run_count;
        // Legacy snapshots retain their original evidence scope. Do not backfill
        // a new placement assertion into a historical job or change its receipt.
        const comparable = expected.execution_placement === undefined
          ? (({ execution_placement: _placement, ...legacy }) => legacy)(actual) : actual;
        // The project revision rises with every graph patch of the project (another candidate, a bound selected version), so it is not compared: a queued job
        // (requeued after a restart, or left queued) still runs after an unrelated edit, and fails only when its own node, inputs, placement or run count changed.
        const withoutRevision = ({ graph_revision: _revision, ...rest }: Record<string, unknown>) => rest;
        if (JSON.stringify(withoutRevision(comparable)) !== JSON.stringify(withoutRevision(expected))) {
          throw new PlatformError("GRAPH_CONFLICT", "图或输入素材在排队期间发生变化", "重新提交当前图版本。", 409);
        }
        const result = await this.executor.run(current.project_id, current.node_id,
          { ...JSON.parse(current.options_json) as GraphJobOptions, job_id: current.job_id });
        if (this.activeCancellation.has(jobId)) return;
        this.finish(current.job_id, "succeeded", result.outputs, null, { node_run_id: result.node_run_id });
      } catch (error) {
        const current = this.row(jobId);
        if (current.status === "canceled" || this.activeCancellation.has(jobId)) return;
        const ids = JSON.parse(current.run_ids_json) as string[];
        const last = ids.at(-1);
        const runStatus = last ? (this.store.db.prepare("SELECT status FROM graph_node_runs WHERE node_run_id=?")
          .get(last) as { status: string } | undefined)?.status : undefined;
        const canceled = runStatus === "canceled";
        const envelope = error instanceof PlatformError ? error.toEnvelope() : { code: "INTERNAL_ERROR", message: String(error), fix: "检查 Runtime 运行日志。" };
        const provider = last ? this.providerTask(last) : undefined;
        if (!canceled && this.requeueCloudRefusal(current, ids)) return;
        // A run whose wait ran out while the provider still holds its task (a RunningHub task, or a prompt in the local ComfyUI) has no outcome yet, so it is not failed:
        // the job is reconciling and the reconcile timer collects the original task from its id (resumeRecoveredProviderRun), never creating or submitting another.
        const waitExpired = canceled || !(error instanceof PlatformError) || error.httpStatus !== 504 || !provider?.external_task_id || !["submitted", "succeeded"].includes(provider.state) ? null
          : error.code === "ADAPTER_UNAVAILABLE" && provider.provider === "runninghub" ? "original_cloud_wait_expired"
          : isLocalRunDeadline(error) && provider.provider === DIRECT_COMFY_PROVIDER ? "original_local_wait_expired" : null;
        if (waitExpired && provider?.external_task_id) {
          this.store.transaction(() => {
            const at = nowIso();
            const changed = this.store.db.prepare("UPDATE graph_jobs SET status='reconciling',error_json=?,updated_at=?,finished_at=NULL WHERE job_id=? AND status='running'")
              .run(JSON.stringify(envelope), at, jobId).changes;
            if (changed) this.event(jobId, "reconciling", { reason: waitExpired, node_run_id: last,
              external_task_id: provider.external_task_id, gpu_resubmitted: false, wait_error: envelope }, at);
          });
          return;
        }
        this.finish(current.job_id, canceled ? "canceled" : "failed", {}, envelope, { node_run_id: last ?? null });
      }
  }
}
