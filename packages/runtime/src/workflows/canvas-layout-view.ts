import { layoutCanvasNodes, type CanvasLayoutMode } from '@acp/sdk/canvas-layout';
import { canvasPositions, graphLayoutNodes, workflowLayoutNodes, initializeCanvasNodes, type PositionedView } from '@acp/sdk/canvas-layout-documents';
import type { ProjectGraph } from '@acp/contract';
import type { Store } from '../db.ts';
export const CANVAS_WORKFLOW_ID = "__canvas_workspace__";

type ViewDoc = PositionedView & { layout_auto?: boolean; workflow_views?: Record<string, PositionedView>; workflow?: Record<string, unknown>; [key: string]: unknown };
export function readLayoutView(store: Store, projectId: string): { revision: number; doc: ViewDoc } {
  const row = store.db.prepare('SELECT revision, canvas_json FROM canvas_documents WHERE project_id=?').get(projectId) as { revision: number; canvas_json: string } | undefined;
  return { revision: row?.revision ?? 0, doc: row ? JSON.parse(row.canvas_json) : {} };
}
export function saveLayoutView(store: Store, projectId: string, doc: ViewDoc, revision: number): void {
  const current = store.db.prepare("SELECT canvas_json FROM canvas_documents WHERE project_id=?").get(projectId) as { canvas_json: string } | undefined;
  if (current?.canvas_json === JSON.stringify(doc)) return;
  store.upsertCanvasDocument(projectId, current ? revision + 1 : 0, JSON.stringify(doc), new Date().toISOString());
}
export function projectLayout(store: Store, projectId: string, graph: ProjectGraph, doc: ViewDoc, force = false): ViewDoc {
  const acp = graphLayoutNodes(graph, doc.positions), workflow = store.getWorkflowDocument(projectId, CANVAS_WORKFLOW_ID);
  const comfy = workflowLayoutNodes(workflow ? JSON.parse(workflow.doc_json) : doc.workflow ?? {}, doc.positions);
  const nodes = [...acp.nodes, ...comfy.nodes], edges = [...acp.edges, ...comfy.edges];
  const automatic = doc.layout_auto ?? !Object.keys(doc.positions ?? {}).length;
  const placed = force ? layoutCanvasNodes(nodes, edges, doc.layout_mode) : initializeCanvasNodes(nodes, edges, doc, automatic);
  return { ...doc, layout_mode: doc.layout_mode ?? 'balanced', layout_auto: force ? false : automatic, positions: { ...doc.positions, ...canvasPositions(placed) } };
}

/** View coordinates live outside pinned workflow documents and their execution digests. */
export function initializeWorkflowView(store: Store, projectId: string, workflowId: string, doc: Record<string, unknown>, previous?: Record<string, unknown>): void {
  const state = readLayoutView(store, projectId);
  if (workflowId === CANVAS_WORKFLOW_ID) {
    const ptr = store.getGraphPointer(projectId), row = ptr && store.getGraphRevision(projectId, ptr.current_revision);
    const graph = row ? JSON.parse(row.graph_json) as ProjectGraph : { nodes: [], edges: [], context_links: [] } as unknown as ProjectGraph;
    saveLayoutView(store, projectId, projectLayout(store, projectId, graph, state.doc), state.revision);
    return;
  }
  const view = state.doc.workflow_views?.[workflowId] ?? { layout_mode: 'balanced' as CanvasLayoutMode };
  const parsed = workflowLayoutNodes(doc, view.positions);
  if (previous && view.positions) {
    const before = new Map(workflowLayoutNodes(previous).nodes.map(n => [n.id, n]));
    const after = new Map(workflowLayoutNodes(doc).nodes.map(n => [n.id, n]));
    for (const n of parsed.nodes) {
      const old = before.get(n.id), next = after.get(n.id)!;
      if (old && (JSON.stringify(old.position) !== JSON.stringify(next.position) || JSON.stringify(old.style) !== JSON.stringify(next.style))) { n.position = next.position; n.style = next.style; }
    }
  }
  const positions = canvasPositions(initializeCanvasNodes(parsed.nodes, parsed.edges, view));
  saveLayoutView(store, projectId, { ...state.doc, workflow_views: { ...state.doc.workflow_views, [workflowId]: { ...view, layout_mode: view.layout_mode ?? 'balanced', positions } } }, state.revision);
}
