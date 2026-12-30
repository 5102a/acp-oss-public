import { assertKreaRequiredLoras } from '@acp/contract/image';
import { assertCurrentMusicGeneration, isRetiredMusicReceipt, rejectRetiredMusicGeneration } from '../music/generation-retirement.ts';
import { createHash } from "node:crypto";
import {snapshotHash} from './json-snapshot.ts';
import { runningHubFailureSummary } from '@acp/adapter-runninghub';
import { MUSIC_JOB_WORKFLOW_IDS, PlatformError, assertH3RGBMotionCloudDuration, type GraphNode, type WorkflowIOPort } from "@acp/contract";
import { RunningHubClient, RunningHubQueueRejectedError, RunningHubObservationDeferredError, RunningHubWorkflowOwnershipRejectedError, RunningHubCreateCostRejectedError,guardRunningHubCreateCost,runningHubCreateContextForNodeSelection, canonicalGraphSha256, compilePlanSha256, type QueryOutputsResult, type RunningHubWorkflowPrompt } from "@acp/adapter-runninghub";
import { compileInlineSubmission, type InlineGraphResolver } from "./runninghub-inline.ts";
import {runningHubCreateCostSnapshot,runningHubFrozenCostFields} from './runninghub-create-cost-snapshot.ts';
import type { WorkflowService, WorkflowDetail } from "../workflows/workflow-service.ts";
import { expectedMaterialType, materialMimeMatches, type NodeOutputs, type PortMaterial } from "./node-execution.ts";
import { ProviderTaskReceipts } from "./provider-task-receipts.ts";
import { cloudQueueFor, cloudQueueRegion } from './cloud-execution-queue.ts';
import { holdLiveCreate, isPaidGateDenial, paidGateFor } from "./paid-submission-gate.ts";
import { assertZeroPaidAllowed } from "./zero-paid-guard.ts";
import { holdFirstPaidCreateWhileDraining } from "../runtime-maintenance.ts";
import { preserveRunningHubLiteralSeeds } from "../runninghub-fixed-seeds.ts";
import type { VideoStageSubmissionHook } from "../features/video/execution/video-stage-runtime-hook.ts";
import { cloudWorkflowField, workflowInstanceInputs } from "./workflow-inputs.ts";
import { requireMusicNodeCreativeAsync } from '../music/creative-admission.ts';
import { assertPortableCloudFileInput, AVS_LOCAL_TOOL_IDS, seedanceBackend } from "./processing-placement.ts";
import { videoConfigurationSha256 } from "@acp/adapter-comfyui";
import { watchComfyProgress, validateWorkflowArtifact, resolveWorkflowArtifact, safeArtifactSubfolder, safeArtifactFilename, SAFETENSORS_MIME, validateDepthExecution } from "@acp/adapter-comfyui";
import { validateWorkflowSingingExecution } from "../workflow-runner.ts";
import { singingExecutionHash } from "../features/video/execution/singing-checkpoint-validator.ts";
import { resolveSingingContinuity } from "../features/video/execution/singing-continuity.ts";
import { validateImageRegionEditSubmission, validateImageRegionEditRecovery, validateImageRegionEditOutputs } from '../features/image/region-edit.ts';
import { assertDepthMotionIdentity, finalizeWorkbenchMotionOutputs } from '../features/video/recipes/dance-cloud-workbench.ts';
import { silenceWorkflowVideo, validatePublicVideoOutput } from '../features/video/workbench/video-public-output.ts';
import { defaultRunningHubClient, runningHubSite, runningHubBinding, parseRunningHubBinding, type RunningHubClientResolver, type RunningHubSiteBinding } from "./runninghub-sites.ts";
import { assertNativeComfyFields, authorizeNativeComfySubmission, isNativeComfyRoute, nativeComfyMusicPins, nativeComfyBindingPins, type NativeComfyMusicPins } from '../music/native-comfy-music-binding.ts';
import { OFFICIAL_YUE2_BINDING_ID, OFFICIAL_YUE2_PIN } from '../music/official-yue2.ts';

export type RunningHubPreProviderProof={schema:'acp-runninghub-pre-provider-v1';project_id:string;node_run_id:string;node_sha256:string;phase:'preflight_validation'|'workflow_readback'|'input_upload';receipt_begin_attempted:false;task_create_attempted:false;error_name:string;error_sha256:string};
const preProviderProofs=new WeakMap<object,RunningHubPreProviderProof>();
/** Only this runner can issue the witness; caller-created Errors/JSON cannot. */
export function runningHubPreProviderProof(error:unknown):RunningHubPreProviderProof|null{return error&&typeof error==='object'&&preProviderProofs.has(error)?structuredClone(preProviderProofs.get(error)!):null;}

type UiNode = { id: number; type: string; inputs?: Array<{ name: string; widget?: { name?: string } }>; widgets_values_named?: Record<string, unknown> };
type CloudField = { nodeId: string; fieldName: string; fieldValue: string | number };

/**
 * The request hash of a frozen RunningHub receipt: site, carrier or saved cloud id, library workflow and revision, the exact fields, then the keys a receipt only
 * has when it used them (the video stage receipt hash, the compiled inline graph and plan hashes, the create-cost body pin). The runner computes it from the receipt
 * it is about to write and `assertRunningHubFrozenRequest` from the receipt it reads back, so both always agree; a receipt without the optional keys hashes as
 * it always did.
 */
export function runningHubFrozenRequestHash(frozen: Record<string, unknown>, workflowId: string, revision: number): string {
  return createHash("sha256").update(JSON.stringify({ site: frozen.runninghub_site, cloud_id: frozen.runninghub_workflow_id,
    workflow_id: workflowId, revision, fields: frozen.node_info_list,
    ...(frozen.video_stage_gate !== undefined ? { video_stage_gate_sha256: frozen.video_stage_gate_sha256 } : {}),
    ...(frozen.compiled_workflow_sha256 !== undefined ? { compiled_workflow_sha256: frozen.compiled_workflow_sha256, compile_plan_sha256: frozen.compile_plan_sha256 } : {}),
    ...runningHubFrozenCostFields(frozen) })).digest("hex");
}

