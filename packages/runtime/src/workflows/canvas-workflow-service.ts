import { initializeWorkflowView, CANVAS_WORKFLOW_ID } from "./canvas-layout-view.ts";
import { PlatformError, type CanvasWorkflowReadResult, type CanvasWorkflowWriteInput, type CanvasWorkflowSaveResult } from "@acp/contract";
import { Store, type WorkflowDocumentRow } from "../db.ts";
import { assertProjectWritable } from "../projects/write-guard.ts";

/** Internal workflow-document identity for the ComfyUI nodes left directly on a project's canvas. */
export { CANVAS_WORKFLOW_ID } from "./canvas-layout-view.ts";
const EMPTY_WORKFLOW = { nodes: [], links: [] };
const EMPTY_IO = JSON.stringify({ inputs: [], outputs: [] });

function objectDoc(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export class CanvasWorkflowService {
  constructor(private readonly store: Store) {}

  private requireProject(projectId: string): void {
    if (!this.store.getProject(projectId)) throw new PlatformError("TASK_NOT_FOUND", `Project '${projectId}' not found`, "选择存在的项目。", 404);
  }

  private legacyDoc(projectId: string): Record<string, unknown> | null {
    const row = this.store.db.prepare("SELECT canvas_json FROM canvas_documents WHERE project_id=?")
      .get(projectId) as { canvas_json: string } | undefined;
    if (!row) return null;
    const canvas = objectDoc(JSON.parse(row.canvas_json));
    return objectDoc(canvas?.workflow);
  }

  private archive(row: WorkflowDocumentRow): void {
    this.store.db.prepare(`INSERT OR IGNORE INTO workflow_document_revisions
      (project_id,workflow_id,revision,name,doc_json,io_schema_json,updated_at)
      VALUES (?,?,?,?,?,?,?)`).run(row.project_id, row.workflow_id, row.revision, row.name, row.doc_json, row.io_schema_json, row.updated_at);
  }

  read(projectId: string, revision?: number): CanvasWorkflowReadResult {
    this.requireProject(projectId);
    const row = revision === undefined
      ? this.store.getWorkflowDocument(projectId, CANVAS_WORKFLOW_ID)
      : this.store.db.prepare("SELECT * FROM workflow_document_revisions WHERE project_id=? AND workflow_id=? AND revision=?")
        .get(projectId, CANVAS_WORKFLOW_ID, revision) as WorkflowDocumentRow | undefined;
    if (row) return { revision: row.revision, doc: JSON.parse(row.doc_json) as Record<string, unknown>, source: "document" };
    if (revision !== undefined) throw new PlatformError("GRAPH_NOT_FOUND", `Canvas workflow revision ${revision} not found`, "读取现有的工作流修订。", 404);
    const legacy = this.legacyDoc(projectId);
    return { revision: 0, doc: legacy ?? EMPTY_WORKFLOW, source: legacy ? "legacy" : "empty" };
  }

  save(projectId: string, input: CanvasWorkflowWriteInput): CanvasWorkflowSaveResult {
    return this.store.transaction(() => {
      assertProjectWritable(this.store, projectId);
      const current = this.store.getWorkflowDocument(projectId, CANVAS_WORKFLOW_ID);
      const currentRevision = current?.revision ?? 0;
      if (input.expected_revision !== currentRevision) {
        throw new PlatformError("GRAPH_CONFLICT", `画布工作流修订冲突：当前为 ${currentRevision}`, "重新读取工作流后再应用本次改动。", 409);
      }
      const now = new Date().toISOString();
      if (current) {
        const next = { ...current, revision: current.revision + 1, doc_json: JSON.stringify(input.doc), updated_at: now };
        this.archive(current);
        this.store.updateWorkflowDocument(next);
        this.archive(next);
        initializeWorkflowView(this.store, projectId, CANVAS_WORKFLOW_ID, input.doc);
        return { revision: next.revision, saved: true };
      }
      const legacy = this.legacyDoc(projectId);
      const baseline: WorkflowDocumentRow = {
        project_id: projectId, workflow_id: CANVAS_WORKFLOW_ID, name: "画布工作流",
        revision: 1, doc_json: JSON.stringify(legacy ?? input.doc), io_schema_json: EMPTY_IO, updated_at: now,
      };
      this.store.insertWorkflowDocument(baseline);
      this.archive(baseline);
      if (!legacy) {
        initializeWorkflowView(this.store, projectId, CANVAS_WORKFLOW_ID, input.doc);
        return { revision: 1, saved: true };
      }
      const next = { ...baseline, revision: 2, doc_json: JSON.stringify(input.doc) };
      this.store.updateWorkflowDocument(next);
      this.archive(next);
      initializeWorkflowView(this.store, projectId, CANVAS_WORKFLOW_ID, input.doc);
      return { revision: 2, saved: true };
    });
  }
}
