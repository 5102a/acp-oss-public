import { readLayoutView, saveLayoutView, projectLayout } from "./workflows/canvas-layout-view.ts";
import { layoutCanvasNodes } from "@acp/sdk/canvas-layout";
import { workflowLayoutNodes, canvasPositions, type PositionedView } from "@acp/sdk/canvas-layout-documents";
import { createHash, randomUUID } from "node:crypto";
import {
  PlatformError,
  type GraphPatch,
  type CanvasViewWriteInput,
  type ProjectGraph,
  type GraphValidationResult,
  type ExecutionSnapshot,
  type ImpactAnalysis,
  previewLegacyCanonicalGraph,
  type LegacyProjectionOptions,
} from "@acp/contract";
import { applyPatch, validateGraph, compileGraph, analyzeImpact, type CompileOptions } from "@acp/sdk";
import { Store } from "./db.ts";
import { assertProjectWritable } from "./projects/write-guard.ts";
import { CANVAS_WORKFLOW_ID } from "./workflows/canvas-workflow-service.ts";
import { previewLegacyMigration, type LegacyMigrationPreview } from "./legacy-migration.ts";

/**
 * Runtime-side ProjectGraph service. Owns persistence of graph revisions,
 * patch audit, canvas documents, and compiled ExecutionSnapshots. All graph
 * logic itself lives in the pure @acp/sdk kernel; this class only loads/saves.
 *
 * A compiled ExecutionSnapshot is immutable: once stored, later graph revisions
 * never mutate it. Re-compiling the SAME revision returns the SAME snapshot
 * (deterministic content hash).
 */
export class GraphService {
  constructor(private readonly store: Store) {}

  /** Transitional composition hook for older buildServer callers that omit WorkflowService. */
  getStore(): Store {
    return this.store;
  }

  /** Read-only canonical migration preview; the token binds graph state and explicit backend mapping. */
  previewCanonicalMigration(projectId: string, backendLocations: LegacyProjectionOptions["backend_locations"] = {}) {
    const graph = this.getGraph(projectId);
    const mapping = backendLocations ?? {};
    const preview = previewLegacyCanonicalGraph(graph, { backend_locations: mapping });
    const previewToken = createHash("sha256").update(JSON.stringify({ graph, mapping })).digest("hex");
    const materialIds = [...new Set(JSON.stringify({ nodes: graph.nodes, canvas: graph.canvas }).match(/\bmatv2_[0-9a-f-]{36}\b/g) ?? [])].sort();
    return {
      source_revision: graph.revision,
      preview_token: previewToken,
      ready_for_copy: graph.nodes.length > 0 && preview.ready_for_copy,
      node_count: graph.nodes.length,
      port_updates: preview.port_updates,
      blocking_issues: preview.blocking_issues,
      material_ids: materialIds,
    };
  }

