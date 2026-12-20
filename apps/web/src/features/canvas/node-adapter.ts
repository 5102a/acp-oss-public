import type { Edge, Node } from "@xyflow/react";
import type { GraphNodeView, ProjectGraphView } from "../../api.ts";

export type CanvasNodePosition = { x: number; y: number; width?: number; height?: number };
export type CanvasNodeCallbacks = {
  onRunNode?: (node: any, options?: { confirm_publish?: boolean; retry_distribution_run_id?: string; retry_platforms?: string[]; randomize_seed?: boolean }) => void | Promise<void>;
  onInspectNode: (id: string) => void;
  onOpenInterior: (id: string) => void;
  onHandleMenu: (id: string, direction: "in" | "out", portName: string, x: number, y: number, dropped?: boolean) => void;
  onRenameNode: (id: string, title: string) => Promise<void>;
  onEditText?: (id: string, text: string, format: "plain" | "markdown") => void | Promise<void>;
  onEditParam?: (id: string, key: string, value: unknown) => void | Promise<void>;
  onStartTextEdit: (id: string) => void;
  onEndTextEdit: (id: string) => void;
  onResizeStart: (id: string, rect: { x: number; y: number; width: number; height: number }) => void;
  onResizeNode: (id: string, rect: { x: number; y: number; width: number; height: number }) => void;
};
export function defaultNodeSize(node: GraphNodeView): { width: number; height: number } {
  if (node.params.type_id === "material.text") return { width: 400, height: 430 };
  if (node.params.type_id === "material.video") return { width: 400, height: 254 };
  return { width: 220, height: 254 };
}
/** Project document + transient interaction state become views; callbacks never enter the persisted graph. */
export function adaptCanvasNodes(graph: ProjectGraphView | null, projectId: string, positions: Readonly<Record<string, CanvasNodePosition>>, selectedIds: readonly string[], states: Readonly<Record<string, { status: string }>>, callbacks: CanvasNodeCallbacks): { nodes: Node[]; missingPositions: Record<string, CanvasNodePosition> } {
  const missingPositions: Record<string, CanvasNodePosition> = {};
  if (!graph) return { nodes: [], missingPositions };
  const byKind: Record<string, number> = {};
  const nodes = graph.nodes.map((node) => {
    byKind[node.kind] = (byKind[node.kind] ?? 0) + 1;
    const stored = graph.canvas?.positions?.[node.id];
    const position = positions[node.id] ?? (stored && Number.isFinite(stored.x) && Number.isFinite(stored.y)
      ? { x: Math.round(stored.x), y: Math.round(stored.y), width: stored.width, height: stored.height }
      : { x: (Object.keys(byKind).length - 1) * 260 + 60, y: byKind[node.kind]! * 140 + 40 });
    if (!positions[node.id]) missingPositions[node.id] = position;
    const defaults = defaultNodeSize(node);
    return { id: node.id, type: "comfyNode", position: { x: position.x, y: position.y },
      style: { width: position.width ?? defaults.width, height: position.height ?? defaults.height }, selected: selectedIds.includes(node.id),
      data: { node, projectId, status: states[node.id]?.status, onRunNode: callbacks.onRunNode,
        connectedInputPorts: graph.edges.filter((edge) => edge.to_node === node.id).map((edge) => edge.to_port),
        connectedOutputPorts: graph.edges.filter((edge) => edge.from_node === node.id).map((edge) => edge.from_port),
        subject_id: node.params.subject_id, material_id: node.material_id || node.params.material_id,
        onInspectNode: callbacks.onInspectNode, onOpenInterior: () => callbacks.onOpenInterior(node.id),
        onHandleMenu: callbacks.onHandleMenu, onRenameNode: callbacks.onRenameNode,
        onEditText: callbacks.onEditText, onEditParam: callbacks.onEditParam,
        onStartTextEdit: () => callbacks.onStartTextEdit(node.id), onEndTextEdit: () => callbacks.onEndTextEdit(node.id),
        onResizeStart: (rect: { x: number; y: number; width: number; height: number }) => callbacks.onResizeStart(node.id, rect),
        onResizeNode: (rect: { x: number; y: number; width: number; height: number }) => callbacks.onResizeNode(node.id, rect) } } satisfies Node;
  });
  return { nodes, missingPositions };
}
export function adaptCanvasEdges(graph: ProjectGraphView | null, selectedIds: readonly string[], states: Readonly<Record<string, { status: string }>>, impact: { invalidated: Set<string>; reusable: Set<string> } | null): Edge[] {
  if (!graph) return [];
  return [
    ...graph.edges.map((edge) => ({ id: edge.id, source: edge.from_node, target: edge.to_node, sourceHandle: edge.from_port || "out", targetHandle: edge.to_port || "in",
      type: "acpRoute", selected: selectedIds.includes(edge.id), animated: Boolean(impact?.invalidated.has(edge.to_node) || states[edge.to_node]?.status === "running"),
      style: { stroke: impact?.invalidated.has(edge.to_node) ? "var(--c-port-edge-stale)" : states[edge.to_node]?.status === "succeeded" ? "var(--c-port-edge-done)" : "var(--c-port-edge)" } })),
    ...(graph.context_links ?? []).map((link) => ({ id: link.id, source: link.from_node, target: link.to_node, sourceHandle: link.from_port, targetHandle: "__context", type: "acpRoute",
      selected: selectedIds.includes(link.id), className: "acp-context-link", data: { contextLink: true } })),
  ];
}
