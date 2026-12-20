import type { CanvasRoutingPreferences } from "@acp/contract/canvas-routing";
import { layoutCanvasNodes, avoidNodeOverlap, canvasNodeSize, type LayoutNode, type LayoutEdge, type CanvasLayoutMode } from './canvas-layout.ts';

export type CanvasPosition = { x: number; y: number; width?: number; height?: number };
export type PositionedView = Partial<CanvasRoutingPreferences> & { layout_mode?: CanvasLayoutMode; positions?: Record<string, CanvasPosition> };
export function graphLayoutNodes(graph: { nodes: Array<{ id: string; kind: string; params: Record<string, unknown>; ports?: { direction: string }[] }>; edges: Array<{ from_node: string; to_node: string }>; context_links?: Array<{ from_node: string; to_node: string }> }, positions: Record<string, CanvasPosition> = {}): { nodes: LayoutNode[]; edges: LayoutEdge[] } {
  return { nodes: graph.nodes.map(node => { const p = positions[node.id]; const text = node.params.type_id === 'material.text', video = node.params.type_id === 'material.video'; return { id: node.id, position: p ?? { x: 0, y: 0 }, style: { width: p?.width ?? (text || video ? 400 : 220), height: p?.height ?? (text ? 430 : 254) }, data: { node } }; }),
    edges: [...graph.edges, ...(graph.context_links ?? [])].map(e => ({ source: e.from_node, target: e.to_node })) };
}

export function workflowLayoutNodes(doc: Record<string, unknown>, positions: Record<string, CanvasPosition> = {}): { nodes: LayoutNode[]; edges: LayoutEdge[] } {
  const raw = Array.isArray(doc.nodes) ? doc.nodes.filter((n): n is Record<string, any> => Boolean(n && typeof n === "object" && (typeof n.id === "string" || typeof n.id === "number"))) : [];
  return { nodes: raw.map(n => { const p = positions[String(n.id)], size = n.size; return { id: String(n.id), position: p ?? { x: Number(n.pos?.[0]) || 0, y: Number(n.pos?.[1]) || 0 }, style: { width: p?.width ?? (Number(size?.[0] ?? size?.width) || 220), height: p?.height ?? (Number(size?.[1] ?? size?.height) || 160) }, data: { kind: 'comfy', comfyType: n.type, raw: n, inputs: Array.isArray(n.inputs) ? n.inputs : [], outputs: Array.isArray(n.outputs) ? n.outputs : [], widgetsValues: Array.isArray(n.widgets_values) ? n.widgets_values : [], properties: n.properties } }; }),
    edges: (Array.isArray(doc.links) ? doc.links : []).filter((e): e is any[] => Array.isArray(e) && e.length >= 5).map(e => ({ source: String(e[1]), target: String(e[3]) })) };
}

export function canvasPositions(nodes: LayoutNode[]): Record<string, CanvasPosition> {
  return Object.fromEntries(nodes.map(n => [n.id, { ...n.position, ...canvasNodeSize(n) }]));
}

/** Generated nodes share one layout; saved manual nodes keep their coordinates when the graph grows. */
export function initializeCanvasNodes(nodes: LayoutNode[], edges: LayoutEdge[], view: PositionedView, automatic = false): LayoutNode[] {
  if (automatic || !Object.keys(view.positions ?? {}).length) return layoutCanvasNodes(nodes, edges, view.layout_mode);
  const known = nodes.filter(n => view.positions?.[n.id]), missing = nodes.filter(n => !view.positions?.[n.id]);
  if (!missing.length) return nodes;
  const right = Math.max(0, ...known.map(n => n.position.x + canvasNodeSize(n).width)) + 280;
  const placed = layoutCanvasNodes(missing, edges, view.layout_mode).map(n => ({ ...n, position: { x: n.position.x + right, y: n.position.y } }));
  const result = new Map(avoidNodeOverlap([...known, ...placed], new Set(missing.map(n => n.id))).map(n => [n.id, n]));
  return nodes.map(n => result.get(n.id)!);
}
