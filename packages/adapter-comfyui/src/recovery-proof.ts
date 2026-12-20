import { createHash } from "node:crypto";
import { PlatformError } from "@acp/contract";
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  return JSON.stringify(value);
}
export const comfyPromptHash = (value: unknown): string => createHash("sha256").update(canonical(value)).digest("hex");
export function verifyComfyRecoveryOwnership(taskId: string, entry: Record<string, unknown>, snapshot: Record<string, unknown>, baseUrl: string): void {
  const tuple = entry.prompt as unknown[] | undefined;
  const client = snapshot.client_id, digest = snapshot.prompt_sha256, ids = snapshot.save_image_node_ids;
  if (typeof client !== "string" || !client || typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest) || !Array.isArray(ids) || ids.some((id) => typeof id !== "string") || new Set(ids).size !== ids.length ||
      snapshot.comfy_base_url !== baseUrl.replace(/\/+$/, "") || tuple?.[1] !== taskId || (tuple?.[3] as { client_id?: string } | undefined)?.client_id !== client || !tuple?.[2] || typeof tuple[2] !== "object" || Array.isArray(tuple[2])) {
    throw new PlatformError("GRAPH_CONFLICT", "原 ComfyUI 任务缺少可核对的客户端或固定图归属", "保留旧任务回执，不要重新提交或接收未知任务。", 409);
  }
  const graph = structuredClone(tuple[2]) as Record<string, { class_type?: string }>;
  for (const id of ids as string[]) {
    const node = graph[id];
    if (!node || !["SaveImage", "SaveImageWithMetadata"].includes(String(node.class_type))) throw new PlatformError("GRAPH_CONFLICT", "原 ComfyUI 保存算子不符合固定图", "核对原后端元数据节点改写，不能忽略其他算子变化。", 409);
    if (node.class_type === "SaveImageWithMetadata") node.class_type = "SaveImage";
  }
  if (comfyPromptHash(graph) !== digest) throw new PlatformError("GRAPH_CONFLICT", "原 ComfyUI 任务图摘要与提交快照不符", "拒绝变化的模型、输入或参数；保留原任务人工核对。", 409);
}
