import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { PlatformError, QWEN_T2I_DEPRECATED_REASON, imageEditCapabilityForWorkflow, HighEditInputLayout, highEditReferenceOrder, LOCAL_VIDEO_TIMEOUT_MS, LocalVideoTier, localVideoDimensions, localImageDefaultSize, type GraphNode } from "@acp/contract";
import { rejectRetiredMusicGeneration } from '../music/generation-retirement.ts';
import { ComfyClient, COMFYUI_DEFAULT_BASE_URL, validateAgainstObjectInfo, validateNativeHighBinaryMask, validateNativeHighArtifacts, validateNativeHighCloudPrompt, type QwenEditVariantGraph } from "@acp/adapter-comfyui";
import { DirectComfyTasks } from "./direct-comfy-tasks.ts";
import type { NodeOutputs } from "./node-execution.ts";
import { RunningHubClient } from "@acp/adapter-runninghub";
import type { Store } from "../db.ts";
import type { RuntimeService } from "../store.ts";
import type { SubjectService } from "../assets/subject-service.ts";
import { synthesizeSapi } from "../media/tts.ts";
import { normalizeGeneratedVideo } from "../media/generated-video.ts";
import { runningHubGeometryOverrides, runningHubSeedOverride } from "../runninghub-geometry.ts";
import { resolveSubjectSnapshot } from "../assets/subject-profile.ts";
import { intParam, mediaInfo, mimeExtension, numberParam } from "./deterministic-tools.ts";
import type { PortMaterial } from "./node-execution.ts";
import type { WorkflowService } from "../workflows/workflow-service.ts";
import type { RunningHubWorkflowRunner } from "./workflow-runner-cloud.ts";
import { assertVideoGenerationStageIntent } from "../features/video/execution/video-stage-runtime-service.ts";
import { nodeExecutionBackend } from "./processing-placement.ts";

const execFileAsync = promisify(execFile);

/** Provider submission and media normalization; graph commit belongs to the coordinator. */
export class GeneratedMediaExecutor {
  private readonly comfyClient = new ComfyClient(process.env.ACP_COMFYUI_URL ?? COMFYUI_DEFAULT_BASE_URL);
  constructor(private readonly store: Store, private readonly runtime: RuntimeService, private readonly subjects: SubjectService, private readonly assertNotPreempted: (runId: string) => void, private readonly directComfy: DirectComfyTasks,
    private readonly nativeHigh?: { workflows: WorkflowService; run: RunningHubWorkflowRunner["run"]; prompt: (region: "cn" | "international", cloudId: string) => Promise<QwenEditVariantGraph> }) {}