const INLINE_RECEIPT_KEYS = ["submit_mode", "canonical_graph_sha256", "compile_plan", "compile_plan_sha256", "compiled_workflow_sha256", "compiled_workflow", "carrier_workflow_id", "inline_graph_ref"] as const;
const isHash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const sha256Json = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
/** A compiled inline receipt must carry the whole graph it submitted, the plan that produced it and hashes that match both; no inline key without the others. */
function assertInlineFrozen(original: Record<string, unknown>): void {
  const broken = () => new PlatformError("GRAPH_CONFLICT", "云端内联提交的冻结图或编译计划与回执不一致", "核对原回执，不重新提交推理。", 409);
  if (original.compiled_workflow_sha256 === undefined) { if (INLINE_RECEIPT_KEYS.some(key => original[key] !== undefined)) throw broken(); return; }
  const plain = (value: unknown) => !!value && typeof value === "object" && !Array.isArray(value);
  if (original.submit_mode !== "inline" || !isHash(original.compiled_workflow_sha256) || !isHash(original.canonical_graph_sha256) || !isHash(original.compile_plan_sha256)
    || !plain(original.compiled_workflow) || sha256Json(original.compiled_workflow) !== original.compiled_workflow_sha256
    || !plain(original.compile_plan) || sha256Json(original.compile_plan) !== original.compile_plan_sha256
    || original.carrier_workflow_id !== original.runninghub_workflow_id || !plain(original.inline_graph_ref)) throw broken();
}

/** The exact submitted fields and pinned revision own a non-music task. */
export function assertRunningHubFrozenRequest(original: Record<string, unknown>, requestHash: string, workflowId: string, revision: number): void {
  if (!Array.isArray(original.node_info_list) || original.node_info_list.some(field => !field || typeof field !== "object" ||
      typeof field.nodeId !== "string" || !field.nodeId || typeof field.fieldName !== "string" || !field.fieldName ||
      !["string", "number"].includes(typeof field.fieldValue) || (typeof field.fieldValue === "number" && !Number.isFinite(field.fieldValue)))) {
    throw new PlatformError("GRAPH_CONFLICT", "云端原请求字段快照不完整", "核对原回执，不重新提交推理。", 409);
  }
  if (original.video_stage_gate !== undefined && original.video_stage_gate_sha256 !== videoConfigurationSha256(original.video_stage_gate))
    throw new PlatformError("GRAPH_CONFLICT", "云端样片阶段回执散列不匹配", "恢复原样片提交前回执，不改变原Task归属。", 409);
  if (original.video_stage_gate === undefined && original.video_stage_gate_sha256 !== undefined)
    throw new PlatformError("GRAPH_CONFLICT", "云端样片阶段回执缺失", "核对原提交回执。", 409);
  assertInlineFrozen(original);
  const hash = runningHubFrozenRequestHash(original, workflowId, revision);
  if (hash !== requestHash) throw new PlatformError("GRAPH_CONFLICT", "云端原请求哈希与冻结字段不一致", "恢复原站点、工作流版本与原请求字段。", 409);
}

/** Bind each named port to a node and, for batches, an explicit node-local file index. */
export async function downloadCloudWorkflowOutputs(client: RunningHubClient, workflow: WorkflowDetail, result: QueryOutputsResult, taskId: string, signal?: AbortSignal): Promise<NodeOutputs> {
  const produced: NodeOutputs = {};
  const selectedFiles = new Set<string>();
  for (const port of workflow.io_schema.outputs.filter((entry) => !entry.advanced)) {
    if (port.bind.kind !== "artifact") throw new PlatformError("GRAPH_INVALID", `云端输出 ${port.port} 未固定文件节点`, "绑定真实保存文件算子的 artifact 端口。", 422);
    const files = result.data?.filter((file) => String(file.nodeId) === String(port.bind.node_id)) ?? [];
    const index = port.bind.file_index;
    if (index === undefined && files.length !== 1) throw new PlatformError("GRAPH_INVALID", `云端输出 ${port.port} 对应 ${files.length} 个文件，无法精确选择`, "批量输出须固定保存算子及 file_index；单文件可省略索引。", 502);
    const file = files[index ?? 0];
    if (!file || !Number.isInteger(index ?? 0) || (index ?? 0) < 0) throw new PlatformError("GRAPH_INVALID", `云端输出 ${port.port} 的文件索引 ${index ?? 0} 越界`, "核对保存算子的实际文件数量与固定 file_index。", 502);
    if (selectedFiles.has(file.fileUrl)) throw new PlatformError("GRAPH_INVALID", `云端输出 ${port.port} 重复选择同一文件`, "各具名输出须绑定独立文件，避免用别名重复登记。", 502);
    selectedFiles.add(file.fileUrl);
    const artifact = await client.downloadArtifact(file, signal);
    const filename = decodeURIComponent(new URL(file.fileUrl, "https://placeholder.invalid").pathname.split("/").at(-1) ?? "");
    if (!safeArtifactFilename(filename)) throw new PlatformError("GRAPH_INVALID", "云端产物文件名不合法", "拒绝异常文件回执。", 502);
    const binaryTypes: Record<string, string> = { latent: SAFETENSORS_MIME, safetensors: SAFETENSORS_MIME, mid: "audio/midi", midi: "audio/midi" };
    const providerMime = binaryTypes[(file.fileType ?? "").toLowerCase()];
    // Signed URLs can have opaque basenames. Explicit provider format still
    // requires parsing bytes; the suffix is never a substitute for validation.
    const { mime, validation } = resolveWorkflowArtifact(artifact.bytes, providerMime ?? artifact.mime,
      providerMime && !/\.(latent|safetensors|mid|midi)$/i.test(filename) ? undefined : filename);
    const expected = expectedMaterialType(port.type);
    if (expected && !materialMimeMatches(mime, expected)) throw new PlatformError("GRAPH_INVALID", `云端输出 ${port.port} 类型 ${mime} 不符合 ${port.type}`, "核对工作流接口与保存文件格式。", 502);
    produced[port.port] = { bytes: Buffer.from(artifact.bytes), mime, metadata: {
      provider: "runninghub", external_task_id: taskId, runninghub_node_id: String(port.bind.node_id),
      workflow_id: workflow.workflow_id, workflow_revision: workflow.revision, source_url: file.fileUrl,
      runninghub_file_index: index ?? 0, source_artifact: { node_id: String(port.bind.node_id), file_index: index ?? 0,
        file_url: file.fileUrl, file_type: file.fileType, ...validation },
    } };
  }
  return produced;
}

