import type { WorkflowIOSchema } from "@acp/contract/workflows";
import singleDoc from "../../../../../packages/adapter-comfyui/resources/singing/h3_singing_single.visual.json";
import singleIO from "../../../../../packages/adapter-comfyui/resources/singing/h3_singing_single.io.json";
import continuationDoc from "../../../../../packages/adapter-comfyui/resources/singing/h3_singing_continuation.visual.json";
import continuationIO from "../../../../../packages/adapter-comfyui/resources/singing/h3_singing_continuation.io.json";
import imageDoc from "../../../../../packages/adapter-comfyui/resources/upscale-native/rtx_image.visual.json";
import imageIO from "../../../../../packages/adapter-comfyui/resources/upscale-native/rtx_image.io.json";
import videoDoc from "../../../../../packages/adapter-comfyui/resources/upscale-native/rtx_video.visual.json";
import videoIO from "../../../../../packages/adapter-comfyui/resources/upscale-native/rtx_video.io.json";
import depthImageDoc from "../../../../../packages/adapter-comfyui/resources/depth/da3_image_depth.visual.json";
import depthImageIO from "../../../../../packages/adapter-comfyui/resources/depth/da3_image_depth.io.json";
import depthVideoDoc from "../../../../../packages/adapter-comfyui/resources/depth/vda_video_depth.visual.json";
import depthVideoIO from "../../../../../packages/adapter-comfyui/resources/depth/vda_video_depth.io.json";

export const ATOMIC_WORKFLOWS = [
  { id: "da3_image_depth", category: "图片深度提取", functionCategory: "image", name: "DA3 Mono Large 图片深度", description: "需配置：从源图片提取相对深度，输出灰度 PNG；支持本地或固定 RunningHub 工作流执行绑定，执行前检查模型与节点就绪", doc: depthImageDoc, io: depthImageIO as WorkflowIOSchema },
  { id: "vda_video_depth", category: "视频深度提取", functionCategory: "video", name: "VDA Small 视频深度", description: "需配置：单镜头视频离线时序深度估计，整片统一灰度映射，保留读取帧率，输出无音轨深度 MP4；支持本地或固定 RunningHub 绑定", doc: depthVideoDoc, io: depthVideoIO as WorkflowIOSchema },
  { id: "h3_singing_single", category: "音频驱动演唱单镜", functionCategory: "video", name: "H3 音频驱动演唱单镜", description: "需配置：舞台、人物、当前片段原音与最终提示词；20步 Singularity。模型与音频控制节点须预检，未完成真实推理验收", doc: singleDoc, io: singleIO as WorkflowIOSchema },
  { id: "h3_singing_continuation", category: "演唱镜头续接", functionCategory: "video", name: "H3 演唱镜头续接", description: "需配置：前序已选视频及两个确切 Latent 版本和回执依赖，禁止 latest；当前片段原音含上下文，执行前核验散列与节点", doc: continuationDoc, io: continuationIO as WorkflowIOSchema },
  { id: "rtx_image", category: "图像超分", functionCategory: "image", name: "RTX 图像超分", description: "需配置：真实源图尺寸、比例和目标尺寸；HIGH 单次超分，执行前检查 RTX 节点支持及尺寸边界", doc: imageDoc, io: imageIO as WorkflowIOSchema },
  { id: "rtx_video", category: "视频超分", functionCategory: "video", name: "RTX 视频超分", description: "需配置：实际源视频尺寸、比例与目标尺寸；整片审查通过后单次 HIGH 超分，保留源帧率与音轨；节点须预检", doc: videoDoc, io: videoIO as WorkflowIOSchema },
] as const;

type Imported = { workflow_id: string; name: string; revision: number };
export type AtomicLibraryClient = {
  listWorkflows(projectId: string): Promise<{ workflows: Imported[] }>;
  createWorkflow(projectId: string, input: { name: string; doc: Record<string, unknown>; io_schema: WorkflowIOSchema }): Promise<Imported>;
  getWorkflow(projectId: string, workflowId: string, revision?: number): Promise<{ doc: Record<string, unknown>; io_schema: WorkflowIOSchema }>;
};
const pendingByClient = new WeakMap<AtomicLibraryClient, Map<string, Promise<Imported>>>();
const stableJSON = (value: unknown): string => JSON.stringify(value, (_key, item) =>
  item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);

/** A real, versioned project document. Import neither binds a cloud ID nor submits inference. */
export async function ensureAtomicWorkflow(client: AtomicLibraryClient, projectId: string, builtinId: string): Promise<Imported> {
  const builtin = ATOMIC_WORKFLOWS.find((entry) => entry.id === builtinId);
  if (!builtin) throw new Error(`未知原子工作流：${builtinId}`);
  let pending = pendingByClient.get(client);
  if (!pending) { pending = new Map(); pendingByClient.set(client, pending); }
  const key = `${projectId}:${builtinId}`;
  if (pending.has(key)) return pending.get(key)!;
  const operation = (async () => {
    const name = `${builtin.category} / ${builtin.name}`;
    const doc: Record<string, unknown> = structuredClone(builtin.doc);
    const extra = doc.extra as Record<string, unknown> | undefined;
    doc.extra = { ...extra, acp: { builtin_workflow_id: builtin.id, builtin_source_revision: 1,
      backend_state: "configuration_required", inference_verified: false } };
    const io = structuredClone(builtin.io);
    const { workflows } = await client.listWorkflows(projectId);
    for (const entry of workflows.filter((workflow) => workflow.name === name)) {
      const detail = await client.getWorkflow(projectId, entry.workflow_id, entry.revision);
      // Require source identity, exact source document and IO; a user-modified graph is never silently adopted.
      if (stableJSON(detail.doc) === stableJSON(doc) && stableJSON(detail.io_schema) === stableJSON(io)) return entry;
    }
    return client.createWorkflow(projectId, { name, doc, io_schema: io });
  })();
  pending.set(key, operation);
  try { return await operation; } finally { pending.delete(key); }
}
