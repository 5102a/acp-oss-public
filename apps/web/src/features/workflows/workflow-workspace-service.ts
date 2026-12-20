import type { Node } from "@xyflow/react";
import type { WorkflowIOSchema } from "@acp/contract/workflows";
import { api, type ProjectGraphView, type GraphNodeView } from "../../api.ts";
import { classifyCanvasBytes } from "../../canvas-import.ts";
import { parseComfyWorkflow, inferIOSchema, type ComfyWorkflowDoc, type ComfyNodeData } from "./comfy-workflow.ts";
import { canonicalizeNewNode, ioSchemaToPorts } from "../../node-catalog.ts";
import { buildCanonicalConfigEdit } from "../../node-config-write.ts";

export type WorkflowWorkspaceApi = Pick<typeof api, "getGraph" | "patchGraph" | "createWorkflow" | "updateWorkflow" | "saveCanvasPositions">;
export type WorkflowDetail = Awaited<ReturnType<typeof api.getWorkflow>>;
export type WorkflowPosition = { x: number; y: number };
export type WorkflowScope = { id: string | null; generation: number };
export function belongsToWorkflowScope(owner: WorkflowScope, current: WorkflowScope): boolean {
  return owner === current && owner.id === current.id && owner.generation === current.generation;
}

export function prepareWorkflowImport(content: string, filename?: string): { doc: ComfyWorkflowDoc; io: WorkflowIOSchema } {
  const classified = classifyCanvasBytes(filename || "workflow.json", new TextEncoder().encode(content), "application/json");
  if (classified.kind !== "workflow") throw new Error("只能导入有效的工作流 JSON");
  const parsed = parseComfyWorkflow(classified.content);
  return { doc: parsed.doc, io: inferIOSchema(parsed.doc) };
}