  /** Applies canonical config only to an empty project copy; revision 1 preserves the exact old graph. */
  applyCanonicalMigrationCopy(sourceProjectId: string, copyProjectId: string, request: {
    source_revision: number;
    preview_token: string;
    confirmed: boolean;
    backend_locations: LegacyProjectionOptions["backend_locations"];
    material_id_map?: Record<string, string>;
  }): { source_project_id: string; copy_project_id: string; legacy_revision: number; converted_revision: number; converted_count: number; port_update_count: number } {
    if (request.confirmed !== true) throw new PlatformError("VALIDATION_FAILED", "须先确认新格式迁移预览", "审阅端口变化并确认创建项目副本。", 400);
    if (sourceProjectId === copyProjectId) throw new PlatformError("GRAPH_INVALID", "迁移目标不能是源项目", "新建独立项目副本。", 400);
    if (!this.store.getProject(copyProjectId)) throw new PlatformError("TASK_NOT_FOUND", "迁移目标项目不存在", "先创建空白项目副本。", 404);
    const source = this.getGraph(sourceProjectId);
    const currentPreview = this.previewCanonicalMigration(sourceProjectId, request.backend_locations);
    if (source.revision !== request.source_revision || currentPreview.preview_token !== request.preview_token) {
      throw new PlatformError("GRAPH_CONFLICT", "源图在预览后发生变化", "重新预览最新图和后端映射。", 409);
    }
    if (!currentPreview.ready_for_copy) throw new PlatformError("GRAPH_INVALID", "旧图仍有阻塞的新格式迁移差异", "处理未知字段、端口连接和后端映射后重试。", 422);
    if (this.getGraph(copyProjectId).revision !== 0) throw new PlatformError("GRAPH_CONFLICT", "目标副本已有图修订", "使用空白项目副本。", 409);
    const materialIdMap = request.material_id_map ?? {};
    for (const sourceId of currentPreview.material_ids) {
      const sourceMaterial = this.store.getMaterialV2(sourceId);
      const targetId = materialIdMap[sourceId];
      const targetMaterial = targetId ? this.store.getMaterialV2(targetId) : undefined;
      if (sourceMaterial?.project_id !== sourceProjectId || targetMaterial?.project_id !== copyProjectId) {
        throw new PlatformError("GRAPH_INVALID", `素材 ${sourceId} 未映射到目标项目`, "先将源素材克隆为目标项目持有的素材。", 422);
      }
    }
    const plan = previewLegacyCanonicalGraph(source, { backend_locations: request.backend_locations ?? {} });
    const remap = <T>(value: T): T => JSON.parse(JSON.stringify(value, (_key, entry: unknown) => typeof entry === "string" ? (materialIdMap[entry] ?? entry) : entry)) as T;
    const baseline = this.applyGraphPatch(copyProjectId, { base_revision: 0, note: `旧图副本基线：${sourceProjectId} r${source.revision}`, ops: [
      ...remap(source.nodes).map((node) => ({ op: "add_node" as const, node })),
      ...remap(source.edges).map((edge) => ({ op: "add_edge" as const, edge })),
      ...remap(source.context_links ?? []).map((link) => ({ op: "add_context_link" as const, link })),
    ] });
    const configOps = plan.nodes.flatMap((node) => {
      const canonical = node.canonical_node!;
      const sourceNode = node.source_node;
      const materialParam = sourceNode.kind === "material" && !sourceNode.material_id && typeof sourceNode.params.material_id === "string" && sourceNode.params.material_id !== "mat_pending"
        ? [{ op: "set_material" as const, node_id: sourceNode.id, material_id: remap(sourceNode.params.material_id) }] : [];
      return [...materialParam, { op: "set_node_config" as const, node_id: sourceNode.id, type_id: canonical.type_id, config_version: 1 as const, config: remap(canonical.config) }];
    });
    const converted = this.applyGraphPatch(copyProjectId, { base_revision: baseline.revision, note: `新格式节点配置副本：${sourceProjectId} r${source.revision}`, ops: configOps });
    if (source.canvas) this.store.upsertCanvasDocument(copyProjectId, 0, JSON.stringify(remap(source.canvas)), new Date().toISOString());
    this.store.db.prepare("INSERT INTO graph_migration_clones VALUES (?,?,?,?,?,?,?)")
      .run(copyProjectId, sourceProjectId, source.revision, baseline.revision, converted.revision, null, new Date().toISOString());
    return { source_project_id: sourceProjectId, copy_project_id: copyProjectId, legacy_revision: baseline.revision, converted_revision: converted.revision, converted_count: plan.nodes.length, port_update_count: plan.port_updates.length };
  }

  previewLegacyMigration(projectId: string): LegacyMigrationPreview & { preview_token: string } {
    const graph = this.getGraph(projectId);
    const preview = previewLegacyMigration(graph);
    const previewToken = createHash("sha256").update(JSON.stringify({ projectId, revision: graph.revision, nodes: preview.nodes, edges: preview.edges, context_links: preview.context_links })).digest("hex");
    return { ...preview, preview_token: previewToken };
  }

