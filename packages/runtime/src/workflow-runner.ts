import { assertKreaRequiredLoras } from '@acp/contract/image';
import { assertCurrentMusicGeneration } from './music/generation-retirement.ts';
import { assertLocalGpuEnabled } from './system/local-gpu.ts';
import { machineConfig } from './config/machine.ts';
import { PlatformError, R2T2_BUILTIN_WORKFLOW_IDS, R2T2TranscriptionOptions, LOCAL_VIDEO_TIMEOUT_MS, type GraphNode, type WorkflowIOPort } from "@acp/contract";
import { canonicalGraphSha256, compilePlanSha256 } from "@acp/adapter-runninghub";
import { R2T2AsrService, r2t2NodeOutputs } from "./media/r2t2-asr-service.ts";
import { ComfyClient, WORKFLOW_FILE_EXTENSIONS, validateWorkflowArtifact, validateSingingExecutionGraph, validateDepthExecution, videoConfigurationSha256, type SingingExecutionContract } from "@acp/adapter-comfyui";
import { WorkflowService, type WorkflowDetail } from "./workflows/workflow-service.ts";
import { cloudWorkflowField, workflowInstanceInputs } from "./execution/workflow-inputs.ts";
import { compileLocalInlineSubmission, finishInlineOutputs } from "./execution/local-inline.ts";
import { isWorkspaceRegionEdit, validateImageRegionEditLocalRecovery, validateImageRegionEditLocalSubmission, validateImageRegionEditOutputs } from "./features/image/region-edit.ts";
import type { InlineGraphResolver } from "./execution/runninghub-inline.ts";
import { requireMusicNodeCreativeAsync } from './music/creative-admission.ts';
import { DirectComfyTasks } from "./execution/direct-comfy-tasks.ts";
import { createHash } from "node:crypto";
import { materialMimeMatches, expectedMaterialType } from "./execution/node-execution.ts";
import { verifySingingCheckpointOwnership, singingExecutionHash } from "./features/video/execution/singing-checkpoint-validator.ts";
import { resolveSingingContinuity } from "./features/video/execution/singing-continuity.ts";
import type { Store } from "./db.ts";
import type { VideoStageSubmissionHook } from "./features/video/execution/video-stage-runtime-hook.ts";

type MaterialInput = { material_id: string; mime_type: string; bytes: Buffer };
type UiNode = { id: number; type: string; mode?: number; inputs?: Array<{ name: string; link: number | null; widget?: { name?: string } }>; widgets_values?: unknown[]; widgets_values_named?: Record<string, unknown> };
type ObjectNodeInfo = { input?: { required?: Record<string, unknown>; optional?: Record<string, unknown> }; input_order?: { required?: string[]; optional?: string[] }; output_node?: boolean };
type Artifact = { bytes: Buffer; mime: string; metadata?: Record<string, unknown> };

/** Enforce singing safety on the final graph and the bytes actually staged for LoadLatent. */
export function validateWorkflowSingingExecution(doc: Record<string, unknown>, node: GraphNode, prompt: Record<string, { class_type: string; inputs: Record<string, unknown> }>, staged: Record<string, { sha256: string; input_file: string }>, ownership?: { store: Store; project_id: string; inputs: Record<string, MaterialInput> }) {
  const builtin = (doc.extra as { acp?: { builtin_workflow_id?: string } } | undefined)?.acp?.builtin_workflow_id;
  if (!builtin?.startsWith("h3_singing_")) return;
  const contract = node.params.singing_execution as SingingExecutionContract | undefined;
  if (!contract || contract.workflow_id !== builtin) throw new PlatformError("VALIDATION_FAILED", "演唱工作流缺少匹配的执行契约", "使用已冻结的原曲区间和演唱配置。", 422);
  // MV keeps audio conditioning for articulation; only the original song is mixed in post.
  if (contract.output_audio === "silent" && prompt["84"]?.class_type === "VHS_VideoCombine") delete prompt["84"].inputs.audio;
  const validation = validateSingingExecutionGraph(prompt, contract);
  if (builtin === "h3_singing_continuation") {
    for (const [port, id, hash] of [["context_video_latent", "153", contract.context_provenance?.video_sha256], ["context_audio_latent", "154", contract.context_provenance?.audio_sha256]] as const) {
      const input = staged[port];
      if (!input || input.sha256 !== hash || prompt[id]?.inputs.latent !== input.input_file) throw new PlatformError("GRAPH_CONFLICT", "实际续接 latent 与前序散列或加载文件不一致", "连接原前序运行产物；不能以文件名作为散列。", 409);
    }
    if (!ownership) throw new PlatformError("GRAPH_CONFLICT", "续接缺少真实 checkpoint 登记归属核验", "核对同一成功前序run的真实素材。", 409);
    verifySingingCheckpointOwnership(ownership.store, ownership.project_id, contract, prompt, ownership.inputs);
  }
  return validation;
}