  async executePipeline(projectId: string, node: GraphNode, inputs: Record<string, PortMaterial>, runId: string, batchIndex: number | null = null): Promise<Record<string, { bytes: Buffer; mime: string; metadata?: Record<string, unknown> }>> {
    assertVideoGenerationStageIntent(node);
    const modePipeline: Record<string, string> = { text_to_image: "text-to-image", image_to_image: "image-to-image", image_edit: "image-edit", first_frame_to_video: "reference-assets-to-video" };
    const pipeline = node.kind === "material" ? modePipeline[String(node.params.mode ?? "")] ?? "" : String(node.pipeline_id ?? "");
    const supported = new Set(["text-to-image", "image-to-image", "image-edit", "reference-assets-to-video"]);
    if (!supported.has(pipeline)) throw new PlatformError("TASK_NOT_RUNNABLE", `${node.title} 没有可执行的管线 ID`, "选择明确的生成模式。", 422);
    let profile = String(node.profile_ref || node.params.profile_ref || "");
    if (node.params.workflow_id === "qwen_t2i" || profile === "qwen.t2i") {
      throw new PlatformError("VALIDATION_FAILED", `${node.title}：${QWEN_T2I_DEPRECATED_REASON}`, "把节点的文生图改成 Krea 2（krea2_turbo_t2i_i2i）；有源图的改图用千问编辑。", 400);
    }
    if (!profile && pipeline === "text-to-image") profile = "krea.turbo";
    if (!profile) throw new PlatformError("TASK_NOT_RUNNABLE", `${node.title} 未固定模型配置`, "选择已接通的生成模型配置。", 422);
    const backendRaw = nodeExecutionBackend(node);
    const backend = backendRaw;
    if (backend !== "comfyui" && backend !== "runninghub") {
      throw new PlatformError("ADAPTER_UNAVAILABLE", `${node.title} 的执行后端 ${backendRaw} 不是已接通的真实后端`, "选择 ComfyUI 或已配置的 RunningHub。", 503);
    }
    if (pipeline === "reference-assets-to-video" && backend === "comfyui" && process.env.ACP_ENABLE_LOCAL_H3 !== "1") {
      throw new PlatformError("ADAPTER_UNAVAILABLE", "本地 H3 视频模型当前未通过健康验证", "改用已接通的 RunningHub 工作流；修复本地 H3 后再显式启用。", 503);
    }
    const upstreamText = inputs.text;
    const baseText = upstreamText
      ? upstreamText.bytes.toString("utf8").trim()
      : String(node.params.prompt ?? node.params.text ?? "").trim();
    if (!baseText) throw new PlatformError("VALIDATION_FAILED", `${node.title} 缺少真实提示词`, "连接文本节点或填写提示词。", 422);
    const subjectId = String(node.params.subject_id ?? "").trim();
    const subject = subjectId ? resolveSubjectSnapshot(node, this.subjects) : null;
    const subjectImageIds = subject ? [subject.cover_material_id, ...subject.material_ids].filter((id): id is string => typeof id === "string" && !!id) : [];
    let subjectImageId: string | undefined;
    for (const id of subjectImageIds) {
      if (this.runtime.getMaterialV2(id).mime_type.startsWith("image/")) { subjectImageId = id; break; }
    }
    const subjectPrompt = subject ? `\n\n主体设定：${subject.name}（${subject.kind}，固定版本 v${subject.version}）。${subject.description} 特征：${subject.traits.join("、") || "未指定"}。保持与主体参考一致。` : "";
    const cameraChoices: Record<string, Record<string, string>> = {
      shot_size: { auto: "", wide: "wide shot", medium: "medium shot", closeup: "close-up" },
      camera_angle: { auto: "", eye: "eye-level angle", high: "high angle", low: "low angle" },
      camera_move: { auto: "", static: "locked-off camera", push: "slow push-in", orbit: "slow orbit", pan: "slow lateral pan" },
    };
    const cameraPlan: string[] = [];
    if (pipeline === "reference-assets-to-video") {
      for (const [key, choices] of Object.entries(cameraChoices)) {
        const selected = String(node.params[key] ?? "auto");
        if (!Object.hasOwn(choices, selected)) throw new PlatformError("VALIDATION_FAILED", `视频镜头参数 ${key}=${selected} 无效`, "选择界面提供的景别、机位或运镜。", 422);
        if (choices[selected]) cameraPlan.push(choices[selected]);
      }
    }
    const text = `${baseText}${subjectPrompt}${cameraPlan.length ? `\n\nCamera plan: ${cameraPlan.join(", ")}. Keep this camera plan throughout the clip.` : ""}`;
    const imageInput = inputs.first_frame ?? inputs.image;
    const paramImage = typeof node.params.first_frame === "string" ? node.params.first_frame : undefined;
    const firstFrame = imageInput?.material_id ?? paramImage ?? (pipeline === "text-to-image" ? undefined : subjectImageId);
    const localVideo = pipeline === "reference-assets-to-video" && backend === "comfyui" && profile !== "combat.production";
    const videoRefs = localVideo ? [...new Set([...(node.params.reference_material_ids as string[] | undefined ?? []), ...(inputs.ref_image ? [inputs.ref_image.material_id] : [])])] : [];
    const lastFrame = inputs.last_frame?.material_id;
    if (pipeline === "reference-assets-to-video" && (inputs.last_frame || inputs.ref_image) && !localVideo) throw new PlatformError("VALIDATION_FAILED", "参考图和尾帧端口仅接入本地标准H3", "选择本地标准H3。", 422);
    if (lastFrame && !firstFrame) throw new PlatformError("VALIDATION_FAILED", "尾帧需要首帧", "连接首帧。", 422);
    if (pipeline !== "text-to-image" && !firstFrame) throw new PlatformError("PAUSE_MISSING_MATERIAL", `${node.title} 缺少首帧/原图`, "连接图片执行输入端口。", 422);
    if (paramImage && !imageInput) {
      const asset = this.runtime.readMaterialV2Bytes(paramImage);
      if (!asset.mime.startsWith("image/")) throw new PlatformError("VALIDATION_FAILED", "首帧必须是图片", "选择实际图片素材。", 422);
    }
    if (inputs.ref_audio) throw new PlatformError("ADAPTER_UNAVAILABLE", `${node.title} 的音频执行输入尚未接入此管线`, "移除该端口连接或选择支持音频输入的视频模式。", 503);
    const parameters: Record<string, unknown> = {};
    for (const key of ["seed", "width", "height", "length", "denoise", "negative_prompt", "lora_stack", ...(pipeline === "image-edit" ? ["steps", "image_edit_capability", "crop_size", "outpaint", "mask_expand_pixels", "mask_blend_pixels", "context_expand_factor"] : [])]) {
      if (node.params[key] !== undefined) parameters[key] = node.params[key];
    }
    if (pipeline === "reference-assets-to-video" && backend === "comfyui" && profile !== "combat.production") {
      const tier = LocalVideoTier.parse(node.params.local_video_tier ?? "production");
      const [width, height] = localVideoDimensions(tier, String(node.params.aspect_ratio ?? `${parameters.width ?? 1344}:${parameters.height ?? 768}`));
      Object.assign(parameters, { local_video_tier: tier, width, height });
    }
    const editInputs: Record<string, unknown> = {};
    if (pipeline === "image-edit") {
      const entry = this.store.getWorkflow(String(node.params.workflow_id ?? ""));
      const capability = node.params.image_edit_capability ?? (entry ? imageEditCapabilityForWorkflow(entry) : undefined);
      if (node.params.image_edit_capability && (!entry || !entry.enabled || imageEditCapabilityForWorkflow(entry) !== capability)) throw new PlatformError("VALIDATION_FAILED", "图像编辑功能与工作流不一致或工作流不可用", "选择该功能下可用的工作流。", 422);
      if (capability) parameters.image_edit_capability = capability;
      parameters.batch_size = 1;
      if (capability === "high_res_local_edit") {
        delete parameters.width; delete parameters.height;
        const mask = inputs.mask?.material_id ?? node.params.mask_material_id;
        if (!mask) throw new PlatformError("PAUSE_MISSING_MATERIAL", "高分局部编辑需要明确的遮罩", "连接白色为编辑区域的灰度遮罩图片。", 422);
        if (inputs.mask && !inputs.mask.mime_type.startsWith("image/")) throw new PlatformError("VALIDATION_FAILED", "遮罩必须是图片", "连接灰度遮罩。", 422);
        editInputs.mask_image = mask;
      }
      const nativeLayout = capability === "high_res_local_edit" && node.params.high_edit_input_layout !== undefined ? HighEditInputLayout.parse(node.params.high_edit_input_layout) : undefined;
      if (nativeLayout && backend !== "runninghub") throw new PlatformError("ADAPTER_UNAVAILABLE", "原生高分编辑当前只登记了云端执行资格", "先完成对应云端及本地变体验收，不自动回退本地。", 503);
      if (nativeLayout) parameters.high_edit_input_layout = nativeLayout;
      const references = nativeLayout ? highEditReferenceOrder(nativeLayout, inputs, node.params.reference_material_ids ?? []) : [...new Set([inputs.ref_image?.material_id, ...Object.entries(inputs).filter(([key]) => /^ref_image_\d+$/.test(key)).map(([, value]) => value.material_id), ...(Array.isArray(node.params.reference_material_ids) ? node.params.reference_material_ids : [])].filter((id): id is string => typeof id === "string" && !!id))];
      if (references.length) editInputs.ref_images = references;
      if (capability !== "high_res_local_edit") { delete parameters.crop_size; delete parameters.mask_expand_pixels; delete parameters.mask_blend_pixels; delete parameters.context_expand_factor; }
      if (capability !== "outpaint") delete parameters.outpaint;
      if (nativeLayout && backend === "runninghub") {
        if (!this.nativeHigh || !["cn", "international"].includes(String(node.params.runninghub_region))) throw new PlatformError("ADAPTER_UNAVAILABLE", "原生高分编辑缺少独立区域绑定", "明确选择cn或international并登记已验证变体。", 503);
        const region = node.params.runninghub_region as "cn" | "international";
        const workflow = this.nativeHigh.workflows.nativeHighRefsBinding(projectId, String(node.params.native_high_workflow_id ?? ""), Number(node.params.native_high_workflow_revision), nativeLayout.replacement_count, region);
        const base = inputs.image ?? inputs.first_frame, binaryMask = inputs.mask;
        if (!base || !binaryMask) throw new PlatformError("PAUSE_MISSING_MATERIAL", "原生高分编辑需要实际底图与遮罩端口", "连接底图及独立二值遮罩。", 422);
        const mapped: Record<string, PortMaterial> = { base_image: base, mask_image: binaryMask };
        validateNativeHighBinaryMask(base.bytes, binaryMask.bytes);
        validateNativeHighCloudPrompt(await this.nativeHigh.prompt(region, String(workflow.doc.runninghub_workflow_id)), nativeLayout.replacement_count);
        for (let i = 0; i < references.length; i++) {
          const existing = Object.values(inputs).find(input => input.material_id === references[i]);
          if (!existing) throw new PlatformError("PAUSE_MISSING_MATERIAL", "替换参考须连接实际输入素材", "连接每张替换参考，不使用文件名或默认图。", 422);
          mapped[`reference_image_${i + 1}`] = existing;
        }
        if (!mapped.base_image || !mapped.mask_image) throw new PlatformError("PAUSE_MISSING_MATERIAL", "原生高分编辑需要实际底图与遮罩端口", "连接底图及独立二值遮罩。", 422);
        const values: Record<string, unknown> = { prompt: text, seed: parameters.seed ?? 5400, steps: parameters.steps ?? 25, crop_size: parameters.crop_size ?? 1024,
          mask_expand_pixels: parameters.mask_expand_pixels ?? 0, mask_blend_pixels: parameters.mask_blend_pixels ?? 0, context_expand_factor: parameters.context_expand_factor ?? 4 };
        if (Array.isArray(parameters.lora_stack) && parameters.lora_stack.length) throw new PlatformError("VALIDATION_FAILED", "当前固定云高分变体未绑定LoRA输入", "使用已验收的无LoRA变体，不能静默忽略LoRA选择。", 422);
        this.assertNotPreempted(runId);
        const produced = await this.nativeHigh.run(projectId, { ...node, kind: "workflow", params: { workflow_id: workflow.workflow_id, workflow_revision: workflow.revision,
          runninghub_region: region, runninghub_workflow_id: workflow.doc.runninghub_workflow_id, instance_overrides: values }, ports: workflow.io_schema.outputs.map(port => ({ name: port.port, kind: port.type, direction: "out", required: port.required })) }, mapped, runId);
        if (!produced.image) throw new PlatformError("GRAPH_INVALID", "原生高分编辑缺少最终保护图", "核对最终输出10071。", 502);
        const qc = validateNativeHighArtifacts(base.bytes, binaryMask.bytes, produced, Number(values.crop_size));
        const output = node.ports.find(port => port.direction === "out" && port.kind === "material.image");
        if (!output) throw new PlatformError("GRAPH_INVALID", "高分编辑节点缺少图像输出", "核对节点端口。", 422);
        return { [output.name]: { ...produced.image, metadata: { ...produced.image.metadata, native_high_layout: nativeLayout, reference_material_ids: references, native_high_qc: qc,
          debug_output_metadata: Object.fromEntries(Object.entries(produced).filter(([port]) => port !== "image").map(([port, value]) => [port, value.metadata])) } } };
      }
    }
    if (backend === "comfyui" && ["text-to-image", "image-to-image", "image-edit"].includes(pipeline)
      && !["high_res_local_edit", "outpaint"].includes(String(parameters.image_edit_capability))
      && parameters.width === undefined && parameters.height === undefined) {
      const [width, height] = localImageDefaultSize(String(node.params.aspect_ratio ?? "16:9"));
      Object.assign(parameters, { width, height });
    }
    const cloudInputs: Record<string, unknown> = {};
    if (backend === "runninghub") {
      const legacyEnvMapping = node.config_version !== 1 && pipeline === "text-to-image";
      const workflowId = String(node.params.runninghub_workflow_id ?? (legacyEnvMapping ? process.env.ACP_RUNNINGHUB_T2I_WORKFLOW_ID : "") ?? "").trim();
      const promptNodeId = String(node.params.runninghub_prompt_node_id ?? (legacyEnvMapping ? process.env.ACP_RUNNINGHUB_T2I_PROMPT_NODE_ID : "") ?? "").trim();
      if (!/^\d{12,25}$/.test(workflowId) || !/^\d+$/.test(promptNodeId)) throw new PlatformError("ADAPTER_UNAVAILABLE", "RunningHub 工作流映射未配置", "在节点下方的云端工作流设置中填写工作流 ID 和提示词节点 ID。", 503);
      cloudInputs.workflowId = workflowId;
      const workflowPrompt = await new RunningHubClient().getWorkflowPrompt(workflowId);
      const geometryOverrides = runningHubGeometryOverrides(
        workflowPrompt,
        pipeline === "reference-assets-to-video" ? "video" : "image",
        intParam(node, "width", pipeline === "reference-assets-to-video" ? 768 : 512, 64, 4096),
        intParam(node, "height", pipeline === "reference-assets-to-video" ? 432 : 512, 64, 4096),
        typeof node.params.aspect_ratio === "string" ? node.params.aspect_ratio : undefined,
      );
      if (pipeline === "text-to-image") {
        cloudInputs.nodeInfoList = [{ nodeId: promptNodeId, fieldName: "text", fieldValue: text }, ...geometryOverrides, ...(batchIndex === null ? [] : [runningHubSeedOverride(workflowPrompt, intParam(node, "seed", 0, 0, 2 ** 32 - 1))])];
      } else if (pipeline === "reference-assets-to-video") {
        const imageNodeId = String(node.params.runninghub_image_node_id ?? "").trim();
        const durationNodeId = String(node.params.runninghub_duration_node_id ?? "").trim();
        const stepsNodeId = String(node.params.runninghub_steps_node_id ?? "").trim();
        const seedNodeId = String(node.params.runninghub_seed_node_id ?? "").trim();
        if (![imageNodeId, durationNodeId].every((id) => /^\d+$/.test(id))) throw new PlatformError("ADAPTER_UNAVAILABLE", "RunningHub 视频工作流缺少首帧/时长节点映射", "填写已核对的 LoadImage 和时长节点 ID。", 503);
        if ((stepsNodeId && !/^\d+$/.test(stepsNodeId)) || (seedNodeId && !/^\d+$/.test(seedNodeId))) throw new PlatformError("VALIDATION_FAILED", "RunningHub 采样节点 ID 无效", "填写数字节点 ID。", 422);
        const duration = Number(node.params.runninghub_duration_seconds ?? 5);
        if (!Number.isFinite(duration) || duration < 5 || duration > 15) throw new PlatformError("VALIDATION_FAILED", "RunningHub H3 时长须为 5–15 秒", "调整云端视频时长。", 422);
        const cloudNodes: Array<{ nodeId: string; fieldName: string; fieldValue: string | number }> = [
          { nodeId: promptNodeId, fieldName: "value", fieldValue: text },
          { nodeId: imageNodeId, fieldName: "image", fieldValue: "__ACP_UPLOADED_FIRST_FRAME__" },
          { nodeId: durationNodeId, fieldName: "value", fieldValue: duration },
        ];
        if (stepsNodeId) cloudNodes.push({ nodeId: stepsNodeId, fieldName: "steps", fieldValue: intParam(node, "steps", 20, 1, 50) });
        if (seedNodeId) cloudNodes.push({ nodeId: seedNodeId, fieldName: "noise_seed", fieldValue: intParam(node, "seed", 245, 0, Number.MAX_SAFE_INTEGER) });
        cloudNodes.push(...geometryOverrides);
        cloudInputs.nodeInfoList = cloudNodes;
      } else {
        throw new PlatformError("ADAPTER_UNAVAILABLE", `RunningHub ${pipeline} 尚未验证输入节点映射`, "先配置并验收此工作流的具名输入端口。", 503);
      }
    }
    const outputKind = pipeline === "reference-assets-to-video" ? "video/mp4" : "image/png";
    this.assertNotPreempted(runId);
    const workitem = this.runtime.createWorkItem({
      project_id: projectId,
      intent: "pipeline",
      pipeline_id: pipeline,
      recipe_id: null,
      inputs: { text, profile_ref: profile, preferred_backend: backend, ...editInputs, ...(backend === "comfyui" ? { _runtime_priority: "foreground" } : {}), ...(node.params.workflow_id ? { workflow_id: String(node.params.workflow_id) } : {}), ...(firstFrame ? { first_frame: firstFrame } : {}), ...(lastFrame ? { last_frame: lastFrame } : {}), ...(videoRefs.length ? { ref_images: videoRefs } : {}), ...(subject ? { subject_id: subject.subject_id, subject_version: subject.version, subject_reference_material_ids: subjectImageIds } : {}), ...(Object.keys(parameters).length ? { parameters } : {}), ...cloudInputs },
      output: { material: outputKind },
      idempotency_key: `graph_${runId}`,
    });
    const cloudVideoTimeoutMs = Math.max(60_000, Number(process.env.ACP_CLOUD_POLL_TIMEOUT_MS) || 2_400_000);
    const deadline = Date.now() + (pipeline === "reference-assets-to-video" ? backend === "comfyui" ? LOCAL_VIDEO_TIMEOUT_MS : cloudVideoTimeoutMs : 600_000);
    let state = workitem;
    while (Date.now() < deadline) {
      state = this.runtime.getWorkItem(workitem.workitem_id);
      if (["succeeded", "failed", "canceled", "paused_human"].includes(state.status)) break;
      await new Promise((done) => setTimeout(done, 1000));
    }
    if (state.status !== "succeeded") {
      const attempts = this.runtime.listAttempts(workitem.workitem_id);
      const error = attempts.at(-1)?.error_envelope;
      throw new PlatformError("ADAPTER_UNAVAILABLE", `${node.title} 实际执行${state.status === "failed" ? "失败" : "未完成"}：${error?.message ?? state.status}`, error?.fix ?? "检查真实后端运行记录。", 502);
    }
    const attempts = this.runtime.listAttempts(workitem.workitem_id);
    const materialId = attempts.at(-1)?.output_material_ids[0];
    if (!materialId) throw new PlatformError("TASK_NOT_RUNNABLE", `${node.title} 完成但没有文件产物`, "检查后端输出是否为可下载的图像或视频。", 502);
    const asset = this.runtime.readMaterialV2Bytes(materialId);
    if (!asset.mime.startsWith(outputKind.split("/")[0]! + "/")) {
      throw new PlatformError("GRAPH_INVALID", `${node.title} 返回 ${asset.mime}，与声明的 ${outputKind} 不符`, "检查后端生成模式与输出端口。", 502);
    }
    const portKind = pipeline === "reference-assets-to-video" ? "material.video" : "material.image";
    const outputPorts = node.ports.filter((port) => port.direction === "out" && port.kind === portKind);
    if (outputPorts.length !== 1) throw new PlatformError("GRAPH_INVALID", `${node.title} 应声明一个明确的 ${portKind} 输出端口`, "修正节点端口契约。", 422);
    const produced = this.runtime.getMaterialV2(materialId);
    const videoDelivery = pipeline === "reference-assets-to-video" ? {
      width: backend === "comfyui" && parameters.local_video_tier ? Number(parameters.width) : intParam(node, "width", 768, 64, 4096),
      height: backend === "comfyui" && parameters.local_video_tier ? Number(parameters.height) : intParam(node, "height", 432, 64, 4096),
      duration_seconds: numberParam(node, "duration_seconds", 5, 1),
    } : null;
    const normalized = pipeline === "reference-assets-to-video"
      ? await normalizeGeneratedVideo(asset.bytes, videoDelivery!)
      : null;
    return { [outputPorts[0]!.name]: { bytes: normalized?.bytes ?? asset.bytes, mime: asset.mime, metadata: {
      workitem_id: workitem.workitem_id,
      attempt_id: attempts.at(-1)?.attempt_id,
      upstream_material_id: materialId,
      ...(normalized ? { video_delivery: { requested: videoDelivery, source: normalized.source, final: normalized.final, transformed: normalized.transformed } } : {}),
      ...(subject ? { subject_id: subject.subject_id, subject_version: subject.version, subject_reference_material_ids: subjectImageIds, subject_first_frame_material_id: firstFrame ?? null } : {}),
      execution: produced.metadata_json,
    } } };
  }