  applyLegacyMigrationCopy(sourceProjectId: string, copyProjectId: string, request: { source_revision: number; preview_token: string; confirmed: boolean; material_id_map?: Record<string, string> }): { source_project_id: string; copy_project_id: string; legacy_revision: number; converted_revision: number; converted_count: number; compatibility_count: number } {
    if (request.confirmed !== true) throw new PlatformError("VALIDATION_FAILED", "须先确认迁移预览", "审阅转换列表并确认创建项目副本。", 400);
    const source = this.getGraph(sourceProjectId);
    const preview = this.previewLegacyMigration(sourceProjectId);
    if (source.revision !== request.source_revision || preview.preview_token !== request.preview_token) throw new PlatformError("GRAPH_CONFLICT", "旧图在预览后发生变化", "重新预览最新图修订。", 409);
    if (source.nodes.length === 0) throw new PlatformError("GRAPH_INVALID", "旧画布没有可迁移节点", "选择包含旧节点的项目。", 422);
    if (this.getGraph(copyProjectId).revision !== 0) throw new PlatformError("GRAPH_CONFLICT", "目标副本已有图修订", "使用空白项目副本。", 409);
    const materialIds = request.material_id_map ?? {};
    const remapMaterials = <T>(value: T): T => JSON.parse(JSON.stringify(value, (_key, entry: unknown) => typeof entry === "string" ? (materialIds[entry] ?? entry) : entry)) as T;
    const original = this.applyGraphPatch(copyProjectId, { base_revision: 0, note: `旧图副本基线：${sourceProjectId} r${source.revision}`, ops: [...remapMaterials(source.nodes).map((node) => ({ op: "add_node" as const, node })), ...remapMaterials(source.edges).map((edge) => ({ op: "add_edge" as const, edge })), ...remapMaterials(source.context_links ?? []).map((link) => ({ op: "add_context_link" as const, link }))] });
    const transformed = this.applyGraphPatch(copyProjectId, { base_revision: original.revision, note: `确认 V2 迁移：${sourceProjectId} r${source.revision}`, ops: [...original.edges.map((edge) => ({ op: "remove_edge" as const, edge_id: edge.id })), ...(original.context_links ?? []).map((link) => ({ op: "remove_context_link" as const, link_id: link.id })), ...original.nodes.map((node) => ({ op: "remove_node" as const, node_id: node.id })), ...remapMaterials(preview.nodes).map((node) => ({ op: "add_node" as const, node })), ...remapMaterials(preview.edges).map((edge) => ({ op: "add_edge" as const, edge })), ...remapMaterials(preview.context_links ?? []).map((link) => ({ op: "add_context_link" as const, link }))] });
    const positions = source.canvas?.positions ?? {};
    if (Object.keys(positions).length) this.saveCanvasPositions(copyProjectId, positions);
    this.store.db.prepare(`INSERT INTO graph_migration_clones VALUES (?,?,?,?,?,?,?)`).run(copyProjectId, sourceProjectId, source.revision, original.revision, transformed.revision, null, new Date().toISOString());
    return { source_project_id: sourceProjectId, copy_project_id: copyProjectId, legacy_revision: original.revision, converted_revision: transformed.revision, converted_count: preview.counts.converted, compatibility_count: preview.counts.compatibility };
  }

  rollbackMigrationClone(copyProjectId: string, request: { base_revision: number; confirmed: boolean }): { copy_project_id: string; source_project_id: string; restored_revision: number; legacy_node_count: number } {
    if (request.confirmed !== true) throw new PlatformError("VALIDATION_FAILED", "须确认回退迁移副本", "检查当前项目副本后确认。", 400);
    const row = this.store.db.prepare(`SELECT source_project_id, legacy_revision, converted_revision, rolled_back_revision FROM graph_migration_clones WHERE copy_project_id=?`).get(copyProjectId) as { source_project_id: string; legacy_revision: number; converted_revision: number; rolled_back_revision: number | null } | undefined;
    if (!row) throw new PlatformError("GRAPH_NOT_FOUND", "此项目不是迁移副本", "仅对由迁移操作创建的副本执行回退。", 404);
    const current = this.getGraph(copyProjectId);
    if (current.revision !== request.base_revision || current.revision !== row.converted_revision || row.rolled_back_revision != null) throw new PlatformError("GRAPH_CONFLICT", "迁移副本已被修改或回退", "保留当前副本，另建新副本或先导出修改。", 409);
    const legacyRow = this.store.getGraphRevision(copyProjectId, row.legacy_revision);
    if (!legacyRow) throw new PlatformError("GRAPH_NOT_FOUND", "旧图副本修订不可读", "保留源项目并检查修订记录。", 404);
    const legacy = JSON.parse(legacyRow.graph_json) as ProjectGraph;
    const restored = this.applyGraphPatch(copyProjectId, { base_revision: current.revision, note: `回退 V2 迁移到旧图 r${row.legacy_revision}`, ops: [...current.edges.map((edge) => ({ op: "remove_edge" as const, edge_id: edge.id })), ...(current.context_links ?? []).map((link) => ({ op: "remove_context_link" as const, link_id: link.id })), ...current.nodes.map((node) => ({ op: "remove_node" as const, node_id: node.id })), ...legacy.nodes.map((node) => ({ op: "add_node" as const, node })), ...legacy.edges.map((edge) => ({ op: "add_edge" as const, edge })), ...(legacy.context_links ?? []).map((link) => ({ op: "add_context_link" as const, link }))] });
    this.store.db.prepare(`UPDATE graph_migration_clones SET rolled_back_revision=? WHERE copy_project_id=?`).run(restored.revision, copyProjectId);
    return { copy_project_id: copyProjectId, source_project_id: row.source_project_id, restored_revision: restored.revision, legacy_node_count: legacy.nodes.length };
  }