/** V3 dynamic controls use dotted prompt keys; only selected/connected children are compiled. */
export function workflowInputDefinitions(definition: ObjectNodeInfo, ui: UiNode, overrides: Map<string, unknown>) {
  const inputs = { ...(definition.input?.required ?? {}), ...(definition.input?.optional ?? {}) };
  const roots = [...(definition.input_order?.required ?? Object.keys(definition.input?.required ?? {})), ...(definition.input_order?.optional ?? Object.keys(definition.input?.optional ?? {}))];
  const ordered: string[] = [];
  const present = new Set([
    ...(ui.inputs ?? []).filter(entry => typeof entry.link === 'number').map(entry => entry.name),
    ...Object.keys(ui.widgets_values_named ?? {}),
    ...[...overrides.keys()].filter(key => key.startsWith(`${ui.id}:`)).map(key => key.slice(`${ui.id}:`.length)),
  ]);
  const visit = (key: string, descriptor: unknown, depth: number) => {
    if (depth > 16) throw new PlatformError('GRAPH_INVALID', '动态工作流控件嵌套过深', '简化动态参数。', 422);
    if (Array.isArray(descriptor) && descriptor[0] === 'COMFY_AUTOGROW_V3') {
      const template = descriptor[1]?.template;
      const names: unknown = Array.isArray(template?.names) ? template.names
        : typeof template?.prefix === 'string' && Number.isInteger(template.max) && template.max >= 1 && template.max <= 100
          ? Array.from({ length: template.max }, (_, index) => `${template.prefix}${index}`) : null;
      const child = Object.values(template?.input?.required ?? {})[0] ?? Object.values(template?.input?.optional ?? {})[0];
      if (!Array.isArray(names) || names.length > 100 || names.some(name => typeof name !== 'string' || !name) || !child) {
        throw new PlatformError('GRAPH_INVALID', '动态参考插槽定义无效', '核对已安装算子的动态输入模板。', 422);
      }
      const children = names.map(name => `${key}.${name}`);
      if ([...present].some(name => name.startsWith(`${key}.`) && !children.includes(name))) {
        throw new PlatformError('GRAPH_INVALID', '动态参考插槽名称未知或超出上限', '使用算子声明的参考插槽。', 422);
      }
      for (const childKey of children.filter(name => present.has(name))) {
        inputs[childKey] = child;
        visit(childKey, child, depth + 1);
      }
      return;
    }
    ordered.push(key);
    if (!Array.isArray(descriptor) || descriptor[0] !== 'COMFY_DYNAMICCOMBO_V3') return;
    const options = descriptor[1]?.options;
    const selected = overrides.get(`${ui.id}:${key}`) ?? ui.widgets_values_named?.[key];
    if (!Array.isArray(options)) return;
    const option = options.find((entry: { key?: string }) => entry.key === selected);
    if (!option) return;
    for (const section of [option.inputs?.required, option.inputs?.optional]) {
      for (const [name, child] of Object.entries(section ?? {})) {
        const childKey = `${key}.${name}`;
        inputs[childKey] = child;
        visit(childKey, child, depth + 1);
      }
    }
  };
  for (const key of roots) visit(key, inputs[key], 0);
  return { inputs, ordered };
}

