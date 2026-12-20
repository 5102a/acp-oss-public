import { adapterExecutionStage, recordExecutionProgress } from './execution/execution-progress.ts';
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { generatedOutputExpired } from "./assets/generated-output-retention.ts";
import { randomUUID } from "node:crypto";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { isDeepStrictEqual } from "node:util";
import {
  PlatformError,
  QWEN_T2I_DEPRECATED_REASON,
  ErrorCode,
  EffectiveConfig,
  SubmitRequest,
  TaskView,
  MaterialView,
  RunEvent,
  CreateProjectInput,
  CreateBaselineInput,
  CreateWorkItemInput,
  RegisterMaterialInput,
  RegisterBinaryMaterialQuery,
  ListMaterialsV2Query,
  type Project,
  type ProjectBaseline,
  type BaselineChangeProposal,
  type WorkItem,
  type WorkItemRecoveryResult,
  type PipelineId,
  type Run,
  type Attempt,
  type MaterialDescriptor,
  type RegisterBinaryMaterialQuery as RegisterBinaryMaterialQueryType,
  type Lineage,
  type MaterialBinding,
  type ExecutionProfile,
} from "@acp/contract";
import { EmbeddedCreativePlatform, type AdapterRunContext, type AdapterRunResult, type ExecutionAdapter } from "@acp/sdk";
import { Store, type TaskRow, type ProfileRow } from "./db.ts";
import { holdLiveCreate, paidGateFor } from "./execution/paid-submission-gate.ts";
import { cloudQueueFor } from './execution/cloud-execution-queue.ts';
import { RUNNINGHUB_SITE_CONCURRENCY, RunningHubQueueRejectedError } from '@acp/adapter-runninghub';
import { setTimeout as delay } from 'node:timers/promises';
import { isRuntimeRestartFence } from './runtime-maintenance.ts';
import { assertProjectWritable } from "./projects/write-guard.ts";
import { getProjectRunningWork } from "./projects/project-running-work.ts";
import { PROFILES } from "@acp/contract";
import { BackendRouter } from "./router.ts";
import type { LocalGpuSupervisor } from "./local-gpu-supervisor.ts";
import { assertLocalGpuEnabled } from './system/local-gpu.ts';
import type { EnhancePromptInput, PromptEnhancement } from '@acp/contract';
import type { PromptEnhancementService, PromptTarget } from './system/prompt-enhancement.ts';
import { enhanceLegacyPrompt } from './system/legacy-prompt-enhancement.ts';

const nowIso = () => new Date().toISOString();
const RH_SUBMIT_STATES = new Set(['not_created', 'submitting', 'submitted', 'unknown', 'failed', 'succeeded']);
const runningHubUnresolved = (snapshot: Record<string, unknown>) => snapshot.adapter === 'runninghub' && ['submitting', 'submitted', 'unknown', 'succeeded'].includes(String(snapshot.runninghub_submit_state));
const runningHubUnknown = (taskId: unknown) => ({ code: 'PAID_SAFETY_STOP', message: `[RUNNINGHUB_SUBMISSION_UNKNOWN] ${typeof taskId === 'string' && taskId ? `原 RunningHub 任务 ${taskId} 的结果未确认` : '原 RunningHub 提交结果未知，未取得任务编号'}`,
  fix: '保留原任务；有外部任务编号时对账收回，没有编号时人工核对 RunningHub 任务列表，禁止重新提交。' });

/**
 * Application service over the Store. Owns:
 *   - idempotent submission
 *   - the serial local GPU lease and shared cloud queue
 *   - event outbook stamping (seq + at)
 *   - ATOMIC material writes (temp file + rename)
 *   - startup reconcile of orphaned `running` tasks
 */
export class RuntimeService {
  private readonly store: Store;
  private promptEnhancementStage?: (projectId: string, input: EnhancePromptInput) => Promise<PromptEnhancement>;
  private modelPromptEnhancement?: PromptEnhancementService;
  /** HTTP host composition installs the required stage once; embedded service tests may supply their own stage. */
  setPromptEnhancementStage(stage: (projectId: string, input: EnhancePromptInput) => Promise<PromptEnhancement>, service: PromptEnhancementService): void {
    this.promptEnhancementStage = stage; this.modelPromptEnhancement = service;
  }
  enhanceModelPrompt(projectId: string, key: string, original: string, target: PromptTarget): Promise<PromptEnhancement | null> {
    return this.modelPromptEnhancement?.enhance(projectId, key, original, target) ?? Promise.resolve(null);
  }
  promptEnhancementRequired(): boolean { return this.modelPromptEnhancement !== undefined; }
  async enhanceGenerationPrompt(projectId: string, input: EnhancePromptInput): Promise<PromptEnhancement | null> {
    if (!this.promptEnhancementStage) return null;
    try { return await this.promptEnhancementStage(projectId, input); }
    catch (failure) {
      if (failure instanceof PlatformError) Object.defineProperty(failure, 'details', {
        value: { ...(failure.details && typeof failure.details === 'object' ? failure.details : {}), stage: 'prompt_enhancement', generation_submitted: false }, configurable: true,
      });
      throw failure;
    }
  }

  /** Transitional composition hook for buildServer callers that omit SubjectService. */
  getStore(): Store {
    return this.store;
  }
  getMaterialStorageRoot(): string {
    return this.materialsV2Dir;
  }
  private readonly adapters: Map<string, ExecutionAdapter>;
  private readonly backendRouter: BackendRouter;
  private readonly materialsDir: string;
  private readonly materialsV2Dir: string;
  private readonly mode: "mock" | "comfyui" | "runninghub";
  private readonly core: EmbeddedCreativePlatform;
  private readonly localGpu?: LocalGpuSupervisor;
  private readonly controllers = new Map<string, AbortController>();
  /** Direct local GPU runs. `queued`: a run that waits its turn in the ComfyUI queue (a workspace candidate on a local inline binding); it neither preempts nor is preempted. */
  private readonly directGpuRuns = new Map<string, { controller: AbortController; onPreempt: () => void; queued?: boolean }>();
  private workerRunning = false;
  private cloudWorkerTimer: ReturnType<typeof setInterval> | null = null;
  private readonly cloudWorkers = new Map<string, string>();
  private recoveryTimer: ReturnType<typeof setInterval> | null = null;
  private recoveryInFlight = false;
  private recoveryAbort: AbortController | null = null;
  private recoveredWorkItemHandler: ((workitemId: string) => Promise<void>) | null = null;
  private readonly nextRecoveryAt = new Map<string, number>();
  private workerWake: () => void = () => {};
  /** Multi-project fair scheduler: the project we last leased the GPU to. */
  private lastScheduledProject: string | null = null;

  setRecoveredWorkItemHandler(handler: (workitemId: string) => Promise<void>): void {
    this.recoveredWorkItemHandler = handler;
  }

  constructor(
    store: Store,
    adapters: ExecutionAdapter[],
    materialsDir: string,
    opts: { mode?: "mock" | "comfyui" | "runninghub"; materialsV2Dir?: string; localGpu?: LocalGpuSupervisor } = {},
  ) {
    this.store = store;
    this.adapters = new Map(adapters.map((a) => [a.id, a]));
    this.backendRouter = new BackendRouter(adapters);
    this.materialsDir = materialsDir;
    // Content-addressed v2 blobs live as a sibling of the legacy materials dir.
    this.materialsV2Dir = opts.materialsV2Dir ?? join(materialsDir, "..", "materials-v2");
    this.mode = opts.mode ?? "mock";
    this.localGpu = opts.localGpu;
    this.core = new EmbeddedCreativePlatform((pipeline, inputs) =>
      this.resolveBackend(pipeline, inputs as Record<string, unknown>),
    );
    mkdirSync(this.materialsDir, { recursive: true });
    mkdirSync(join(this.materialsDir, "tmp"), { recursive: true });
    mkdirSync(join(this.materialsV2Dir, "tmp"), { recursive: true });
    // Keep compatibility for older projects whose profile catalogue predates
    // current built-ins. A numbered catalogue migration will take this over.
    if (store.schemaMode === "legacy") this.seedProfiles();

    // Wire the Material v2 byte resolver into the ComfyUI adapter so image-edit
    // / video can stage input materials to ComfyUI's /upload/image.
    const comfy = this.adapters.get("comfyui") as unknown as {
      attachMaterialResolver?: (fn: (id: string) => Promise<{ bytes: Uint8Array; mime: string }>) => void;
    };
    if (comfy?.attachMaterialResolver) {
      comfy.attachMaterialResolver(async (materialId: string) => {
        const { bytes, mime } = this.readMaterialV2Bytes(materialId);
        return { bytes, mime };
      });
    }
    // Wire the Material v2 byte resolver into RunningHub adapter for material staging
    const runninghub = this.adapters.get("runninghub") as unknown as {
      attachMaterialResolver?: (fn: (id: string) => Promise<{ bytes: Uint8Array; mime: string }>) => void;
    };
    if (runninghub?.attachMaterialResolver) {
      runninghub.attachMaterialResolver(async (materialId: string) => {
        const { bytes, mime } = this.readMaterialV2Bytes(materialId);
        return { bytes, mime };
      });
    }

  }

  /** Seed the built-in profile catalogue into the profiles table (idempotent). */
  private seedProfiles(): void {
    for (const p of PROFILES) {
      if (this.store.getProfile(p.profile_id)) continue;
      const row: ProfileRow = {
        profile_id: p.profile_id,
        pipeline_id: p.pipeline_id,
        locked_fields: JSON.stringify(p.locked_fields),
        tunable_fields: JSON.stringify(p.tunable_fields),
        model_revision: p.model_revision,
        asset_bundle: JSON.stringify(p.asset_bundle),
        workflow_revision: p.workflow_revision,
        version: p.version,
      };
      this.store.insertProfile(row);
    }
  }

  /** Map a semantic pipeline to its mock variant id. */
  private mockVariantId(pipeline: string): string {
    if (pipeline === "text-to-image") return "mock-t2i";
    if (pipeline === "image-to-image") return "mock-i2i";
    return "mock-edit";
  }

  /**
   * Resolve which backend + variant will (or would) run a request.
   * An explicitly selected backend must never silently turn into a mock run.
   */
  private resolveBackend(pipeline: string, inputs?: Record<string, unknown>): {
    adapter: ExecutionAdapter;
    adapterId: string;
    variantId: string;
    effectiveConfig: Record<string, unknown> | null;
    notes: string[];
  } {
    const notes: string[] = [];
    const COMFY_ROUTED = new Set(["text-to-image", "image-to-image", "image-edit", "reference-assets-to-video"]);
    const requested = inputs?.preferred_backend;
    if (requested !== undefined && requested !== "mock" && requested !== "comfyui" && requested !== "runninghub") {
      throw new PlatformError("VALIDATION_FAILED", `Unknown preferred_backend '${String(requested)}'`, "Choose mock, comfyui, or runninghub.", 400);
    }
    const selected = (requested as "mock" | "comfyui" | "runninghub" | undefined) ?? this.mode;
    let adapter: ExecutionAdapter;
    try {
      adapter = this.backendRouter.selectConfigured(pipeline as never, selected);
    } catch {
      throw new PlatformError("ADAPTER_UNAVAILABLE", `Backend '${selected}' is unavailable for pipeline '${pipeline}'.`, "Configure a supporting backend or choose another one.", 503);
    }
    if (selected === "runninghub") {
      const variantId = `runninghub.${pipeline}`;
      return { adapter, adapterId: "runninghub", variantId, effectiveConfig: { provider: "runninghub" }, notes };
    }
    if (selected === "comfyui" && COMFY_ROUTED.has(pipeline)) {
        let variantId =
          pipeline === "text-to-image"
            ? "comfyui.krea.t2i"
            : pipeline === "image-to-image"
              ? "comfyui.qwen.i2i"
            : pipeline === "image-edit"
              ? "comfyui.qwen.edit"
              : "comfyui.h3.video";
        if (pipeline === "text-to-image") {
          const profileRef = typeof inputs?.profile_ref === "string" ? inputs.profile_ref : "";
          const workflowId = typeof inputs?.workflow_id === "string" ? inputs.workflow_id : "";
          const model = typeof inputs?.model === "string" ? inputs.model : typeof inputs?.model_id === "string" ? inputs.model_id : "";
          if (workflowId === "qwen_t2i" || profileRef.includes("qwen") || model.includes("qwen")) {
            throw new PlatformError("VALIDATION_FAILED", QWEN_T2I_DEPRECATED_REASON, "文生图改用 Krea 2（krea2_turbo_t2i_i2i / krea.turbo）；有源图的改图用千问编辑。", 400);
          }
        }
        const { effective_config } = (adapter as unknown as {
          compile(r: { pipeline: string; inputs?: Record<string, unknown> }): { effective_config: Record<string, unknown> };
        }).compile({ pipeline, inputs });
        return { adapter, adapterId: "comfyui", variantId, effectiveConfig: effective_config, notes };
    } else if (selected === "comfyui" && !COMFY_ROUTED.has(pipeline)) {
      throw new PlatformError("ADAPTER_UNAVAILABLE", `ComfyUI does not support pipeline '${pipeline}'.`, "Select a supported pipeline or another backend.", 503);
    }
    return { adapter, adapterId: "mock", variantId: this.mockVariantId(pipeline), effectiveConfig: null, notes };
  }

