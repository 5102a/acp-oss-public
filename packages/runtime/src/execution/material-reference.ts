import { PlatformError, type GraphNode } from "@acp/contract";
import type { RuntimeService } from "../store.ts";

/** Imported/text material nodes reference an existing stored asset. */
export function materialReferenceId(node: GraphNode): string {
  const materialId = String(node.material_id || node.params.material_id || "");
  if (!materialId || materialId === "mat_pending") {
    throw new PlatformError("PAUSE_MISSING_MATERIAL", `${node.title} 尚未绑定真实素材`, "先导入或生成素材。", 422);
  }
  return materialId;
}

/** Keep project-owned v2 materials inside their project before an edge consumes them. */
export function projectMaterialReferenceId(node: GraphNode, projectId: string, runtime: RuntimeService): string {
  const materialId = materialReferenceId(node);
  if (materialId.startsWith("matv2_")) {
    const material = runtime.getMaterialV2(materialId);
    if (material.project_id !== null && material.project_id !== projectId) {
      throw new PlatformError("GRAPH_INVALID", `${node.title} 引用了其他项目的素材`, "将素材复制到当前项目后重新绑定。", 422);
    }
  }
  return materialId;
}