export class RunningHubWorkflowRunner {
  private readonly resolveClient: RunningHubClientResolver;
  private readonly progressSockets=new Map<string,ReturnType<typeof watchComfyProgress>>();
  private progressSocket(runId:string,client:RunningHubClient,address:string,promptId:string,prompt:Record<string,unknown>) {
    try {
      const url=new URL(address),base=new URL(client.baseUrl);
      if(url.protocol!=='wss:'||url.hostname!==base.hostname||url.username||url.password)return;
      const previous=this.progressSockets.get(runId);if(previous&&!previous.closed)return;
      const socket=watchComfyProgress(url.href,promptId,prompt,item=>this.receipts.progress(runId,item));
      this.progressSockets.set(runId,socket);
    } catch { /* The original task remains observable through its existing result polling. */ }
  }
  constructor(private readonly workflows: WorkflowService, private readonly receipts: ProviderTaskReceipts, client: RunningHubClient | RunningHubClientResolver = defaultRunningHubClient, private readonly assertRunning: (runId: string) => void = () => {}, private readonly videoStageSubmission?: VideoStageSubmissionHook,
    /** CPU tests only; the Runtime always holds the native route to the source-proof pins. */
    private readonly nativePins: NativeComfyMusicPins = nativeComfyMusicPins(),
    /** Where a node with `runninghub_submit_mode: 'inline'` finds its canonical graph. Without one, an inline node is refused before any upload. */
    private readonly inlineGraphs?: InlineGraphResolver) {
    this.resolveClient = typeof client === "function" ? client : (site) => {
      if (site !== "legacy") throw new PlatformError("GRAPH_CONFLICT", "单站 legacy client 不支持显式区域绑定", "提供各站独立 client。", 409);
      return client;
    };
  }

  private receiptClient(original: Record<string, unknown>): { client: RunningHubClient; binding: RunningHubSiteBinding } {
    // Receipts created before site binding existed can only use the legacy route.
    const saved = original.runninghub_site === undefined ? undefined : parseRunningHubBinding(original.runninghub_site);
    if (saved && !/^\d{12,25}$/.test(String(original.runninghub_workflow_id ?? ""))) {
      throw new PlatformError("GRAPH_CONFLICT", "RunningHub 原回执缺少固定云工作流 ID", "核对原执行回执，不允许按当前选择补写。", 409);
    }
    const client = this.resolveClient(saved?.region ?? "legacy");
    const binding = runningHubBinding(saved?.region ?? "legacy", client);
    if (saved && (saved.origin !== binding.origin || saved.upload_origin !== binding.upload_origin)) {
      throw new PlatformError("GRAPH_CONFLICT", "RunningHub 当前 client 与原任务站点不一致", "恢复原 origin 与凭证绑定；禁止换站查询或取消。", 409);
    }
    return { client, binding };
  }

  private fixedWorkflow(projectId: string, node: GraphNode): WorkflowDetail {
    const id = String(node.params.workflow_id ?? "");
    const revision = Number(node.params.workflow_revision);
    if (!id || !Number.isInteger(revision) || revision < 1) throw new PlatformError("GRAPH_INVALID", "云端工作流须固定本地定义及修订", "选择有具名输入输出的工作流版本。", 422);
    const workflow = this.workflows.getWorkflow(projectId, id, revision);
    if (workflow.doc.execution_mode === "adoption_only") throw new PlatformError("ADAPTER_UNAVAILABLE", "该工作流仅用于原任务导入", "使用正式生成工作流，保留原Task避免重复执行。", 503);
    if (!workflow.io_schema.outputs.filter((port) => !port.advanced).length) throw new PlatformError("GRAPH_INVALID", "云端工作流没有具名输出", "固定真实保存算子接口。", 422);
    return workflow;
  }

  private fieldName(workflow: WorkflowDetail, port: WorkflowIOPort, prompt: RunningHubWorkflowPrompt): string {
    return cloudWorkflowField(workflow, port, prompt);
  }