  // ---------- read views ----------
  private toTaskView(row: TaskRow): TaskView {
    return {
      task_handle: row.task_handle,
      pipeline: row.pipeline as TaskView["pipeline"],
      tier: row.tier as TaskView["tier"],
      status: row.status as TaskView["status"],
      run_id: row.run_id,
      created_at: row.created_at,
      updated_at: row.updated_at,
      error:
        row.error_code != null
          ? {
              code: row.error_code as NonNullable<NonNullable<TaskView["error"]>["code"]>,
              message: row.error_message ?? "",
              fix: row.error_fix ?? "",
            }
          : null,
    };
  }

  // ---------- public ops ----------
  describe(pipeline: string) {
    return this.core.describe(pipeline);
  }

  validate(req: SubmitRequest) {
    return this.core.validate(req);
  }

  estimate(req: SubmitRequest) {
    return this.core.estimate(req);
  }

  plan(req: SubmitRequest) {
    return this.core.plan(req);
  }

  submit(raw: SubmitRequest): { task_handle: string; estimate: ReturnType<RuntimeService["estimate"]> } {
    // Idempotency: replay same key; conflict on a differing body.
    const existing = this.store.getTaskByIdempotency(raw.idempotency_key);
    if (!existing) paidGateFor(this.store)?.assertLegacySubmitAllowed(raw.inputs as Record<string, unknown> | undefined, raw.idempotency_key,raw.pipeline,null);
    if (existing) {
      const sameBody =
        existing.inputs_json === JSON.stringify(raw.inputs) &&
        existing.output_json === JSON.stringify(raw.output) &&
        existing.pipeline === raw.pipeline &&
        existing.tier === raw.tier;
      if (sameBody) {
        return { task_handle: existing.task_handle, estimate: this.estimate(raw) };
      }
      throw new PlatformError(
        "IDEMPOTENCY_CONFLICT",
        `Idempotency key '${raw.idempotency_key}' was already used with a different request.`,
        "Reuse the same key only for identical requests, or choose a new unique key.",
        409,
      );
    }

    const sem = this.validate(raw);
    if (!sem.ok) {
      throw new PlatformError("VALIDATION_FAILED", sem.errors.join("; "), `Fix: ${sem.errors.join("; ")}`, 400);
    }

    // Resolve before writing the queue record so a missing explicit backend
    // cannot leave a task queued while submit itself reports an error.
    const estimate = this.estimate(raw);

    const handle = `task_${randomUUID()}`;
    const now = nowIso();
    this.store.insertTask({
      task_handle: handle,
      pipeline: raw.pipeline,
      tier: raw.tier,
      inputs_json: JSON.stringify(raw.inputs),
      output_json: JSON.stringify(raw.output),
      idempotency_key: raw.idempotency_key,
      status: "queued",
      run_id: null,
      error_code: null,
      error_message: null,
      error_fix: null,
      created_at: now,
      updated_at: now,
    });
    this.appendEvent(handle, "run.queued", { position: 0 });
    this.wakeWorker();
    return { task_handle: handle, estimate };
  }

  status(handle: string): TaskView {
    const row = this.store.getTaskByHandle(handle);
    if (!row) throw new PlatformError("TASK_NOT_FOUND", `Task '${handle}' not found`, "Use the exact task_handle returned by submit().", 404);
    return this.toTaskView(row);
  }

  events(handle: string, sinceSeq = 0): RunEvent[] {
    const row = this.store.getTaskByHandle(handle);
    if (!row) throw new PlatformError("TASK_NOT_FOUND", `Task '${handle}' not found`, "Use the exact task_handle returned by submit().", 404);
    return this.store.listEvents(handle, sinceSeq).map((e) => ({
      type: e.type as RunEvent["type"],
      seq: e.seq,
      at: e.at,
      payload: JSON.parse(e.payload_json),
    }));
  }

  cancel(handle: string): TaskView {
    const row = this.store.getTaskByHandle(handle);
    if (!row) throw new PlatformError("TASK_NOT_FOUND", `Task '${handle}' not found`, "Use the exact task_handle returned by submit().", 404);
    if (row.status === "succeeded" || row.status === "failed" || row.status === "canceled") {
      throw new PlatformError("TASK_NOT_RUNNABLE", `Task is already in terminal state '${row.status}'`, "No action needed.", 409);
    }
    const ctrl = this.controllers.get(handle);
    if (ctrl) ctrl.abort();
    const snapshot = this.legacyRunningHubSnapshot(handle);
    if (runningHubUnresolved(snapshot)) {
      const error = runningHubUnknown(snapshot.external_task_id);
      this.store.updateTaskStatus(handle, 'failed', row.run_id, error, nowIso());
      this.appendEvent(handle, 'failed', { ...error, reason: 'RUNNINGHUB_SUBMISSION_UNKNOWN', cancel_requested: true });
      return this.status(handle);
    }
    this.store.updateTaskStatus(handle, "canceled", row.run_id, { code: null, message: null, fix: null }, nowIso());
    this.appendEvent(handle, "canceled", { reason: "requested" });
    return this.status(handle);
  }

  private legacyRunningHubSnapshot(handle: string): Record<string, unknown> {
    const snapshot: Record<string, unknown> = {};
    for (const event of this.store.listEvents(handle, 0)) {
      if (event.type !== 'progress') continue;
      const progress = JSON.parse(event.payload_json) as Record<string, unknown>;
      if (RH_SUBMIT_STATES.has(String(progress.runninghub_submit_state))) {
        snapshot.adapter = 'runninghub'; snapshot.runninghub_submit_state = progress.runninghub_submit_state;
        if (typeof progress.external_task_id === 'string' && progress.external_task_id) snapshot.external_task_id = progress.external_task_id;
      }
    }
    return snapshot;
  }

  reconcile(): {
    recovered: number;
    failed: number;
    notes: string[];
    workitems_unknown: number;
    workitems_reconciling: number;
  } {
    const notes: string[] = [];

    // Legacy tasks: an interrupted run cannot safely resume -> mark failed.
    const runningTasks = this.store.listRunningTasks();
    let failed = 0;
    for (const row of runningTasks) {
      const snapshot = this.legacyRunningHubSnapshot(row.task_handle);
      if (snapshot.adapter === 'runninghub' && (snapshot.runninghub_submit_state === undefined || snapshot.runninghub_submit_state === 'not_created')) {
        cloudQueueFor(this.store).finish(`task:${row.task_handle}`, 'not_created');
        this.store.updateTaskStatus(row.task_handle, 'queued', row.run_id, { code: null, message: null, fix: null }, nowIso());
        this.appendEvent(row.task_handle, 'queued', { reason: 'restart_before_cloud_create' });
        continue;
      }
      const error = runningHubUnresolved(snapshot) ? runningHubUnknown(snapshot.external_task_id) : {
        code: 'ADAPTER_UNAVAILABLE', message: 'Runtime restarted while this task was running.', fix: 'Re-submit the task with a fresh idempotency key.' };
      this.store.updateTaskStatus(
        row.task_handle,
        "failed",
        row.run_id,
        error,
        nowIso(),
      );
      this.appendEvent(row.task_handle, "failed", error);
      failed++;
      notes.push(`${row.task_handle}: marked failed (interrupted by restart)`);
    }

    // Increment-A workitems: keep recoverable. A workitem that was `running`
    // during an unclean shutdown is first demoted to `unknown`, then moved to
    // `reconciling` so the queue is never silently lost.
    const runningWi = this.store.listRunningWorkItems();
    let unknown = 0;
    let reconciling = 0;
    for (const wi of runningWi) {
      const attempt = this.store.listAttempts(wi.workitem_id).at(-1);
      const snapshot = attempt?.resolution_snapshot_json ? JSON.parse(attempt.resolution_snapshot_json) : null;
      if (snapshot?.adapter === 'runninghub' && (snapshot.runninghub_submit_state === undefined || snapshot.runninghub_submit_state === 'not_created')) {
        this.store.transaction(() => {
          const at = nowIso();
          cloudQueueFor(this.store).finish(`attempt:${attempt!.attempt_id}`, 'not_created');
          this.store.updateRunStatus(attempt!.run_id, 'failed', at);
          this.store.updateAttempt(attempt!.attempt_id, 'failed', { code: null, message: null, fix: null }, JSON.stringify(snapshot), [], at);
          this.store.updateWorkItemStatus(wi.workitem_id, 'queued', wi.current_run_id, at);
          this.store.insertWorkItemEvent(wi.workitem_id, 'queued', { reason: 'restart_before_cloud_create' }, at);
        });
        continue;
      }
      this.store.transaction(() => {
        const at = nowIso();
        this.store.updateWorkItemStatus(wi.workitem_id, "unknown", wi.current_run_id, at);
        this.store.updateWorkItemStatus(wi.workitem_id, "reconciling", wi.current_run_id, at);
        this.store.insertWorkItemEvent(wi.workitem_id, "progress", { stage: "reconciling" }, at);
      });
      unknown++;
      reconciling++;
      notes.push(`${wi.workitem_id}: running -> unknown -> reconciling (interrupted by restart)`);
    }
    return { recovered: 0, failed, notes, workitems_unknown: unknown, workitems_reconciling: reconciling };
  }

  inspect(runId: string) {
    const row = this.store.getTaskByRunId(runId);
    if (!row) throw new PlatformError("TASK_NOT_FOUND", `Run '${runId}' not found`, "Use a run_id from a run.started event.", 404);
    const resolution = this.store.getResolution(runId);
    if (!resolution) {
      throw new PlatformError(
        "INTERNAL_ERROR",
        `Resolution snapshot for run '${runId}' is missing.`,
        "This run predates snapshot persistence or storage is inconsistent; re-submit with a new idempotency key.",
        500,
      );
    }
    const mats = this.store.listMaterials().filter((m) => m.task_handle === row.task_handle);
    const config = resolution.effective_config_json ? JSON.parse(resolution.effective_config_json) : null;
    return {
      run_id: runId,
      task_handle: row.task_handle,
      pipeline: row.pipeline,
      state: row.status,
      adapter: resolution.adapter_id,
      variant_id: resolution.variant_id,
      profile_ref: resolution.profile_ref,
      effective_config: config && resolution.adapter_id === "comfyui"
        ? EffectiveConfig.strip().parse({ ...config, lora_asset_ids: config.lora_asset_ids ?? config.combat_lora_asset_ids ?? [] }) : config,
      material_id: mats[0]?.material_id ?? null,
    };
  }

  listTasks(): TaskView[] {
    return this.store.listTasks().map((row) => this.toTaskView(row));
  }

  listTemplateCases(): Record<string, string[]> {
    return Object.fromEntries(this.store.listTemplateCases().map((row) => [row.template_id, JSON.parse(row.case_images_json) as string[]]));
  }

  saveTemplateCases(templateId: string, caseImages: string[]): { template_id: string; case_images: string[] } {
    this.store.saveTemplateCases(templateId, caseImages);
    return { template_id: templateId, case_images: caseImages };
  }

  listMaterials(): MaterialView[] {
    return this.store.listMaterials().map((m) => ({
      material_id: m.material_id,
      kind: m.kind,
      size_bytes: m.size_bytes,
      sha256: m.sha256,
      task_handle: m.task_handle,
      created_at: m.created_at,
    }));
  }

  getMaterial(materialId: string): MaterialView {
    const row = this.store.getMaterial(materialId);
    if (!row) throw new PlatformError("TASK_NOT_FOUND", `Material '${materialId}' not found`, "Use a material_id from an artifact_ready event.", 404);
    return {
      material_id: row.material_id,
      kind: row.kind,
      size_bytes: row.size_bytes,
      sha256: row.sha256,
      task_handle: row.task_handle,
      created_at: row.created_at,
    };
  }

  readMaterialBytes(materialId: string): { kind: string; bytes: Buffer } {
    const row = this.store.getMaterial(materialId);
    if (!row) throw new PlatformError("TASK_NOT_FOUND", `Material '${materialId}' not found`, "Use a material_id from an artifact_ready event.", 404);
    const bytes = readFileSync(row.path);
    return { kind: row.kind, bytes };
  }