/** Backend use case: validate connected ports before creating or replacing a library instance. */
export async function importProjectWorkflow(client: WorkflowWorkspaceApi, input: {
  projectId: string; projectName?: string; content: string; filename?: string; position?: WorkflowPosition; replaceNodeId?: string;
}) {
  const { projectId, replaceNodeId } = input;
  const { doc, io } = prepareWorkflowImport(input.content, input.filename);
  const graph = await client.getGraph(projectId);
  const previous = replaceNodeId ? graph.nodes.find((node) => node.id === replaceNodeId) : undefined;
  if (replaceNodeId && previous?.kind !== "workflow") throw new Error("只能用工作流 JSON 替换工作流节点");
  const ports = ioSchemaToPorts(io);
  const edges = replaceNodeId ? graph.edges.filter((edge) => edge.from_node === replaceNodeId || edge.to_node === replaceNodeId) : [];
  const links = replaceNodeId ? (graph.context_links ?? []).filter((link) => link.from_node === replaceNodeId || link.to_node === replaceNodeId) : [];
  for (const edge of edges) {
    const direction = edge.from_node === replaceNodeId ? "out" : "in";
    const name = direction === "out" ? edge.from_port : edge.to_port;
    const oldPort = previous?.ports.find((port) => port.direction === direction && port.name === name);
    if (!oldPort || !ports.some((port) => port.direction === direction && port.name === name && port.kind === oldPort.kind)) {
      throw new Error(`工作流端口 ${name} 已连接且新 JSON 不兼容；请先断开连线`);
    }
  }
  for (const link of links) if (link.from_node === replaceNodeId && !ports.some((port) => port.direction === "out" && port.name === link.from_port)) {
    throw new Error(`工作流参考输出 ${link.from_port} 已连接且新 JSON 不兼容；请先断开连线`);
  }
  const name = input.filename?.replace(/\.json$/i, "").trim() || (input.projectName ? `${input.projectName}-工作流` : `工作流-${Date.now().toString(36)}`);
  const workflow = await client.createWorkflow(projectId, { name, doc, io_schema: io });
  const nodeId = previous?.id ?? `workflow-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const params = { ...(previous?.params ?? {}), workflow_id: workflow.workflow_id, workflow_revision: workflow.revision,
    io_schema: io, instance_name: workflow.name || name, node_count: doc.nodes.length, link_count: doc.links.length };
  const config = previous ? buildCanonicalConfigEdit(previous, { workflow_id: workflow.workflow_id, workflow_revision: workflow.revision, io_schema: io }) : null;
  const node: GraphNodeView = previous ? { ...previous, params, ports, ...(config ? { config } : {}) } : canonicalizeNewNode({ id: nodeId, kind: "workflow", title: workflow.name || name,
    params: { ...params, backend: "local" }, ports }, "workflow.new") as unknown as GraphNodeView;
  const updated = await client.patchGraph(projectId, { base_revision: graph.revision, note: previous ? `粘贴替换工作流: ${nodeId}` : `导入工作流: ${workflow.name || name}`,
    ops: [...(previous ? [{ op: "remove_node" as const, node_id: nodeId }] : []), { op: "add_node", node },
      ...edges.map((edge) => ({ op: "add_edge" as const, edge })), ...links.map((link) => ({ op: "add_context_link" as const, link }))] });
  const pos = input.position ?? updated.canvas?.positions?.[nodeId] ?? { x: 300, y: 200 };
  const position = { x: Math.round(pos.x), y: Math.round(pos.y) };
  if (!previous && input.position) {
    await client.saveCanvasPositions(projectId, { [nodeId]: position });
    updated.canvas = { ...(updated.canvas ?? {}), positions: { ...(updated.canvas?.positions ?? {}), [nodeId]: position } };
  }
  return { graph: updated, workflow, node, previous, edges, links, position };
}

/** Updates the observed library revision, then reconciles its existing instance interface. */
export async function updateProjectWorkflowInterface(client: WorkflowWorkspaceApi, input: {
  projectId: string; nodeId: string; workflow: WorkflowDetail; doc: ComfyWorkflowDoc; io: WorkflowIOSchema;
}) {
  const { projectId, nodeId, workflow, doc, io } = input;
  const graph = await client.getGraph(projectId);
  const existing = graph.nodes.find((node) => node.id === nodeId);
  if (!existing || existing.kind !== "workflow" || existing.params.workflow_id !== workflow.workflow_id) throw new Error("原工作流节点已变化，请重新打开内部工作流");
  const result = await client.updateWorkflow(projectId, workflow.workflow_id, { doc, io_schema: io, expected_revision: workflow.revision });
  const ports = ioSchemaToPorts(io);
  const config = buildCanonicalConfigEdit(existing, { workflow_revision: result.revision, io_schema: io });
  const node = { ...existing, params: { ...existing.params, workflow_revision: result.revision, io_schema: io }, ports, ...(config ? { config } : {}) };
  const compatible = (direction: "in" | "out", name: string) => ports.some((port) => port.direction === direction && port.name === name &&
    existing.ports.some((old) => old.direction === direction && old.name === name && old.kind === port.kind));
  const edges = graph.edges.filter((edge) => (edge.from_node === nodeId || edge.to_node === nodeId) &&
    (edge.from_node !== nodeId || compatible("out", edge.from_port)) && (edge.to_node !== nodeId || compatible("in", edge.to_port)));
  const links = (graph.context_links ?? []).filter((link) => (link.from_node === nodeId || link.to_node === nodeId) &&
    (link.from_node !== nodeId || compatible("out", link.from_port)));
  const updated = await client.patchGraph(projectId, { base_revision: graph.revision, note: "更新封装接口", ops: [
    { op: "remove_node", node_id: nodeId }, { op: "add_node", node }, ...edges.map((edge) => ({ op: "add_edge" as const, edge })),
    ...links.map((link) => ({ op: "add_context_link" as const, link }))] });
  return { graph: updated, workflow: { ...workflow, revision: result.revision, doc, io_schema: io } };
}

export type WorkflowSavePayload = { doc: ComfyWorkflowDoc; positions: Record<string, WorkflowPosition> };
type SaveEntry = { latest: WorkflowSavePayload | null; timer?: ReturnType<typeof setTimeout>; running?: Promise<void>; error?: unknown };

/** Per-project coalescing keeps delayed writes in their original project and retains failed payloads. */
export class WorkflowDocumentSaveQueue {
  private readonly entries = new Map<string, SaveEntry>();
  constructor(private readonly persist: (projectId: string, value: WorkflowSavePayload) => Promise<void>, private readonly onError: (projectId: string, error: unknown) => void, private readonly delay = 800) {}
  schedule(projectId: string, value: WorkflowSavePayload): void {
    const entry = this.entries.get(projectId) ?? { latest: null };
    entry.latest = structuredClone(value);
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => { entry.timer = undefined; void this.flush(projectId).catch((error) => this.onError(projectId, error)); }, this.delay);
    this.entries.set(projectId, entry);
  }
  hasPending(projectId: string): boolean { return Boolean(this.entries.get(projectId)?.latest); }
  async flush(projectId: string): Promise<void> {
    const entry = this.entries.get(projectId);
    if (!entry) return;
    if (entry.timer) { clearTimeout(entry.timer); entry.timer = undefined; }
    if (entry.running) { await entry.running; if (entry.latest) return this.flush(projectId); return; }
    const operation = (async () => {
      while (entry.latest) {
        const value = entry.latest;
        try { await this.persist(projectId, value); entry.error = undefined; }
        catch (error) { entry.error = error; throw error; }
        if (entry.latest === value) entry.latest = null;
      }
    })();
    entry.running = operation;
    try { await operation; }
    finally {
      if (entry.running === operation) entry.running = undefined;
      if (!entry.latest && entry.timer) { clearTimeout(entry.timer); entry.timer = undefined; }
    }
  }
  async flushAll(): Promise<void> { await Promise.all([...this.entries.keys()].map((id) => this.flush(id))); }
}

export function workflowCanvasSnapshot(nodes: Node<ComfyNodeData>[], graph: ProjectGraphView | null): Node[] {
  return [...nodes, ...(graph?.nodes ?? []).map((node) => ({ id: node.id, type: "comfyNode", position: graph?.canvas?.positions?.[node.id] ?? { x: 0, y: 0 },
    data: { node, kind: node.kind, params: node.params } }))];
}
