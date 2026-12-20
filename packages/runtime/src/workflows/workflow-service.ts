import { initializeWorkflowView } from "./canvas-layout-view.ts";
import { randomUUID, createHash } from "node:crypto";
import { CloudWorkflowReadbackInput, CloudWorkflowReadback, PlatformError, type WorkflowIOSchema } from "@acp/contract";
import { RunningHubWorkflowOwnershipRejectedError } from "@acp/adapter-runninghub";
import { defaultRunningHubClient, type RunningHubClientResolver } from "../execution/runninghub-sites.ts";
import { Store, type WorkflowDocumentRow } from "../db.ts";
import { assertProjectWritable } from "../projects/write-guard.ts";
import { CANVAS_WORKFLOW_ID } from "./canvas-workflow-service.ts";
import { nativeHighWorkflowTemplate, nativeHighVerifiedCase } from "@acp/adapter-comfyui";
// The digest the YuE2 cloud bindings pin as library_doc_sha256 (sha256 of the canonical, parsed doc).
import { sha256Hex, sortedKeyJson } from "../execution/json-snapshot.ts";

export const libraryDocSha256 = (doc: Record<string, unknown>): string => sha256Hex(sortedKeyJson(doc));

export interface WorkflowSummary {
  workflow_id: string;
  name: string;
  revision: number;
  node_count: number;
  link_count: number;
  io_schema: WorkflowIOSchema;
  case_images?: unknown[];
  preview_nodes?: string[];
}

export interface WorkflowDetail {
  workflow_id: string;
  name: string;
  revision: number;
  doc: Record<string, unknown>;
  io_schema: WorkflowIOSchema;
  case_images?: unknown[];
  preview_nodes?: string[];
}
export class WorkflowService {
  constructor(private readonly store: Store, private readonly cloudClients: RunningHubClientResolver = defaultRunningHubClient) {}
  async readCloudWorkflow(raw: CloudWorkflowReadbackInput): Promise<CloudWorkflowReadback> {
    const input = CloudWorkflowReadbackInput.parse(raw), client = this.cloudClients(input.region);
    let phase = '所有权检查';
    try {
      client.assertWorkflowOwnership({ workflowId: input.cloud_workflow_id });
      phase = '工作流图读取';
      const prompt = await client.getWorkflowPrompt(input.cloud_workflow_id);
      phase = '节点目录读取';
      const missing = await client.missingWorkflowNodeTypes(prompt);
      return CloudWorkflowReadback.parse({ ...input,
        provider_prompt_sha256: createHash('sha256').update(JSON.stringify(prompt)).digest('hex'),
        node_types: [...new Set(Object.values(prompt).map(node => node.class_type))].sort(), missing_nodes: missing,
        input_fields: Object.entries(prompt).filter(([nodeId]) => /^[0-9]+$/.test(nodeId)).flatMap(([nodeId, node]) => Object.entries(node.inputs).filter(([, value]) => ['string', 'number', 'boolean'].includes(typeof value))
          .map(([field, value]) => ({ node_id: Number(nodeId), class_type: node.class_type, field, type: typeof value as 'string' | 'number' | 'boolean' }))),
        output_nodes: Object.entries(prompt).filter(([nodeId, node]) => /^[0-9]+$/.test(nodeId) && /Save|Preview|Combine/.test(node.class_type)).map(([nodeId, node]) => ({ node_id: Number(nodeId), class_type: node.class_type })),
        observed_at: new Date().toISOString(),
      });
    } catch (error) {
      if (error instanceof RunningHubWorkflowOwnershipRejectedError) throw new PlatformError('GRAPH_CONFLICT', '该站点工作流未通过所有权核验，未读取云端图', '核对当前区域的自有工作流登记。', 409);
      throw new PlatformError('ADAPTER_UNAVAILABLE', `云端图或节点目录无法核验：${phase}失败`, '保留原绑定并检查对应读取步骤；不输出凭据或原始上游错误，不换站或提交生成。', 503);
    }
  }
  /** Shared execution validation reads registered materials and immutable run receipts. */
  getStore(): Store { return this.store; }

