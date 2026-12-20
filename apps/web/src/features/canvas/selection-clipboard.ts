import type { Edge, Node } from "@xyflow/react";
import type { ContextLinkView, GraphEdgeView, GraphNodeView, ProjectGraphView } from "../../api.ts";
import type { ComfyNodeData } from "../workflows/comfy-workflow.ts";
import type { CanvasPoint } from "./input-policy.ts";

export type CanvasNodePosition = CanvasPoint & { width?: number; height?: number };
export interface SelectionClipboard {
  acpNodes: GraphNodeView[];
  comfyNodes: Node<ComfyNodeData>[];
  acpEdges: GraphEdgeView[];
  contextLinks: ContextLinkView[];
  comfyEdges: Edge[];
  positions: Record<string, CanvasNodePosition>;
}

// Comfy React Flow data may contain view callbacks; only serializable document data belongs in a copy.
const documentClone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
export const isComfyNode = (node: Node): boolean => node.data?.kind === "comfy" || node.type === "comfy";
export const isComfyEdge = (edge: Edge): boolean => /^\d+$/.test(edge.id) || Boolean(edge.data?.linkType);

export function captureSelectionClipboard(graph: ProjectGraphView | null, nodes: Node[], edges: Edge[], positions: Record<string, CanvasNodePosition>, nodeIds: string[]): SelectionClipboard | null {
  const ids = new Set(nodeIds);
  const acpNodes = (graph?.nodes ?? []).filter((node) => ids.has(node.id)).map((node) => structuredClone(node));
  const comfyNodes = nodes.filter((node) => isComfyNode(node) && ids.has(node.id)).map((node) => documentClone(node as Node<ComfyNodeData>));
  if (!acpNodes.length && !comfyNodes.length) return null;
  return {
    acpNodes, comfyNodes,
    acpEdges: (graph?.edges ?? []).filter((edge) => ids.has(edge.from_node) && ids.has(edge.to_node)).map((edge) => structuredClone(edge)),
    contextLinks: (graph?.context_links ?? []).filter((link) => ids.has(link.from_node) && ids.has(link.to_node)).map((link) => structuredClone(link)),
    comfyEdges: edges.filter((edge) => isComfyEdge(edge) && ids.has(edge.source) && ids.has(edge.target)).map(documentClone),
    positions: Object.fromEntries([...acpNodes, ...comfyNodes].map((node) => [node.id, structuredClone(positions[node.id] ?? ("position" in node ? node.position : graph?.canvas?.positions?.[node.id]) ?? { x: 120, y: 120 })])),
  };
}

export function planSelectionPaste(copied: SelectionClipboard, currentNodes: Node[], currentEdges: Edge[], offset: CanvasPoint, seed: string) {
  const idMap = new Map<string, string>();
  copied.acpNodes.forEach((node, index) => idMap.set(node.id, `${node.kind}-${seed}-${index}`));
  let nodeCounter = Math.max(0, ...currentNodes.map((node) => Number(node.id)).filter(Number.isFinite)) + 1;
  copied.comfyNodes.forEach((node) => idMap.set(node.id, String(nodeCounter++)));
  const positions = Object.fromEntries(Object.entries(copied.positions).map(([id, position]) => [idMap.get(id)!, {
    ...position, x: Math.round(position.x + offset.x), y: Math.round(position.y + offset.y),
  }]));
  const acpNodes = copied.acpNodes.map((node) => ({ ...structuredClone(node), id: idMap.get(node.id)!, title: `${node.title} 副本` }));
  const acpEdges = copied.acpEdges.map((edge, index) => ({ ...structuredClone(edge), id: `edge-${seed}-${index}`, from_node: idMap.get(edge.from_node)!, to_node: idMap.get(edge.to_node)! }));
  const contextLinks = copied.contextLinks.map((link, index) => ({ ...structuredClone(link), id: `ref-${seed}-${index}`, from_node: idMap.get(link.from_node)!, to_node: idMap.get(link.to_node)! }));
  const comfyNodes = copied.comfyNodes.map((node) => {
    const cloned = documentClone(node);
    const id = idMap.get(node.id)!;
    return { ...cloned, id, position: positions[id], selected: true,
      data: { ...cloned.data, id: Number(id), raw: { ...cloned.data.raw, id: Number(id) } } };
  });
  let edgeCounter = Math.max(0, ...currentEdges.map((edge) => Number(edge.id)).filter(Number.isFinite)) + 1;
  const comfyEdges = copied.comfyEdges.map((edge) => ({ ...documentClone(edge), id: String(edgeCounter++), source: idMap.get(edge.source)!, target: idMap.get(edge.target)! }));
  const ops: Record<string, unknown>[] = [
    ...acpNodes.map((node) => ({ op: "add_node", node })),
    ...acpEdges.map((edge) => ({ op: "add_edge", edge })),
    ...contextLinks.map((link) => ({ op: "add_context_link", link })),
  ];
  return { positions, acpNodes, acpEdges, contextLinks, comfyNodes, comfyEdges, ops, createdIds: [...acpNodes, ...comfyNodes].map((node) => node.id) };
}

type Rect = { left: number; right: number; top: number; bottom: number };
const candidateOffsets: CanvasPoint[] = [[0, 260], [0, -260], [280, 0], [-280, 0], [280, 260], [-280, 260], [560, 0], [0, 520], [0, -520], [560, 260], [-560, 260], [0, 780]].map(([x, y]) => ({ x, y }));

export function selectionPastePlacement(copied: SelectionClipboard, rects: Array<{ id?: string; rect: Rect }>, region: Rect | undefined, zoom: number, position?: CanvasPoint): { offset: CanvasPoint; fitAfterPaste: boolean } {
  const ids = new Set([...copied.acpNodes, ...copied.comfyNodes].map((node) => node.id));
  const selectedRects = rects.filter((item) => ids.has(item.id || ""));
  const avoidsNodes = (offset: CanvasPoint) => selectedRects.every(({ rect }) => {
    const left = rect.left + offset.x * zoom; const right = rect.right + offset.x * zoom;
    const top = rect.top + offset.y * zoom; const bottom = rect.bottom + offset.y * zoom;
    return rects.every(({ rect: occupied }) => right + 12 < occupied.left || left - 12 > occupied.right || bottom + 12 < occupied.top || top - 12 > occupied.bottom);
  });
  const visible = selectedRects.length && region ? candidateOffsets.find((offset) => avoidsNodes(offset) && selectedRects.every(({ rect }) =>
    rect.left + offset.x * zoom >= region.left + 72 && rect.right + offset.x * zoom <= region.right - 12 &&
    rect.top + offset.y * zoom >= region.top + 64 && rect.bottom + offset.y * zoom <= region.bottom - 24)) : undefined;
  const chosen = visible || candidateOffsets.find(avoidsNodes) || { x: 0, y: 780 };
  if (position) {
    const source = Object.values(copied.positions);
    return { offset: { x: position.x - Math.min(...source.map((item) => item.x)), y: position.y - Math.min(...source.map((item) => item.y)) }, fitAfterPaste: false };
  }
  return { offset: chosen, fitAfterPaste: !visible };
}