  async executeComfyImageTool(node: GraphNode, inputs: Record<string, PortMaterial>, runId: string, signal?: AbortSignal): Promise<Record<string, { bytes: Buffer; mime: string; metadata?: Record<string, unknown> }>> {
    if (nodeExecutionBackend(node) !== "comfyui") throw new PlatformError("ADAPTER_UNAVAILABLE", "该工具没有已接通的云端模型绑定", "使用同能力云端工作流，或明确选择本地次选；不能在云端回执下执行本机模型。", 503);
    if (process.env.ACP_ENABLE_COMFY_GEN !== "1" || process.env.ACP_REAL_ONLY !== "1") {
      throw new PlatformError("ADAPTER_UNAVAILABLE", `${node.title} 需要已启用的真实本地 ComfyUI`, "在真实执行环境启用本地模型。", 503);
    }
    const source = inputs.image;
    if (!source || !source.mime_type.startsWith("image/")) throw new PlatformError("PAUSE_MISSING_MATERIAL", `${node.title} 缺少真实图片输入`, "连接左侧图片端口。", 422);
    await this.runtime.ensureLocalGpuReady(signal);
    signal?.throwIfAborted();
    const health = await this.comfyClient.health();
    if (!health.ok) throw new PlatformError("COMFY_UNAVAILABLE", "本地 ComfyUI 不可用", "启动本地 GPU 服务后重试。", 503);
    const uploaded = await this.comfyClient.uploadImage(source.bytes, `acp_tool_${runId}.png`);
    const stagedName = uploaded.subfolder ? `${uploaded.subfolder}/${uploaded.name}` : uploaded.name;
    const graph: Record<string, { class_type: string; inputs: Record<string, unknown> }> = {
      "1": { class_type: "LoadImage", inputs: { image: stagedName } },
    };
    let model: string;
    let scale: number | undefined;
    if (node.params.type_id === "tool.image.upscale") {
      scale = intParam(node, "scale", 2, 2, 4);
      model = String(node.params.model ?? "UltraSharp");
      if (model !== "UltraSharp") throw new PlatformError("VALIDATION_FAILED", `不支持超分模型 ${model}`, "选择已安装的 UltraSharp。", 422);
      const temp = mkdtempSync(join(tmpdir(), "acp-node-tool-"));
      let size: { width: number; height: number };
      try {
        const sourcePath = join(temp, `source${mimeExtension(source.mime_type)}`);
        writeFileSync(sourcePath, source.bytes);
        size = await mediaInfo(sourcePath);
      } finally {
        const safeRoot = resolve(tmpdir()) + sep;
        const safeTarget = resolve(temp);
        if (safeTarget.startsWith(safeRoot) && basename(safeTarget).startsWith("acp-node-tool-")) rmSync(safeTarget, { recursive: true, force: true });
      }
      if (!size.width || !size.height || size.width * scale > 8192 || size.height * scale > 8192) throw new PlatformError("VALIDATION_FAILED", "超分目标尺寸超出上限", "降低倍率或先缩小原图。", 422);
      graph["2"] = { class_type: "UpscaleModelLoader", inputs: { model_name: "4x-UltraSharp.pth" } };
      graph["3"] = { class_type: "ImageUpscaleWithModel", inputs: { upscale_model: ["2", 0], image: ["1", 0] } };
      graph["4"] = { class_type: "ImageScale", inputs: { image: ["3", 0], upscale_method: "lanczos", width: size.width * scale, height: size.height * scale, crop: "center" } };
      graph["5"] = { class_type: "SaveImage", inputs: { images: ["4", 0], filename_prefix: "ACP_NODE_UPSCALE" } };
    } else {
      model = "BRIA RMBG 1.4";
      graph["2"] = { class_type: "BRIA_RMBG_ModelLoader_Zho", inputs: {} };
      graph["3"] = { class_type: "BRIA_RMBG_Zho", inputs: { rmbgmodel: ["2", 0], image: ["1", 0] } };
      graph["4"] = { class_type: "SaveImage", inputs: { images: ["3", 0], filename_prefix: "ACP_NODE_RMBG" } };
    }
    const validation = await validateAgainstObjectInfo(graph, process.env.ACP_COMFYUI_URL ?? COMFYUI_DEFAULT_BASE_URL, fetch, "graph");
    if (!validation.ok) throw new PlatformError("ADAPTER_UNAVAILABLE", `本机缺少图片工具算子：${validation.missing_class_types.join(", ")}`, "检查已安装的 ComfyUI 模型与节点。", 503);
    signal?.throwIfAborted();
    const outputs = await this.directComfy.run(runId, { base_url: process.env.ACP_COMFYUI_URL ?? COMFYUI_DEFAULT_BASE_URL,
      client_id: `acp-${runId}`, prompt: graph, family: "image-tool", timeout_ms: 300_000,
      outputs: { image: { node_id: scale ? "5" : "4", metadata: { adapter: "comfyui", model, ...(scale ? { scale } : {}), operation: node.params.type_id } } } }, String(node.params.type_id), 1, signal);
    return this.inspectDirectOutputs(outputs);
  }