  /**
   * Explicit per-project registration. Pending counts have no executable cloud binding. `local` (this machine's ComfyUI, inline route only) registers the same case
   * template with no cloud workflow and no case evidence: its evidence is a succeeded local inline run of the capability graph, not a library constant.
   */
  registerNativeHighRefs(projectId: string, replacementCount: number, region: "cn" | "international" | "local") {
    if (region !== "cn" && region !== "international" && region !== "local") throw new PlatformError("VALIDATION_FAILED", "原生高分编辑必须固定独立区域", "选择cn、international或local，不借用legacy绑定。", 400);
    const template = nativeHighWorkflowTemplate(replacementCount);
    const evidence = region === "local" ? undefined : nativeHighVerifiedCase(replacementCount, region), verified = evidence !== undefined;
    const qualification = { status: region === "local" ? "local-inline" : verified ? "verified-by-case" : "pending-by-case", replacement_count: replacementCount,
      region, qualified_workflow_revision: 1, ...(evidence ? { evidence_task_id: evidence.task_id } : {}),
      template_sha256: createHash("sha256").update(JSON.stringify({ doc: template.doc, io_schema: template.io_schema })).digest("hex"),
      inside_saved_png_max_quantization_difference: verified ? 1 : null, source_full_equivalence: false };
    const created = this.createWorkflow(projectId, { name: `Qwen原生高分局部编辑（${replacementCount}参考/${region}）`,
      doc: { ...template.doc, native_high_qualification: qualification,
        ...(evidence ? { runninghub_workflow_id: evidence.workflow_id } : {}) }, io_schema: template.io_schema });
    return { ...created, region, qualification };
  }

  nativeHighRefsBinding(projectId: string, workflowId: string, revision: number, replacementCount: number, region: "cn" | "international" | "local") {
    if (region !== "cn" && region !== "international" && region !== "local") throw new PlatformError("VALIDATION_FAILED", "原生高分编辑必须固定独立区域", "选择cn、international或local。", 400);
    const workflow = this.getWorkflow(projectId, workflowId, revision);
    const qualification = workflow.doc.native_high_qualification as Record<string, unknown> | undefined;
    const local = region === "local", evidence = local ? undefined : nativeHighVerifiedCase(replacementCount, region);
    if (!local && !evidence) throw new PlatformError("ADAPTER_UNAVAILABLE", "公开快照不内置云端区域编辑工作流或历史任务绑定；请先在自有账号完成资格核验", "保留原节点；使用当前模板与自有工作流资格核验后再准备", 503);
    const expected = nativeHighWorkflowTemplate(replacementCount);
    const actualDoc = { ...workflow.doc }; delete actualDoc.native_high_qualification; delete actualDoc.runninghub_workflow_id;
    const expectedHash = createHash("sha256").update(JSON.stringify({ doc: expected.doc, io_schema: expected.io_schema })).digest("hex");
    const actualHash = createHash("sha256").update(JSON.stringify({ doc: actualDoc, io_schema: workflow.io_schema })).digest("hex");
    // A local library workflow is the bare case template: no cloud workflow id and no case task, only the template and the count it was registered for.
    const bound = local ? qualification?.status === "local-inline" && workflow.doc.runninghub_workflow_id === undefined
      : qualification?.status === "verified-by-case" && evidence !== undefined && qualification.evidence_task_id === evidence.task_id && workflow.doc.runninghub_workflow_id === evidence.workflow_id;
    if (!bound || qualification!.replacement_count !== replacementCount || qualification!.region !== region ||
      revision !== 1 || workflow.revision !== 1 || qualification!.qualified_workflow_revision !== 1 || qualification!.template_sha256 !== expectedHash || actualHash !== expectedHash) {
      throw new PlatformError("ADAPTER_UNAVAILABLE", local ? "本机区域编辑的库工作流与固定模板不一致" : "该区域及参考数量的高分变体尚未通过真实案例", local ? "保留原节点；用当前固定模板重新准备，不改写已冻结请求。" : "先完成该变体的云端验收与固定绑定。", 503);
    }
    return workflow;
  }

  private archive(row: WorkflowDocumentRow): void {
    this.store.db.prepare(`INSERT OR IGNORE INTO workflow_document_revisions
      (project_id,workflow_id,revision,name,doc_json,io_schema_json,updated_at)
      VALUES (?,?,?,?,?,?,?)`).run(row.project_id, row.workflow_id, row.revision, row.name, row.doc_json, row.io_schema_json, row.updated_at);
  }