  migrationCloneStatus(projectId: string): { source_project_id: string; source_revision: number; legacy_revision: number; converted_revision: number; rolled_back_revision: number | null } | null {
    const row = this.store.db.prepare(`SELECT source_project_id,source_revision,legacy_revision,converted_revision,rolled_back_revision FROM graph_migration_clones WHERE copy_project_id=?`).get(projectId) as { source_project_id: string; source_revision: number; legacy_revision: number; converted_revision: number; rolled_back_revision: number | null } | undefined;
    return row ?? null;
  }

  private emptyGraph(projectId: string): ProjectGraph {
    return { project_id: projectId, revision: 0, nodes: [], edges: [], context_links: [] };
  }

  getGraph(projectId: string, options: { withCanvas?: boolean } = {}): ProjectGraph {
    const ptr = this.store.getGraphPointer(projectId);
    if (!ptr) return this.emptyGraph(projectId);
    const row = this.store.getGraphRevision(projectId, ptr.current_revision);
    if (!row) return this.emptyGraph(projectId);
    const graph = JSON.parse(row.graph_json) as ProjectGraph;
    graph.context_links ??= [];
    if (options.withCanvas === false) return graph;

    try {
      const existing = this.store.db
        .prepare(`SELECT canvas_json FROM canvas_documents WHERE project_id=?`)
        .get(projectId) as { canvas_json: string } | undefined;
      if (existing?.canvas_json) {
        const doc = JSON.parse(existing.canvas_json) as {
          positions?: Record<string, { x: number; y: number }>;
          collapsed?: string[];
          workflow?: unknown;
        };
        if (doc && typeof doc === "object") {
          const mergedPositions = {
            ...(graph.canvas?.positions ?? {}),
            ...(doc.positions ?? {}),
          };
          const workflowMigrated = Boolean(this.store.getWorkflowDocument(projectId, CANVAS_WORKFLOW_ID));
          graph.canvas = {
            ...doc,
            collapsed: doc.collapsed ?? graph.canvas?.collapsed ?? [],
            workflow: workflowMigrated ? undefined : doc.workflow ?? graph.canvas?.workflow,
            positions: mergedPositions,
          };
        }
      }
    } catch {
      // Non-fatal if canvas_documents fails to read or parse
    }

    if (graph.canvas && this.store.getWorkflowDocument(projectId, CANVAS_WORKFLOW_ID)) delete graph.canvas.workflow;

    return graph;
  }

  listRevisions(projectId: string) {
    return this.store.listGraphRevisions(projectId);
  }

  /** Apply a typed patch under optimistic lock. Returns the new revision graph. */
  applyGraphPatch(projectId: string, patch: GraphPatch): ProjectGraph {
    return this.store.transaction(() => {
      assertProjectWritable(this.store, projectId);
      const current = this.getGraph(projectId);
      const next = applyPatch(current, patch); // throws GRAPH_CONFLICT / GRAPH_INVALID on conflict
      const now = new Date().toISOString();
      const summary = patch.note ?? `${patch.ops.length} patch op(s)`;
      const db = this.store.db;
      this.store.insertGraphRevision({
        project_id: projectId,
        revision: next.revision,
        parent_revision: current.revision,
        graph_json: JSON.stringify(next),
        summary,
        created_at: now,
      });
      this.store.upsertGraphPointer(projectId, next.revision, now);
      this.store.insertGraphPatchAudit({
        project_id: projectId,
        revision: next.revision,
        base_revision: patch.base_revision,
        ops_json: JSON.stringify(patch.ops),
        note: patch.note ?? null,
        created_at: now,
      });
      // Legacy graph revisions may contain a view document before a separate
      // canvas_documents row exists. Seed it once; never overwrite live view writes.
      if (next.canvas && !db.prepare("SELECT 1 FROM canvas_documents WHERE project_id=?").get(projectId)) {
        this.store.upsertCanvasDocument(projectId, 0, JSON.stringify(next.canvas), now);
      }
      if (patch.ops.some(op => ["add_node", "remove_node", "add_edge", "remove_edge", "add_context_link", "remove_context_link"].includes(op.op))) {
        const state = readLayoutView(this.store, projectId);
        const view = projectLayout(this.store, projectId, next, state.doc);
        saveLayoutView(this.store, projectId, view, state.revision);
        next.canvas = { ...next.canvas, ...view } as ProjectGraph["canvas"];
      }
      return next;
    });
  }