  async executeAiImageTool(projectId: string, node: GraphNode, inputs: Record<string, PortMaterial>, runId: string): Promise<Record<string, { bytes: Buffer; mime: string; metadata?: Record<string, unknown> }>> {
    if (nodeExecutionBackend(node) !== "comfyui") throw new PlatformError("ADAPTER_UNAVAILABLE", "该编辑工具没有已接通的云端模型绑定", "使用同能力云端编辑工作流，或明确选择本地次选。", 503);
    if (process.env.ACP_ENABLE_COMFY_GEN !== "1" || process.env.ACP_REAL_ONLY !== "1") {
      throw new PlatformError("ADAPTER_UNAVAILABLE", `${node.title} 需要已启用的真实本地 ComfyUI`, "在真实执行环境启用本地图像模型。", 503);
    }
    const source = inputs.image;
    if (!source || !source.mime_type.startsWith("image/")) throw new PlatformError("PAUSE_MISSING_MATERIAL", `${node.title} 缺少图片输入`, "连接左侧 image 端口。", 422);
    const prompt = String(node.params.prompt ?? "").trim();
    if (!prompt || prompt.length > 2000) throw new PlatformError("VALIDATION_FAILED", `${node.title} 的重绘指令须为 1–2000 字`, "填写明确的编辑或扩图指令。", 422);
    const isInpaint = node.params.type_id === "tool.image.inpaint";
    const editStrength = Number(node.params.edit_strength ?? 0.3);
    if (isInpaint && (!Number.isFinite(editStrength) || editStrength < 0.05 || editStrength > 1)) throw new PlatformError("VALIDATION_FAILED", "局部重绘强度须为 0.05–1", "调整模型融合强度。", 422);
    const temp = mkdtempSync(join(tmpdir(), "acp-node-tool-"));
    const helper = fileURLToPath(new URL("../media/image-ai-edit.py", import.meta.url));
    const python = async (args: string[]): Promise<Record<string, number>> => {
      try {
        const { stdout } = await execFileAsync("python", [helper, ...args], { timeout: 120_000, maxBuffer: 1024 * 1024, env: { ...process.env, PYTHONIOENCODING: "utf-8" } });
        return JSON.parse(stdout) as Record<string, number>;
      } catch (error) {
        const detail = String((error as { stderr?: string | Buffer })?.stderr ?? error).trim().split(/\r?\n/).at(-1) ?? "图片处理失败";
        if (/No module named ['"]?cv2|ENOENT/i.test(detail)) throw new PlatformError("ADAPTER_UNAVAILABLE", "缺少本地图像处理环境", "安装 Python 和 OpenCV。", 503);
        throw new PlatformError("VALIDATION_FAILED", `${node.title}：${detail.slice(0, 200)}`, "检查图片、遮罩和目标尺寸。", 422);
      }
    };
    try {
      const sourcePath = join(temp, `source${mimeExtension(source.mime_type)}`);
      writeFileSync(sourcePath, source.bytes);
      let staged = source;
      let geometry: Record<string, number>;
      let maskPath = "";
      if (isInpaint) {
        const mask = inputs.mask;
        if (!mask || !mask.mime_type.startsWith("image/")) throw new PlatformError("PAUSE_MISSING_MATERIAL", `${node.title} 缺少遮罩输入`, "连接左侧 mask 端口。", 422);
        maskPath = join(temp, `mask${mimeExtension(mask.mime_type)}`);
        writeFileSync(maskPath, mask.bytes);
        geometry = await python(["validate-mask", sourcePath, maskPath]);
      } else {
        const size = await mediaInfo(sourcePath);
        const width = intParam(node, "width", size.width, 64, 2048);
        const height = intParam(node, "height", size.height, 64, 2048);
        const stagedPath = join(temp, "padded.png");
        geometry = await python(["prepare-outpaint", sourcePath, stagedPath, String(width), String(height)]);
        const paddedBytes = readFileSync(stagedPath);
        const sourceHash = createHash("sha256").update(source.bytes).digest("hex");
        const configHash = createHash("sha256").update(JSON.stringify(geometry)).digest("hex");
        const prior = this.store.getWorkItemByIdempotency(`graph_${runId}`);
        const priorInputs = prior ? JSON.parse(prior.inputs_json) as Record<string, unknown> : null;
        const priorId = typeof priorInputs?.first_frame === "string" ? priorInputs.first_frame : null;
        let registered: { material_id: string };
        if (priorId) {
          const descriptor = this.runtime.getMaterialV2(priorId), saved = this.runtime.readMaterialV2Bytes(priorId);
          const trace = descriptor.metadata_json;
          const lineage = this.store.getLineage(priorId);
          if (prior!.project_id !== projectId || trace.intermediate_for !== runId || trace.source_material_id !== source.material_id || trace.operation !== "outpaint_canvas" ||
              (trace.source_sha256 !== undefined && trace.source_sha256 !== sourceHash) || (trace.outpaint_config_sha256 !== undefined && trace.outpaint_config_sha256 !== configHash) ||
              !saved.bytes.equals(paddedBytes) || lineage?.produced_by !== runId || !JSON.parse(lineage.derived_from).includes(source.material_id)) {
            throw new PlatformError("GRAPH_CONFLICT", "原扩图中间画布与源素材、固定配置或运行归属不符", "保留原生成任务，不要新建素材或重提模型。", 409);
          }
          registered = { material_id: priorId };
        } else {
          if (prior) throw new PlatformError("GRAPH_CONFLICT", "原扩图任务缺少持久中间画布绑定", "核对原 WorkItem 输入，不要重提生成。", 409);
          registered = this.runtime.registerMaterial({
            type_id: "image", mime_type: "image/png", bytes_base64: paddedBytes.toString("base64"), project_id: projectId, retention_class: "project",
            metadata_json: { intermediate_for: runId, source_material_id: source.material_id, source_sha256: sourceHash, outpaint_config_sha256: configHash, operation: "outpaint_canvas", geometry },
          });
        }
        if (!this.store.getLineage(registered.material_id)) this.store.insertLineage({
          lineage_id: `lin_${randomUUID()}`, material_id: registered.material_id,
          derived_from: JSON.stringify([source.material_id]), produced_by: runId,
          input_bindings: JSON.stringify({ image: source.material_id }),
        });
        staged = { material_id: registered.material_id, mime_type: "image/png", bytes: paddedBytes };
      }
      const virtualNode: GraphNode = { ...node, kind: "material", profile_ref: "image-edit.qwen.standard", params: {
        ...node.params, mode: "image_edit", profile_ref: "image-edit.qwen.standard", preferred_backend: "comfyui",
        width: geometry.width, height: geometry.height, text: prompt,
      } };
      const edited = await this.executePipeline(projectId, virtualNode, { image: staged }, runId);
      const modelOutput = edited.image;
      if (!modelOutput?.mime.startsWith("image/")) throw new PlatformError("GRAPH_INVALID", "图像模型未返回图片", "检查 ComfyUI 输出。", 502);
      const generatedPath = join(temp, `model${mimeExtension(modelOutput.mime)}`);
      const outputPath = join(temp, "result.png");
      writeFileSync(generatedPath, modelOutput.bytes);
      const report = isInpaint
        ? await python(["composite-mask", sourcePath, maskPath, generatedPath, outputPath, String(editStrength)])
        : await python(["composite-outpaint", sourcePath, generatedPath, outputPath, String(geometry.width), String(geometry.height), String(geometry.x), String(geometry.y)]);
      if (isInpaint && report.inside_changed_pixels === 0) throw new PlatformError("TASK_NOT_RUNNABLE", "真实模型未改变遮罩选区", "调整编辑指令或遮罩后重试。", 422);
      return { image: { bytes: readFileSync(outputPath), mime: "image/png", metadata: {
        adapter: "comfyui.qwen.edit", operation: isInpaint ? "inpaint" : "outpaint", prompt,
        ...report, ...(modelOutput.metadata ?? {}), source_material_id: source.material_id,
        ...(isInpaint ? { mask_material_id: inputs.mask!.material_id } : { padded_material_id: staged.material_id }),
      } } };
    } finally {
      const safeRoot = resolve(tmpdir()) + sep;
      const safeTarget = resolve(temp);
      if (safeTarget.startsWith(safeRoot) && basename(safeTarget).startsWith("acp-node-tool-")) rmSync(safeTarget, { recursive: true, force: true });
    }
  }

  async executeSpeech(node: GraphNode, inputs: Record<string, PortMaterial>): Promise<Record<string, { bytes: Buffer; mime: string; metadata?: Record<string, unknown> }>> {
    if (process.platform !== "win32") throw new PlatformError("ADAPTER_UNAVAILABLE", "系统语音当前只支持 Windows", "选择已接通的配音后端。", 503);
    const voice = String(node.params.voice_id ?? "Microsoft Huihui Desktop");
    const supported = new Set(["Microsoft Huihui Desktop", "Microsoft Zira Desktop", "Microsoft Huihui", "Microsoft Kangkang", "Microsoft Yaoyao"]);
    if (!supported.has(voice)) throw new PlatformError("VALIDATION_FAILED", `未知配音音色 ${voice}`, "选择当前系统已安装的音色。", 422);
    const spoken = inputs.text ? inputs.text.bytes.toString("utf8").trim() : String(node.params.text ?? "").trim();
    if (!spoken || spoken.length > 2000) throw new PlatformError("VALIDATION_FAILED", "配音文本须为 1–2000 字", "连接文本节点或填写配音内容。", 422);
    const temp = mkdtempSync(join(tmpdir(), "acp-node-tool-"));
    try {
      const path = join(temp, "speech.wav");
      const result = await synthesizeSapi({ outWav: path, text: spoken, voice, sampleRate: 24000 });
      const info = await mediaInfo(path);
      if (!info.hasAudio || info.duration <= 0) throw new PlatformError("GRAPH_INVALID", "系统语音未产出可播放音频", "检查本机音色引擎。", 502);
      return { audio: { bytes: readFileSync(path), mime: "audio/wav", metadata: { voice_engine: result.voice_engine, voice_id: result.voice_id, duration_seconds: info.duration, degraded: true } } };
    } finally {
      const safeRoot = resolve(tmpdir()) + sep;
      const safeTarget = resolve(temp);
      if (safeTarget.startsWith(safeRoot) && basename(safeTarget).startsWith("acp-node-tool-")) rmSync(safeTarget, { recursive: true, force: true });
    }
  }

  async executeMusic(_node: GraphNode, _inputs: Record<string, PortMaterial>, _runId: string, _signal?: AbortSignal): Promise<NodeOutputs> {
    rejectRetiredMusicGeneration();
  }

  async recoverDirectRun(runId: string): Promise<NodeOutputs | null> {
    const outputs = await this.directComfy.recover(runId);
    return outputs ? this.inspectDirectOutputs(outputs) : null;
  }

  private async inspectDirectOutputs(outputs: NodeOutputs): Promise<NodeOutputs> {
    // Music Job artifacts belonged to the deleted T8 / YuE2 local route (2026-11-07): never finalized again.
    if (Object.values(outputs).some(output => output.metadata?.music_job_schema_version === 1)) rejectRetiredMusicGeneration();
    const image = outputs.image;
    if (image) {
      if (image.mime !== "image/png" || !image.bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) throw new PlatformError("GRAPH_INVALID", "图片工具未返回 PNG", "检查 ComfyUI 输出节点。", 502);
      if (image.metadata?.operation === "tool.image.remove_bg" && image.bytes[25] !== 6) throw new PlatformError("GRAPH_INVALID", "去背景结果缺少透明通道", "检查抠图模型输出。", 502);
    }
    return outputs;
  }

}
