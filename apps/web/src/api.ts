import type { CanvasRoutingPreferences } from "@acp/contract/canvas-routing";
import type { CanvasLayoutMode } from "@acp/contract/canvas-layout";
import type { CanvasViewWriteInput } from "@acp/contract/workflows";
/**
 * Browser adapter over the Runtime public API. Domain operations reuse the
 * typed SDK client; browser-only concerns (SSE and download URLs) stay here.
 */
import {
  HttpCreativePlatformApi,
} from "@acp/sdk/client";
import { GraphPatch as GraphPatchSchema } from "@acp/contract";
import * as Contract from "@acp/contract";
import * as ProjectsContract from "@acp/contract/projects";
import * as AgentContract from "@acp/contract/agent";
import type { Subject } from "@acp/contract/assets";
import type { NodeKind, GraphJob, SubmitGraphJobInput } from "@acp/contract";
import type { BaselineChangeProposal } from "@acp/contract/projects";
import type { GpuHealth, BackendsHealth } from "@acp/contract/system";
import type { CreativeSkill, EditScene, SkillTaskType, SkillCategory } from "@acp/contract/agent";
import type { WorkflowIOSchema, WorkflowIOPort, WorkflowIOBind, WorkflowEntry, WorkflowModel } from "@acp/contract/workflows";
import type { ComfyWorkflowDoc } from "./features/workflows/comfy-workflow.ts";
import { CanvasViewClient } from "./features/canvas/canvas-view-client.ts";
import { CanvasWorkflowClient } from "./features/workflows/canvas-workflow-client.ts";
import { submitGenerationCopies } from './features/workbench/generation-copies-client.ts';
import { GraphJobClient } from "./features/tasks/graph-job-client.ts";
import { materialDownloadUrl, materialThumbUrl, RUNTIME_API_BASE as BASE } from './runtime-api.ts';
export { formatApiError, materialDownloadUrl, materialIdFromUrl, materialPosterUrl, materialThumbUrl } from './runtime-api.ts';
import { fetchRuntimePage } from './runtime-page-fetch.ts';

export type { NodeKind } from "@acp/contract";
export type { BaselineChangeProposal } from "@acp/contract/projects";
export type { GpuHealth, BackendsHealth } from "@acp/contract/system";
export type { CreativeSkill, EditScene, SkillTaskType, SkillCategory } from "@acp/contract/agent";
export type { WorkflowIOSchema, WorkflowIOPort, WorkflowIOBind, WorkflowEntry, WorkflowModel } from "@acp/contract/workflows";
export type { ComfyWorkflowDoc } from "./features/workflows/comfy-workflow.ts";
import type { SkillDef } from "./features/chat/chat-types.ts";
export type { SkillDef } from "./features/chat/chat-types.ts";
export const sdk = new HttpCreativePlatformApi({ baseUrl: BASE, fetch: fetchRuntimePage });
const canvasView = new CanvasViewClient(sdk.workflows);
const canvasWorkflow = new CanvasWorkflowClient(sdk.workflows);
const graphJobs = new GraphJobClient(sdk, (() => {
  try { return typeof window === "undefined" ? undefined : window.sessionStorage; }
  catch { return undefined; }
})());

type CanvasPosition = { x: number; y: number; width?: number; height?: number };
type WebCanvasDoc = Partial<CanvasRoutingPreferences> & { positions?: Record<string, CanvasPosition>; workflow?: ComfyWorkflowDoc; layout_mode?: CanvasLayoutMode; workflow_views?: Record<string, Partial<CanvasRoutingPreferences> & { layout_mode?: CanvasLayoutMode; positions?: Record<string, CanvasPosition> }> };

async function readCanvasDoc(projectId: string): Promise<{ revision: number; view_revision: number; doc: WebCanvasDoc }> {
  const result = await canvasView.read(projectId);
  return { ...result, doc: result.doc as WebCanvasDoc };
}

export async function listTemplateCases(): Promise<Record<string, string[]>> {
  return sdk.listTemplateCases();
}

export function saveTemplateCases(templateId: string, caseImages: string[]): Promise<{ template_id: string; case_images: string[] }> {
  return sdk.saveTemplateCases(templateId, caseImages);
}

export type TaskView = Contract.TaskView;
export type MaterialView = Contract.MaterialView;

export function listTasks(): Promise<TaskView[]> {
  return sdk.tasks.listTasks();
}

export function listMaterials(): Promise<MaterialView[]> {
  return sdk.listMaterials();
}

export type MaterialV2View = Contract.MaterialDescriptor;

export function listMaterialsV2(projectId?: string, typeId?: string): Promise<MaterialV2View[]> {
  return sdk.listMaterialsV2(projectId, typeId);
}

export interface UnifiedMaterialItem {
  material_id: string;
  label: string;
  filename?: string;
  kind: "image" | "video" | "audio" | "lora" | "reference" | "text" | "other";
  raw: any;
}

export function materialSearchText(item: UnifiedMaterialItem): string {
  return [item.label, item.filename, item.kind, item.material_id].filter(Boolean).join(" ").toLocaleLowerCase();
}