  validateGraphNow(projectId: string, opts: CompileOptions = {}): GraphValidationResult {
    const graph = this.getGraph(projectId);
    return validateGraph(graph, opts);
  }

  private revisionGraph(projectId: string, revision?: number): { target: number; graph: ProjectGraph } {
    const ptr = this.store.getGraphPointer(projectId);
    const target = revision ?? ptr?.current_revision ?? 0;
    const row = this.store.getGraphRevision(projectId, target);
    if (!row) {
      throw new PlatformError("GRAPH_NOT_FOUND", `No graph revision ${target} for project '${projectId}'.`, "Apply a patch first to create a revision.", 404);
    }
    return { target, graph: JSON.parse(row.graph_json) as ProjectGraph };
  }

  /**
   * Recipe check: validate and compile, in memory only, the upstream execution/reference closure of `rootNodeIds`
   * at one revision. Nothing is stored, so a recipe can never leave a partial snapshot that a bible could lock.
   * Roots must include the downstream consumers (assembly/delivery): a root whose only edges lead to excluded
   * nodes is isolated in the subgraph and still fails ISOLATED_NODE; there is no isolated-node exemption.
   * Only a missing root is GRAPH_NODE_NOT_FOUND; an edge or context link whose source is missing stays in the
   * subgraph and is refused by validateGraph as GRAPH_INVALID.
   */
  validateExecutionClosure(projectId: string, revision: number, rootNodeIds: string[]): { graph_revision: number; node_ids: string[] } {
    const { target, graph } = this.revisionGraph(projectId, revision);
    const included = new Set(rootNodeIds), present = new Set(graph.nodes.map(node => node.id));
    if (!included.size) throw new PlatformError("GRAPH_INVALID", "Execution roots cannot be empty.", "Provide the recipe's execution nodes.", 400);
    for (const id of included) {
      if (!present.has(id)) throw new PlatformError("GRAPH_NODE_NOT_FOUND", `Execution node '${id}' does not exist.`, "Restore the recipe's upstream nodes.", 404);
    }
    for (const id of included) {
      for (const edge of graph.edges) if (edge.to_node === id) included.add(edge.from_node);
      for (const link of graph.context_links ?? []) if (link.to_node === id) included.add(link.from_node);
    }
    const snapshot = compileGraph({ ...graph, nodes: graph.nodes.filter(node => included.has(node.id)), edges: graph.edges.filter(edge => included.has(edge.to_node)),
      context_links: (graph.context_links ?? []).filter(link => included.has(link.to_node)) }, {});
    return { graph_revision: target, node_ids: snapshot.nodes.map(node => node.node_id) };
  }

  /** Compile a (locked) revision into an immutable snapshot. Default: current. */
  compileGraph(projectId: string, revision?: number): ExecutionSnapshot {
    assertProjectWritable(this.store, projectId);
    const { target, graph } = this.revisionGraph(projectId, revision);
    const snapshot = compileGraph(graph, {});
    this.store.insertSnapshot({
      snapshot_id: snapshot.snapshot_id,
      project_id: projectId,
      graph_revision: target,
      snapshot_json: JSON.stringify(snapshot),
      content_hash: snapshot.content_hash,
      created_at: snapshot.created_at,
    });
    return snapshot;
  }

  inspectSnapshot(snapshotId: string): ExecutionSnapshot {
    const row = this.store.getSnapshot(snapshotId);
    if (!row) {
      throw new PlatformError("GRAPH_NOT_FOUND", `Snapshot '${snapshotId}' not found.`, "Compile a graph revision first.", 404);
    }
    return JSON.parse(row.snapshot_json) as ExecutionSnapshot;
  }