  /** Copy workflow definitions and their fixed revision history into a migration project. */
  copyWorkflows(sourceProjectId: string, copyProjectId: string): { copied: number; revisions: number } {
    assertProjectWritable(this.store, copyProjectId);
    const current = this.store.listWorkflowDocuments(sourceProjectId);
    const historical = this.store.db.prepare(`SELECT * FROM workflow_document_revisions WHERE project_id=? ORDER BY workflow_id, revision`).all(sourceProjectId) as unknown as WorkflowDocumentRow[];
    this.store.db.exec("BEGIN IMMEDIATE");
    try {
      for (const row of current) this.store.insertWorkflowDocument({ ...row, project_id: copyProjectId });
      for (const row of historical) this.store.db.prepare(`INSERT INTO workflow_document_revisions (project_id,workflow_id,revision,name,doc_json,io_schema_json,updated_at) VALUES (?,?,?,?,?,?,?)`).run(copyProjectId, row.workflow_id, row.revision, row.name, row.doc_json, row.io_schema_json, row.updated_at);
      for (const row of current) initializeWorkflowView(this.store, copyProjectId, row.workflow_id, JSON.parse(row.doc_json));
      this.store.db.exec("COMMIT");
    } catch (error) { this.store.db.exec("ROLLBACK"); throw error; }
    return { copied: current.length, revisions: historical.length };
  }

  /** Free, read-only: every project that holds `workflowId` at `revision`, with the digest of that revision's doc. */
  findLibrarySources(workflowId: string, revision: number): { workflow_id: string; revision: number; sources: Array<{ project_id: string; project_status: string; doc_sha256: string }> } {
    if (workflowId === CANVAS_WORKFLOW_ID) return { workflow_id: workflowId, revision, sources: [] };
    const rows = this.store.db.prepare(`SELECT r.project_id AS project_id, p.status AS project_status FROM workflow_document_revisions r
      JOIN projects p ON p.project_id=r.project_id WHERE r.workflow_id=? AND r.revision=? ORDER BY r.project_id`).all(workflowId, revision) as unknown as Array<{ project_id: string; project_status: string }>;
    return { workflow_id: workflowId, revision, sources: rows.map((row) => ({ project_id: row.project_id, project_status: row.project_status, doc_sha256: libraryDocSha256(this.getWorkflow(row.project_id, workflowId, revision).doc) })) };
  }

  /** Copy exactly one pinned workflow revision from another project (the source may be trashed or archived; it is only read).
   * Keeps workflow_id and revision, writes the current document row and the revision row in one transaction and never overwrites. */
  importLibraryWorkflow(targetProjectId: string, input: { source_project_id: string; workflow_id: string; revision: number; expected_doc_sha256: string }):
    { workflow_id: string; revision: number; source_project_id: string; doc_sha256: string; imported: boolean; already_present?: boolean } {
    const { source_project_id: sourceId, workflow_id: workflowId, revision, expected_doc_sha256: expected } = input;
    if (workflowId === CANVAS_WORKFLOW_ID) throw new PlatformError("GRAPH_NOT_FOUND", "Internal canvas workflow is not a library workflow", "使用画布工作流接口。", 404);
    assertProjectWritable(this.store, targetProjectId);
    if (!this.store.getProject(sourceId)) throw new PlatformError("TASK_NOT_FOUND", `Source project '${sourceId}' not found`, "核对来源项目ID。", 404);
    const sourceRow = this.store.db.prepare(`SELECT * FROM workflow_document_revisions WHERE project_id=? AND workflow_id=? AND revision=?`)
      .get(sourceId, workflowId, revision) as WorkflowDocumentRow | undefined;
    if (!sourceRow) throw new PlatformError("GRAPH_NOT_FOUND", `Workflow '${workflowId}' revision ${revision} not found in source project '${sourceId}'`, "核对来源项目、workflow_id与revision。", 404);
    const digest = libraryDocSha256(this.getWorkflow(sourceId, workflowId, revision).doc);
    if (digest !== expected) throw new PlatformError("VALIDATION_FAILED", `来源工作流revision摘要 ${digest} 与固定摘要 ${expected} 不一致`, "不要换用其他revision；找到摘要一致的来源。", 400);
    const result = { workflow_id: workflowId, revision, source_project_id: sourceId, doc_sha256: digest };
    if (sourceId === targetProjectId) return { ...result, imported: false, already_present: true };
    const same = (row: WorkflowDocumentRow) => row.name === sourceRow.name && row.doc_json === sourceRow.doc_json && row.io_schema_json === sourceRow.io_schema_json;
    const conflict = (why: string) => new PlatformError("GRAPH_CONFLICT", `目标项目已有工作流 '${workflowId}'：${why}；不覆盖`, "使用目标项目中已有的工作流，或清理冲突后再导入。", 409);
    return this.store.transaction(() => {
      const current = this.store.getWorkflowDocument(targetProjectId, workflowId);
      const history = this.store.db.prepare(`SELECT * FROM workflow_document_revisions WHERE project_id=? AND workflow_id=? AND revision=?`)
        .get(targetProjectId, workflowId, revision) as WorkflowDocumentRow | undefined;
      if (history && !same(history)) throw conflict(`revision ${revision} 内容不同`);
      if (current && (current.revision !== revision || !same(current))) throw conflict(current.revision !== revision ? `当前为revision ${current.revision}` : "内容不同");
      if (current && history) return { ...result, imported: false, already_present: true };
      const row: WorkflowDocumentRow = { ...sourceRow, project_id: targetProjectId };
      if (!current) this.store.insertWorkflowDocument(row);
      this.archive(row);
      initializeWorkflowView(this.store, targetProjectId, workflowId, JSON.parse(row.doc_json));
      return { ...result, imported: true };
    });
  }