export function materialReferenceKind(item: UnifiedMaterialItem): UnifiedMaterialItem["kind"] | "text" {
  const mime = String(item.raw?.mime_type ?? item.raw?.mime ?? "").toLowerCase();
  return mime.startsWith("text/") || /\.(txt|md|json)$/i.test(item.filename ?? item.label) ? "text" : item.kind;
}

export function mapMaterialKind(rawKindOrMime: string): "image" | "video" | "audio" | "lora" | "reference" | "text" | "other" {
  const s = (rawKindOrMime || "").toLowerCase();
  if (s.includes("lora")) return "lora";
  if (s.startsWith("text")) return "text";
  if (s.includes("image") || s.includes("图片")) return "image";
  if (s.includes("video") || s.includes("视频")) return "video";
  if (s.includes("audio") || s.includes("音频")) return "audio";
  if (s.includes("reference") || s.includes("参考")) return "reference";
  return "other";
}

export async function listUnifiedMaterials(projectId?: string): Promise<UnifiedMaterialItem[]> {
  const items: UnifiedMaterialItem[] = [];
  const seen = new Set<string>();

  // 1. 优先获取 materials-v2 (可按 project_id 过滤)
  try {
    const v2List = await listMaterialsV2(projectId);
    if (Array.isArray(v2List)) {
      for (const m of v2List) {
        if (!m?.material_id || seen.has(m.material_id)) continue;
        seen.add(m.material_id);
        let parsedMeta: any = null;
        try {
          if (typeof m.metadata_json === "string") parsedMeta = JSON.parse(m.metadata_json);
          else if (m.metadata_json && typeof m.metadata_json === "object") parsedMeta = m.metadata_json;
        } catch {
          // ignore invalid json
        }
        const sourceFile = typeof parsedMeta?.sourceUrl === "string" || typeof parsedMeta?.source_url === "string"
          ? String(parsedMeta.sourceUrl ?? parsedMeta.source_url).split(/[?#]/, 1)[0]?.split(/[\\/]/).pop()
          : undefined;
        const filename = [parsedMeta?.original_filename, parsedMeta?.filename, parsedMeta?.file_name, parsedMeta?.comfy_filename, parsedMeta?.execution?.comfy_filename, sourceFile, parsedMeta?.name]
          .find((value) => typeof value === "string" && value.trim() && /\.[a-z0-9]{2,8}$/i.test(value)) as string | undefined;
        const label = parsedMeta?.name || parsedMeta?.label || parsedMeta?.title || filename || m.material_id;
        const kindSource = `${m.type_id || ""} ${m.mime_type || ""}`;
        const kind = mapMaterialKind(kindSource);
        items.push({
          material_id: m.material_id,
          label,
          filename,
          kind,
          raw: m,
        });
      }
    }
  } catch (err) {
    console.warn("Failed to list materials-v2, falling back to legacy materials", err);
  }

  // 2. 合并 materials (v1 遗留媒体管线产物) 按 material_id 去重
  try {
    const v1List = await listMaterials();
    if (Array.isArray(v1List)) {
      for (const m of v1List) {
        if (!m?.material_id || seen.has(m.material_id)) continue;
        seen.add(m.material_id);
        const label = m.material_id;
        const kind = mapMaterialKind(m.kind || "");
        items.push({
          material_id: m.material_id,
          label,
          kind,
          raw: m,
        });
      }
    }
  } catch (err) {
    console.warn("Failed to list legacy materials", err);
  }

  return items;
}

export async function listGlobalMaterials(kind?: "image"): Promise<UnifiedMaterialItem[]> {
  const items: UnifiedMaterialItem[] = [];
  for (let offset = 0; ; offset += 1000) {
    const page = await sdk.assets.listMaterialLibrary({ collection: 'assets', ...(kind ? { kind } : {}), offset, limit: 1000 }, kind === undefined);
    items.push(...page.items.map(item => ({ material_id: item.material_id, label: item.label, kind: item.kind, raw: { ...item, type_id: item.kind } })));
    if (offset + page.items.length >= page.total || page.items.length === 0) return items;
  }
}

export async function registerCanvasMaterial(input: {
  projectId: string;
  name: string;
  typeId: "image" | "video" | "audio" | "structured-data";
  mime: string;
  bytes: Blob | Uint8Array;
}): Promise<MaterialV2View> {
  return registerLocalBytes({
    type_id: input.typeId,
    mime_type: input.mime,
    project_id: input.projectId,
    retention_class: "project",
    name: input.name,
    source: "canvas-import",
  }, input.bytes);
}

export function registerLocalMaterialFile(file: File, projectId?: string): Promise<MaterialV2View> {
  const mime = file.type || "application/octet-stream";
  const typeId = mime.startsWith("image/") ? "image" : mime.startsWith("video/") ? "video"
    : mime.startsWith("audio/") ? "audio" : "structured-data";
  return registerLocalBytes({
    type_id: typeId,
    mime_type: mime,
    project_id: projectId ?? null,
    retention_class: "durable",
    name: file.name,
    source: "asset-drawer",
  }, file);
}

function registerLocalBytes(
  input: Parameters<typeof sdk.registerBinaryMaterial>[0],
  bytes: Blob | Uint8Array,
): Promise<MaterialV2View> {
  const size = bytes instanceof Blob ? bytes.size : bytes.byteLength;
  if (size < 8 * 1024 * 1024) return sdk.registerBinaryMaterial(input, bytes);
  const prefix = `acp:material-upload:${input.project_id ?? "global"}:${input.type_id}:${input.name ?? ""}:${size}`;
  const resumeStore = typeof localStorage === "undefined" ? undefined : {
    get: (sha256: string) => { try { return localStorage.getItem(`${prefix}:${sha256}`); } catch { return null; } },
    set: (sha256: string, uploadId: string) => { try { localStorage.setItem(`${prefix}:${sha256}`, uploadId); } catch { /* Resume remains available within this request. */ } },
    delete: (sha256: string) => { try { localStorage.removeItem(`${prefix}:${sha256}`); } catch { /* The server will expire or reject stale IDs. */ } },
  };
  return sdk.registerResumableMaterial(input, bytes, { resumeStore, cleanupOnComplete: true });
}

export function materialPreviewInfo(item: UnifiedMaterialItem): { is_image: boolean; thumb_url?: string } {
  if (!item || !item.material_id) {
    return { is_image: false };
  }
  const raw = item.raw || {};
  const mime = typeof raw.mime_type === "string" ? raw.mime_type.toLowerCase() : "";
  const rawKind = typeof raw.kind === "string" ? raw.kind.toLowerCase() : "";
  const typeId = typeof raw.type_id === "string" ? raw.type_id.toLowerCase() : "";

  const is_image =
    mime.startsWith("image/") ||
    item.kind === "image" ||
    rawKind.startsWith("image") ||
    typeId.startsWith("image");

  return {
    is_image,
    thumb_url: is_image ? materialThumbUrl(item.material_id, mime) : undefined,
  };
}

export interface SubmitBody {
  pipeline: string;
  inputs: Contract.SubmitInputs;
  output: { material: string; size?: { width: number; height: number }; fps?: number };
  tier: string;
  idempotency_key: string;
}

export async function submitTask(body: SubmitBody): Promise<{ task_handle: string; estimate: { cost: number; egress: number } }> {
  return sdk.submit(Contract.SubmitRequest.parse(body));
}

/**
 * Map an explicit pipeline node to a SubmitBody for manual execution.
 * Other node kinds require their own executors and must never fall back to a
 * seemingly successful image/video generation task.
 */
export function mapNodeToSubmitBody(node: {
  id: string;
  kind: string;
  title?: string;
  pipeline_id?: string;
  profile_ref?: string | null;
  params?: Record<string, unknown>;
}): SubmitBody {
  const params = (node.params ?? {}) as Record<string, any>;
  if (node.kind !== "pipeline") {
    throw new Error(`节点「${node.title || node.id}」是 ${node.kind} 类型，需要专用执行器，不能作为生成管线提交`);
  }
  const pipeline = [node.pipeline_id, params.pipeline_id, params.pipeline]
    .find((value): value is string => typeof value === "string" && value.trim().length > 0)?.trim();
  const supportedPipelines = new Set(["text-to-image", "image-to-image", "image-edit", "reference-assets-to-video"]);
  if (!pipeline || !supportedPipelines.has(pipeline)) {
    throw new Error(`节点「${node.title || node.id}」未绑定可执行的生成管线`);
  }

  const textInput = typeof params.prompt === "string"
    ? params.prompt
    : typeof params.text === "string"
    ? params.text
    : "";
  if (!textInput.trim()) {
    throw new Error(`节点「${node.title || node.id}」缺少生成提示词，不能用节点名称代替`);
  }

  // Strict contract inputs (SubmitInputs is .strict()): pass through only
  // schema-known keys; node params also carry UI metadata the zod rejects.
  const inputs: SubmitBody["inputs"] = { text: textInput };
  if (typeof params.first_frame === "string" && params.first_frame) inputs.first_frame = params.first_frame;
  if (typeof params.last_frame === "string" && params.last_frame) inputs.last_frame = params.last_frame;
  if (typeof params.workflow_id === "string" && params.workflow_id) inputs.workflow_id = params.workflow_id;
  if (typeof params.mask_material_id === "string" && params.mask_material_id) inputs.mask_image = params.mask_material_id;
  if (typeof params.scene === "string" && params.scene) inputs.scene = params.scene;
  const profileRef = node.profile_ref || params.profile_ref;
  if (typeof profileRef === "string" && profileRef) inputs.profile_ref = profileRef;
  // Cloud is the default: only a node that names the local GPU runs there.
  const requestedBackend = params.preferred_backend ?? params.backend ?? "runninghub";
  const preferredBackend = requestedBackend === "local" ? "comfyui" : requestedBackend;
  if (preferredBackend !== "mock" && preferredBackend !== "comfyui" && preferredBackend !== "runninghub") {
    throw new Error(`节点「${node.title || node.id}」的执行后端 ${String(requestedBackend)} 不受支持`);
  }
  inputs.preferred_backend = preferredBackend;
  if (Array.isArray(params.ref_images)) {
    const refs = params.ref_images.filter((r: unknown): r is string => typeof r === "string" && !!r);
    if (refs.length) inputs.ref_images = refs;
  }
  if (pipeline !== "text-to-image" && !inputs.first_frame) {
    throw new Error(`节点「${node.title || node.id}」的 ${pipeline} 管线缺少首帧/原图素材`);
  }
  const parameters: NonNullable<SubmitBody["inputs"]["parameters"]> = {};
  if (pipeline === "image-edit") {
    for (const key of ["image_edit_capability", "crop_size", "mask_expand_pixels", "mask_blend_pixels", "context_expand_factor", "outpaint", "steps"] as const) if (params[key] !== undefined) Object.assign(parameters, { [key]: params[key] });
  }
  if (typeof params.seed === "number" && Number.isFinite(params.seed)) parameters.seed = Math.trunc(params.seed);
  if (typeof params.width === "number" && params.width > 0) parameters.width = Math.trunc(params.width);
  if (typeof params.height === "number" && params.height > 0) parameters.height = Math.trunc(params.height);
  if (pipeline === "reference-assets-to-video") {
    if (typeof params.length === "number") parameters.length = params.length;
    if (preferredBackend === "comfyui" && params.local_video_tier !== undefined) parameters.local_video_tier = params.local_video_tier;
  }
  if (typeof params.negative_prompt === "string" && params.negative_prompt) {
    parameters.negative_prompt = params.negative_prompt;
  }
  if (Array.isArray(params.lora_stack)) {
    const lora = params.lora_stack
      .filter((e: any) => e && typeof e.asset_id === "string" && e.asset_id)
      .map((e: any) => ({
        asset_id: e.asset_id as string,
        strength: typeof e.strength === "number" && Number.isFinite(e.strength) ? Math.min(2, Math.max(0, e.strength)) : 1,
        ...(typeof e.trigger_text === "string" ? { trigger_text: e.trigger_text } : {}),
        ...(typeof e.trigger_subject === "string" ? { trigger_subject: e.trigger_subject } : {}),
      }));
    if (lora.length) parameters.lora_stack = lora;
  }
  if (Object.keys(parameters).length) inputs.parameters = parameters;

  const OUTPUT_KINDS = new Set(["image/png", "image/jpeg", "image/webp", "video/mp4"]);
  const defaultMaterial = pipeline === "reference-assets-to-video" ? "video/mp4" : "image/png";
  const material =
    typeof params.output_material === "string" && OUTPUT_KINDS.has(params.output_material)
      ? params.output_material
      : typeof params.material === "string" && OUTPUT_KINDS.has(params.material)
        ? params.material
        : defaultMaterial;
  if ((pipeline === "reference-assets-to-video") !== (material === "video/mp4")) {
    throw new Error(`节点「${node.title || node.id}」的输出类型 ${material} 与 ${pipeline} 管线不匹配`);
  }
  const fps = typeof params.fps === "number" && params.fps > 0 ? Math.trunc(params.fps) : undefined;
  const tier = params.tier === "fast" || params.tier === "quality" ? params.tier : "standard";

  return {
    pipeline,
    inputs,
    output: { material, ...(fps ? { fps } : {}) },
    tier,
    idempotency_key: `manual_node_${node.id}_${Date.now()}`,
  };
}

/**
 * Client helper for a single, self-contained pipeline node. The graph-level
 * executor will resolve connected upstream artifacts separately.
 */
export async function runGraphNode(
  projectId: string,
  node: { id: string; kind: string; title?: string; params?: Record<string, unknown> } | string,
  options: { confirm_publish?: boolean; retry_distribution_run_id?: string; retry_platforms?: string[]; randomize_seed?: boolean } = {},
): Promise<{ task_handle: string; snapshot_id?: string; outputs?: Record<string, string>; status?: string }> {
  const graph = await api.getGraph(projectId);
  const nodeId = typeof node === "string" ? node : node.id;
  const targetNode = graph.nodes.find((entry) => entry.id === nodeId);
  if (!targetNode) {
    throw new Error(`节点 ${nodeId} 不存在于项目 ${projectId}`);
  }
  if (targetNode.kind === "tool" || targetNode.kind === "workflow" || targetNode.kind === "pipeline" || targetNode.kind === "stage_gate" || targetNode.kind === "delivery" ||
      (targetNode.kind === "agent" && ["agent.writer", "agent.judge", "agent.stylist", "agent.director", "agent.browser"].includes(String(targetNode.params?.type_id ?? ""))) ||
      (targetNode.kind === "subject" && targetNode.params?.type_id === "subject.profile") ||
      (targetNode.kind === "assembly" && targetNode.params?.type_id === "creative.timeline") ||
      (targetNode.kind === "material" && ["text_to_image", "image_to_image", "image_edit", "first_frame_to_video", "tts", "music"].includes(String(targetNode.params?.mode ?? "")))) {
    const count = Number(targetNode.params.output_count ?? 1);
    if (!Number.isInteger(count) || count < 1 || count > 12) throw new Error('生成份数须为1到12的整数');
    if (count > 1 && (targetNode.kind === 'workflow' || targetNode.kind === 'material')) {
      const storageKey = 'acp:generation-copies:' + projectId + ':' + nodeId, fingerprint = JSON.stringify(targetNode.params);
      let pending: { fingerprint: string; key: string } | null = null;
      try { pending = JSON.parse(localStorage.getItem(storageKey) ?? 'null'); } catch { /* current invocation still uses one key */ }
      if (!pending || pending.fingerprint !== fingerprint) pending = { fingerprint, key: crypto.randomUUID() };
      try { localStorage.setItem(storageKey, JSON.stringify(pending)); } catch { /* Runtime retains prepared copies */ }
      const jobs = await submitGenerationCopies(sdk, projectId, nodeId, count, pending.key);
      let completed;
      try { completed = await Promise.all(jobs.map(job => graphJobs.wait(job))); }
      catch (error) {
        const states = await Promise.all(jobs.map(job => sdk.getGraphJob(job.job_id).catch(() => null)));
        if (states.every(job => job && ['succeeded', 'failed', 'canceled'].includes(job.status))) try { localStorage.removeItem(storageKey); } catch { /* no remote side effect */ }
        throw error;
      }
      if (targetNode.params.workbench_music_candidate_input !== undefined) for (const job of completed) await sdk.music.completeSimple(projectId, job.node_id, { job_id: job.job_id });
      try { localStorage.removeItem(storageKey); } catch { /* no remote side effect */ }
      const last = completed.at(-1)!
      return { task_handle: last.job_id, outputs: last.outputs, status: last.status };
    }
    const result = await graphJobs.run(projectId, nodeId, options);
    return { task_handle: result.job_id, outputs: result.outputs, status: result.status };
  }
  if (targetNode.kind === "agent") throw new Error(`节点「${targetNode.title}」尚未接通真实 Agent 节点执行器`);
  if (graph.edges.some((edge) => edge.to_node === nodeId)) {
    throw new Error(`节点「${targetNode.title}」存在上游连线；单节点执行尚未解析这些输入，已阻止错误提交`);
  }
  const submitBody = mapNodeToSubmitBody(targetNode);
  const res = await submitTask(submitBody);
  return { task_handle: res.task_handle };
}


// ================= Increment D: Project workbench =================
export type Project = ProjectsContract.Project;
export type ProjectBaseline = ProjectsContract.ProjectBaseline;
export type WorkItem = Contract.WorkItem;
export type Attempt = Contract.Attempt;
export type MaterialBinding = Contract.MaterialBinding;
export type MaterialDescriptor = Contract.MaterialDescriptor;

// ================= v0.3 Increment B types =================
export interface GraphPortView {
  name: string;
  kind: string;
  direction: "in" | "out";
  required: boolean;
}
export interface GraphNodeView {
  id: string;
  kind: NodeKind;
  title: string;
  type_id?: string;
  config_version?: number;
  config?: Record<string, unknown>;
  pipeline_id?: string;
  material_id?: string;
  profile_ref?: string | null;
  params: Record<string, unknown>;
  ports: GraphPortView[];
}
export interface GraphEdgeView {
  id: string;
  from_node: string;
  from_port: string;
  to_node: string;
  to_port: string;
}
export interface ContextLinkView {
  id: string;
  from_node: string;
  from_port: string;
  to_node: string;
}
export interface ProjectGraphView {
  project_id: string;
  revision: number;
  nodes: GraphNodeView[];
  edges: GraphEdgeView[];
  context_links?: ContextLinkView[];
  canvas?: Partial<CanvasRoutingPreferences> & {
    layout_mode?: CanvasLayoutMode;
    positions?: Record<string, { x: number; y: number; width?: number; height?: number }>;
    collapsed?: string[];
    workflow?: unknown;
  };
}
export interface GraphPatchBody {
  base_revision: number;
  note?: string;
  ops: Record<string, unknown>[];
}
export type AgentRunView = AgentContract.AgentRunView;

export const api = {
  projects: sdk.projects,
  system: sdk.system,
  listProjects: (): Promise<Project[]> => sdk.listProjects(),
  createProject: (b: { name: string; priority?: number }): Promise<Project> => sdk.createProject(ProjectsContract.CreateProjectInput.parse(b)),
  archiveProject: (id: string): Promise<Project> => sdk.archiveProject(id),
  getProject: (id: string): Promise<Project> => sdk.getProject(id),
  music: sdk.music,
  getCurrentBaseline: (id: string): Promise<ProjectBaseline> => sdk.getCurrentBaseline(id),
  lockBaseline: (id: string): Promise<ProjectBaseline> => sdk.lockBaseline(id),
  listWorkItems: (projectId?: string): Promise<WorkItem[]> => sdk.listWorkItems(projectId),
  listAttempts: (workitemId: string): Promise<Attempt[]> => sdk.listAttempts(workitemId),
  listBindings: (projectId: string): Promise<MaterialBinding[]> => sdk.listBindings(projectId),
  listMaterialsV2: (projectId?: string): Promise<MaterialDescriptor[]> => sdk.listMaterialsV2(projectId),
  bindMaterial: (projectId: string, materialId: string, role: string): Promise<MaterialBinding> =>
    sdk.bindMaterial(projectId, materialId, Contract.MaterialRole.parse(role), role),
  getSchedulerState: () => sdk.getSchedulerState(),
  getGpuHealth: async (): Promise<GpuHealth> => {
    return sdk.getGpuHealth();
  },
  getDistributionChannelHealth: (transport?: "official_api" | "browser_automation"): Promise<Record<string, { ok: boolean; platform: string; accountName?: string; error?: string }>> =>
    sdk.getDistributionChannelHealth(transport ? { transport } : {}),
  getDistributionRun: (runId: string): Promise<{ distribution_run_id: string; delivery_id: string; status: string; platforms: string[]; receipts: Array<{ platform: string; work_id: string; status: string; error?: string }> }> =>
    sdk.getDistributionRun(runId),
  preflightDistributionNode: (projectId: string, nodeId: string): Promise<{ ok: boolean; media: { material_id: string; mime_type: string; size_bytes: number; width: number; height: number; duration_seconds: number }; checks: Array<{ platform: string; account_ready: boolean; issues: string[] }> }> =>
    sdk.preflightDistributionNode(projectId, nodeId),
  listBaselineProposals: (projectId: string): Promise<BaselineChangeProposal[]> => sdk.listBaselineProposals(projectId),
  decideBaselineProposal: (proposalId: string, decision: "accepted" | "rejected"): Promise<BaselineChangeProposal> => sdk.decideBaselineProposal(proposalId, decision),

  // ---- v0.3 Increment A: ProjectGraph ----
  getGraph: (projectId: string): Promise<ProjectGraphView> => sdk.getGraph(projectId),
  listGraphRevisions: (projectId: string): Promise<{ revision: number; summary: string; created_at: string }[]> =>
    sdk.listGraphRevisions(projectId),
  patchGraph: async (projectId: string, patch: GraphPatchBody): Promise<ProjectGraphView> => {
    const result = await sdk.applyGraphPatch(projectId, GraphPatchSchema.parse(patch));
    await canvasView.read(projectId);
    return result;
  },
  validateGraph: (projectId: string): Promise<{ ok: boolean; issues: { severity: string; code: string; message: string }[] }> =>
    sdk.validateGraph(projectId),
  compileGraph: (projectId: string): Promise<{ snapshot_id: string; content_hash: string }> =>
    sdk.compileGraph(projectId),
  impactGraph: (projectId: string, changed_node_ids: string[]): Promise<{ invalidated_node_ids: string[]; reusable_node_ids: string[] }> =>
    sdk.impactAnalysis(projectId, changed_node_ids),
  saveCanvasPositions: (projectId: string, positions: Record<string, CanvasPosition>): Promise<{ revision: number; view_revision: number; saved: number }> =>
    canvasView.savePositions(projectId, positions),
  getCanvasDoc: (
    projectId: string,
  ): Promise<{ revision: number; view_revision: number; doc: WebCanvasDoc }> =>
    readCanvasDoc(projectId),
  getCanvasWorkflow: (projectId: string): Promise<{ revision: number; doc: ComfyWorkflowDoc; source: "document" | "legacy" | "empty" }> =>
    canvasWorkflow.read(projectId).then((result) => ({ ...result, doc: result.doc as ComfyWorkflowDoc })),
  saveCanvasWorkflow: (projectId: string, doc: ComfyWorkflowDoc): Promise<{ revision: number; saved: true }> =>
    saveCanvasWorkflow(projectId, doc),
  previewLegacyMigration: (projectId: string): Promise<{ source_revision: number; preview_token: string; counts: { source: number; converted: number; preserved: number; compatibility: number }; changes: Array<{ node_id: string; from_type_id: string; to_type_id: string; status: "converted" | "preserved" | "compatibility"; note: string }>; warnings: string[] }> =>
    sdk.workflows.previewLegacyMigration(projectId),
  migrationCloneStatus: (projectId: string): Promise<{ source_project_id: string; source_revision: number; legacy_revision: number; converted_revision: number; rolled_back_revision: number | null } | null> =>
    sdk.workflows.migrationCloneStatus(projectId),
  applyLegacyMigrationCopy: (projectId: string, body: { source_revision: number; preview_token: string; copy_name?: string; confirmed: boolean }): Promise<{ source_project_id: string; copy_project_id: string; legacy_revision: number; converted_revision: number; converted_count: number; compatibility_count: number; copied_workflows: number; copied_materials: number }> =>
    sdk.workflows.applyLegacyMigrationCopy(projectId, Contract.LegacyGraphMigrationCopyInput.parse(body)),
  rollbackLegacyMigrationCopy: (projectId: string, body: { base_revision: number; confirmed: boolean }): Promise<{ copy_project_id: string; source_project_id: string; restored_revision: number; legacy_node_count: number }> =>
    sdk.workflows.rollbackLegacyMigrationCopy(projectId, body),
  saveCanvasDoc: (
    projectId: string,
    payload: Omit<CanvasViewWriteInput, "expected_view_revision">,
  ): Promise<{ revision: number; view_revision: number; saved: boolean }> =>
    canvasView.saveDoc(projectId, payload),
  runGraphNode: (
    projectId: string,
    node: { id: string; kind: string; title?: string; params?: Record<string, unknown> } | string,
    options: { confirm_publish?: boolean; retry_distribution_run_id?: string; retry_platforms?: string[]; randomize_seed?: boolean } = {},
  ): Promise<{ task_handle: string; snapshot_id?: string; outputs?: Record<string, string>; status?: string }> => runGraphNode(projectId, node, options),
  submitGraphJob: (projectId: string, nodeId: string, input: SubmitGraphJobInput): Promise<GraphJob> => sdk.submitGraphJob(projectId, nodeId, input),
  getGraphJob: (jobId: string): Promise<GraphJob> => sdk.getGraphJob(jobId),
  listProjectGraphJobs: (projectId: string): Promise<GraphJob[]> => sdk.listProjectGraphJobs(projectId),
  listGraphJobEvents: (jobId: string, sinceSeq = 0) => sdk.listGraphJobEvents(jobId, sinceSeq),
  cancelGraphJob: (jobId: string): Promise<GraphJob> => sdk.cancelGraphJob(jobId),
  getLatestNodeRun: (projectId: string, nodeId: string): Promise<{ node_run_id: string; status: string; outputs: Record<string, string>; stale: boolean } | null> =>
    sdk.getLatestNodeRun(projectId, nodeId),
  resolveGate: (projectId: string, nodeId: string, body: { report_material_id: string; candidate_material_id: string; decision: "approve" | "reject"; reason: string; confirmed: boolean }): Promise<{ review_id: string; decision: string }> =>
    sdk.resolveGate(projectId, nodeId, body),
  applyStylistChoice: (projectId: string, nodeId: string, body: { output_port: string; material_id: string; confirmed: boolean }): Promise<{ selection_id: string; subject_id: string; subject_version: number; material_id: string }> =>
    sdk.applyStylistChoice(projectId, nodeId, Contract.StylistApplyInput.parse(body)),
  previewDirectorProposal: (projectId: string, nodeId: string): Promise<{ base_revision: number; preview_token: string; proposed_nodes: GraphNodeView[]; plan_material_id: string; script_material_id: string; timeline_material_id: string; estimated_gpu_minutes: number; task_count: number; summary: string }> =>
    sdk.previewDirectorProposal(projectId, nodeId),
  applyDirectorProposal: (projectId: string, nodeId: string, body: { proposed_node_ids: { script: string; image: string; timeline: string }; base_revision: number; preview_token: string; confirmed: boolean }): Promise<{ revision: number; node_ids: string[]; script_material_id: string; plan_material_id: string }> =>
    sdk.applyDirectorProposal(projectId, nodeId, body),
  listNodeRuns: (projectId: string, nodeId: string): Promise<{ runs: Array<{ node_run_id: string; created_at: string; outputs: Record<string, string>; selected: boolean }> }> =>
    sdk.listNodeRuns(projectId, nodeId),
  listProjectNodeRuns: (projectId: string): Promise<{ runs: Array<{ node_run_id: string; node_id: string; node_title: string; status: string; created_at: string; finished_at: string | null; graph_revision: number; inputs: Record<string, string>; outputs: Record<string, string>; error: { message?: string } | null; gate_decision: string | null }> }> =>
    sdk.listProjectNodeRuns(projectId),
  previewWriterProposal: (projectId: string, nodeId: string, target: "text" | "storyboard" | "timeline"): Promise<{ base_revision: number; preview_token: string; target: string; proposed_node: GraphNodeView; script_material_id: string; summary: string; shot_count: number }> =>
    sdk.previewWriterProposal(projectId, nodeId, target),
  applyWriterProposal: (projectId: string, nodeId: string, proposal: { target: "text" | "storyboard" | "timeline"; candidate_node_id: string; base_revision: number; preview_token: string; confirmed: boolean }): Promise<{ revision: number; node_id: string; script_material_id: string }> =>
    sdk.applyWriterProposal(projectId, nodeId, proposal),

  // ---- v0.3 Increment B: constrained single-Agent ----
  startAgentRun: (b: { project_id: string; goal: string; auto_mode_confirm?: boolean; force_fail_node_id?: string | null; idempotency_key: string }): Promise<AgentRunView> =>
    sdk.startAgentRun(AgentContract.StartAgentRunInput.parse(b)),
  getAgentRun: (id: string): Promise<AgentRunView> => sdk.getAgentRun(id),
  listAgentDecisions: (id: string): Promise<Record<string, unknown>[]> => sdk.listAgentDecisions(id),
  listAgentNodeStates: (id: string): Promise<{ node_id: string; status: string; output_material_id: string | null; error_code: string | null; attempt: number }[]> =>
    sdk.listAgentNodeStates(id),

  // ---- ComfyUI Workflow Library ----
  listWorkflows: (projectId: string): Promise<{ workflows: WorkflowSummary[] }> =>
    sdk.listWorkflowDocuments(projectId),
  createWorkflow: async (
    projectId: string,
    input: { name: string; doc: ComfyWorkflowDoc; io_schema: WorkflowIOSchema; case_images?: any[]; preview_nodes?: string[] },
  ): Promise<{ workflow_id: string; name: string; revision: number }> => {
    const result = await sdk.createWorkflowDocument(projectId, input); await canvasView.read(projectId); return result;
  },
  getWorkflow: (projectId: string, workflowId: string, revision?: number): Promise<WorkflowDetail> =>
    sdk.getWorkflowDocument(projectId, workflowId, revision).then((result) => ({ ...result, doc: result.doc as ComfyWorkflowDoc })),
  updateWorkflow: async (
    projectId: string,
    workflowId: string,
    patch: { name?: string; doc?: ComfyWorkflowDoc; io_schema?: WorkflowIOSchema; case_images?: any[]; preview_nodes?: string[]; expected_revision?: number },
  ): Promise<{ revision: number }> => {
    const result = await sdk.updateWorkflowDocument(projectId, workflowId, patch); await canvasView.read(projectId); return result;
  },

  // ---- Subjects & Agent Bindings (P0) ----
  assets: sdk.assets,
  listGlobalMaterials: (kind?: "image"): Promise<UnifiedMaterialItem[]> => listGlobalMaterials(kind),
  agent: sdk.agent,
  importR2T2Workflow: (projectId: string, builtinId: string) => sdk.importR2T2Workflow(projectId, Contract.R2T2ImportWorkflowRequest.parse({ builtin_workflow_id: builtinId }).builtin_workflow_id),
  getWorkflows: (filters?: { task_type?: string; edit_scene?: string; capability_id?: Contract.ImageEditCapability }): Promise<{ workflows: WorkflowEntry[] }> => getWorkflows(filters),
  materialDownloadUrl: (materialId: string): string => materialDownloadUrl(materialId),
  materialThumbUrl: (materialId: string): string => materialThumbUrl(materialId),
  materialPreviewInfo: (item: UnifiedMaterialItem): { is_image: boolean; thumb_url?: string } =>
    materialPreviewInfo(item),
};
export interface WorkflowSummary {
  workflow_id: string;
  name: string;
  revision: number;
  node_count: number;
  link_count: number;
  io_schema: WorkflowIOSchema;
  case_images?: (string | { url?: string; thumb_url?: string; material_id?: string; [key: string]: unknown })[];
  preview_nodes?: string[];
}

export interface WorkflowDetail {
  workflow_id: string;
  name: string;
  revision: number;
  doc: ComfyWorkflowDoc;
  io_schema: WorkflowIOSchema;
  case_images?: (string | { url?: string; thumb_url?: string; material_id?: string; [key: string]: unknown })[];
  preview_nodes?: string[];
}

export async function getCanvasDoc(
  projectId: string,
): Promise<{ revision: number; view_revision: number; doc: WebCanvasDoc }> {
  return readCanvasDoc(projectId);
}

export async function getCanvasWorkflow(projectId: string): Promise<{ revision: number; doc: ComfyWorkflowDoc; source: "document" | "legacy" | "empty" }> {
  const result = await canvasWorkflow.read(projectId);
  return { ...result, doc: result.doc as ComfyWorkflowDoc };
}

export async function saveCanvasWorkflow(projectId: string, doc: ComfyWorkflowDoc): Promise<{ revision: number; saved: true }> {
  const result = await canvasWorkflow.save(projectId, doc);
  await canvasView.read(projectId);
  return result;
}

export async function saveCanvasDoc(
  projectId: string,
  payload: { positions?: Record<string, CanvasPosition>; workflow?: ComfyWorkflowDoc },
): Promise<{ revision: number; view_revision: number; saved: boolean }> {
  return canvasView.saveDoc(projectId, payload);
}

// ===== Increment: Subjects (P0) & Agent Bindings =====
export type SubjectView = Subject;
export type AgentBindingView = AgentContract.AgentBinding;

export function getWorkflows(filters?: { task_type?: string; edit_scene?: string; capability_id?: Contract.ImageEditCapability }): Promise<{ workflows: WorkflowEntry[] }> {
  return sdk.workflows.getWorkflows(Contract.WorkflowCatalogQuery.parse(filters ?? {}));
}