  impact(projectId: string, changedNodeIds: string[]): ImpactAnalysis {
    const graph = this.getGraph(projectId);
    return analyzeImpact(graph, changedNodeIds);
  }

  analyzeImpact(projectId: string, changedNodeIds: string[]): ImpactAnalysis {
    return this.impact(projectId, changedNodeIds);
  }
  /** G04 - persist drag positions without bumping the executable graph revision. */
  saveCanvasPositions(projectId: string, positions: NonNullable<CanvasViewWriteInput["positions"]>, expectedViewRevision?: number): { revision: number; view_revision: number; saved: number } {
    const result = this.writeCanvasView(projectId, { positions, expected_view_revision: expectedViewRevision });
    return { revision: result.revision, view_revision: result.view_revision, saved: Object.keys(positions).length };
  }

  getCanvasDoc(projectId: string): { revision: number; view_revision: number; doc: Record<string, unknown> } {
    const ptr = this.store.getGraphPointer(projectId);
    const revision = ptr?.current_revision ?? 0;
    const existing = this.store.db
      .prepare(`SELECT revision, canvas_json FROM canvas_documents WHERE project_id=?`)
      .get(projectId) as { revision: number; canvas_json: string } | undefined;
    const doc = existing ? (JSON.parse(existing.canvas_json) as Record<string, unknown>) : {};
    if (this.store.getWorkflowDocument(projectId, CANVAS_WORKFLOW_ID)) delete doc.workflow;
    return { revision, view_revision: existing?.revision ?? 0, doc };
  }

  private writeCanvasView(projectId: string, payload: CanvasViewWriteInput): { revision: number; view_revision: number } {
    return this.store.transaction(() => {
      assertProjectWritable(this.store, projectId);
      const revision = this.store.getGraphPointer(projectId)?.current_revision ?? 0;
      const existing = this.store.db
        .prepare(`SELECT revision, canvas_json FROM canvas_documents WHERE project_id=?`)
        .get(projectId) as { revision: number; canvas_json: string } | undefined;
      const currentViewRevision = existing?.revision ?? 0;
      if (payload.workflow !== undefined && this.store.getWorkflowDocument(projectId, CANVAS_WORKFLOW_ID)) {
        throw new PlatformError("GRAPH_CONFLICT", "画布工作流已迁入独立文档", "使用画布工作流接口保存工作流内容。", 409);
      }
      if (payload.expected_view_revision !== undefined && payload.expected_view_revision !== currentViewRevision) {
        throw new PlatformError("GRAPH_CONFLICT", `画布视图修订冲突：当前为 ${currentViewRevision}`, "刷新画布视图后重新应用本次改动。", 409);
      }
      const doc = existing ? (JSON.parse(existing.canvas_json) as Record<string, unknown>) : {};
      if (payload.positions !== undefined) {
        const existingPositions = { ...((doc.positions as NonNullable<CanvasViewWriteInput["positions"]> | undefined) ?? {}) };
        for (const [nodeId, entry] of Object.entries(payload.positions)) existingPositions[nodeId] = { ...(existingPositions[nodeId] ?? {}), ...entry };
        doc.positions = existingPositions;
      }
      if (payload.edge_style !== undefined) doc.edge_style = payload.edge_style;
      if (payload.avoid_nodes !== undefined) doc.avoid_nodes = payload.avoid_nodes;
      if (payload.layout_mode !== undefined) {
        doc.layout_mode = payload.layout_mode;
        if (payload.positions === undefined) Object.assign(doc, projectLayout(this.store, projectId, this.getGraph(projectId), doc, true));
      }
      if (payload.positions !== undefined || payload.layout_mode !== undefined) doc.layout_auto = false;
      if (payload.workflow_views !== undefined) {
        const views = { ...(doc.workflow_views as Record<string, unknown> | undefined) };
        for (const [id, view] of Object.entries(payload.workflow_views)) {
          const workflow = this.store.getWorkflowDocument(projectId, id);
          if (!workflow || id === CANVAS_WORKFLOW_ID) throw new PlatformError("GRAPH_NOT_FOUND", "内部工作流不存在", "重新打开现有工作流。", 404);
          const previous = (doc.workflow_views as Record<string, PositionedView> | undefined)?.[id];
          const parsed = workflowLayoutNodes(JSON.parse(workflow.doc_json), previous?.positions);
          views[id] = { ...previous, ...view, positions: view.positions ?? (view.layout_mode === undefined && previous?.positions ? previous.positions : canvasPositions(layoutCanvasNodes(parsed.nodes, parsed.edges, view.layout_mode ?? previous?.layout_mode))) };
        }
        doc.workflow_views = views;
      }
      if (payload.collapsed !== undefined) doc.collapsed = payload.collapsed;
      if (payload.workflow !== undefined) {
        doc.workflow = payload.workflow;
        Object.assign(doc, projectLayout(this.store, projectId, this.getGraph(projectId), doc));
      }
      const viewRevision = currentViewRevision + 1;
      this.store.upsertCanvasDocument(projectId, viewRevision, JSON.stringify(doc), new Date().toISOString());
      return { revision, view_revision: viewRevision };
    });
  }