  listWorkflows(projectId: string): { workflows: WorkflowSummary[] } {
    const rows = this.store.listWorkflowDocuments(projectId).filter((row) => row.workflow_id !== CANVAS_WORKFLOW_ID);
    const workflows: WorkflowSummary[] = rows.map((row) => {
      let node_count = 0;
      let link_count = 0;
      let case_images: unknown[] | undefined;
      let preview_nodes: string[] | undefined;
      try {
        const doc = JSON.parse(row.doc_json) as Record<string, unknown>;
        if (Array.isArray(doc.nodes)) node_count = doc.nodes.length;
        if (Array.isArray(doc.links)) link_count = doc.links.length;
        const extra = doc.extra as Record<string, unknown> | undefined;
        const acp = extra?.acp as Record<string, unknown> | undefined;
        if (Array.isArray(acp?.case_images)) case_images = acp.case_images;
        else if (Array.isArray(doc.case_images)) case_images = doc.case_images;
        if (Array.isArray(acp?.preview_nodes)) preview_nodes = acp.preview_nodes as string[];
        else if (Array.isArray(doc.preview_nodes)) preview_nodes = doc.preview_nodes as string[];
      } catch {
        // ignore parse error on count calculation
      }

      let io_schema: WorkflowIOSchema = { inputs: [], outputs: [] };
      try {
        io_schema = JSON.parse(row.io_schema_json) as WorkflowIOSchema;
      } catch {
        // fallback empty schema
      }

      return {
        workflow_id: row.workflow_id,
        name: row.name,
        revision: row.revision,
        node_count,
        link_count,
        io_schema,
        case_images,
        preview_nodes,
      };
    });

    return { workflows };
  }

  createWorkflow(
    projectId: string,
    input: { name: string; doc: Record<string, unknown>; io_schema: WorkflowIOSchema },
  ): { workflow_id: string; name: string; revision: number } {
    assertProjectWritable(this.store, projectId);
    const workflow_id = `wf_${randomUUID()}`;
    const revision = 1;
    const now = new Date().toISOString();

    const row: WorkflowDocumentRow = {
      project_id: projectId,
      workflow_id,
      name: input.name,
      revision,
      doc_json: JSON.stringify(input.doc),
      io_schema_json: JSON.stringify(input.io_schema),
      updated_at: now,
    };

    this.store.transaction(() => {
      this.store.insertWorkflowDocument(row);
      this.archive(row);
      initializeWorkflowView(this.store, projectId, workflow_id, input.doc);
    });
    return { workflow_id, name: input.name, revision };
  }

