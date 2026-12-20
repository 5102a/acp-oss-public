import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import { PlatformError, HttpEmptyInput, HttpOkResponse, R2T2CpuBinding, R2T2ImportWorkflowRequest, R2T2TranscriptionRequest, R2T2TranscriptionResponse, WorkflowIOSchema, WorkflowLibraryDetail } from "@acp/contract";
import type { RuntimeService } from "../../store.ts";
import { R2T2AsrService, r2t2NodeOutputs } from "../../media/r2t2-asr-service.ts";
import { coerce, parseBody } from "../validation.ts";
import { responseContract } from "../response-validation.ts";
import { WorkflowService } from "../../workflows/workflow-service.ts";

type Row = { transcription_id: string; project_id: string; request_hash: string; status: string; response_json: string | null; error_json: string | null };

export function registerAsrRoutes(app: FastifyInstance, runtime: RuntimeService, service = new R2T2AsrService(), cpuService = new R2T2AsrService({ worker_gpu_layers: 0 })): void {
  const store = runtime.getStore();
  const workflows = new WorkflowService(store);
  const active = new Map<string, { controller: AbortController; settled: Promise<void> }>();
  app.get("/projects/:id/asr/cpu-binding", async (request) => {
    runtime.getProject((request.params as { id: string }).id);
    return responseContract(R2T2CpuBinding, await cpuService.cpuBinding());
  });
  app.post("/projects/:id/asr/workflows/import", async (request) => {
    const { id: projectId } = request.params as { id: string };
    const { builtin_workflow_id: builtinId } = coerce(R2T2ImportWorkflowRequest, parseBody(request.body));
    runtime.getProject(projectId);
    const root = new URL(`../../../../adapter-comfyui/resources/asr/${builtinId}`, import.meta.url);
    const doc = JSON.parse(readFileSync(fileURLToPath(`${root.href}.visual.json`), "utf8")) as Record<string, unknown>;
    const io = WorkflowIOSchema.parse(JSON.parse(readFileSync(fileURLToPath(`${root.href}.io.json`), "utf8")));
    const subtitle = builtinId.includes("subtitle"), video = builtinId.endsWith("video");
    const name = `${subtitle ? "字幕生成 / SRT 字幕生成" : "语音转写 / 语音转写"}（${video ? "视频" : "音频"}）`;
    for (const entry of workflows.listWorkflows(projectId).workflows) {
      const detail = workflows.getWorkflow(projectId, entry.workflow_id);
      if (JSON.stringify(detail.doc) === JSON.stringify(doc) && JSON.stringify(detail.io_schema) === JSON.stringify(io)) return responseContract(WorkflowLibraryDetail, detail);
    }
    const saved = workflows.createWorkflow(projectId, { name, doc, io_schema: io });
    return responseContract(WorkflowLibraryDetail, workflows.getWorkflow(projectId, saved.workflow_id));
  });
  const requireSchema = () => {
    if (!store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='asr_transcriptions'").get()) throw new PlatformError("ADAPTER_UNAVAILABLE", "R2T2 转写存储尚未升级", "升级 Runtime 数据库至 schema 15。", 503);
  };
  const run = (generateSrt: boolean) => async (request: { params: unknown; body?: unknown }) => {
    const { id: projectId } = request.params as { id: string };
    const input = coerce(R2T2TranscriptionRequest, parseBody(request.body));
    const project = runtime.getProject(projectId);
    if (project.status !== "active") throw new PlatformError("TASK_NOT_RUNNABLE", "项目当前不能生成转写", "恢复项目后重试。", 409);
    requireSchema();
    const descriptor = runtime.getMaterialV2(input.source_material_id);
    if (descriptor.project_id && descriptor.project_id !== projectId) throw new PlatformError("VALIDATION_FAILED", "转写源素材属于其他项目", "引用本项目或公共素材。", 422);
    const media = runtime.readMaterialV2Bytes(input.source_material_id);
    if (!media.mime.startsWith("audio/") && !media.mime.startsWith("video/")) throw new PlatformError("VALIDATION_FAILED", "转写源素材必须是音频或视频", "选择真实音视频素材。", 422);
    if (createHash("sha256").update(media.bytes).digest("hex") !== descriptor.sha256 || (input.source_sha256 && input.source_sha256 !== descriptor.sha256)) throw new PlatformError("GRAPH_CONFLICT", "转写源音频SHA变化", "核对原source与CAS素材，禁止换源重提原请求。", 409);
    const options = { ...input.options, generate_srt: generateSrt };
    const requestId = input.request_id ?? randomUUID();
    const requestHash = createHash("sha256").update(JSON.stringify([input.source_material_id, descriptor.sha256, options, ...(input.execution ? [input.execution] : [])])).digest("hex");
    const reuse = () => {
      const prior = store.db.prepare("SELECT * FROM asr_transcriptions WHERE project_id=? AND request_id=?").get(projectId, requestId) as Row | undefined;
      if (!prior) return undefined;
      if (prior.request_hash !== requestHash) throw new PlatformError("GRAPH_CONFLICT", "转写请求 ID 已绑定其他输入或参数", "使用原参数或新的 request_id。", 409);
      if (prior.status === "succeeded" && prior.response_json) return responseContract(R2T2TranscriptionResponse, JSON.parse(prior.response_json));
      throw new PlatformError("RUNTIME_BUSY", "原转写仍在运行、未对账或明确失败，禁止重复执行", "查看原转写记录；修正明确失败后使用新的 request_id。", 409);
    };
    const previous = reuse();
    if (previous) return previous;
    const selectedService = input.execution ? cpuService : service;
    selectedService.assertExecutionAllowed(Boolean(input.execution));
    const executionBinding = input.execution ? await selectedService.cpuBinding() : undefined;
    const checkBinding = (binding: unknown) => {
      if (input.execution && createHash("sha256").update(JSON.stringify(binding)).digest("hex") !== input.execution.binding_sha256) throw new PlatformError("GRAPH_CONFLICT", "CPU转写执行文件或模型pins变化", "保留原intent与请求ID，核对Runtime绑定后处理。", 409);
    };
    if (executionBinding) {
      checkBinding(executionBinding);
      // Hashing model files yields; another request may have claimed this identity meanwhile.
      const previous = reuse();
      if (previous) return previous;
    }
    const transcriptionId = `asr_${randomUUID()}`;
    store.db.prepare("INSERT INTO asr_transcriptions (transcription_id,project_id,request_id,request_hash,source_material_id,options_json,status,created_at) VALUES (?,?,?,?,?,?,'running',?)")
      .run(transcriptionId, projectId, requestId, requestHash, input.source_material_id, JSON.stringify(options), new Date().toISOString());
    const controller = new AbortController();
    let settle!: () => void;
    const settled = new Promise<void>(resolve => { settle = resolve; });
    active.set(transcriptionId, { controller, settled });
    let gpu: ReturnType<RuntimeService['beginDirectLocalGpuRun']> | undefined;
    try {
      const useGpu = selectedService.requiresLocalGpu !== false;
      if (useGpu) gpu = runtime.beginDirectLocalGpuRun(transcriptionId, () => {});
      const signal = gpu ? AbortSignal.any([controller.signal, gpu.signal]) : controller.signal;
      if (useGpu) await runtime.ensureLocalGpuReady(signal);
      const result = await selectedService.transcribeBytes({ bytes: media.bytes, mime_type: media.mime }, options, { run_id: transcriptionId, signal });
      signal.throwIfAborted();
      if (result.source_sha256 !== descriptor.sha256) throw new PlatformError("GRAPH_CONFLICT", "ASR结果不是原源音频", "保留失败证据并核对源SHA。", 409);
      if (executionBinding) checkBinding(await selectedService.cpuBinding());
      signal.throwIfAborted();
      const generated = r2t2NodeOutputs(result);
      const staged = Object.entries(generated).map(([port, item]) => ({ port, material: runtime.stageMaterial({ type_id: port === "srt" ? "subtitle" : "structured-data", mime_type: item.mime,
        bytes_base64: item.bytes.toString("base64"), project_id: projectId, retention_class: "project", metadata_json: { ...item.metadata, transcription_id: transcriptionId, source_material_id: input.source_material_id, asr_options: options } }) }));
      const response = store.transaction(() => {
        signal.throwIfAborted();
        const outputs: { text_material_id: string | null; transcript_material_id: string; srt_material_id: string | null } = { text_material_id: null, transcript_material_id: "", srt_material_id: null };
        for (const { port, material } of staged) {
          const saved = runtime.commitStagedMaterial(material);
          const key = port === "text" ? "text_material_id" : port === "srt" ? "srt_material_id" : "transcript_material_id";
          outputs[key] = saved.material_id;
          store.insertLineage({ lineage_id: `lin_${randomUUID()}`, material_id: saved.material_id, derived_from: JSON.stringify([input.source_material_id]), produced_by: transcriptionId, input_bindings: JSON.stringify({ media: input.source_material_id }) });
        }
        const response = R2T2TranscriptionResponse.parse({ transcription_id: transcriptionId, project_id: projectId, source_material_id: input.source_material_id, result, outputs,
          ...(input.execution ? { execution: input.execution, execution_binding: executionBinding } : {}) });
        store.db.prepare("UPDATE asr_transcriptions SET status='succeeded',response_json=?,finished_at=? WHERE transcription_id=? AND status='running'")
          .run(JSON.stringify(response), new Date().toISOString(), transcriptionId);
        return response;
      });
      return responseContract(R2T2TranscriptionResponse, response);
    } catch (error) {
      store.db.prepare("UPDATE asr_transcriptions SET status='failed',error_json=?,finished_at=? WHERE transcription_id=? AND status='running'")
        .run(JSON.stringify(controller.signal.aborted ? { code: 'ASR_CANCELED', message: '用户取消了转写', fix: '原请求与已有产物保留；不会自动重新识别。' } : error instanceof PlatformError ? error.toEnvelope() : { message: String(error) }), new Date().toISOString(), transcriptionId);
      if (controller.signal.aborted) throw new PlatformError("TASK_NOT_RUNNABLE", "转写已取消", "原请求与已有产物已保留，不自动重新识别。", 409);
      throw error;
    } finally { gpu?.finish(); active.delete(transcriptionId); settle(); }
  };
  app.post("/projects/:id/asr/transcribe", run(false));
  app.post("/projects/:id/asr/subtitles", run(true));
  app.post("/projects/:id/asr/:transcriptionId/cancel", async request => {
    coerce(HttpEmptyInput, request.body === undefined ? {} : parseBody(request.body));
    requireSchema();
    const { id, transcriptionId } = request.params as { id: string; transcriptionId: string };
    const row = store.db.prepare("SELECT * FROM asr_transcriptions WHERE transcription_id=? AND project_id=?").get(transcriptionId, id) as Row | undefined;
    if (!row) throw new PlatformError("TASK_NOT_FOUND", "转写记录不存在", "使用该项目的转写 ID。", 404);
    if (row.status === 'running') {
      const running = active.get(transcriptionId);
      if (!running) throw new PlatformError("TASK_NOT_RUNNABLE", "原转写不属于当前执行进程", "保留原请求，核对 Runtime 中断记录。", 409);
      running.controller.abort();
      await running.settled;
    }
    return responseContract(HttpOkResponse, { ok: true });
  });
  app.get("/projects/:id/asr/:transcriptionId", async (request) => {
    requireSchema();
    const { id, transcriptionId } = request.params as { id: string; transcriptionId: string };
    const row = store.db.prepare("SELECT * FROM asr_transcriptions WHERE transcription_id=? AND project_id=?").get(transcriptionId, id) as Row | undefined;
    if (!row) throw new PlatformError("TASK_NOT_FOUND", "转写记录不存在", "使用该项目的转写 ID。", 404);
    if (row.status !== "succeeded" || !row.response_json) throw new PlatformError("RUNTIME_BUSY", `转写状态为 ${row.status}`, row.error_json ?? "等待原执行结束，禁止重复提交。", 409);
    return responseContract(R2T2TranscriptionResponse, JSON.parse(row.response_json));
  });
}