  async run(projectId: string, node: GraphNode, inputs: Record<string, PortMaterial>, runId: string, observationOptions?: { waitForDeferredObservation?: true }): Promise<NodeOutputs> {
    assertZeroPaidAllowed("cloud_task_submit", `RunningHubWorkflowRunner.run(${node.id})`);
    const boundary={eligible:false,beginAttempted:false,queueAcquired:false,phase:'preflight_validation' as RunningHubPreProviderProof['phase']};
    try{return await this.runFresh(projectId,node,inputs,runId,observationOptions,boundary);}catch(error){
      if(observationOptions?.waitForDeferredObservation&&boundary.eligible&&!boundary.beginAttempted&&!this.receipts.get(runId)){
        const message=error instanceof Error?error.message:String(error),wrapped=new Error(message,{cause:error});wrapped.name='RunningHubKnownPreProviderFailure';
        preProviderProofs.set(wrapped,{schema:'acp-runninghub-pre-provider-v1',project_id:projectId,node_run_id:runId,node_sha256:snapshotHash(node),phase:boundary.phase,receipt_begin_attempted:false,task_create_attempted:false,error_name:error instanceof Error?error.name:'unknown',error_sha256:createHash('sha256').update(message).digest('hex')});throw wrapped;
      }
      throw error;
    } finally {
      if (boundary.queueAcquired && !this.receipts.get(runId)) cloudQueueFor(this.workflows.getStore()).finish(`node:${runId}`, undefined);
    }
  }
  private async runFresh(projectId: string,node:GraphNode,inputs:Record<string,PortMaterial>,runId:string,observationOptions:{waitForDeferredObservation?:true}|undefined,boundary:{eligible:boolean;beginAttempted:boolean;queueAcquired:boolean;phase:RunningHubPreProviderProof['phase']}):Promise<NodeOutputs>{
    if (seedanceBackend(node) || AVS_LOCAL_TOOL_IDS.has(String(node.params.type_id ?? node.type_id))) {
      throw new PlatformError("PAID_AUTHORIZATION_REQUIRED", "离线 MV 节点不能提交到云端工作流", "使用专用离线执行器。", 403);
    }
    const existing = this.receipts.get(runId);
    if (existing) {
      const recovered = await this.recover(projectId, node, runId, inputs);
      if (recovered) return recovered;
      throw new PlatformError("RUNTIME_BUSY", "原云端工作流仍在执行", "查询原 task ID，不要重复提交。", 409);
    }
    const workflow = this.fixedWorkflow(projectId, node);
    assertCurrentMusicGeneration(node.params, workflow.doc);
    boundary.eligible=true;
    await requireMusicNodeCreativeAsync(node, inputs, workflow);
    const site = runningHubSite(node.params.runninghub_region);
    const client = this.resolveClient(site);
    const binding = runningHubBinding(site, client);
    const builtin = (workflow.doc.extra as { acp?: { builtin_workflow_id?: string } } | undefined)?.acp?.builtin_workflow_id;
    if (builtin?.startsWith("h3_singing_") && !node.params.singing_execution) throw new PlatformError("VALIDATION_FAILED", "演唱工作流缺少执行契约", "先冻结歌曲窗口和演唱配置。", 422);
    const cloudId = String(node.params.runninghub_workflow_id ?? workflow.doc.runninghub_workflow_id ?? "").trim();
    if (!/^\d{12,25}$/.test(cloudId)) throw new PlatformError("GRAPH_INVALID", "云端工作流没有明确的 RunningHub 工作流 ID", "填写固定云端工作流 ID 后再执行。", 422);
    // A node submits either the graph saved on the site under `runninghub_workflow_id` (the default) or, with `runninghub_submit_mode: 'inline'`, the platform's own
    // canonical graph compiled for the site; then `runninghub_workflow_id` is only the carrier the site asks for next to the graph.
    const submitMode = node.params.runninghub_submit_mode;
    if (submitMode !== undefined && submitMode !== 'saved_id' && submitMode !== 'inline') throw new PlatformError("GRAPH_INVALID", "未知的 RunningHub 提交方式", "runninghub_submit_mode 只能是 inline 或省略。", 422);
    const inlineMode = submitMode === 'inline';
    if (inlineMode && site === 'legacy') throw new PlatformError("GRAPH_INVALID", "内联提交须明确 runninghub_region 为 cn 或 international", "在节点里固定站点后重新准备。", 422);
    // Local admission precedes prompt retrieval, material upload and receipt begin.
    try {
      client.assertWorkflowOwnership({ workflowId: cloudId });
      if (inlineMode) client.assertInlineSubmissionEnabled(cloudId);
    } catch (error) {
      if (!(error instanceof RunningHubWorkflowOwnershipRejectedError)) throw error;
      throw new PlatformError("GRAPH_CONFLICT", "RunningHub 本地所有权未通过，未上传文件、未创建外部任务", "按当前站点核实本人工作流所有权；本次没有外部提交，不自动重发。", 409);
    }
    boundary.phase='workflow_readback';
    // Inline: no readback of a saved graph. The canonical graph comes from the platform, is checked against the version the node was prepared with, and is compiled
    // (catalog check included) for this site; a refusal here is a known failure before any upload or receipt.
    const inlineBase = inlineMode ? await compileInlineSubmission({ client, site: site as 'cn' | 'international', node, resolver: this.inlineGraphs }) : undefined;
    const prompt = inlineBase ? inlineBase.compiled : await client.getWorkflowPrompt(cloudId);
    assertCurrentMusicGeneration(node.params, workflow.doc, prompt);
    if (!inlineMode && node.params.expected_provider_prompt_sha256 !== undefined &&
      (typeof node.params.expected_provider_prompt_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(node.params.expected_provider_prompt_sha256) ||
       createHash('sha256').update(JSON.stringify(prompt)).digest('hex') !== node.params.expected_provider_prompt_sha256)) {
      throw new PlatformError('GRAPH_CONFLICT', '云端图与固定资格版本不一致，尚未上传或提交', '重新核验此绑定；保留原任务，不静默更换后端。', 409);
    }
    boundary.phase='preflight_validation';
    // The fixed native Comfy YuE2 route is held to its template before any upload or task, whether or not workbench markers remain on the node.
    const nativeComfy = isNativeComfyRoute(this.nativePins, node, workflow.doc, cloudId, prompt)
      ? authorizeNativeComfySubmission(this.workflows.getStore(), nativeComfyBindingPins(Boolean(OFFICIAL_YUE2_PIN.cloud) && cloudId === OFFICIAL_YUE2_PIN.cloud ? OFFICIAL_YUE2_BINDING_ID : '', this.nativePins), { project_id: projectId, node, workflow, cloud_id: cloudId, prompt, inputs }) : null;
    if (nativeComfy) {
      const missing = await client.missingWorkflowNodeTypes(prompt);
      if (missing.length) throw new PlatformError('ADAPTER_UNAVAILABLE', `当前云端缺少原生音乐工作流节点：${missing.join('、')}`, '等待云端恢复节点后重试；本次尚未上传或提交，不自动换后端。', 503);
    }
    await validateImageRegionEditSubmission(this.workflows, projectId, node, workflow, inputs, client, prompt, inlineBase?.original);
    assertDepthMotionIdentity(node, workflow);
    // An inline graph was checked against the site's node catalog when it was compiled.
    if (!inlineMode && (node.params.workbench_video_binding !== undefined || builtin?.startsWith('h3_singing_'))) {
      const missing = await client.missingWorkflowNodeTypes(prompt);
      if (missing.length) throw new PlatformError('ADAPTER_UNAVAILABLE', `当前云端缺少视频工作流节点：${missing.join('、')}`, '修复当前绑定后重新核验；本次尚未上传或提交，不自动换后端。', 503);
    }
    this.assertRunning(runId);
    const fields: CloudField[] = [];
    const instance = workflowInstanceInputs(node, workflow.io_schema);
    const overrides = instance.values;
    if((workflow.doc.extra as {acp_rgb_motion_presets?:unknown}|undefined)?.acp_rgb_motion_presets){
      try{assertH3RGBMotionCloudDuration(overrides.duration);}catch(error){throw new PlatformError("GRAPH_CONFLICT",String((error as Error).message),"将RGB参考分成每段最多10秒，并绑定真实Latent续写；禁止直接重新提交完整长片。",422);}
    }
    const mapped = instance.ports.map((port) => ({ port, field: this.fieldName(workflow, port, prompt) }));
    const stagedInputs: Record<string, { material_id: string; mime_type: string; sha256: string; input_file: string }> = {};
    for (const { port } of mapped) {
      const input = inputs[port.port];
      if (port.type.startsWith("material.") && !input && (overrides[port.port] ?? port.default) !== undefined) {
        assertPortableCloudFileInput(overrides[port.port] ?? port.default, port.port);
      }
      if (!input) continue;
      const expected = expectedMaterialType(port.type);
      if (expected && !materialMimeMatches(input.mime_type, expected)) throw new PlatformError("GRAPH_INVALID", `云端输入 ${port.port} 与声明类型不符`, "连接对应类型的素材。", 422);
      if (port.type.startsWith("material.")) validateWorkflowArtifact(input.bytes, input.mime_type);
    }
    for (const port of workflow.io_schema.outputs.filter((entry) => !entry.advanced)) {
      if (port.bind.kind !== "artifact" || !prompt[String(port.bind.node_id)]) throw new PlatformError("GRAPH_INVALID", `云端输出 ${port.port} 缺少对应保存算子`, "核对具名输出映射。", 422);
    }
    for (const { port, field } of mapped) {
      const input = inputs[port.port];
      let value = overrides[port.port] ?? port.default;
      if (input) {
        if (port.type.startsWith("material.")) {
          const validation = validateWorkflowArtifact(input.bytes, input.mime_type);
          const safeRun = createHash("sha256").update(runId).digest("hex").slice(0, 24), safePort = createHash("sha256").update(port.port).digest("hex").slice(0, 12);
          this.receipts.progress(runId,{stage:'uploading'});
          boundary.phase='input_upload';
          const uploaded = await client.upload(input.bytes, `acp_wf_${safeRun}_${safePort}.${validation.extension}`);
          boundary.phase='preflight_validation';
          this.assertRunning(runId);
          if (!safeArtifactSubfolder(uploaded.fileName)) throw new PlatformError("GRAPH_INVALID", "云端上传回执文件路径不合法", "拒绝异常回执；检查上传文件。", 502);
          value = uploaded.fileName;
          stagedInputs[port.port] = { material_id: input.material_id, mime_type: input.mime_type, sha256: validation.sha256, input_file: uploaded.fileName };
        } else if (input.mime_type.startsWith("text/") || input.mime_type.includes("json")) {
          value = input.bytes.toString("utf8");
          if (port.type === "scalar.number") value = Number(value);
        } else throw new PlatformError("ADAPTER_UNAVAILABLE", `云端输入 ${port.port} 不支持 ${input.mime_type}`, "使用具名端口支持的实际素材。", 422);
      }
      if (value === undefined) {
        if (port.required) throw new PlatformError("PAUSE_MISSING_MATERIAL", `云端工作流缺少输入 ${port.port}`, "连接素材或填写明确参数。", 422);
        continue;
      }
      if (typeof value === "boolean") value = String(value);
      if ((typeof value !== "string" && typeof value !== "number") || (typeof value === "number" && !Number.isFinite(value))) throw new PlatformError("VALIDATION_FAILED", `云端输入 ${port.port} 必须是明确标量或素材文件`, "核对输入接口类型。", 422);
      fields.push({ nodeId: String(port.bind.node_id), fieldName: field, fieldValue: value });
    }
    const finalPrompt = structuredClone(prompt);
    for (const field of fields) finalPrompt[field.nodeId]!.inputs[field.fieldName] = field.fieldValue;
    assertKreaRequiredLoras(finalPrompt);
    assertCurrentMusicGeneration(node.params, workflow.doc, finalPrompt);
    validateDepthExecution(workflow.doc, finalPrompt);
    const seededFields = preserveRunningHubLiteralSeeds(finalPrompt, fields);
    fields.splice(0, fields.length, ...seededFields);
    for (const field of fields) finalPrompt[field.nodeId]!.inputs[field.fieldName] = field.fieldValue;
    if (nativeComfy) assertNativeComfyFields(nativeComfy, fields);
    const continuity = resolveSingingContinuity({ store: this.workflows.getStore(), projectId, node, runId, prompt: finalPrompt, inputs });
    const singingValidation = validateWorkflowSingingExecution(workflow.doc, continuity.node, finalPrompt, stagedInputs, { store: this.workflows.getStore(), project_id: projectId, inputs });
    // The video gate compares the graph that would run with the binding's saved graph, so an inline node hands it the canonical graph with the same fields
    // (before compilation changed resource names or filled defaults); the compiled graph is what is submitted and frozen below.
    let effectiveGraph = finalPrompt;
    if (inlineBase) {
      effectiveGraph = structuredClone(inlineBase.original);
      for (const field of fields) effectiveGraph[field.nodeId]!.inputs[field.fieldName] = field.fieldValue;
    }
    const videoStageGate = await this.videoStageSubmission?.({ project_id: projectId, run_id: runId, node: continuity.node, workflow,
      effective_graph: effectiveGraph, inputs, staged: stagedInputs, runninghub_client: client });
    if (singingValidation && !videoStageGate) throw new PlatformError("ADAPTER_UNAVAILABLE", "演唱提交未接入样片阶段校验", "通过平台统一执行器生成约1MP（768x1344）样片。", 503);
    const videoStageGateSha = videoStageGate ? videoConfigurationSha256(videoStageGate) : undefined;
    // An inline submission sends the final graph as the `workflow` string and vouches for its hash (the registry guard checks both before any HTTP).
    const compiledWorkflow = inlineBase ? JSON.stringify(finalPrompt) : undefined;
    const compiledWorkflowSha = compiledWorkflow === undefined ? undefined : createHash("sha256").update(compiledWorkflow).digest("hex");
    const createContext = { ...runningHubCreateContextForNodeSelection(node.params.runninghub_instance_type),
      ...(compiledWorkflowSha ? { inline: { compiled_workflow_sha256: compiledWorkflowSha } } : {}) };
    const createOptions=guardRunningHubCreateCost({workflowId:cloudId,...(compiledWorkflow === undefined ? {} : {workflow:compiledWorkflow}),nodeInfoList:fields,
      ...(node.params.runninghub_instance_type === undefined ? {} : {instanceType:node.params.runninghub_instance_type})},createContext);
    const costSnapshot=runningHubCreateCostSnapshot(createOptions as Parameters<typeof runningHubCreateCostSnapshot>[0],createContext);
    const frozen = { runninghub_site: binding, runninghub_workflow_id: cloudId, node_info_list: fields, workflow_input_files: stagedInputs,
      ...(videoStageGate ? { video_stage_gate: videoStageGate, video_stage_gate_sha256: videoStageGateSha } : {}),
      ...(continuity.proof ? { singing_continuity: continuity.proof } : {}),
      ...(singingValidation ? { validated_prompt: finalPrompt, singing_execution: continuity.node.params.singing_execution, singing_execution_sha256: singingExecutionHash(continuity.node.params.singing_execution), singing_validation: singingValidation } : {}),
      ...(inlineBase ? { submit_mode: 'inline', canonical_graph_sha256: canonicalGraphSha256(inlineBase.original), compile_plan: inlineBase.plan, compile_plan_sha256: compilePlanSha256(inlineBase.plan),
        compiled_workflow_sha256: compiledWorkflowSha, compiled_workflow: finalPrompt, carrier_workflow_id: cloudId, inline_graph_ref: inlineBase.ref } : {}),
      // The platform's canonical graph for an inline node (what the binding pinned), the graph read back from the site otherwise.
      provider_prompt_sha256: createHash("sha256").update(JSON.stringify(inlineBase ? inlineBase.original : prompt)).digest("hex"),...costSnapshot };
    const requestHash = runningHubFrozenRequestHash(frozen, workflow.workflow_id, workflow.revision);
    // Drain fence: a job that has ordered nothing yet waits here, before its receipt exists, so a restart leaves it requeued for free.
    await holdFirstPaidCreateWhileDraining(this.workflows.getStore(), runId);
    this.assertRunning(runId);
    if(observationOptions?.waitForDeferredObservation&&this.workflows.getStore().db.isTransaction)throw new Error('SOP_PROVIDER_INTENT_REQUIRES_AUTOCOMMIT');
    // Paid gate pre-check (read-only, synchronous): a refusal is decided before beginAttempted is set, so it is a known pre-provider failure.
    const paidGate = paidGateFor(this.workflows.getStore());
    paidGate?.assertAdmissible({ project_id: projectId, node, node_run_id: runId });
    this.receipts.progress(runId, { stage: 'queued' });
    await cloudQueueFor(this.workflows.getStore()).acquire('node', runId, cloudQueueRegion(site, binding.origin), () => this.assertRunning(runId));
    boundary.queueAcquired=true;
    this.assertRunning(runId);
    boundary.beginAttempted=true;
    try {
      this.receipts.beginPaidCreate({ node_run_id: runId, provider: "runninghub", workflow_id: workflow.workflow_id, workflow_revision: workflow.revision, request_hash: requestHash,
        receipt_json: JSON.stringify(frozen) }, { project_id: projectId, node });
    } catch (error) {
      // A gate refusal rolled the whole begin back: no receipt exists, so this is still a known pre-provider failure.
      if (isPaidGateDenial(error) && !this.receipts.get(runId)) boundary.beginAttempted = false;
      throw error;
    }
    // A local refusal that provably created no provider task frees its slot in the same transaction as the failed receipt.
    const recordRejected = (details: Record<string, unknown>, reason: string) => this.workflows.getStore().transaction(() => {
      this.receipts.record(runId, "failed", details);
      paidGate?.release(runId, { reason, provider_task_created: false });
    });
    this.receipts.progress(runId,{stage:'preparing'});
    let taskId: string;
    const releaseLiveCreate = holdLiveCreate(runId);
    try {
      const created=await client.createTask(createOptions,createContext);taskId=created.taskId;
      if(created.netWssUrl)this.progressSocket(runId,client,created.netWssUrl,taskId,finalPrompt);
      this.receipts.record(runId, "submitted", { submitted_at: new Date().toISOString() }, taskId);
    } catch (error) {
      if(error instanceof RunningHubCreateCostRejectedError){
        recordRejected({submit_error:error.message,local_cost_admission_rejected:{code:error.code,reason:error.reason},provider_task_created:false,automatic_resubmit_allowed:false},'cost_admission_rejected');
        throw new PlatformError('GRAPH_CONFLICT','RunningHub成本档位在本地拒绝，未创建外部任务','ultra须显式节点选择和独立上下文；不重发、不自动升级。',409);
      }
      if (error instanceof RunningHubWorkflowOwnershipRejectedError) {
        recordRejected({ submit_error: error.message, local_admission_rejected: error.evidence,
          provider_task_created: false, automatic_resubmit_allowed: false }, "ownership_rejected");
        throw new PlatformError("GRAPH_CONFLICT", "RunningHub 本地所有权准入拒绝，未创建外部任务", "按原站点核实本人工作流所有权后使用明确新运行；不自动重发。", 409);
      }
      if (error instanceof RunningHubQueueRejectedError) {
        recordRejected({ submit_error: error.message, admission_rejected: error.evidence,
          provider_task_created: false, automatic_resubmit_allowed: true }, "queue_rejected");
        throw new PlatformError("ADAPTER_UNAVAILABLE", "云端繁忙，任务等待空位", "平台任务队列会自动继续；未创建外部任务，不重复已提交任务。", 429);
      }
      this.receipts.record(runId, "unknown", { submit_error: error instanceof Error ? error.message : String(error) });
      throw new PlatformError("ADAPTER_UNAVAILABLE", "云端提交结果未知，已保留回执且不会自动重复扣费", "核对 RunningHub 任务列表后进行对账。", 503);
    } finally { releaseLiveCreate(); }
    try {
    const pollTimeoutMs = Math.max(60_000, Number(process.env.ACP_CLOUD_POLL_TIMEOUT_MS) || 2_400_000);
    const until = Date.now() + pollTimeoutMs;
    while (Date.now() < until) {
      const result = await this.recover(projectId, node, runId, inputs, observationOptions);
      if (result) return result;
      await new Promise((done) => setTimeout(done, 2000));
    }
    throw new PlatformError("ADAPTER_UNAVAILABLE", `云端工作流 ${taskId} 尚未完成，保留原任务继续对账`, "查看任务历史，不要重复提交。", 504);
    } finally {this.progressSockets.get(runId)?.stop();this.progressSockets.delete(runId);}
  }