  getWorkflow(projectId: string, workflowId: string, revision?: number): WorkflowDetail {
    if (workflowId === CANVAS_WORKFLOW_ID) throw new PlatformError("GRAPH_NOT_FOUND", "Internal canvas workflow is not a library workflow", "使用画布工作流接口。", 404);
    const row = revision === undefined
      ? this.store.getWorkflowDocument(projectId, workflowId)
      : this.store.db.prepare(`SELECT * FROM workflow_document_revisions WHERE project_id=? AND workflow_id=? AND revision=?`)
          .get(projectId, workflowId, revision) as WorkflowDocumentRow | undefined;
    if (!row) {
      throw new PlatformError(
        "GRAPH_NOT_FOUND",
        `Workflow '${workflowId}' not found for project '${projectId}'`,
        "Provide an existing workflow_id.",
        404,
      );
    }


    let doc: Record<string, unknown> = {};
    try {
      doc = JSON.parse(row.doc_json);
    } catch {
      doc = {};
    }

    let io_schema: WorkflowIOSchema = { inputs: [], outputs: [] };
    try {
      io_schema = JSON.parse(row.io_schema_json);
    } catch {
      io_schema = { inputs: [], outputs: [] };
    }

    const extra = doc.extra as Record<string, unknown> | undefined;
    const acp = extra?.acp as Record<string, unknown> | undefined;
    const case_images = Array.isArray(acp?.case_images)
      ? acp.case_images
      : Array.isArray(doc.case_images)
      ? doc.case_images
      : undefined;
    const preview_nodes = Array.isArray(acp?.preview_nodes)
      ? (acp.preview_nodes as string[])
      : Array.isArray(doc.preview_nodes)
      ? (doc.preview_nodes as string[])
      : undefined;

    return {
      workflow_id: row.workflow_id,
      name: row.name,
      revision: row.revision,
      doc,
      io_schema,
      case_images,
      preview_nodes,
    };
  }

  updateWorkflow(
    projectId: string,
    workflowId: string,
    patch: { name?: string; doc?: Record<string, unknown>; io_schema?: WorkflowIOSchema; expected_revision?: number },
  ): { revision: number } {
    assertProjectWritable(this.store, projectId);
    if (workflowId === CANVAS_WORKFLOW_ID) throw new PlatformError("GRAPH_NOT_FOUND", "Internal canvas workflow is not a library workflow", "使用画布工作流接口。", 404);
    const existing = this.store.getWorkflowDocument(projectId, workflowId);
    if (!existing) {
      throw new PlatformError(
        "GRAPH_NOT_FOUND",
        `Workflow '${workflowId}' not found for project '${projectId}'`,
        "Provide an existing workflow_id.",
        404,
      );
    }

    const nextRevision = existing.revision + 1;
    const now = new Date().toISOString();

    const nextName = patch.name !== undefined ? patch.name : existing.name;
    const nextDocJson = patch.doc !== undefined ? JSON.stringify(patch.doc) : existing.doc_json;
    const nextIoSchemaJson =
      patch.io_schema !== undefined ? JSON.stringify(patch.io_schema) : existing.io_schema_json;

    const nextRow: WorkflowDocumentRow = {
      project_id: projectId,
      workflow_id: workflowId,
      name: nextName,
      revision: nextRevision,
      doc_json: nextDocJson,
      io_schema_json: nextIoSchemaJson,
      updated_at: now,
    };
    this.store.db.exec("BEGIN IMMEDIATE");
    try {
      if (patch.expected_revision !== undefined && this.store.getWorkflowDocument(projectId, workflowId)?.revision !== patch.expected_revision) {
        throw new PlatformError("GRAPH_CONFLICT", "工作流已被其他窗口修改", "重新打开工作流并核对修改后保存。", 409);
      }
      this.archive(existing);
      this.store.updateWorkflowDocument(nextRow);
      this.archive(nextRow);
      if (patch.doc) initializeWorkflowView(this.store, projectId, workflowId, patch.doc, JSON.parse(existing.doc_json));
      this.store.db.exec("COMMIT");
    } catch (error) { this.store.db.exec("ROLLBACK"); throw error; }

    return { revision: nextRevision };
  }
}
