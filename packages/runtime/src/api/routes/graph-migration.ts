import type { FastifyInstance } from "fastify";
import { CanonicalBackendLocations, CanonicalMigrationCopyInput, CanonicalMigrationCopyResult, CanonicalMigrationPreviewResponse, CreateProjectInput, PlatformError,
  CanonicalGraphPreviewQuery, LegacyGraphMigrationPreviewResponse, LegacyGraphMigrationStatusResponse, LegacyGraphMigrationCopyInput, LegacyGraphMigrationCopyResponse,
  LegacyGraphMigrationRollbackInput, LegacyGraphMigrationRollbackResponse } from "@acp/contract";
import type { RuntimeService } from "../../store.ts";
import type { GraphService } from "../../graph-service.ts";
import type { WorkflowService } from "../../workflows/workflow-service.ts";
import { coerce, parseBody } from "../validation.ts";
import { responseContract } from "../response-validation.ts";

/** Legacy conversion only writes to an explicit project copy and keeps its rollback revision. */
export function registerGraphMigrationRoutes(app: FastifyInstance, svc: RuntimeService, graph: GraphService, workflow?: WorkflowService): void {
  app.get("/projects/:id/graph/canonical/preview", async (req) => {
    const { id } = req.params as { id: string };
    const query = coerce(CanonicalGraphPreviewQuery, req.query as Record<string, unknown>);
    svc.getProject(id);
    const mapping = coerce(CanonicalBackendLocations, {
      ...(query.local_backend !== undefined ? { local: query.local_backend } : {}),
      ...(query.cloud_backend !== undefined ? { cloud: query.cloud_backend } : {}),
    });
    return responseContract(CanonicalMigrationPreviewResponse, graph.previewCanonicalMigration(id, mapping));
  });
  app.post("/projects/:id/graph/canonical/copy", async (req) => {
    const { id } = req.params as { id: string };
    const input = coerce(CanonicalMigrationCopyInput, parseBody(req.body));
    const source = svc.getProject(id);
    const preview = graph.previewCanonicalMigration(id, input.backend_locations);
    if (input.source_revision !== preview.source_revision || input.preview_token !== preview.preview_token) {
      throw new PlatformError("GRAPH_CONFLICT", "源图在预览后发生变化", "重新预览最新图和后端映射。", 409);
    }
    if (!preview.ready_for_copy) throw new PlatformError("GRAPH_INVALID", "新格式迁移预览仍有阻塞项", "处理端口、字段和后端映射后再创建副本。", 422);
    for (const materialId of preview.material_ids) {
      if (svc.getMaterialV2(materialId).project_id !== id) throw new PlatformError("GRAPH_INVALID", `源图引用了其他项目的素材 ${materialId}`, "先将素材导入源项目并重新预览。", 422);
    }
    const copy = svc.createProject(coerce(CreateProjectInput, { name: input.copy_name ?? `${source.name} · 节点契约迁移副本` }));
    const materialIds = new Set([...svc.listMaterialsV2(id).map((material) => material.material_id), ...preview.material_ids]);
    const materialIdMap: Record<string, string> = {};
    for (const materialId of materialIds) materialIdMap[materialId] = svc.cloneMaterialV2(materialId, copy.project_id).material_id;
    for (const binding of svc.listBindings(id)) {
      const clonedId = materialIdMap[binding.material_id];
      if (clonedId) svc.bindMaterial(copy.project_id, clonedId, binding.role, binding.label);
    }
    const copiedWorkflows = workflow?.copyWorkflows(id, copy.project_id) ?? { copied: 0, revisions: 0 };
    return responseContract(CanonicalMigrationCopyResult, {
      ...graph.applyCanonicalMigrationCopy(id, copy.project_id, { ...input, material_id_map: materialIdMap }),
      copied_workflows: copiedWorkflows.copied,
      copied_workflow_revisions: copiedWorkflows.revisions,
      copied_materials: materialIds.size,
    });
  });
  app.get("/projects/:id/graph/migration/preview", async (req) => {
    const { id } = req.params as { id: string };
    svc.getProject(id);
    return responseContract(LegacyGraphMigrationPreviewResponse, graph.previewLegacyMigration(id));
  });
  app.get("/projects/:id/graph/migration/status", async (req) => {
    const { id } = req.params as { id: string };
    svc.getProject(id);
    return responseContract(LegacyGraphMigrationStatusResponse, graph.migrationCloneStatus(id));
  });
  app.post("/projects/:id/graph/migration/copy", async (req) => {
    const { id } = req.params as { id: string };
    const body = coerce(LegacyGraphMigrationCopyInput, parseBody(req.body));
    const source = svc.getProject(id);
    const preview = graph.previewLegacyMigration(id);
    if (body.confirmed !== true) throw new PlatformError("VALIDATION_FAILED", "须先确认迁移预览", "审阅转换列表并确认创建项目副本。", 400);
    if (body.source_revision !== preview.source_revision || body.preview_token !== preview.preview_token) {
      throw new PlatformError("GRAPH_CONFLICT", "旧图在预览后发生变化", "重新预览最新图修订。", 409);
    }
    const copyName = typeof body.copy_name === "string" && body.copy_name.trim() ? body.copy_name.trim() : `${source.name} · V2 迁移副本`;
    const copy = svc.createProject(coerce(CreateProjectInput, { name: copyName }));
    const materialIds = new Set(svc.listMaterialsV2(id).map((material) => material.material_id));
    for (const materialId of JSON.stringify({ nodes: preview.nodes, edges: preview.edges, context_links: preview.context_links }).match(/\bmatv2_[0-9a-f-]{36}\b/g) ?? []) materialIds.add(materialId);
    const materialIdMap: Record<string, string> = {};
    for (const materialId of materialIds) materialIdMap[materialId] = svc.cloneMaterialV2(materialId, copy.project_id).material_id;
    for (const binding of svc.listBindings(id)) {
      const clonedId = materialIdMap[binding.material_id];
      if (clonedId) svc.bindMaterial(copy.project_id, clonedId, binding.role, binding.label);
    }
    const copiedWorkflows = workflow?.copyWorkflows(id, copy.project_id) ?? { copied: 0, revisions: 0 };
    return responseContract(LegacyGraphMigrationCopyResponse, {
      ...graph.applyLegacyMigrationCopy(id, copy.project_id, {
        source_revision: preview.source_revision,
        preview_token: preview.preview_token,
        confirmed: true,
        material_id_map: materialIdMap,
      }),
      copied_workflows: copiedWorkflows.copied,
      copied_workflow_revisions: copiedWorkflows.revisions,
      copied_materials: materialIds.size,
    });
  });
  app.post("/projects/:id/graph/migration/rollback", async (req) => {
    const { id } = req.params as { id: string };
    const body = coerce(LegacyGraphMigrationRollbackInput, parseBody(req.body));
    if (!Number.isInteger(body.base_revision)) throw new PlatformError("VALIDATION_FAILED", "缺少回退时的图修订", "提供当前副本修订。", 400);
    return responseContract(LegacyGraphMigrationRollbackResponse, graph.rollbackMigrationClone(id, body));
  });
}