  // ============================================================
  // Increment A: Project / Baseline
  // ============================================================
  private toProject(row: {
    project_id: string; name: string; status: string; priority: number;
    max_active_runs: number; max_queued_runs: number; fairness_weight: number;
    created_at: string; updated_at: string; archived_at: string | null;
    node_count?: number;
  }): Project {
    return {
      project_id: row.project_id,
      name: row.name,
      status: row.status as Project["status"],
      priority: row.priority,
      max_active_runs: row.max_active_runs,
      max_queued_runs: row.max_queued_runs,
      fairness_weight: row.fairness_weight,
      created_at: row.created_at,
      updated_at: row.updated_at,
      archived_at: row.archived_at,
      ...(row.node_count === undefined ? {} : { node_count: row.node_count }),
    };
  }

  private toBaseline(row: {
    baseline_id: string; project_id: string; version: number; locked: number;
    default_pipeline: string | null; default_execution_profile_ref: string | null;
    model_revision: string | null; lora_bundle: string; size_presets: string;
    acceptance_policy: string; created_at: string; locked_at: string | null;
  }): ProjectBaseline {
    return {
      baseline_id: row.baseline_id,
      project_id: row.project_id,
      version: row.version,
      locked: row.locked !== 0,
      default_pipeline: (row.default_pipeline as ProjectBaseline["default_pipeline"]) ?? null,
      default_execution_profile_ref: row.default_execution_profile_ref,
      model_revision: row.model_revision,
      lora_bundle: JSON.parse(row.lora_bundle) as string[],
      size_presets: JSON.parse(row.size_presets) as ProjectBaseline["size_presets"],
      acceptance_policy: JSON.parse(row.acceptance_policy),
      created_at: row.created_at,
      locked_at: row.locked_at,
    };
  }

  requireProject(projectId: string) {
    const row = this.store.getProject(projectId);
    if (!row) {
      throw new PlatformError("TASK_NOT_FOUND", `Project '${projectId}' not found`, "Create the project first, then reference it.", 404);
    }
    return row;
  }

  assertProjectWritable(projectId: string) {
    return assertProjectWritable(this.store, projectId);
  }

  createProject(input: CreateProjectInput): Project {
    const inp = CreateProjectInput.parse(input);
    const now = nowIso();
    const row = {
      project_id: `proj_${randomUUID()}`,
      name: inp.name,
      status: "active",
      priority: inp.priority,
      max_active_runs: inp.max_active_runs,
      max_queued_runs: inp.max_queued_runs,
      fairness_weight: inp.fairness_weight,
      created_at: now,
      updated_at: now,
      archived_at: null as string | null,
    };
    return this.store.transaction(() => {
      this.store.insertProject(row);
      if (inp.output_purpose === 'debug') {
        if (!this.store.hasTable('generated_output_project_policies')) throw new PlatformError('ADAPTER_UNAVAILABLE', '调试产物隔离规则尚未迁移', '先应用数据库迁移，再开始调试生成。', 503);
        this.store.db.prepare("INSERT INTO generated_output_project_policies VALUES (?,'debug')").run(row.project_id);
      }
      return this.toProject(row);
    });
  }

  getProject(projectId: string): Project {
    return this.toProject(this.requireProject(projectId));
  }

  listProjects(options: { includeDebug?: boolean; includeNodeCount?: boolean; workbench?: 'image' | 'video' } = {}): Project[] {
    return this.store.listProjects(options).map((r) => this.toProject(r));
  }
  isDebugProject(projectId: string): boolean { return this.store.isDebugProject(projectId); }

  archiveProject(projectId: string): Project {
    return this.store.transaction(() => {
      const row = this.requireProject(projectId);
      if (row.status === "trashed") throw new PlatformError("TASK_NOT_RUNNABLE", "已删除的项目不能归档", "先从回收站恢复项目。", 409);
      if (row.status === "archived") return this.toProject(row);
      const running = getProjectRunningWork(this.store, projectId);
      if (running) throw new PlatformError("TASK_NOT_RUNNABLE", running.message, "等待任务结束，或先取消任务并核对云端结果。", 409);
      const now = nowIso();
      this.store.updateProjectAfterArchive(projectId, "archived", now, now);
      return this.getProject(projectId);
    });
  }

  trashProject(projectId: string): Project {
    return this.store.transaction(() => {
      const row = this.requireProject(projectId);
      if (row.status === "trashed") return this.toProject(row);
      const running = getProjectRunningWork(this.store, projectId);
      if (running) throw new PlatformError("TASK_NOT_RUNNABLE", running.message, "等待任务结束，或先取消任务并核对云端结果。", 409);
      const now = nowIso();
      this.store.updateProjectAfterArchive(projectId, "trashed", now, now);
      return this.getProject(projectId);
    });
  }

  /** Brings a project back from the recycle bin or from the archive (docs/product-spec.md 7.5); a project deleted for good cannot come back. */
  restoreProject(projectId: string): Project {
    const row = this.requireProject(projectId);
    if (this.store.isProjectPurged(projectId)) throw new PlatformError("TASK_NOT_RUNNABLE", "项目已经彻底删除，不能恢复", "彻底删除不可恢复；需要的话新建项目。", 409);
    if (this.store.isProjectPurgeInProgress(projectId)) throw new PlatformError("TASK_NOT_RUNNABLE", "项目正在彻底删除（已开始，尚未完成），不能恢复", "部分内容已经删除；下一次清理会完成它。", 409);
    if (row.status === "active") throw new PlatformError("TASK_NOT_RUNNABLE", "项目已经是活动状态", "只有已归档或在回收站里的项目需要恢复。", 409);
    const now = nowIso();
    this.store.updateProjectAfterArchive(projectId, "active", null, now);
    return this.getProject(projectId);
  }

  createBaseline(projectId: string, input: CreateBaselineInput): ProjectBaseline {
    this.assertProjectWritable(projectId);
    const inp = CreateBaselineInput.parse(input);
    const now = nowIso();
    const version = this.store.nextBaselineVersion(projectId);
    const row = {
      baseline_id: `base_${randomUUID()}`,
      project_id: projectId,
      version,
      locked: 0,
      default_pipeline: inp.default_pipeline,
      default_execution_profile_ref: inp.default_execution_profile_ref,
      model_revision: inp.model_revision,
      lora_bundle: JSON.stringify(inp.lora_bundle),
      size_presets: JSON.stringify(inp.size_presets),
      acceptance_policy: JSON.stringify(inp.acceptance_policy),
      created_at: now,
      locked_at: null as string | null,
    };
    this.store.insertBaseline(row);
    return this.toBaseline(row);
  }

  lockBaseline(baselineId: string): ProjectBaseline {
    const row = this.store.getBaseline(baselineId);
    if (!row) {
      throw new PlatformError("TASK_NOT_FOUND", `Baseline '${baselineId}' not found`, "Create a baseline first.", 404);
    }
    this.assertProjectWritable(row.project_id);
    this.store.lockBaseline(baselineId, 1, row.locked_at ?? nowIso());
    return this.toBaseline(this.store.getBaseline(baselineId)!);
  }

  getCurrentBaseline(projectId: string): ProjectBaseline {
    this.requireProject(projectId);
    const row = this.store.getCurrentBaseline(projectId);
    if (!row) {
      throw new PlatformError("TASK_NOT_FOUND", `Project '${projectId}' has no baseline`, "Create a baseline for the project first.", 404);
    }
    return this.toBaseline(row);
  }

  proposeBaselineChange(projectId: string, changes: Record<string, unknown>): BaselineChangeProposal {
    this.assertProjectWritable(projectId);
    const current = this.store.getCurrentBaseline(projectId);
    const fromVersion = current?.version ?? 0;
    const toVersion = fromVersion + 1;
    // A baseline change is an immutable record; it never silently overwrites the
    // locked baseline. The caller decides accept/reject separately.
    const now = nowIso();
    const row = {
      proposal_id: `prop_${randomUUID()}`,
      project_id: projectId,
      from_version: fromVersion,
      to_version: toVersion,
      changes: JSON.stringify(changes),
      status: "proposed",
      created_at: now,
      decided_at: null as string | null,
    };
    this.store.insertProposal(row);
    return {
      proposal_id: row.proposal_id,
      project_id: projectId,
      from_version: fromVersion,
      to_version: toVersion,
      changes,
      status: "proposed",
      created_at: now,
      decided_at: null,
    };
  }

  getBaselineProposal(proposalId: string): BaselineChangeProposal {
    const row = this.store.getProposal(proposalId);
    if (!row) throw new PlatformError("TASK_NOT_FOUND", `Baseline proposal '${proposalId}' not found`, "Use the proposal_id returned by proposeBaselineChange.", 404);
    return {
      proposal_id: row.proposal_id,
      project_id: row.project_id,
      from_version: row.from_version,
      to_version: row.to_version,
      changes: JSON.parse(row.changes) as Record<string, unknown>,
      status: row.status as BaselineChangeProposal["status"],
      created_at: row.created_at,
      decided_at: row.decided_at,
    };
  }

  listBaselineProposals(projectId: string): BaselineChangeProposal[] {
    this.requireProject(projectId);
    return this.store.listProposals(projectId).map((row) => ({
      proposal_id: row.proposal_id,
      project_id: row.project_id,
      from_version: row.from_version,
      to_version: row.to_version,
      changes: JSON.parse(row.changes) as Record<string, unknown>,
      status: row.status as BaselineChangeProposal["status"],
      created_at: row.created_at,
      decided_at: row.decided_at,
    }));
  }