const scalarKinds = new Set(["INT", "FLOAT", "STRING", "BOOLEAN", "COMBO", "COMFY_DYNAMICCOMBO_V3"]);
function inputType(definition: unknown): unknown {
  return Array.isArray(definition) ? definition[0] : undefined;
}
function isWidget(definition: unknown): boolean {
  const type = inputType(definition);
  return Array.isArray(type) || scalarKinds.has(String(type));
}
function widgetValueMatches(value: unknown, definition: unknown): boolean {
  const type = inputType(definition);
  if (Array.isArray(type)) return type.includes(value);
  if (type === "INT" || type === "FLOAT") return typeof value === "number";
  if (type === "BOOLEAN") return typeof value === "boolean";
  if (type === "STRING") return typeof value === "string";
  if (type === "COMBO") return typeof value === "string";
  return true;
}
function normalizeCombo(value: unknown, definition: unknown): unknown {
  const type = inputType(definition);
  const choices = type === "COMBO" && Array.isArray(definition)
    ? (definition[1] as { options?: unknown[] } | undefined)?.options
    : type;
  if (!Array.isArray(choices) || typeof value !== "string" || choices.includes(value)) return value;
  const normalized = value.replace(/\//g, "\\").toLowerCase();
  return choices.find((choice) => typeof choice === "string" && choice.replace(/\//g, "\\").toLowerCase() === normalized) ?? value;
}

/** The combo options of an input spec (`[[...]]`, or `['COMBO', { options }]`), null when the input is not a combo. */
function comboChoices(spec: unknown): readonly unknown[] | null {
  if (!Array.isArray(spec)) return null;
  if (Array.isArray(spec[0])) return spec[0];
  if (spec[0] === "COMBO") return Array.isArray((spec[1] as { options?: unknown } | undefined)?.options) ? (spec[1] as { options: unknown[] }).options : [];
  return null;
}
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

export class WorkflowRunner {
  private readonly client: ComfyClient;
  private readonly baseUrl: string;
  constructor(private readonly workflows: WorkflowService, baseUrl = machineConfig().comfyUrl, private readonly ensureLocalGpuReady?: (signal?: AbortSignal) => Promise<void>, private readonly directComfy?: DirectComfyTasks,
    private readonly videoStageSubmission?: VideoStageSubmissionHook,
    /** Where a node with `inline_target: 'local'` finds its canonical graph. Without one, a local inline node is refused before any upload. */
    private readonly inlineGraphs?: InlineGraphResolver) {
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.client = new ComfyClient(this.baseUrl);
  }

  usesCpuAsr(projectId: string, node: GraphNode): boolean {
    if (process.env.ACP_R2T2_CPU_ONLY !== '1' || node.kind !== 'workflow') return false;
    const workflow = this.workflows.getWorkflow(projectId, String(node.params.workflow_id), node.params.workflow_revision === undefined ? undefined : Number(node.params.workflow_revision));
    const builtin = (workflow.doc.extra as { acp?: { builtin_workflow_id?: string } } | undefined)?.acp?.builtin_workflow_id;
    return Boolean(builtin && (R2T2_BUILTIN_WORKFLOW_IDS as readonly string[]).includes(builtin));
  }

  async run(projectId: string, node: GraphNode, inputs: Record<string, MaterialInput>, runId: string, signal?: AbortSignal): Promise<Record<string, Artifact>> {
    const workflowId = String(node.params.workflow_id ?? "");
    if (!workflowId) throw new PlatformError("GRAPH_INVALID", `${node.title} 未选择工作流`, "选择或导入真实 ComfyUI 工作流。", 422);
    const pinned = Number(node.params.workflow_revision ?? this.workflows.getWorkflow(projectId, workflowId).revision);
    if (!Number.isInteger(pinned) || pinned < 1) throw new PlatformError("GRAPH_INVALID", `${node.title} 的工作流修订无效`, "选择有效的固定版本。", 422);
    const workflow = this.workflows.getWorkflow(projectId, workflowId, pinned);
    if (workflow.doc.execution_mode === "adoption_only") throw new PlatformError("ADAPTER_UNAVAILABLE", "该工作流仅用于导入原任务产物", "使用正式生成工作流，不从回执记录重新执行模型。", 503);
    // A prepared region edit runs only on its frozen route, and on this machine that is the inline one: a node that lost `inline_target` (with or without its other
    // markers) must not fall through to a rebuild of the library document below, which none of the region-edit gates would see.
    if (node.params.inline_target === undefined && isWorkspaceRegionEdit(node, workflow)) throw new PlatformError("GRAPH_CONFLICT", "区域编辑节点只能走冻结的内联路线", "用原请求重新准备该区域编辑；不改写已冻结的节点。", 409);
    const templateId = (workflow.doc.extra as { acp?: { builtin_workflow_id?: string } } | undefined)?.acp?.builtin_workflow_id;
    assertCurrentMusicGeneration(node.params, workflow.doc);
    await requireMusicNodeCreativeAsync(node, inputs, workflow);
    const cpuAsr = this.usesCpuAsr(projectId, node);
    if (!cpuAsr) { assertLocalGpuEnabled(); await this.ensureLocalGpuReady?.(signal); }
    signal?.throwIfAborted();
    if (templateId?.startsWith("h3_singing_") && !node.params.singing_execution) throw new PlatformError("VALIDATION_FAILED", "演唱工作流缺少执行契约", "先冻结歌曲窗口和演唱配置。", 422);
    if (templateId && (R2T2_BUILTIN_WORKFLOW_IDS as readonly string[]).includes(templateId)) {
      const instance = workflowInstanceInputs(node, workflow.io_schema);
      const media = inputs.media;
      const mediaPort = workflow.io_schema.inputs.find((port) => port.port === "media");
      if (!media || !mediaPort) throw new PlatformError("PAUSE_MISSING_MATERIAL", "R2T2 工作流缺少音频或视频输入", "连接 media 端口。", 422);
      if (!materialMimeMatches(media.mime_type, expectedMaterialType(mediaPort.type)!)) throw new PlatformError("VALIDATION_FAILED", "R2T2 素材类型与模板来源不一致", "选择对应音频或视频来源模板。", 422);
      const values: Record<string, unknown> = {};
      for (const port of instance.ports.filter((entry) => entry.port !== "media")) {
        const provided = inputs[port.port];
        values[port.port] = provided ? provided.bytes.toString("utf8") : instance.values[port.port] ?? port.default;
        if (port.type === "scalar.number" && values[port.port] !== undefined) values[port.port] = Number(values[port.port]);
      }
      if (values.allow_partial !== undefined) {
        if (![0, 1].includes(Number(values.allow_partial))) throw new PlatformError("VALIDATION_FAILED", "allow_partial 须为 0 或 1", "明确选择是否接受截断字幕。", 422);
        values.allow_partial = Number(values.allow_partial) === 1;
      }
      const options = R2T2TranscriptionOptions.parse({ ...values, generate_srt: templateId.startsWith("r2t2_subtitle_") });
      const service = new R2T2AsrService(cpuAsr ? { worker_gpu_layers: 0 } : { comfy_url: this.baseUrl, ...(this.directComfy ? { direct_comfy: this.directComfy } : {}) });
      const binding = cpuAsr ? await service.cpuBinding() : undefined;
      const result = await service.transcribeBytes(media, options, { run_id: runId, ...(signal ? { signal } : {}) });
      if (binding && JSON.stringify(await service.cpuBinding()) !== JSON.stringify(binding)) throw new PlatformError('GRAPH_CONFLICT', 'CPU字幕执行文件或模型pins变化', '保留原运行与输入，不重复执行。', 409);
      const outputs = r2t2NodeOutputs(result);
      for (const output of Object.values(outputs)) output.metadata = { ...output.metadata, workflow_id: workflowId, workflow_revision: pinned, source_material_id: media.material_id, asr_options: options, ...(binding ? { execution_binding: binding, worker_gpu_layers: 0 } : {}) };
      return outputs;
    }
    // A local inline node runs the platform's canonical graph (compiled for this ComfyUI's node catalog), not a graph rebuilt from the library document below.
    if (node.params.inline_target !== undefined) return this.runInline(projectId, node, inputs, runId, workflow, workflowId, pinned, signal);
    const uiNodes = workflow.doc.nodes as UiNode[] | undefined;
    const links = workflow.doc.links as Array<unknown[]> | undefined;
    if (!Array.isArray(uiNodes) || !Array.isArray(links) || uiNodes.length === 0) {
      throw new PlatformError("GRAPH_INVALID", `${node.title} 的内部工作流为空`, "先编辑或导入包含真实算子的工作流。", 422);
    }
    const outputPorts = workflow.io_schema.outputs.filter((port) => !port.advanced);
    if (!outputPorts.length) throw new PlatformError("GRAPH_INVALID", `${node.title} 没有声明输出`, "在工作流接口映射里暴露实际输出。", 422);

    const selectedIds = new Set<number>();
    const linkById = new Map<number, { from: number; slot: number }>();
    for (const link of links) {
      if (!Array.isArray(link) || link.length < 5) continue;
      const [id, from, slot] = link;
      if (typeof id === "number" && typeof from === "number" && typeof slot === "number") linkById.set(id, { from, slot });
    }
    const nodeById = new Map(uiNodes.map((entry) => [entry.id, entry]));
    const visit = (id: number) => {
      if (selectedIds.has(id)) return;
      const current = nodeById.get(id);
      if (!current) throw new PlatformError("GRAPH_INVALID", `工作流缺少内部算子 #${id}`, "修复内部连线。", 422);
      if (current.mode === 4) throw new PlatformError("GRAPH_INVALID", `工作流输出依赖已禁用算子 #${id}`, "启用或移除该算子。", 422);
      selectedIds.add(id);
      for (const input of current.inputs ?? []) {
        if (typeof input.link !== "number") continue;
        const upstream = linkById.get(input.link);
        if (!upstream) throw new PlatformError("GRAPH_INVALID", `工作流缺少内部连线 #${input.link}`, "修复内部连线。", 422);
        visit(upstream.from);
      }
    };
    for (const port of outputPorts) {
      if (port.bind.kind !== "artifact") throw new PlatformError("ADAPTER_UNAVAILABLE", `输出 ${port.port} 不是可下载文件绑定`, "将输出绑定到实际保存文件的算子。", 422);
      visit(port.bind.node_id);
    }

    const overrides = new Map<string, unknown>();
    const fileBindings = new Set<string>();
    const stagedInputs: Record<string, { material_id: string; mime_type: string; sha256: string; input_file: string }> = {};
    const instance = workflowInstanceInputs(node, workflow.io_schema);
    for (const port of instance.ports) {
      const input = inputs[port.port];
      let value: unknown = instance.values[port.port] ?? port.default;
      if (!input && value === undefined) {
        if (port.required) throw new PlatformError("PAUSE_MISSING_MATERIAL", `${node.title} 缺少 ${port.port}`, "连接对应的工作流输入端口。", 422);
        continue;
      }
      if (port.bind.kind !== "widget") throw new PlatformError("ADAPTER_UNAVAILABLE", `工作流输入 ${port.port} 尚不支持 ${port.bind.kind} 绑定`, "将端口映射到实际可写的参数控件。", 422);
      if (input && ["material.image", "material.mask", "material.audio", "material.video", "material.latent", "material.report", "material.any"].includes(port.type)) {
        const expected = expectedMaterialType(port.type);
        if (expected && !materialMimeMatches(input.mime_type, expected)) throw new PlatformError("GRAPH_INVALID", `工作流输入 ${port.port} 的素材类型与声明不符`, "连接对应类型的素材输入。", 422);
        const extension = validateWorkflowArtifact(input.bytes, input.mime_type).extension ?? WORKFLOW_FILE_EXTENSIONS[input.mime_type];
        if (!extension) throw new PlatformError("ADAPTER_UNAVAILABLE", `工作流暂不支持 ${input.mime_type} 文件`, "使用已支持的图片、音频或视频编码。", 422);
        const safePort = createHash("sha256").update(port.port).digest("hex").slice(0, 12);
        const safeRun = createHash("sha256").update(runId).digest("hex").slice(0, 24);
        const staged = await this.client.uploadWorkflowFile(input.bytes, `acp_wf_${safeRun}_${safePort}.${extension}`, input.mime_type);
        value = staged.subfolder ? `${staged.subfolder}/${staged.name}` : staged.name;
        stagedInputs[port.port] = { material_id: input.material_id, mime_type: input.mime_type, sha256: createHash("sha256").update(input.bytes).digest("hex"), input_file: String(value) };
      } else if (input?.mime_type.startsWith("text/")) {
        value = input.bytes.toString("utf8");
        if (port.type === "scalar.number") value = Number(value);
      } else if (input) {
        throw new PlatformError("ADAPTER_UNAVAILABLE", `工作流输入 ${port.port} 暂不能消费 ${input.mime_type}`, "连接声明类型的文件或文本输入。", 422);
      }
      if (port.type === "scalar.number" && (typeof value !== "number" || !Number.isFinite(value))) throw new PlatformError("VALIDATION_FAILED", `工作流输入 ${port.port} 必须是数字`, "填写有效数值或连接数字文本素材。", 422);
      const target = nodeById.get(port.bind.node_id);
      const widgetInputs = (target?.inputs ?? []).filter((entry) => entry.widget);
      const widgetName = widgetInputs[port.bind.widget_index]?.widget?.name ?? widgetInputs[port.bind.widget_index]?.name ??
        Object.keys(target?.widgets_values_named ?? {})[port.bind.widget_index] ?? port.port;
      const key = `${port.bind.node_id}:${widgetName}`;
      if (["material.image", "material.mask", "material.audio", "material.video", "material.latent", "material.report", "material.any"].includes(port.type)) fileBindings.add(key);
      overrides.set(key, value);
    }

    // LoadImage's combo values are generated from the current input folder.
    // Probe object_info after upload so the newly staged asset is a valid value.
    const objectInfo: Record<string, ObjectNodeInfo> = {};
    for (const classType of new Set(uiNodes.filter((entry) => selectedIds.has(entry.id)).map((entry) => entry.type))) {
      const infoResponse = await fetch(`${this.baseUrl}/object_info/${encodeURIComponent(classType)}`, { signal: AbortSignal.timeout(20_000) });
      if (!infoResponse.ok) throw new PlatformError("COMFY_UNAVAILABLE", `无法取得 ComfyUI 算子 ${classType} 的定义`, "检查本机 ComfyUI 服务。", 503);
      Object.assign(objectInfo, await infoResponse.json() as Record<string, ObjectNodeInfo>);
    }

    const prompt: Record<string, { class_type: string; inputs: Record<string, unknown> }> = {};
    for (const ui of uiNodes.filter((entry) => selectedIds.has(entry.id))) {
      const definition = objectInfo[ui.type];
      if (!definition) throw new PlatformError("ADAPTER_UNAVAILABLE", `ComfyUI 不认识算子 ${ui.type}`, "安装缺失的节点扩展或换用可用的工作流。", 422);
      const { inputs: inputDefs, ordered } = workflowInputDefinitions(definition, ui, overrides);
      const linked = new Map((ui.inputs ?? []).filter((entry) => typeof entry.link === "number").map((entry) => [entry.name, entry.link as number]));
      const widgets = Array.isArray(ui.widgets_values) ? [...ui.widgets_values] : [];
      let widgetIndex = 0;
      const compiled: Record<string, unknown> = {};
      for (const key of ordered) {
        const definitionInput = inputDefs[key];
        const overrideKey = `${ui.id}:${key}`;
        if (overrides.has(overrideKey)) {
          const normalized = normalizeCombo(overrides.get(overrideKey), definitionInput);
          if (fileBindings.has(overrideKey)) {
            const type = inputType(definitionInput);
            const choices = Array.isArray(type) ? type : type === "COMBO" && Array.isArray(definitionInput) ? (definitionInput[1] as { options?: unknown[] } | undefined)?.options : undefined;
            const stagedFile = Object.values(stagedInputs).some(entry => entry.input_file === normalized);
            if (typeof normalized !== "string" || !(Array.isArray(choices) ? choices.includes(normalized) : type === "STRING" && stagedFile)) throw new PlatformError("GRAPH_INVALID", `文件输入 ${ui.id}.${key} 不是本机已知的可选文件`, "映射到文件加载控件；字符串路径只接受本次上传回执，不接受任意磁盘路径。", 422);
          }
          compiled[key] = normalized;
          continue;
        }
        const linkId = linked.get(key);
        if (linkId !== undefined) {
          const from = linkById.get(linkId)!;
          compiled[key] = [String(from.from), from.slot];
          continue;
        }
        if (!isWidget(definitionInput)) continue;
        const namedValue = ui.widgets_values_named?.[key];
        if (namedValue !== undefined) {
          compiled[key] = normalizeCombo(namedValue, definitionInput);
          widgetIndex++;
          continue;
        }
        while (widgetIndex < widgets.length && !widgetValueMatches(widgets[widgetIndex], definitionInput)) widgetIndex++;
        if (widgetIndex < widgets.length) compiled[key] = normalizeCombo(widgets[widgetIndex++], definitionInput);
        else if (Array.isArray(definitionInput) && typeof definitionInput[1] === "object" && definitionInput[1] !== null && "default" in definitionInput[1]) compiled[key] = (definitionInput[1] as { default: unknown }).default;
      }
      prompt[String(ui.id)] = { class_type: ui.type, inputs: compiled };
    }
    assertKreaRequiredLoras(prompt);
    assertCurrentMusicGeneration(node.params, workflow.doc, prompt);
    signal?.throwIfAborted();
    validateDepthExecution(workflow.doc, prompt);
    const originalReceipt = node.params.singing_continuity === undefined ? undefined : this.workflows.getStore().db.prepare("SELECT receipt_json FROM graph_provider_tasks WHERE node_run_id=?").get(runId);
    const continuity = resolveSingingContinuity({ store: this.workflows.getStore(), projectId, node, runId, prompt, inputs,
      ...(originalReceipt ? { recovery: { proof: JSON.parse(String(originalReceipt.receipt_json)).context?.outputs?.video_latent?.metadata?.singing_continuity } } : {}) });
    const singingValidation = validateWorkflowSingingExecution(workflow.doc, continuity.node, prompt, stagedInputs, { store: this.workflows.getStore(), project_id: projectId, inputs });
    const videoStageGate = await this.videoStageSubmission?.({ project_id: projectId, run_id: runId, node: continuity.node, workflow,
      effective_graph: prompt, inputs, staged: stagedInputs });
    signal?.throwIfAborted();
    if (singingValidation && !videoStageGate) throw new PlatformError("ADAPTER_UNAVAILABLE", "演唱提交未接入样片阶段校验", "通过平台统一执行器生成约1MP（768x1344）样片。", 503);
    if (!this.directComfy) throw new PlatformError("ADAPTER_UNAVAILABLE", "本地工作流持久任务服务未配置", "使用平台统一执行器启动工作流。", 503);
    const bindings: Record<string, { node_id: string; file_index?: number; metadata: Record<string, unknown> }> = {};
    for (const port of outputPorts) {
      const id = String((port.bind as Extract<WorkflowIOPort["bind"], { kind: "artifact" }>).node_id);
      const bind = port.bind as Extract<WorkflowIOPort["bind"], { kind: "artifact" }>;
      bindings[port.port] = { node_id: id, ...(bind.file_index === undefined ? {} : { file_index: bind.file_index }), metadata: { workflow_id: workflowId, workflow_revision: pinned, workflow_input_files: stagedInputs,
        ...(videoStageGate ? { video_stage_gate: videoStageGate } : {}), ...(continuity.proof ? { singing_continuity: continuity.proof } : {}),
        ...(singingValidation ? { singing_execution: continuity.node.params.singing_execution, singing_execution_sha256: singingExecutionHash(continuity.node.params.singing_execution), ...singingValidation } : {}) } };
    }
    return this.directComfy.run(runId, { base_url: this.baseUrl, client_id: `acp-${runId}`, prompt, family: "workflow", timeout_ms: 600_000, outputs: bindings }, workflowId, pinned, signal);
  }

  /**
   * The region-edit gates of a local inline run that is recovered from its frozen receipt by the executor (a Runtime restart) instead of by `run`: without `outputs`, the
   * frozen request against the actual inputs, before ComfyUI's history is read again; with them, the original pixel and latent gates on the six downloaded outputs. A node
   * that is not a region edit passes untouched.
   */
  checkRecoveredInline(projectId: string, node: GraphNode, inputs: Record<string, MaterialInput>, outputs?: Record<string, Artifact>): void {
    const workflow = this.workflows.getWorkflow(projectId, String(node.params.workflow_id), Number(node.params.workflow_revision));
    if (outputs) validateImageRegionEditOutputs(this.workflows, projectId, node, workflow, inputs, outputs);
    else validateImageRegionEditLocalRecovery(this.workflows, projectId, node, workflow, inputs);
  }

  /**
   * A local inline run (docs/plans/portable-runninghub-workflows-20261110.md, phase 3): the platform's canonical graph of the node's binding, compiled against this
   * ComfyUI's node catalog, with the node's inputs written into it, submitted through the durable direct-Comfy receipt. Nothing is rebuilt from the library document.
   * Every refusal up to the upload (a changed graph, a binding moved elsewhere, a graph that does not compile, a missing file) happens before anything is uploaded or
   * any receipt exists; a run that already has a receipt only continues from the request frozen in it.
   */
  private async runInline(projectId: string, node: GraphNode, inputs: Record<string, MaterialInput>, runId: string, workflow: WorkflowDetail, workflowId: string, pinned: number, signal?: AbortSignal): Promise<Record<string, Artifact>> {
    if (node.params.inline_target !== "local") throw new PlatformError("GRAPH_INVALID", `未知的内联目标 ${String(node.params.inline_target)}`, "inline_target 只能是 local；通过图片或视频工作区重新准备。", 422);
    if (!this.directComfy) throw new PlatformError("ADAPTER_UNAVAILABLE", "本地工作流持久任务服务未配置", "使用平台统一执行器启动工作流。", 503);
    const frozen = this.directComfy.frozenContext(runId);
    if (frozen) {
      if (!frozen.inline) throw new PlatformError("GRAPH_CONFLICT", "该运行已有的本地回执不是内联提交", "核对原回执，不重复提交。", 409);
      // A region edit is held to its frozen request before the receipt is observed again and to the original pixel and latent gates on its six outputs (as on a site).
      validateImageRegionEditLocalRecovery(this.workflows, projectId, node, workflow, inputs);
      const resumed = await this.directComfy.run(runId, frozen, workflowId, pinned, signal);
      finishInlineOutputs(resumed);
      validateImageRegionEditOutputs(this.workflows, projectId, node, workflow, inputs, resumed);
      return resumed;
    }
    const outputPorts = workflow.io_schema.outputs.filter((port) => !port.advanced);
    if (!outputPorts.length) throw new PlatformError("GRAPH_INVALID", `${node.title} 没有声明输出`, "在工作流接口映射里暴露实际输出。", 422);
    const local = await compileLocalInlineSubmission({ source: this.client, node, workflow, resolver: this.inlineGraphs });
    // A region edit: the frozen request, the immutable node, the actual input bytes and the native-high template, before anything is uploaded or any receipt exists (a site does the same).
    validateImageRegionEditLocalSubmission(this.workflows, projectId, node, workflow, inputs, local.original);
    signal?.throwIfAborted();
    for (const port of outputPorts) {
      if (port.bind.kind !== "artifact" || !local.compiled[String(port.bind.node_id)]) throw new PlatformError("GRAPH_INVALID", `输出 ${port.port} 在原件图里没有对应的保存算子`, "核对具名输出映射。", 422);
    }
    const instance = workflowInstanceInputs(node, workflow.io_schema);
    const fields: Array<{ nodeId: string; field: string; value: string | number | boolean; uploaded: boolean }> = [];
    const stagedInputs: Record<string, { material_id: string; mime_type: string; sha256: string; input_file: string }> = {};
    const fileTypes = ["material.image", "material.mask", "material.audio", "material.video", "material.latent", "material.report", "material.any"];
    for (const port of instance.ports) {
      const input = inputs[port.port];
      let value: unknown = instance.values[port.port] ?? port.default;
      if (!input && value === undefined) {
        if (port.required) throw new PlatformError("PAUSE_MISSING_MATERIAL", `${node.title} 缺少 ${port.port}`, "连接对应的工作流输入端口。", 422);
        continue;
      }
      // The same named field a site node resolves (the compiler never renames a node or its inputs).
      const field = cloudWorkflowField(workflow, port, local.compiled);
      let uploaded = false;
      if (input && fileTypes.includes(port.type)) {
        const expected = expectedMaterialType(port.type);
        if (expected && !materialMimeMatches(input.mime_type, expected)) throw new PlatformError("GRAPH_INVALID", `工作流输入 ${port.port} 的素材类型与声明不符`, "连接对应类型的素材输入。", 422);
        const extension = validateWorkflowArtifact(input.bytes, input.mime_type).extension ?? WORKFLOW_FILE_EXTENSIONS[input.mime_type];
        if (!extension) throw new PlatformError("ADAPTER_UNAVAILABLE", `工作流暂不支持 ${input.mime_type} 文件`, "使用已支持的图片、音频或视频编码。", 422);
        const safePort = createHash("sha256").update(port.port).digest("hex").slice(0, 12), safeRun = createHash("sha256").update(runId).digest("hex").slice(0, 24);
        const staged = await this.client.uploadWorkflowFile(input.bytes, `acp_wf_${safeRun}_${safePort}.${extension}`, input.mime_type);
        value = staged.subfolder ? `${staged.subfolder}/${staged.name}` : staged.name;
        stagedInputs[port.port] = { material_id: input.material_id, mime_type: input.mime_type, sha256: createHash("sha256").update(input.bytes).digest("hex"), input_file: String(value) };
        uploaded = true;
      } else if (input?.mime_type.startsWith("text/")) {
        value = input.bytes.toString("utf8");
        if (port.type === "scalar.number") value = Number(value);
      } else if (input) {
        throw new PlatformError("ADAPTER_UNAVAILABLE", `工作流输入 ${port.port} 暂不能消费 ${input.mime_type}`, "连接声明类型的文件或文本输入。", 422);
      }
      if (port.type === "scalar.number" && (typeof value !== "number" || !Number.isFinite(value))) throw new PlatformError("VALIDATION_FAILED", `工作流输入 ${port.port} 必须是数字`, "填写有效数值或连接数字文本素材。", 422);
      if (typeof value !== "string" && typeof value !== "boolean" && (typeof value !== "number" || !Number.isFinite(value))) throw new PlatformError("VALIDATION_FAILED", `工作流输入 ${port.port} 必须是明确标量或素材文件`, "核对输入接口类型。", 422);
      fields.push({ nodeId: String(port.bind.node_id), field, value, uploaded });
    }
    // ComfyUI builds a loader's file list from the folder on every request: the file just uploaded must be listed (otherwise the prompt would be refused at validation,
    // after a receipt exists). The names are compared as ComfyUI spells them (a subfolder may use either separator); the graph gets the spelling ComfyUI lists.
    for (const slot of fields.filter((entry) => entry.uploaded)) {
      const classType = local.compiled[slot.nodeId]!.class_type;
      const definition = await this.client.getNodeDefinition(classType);
      const spec = (definition?.input?.required as Record<string, unknown> | undefined)?.[slot.field] ?? (definition?.input?.optional as Record<string, unknown> | undefined)?.[slot.field];
      const choices = comboChoices(spec);
      if (choices === null) continue;
      const listed = choices.includes(slot.value) ? slot.value
        : choices.find((choice) => typeof choice === "string" && typeof slot.value === "string" && choice.replace(/[\\/]/g, "/").toLowerCase() === slot.value.replace(/[\\/]/g, "/").toLowerCase());
      if (typeof listed !== "string") throw new PlatformError("GRAPH_INVALID", `文件输入 ${slot.nodeId}.${slot.field} 不是本机已知的可选文件`, "上传的文件没有出现在本机 ComfyUI 的文件列表里；检查 ComfyUI 的 input 目录后重试，本次没有提交。", 422);
      slot.value = listed;
      for (const entry of Object.values(stagedInputs)) if (entry.input_file !== listed && entry.input_file.replace(/[\\/]/g, "/").toLowerCase() === listed.replace(/[\\/]/g, "/").toLowerCase()) entry.input_file = listed;
    }
    const final = structuredClone(local.compiled);
    for (const slot of fields) final[slot.nodeId]!.inputs[slot.field] = slot.value;
    assertKreaRequiredLoras(final);
    assertCurrentMusicGeneration(node.params, workflow.doc, final);
    signal?.throwIfAborted();
    validateDepthExecution(workflow.doc, final);
    const continuity = resolveSingingContinuity({ store: this.workflows.getStore(), projectId, node, runId, prompt: final, inputs });
    const singingValidation = validateWorkflowSingingExecution(workflow.doc, continuity.node, final, stagedInputs, { store: this.workflows.getStore(), project_id: projectId, inputs });
    // The video gate compares the graph that would run with the binding's saved graph, so it gets the canonical graph with the same fields (before the compiler renamed
    // resources or filled defaults); the compiled graph is what is submitted and frozen below.
    const effective = structuredClone(local.original);
    for (const slot of fields) effective[slot.nodeId]!.inputs[slot.field] = slot.value;
    const videoStageGate = await this.videoStageSubmission?.({ project_id: projectId, run_id: runId, node: continuity.node, workflow,
      effective_graph: effective, inputs, staged: stagedInputs });
    signal?.throwIfAborted();
    if (singingValidation && !videoStageGate) throw new PlatformError("ADAPTER_UNAVAILABLE", "演唱提交未接入样片阶段校验", "通过平台统一执行器生成约1MP（768x1344）样片。", 503);
    const provenance = { execution_target: "local", inline_graph_ref: local.ref, provider_prompt_sha256: sha256(JSON.stringify(local.original)), canonical_graph_sha256: canonicalGraphSha256(local.original),
      compile_plan_sha256: compilePlanSha256(local.plan) };
    const bindings: Record<string, { node_id: string; file_index?: number; metadata: Record<string, unknown> }> = {};
    for (const port of outputPorts) {
      const bind = port.bind as Extract<WorkflowIOPort["bind"], { kind: "artifact" }>;
      bindings[port.port] = { node_id: String(bind.node_id), ...(bind.file_index === undefined ? {} : { file_index: bind.file_index }), metadata: { workflow_id: workflowId, workflow_revision: pinned, workflow_input_files: stagedInputs,
        ...provenance, ...(videoStageGate ? { video_stage_gate: videoStageGate, video_stage_gate_sha256: videoConfigurationSha256(videoStageGate) } : {}), ...(continuity.proof ? { singing_continuity: continuity.proof } : {}),
        ...(singingValidation ? { singing_execution: continuity.node.params.singing_execution, singing_execution_sha256: singingExecutionHash(continuity.node.params.singing_execution), ...singingValidation } : {}) } };
    }
    const inline = { submit_mode: "inline" as const, target: "local" as const, inline_graph_ref: local.ref, provider_prompt_sha256: provenance.provider_prompt_sha256, canonical_graph_sha256: provenance.canonical_graph_sha256,
      compile_plan: local.plan as unknown as Record<string, unknown>, compile_plan_sha256: provenance.compile_plan_sha256, compiled_workflow_sha256: sha256(JSON.stringify(final)) };
    // Any graph with a video output (a video binding, an MV or singing shot, a SOP video stage) gets the local video cap: a 1MP H3 shot alone samples for about 24 minutes.
    const producesVideo = local.ref.kind === "video" || outputPorts.some(port => port.type === "material.video");
    const outputs = await this.directComfy.run(runId, { base_url: this.baseUrl, client_id: `acp-${runId}`, prompt: final, family: "workflow", timeout_ms: producesVideo ? LOCAL_VIDEO_TIMEOUT_MS : 600_000, outputs: bindings, inline }, workflowId, pinned, signal);
    finishInlineOutputs(outputs);
    validateImageRegionEditOutputs(this.workflows, projectId, node, workflow, inputs, outputs);
    return outputs;
  }
}
