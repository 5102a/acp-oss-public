import { useCallback, useRef, useState, type SetStateAction } from "react";
import type { OnSelectionChangeParams } from "@xyflow/react";
import { sameSelection } from "./selection-policy.ts";

export function useCanvasSelection(onSelectionChange?: (nodeIds: string[]) => void) {
  const [selectedNodeIds, writeNodeIds] = useState<string[]>([]);
  const [selectedEdgeIds, writeEdgeIds] = useState<string[]>([]);
  const selectedNodeIdsRef = useRef(selectedNodeIds); selectedNodeIdsRef.current = selectedNodeIds;
  const selectedEdgeIdsRef = useRef(selectedEdgeIds); selectedEdgeIdsRef.current = selectedEdgeIds;
  const onSelectionChangeRef = useRef(onSelectionChange); onSelectionChangeRef.current = onSelectionChange;
  const setSelectedNodeIds = useCallback((next: SetStateAction<string[]>) => {
    const resolved = typeof next === "function" ? next(selectedNodeIdsRef.current) : next;
    selectedNodeIdsRef.current = resolved; writeNodeIds(resolved);
  }, []);
  const setSelectedEdgeIds = useCallback((next: SetStateAction<string[]>) => {
    const resolved = typeof next === "function" ? next(selectedEdgeIdsRef.current) : next;
    selectedEdgeIdsRef.current = resolved; writeEdgeIds(resolved);
  }, []);
  const selectNodes = useCallback((ids: string[]) => {
    setSelectedNodeIds(ids); onSelectionChangeRef.current?.(ids);
  }, [setSelectedNodeIds]);
  const handleSelectionChange = useCallback((params: OnSelectionChangeParams) => {
    const next = { nodeIds: params.nodes.map((node) => node.id), edgeIds: params.edges.map((edge) => edge.id) };
    if (sameSelection(next, { nodeIds: selectedNodeIdsRef.current, edgeIds: selectedEdgeIdsRef.current })) return;
    setSelectedNodeIds(next.nodeIds); setSelectedEdgeIds(next.edgeIds); onSelectionChangeRef.current?.(next.nodeIds);
    // Selection alone never opens a node inspector. Plain left click owns that action.
  }, [setSelectedNodeIds, setSelectedEdgeIds]);
  return { selectedNodeIds, selectedEdgeIds, selectedNodeIdsRef, selectedEdgeIdsRef, onSelectionChangeRef,
    setSelectedNodeIds, setSelectedEdgeIds, selectNodes, handleSelectionChange };
}