  decideBaselineProposal(proposalId: string, decision: "accepted" | "rejected"): BaselineChangeProposal {
    return this.store.transaction(() => {
      const proposal = this.getBaselineProposal(proposalId);
      this.assertProjectWritable(proposal.project_id);
      if (proposal.status !== "proposed") {
        throw new PlatformError("TASK_NOT_RUNNABLE", `Baseline proposal '${proposalId}' is already ${proposal.status}`, "Create a new proposal for further changes.", 409);
      }
      if (decision === "accepted") {
        const current = this.getCurrentBaseline(proposal.project_id);
        if (current.version !== proposal.from_version) {
          throw new PlatformError("TASK_NOT_RUNNABLE", `Baseline proposal '${proposalId}' is stale`, "Create a new proposal from the current baseline version.", 409);
        }
        const changes = proposal.changes;
        const proposedOrCurrent = <K extends keyof ProjectBaseline>(key: K): ProjectBaseline[K] =>
          (Object.hasOwn(changes, key) ? changes[key] : current[key]) as ProjectBaseline[K];
        this.createBaseline(proposal.project_id, {
          default_pipeline: proposedOrCurrent("default_pipeline"),
          default_execution_profile_ref: proposedOrCurrent("default_execution_profile_ref"),
          model_revision: proposedOrCurrent("model_revision"),
          lora_bundle: proposedOrCurrent("lora_bundle"),
          size_presets: proposedOrCurrent("size_presets"),
          acceptance_policy: proposedOrCurrent("acceptance_policy"),
        });
      }
      this.store.decideProposal(proposalId, decision, nowIso());
      return this.getBaselineProposal(proposalId);
    });
  }
  // ============================================================
  // Increment A: WorkItem / Run / Attempt
  // ============================================================
  private toWorkItem(row: {
    workitem_id: string; project_id: string | null; intent: string;
    pipeline_id: string | null; recipe_id: string | null;
    inputs_json: string; output_json: string; idempotency_key: string;
    status: string; current_run_id: string | null;
    created_at: string; updated_at: string;
  }): WorkItem {
    return {
      workitem_id: row.workitem_id,
      project_id: row.project_id,
      intent: row.intent as WorkItem["intent"],
      pipeline_id: row.pipeline_id,
      recipe_id: row.recipe_id,
      inputs_json: JSON.parse(row.inputs_json) as Record<string, unknown>,
      output_json: JSON.parse(row.output_json) as Record<string, unknown>,
      idempotency_key: row.idempotency_key,
      status: row.status as WorkItem["status"],
      current_run_id: row.current_run_id,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  private toRun(row: {
    run_id: string; workitem_id: string; attempt_number: number;
    status: string; started_at: string; finished_at: string | null;
  }): Run {
    return {
      run_id: row.run_id,
      workitem_id: row.workitem_id,
      attempt_number: row.attempt_number,
      status: row.status as Run["status"],
      started_at: row.started_at,
      finished_at: row.finished_at,
    };
  }

  private toAttempt(row: {
    attempt_id: string; workitem_id: string; run_id: string; attempt_number: number;
    parent_attempt_id: string | null; status: string;
    error_code: string | null; error_message: string | null; error_fix: string | null;
    resolution_snapshot_json: string | null; input_material_refs: string;
    output_material_ids: string; created_at: string; finished_at: string | null;
  }): Attempt {
    return {
      attempt_id: row.attempt_id,
      workitem_id: row.workitem_id,
      run_id: row.run_id,
      attempt_number: row.attempt_number,
      parent_attempt_id: row.parent_attempt_id,
      status: row.status as Attempt["status"],
      error_envelope:
        row.error_code != null
          ? {
              code: row.error_code as "VALIDATION_FAILED",
              message: row.error_message ?? "",
              fix: row.error_fix ?? "",
            }
          : null,
      resolution_snapshot_json: row.resolution_snapshot_json
        ? (JSON.parse(row.resolution_snapshot_json) as Record<string, unknown>)
        : null,
      input_material_refs: JSON.parse(row.input_material_refs) as string[],
      output_material_ids: JSON.parse(row.output_material_ids) as string[],
      created_at: row.created_at,
      finished_at: row.finished_at,
    };
  }

  createWorkItem(input: CreateWorkItemInput): WorkItem {
    const inp = CreateWorkItemInput.parse(input);
    const foregroundLocal = inp.inputs._runtime_priority === "foreground" && inp.inputs.preferred_backend === "comfyui";
    const result = this.store.transaction(() => {
      const existing = this.store.getWorkItemByIdempotency(inp.idempotency_key);
      if (existing) {
        if (existing.project_id !== inp.project_id || existing.intent !== inp.intent ||
            existing.pipeline_id !== (inp.intent === "pipeline" ? inp.pipeline_id : null) ||
            existing.recipe_id !== (inp.intent === "recipe" ? inp.recipe_id : null) ||
            !isDeepStrictEqual(JSON.parse(existing.inputs_json), inp.inputs) ||
            !isDeepStrictEqual(JSON.parse(existing.output_json), inp.output)) {
          throw new PlatformError("TASK_NOT_RUNNABLE", "幂等键已被不同的任务请求占用", "为不同项目或不同输入使用新的幂等键。", 409);
        }
        return { workitem: this.toWorkItem(existing), created: false };
      }
      if (inp.project_id) {
        const proj = this.assertProjectWritable(inp.project_id);
        const queued = this.store.countQueuedByProject(inp.project_id);
        if (queued >= proj.max_queued_runs && !this.runningHubRegion(inp.pipeline_id ?? "text-to-image", inp.inputs)) {
          throw new PlatformError(
            "RUNTIME_BUSY",
            `Project '${inp.project_id}' already has ${queued} queued workitems (max_queued_runs=${proj.max_queued_runs}).`,
            "Wait for in-flight work to drain, or raise max_queued_runs on the project.",
            429,
          );
        }
      }
      // Check project ownership before the paid gate can append an audit event.
      paidGateFor(this.store)?.assertLegacySubmitAllowed(inp.inputs as Record<string, unknown>, inp.idempotency_key,inp.pipeline_id??undefined,inp.project_id);
      const now = nowIso();
      const row = {
        workitem_id: `wi_${randomUUID()}`,
        project_id: inp.project_id,
        intent: inp.intent,
        pipeline_id: inp.intent === "pipeline" ? inp.pipeline_id : null,
        recipe_id: inp.intent === "recipe" ? inp.recipe_id : null,
        inputs_json: JSON.stringify(inp.inputs),
        output_json: JSON.stringify(inp.output),
        idempotency_key: inp.idempotency_key,
        status: "queued",
        current_run_id: null as string | null,
        created_at: now,
        updated_at: now,
      };
      this.store.insertWorkItem(row);
      this.store.insertWorkItemEvent(row.workitem_id, "run.queued", { position: 0 }, now);
      return { workitem: this.toWorkItem(row), created: true };
    });
    if (result.created) {
      if (foregroundLocal) {
        this.preemptActiveGpuRuns(result.workitem.workitem_id);
        // A second click can arrive while the canceled adapter is still
        // unwinding. Do not execute that now-stale foreground request later.
        for (const pending of this.store.listQueuedWorkItemsWithProject()) {
          if (pending.workitem_id === result.workitem.workitem_id) continue;
          const inputs = JSON.parse(pending.inputs_json) as Record<string, unknown>;
          if (inputs._runtime_priority === "foreground" && inputs.preferred_backend === "comfyui") {
            this.cancelWorkItem(pending.workitem_id, "preempted_by_foreground_run", result.workitem.workitem_id);
          }
        }
      }
      this.wakeWorker();
    }
    return result.workitem;
  }

  /** Called only by a real local execution path; health/status reads never start services. */
  async ensureLocalGpuReady(signal?: AbortSignal): Promise<void> {
    assertLocalGpuEnabled();
    await this.localGpu?.ensureReady(signal);
  }

  /** Direct ComfyUI graph nodes share the foreground lease with WorkItems. */
  beginExclusiveLocalGpuRun(runId:string,onPreempt:()=>void):{signal:AbortSignal;finish:()=>void} {
    if(this.directGpuRuns.size||this.store.listRunningWorkItems().some(row=>!this.cloudWorkers.has(row.workitem_id))||this.store.listRunningTasks().some(row=>!this.cloudWorkers.has(row.task_handle)))throw new PlatformError("RUNTIME_BUSY","Runtime已有执行占用，SOP不抢占其它任务","等待占用任务结束后重试当前阶段。",409);
    const controller=new AbortController();this.directGpuRuns.set(runId,{controller,onPreempt});
    return {signal:controller.signal,finish:()=>{if(this.directGpuRuns.get(runId)?.controller!==controller)return;this.directGpuRuns.delete(runId);this.wakeWorker();}};
  }

  beginDirectLocalGpuRun(runId: string, onPreempt: () => void, options: { queued?: boolean } = {}): { signal: AbortSignal; finish: () => void } {
    if (this.directGpuRuns.has(runId)) throw new PlatformError("RUNTIME_BUSY", "本地运行 ID 已占用", "刷新运行状态后重试。", 409);
    // A foreground run replaces what runs before it (only the latest preview matters); a queued run lines up behind it in ComfyUI instead.
    if (!options.queued) this.preemptActiveGpuRuns(runId);
    const controller = new AbortController();
    this.directGpuRuns.set(runId, { controller, onPreempt, ...(options.queued ? { queued: true } : {}) });
    return {
      signal: controller.signal,
      finish: () => {
        if (this.directGpuRuns.get(runId)?.controller !== controller) return;
        this.directGpuRuns.delete(runId);
        this.wakeWorker();
      },
    };
  }

  cancelDirectLocalGpuRun(runId: string): boolean {
    const entry = this.directGpuRuns.get(runId);
    if (!entry || entry.controller.signal.aborted) return false;
    entry.onPreempt();
    entry.controller.abort();
    return true;
  }

  private preemptActiveGpuRuns(byRunId: string): void {
    for (const active of this.store.listRunningWorkItems()) {
      if (!this.cloudWorkers.has(active.workitem_id)) this.cancelWorkItem(active.workitem_id, "preempted_by_foreground_run", byRunId);
    }
    for (const task of this.store.listRunningTasks()) if (!this.cloudWorkers.has(task.task_handle)) this.cancel(task.task_handle);
    for (const [runId, entry] of this.directGpuRuns) {
      if (runId === byRunId || entry.queued || entry.controller.signal.aborted) continue;
      entry.onPreempt();
      entry.controller.abort();
    }
  }

  getWorkItem(workitemId: string): WorkItem {
    const row = this.store.getWorkItem(workitemId);
    if (!row) {
      throw new PlatformError("TASK_NOT_FOUND", `WorkItem '${workitemId}' not found`, "Use the workitem_id returned by createWorkItem.", 404);
    }
    return this.toWorkItem(row);
  }

  listWorkItems(projectId?: string): WorkItem[] {
    return this.store.listWorkItems(projectId).map((r) => this.toWorkItem(r));
  }

  listWorkItemEvents(workitemId: string, sinceSeq = 0): RunEvent[] {
    this.getWorkItem(workitemId);
    if (!Number.isSafeInteger(sinceSeq) || sinceSeq < 0) throw new PlatformError("VALIDATION_FAILED", "since must be a non-negative integer", "Use the last received event sequence number.", 400);
    return this.store.listEvents(workitemId, sinceSeq).map((event) => ({
      type: event.type as RunEvent["type"], seq: event.seq, at: event.at, payload: JSON.parse(event.payload_json),
    })) as RunEvent[];
  }

  cancelWorkItem(workitemId: string, reason = "requested", preemptedBy?: string): WorkItem {
    this.store.transaction(() => {
      const row = this.store.getWorkItem(workitemId);
      if (!row) throw new PlatformError("TASK_NOT_FOUND", `WorkItem '${workitemId}' not found`, "Use a valid WorkItem ID.", 404);
      if (!["queued", "running", "inspecting"].includes(row.status)) {
        throw new PlatformError("TASK_NOT_RUNNABLE", `WorkItem is ${row.status}`, "Only a queued or active WorkItem can be canceled; interrupted external tasks require reconciliation.", 409);
      }
      const finished = nowIso();
      if (row.current_run_id) {
        const attempt = this.store.listAttempts(workitemId).at(-1);
        if (attempt?.run_id === row.current_run_id && attempt.status === "running") {
          const snapshot = attempt.resolution_snapshot_json ? JSON.parse(attempt.resolution_snapshot_json) as Record<string, unknown> : {};
          if (runningHubUnresolved(snapshot)) {
            snapshot.runninghub_submit_state = 'unknown'; snapshot.cancel_requested = true;
            this.store.updateRunningAttemptSnapshot(attempt.attempt_id, JSON.stringify(snapshot));
            this.store.updateWorkItemStatus(workitemId, 'unknown', row.current_run_id, finished);
            this.store.insertWorkItemEvent(workitemId, 'progress', { stage: 'cloud_cancel_unconfirmed', external_task_id: snapshot.external_task_id, runninghub_submit_state: 'unknown', cancel_requested: true }, finished);
            return;
          }
          this.store.updateRunStatus(attempt.run_id, "canceled", finished);
          this.store.updateAttempt(attempt.attempt_id, "canceled", { code: null, message: null, fix: null },
            attempt.resolution_snapshot_json, [], finished);
        }
      }
      this.store.updateWorkItemStatus(workitemId, "canceled", row.current_run_id, finished);
      this.store.insertWorkItemEvent(workitemId, "canceled", { reason, ...(preemptedBy ? { preempted_by: preemptedBy } : {}) }, finished);
    });
    this.controllers.get(workitemId)?.abort();
    this.wakeWorker();
    return this.getWorkItem(workitemId);
  }

  retryWorkItem(workitemId: string, fromAttemptId?: string): WorkItem {
    this.store.transaction(() => {
      const row = this.getWorkItem(workitemId);
      if (row.project_id !== null) this.assertProjectWritable(row.project_id);
      if (!["succeeded", "failed", "canceled"].includes(row.status)) {
        throw new PlatformError("TASK_NOT_RUNNABLE", `WorkItem is in non-terminal state '${row.status}'`, "Wait for it to reach a terminal state before retrying.", 409);
      }
      const attempts = this.store.listAttempts(workitemId);
      if (attempts.length === 0 && row.status !== "canceled") {
        throw new PlatformError("TASK_NOT_RUNNABLE", `WorkItem '${workitemId}' has no attempts to retry from`, "Create a workitem first.", 409);
      }
      const stored = this.store.getWorkItem(workitemId);
      if (stored) paidGateFor(this.store)?.assertLegacySubmitAllowed(JSON.parse(stored.inputs_json) as Record<string, unknown>, stored.idempotency_key,stored.pipeline_id??undefined,stored.project_id);
      if (fromAttemptId) {
        const src = this.store.getAttempt(fromAttemptId);
        if (!src || src.workitem_id !== workitemId) {
          throw new PlatformError("TASK_NOT_FOUND", `Attempt '${fromAttemptId}' does not belong to WorkItem '${workitemId}'`, "Use an attempt_id returned by listAttempts.", 404);
        }
      }
      const at = nowIso();
      // A retry creates a fresh Run/Attempt; prior history stays immutable.
      this.store.updateWorkItemStatus(workitemId, "queued", null, at);
      this.store.insertWorkItemEvent(workitemId, "run.queued", { position: 0 }, at);
    });
    this.wakeWorker();
    return this.getWorkItem(workitemId);
  }

  /** Reconcile one interrupted provider task using its persisted external ID; never submit a new task. */
  async reconcileWorkItem(workitemId: string, signal: AbortSignal = new AbortController().signal): Promise<WorkItemRecoveryResult> {
    const row = this.store.getWorkItem(workitemId);
    if (!row) throw new PlatformError("TASK_NOT_FOUND", `WorkItem '${workitemId}' not found`, "Use a valid WorkItem ID.", 404);
    if (row.status !== "unknown" && row.status !== "reconciling") {
      throw new PlatformError("TASK_NOT_RUNNABLE", `WorkItem '${workitemId}' is ${row.status}`, "Only interrupted WorkItems can be reconciled.", 409);
    }
    const attempt = this.store.listAttempts(workitemId).at(-1);
    const snapshot = attempt?.resolution_snapshot_json ? JSON.parse(attempt.resolution_snapshot_json) as Record<string, unknown> : null;
    const taskId = snapshot?.external_task_id;
    const adapterId = snapshot?.adapter;
    if (!attempt || attempt.status !== "running" || attempt.run_id !== row.current_run_id ||
        typeof taskId !== "string" || !taskId || typeof adapterId !== "string") {
      throw new PlatformError("TASK_NOT_RUNNABLE", `WorkItem '${workitemId}' has no recoverable provider task ID`, "Inspect the original provider task manually; do not resubmit blindly.", 409);
    }
    const adapter = this.adapters.get(adapterId);
    if (!adapter?.recoverExternalTask) {
      throw new PlatformError("ADAPTER_UNAVAILABLE", `Adapter '${adapterId}' cannot reconcile external tasks`, "Keep the WorkItem in reconciling state until its provider can be checked.", 503);
    }
    const pipeline = (row.pipeline_id ?? "text-to-image") as PipelineId;
    if (adapterId === "comfyui") {
      let safeBaseUrl = false;
      try { const url = new URL(String(snapshot.comfy_base_url ?? "")); safeBaseUrl = ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash; } catch { /* Missing ownership proof stays unconfirmed. */ }
      if (snapshot.pipeline !== pipeline || typeof snapshot.client_id !== "string" || !snapshot.client_id.trim() ||
          typeof snapshot.prompt_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(snapshot.prompt_sha256) ||
          !Array.isArray(snapshot.save_image_node_ids) || snapshot.save_image_node_ids.some((id) => typeof id !== "string" || !id) || !safeBaseUrl) {
        throw new PlatformError("TASK_NOT_RUNNABLE", "本地中断任务缺少可核对的所有权快照", "核对原 client ID、prompt 摘要和后端地址，不要重新提交。", 409);
      }
    }
    const result = await adapter.recoverExternalTask(taskId, pipeline, signal, snapshot);
    if (signal.aborted) throw new PlatformError("TASK_NOT_RUNNABLE", "任务对账已停止", "服务重启后会继续查询同一外部任务。", 409);
    if (result.status === "pending") {
      return { workitem: this.getWorkItem(workitemId), provider_status: "pending", external_task_id: taskId, material_id: null };
    }
    if (result.status === "failed") {
      if (adapterId === 'runninghub') snapshot.runninghub_submit_state = 'failed';
      const finished = nowIso();
      this.store.transaction(() => {
        const current = this.store.getWorkItem(workitemId);
        if (!current || !["unknown", "reconciling"].includes(current.status) || current.current_run_id !== attempt.run_id) {
          throw new PlatformError("TASK_NOT_RUNNABLE", "WorkItem changed during reconciliation", "Reload its current status.", 409);
        }
        this.store.updateRunStatus(attempt.run_id, "failed", finished);
        this.store.updateAttempt(attempt.attempt_id, "failed", {
          code: "ADAPTER_UNAVAILABLE", message: `External task ${taskId} failed: ${result.message}`,
          fix: "Inspect the provider result before explicitly retrying.",
        }, JSON.stringify(snapshot), [], finished);
        this.store.updateWorkItemStatus(workitemId, "failed", attempt.run_id, finished);
        this.store.insertWorkItemEvent(workitemId, "failed", { code: "ADAPTER_UNAVAILABLE", message: `External task ${taskId} failed: ${result.message}`, fix: "Inspect the provider result before explicitly retrying." }, finished);
      });
      return { workitem: this.getWorkItem(workitemId), provider_status: "failed", external_task_id: taskId, material_id: null };
    }
    if (adapterId === 'runninghub') snapshot.runninghub_submit_state = 'succeeded';
    const materialId = this.commitWorkItemOutput({
      workitemId, attemptId: attempt.attempt_id, runId: attempt.run_id, projectId: row.project_id,
      pipeline, variantId: String(snapshot.variant_id ?? `${adapterId}.${pipeline}`), adapterId,
      inputs: (snapshot.generation_inputs ?? JSON.parse(row.inputs_json)) as Record<string, unknown>, liveSnapshot: snapshot,
      result: result.result, expectedRecovering: true,
    });
    if (this.recoveredWorkItemHandler) {
      try { await this.recoveredWorkItemHandler(workitemId); }
      catch (error) { console.error("[worker] recovered WorkItem graph handoff deferred", { workitem_id: workitemId, error_name: error instanceof Error ? error.name : typeof error }); }
    }
    return { workitem: this.getWorkItem(workitemId), provider_status: "succeeded", external_task_id: taskId, material_id: materialId };
  }

  listAttempts(workitemId: string): Attempt[] {
    this.getWorkItem(workitemId);
    return this.store.listAttempts(workitemId).map((r) => this.toAttempt(r));
  }

  getAttempt(attemptId: string): Attempt {
    const row = this.store.getAttempt(attemptId);
    if (!row) {
      throw new PlatformError("TASK_NOT_FOUND", `Attempt '${attemptId}' not found`, "Use an attempt_id returned by listAttempts.", 404);
    }
    return this.toAttempt(row);
  }

  // ============================================================
  // Increment A: Material Registry v2 (content-addressed)
  // ============================================================
  private toMaterialV2(row: {
    material_id: string; type_id: string; sha256: string; size_bytes: number;
    mime_type: string; storage_object_id: string; metadata_json: string;
    project_id: string | null; retention_class: string; created_at: string;
  }): MaterialDescriptor {
    return {
      material_id: row.material_id,
      type_id: row.type_id as MaterialDescriptor["type_id"],
      sha256: row.sha256,
      size_bytes: row.size_bytes,
      mime_type: row.mime_type,
      storage_object_id: row.storage_object_id,
      metadata_json: JSON.parse(row.metadata_json) as Record<string, unknown>,
      project_id: row.project_id,
      retention_class: row.retention_class as MaterialDescriptor["retention_class"],
      created_at: row.created_at,
    };
  }

  /** Write content-addressed bytes before opening the graph commit transaction. */
  stageMaterial(input: RegisterMaterialInput): MaterialDescriptor {
    const inp = RegisterMaterialInput.parse(input);
    if (inp.project_id !== null) this.assertProjectWritable(inp.project_id);
    const bytes = Buffer.from(inp.bytes_base64, "base64");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const shard = sha256.slice(0, 2);
    const dir = join(this.materialsV2Dir, shard);
    mkdirSync(dir, { recursive: true });
    const storageKey = `${shard}/${sha256}`;
    const finalPath = join(dir, sha256);
    if (!existsSync(finalPath)) {
      const tmpPath = join(this.materialsV2Dir, "tmp", `${sha256}-${randomUUID()}.part`);
      writeFileSync(tmpPath, bytes);
      renameSync(tmpPath, finalPath);
    }

    const materialId = `matv2_${randomUUID()}`;
    const now = nowIso();
    return {
      material_id: materialId,
      type_id: inp.type_id,
      sha256,
      size_bytes: bytes.length,
      mime_type: inp.mime_type,
      storage_object_id: storageKey,
      metadata_json: inp.metadata_json,
      project_id: inp.project_id,
      retention_class: inp.retention_class,
      created_at: now,
    };
  }

  /** Persist a staged descriptor; callers may group this with lineage in one SQLite transaction. */
  commitStagedMaterial(staged: MaterialDescriptor): MaterialDescriptor {
    if (staged.project_id !== null) this.assertProjectWritable(staged.project_id);
    this.store.insertMaterialV2({ ...staged, metadata_json: JSON.stringify(staged.metadata_json) });
    return staged;
  }

  registerMaterial(input: RegisterMaterialInput): MaterialDescriptor {
    const staged = this.stageMaterial(input);
    // Reuse the storage object, but preserve a distinct descriptor per project/run.
    const existing = this.store.getMaterialV2BySha(staged.sha256);
    if (existing && existing.project_id === staged.project_id && existing.mime_type === staged.mime_type &&
        existing.metadata_json === JSON.stringify(staged.metadata_json) &&
        !Object.hasOwn(staged.metadata_json, "node_run_id") && !Object.hasOwn(staged.metadata_json, "produced_by_run_id")) {
      return this.toMaterialV2(existing);
    }
    return this.commitStagedMaterial(staged);
  }

  /** Receive raw bytes with backpressure. No descriptor becomes visible until the hash and size match. */
  async registerBinaryMaterial(
    input: RegisterBinaryMaterialQueryType,
    source: AsyncIterable<Uint8Array>,
  ): Promise<MaterialDescriptor> {
    const inp = RegisterBinaryMaterialQuery.parse(input);
    if (inp.project_id !== null) this.assertProjectWritable(inp.project_id);
    const metadata = { ...(inp.name ? { name: inp.name } : {}), ...(inp.source ? { source: inp.source } : {}) };
    const metadataJson = JSON.stringify(metadata);
    const tempPath = join(this.materialsV2Dir, "tmp", `upload-${randomUUID()}.part`);
    const digest = createHash("sha256");
    let size = 0;
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        size += chunk.length;
        if (size > inp.size_bytes) {
          done(new PlatformError("VALIDATION_FAILED", "Upload is larger than the declared size", "Send the exact size and SHA-256 of the binary body.", 422));
          return;
        }
        digest.update(chunk);
        done(null, chunk);
      },
    });
    try {
      await pipeline(Readable.from(source), meter, createWriteStream(tempPath, { flags: "wx" }));
      if (size !== inp.size_bytes || digest.digest("hex") !== inp.sha256) {
        throw new PlatformError("VALIDATION_FAILED", "Upload size or SHA-256 does not match", "Check the original file and retry the complete upload.", 422);
      }
      const shard = inp.sha256.slice(0, 2);
      const dir = join(this.materialsV2Dir, shard);
      const finalPath = join(dir, inp.sha256);
      if (existsSync(finalPath)) {
        if (statSync(finalPath).size !== size) {
          throw new PlatformError("INTERNAL_ERROR", "Existing material blob has an unexpected size", "Inspect the content-addressed storage object before retrying.", 500);
        }
        const existingDigest = createHash("sha256");
        for await (const chunk of createReadStream(finalPath)) existingDigest.update(chunk);
        if (existingDigest.digest("hex") !== inp.sha256) {
          throw new PlatformError("INTERNAL_ERROR", "Existing material blob failed SHA-256 verification", "Restore or quarantine the damaged storage object before retrying.", 500);
        }
      }
      // Uploads and existing-blob verification yield; archive/purge may have happened meanwhile.
      if (inp.project_id !== null) this.assertProjectWritable(inp.project_id);
      if (!existsSync(finalPath)) { mkdirSync(dir, { recursive: true }); renameSync(tempPath, finalPath); }
      const existing = this.store.getMaterialV2BySha(inp.sha256);
      if (existing && existing.project_id === inp.project_id && existing.type_id === inp.type_id &&
          existing.mime_type === inp.mime_type && existing.retention_class === inp.retention_class && existing.metadata_json === metadataJson) {
        return this.toMaterialV2(existing);
      }
      return this.commitStagedMaterial({
        material_id: `matv2_${randomUUID()}`,
        type_id: inp.type_id,
        sha256: inp.sha256,
        size_bytes: size,
        mime_type: inp.mime_type,
        storage_object_id: `${shard}/${inp.sha256}`,
        metadata_json: metadata,
        project_id: inp.project_id,
        retention_class: inp.retention_class,
        created_at: nowIso(),
      });
    } finally {
      if (existsSync(tempPath)) unlinkSync(tempPath);
    }
  }

  getMaterialV2(materialId: string): MaterialDescriptor {
    const row = this.store.getMaterialV2(materialId);
    if (!row) {
      throw new PlatformError("TASK_NOT_FOUND", `Material '${materialId}' not found`, "Use a material_id returned by registerMaterial.", 404);
    }
    return this.toMaterialV2(row);
  }

  /** Give a migration copy its own project-owned descriptor for the same immutable bytes. */
  cloneMaterialV2(materialId: string, targetProjectId: string): MaterialDescriptor {
    this.assertProjectWritable(targetProjectId);
    this.resolveMaterialFile(materialId);
    const source = this.store.getMaterialV2(materialId);
    if (!source) throw new PlatformError("TASK_NOT_FOUND", `Material '${materialId}' not found`, "Check source project assets before migrating.", 404);
    const blobPath = join(this.materialsV2Dir, source.storage_object_id);
    if (!existsSync(blobPath)) throw new PlatformError("TASK_NOT_FOUND", `Material bytes for '${materialId}' are missing`, "Restore the source asset before migrating.", 404);
    const clone = {
      ...source,
      material_id: `matv2_${randomUUID()}`,
      project_id: targetProjectId,
      retention_class: "project",
      metadata_json: JSON.stringify({ ...JSON.parse(source.metadata_json), migrated_from_material_id: materialId, migrated_from_project_id: source.project_id }),
      created_at: nowIso(),
    };
    this.store.insertMaterialV2(clone);
    return this.toMaterialV2(clone);
  }

  /** Resolve the same registered file for buffered tools and streaming HTTP readers. */
  resolveMaterialFile(materialId: string): { path: string; mime: string; sha256: string } {
    if (generatedOutputExpired(this.store, materialId)) throw new PlatformError("MATERIAL_NOT_FOUND", "生成产物已超过 7 天保存期并清理", "重新生成；已保存的素材包和资产不受影响。", 410);
    const row = this.store.getMaterialV2(materialId);
    if (!row) {
      const legacy = this.store.getMaterial(materialId);
      if (legacy) return { path: legacy.path, mime: legacy.kind, sha256: legacy.sha256 };
      throw new PlatformError("TASK_NOT_FOUND", `Material '${materialId}' not found`, "Use a material_id returned by registerMaterial.", 404);
    }
    return { path: join(this.materialsV2Dir, row.storage_object_id), mime: row.mime_type, sha256: row.sha256 };
  }

  /** Read the raw bytes of a content-addressed v2 material (for staging inputs). */
  readMaterialV2Bytes(materialId: string): { bytes: Buffer; mime: string } {
    const file = this.resolveMaterialFile(materialId);
    return { bytes: readFileSync(file.path), mime: file.mime };
  }

  listMaterialsV2(projectId?: string, typeId?: string, options: Omit<ListMaterialsV2Query, 'project_id' | 'type_id'> = {}): MaterialDescriptor[] {
    const query = ListMaterialsV2Query.parse({ ...options, project_id: projectId, type_id: typeId });
    return this.store.listMaterialsV2(query.project_id, query.type_id, query).map((r) => this.toMaterialV2(r));
  }

  getLineage(materialId: string): Lineage {
    // Ensure the material exists.
    this.getMaterialV2(materialId);
    const row = this.store.getLineage(materialId);
    if (!row) {
      // Externally registered blobs have no lineage yet.
      return {
        lineage_id: `lin_${materialId}`,
        material_id: materialId,
        derived_from: [],
        produced_by: null,
        input_bindings: {},
      };
    }
    return {
      lineage_id: row.lineage_id,
      material_id: row.material_id,
      derived_from: JSON.parse(row.derived_from) as string[],
      produced_by: row.produced_by,
      input_bindings: JSON.parse(row.input_bindings) as Record<string, unknown>,
    };
  }

  bindMaterial(projectId: string, materialId: string, role: MaterialBinding["role"], label: string): MaterialBinding {
    this.assertProjectWritable(projectId);
    const material = this.getMaterialV2(materialId);
    this.resolveMaterialFile(materialId);
    if (material.project_id !== null && material.project_id !== projectId) {
      throw new PlatformError("GRAPH_INVALID", `素材 '${materialId}' 属于其他项目`, "先将素材复制到当前项目，再进行绑定。", 422);
    }
    const row = {
      binding_id: `bind_${randomUUID()}`,
      project_id: projectId,
      material_id: materialId,
      role,
      label,
      created_at: nowIso(),
    };
    this.store.insertBinding(row);
    return row;
  }

  listBindings(projectId: string): MaterialBinding[] {
    this.requireProject(projectId);
    return this.store.listBindings(projectId).map((r) => ({
      binding_id: r.binding_id,
      project_id: r.project_id,
      material_id: r.material_id,
      role: r.role as MaterialBinding["role"],
      label: r.label,
      created_at: r.created_at,
    }));
  }

  listProfiles(): ExecutionProfile[] {
    return this.store.listProfiles().map((r) => ({
      profile_id: r.profile_id,
      pipeline_id: r.pipeline_id as ExecutionProfile["pipeline_id"],
      locked_fields: JSON.parse(r.locked_fields) as Record<string, unknown>,
      tunable_fields: JSON.parse(r.tunable_fields) as Record<string, unknown>,
      model_revision: r.model_revision,
      asset_bundle: JSON.parse(r.asset_bundle) as string[],
      workflow_revision: r.workflow_revision,
      version: r.version,
    }));
  }

  getProfile(profileId: string): ExecutionProfile {
    const row = this.store.getProfile(profileId);
    if (!row) {
      throw new PlatformError("TASK_NOT_FOUND", `Profile '${profileId}' not found`, "Use listProfiles to discover available profiles.", 404);
    }
    return {
      profile_id: row.profile_id,
      pipeline_id: row.pipeline_id as ExecutionProfile["pipeline_id"],
      locked_fields: JSON.parse(row.locked_fields) as Record<string, unknown>,
      tunable_fields: JSON.parse(row.tunable_fields) as Record<string, unknown>,
      model_revision: row.model_revision,
      asset_bundle: JSON.parse(row.asset_bundle) as string[],
      workflow_revision: row.workflow_revision,
      version: row.version,
    };
  }

  // ---------- internals ----------
  private appendEvent(handle: string, type: string, payload: Record<string, unknown>): void {
    const stage=type==='run.queued'?'queued':type==='run.started'?'preparing':type==='artifact_ready'?'saving':type==='succeeded'?'completed':type==='canceled'?'canceled':type==='failed'?(payload.reason==='RUNNINGHUB_SUBMISSION_UNKNOWN'?'reconciling':'failed'):null;
    if(stage)recordExecutionProgress(this.store,`workitem:${handle}`,{stage});
    const seq = this.store.nextSeq(handle);
    this.store.insertEvent({
      id: 0,
      task_handle: handle,
      seq,
      type,
      payload_json: JSON.stringify(payload),
      at: nowIso(),
    });
  }

  private wakeWorker(): void {
    this.workerWake();
  }

  /** Local GPU work stays serial; cloud execution shares the durable site queues. */
  startWorker(): void {
    if (this.workerRunning) return;
    this.workerRunning = true;
    void this.loop();
    this.dispatchCloudWork();
    this.cloudWorkerTimer = setInterval(() => this.dispatchCloudWork(), 1000);
    this.cloudWorkerTimer.unref?.();
    // Provider reconciliation is read-only until an existing task reaches a terminal state.
    // Keep it separate from the GPU queue so a slow cloud poll cannot stall local work.
    void this.recoverOneInterruptedWorkItem();
    this.recoveryTimer = setInterval(() => void this.recoverOneInterruptedWorkItem(), 5000);
    this.recoveryTimer.unref?.();
  }

  stopWorker(): void {
    this.workerRunning = false;
    if (this.cloudWorkerTimer) clearInterval(this.cloudWorkerTimer);
    this.cloudWorkerTimer = null;
    this.workerWake();
    this.recoveryAbort?.abort();
    if (this.recoveryTimer) clearInterval(this.recoveryTimer);
    this.recoveryTimer = null;
  }

  /** Revisit one recoverable external task at a time; never create a new provider task. */
  private async recoverOneInterruptedWorkItem(): Promise<void> {
    if (!this.workerRunning || this.recoveryInFlight) return;
    this.recoveryInFlight = true;
    try {
      for (const row of this.store.listInterruptedWorkItems()) {
        if ((this.nextRecoveryAt.get(row.workitem_id) ?? 0) > Date.now()) continue;
        const attempt = this.store.listAttempts(row.workitem_id).at(-1);
        let snapshot: Record<string, unknown> | null = null;
        try { snapshot = attempt?.resolution_snapshot_json ? JSON.parse(attempt.resolution_snapshot_json) as Record<string, unknown> : null; }
        catch { /* Keep malformed historical snapshots for manual inspection. */ }
        const taskId = snapshot?.external_task_id;
        const adapterId = snapshot?.adapter;
        if (attempt?.status !== "running" || typeof taskId !== "string" || !taskId || typeof adapterId !== "string" ||
            !this.adapters.get(adapterId)?.recoverExternalTask) {
          // A task without an external ID may have been submitted; never retry it automatically.
          this.nextRecoveryAt.set(row.workitem_id, Date.now() + 60_000);
          continue;
        }
        try {
          const controller = new AbortController();
          this.recoveryAbort = controller;
          const result = await this.reconcileWorkItem(row.workitem_id, controller.signal);
          if (result.provider_status === "pending") this.nextRecoveryAt.set(row.workitem_id, Date.now() + 30_000);
          else this.nextRecoveryAt.delete(row.workitem_id);
        } catch (error) {
          this.nextRecoveryAt.set(row.workitem_id, Date.now() + 60_000);
          if (this.workerRunning) console.error("[worker] interrupted provider task reconciliation deferred", {
              workitem_id: row.workitem_id,
              error_name: error instanceof Error ? error.name : typeof error,
            });
        } finally {
          this.recoveryAbort = null;
        }
        break;
      }
    } finally {
      this.recoveryInFlight = false;
    }
  }

  /**
   * Multi-project fair selection.
   *
   * Eligible = queued workitems whose project is active and has not exhausted
   * max_active_runs. Among eligible candidates:
   *   1. highest project priority wins (workitems without a project are lowest);
   *   2. within the winning priority tier, round-robin across projects so a
   *      project that flooded the queue cannot starve the others;
   *   3. within a project, earliest created_at wins.
   *
   * The GPU lease is serial (concurrency 1) so this picks exactly one workitem.
   */
  private nextQueuedWorkItemFair(): ReturnType<Store["nextQueuedWorkItem"]> {
    const rows = this.store.listQueuedWorkItemsWithProject();
    // Filter to eligible (project not archived + under active-run cap).
    const eligible = rows.filter((r) => {
      if (this.runningHubRegion(r.pipeline_id ?? "text-to-image", JSON.parse(r.inputs_json))) return false;
      if (r.project_id == null) return true; // legacy / project-less workitems still run
      if (r.project_status !== "active") return false;
      const active = this.store.listRunningWorkItems().filter(w => w.project_id === r.project_id && !this.cloudWorkers.has(w.workitem_id)).length;
      const cap = r.project_max_active_runs ?? 1;
      return active < cap;
    });
    if (eligible.length === 0) return undefined;

    // A user-clicked local run outranks the normal project queue. Newest click wins.
    const foreground = eligible.filter((r) => {
      const input = JSON.parse(r.inputs_json) as Record<string, unknown>;
      return input._runtime_priority === "foreground" && input.preferred_backend === "comfyui";
    });
    if (foreground.length) return foreground[foreground.length - 1]!;

    // Priority bucket: higher wins. project-less workitems get priority -1.
    const prio = (r: (typeof eligible)[number]) => r.project_priority ?? -1;
    const maxPrio = Math.max(...eligible.map(prio));
    const topTier = eligible.filter((r) => prio(r) === maxPrio);

    // Round-robin within the top tier: distinct projects, rotate after lastScheduledProject.
    const projectsInTier = [...new Set(topTier.map((r) => r.project_id ?? "__none__"))];
    if (projectsInTier.length <= 1) {
      const chosen = topTier[0]!;
      this.lastScheduledProject = chosen.project_id;
      return chosen;
    }
    // Rotate: pick the first project whose index comes after lastScheduledProject.
    const startIdx = this.lastScheduledProject
      ? (projectsInTier.indexOf(this.lastScheduledProject) + 1) % projectsInTier.length
      : 0;
    for (let i = 0; i < projectsInTier.length; i++) {
      const projKey = projectsInTier[(startIdx + i) % projectsInTier.length]!;
      const candidate = topTier.find((r) => (r.project_id ?? "__none__") === projKey);
      if (candidate) {
        this.lastScheduledProject = candidate.project_id;
        return candidate;
      }
    }
    const fallback = topTier[0]!;
    this.lastScheduledProject = fallback.project_id;
    return fallback;
  }

  /** Scheduler introspection: per-project active/queued counts + rotation state. */
  getSchedulerState(): {
    resources: { gpu_concurrency: number };
    last_scheduled_project: string | null;
    projects: {
      project_id: string; name: string; priority: number;
      active_runs: number; queued_runs: number;
      max_active_runs: number; max_queued_runs: number;
    }[];
  } {
    const projects = this.store.listProjects({ includeDebug: true }).map((p) => {
      const active = this.store.countActiveRunsByProject(p.project_id);
      const queued = this.store.countQueuedByProject(p.project_id);
      return {
        project_id: p.project_id,
        name: p.name,
        priority: p.priority,
        active_runs: active,
        queued_runs: queued,
        max_active_runs: p.max_active_runs,
        max_queued_runs: p.max_queued_runs,
      };
    });
    return {
      resources: { gpu_concurrency: 1 },
      last_scheduled_project: this.lastScheduledProject,
      projects,
    };
  }

  private runningHubRegion(pipeline: string, inputs: Record<string, unknown>): string | null {
    try {
      const resolved = this.resolveBackend(pipeline, inputs);
      if (resolved.adapterId !== 'runninghub') return null;
      const adapter = resolved.adapter as ExecutionAdapter & { client?: { baseUrl: string } };
      return adapter.client && new URL(adapter.client.baseUrl).hostname.endsWith('.cn') ? 'cn' : 'international';
    } catch { return null; } // Normal worker records invalid routing as a task failure.
  }

  private dispatchCloudWork(): void {
    if (!this.workerRunning || isRuntimeRestartFence(this.store) || this.cloudWorkers.size >= 2 * RUNNINGHUB_SITE_CONCURRENCY) return; // the cap is per site (below); this only skips the scan when both sites are full
    const candidates = [
      ...this.store.listQueuedWorkItemsWithProject().filter(row => !row.project_id || row.project_status === 'active').map(row => ({ id: row.workitem_id, region: this.runningHubRegion(row.pipeline_id ?? 'text-to-image', JSON.parse(row.inputs_json)), run: () => this.runWorkItem(row) })),
      ...(this.store.db.prepare("SELECT * FROM tasks WHERE status='queued' ORDER BY created_at,task_handle").all() as unknown as TaskRow[]).map(row => ({ id: row.task_handle, region: this.runningHubRegion(row.pipeline, JSON.parse(row.inputs_json)), run: () => this.runOne(row.task_handle) })),
    ];
    for (const task of candidates) {
      if (!task.region || this.cloudWorkers.has(task.id) || [...this.cloudWorkers.values()].filter(region => region === task.region).length >= RUNNINGHUB_SITE_CONCURRENCY) continue;
      this.cloudWorkers.set(task.id, task.region);
      void task.run().catch(error => console.error('[worker] cloud execution failed', error)).finally(() => { this.cloudWorkers.delete(task.id); });
    }
  }

  private async loop(): Promise<void> {
    while (this.workerRunning) {
      if (this.directGpuRuns.size > 0) {
        await new Promise<void>((resolve) => {
          this.workerWake = resolve;
          setTimeout(resolve, 5000);
        });
        continue;
      }
      // Increment-D fair scheduler: project-aware priority + round-robin.
      const wi = this.nextQueuedWorkItemFair();
      if (wi) {
        try {
          await this.runWorkItem(wi);
        } catch (e) {
          console.error("[worker] unexpected workitem error", e);
        }
        continue;
      }
      const task = (this.store.db.prepare("SELECT * FROM tasks WHERE status='queued' ORDER BY created_at,task_handle").all() as unknown as TaskRow[])
        .find(row => !this.runningHubRegion(row.pipeline, JSON.parse(row.inputs_json)));
      if (task) {
        try {
          await this.runOne(task.task_handle);
        } catch (e) {
          // Defensive: runOne handles its own errors; this must never kill the loop.
          console.error("[worker] unexpected error", e);
        }
        continue;
      }
      await new Promise<void>((resolve) => {
        this.workerWake = resolve;
        setTimeout(resolve, 5000); // safety poll
      });
    }
  }

  private async runCloudAdapter(adapter: ExecutionAdapter, ctx: AdapterRunContext, owner: 'attempt' | 'task', id: string): Promise<AdapterRunResult> {
    for (;;) {
      try { return await adapter.run(ctx); }
      catch (error) {
        // Only a complete provider rejection proves that retrying cannot duplicate a paid task.
        if (!(error instanceof RunningHubQueueRejectedError)) throw error;
        cloudQueueFor(this.store).defer(`${owner}:${id}`);
        ctx.emit({ type: 'progress', payload: { stage: 'cloud_task_queued' } });
        await delay(1000, undefined, { signal: ctx.signal });
        await cloudQueueFor(this.store).acquire(owner, id, this.runningHubRegion(ctx.pipeline, ctx.inputs) === 'cn' ? 'cn' : 'international', () => {}, ctx.signal);
      }
    }
  }

  private async runOne(handle: string): Promise<void> {
    const row = this.store.getTaskByHandle(handle);
    if (!row || row.status !== "queued") return;

    const runId = `run_${randomUUID()}`;
    const now = nowIso();
    const inputs = JSON.parse(row.inputs_json) as Record<string, unknown>;
    const output = JSON.parse(row.output_json);
    let resolved: ReturnType<RuntimeService["resolveBackend"]>;
    try {
      resolved = this.resolveBackend(row.pipeline, inputs);
      this.store.insertResolution({
        run_id: runId,
        task_handle: handle,
        adapter_id: resolved.adapterId,
        variant_id: resolved.variantId,
        profile_ref: (inputs.profile_ref as string | undefined) ?? null,
        effective_config_json: resolved.effectiveConfig ? JSON.stringify(resolved.effectiveConfig) : null,
        created_at: now,
      });
    } catch (e: any) {
      const code: string = e?.code ?? "INTERNAL_ERROR";
      const message: string = e?.message ?? String(e);
      const fix: string = e?.fix ?? "Fix the request configuration and resubmit with a new idempotency key.";
      this.store.updateTaskStatus(handle, "failed", runId, { code, message, fix }, now);
      this.appendEvent(handle, "failed", { code, message, fix });
      return;
    }
    this.store.updateTaskStatus(handle, "running", runId, { code: null, message: null, fix: null }, now);
    this.appendEvent(handle, "run.started", { run_id: runId });

    const ctrl = new AbortController();
    this.controllers.set(handle, ctrl);
    const { adapter } = resolved;
    const cloudSnapshot: Record<string, unknown> = { adapter: resolved.adapterId };
    const releaseLiveCreate = resolved.adapterId === 'runninghub' ? holdLiveCreate(`task:${handle}`) : () => {};
    const ctx: AdapterRunContext = {
      taskHandle: handle,
      runId,
      pipeline: row.pipeline as any,
      tier: row.tier as any,
      inputs,
      output,
      signal: ctrl.signal,
      emit: (evt) => {
        const payload = (evt as any).payload ?? {};
        if (resolved.adapterId === 'runninghub' && evt.type === 'progress') payload.runninghub_region = this.runningHubRegion(row.pipeline, inputs);
        if (resolved.adapterId === 'runninghub' && evt.type === 'progress' && RH_SUBMIT_STATES.has(String(payload.runninghub_submit_state))) {
          cloudSnapshot.runninghub_submit_state = payload.runninghub_submit_state;
          cloudQueueFor(this.store).observe(`task:${handle}`, payload.runninghub_submit_state);
          if (typeof payload.external_task_id === 'string' && payload.external_task_id) cloudSnapshot.external_task_id = payload.external_task_id;
        }
        if (evt.type === 'progress') {
          const stage=adapterExecutionStage(payload.stage);
          if (stage) {
            const raw=payload.execution_activity as Record<string,unknown>|undefined;
            const activity={stage,...(raw?.completed!==undefined&&raw?.total!==undefined?{completed:Number(raw.completed),total:Number(raw.total),unit:'steps' as const}:{}),...(typeof raw?.step_key==='string'?{step_key:raw.step_key}: {})};
            recordExecutionProgress(this.store, `workitem:${handle}`, activity);
            const key=row.idempotency_key;
            if (key.startsWith('graph_')) recordExecutionProgress(this.store, `node:${key.slice(6)}`, activity);
          }
        }
        this.appendEvent(handle, evt.type, payload);
      },
    };

    try {
      const prepared = await enhanceLegacyPrompt(this, typeof inputs.project_id === 'string' ? inputs.project_id : null, `task:${handle}`, row.pipeline, inputs, resolved);
      if (prepared) {
        ctx.inputs = prepared.inputs;
        this.appendEvent(handle, 'progress', { stage: 'prompt_enhanced', ...prepared });
      }
      ctrl.signal.throwIfAborted();
      if (resolved.adapterId === "comfyui") await this.ensureLocalGpuReady(ctrl.signal);
      // Legacy RunningHubAdapter: the only create site without a provider receipt. enforce refuses here (the task fails with PAID_*); audit records.
      if (resolved.adapterId === "runninghub") {
        this.appendEvent(handle, 'progress', { stage: 'cloud_task_queued' });
        await cloudQueueFor(this.store).acquire('task', handle, this.runningHubRegion(row.pipeline, inputs) === 'cn' ? 'cn' : 'international', () => {}, ctrl.signal);
      }
      if (resolved.adapterId === "runninghub") paidGateFor(this.store)?.admitLegacy({ project_id: null, submission_id: `task:${handle}`, idempotency_key: row.idempotency_key,pipeline:row.pipeline });
      const result = resolved.adapterId === 'runninghub' ? await this.runCloudAdapter(adapter, ctx, 'task', handle) : await adapter.run(ctx);
      if (ctrl.signal.aborted) {
        if (runningHubUnresolved(cloudSnapshot)) throw new Error('RunningHub cancellation outcome requires reconciliation');
        this.store.updateTaskStatus(handle, "canceled", runId, { code: null, message: null, fix: null }, nowIso());
        this.appendEvent(handle, "canceled", { reason: "requested" });
        return;
      }
      // Atomic material write: temp file in same dir, then rename.
      const ext = result.kind === "image/png" ? "png" : result.kind === "image/jpeg" ? "jpg" : "bin";
      const materialId = `mat_${randomUUID()}`;
      const finalPath = join(this.materialsDir, `${materialId}.${ext}`);
      const tmpPath = join(this.materialsDir, "tmp", `${materialId}.part`);
      writeFileSync(tmpPath, result.bytes);
      renameSync(tmpPath, finalPath);

      // Readability check: reopen and verify PNG magic bytes for image kinds.
      const check = readFileSync(finalPath);
      if (result.kind === "image/png") {
        const magic = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
        if (!check.subarray(0, 4).equals(magic)) {
          throw new PlatformError("INTERNAL_ERROR", "Material failed readability check", "Adapter produced a non-PNG byte stream for an image/png output.", 500);
        }
      }
      const sha256 = createHash("sha256").update(check).digest("hex");

      this.store.insertMaterial({
        material_id: materialId,
        task_handle: handle,
        kind: result.kind,
        path: finalPath,
        size_bytes: check.length,
        sha256,
        created_at: nowIso(),
      });
      this.appendEvent(handle, "artifact_ready", { material_id: materialId, kind: result.kind, size_bytes: check.length });
      this.appendEvent(handle, "succeeded", { material_id: materialId });
      this.store.updateTaskStatus(handle, "succeeded", runId, { code: null, message: null, fix: null }, nowIso());
    } catch (e: any) {
      const code: string = e?.code ?? "INTERNAL_ERROR";
      const message: string = e?.message ?? String(e);
      const fix: string = e?.fix ?? "Inspect the error and retry; contact platform if persistent.";
      if (runningHubUnresolved(cloudSnapshot)) {
        const unknown = runningHubUnknown(cloudSnapshot.external_task_id);
        this.store.updateTaskStatus(handle, 'failed', runId, unknown, nowIso());
        this.appendEvent(handle, 'failed', { ...unknown, reason: 'RUNNINGHUB_SUBMISSION_UNKNOWN' });
      } else if (ctrl.signal.aborted) {
        this.store.updateTaskStatus(handle, "canceled", runId, { code: null, message: null, fix: null }, nowIso());
        this.appendEvent(handle, "canceled", { reason: "requested" });
      } else {
        this.store.updateTaskStatus(handle, "failed", runId, { code, message, fix }, nowIso());
        this.appendEvent(handle, "failed", { code, message, fix });
      }
    } finally {
      releaseLiveCreate();
      if (resolved.adapterId === 'runninghub') cloudQueueFor(this.store).finish(`task:${handle}`, cloudSnapshot.runninghub_submit_state);
      this.controllers.delete(handle);
    }
  }

  /**
   * Execute one queued WorkItem as a fresh Attempt + Run. Retries never mutate
   * history: a requeued WorkItem picks up max(attempt_number)+1 and links
   * parent_attempt_id to the previous attempt.
   */
  private async runWorkItem(row: {
    workitem_id: string; project_id: string | null; intent: string;
    pipeline_id: string | null; recipe_id: string | null;
    inputs_json: string; output_json: string; idempotency_key: string;
    status: string; current_run_id: string | null;
    created_at: string; updated_at: string;
  }): Promise<void> {
    const workitemId = row.workitem_id;
    const now = nowIso();
    const attemptNumber = this.store.maxAttemptNumber(workitemId) + 1;
    const prior = this.store.listAttempts(workitemId);
    const parentAttempt = prior.length > 0 ? prior[prior.length - 1]! : undefined;

    const runId = `run_${randomUUID()}`;
    const attemptId = `att_${randomUUID()}`;
    const inputs = JSON.parse(row.inputs_json) as Record<string, unknown>;
    const output = JSON.parse(row.output_json) as Record<string, unknown>;

    const run = {
      run_id: runId,
      workitem_id: workitemId,
      attempt_number: attemptNumber,
      status: "running",
      started_at: now,
      finished_at: null,
    };
    const attempt = {
      attempt_id: attemptId,
      workitem_id: workitemId,
      run_id: runId,
      attempt_number: attemptNumber,
      parent_attempt_id: parentAttempt?.attempt_id ?? null,
      status: "running",
      error_code: null,
      error_message: null,
      error_fix: null,
      resolution_snapshot_json: null,
      input_material_refs: JSON.stringify(this.extractInputMaterialRefs(inputs)),
      output_material_ids: JSON.stringify([] as string[]),
      created_at: now,
      finished_at: null,
    };
    if (!this.store.claimQueuedWorkItem(workitemId, run, attempt, now)) return;

    const pipeline = (row.pipeline_id ?? "text-to-image") as string;
    let resolved: ReturnType<RuntimeService["resolveBackend"]>;
    try {
      resolved = this.resolveBackend(pipeline, inputs);
    } catch (e: any) {
      const code = ErrorCode.safeParse(e?.code).success ? e.code as string : "INTERNAL_ERROR";
      const message: string = e?.message ?? String(e);
      const fix: string = e?.fix ?? "Fix the workitem inputs and retry.";
      const finished = nowIso();
      this.store.transaction(() => {
        this.store.updateRunStatus(runId, "failed", finished);
        this.store.updateAttempt(attemptId, "failed", { code, message, fix }, null, [], finished);
        this.store.updateWorkItemStatus(workitemId, "failed", runId, finished);
        this.store.insertWorkItemEvent(workitemId, "failed", { code, message, fix }, finished);
      });
      return;
    }

    const liveSnapshot: Record<string, unknown> = {
      run_id: runId,
      workitem_id: workitemId,
      pipeline,
      variant_id: resolved.variantId,
      adapter: resolved.adapterId,
      ...(resolved.adapterId === 'runninghub' ? { runninghub_region: this.runningHubRegion(pipeline, inputs) } : {}),
      last_stage: "resolved",
    };
    this.store.updateRunningAttemptSnapshot(attemptId, JSON.stringify(liveSnapshot));
    const ctrl = new AbortController();
    this.controllers.set(workitemId, ctrl);
    const releaseLiveCreate = resolved.adapterId === 'runninghub' ? holdLiveCreate(`attempt:${attemptId}`) : () => {};
    try {
      const ctx: AdapterRunContext = {
        taskHandle: workitemId,
        runId,
        pipeline: pipeline as any,
        tier: "fast" as any,
        inputs: inputs as any,
        output: output as any,
        signal: ctrl.signal,
        emit: (event) => {
          if (event.type !== "progress") return;
          const incoming = event.payload as { stage: string; external_task_id?: string; runninghub_submit_state?: unknown; client_id?: unknown; prompt_sha256?: unknown; save_image_node_ids?: unknown; comfy_base_url?: unknown };
          const progress: Record<string, unknown> = { stage: incoming.stage };
          if (typeof incoming.external_task_id === "string" && incoming.external_task_id) progress.external_task_id = incoming.external_task_id;
          if (resolved.adapterId === 'runninghub' && RH_SUBMIT_STATES.has(String(incoming.runninghub_submit_state))) progress.runninghub_submit_state = incoming.runninghub_submit_state;
          if (typeof incoming.client_id === "string" && incoming.client_id.trim()) progress.client_id = incoming.client_id;
          if (typeof incoming.prompt_sha256 === "string" && /^[a-f0-9]{64}$/.test(incoming.prompt_sha256)) progress.prompt_sha256 = incoming.prompt_sha256;
          if (Array.isArray(incoming.save_image_node_ids) && incoming.save_image_node_ids.every((id) => typeof id === "string" && id)) progress.save_image_node_ids = [...incoming.save_image_node_ids];
          if (typeof incoming.comfy_base_url === "string") {
            try { const url = new URL(incoming.comfy_base_url); if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash) progress.comfy_base_url = incoming.comfy_base_url; } catch { /* Do not persist credentials or malformed provider URLs. */ }
          }
          liveSnapshot.last_stage = progress.stage;
          if (progress.external_task_id) liveSnapshot.external_task_id = progress.external_task_id;
          for (const field of ["client_id", "prompt_sha256", "save_image_node_ids", "comfy_base_url", 'runninghub_submit_state']) if (progress[field] !== undefined) liveSnapshot[field] = progress[field];
          if (resolved.adapterId === 'runninghub') cloudQueueFor(this.store).observe(`attempt:${attemptId}`, progress.runninghub_submit_state);
          this.store.transaction(() => {
            const current = this.store.getWorkItem(workitemId);
            if (!current || !['running', 'unknown'].includes(current.status) || current.current_run_id !== runId) return;
            if (this.store.updateRunningAttemptSnapshot(attemptId, JSON.stringify(liveSnapshot))) {
              this.store.insertWorkItemEvent(workitemId, "progress", progress, nowIso());
            }
          });
        },
      };
      if (this.store.getWorkItem(workitemId)?.status === "canceled") ctrl.abort();
      if (ctrl.signal.aborted) { this.finishCanceledWorkItem(workitemId, runId, attemptId, liveSnapshot); return; }
      const prepared = await enhanceLegacyPrompt(this, row.project_id, `workitem:${workitemId}`, pipeline, inputs, resolved);
      if (prepared) {
        Object.assign(inputs, prepared.inputs);
        liveSnapshot.generation_inputs = prepared.inputs;
        liveSnapshot.prompt_enhancements = prepared.prompt_enhancements;
        this.store.updateRunningAttemptSnapshot(attemptId, JSON.stringify(liveSnapshot));
      }
      ctrl.signal.throwIfAborted();
      if (resolved.adapterId === "comfyui") await this.ensureLocalGpuReady(ctrl.signal);
      // Legacy RunningHubAdapter (also graph-originated generated-media work items, whose `graph_<run>` key resolves to their job's authorization).
      if (resolved.adapterId === "runninghub") {
        ctx.emit({ type: 'progress', payload: { stage: 'cloud_task_queued' } });
        await cloudQueueFor(this.store).acquire('attempt', attemptId, this.runningHubRegion(pipeline, inputs) === 'cn' ? 'cn' : 'international', () => {}, ctrl.signal);
      }
      if (resolved.adapterId === "runninghub") paidGateFor(this.store)?.admitLegacy({ project_id: row.project_id, submission_id: `attempt:${attemptId}`, idempotency_key: row.idempotency_key,pipeline });
      const result = resolved.adapterId === 'runninghub' ? await this.runCloudAdapter(resolved.adapter, ctx, 'attempt', attemptId) : await resolved.adapter.run(ctx);
      if (ctrl.signal.aborted) {
        if (runningHubUnresolved(liveSnapshot)) throw new Error('RunningHub cancellation outcome requires reconciliation');
        this.finishCanceledWorkItem(workitemId, runId, attemptId, liveSnapshot);
        return;
      }

      this.commitWorkItemOutput({ workitemId, attemptId, runId, projectId: row.project_id,
        pipeline, variantId: resolved.variantId, adapterId: resolved.adapterId, inputs, liveSnapshot, result });
    } catch (e: any) {
      const code = ErrorCode.safeParse(e?.code).success ? e.code as string : "INTERNAL_ERROR";
      const message: string = e?.message ?? String(e);
      const fix: string = e?.fix ?? "Inspect the error and retry the workitem.";
      const finished = nowIso();
      if (runningHubUnresolved(liveSnapshot)) {
        const unknown = runningHubUnknown(liveSnapshot.external_task_id);
        liveSnapshot.runninghub_submit_state = 'unknown';
        if (ctrl.signal.aborted) liveSnapshot.cancel_requested = true;
        this.store.transaction(() => {
          const current = this.store.getWorkItem(workitemId);
          if (!current || current.current_run_id !== runId || !['running', 'unknown', 'canceled'].includes(current.status)) return;
          this.store.updateRunStatus(runId, 'running', null);
          this.store.db.prepare("UPDATE attempts SET status='running',error_code=?,error_message=?,error_fix=?,resolution_snapshot_json=?,finished_at=NULL WHERE attempt_id=?")
            .run(unknown.code, unknown.message, unknown.fix, JSON.stringify(liveSnapshot), attemptId);
          this.store.updateWorkItemStatus(workitemId, 'unknown', runId, finished);
          this.store.insertWorkItemEvent(workitemId, 'progress', { stage: 'cloud_task_outcome_unknown', runninghub_submit_state: 'unknown', external_task_id: liveSnapshot.external_task_id, ...unknown }, finished);
        });
      } else if (ctrl.signal.aborted) {
        this.finishCanceledWorkItem(workitemId, runId, attemptId, liveSnapshot);
      } else {
        this.store.transaction(() => {
          this.store.updateRunStatus(runId, "failed", finished);
          this.store.updateAttempt(attemptId, "failed", { code, message, fix }, JSON.stringify(liveSnapshot), [], finished);
          this.store.updateWorkItemStatus(workitemId, "failed", runId, finished);
          this.store.insertWorkItemEvent(workitemId, "failed", { code, message, fix }, finished);
        });
      }
    } finally {
      releaseLiveCreate();
      if (resolved.adapterId === 'runninghub') cloudQueueFor(this.store).finish(`attempt:${attemptId}`, liveSnapshot.runninghub_submit_state);
      this.controllers.delete(workitemId);

    }
  }

  private finishCanceledWorkItem(workitemId: string, runId: string, attemptId: string, snapshot: Record<string, unknown>): void {
    this.store.transaction(() => {
      const current = this.store.getWorkItem(workitemId);
      if (!current || !["running", "canceled", "unknown"].includes(current.status)) return;
      const finished = nowIso();
      this.store.updateRunStatus(runId, "canceled", finished);
      this.store.updateAttempt(attemptId, "canceled", { code: null, message: null, fix: null }, JSON.stringify(snapshot), [], finished);
      if (current.status !== "canceled") {
        this.store.updateWorkItemStatus(workitemId, "canceled", runId, finished);
        this.store.insertWorkItemEvent(workitemId, "canceled", { reason: "requested" }, finished);
      }
    });
  }

  private commitWorkItemOutput(input: {
    workitemId: string; attemptId: string; runId: string; projectId: string | null;
    pipeline: string; variantId: string; adapterId: string; inputs: Record<string, unknown>;
    liveSnapshot: Record<string, unknown>; result: AdapterRunResult; expectedRecovering?: boolean;
  }): string {
    const typeId = input.result.kind.startsWith("video") ? "video" : input.result.kind.startsWith("audio") ? "audio" : "image";
    const descriptor = this.stageMaterial({
      type_id: typeId as "image",
      mime_type: input.result.kind,
      bytes_base64: Buffer.from(input.result.bytes).toString("base64"),
      retention_class: "project",
      project_id: input.projectId,
      metadata_json: {
        produced_by_run_id: input.runId,
        pipeline: input.pipeline,
        variant_id: input.variantId,
        adapter: input.adapterId,
        ...(input.result.metadata ?? {}),
      },
    });
    const snapshot = { ...input.liveSnapshot, material_id: descriptor.material_id };
    const finished = nowIso();
    this.store.transaction(() => {
      const current = this.store.getWorkItem(input.workitemId);
      const allowed = input.expectedRecovering ? ["unknown", "reconciling"] : ["running"];
      if (!current || !allowed.includes(current.status) || current.current_run_id !== input.runId) {
        throw new PlatformError("TASK_NOT_RUNNABLE", "WorkItem changed before output commit", "Reload its current status.", 409);
      }
      this.commitStagedMaterial(descriptor);
      this.store.insertLineage({
        lineage_id: `lin_${randomUUID()}`,
        material_id: descriptor.material_id,
        derived_from: JSON.stringify(this.extractInputMaterialRefs(input.inputs)),
        produced_by: input.runId,
        input_bindings: JSON.stringify(this.buildInputBindings(input.inputs)),
      });
      this.store.updateRunStatus(input.runId, "succeeded", finished);
      this.store.updateAttempt(input.attemptId, "succeeded", { code: null, message: null, fix: null },
        JSON.stringify(snapshot), [descriptor.material_id], finished);
      this.store.updateWorkItemStatus(input.workitemId, "succeeded", input.runId, finished);
      this.store.insertWorkItemEvent(input.workitemId, "artifact_ready", { material_id: descriptor.material_id, kind: input.result.kind, size_bytes: input.result.bytes.byteLength }, finished);
      this.store.insertWorkItemEvent(input.workitemId, "succeeded", { material_id: descriptor.material_id }, finished);
    });
    return descriptor.material_id;
  }

  /** Pull referenced material ids out of semantic inputs (first_frame / ref_images). */
  private extractInputMaterialRefs(inputs: Record<string, unknown>): string[] {
    const refs: string[] = [];
    const first = inputs["first_frame"];
    if (typeof first === "string" && first.trim()) refs.push(first);
    const last = inputs["last_frame"];
    if (typeof last === "string" && last.trim()) refs.push(last);
    const refImages = inputs["ref_images"];
    if (Array.isArray(refImages)) {
      for (const r of refImages) {
        if (typeof r === "string" && r.trim()) refs.push(r);
      }
    }
    return refs;
  }

  /** Map semantic input roles -> referenced material ids for lineage. */
  private buildInputBindings(inputs: Record<string, unknown>): Record<string, unknown> {
    const bindings: Record<string, unknown> = {};
    const first = inputs["first_frame"];
    if (typeof first === "string" && first.trim()) bindings["first_frame"] = first;
    const last = inputs["last_frame"];
    if (typeof last === "string" && last.trim()) bindings["last_frame"] = last;
    const refImages = inputs["ref_images"];
    if (Array.isArray(refImages) && refImages.length > 0) bindings["reference_image"] = refImages;
    return bindings;
  }
}