  async recover(projectId: string, node: GraphNode, runId: string, inputs?: Record<string, PortMaterial>, observationOptions?: { waitForDeferredObservation?: true }): Promise<NodeOutputs | null> {
    const receipt = this.receipts.get(runId);
    // Provider tasks of the deleted music routes (normal YuE2, local T8, 2026-11-07) are history: never observed or collected again.
    if (isRetiredMusicReceipt(receipt?.provider, null)) rejectRetiredMusicGeneration();
    if (!receipt || receipt.provider !== "runninghub" || !receipt.external_task_id) throw new PlatformError("TASK_NOT_RUNNABLE", "没有可安全恢复的云端任务 ID", "核对提交回执与 RunningHub 任务列表。", 409);
    if (["canceled", "failed"].includes(receipt.state)) throw new PlatformError("TASK_NOT_RUNNABLE", `云端工作流已${receipt.state === "canceled" ? "取消" : "失败"}`, "查看原任务回执后按需发起新运行。", 409);
    // The durable receipt owns the workflow revision and site, independently of
    // edits to the current instance after submission.
    const workflow = this.workflows.getWorkflow(projectId, receipt.workflow_id, receipt.workflow_revision);
    const original = JSON.parse(receipt.receipt_json) as Record<string, unknown>;
    validateImageRegionEditRecovery(this.workflows, projectId, node, workflow, inputs);
    if ((node.params.singing_continuity !== undefined || original.singing_continuity !== undefined) && !inputs) throw new PlatformError("GRAPH_CONFLICT", "续接恢复必须复核原实际输入", "提供原运行冻结输入；不重新选取前镜。", 409);
    const { client, binding } = this.receiptClient(original);
    // T8 cloud music Jobs (a music builtin workflow or a `native_music` receipt) belong to a deleted route.
    if (isRetiredMusicReceipt(receipt.provider, original) || (MUSIC_JOB_WORKFLOW_IDS as readonly string[]).includes(String((workflow.doc?.extra as { acp?: { builtin_workflow_id?: unknown } } | undefined)?.acp?.builtin_workflow_id))) rejectRetiredMusicGeneration();
    assertRunningHubFrozenRequest(original, receipt.request_hash, workflow.workflow_id, workflow.revision);
    if (inputs) {
      const staged = original.workflow_input_files;
      if (!staged || typeof staged !== "object" || Array.isArray(staged)) throw new PlatformError("GRAPH_CONFLICT", "云端原素材快照缺失", "核对原输入文件及哈希。", 409);
      for (const [port, value] of Object.entries(staged)) {
        const item = value as { material_id?: string; mime_type?: string; sha256?: string } | null;
        const input = inputs[port];
        if (!item || !input || input.material_id !== item.material_id || input.mime_type !== item.mime_type ||
            createHash("sha256").update(input.bytes).digest("hex") !== item.sha256) {
          throw new PlatformError("GRAPH_CONFLICT", `云端原素材 ${port} 的归属或字节已变化`, "恢复原素材，不把旧任务结果归到新输入。", 409);
        }
      }
      // Scalar materials were consumed as text/JSON values, not uploaded files.
      // Bind them to their exact original request field as well.
      const fields = original.node_info_list as CloudField[];
      const frozenNodes: RunningHubWorkflowPrompt = {};
      for (const ui of (workflow.doc.nodes as UiNode[] ?? [])) {
        frozenNodes[String(ui.id)] = { class_type: ui.type, inputs: Object.fromEntries(fields.filter(field => field.nodeId === String(ui.id))
          .map(field => [field.fieldName, field.fieldValue])) };
      }
      for (const port of workflowInstanceInputs(node, workflow.io_schema).ports) {
        const input = inputs[port.port];
        if (!input || port.type.startsWith("material.")) continue;
        if (!input.mime_type.startsWith("text/") && !input.mime_type.includes("json")) throw new PlatformError("GRAPH_CONFLICT", "云端原标量输入类型无效", "核对原输入类型。", 409);
        const fieldName = this.fieldName(workflow, port, frozenNodes);
        const matches = fields.filter(field => port.bind.kind === "widget" && field.nodeId === String(port.bind.node_id) && field.fieldName === fieldName);
        const value = port.type === "scalar.number" ? Number(input.bytes.toString("utf8")) : input.bytes.toString("utf8");
        if (matches.length !== 1 || matches[0]!.fieldValue !== value) {
          throw new PlatformError("GRAPH_CONFLICT", `云端原标量 ${port.port} 的内容已变化`, "保留原提示词或数值，不混用旧结果。", 409);
        }
      }
      const builtin = (workflow.doc.extra as { acp?: { builtin_workflow_id?: string } } | undefined)?.acp?.builtin_workflow_id;
      if (builtin?.startsWith("h3_singing_") || original.singing_validation || node.params.singing_execution) {
        const continuity = resolveSingingContinuity({ store: this.workflows.getStore(), projectId, node, runId,
          prompt: original.validated_prompt as RunningHubWorkflowPrompt, inputs, recovery: { proof: original.singing_continuity } });
        if (!original.validated_prompt || !original.singing_validation || !original.singing_execution || !continuity.node.params.singing_execution ||
            original.singing_execution_sha256 !== singingExecutionHash(original.singing_execution) ||
            original.singing_execution_sha256 !== singingExecutionHash(continuity.node.params.singing_execution)) {
          throw new PlatformError("GRAPH_CONFLICT", "演唱任务的原执行契约已变化", "保留歌曲窗口与原演唱配置。", 409);
        }
        const frozenPrompt = original.validated_prompt as RunningHubWorkflowPrompt;
        if (fields.some(field => !frozenPrompt[field.nodeId] || frozenPrompt[field.nodeId]!.inputs[field.fieldName] !== field.fieldValue)) {
          throw new PlatformError("GRAPH_CONFLICT", "演唱冻结图与实际提交字段不一致", "核对原参数及上传文件；不补写冻结图。", 409);
        }
        const validation = validateWorkflowSingingExecution(workflow.doc, continuity.node, frozenPrompt,
          staged as Record<string, { material_id: string; mime_type: string; sha256: string; input_file: string }>,
          { store: this.workflows.getStore(), project_id: projectId, inputs });
        if (!validation || JSON.stringify(validation) !== JSON.stringify(original.singing_validation)) {
          throw new PlatformError("GRAPH_CONFLICT", "演唱原冻结校验与重新校验不一致", "保持原歌曲窗口、交付范围和续接约束。", 409);
        }
      }
    }
    // Only the read-only query is eligible. All source/ownership validation above,
    // createTask uncertainty, download failures and real terminal codes retain their semantics.
    const observation = original.observation_recovery as { queries: number; transient_errors: number; expires_at: string; exhausted?: boolean } | undefined;
    if (observation) {
      if (!Number.isInteger(observation.queries) || observation.queries < 1 || !Number.isInteger(observation.transient_errors) || observation.transient_errors < 1)
        throw new PlatformError("GRAPH_CONFLICT", "原云任务观察预算快照无效", "核对原回执，不重新提交。", 409);
      const expired = !Number.isFinite(Date.parse(observation.expires_at)) || Date.now() >= Date.parse(observation.expires_at);
      if (observation.exhausted || expired || observation.queries >= 240 || observation.transient_errors >= 8) {
        this.receipts.record(runId, receipt.state, { observation_recovery: { ...observation, exhausted: true, requires_manual_observation: true } });
        // A distinct code: GraphJobService finishes the job as failed with it (the original task is kept, nothing was resubmitted) and the task view reports the outcome unknown.
        throw new PlatformError("PROVIDER_OBSERVATION_EXHAUSTED", "云端任务多次查询失败，已停止自动查询；原任务未重新提交",
          "用 acp graph provider-tasks <job> 核对，再只读对账（reconcile-cloud）；不要重新生成", 503);
      }
      observation.queries++;
      this.receipts.record(runId, receipt.state, { observation_recovery: observation });
    }
    let result: QueryOutputsResult;
    try { result = await client.queryOutputs(receipt.external_task_id,address=>this.progressSocket(runId,client,address,receipt.external_task_id!,Object.fromEntries((workflow.doc.nodes as UiNode[]??[]).map(item=>[String(item.id),{class_type:item.type}])))); }
    catch (error) {
      if (!["submitted", "succeeded"].includes(receipt.state)) throw error;
      const deferred = error instanceof RunningHubObservationDeferredError ? error : null;
      const next = observation ?? { queries: 1, transient_errors: 0, expires_at: new Date(Date.now() + 30 * 60_000).toISOString() };
      // Every failed query counts one error in the budget, a deferred (transient) one and any other: a permanent error (401/403, a relay HTML page) then
      // exhausts the budget instead of looping forever. Only the deferred ones are kept pending below; the rest are rethrown as before.
      next.transient_errors++;
      this.receipts.record(runId, receipt.state, { observation_recovery: { ...next, last_reason: deferred ? deferred.reason : (error instanceof PlatformError ? error.code : error instanceof Error ? error.name : "query_error"),
        ...(deferred?.httpStatus ? { last_http_status: deferred.httpStatus } : {}), last_deferred_at: new Date().toISOString(), original_task_id: receipt.external_task_id } });
      if (!deferred) throw error;
      // Managed SOP callers already poll this exact acknowledged task. Keep a
      // transient read-only observation pending without terminalizing its parent.
      // The durable observation error/count/expiry limits above still apply.
      if (observationOptions?.waitForDeferredObservation === true) return null;
      throw new PlatformError("ADAPTER_UNAVAILABLE", "已确认的原云任务查询暂时不可用，保留原Task继续对账", "不重复提交；后台有界查询原Task。", 504);
    }
    // The query answered (whatever the answer: still running, failed, done): the budget measures one continuous outage, not the job's lifetime.
    if (observation) this.receipts.clearObservationRecovery(runId);
    // "Success" with no files: RunningHub also answers this for a task that has ENDED without any output (ComfyUI drops the output branches that fail validation,
    // e.g. a model file the site does not have, and runs the rest: the task "succeeds" in seconds and saves nothing). Ask the task's own status once; an ended
    // task is a terminal failure instead of a wait that never ends. Read-only; nothing is resubmitted.
    if ([0, 200].includes(result.code) && !result.data?.length && typeof client.queryTaskDetailsV2 === 'function') {
      let details: Record<string, unknown> | null = null;
      try { details = await client.queryTaskDetailsV2(receipt.external_task_id); } catch { details = null; }
      const status = typeof details?.status === 'string' ? details.status.toUpperCase() : '';
      if (['SUCCESS', 'SUCCEEDED', 'FINISHED', 'COMPLETED', 'FAILED', 'FAIL', 'ERROR', 'CANCELLED', 'CANCELED'].includes(status)) {
        this.progressSockets.get(runId)?.stop(); this.progressSockets.delete(runId);
        this.receipts.record(runId, "failed", { provider_code: result.code, provider_message: result.msg, provider_task_status: status, provider_no_outputs: true,
          ...(details?.errorMessage ? { provider_error_message: details.errorMessage } : {}), ...(details?.failedReason ? { provider_failure: details.failedReason } : {}) });
        throw new PlatformError('TASK_NOT_RUNNABLE', `RunningHub 任务已结束（${status}）但没有任何产物：多半是保存节点所在分支没通过校验（例如该站没有的模型或 LoRA 文件），只跑了其余节点`,
          '核对该站的模型与 LoRA 文件名后修正工作流再提交新任务；原任务保留，不自动重发。', 502);
      }
    }
    if (result.code === 804 || result.code === 813 || (result.code > 200 && result.code < 300) || ([0, 200].includes(result.code) && !result.data?.length)) {
      if(result.code===813)this.receipts.progress(runId,{stage:'queued'});
      else if(result.code===804){this.receipts.running(runId);}
      return null;
    }
    this.progressSockets.get(runId)?.stop();this.progressSockets.delete(runId);
    if (![0, 200].includes(result.code)) {
      this.receipts.record(runId, "failed", { provider_code: result.code, provider_message: result.msg, ...(result.failure ? { provider_failure: result.failure } : {}) });
      const failure = runningHubFailureSummary(result);
      throw new PlatformError(failure.code, failure.message, failure.fix, 502);
    }
    this.receipts.progress(runId,{stage:'downloading'});
    let outputs = await downloadCloudWorkflowOutputs(client, workflow, result, receipt.external_task_id);
    for (const output of Object.values(outputs)) output.metadata = { ...output.metadata, runninghub_site: binding, runninghub_workflow_id: original.runninghub_workflow_id, workflow_input_files: original.workflow_input_files ?? {},
      ...(original.video_stage_gate ? { video_stage_gate: original.video_stage_gate } : {}), ...(original.singing_continuity ? { singing_continuity: original.singing_continuity } : {}),
      ...(original.singing_validation ? { singing_execution: original.singing_execution, singing_execution_sha256: original.singing_execution_sha256, ...(original.singing_validation as Record<string, unknown>) } : {}) };
    validateImageRegionEditOutputs(this.workflows, projectId, node, workflow, inputs, outputs);
    this.receipts.progress(runId,{stage:'validating'});
    validatePublicVideoOutput(outputs, original.video_stage_gate);
    silenceWorkflowVideo(outputs, original.singing_execution as { output_audio?: unknown } | undefined);
    outputs = await finalizeWorkbenchMotionOutputs(node, inputs, outputs, runId, original.video_stage_gate);
    this.receipts.record(runId, "succeeded", { output_files: result.data, completed_at: new Date().toISOString() });
    return outputs;
  }

  async cancel(runId: string): Promise<void> {
    const receipt = this.receipts.get(runId);
    if (!receipt || receipt.provider !== "runninghub" || ["failed", "canceled", "succeeded"].includes(receipt.state)) return;
    if (!receipt.external_task_id) throw new PlatformError("RUNTIME_BUSY", "云端提交状态未知，不能确认取消", "核对 RunningHub 外部任务 ID 后再取消。", 409);
    const { client } = this.receiptClient(JSON.parse(receipt.receipt_json));
    const result = await client.cancelTask(receipt.external_task_id);
    if (![0, 200].includes(result.code)) throw new PlatformError("ADAPTER_UNAVAILABLE", `RunningHub 未确认取消 [${result.code}] ${result.msg}`, "查询原任务状态后重试。", 503);
    this.receipts.record(runId, "canceled", { canceled_at: new Date().toISOString(), cancel_code: result.code });
  }
}