  saveCanvasDoc(projectId: string, payload: CanvasViewWriteInput): { revision: number; view_revision: number; saved: boolean } {
    return { ...this.writeCanvasView(projectId, payload), saved: true };
  }
}

export interface LockableSnapshotStore {
  getSnapshot(snapshotId: string): { project_id: string; graph_revision: number; snapshot_json: string } | undefined;
  getGraphRevision(projectId: string, revision: number): { graph_json: string } | undefined;
}

/**
 * Shared bible-lock boundary: why `snapshotId` cannot stand for the whole project graph at `revision`, or null.
 * Snapshots carry no partial marker and older recipe builds stored closure-only snapshots, so completeness is
 * judged from the stored revision itself: the snapshot must hold exactly that revision's nodes, each with the
 * revision's upstream edges as depends_on, and exactly its context links. Historical rows are only read.
 */
export function lockableSnapshotGap(store: LockableSnapshotStore, snapshotId: string, projectId: string, revision: number): string | null {
  const row = store.getSnapshot(snapshotId);
  if (!row) return `snapshot '${snapshotId}' not found`;
  if (row.project_id !== projectId || row.graph_revision !== revision) return `snapshot '${snapshotId}' does not belong to project '${projectId}' revision ${revision}`;
  const source = store.getGraphRevision(projectId, revision);
  if (!source) return `graph revision ${revision} of project '${projectId}' is missing, so snapshot '${snapshotId}' cannot be shown to cover it`;
  let snapshot: Partial<ExecutionSnapshot>, graph: ProjectGraph;
  try { snapshot = JSON.parse(row.snapshot_json); graph = JSON.parse(source.graph_json); }
  catch { return `snapshot '${snapshotId}' or its graph revision is not readable JSON`; }
  const compiled = new Map<string, string[]>();
  for (const node of Array.isArray(snapshot.nodes) ? snapshot.nodes : []) {
    if (compiled.has(node.node_id)) return `snapshot '${snapshotId}' repeats node '${node.node_id}'`;
    compiled.set(node.node_id, Array.isArray(node.depends_on) ? node.depends_on : []);
  }
  const missing = graph.nodes.filter(node => !compiled.has(node.id)).map(node => node.id);
  if (missing.length) return `snapshot '${snapshotId}' is a partial execution closure: it lacks ${missing.length} of ${graph.nodes.length} revision ${revision} nodes (${missing.slice(0, 8).join(", ")}${missing.length > 8 ? ", ..." : ""})`;
  if (compiled.size !== graph.nodes.length) return `snapshot '${snapshotId}' holds nodes that revision ${revision} does not have`;
  for (const node of graph.nodes) {
    const expected = [...new Set(graph.edges.filter(edge => edge.to_node === node.id).map(edge => edge.from_node))].sort();
    if (JSON.stringify([...compiled.get(node.id)!].sort()) !== JSON.stringify(expected)) return `snapshot '${snapshotId}' node '${node.id}' does not carry revision ${revision}'s upstream edges`;
  }
  const links = (list: { id: string }[] | undefined) => JSON.stringify((list ?? []).map(link => link.id).sort());
  if (links(snapshot.context_links) !== links(graph.context_links)) return `snapshot '${snapshotId}' does not carry revision ${revision}'s context links`;
  return null;
}
