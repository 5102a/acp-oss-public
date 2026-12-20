import type { Node } from "@xyflow/react";
import { contextNodeSelection } from "./selection-policy.ts";

export type CanvasMenuState =
  | { type: "canvas"; x: number; y: number; flowPos: { x: number; y: number } }
  | { type: "node"; x: number; y: number; nodeId: string; nodeTitle: string; isWorkflowNode?: boolean }
  | { type: "selection"; x: number; y: number; nodeIds: string[] }
  | { type: "connect"; x: number; y: number; nodeId: string; direction: "in" | "out"; portName: string; startX: number; startY: number; dropped: boolean }
  | { type: "port_choice"; x: number; y: number; sourceId: string; fromPort: string; targetId: string; candidates: { name: string; kind: string; required: boolean }[] }
  | null;
export function nodeContextMenu(node: Node, selectedIds: readonly string[], point: { x: number; y: number }): { selection: string[]; menu: NonNullable<CanvasMenuState> } {
  const selection = contextNodeSelection(selectedIds, node.id);
  if (selection.length > 1) return { selection, menu: { type: "selection", ...point, nodeIds: selection } };
  const data = node.data as { node?: { kind?: string; title?: string }; kind?: string; title?: string; comfyType?: string };
  return { selection, menu: { type: "node", ...point, nodeId: node.id, nodeTitle: data.node?.title || data.title || data.comfyType || node.id,
    isWorkflowNode: data.node?.kind === "workflow" || data.kind === "workflow" } };
}
export function menuAllowsAction(menu: CanvasMenuState, action: string): boolean {
  if (!menu) return false;
  const common = ["paste", "undo", "redo"];
  if (common.includes(action)) return ["canvas", "node", "selection"].includes(menu.type);
  if (menu.type === "selection") return ["copy_selection", "duplicate_selection", "delete_selection"].includes(action);
  if (menu.type === "node") return ["copy", "duplicate", "download", "open_interior", "inspect", "impact", "disconnect", "delete"].includes(action);
  return false;
}
