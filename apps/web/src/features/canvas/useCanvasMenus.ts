import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";
import type React from "react";
import type { Node } from "@xyflow/react";
import { api, type ProjectGraphView } from "../../api.ts";
import { nodeContextMenu, type CanvasMenuState } from "./context-menu-policy.ts";

type Options = { projectId: string; graph: ProjectGraphView | null; getGraph: () => ProjectGraphView | null;
  selectedNodeIdsRef: MutableRefObject<string[]>; selectNodes: (ids: string[]) => void;
  onInspectNode?: (id: string | null) => void; screenToFlowPosition: (point: { x: number; y: number }) => { x: number; y: number } };
export function useCanvasMenus(options: Options) {
  const latest = useRef(options); latest.current = options;
  const [contextMenu, setContextMenu] = useState<CanvasMenuState>(null);
  const [contextDownloadId, setContextDownloadId] = useState<string | null>(null);
  const nodeId = contextMenu?.type === "node" ? contextMenu.nodeId : null;
  useEffect(() => { setContextMenu(null); setContextDownloadId(null); }, [options.projectId]);
  useEffect(() => {
    if (!nodeId) { setContextDownloadId(null); return; }
    const node = latest.current.getGraph()?.nodes.find((entry) => entry.id === nodeId);
    const directId = String(node?.params.selected_result_material_id || node?.material_id || node?.params.material_id || "");
    if (directId && directId !== "mat_pending") { setContextDownloadId(directId); return; }
    let active = true; setContextDownloadId(null);
    void api.getLatestNodeRun(options.projectId, nodeId).then((run) => {
      if (!active) return;
      const output = run && !run.stale ? Object.values(run.outputs).find((value) => typeof value === "string" && /^mat(?:v2)?_/.test(value)) : undefined;
      setContextDownloadId(output || null);
    }).catch(() => { if (active) setContextDownloadId(null); });
    return () => { active = false; };
  }, [nodeId, options.projectId, options.graph?.revision]);
  useEffect(() => {
    if (contextMenu?.type !== "port_choice") return;
    const keyboard = (event: KeyboardEvent) => { if (event.key === "Escape") setContextMenu(null); };
    const pointer = (event: PointerEvent) => { if (!(event.target as HTMLElement | null)?.closest(".canvas-port-choice")) setContextMenu(null); };
    window.addEventListener("keydown", keyboard); window.addEventListener("pointerdown", pointer);
    return () => { window.removeEventListener("keydown", keyboard); window.removeEventListener("pointerdown", pointer); };
  }, [contextMenu]);
  const onPaneContextMenu = useCallback((event: React.MouseEvent | MouseEvent) => {
    event.preventDefault(); latest.current.onInspectNode?.(null);
    setContextMenu({ type: "canvas", x: event.clientX, y: event.clientY, flowPos: latest.current.screenToFlowPosition({ x: event.clientX, y: event.clientY }) });
  }, []);
  const onNodeContextMenu = useCallback((event: React.MouseEvent, node: Node) => {
    event.preventDefault(); event.stopPropagation(); latest.current.onInspectNode?.(null);
    const plan = nodeContextMenu(node, latest.current.selectedNodeIdsRef.current, { x: event.clientX, y: event.clientY });
    if (plan.menu.type === "node") latest.current.selectNodes(plan.selection);
    setContextMenu(plan.menu);
  }, []);
  const onSelectionContextMenu = useCallback((event: React.MouseEvent, nodes: Node[]) => {
    event.preventDefault(); event.stopPropagation(); latest.current.onInspectNode?.(null);
    if (!nodes.length) return;
    if (nodes.length === 1) { onNodeContextMenu(event, nodes[0]!); return; }
    const nodeIds = nodes.map((node) => node.id); latest.current.selectNodes(nodeIds);
    setContextMenu({ type: "selection", x: event.clientX, y: event.clientY, nodeIds });
  }, [onNodeContextMenu]);
  return { contextMenu, setContextMenu, contextDownloadId, onPaneContextMenu, onNodeContextMenu, onSelectionContextMenu };
}
