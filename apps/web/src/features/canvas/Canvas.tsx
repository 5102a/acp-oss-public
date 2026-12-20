import { CanvasRoutingControls } from "./CanvasRoutingControls.tsx";
import { readCanvasRouting, type CanvasRoutingPreferences } from "@acp/sdk/canvas-routing";
import { CanvasLayoutControls } from "./CanvasLayoutControls.tsx";
import type { CanvasLayoutMode } from "@acp/sdk/canvas-layout";
import { subscribeRuntimeRefresh } from "../workbench/runtime-event-refresh.ts";
import { UiIcon } from "../../UiIcon.tsx";
import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  ReactFlow,
  Panel,
  Background,
  BackgroundVariant,
  ReactFlowProvider,
  useReactFlow,
  useUpdateNodeInternals,
  useNodesInitialized,
  applyNodeChanges,
  applyEdgeChanges,
  type Node,
  type Edge,
  type NodeChange,
  type EdgeChange,
  type Connection,
  type OnNodeDrag,
  SelectionMode,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import {
  api,
  formatApiError,
  materialDownloadUrl,
  registerCanvasMaterial,
  type ProjectGraphView,
  type GraphEdgeView,
  type ContextLinkView,
  type GraphNodeView,
} from "../../api.ts";
import { ComfyNode } from "../../ComfyNode.tsx";
import type { CanvasImport } from "../../canvas-import.ts";
import { useCanvasInput } from "./useCanvasInput.ts";
import { CANVAS_EDGE_TYPES, CanvasMiniMap } from "./CanvasViewport.tsx";
import { isComfyNode, isComfyEdge, captureSelectionClipboard, planSelectionPaste, selectionPastePlacement, type SelectionClipboard } from "./selection-clipboard.ts";
import { referenceConnection, executionConnection, decideBodyConnection } from "./connection-policy.ts";
import { useCanvasSelection } from "./useCanvasSelection.ts";
import { useCanvasMenus } from "./useCanvasMenus.ts";
import { menuAllowsAction } from "./context-menu-policy.ts";
import { planMenuNodeRemoval, planMenuNodeDisconnect } from "./menu-mutation-policy.ts";
import { avoidNodeOverlap, layoutCanvasNodes, canvasNodeSize } from "@acp/sdk/canvas-layout";
import { adaptCanvasNodes, adaptCanvasEdges, defaultNodeSize } from "./node-adapter.ts";
import { useCanvasExecution } from "./useCanvasExecution.ts";
import { useCanvasDocument } from "./useCanvasDocument.ts";
import ComfyWorkflowNode from "../workflows/ComfyWorkflowNode.tsx";
import type { ComfyNodeData } from "../workflows/comfy-workflow.ts";
import { CanvasContextMenu } from "./CanvasContextMenu.tsx";
import { ConnectedNodeMenu, compatiblePort } from "./ConnectedNodeMenu.tsx";
import { Inline, Button, useSkin, useToast } from "../../design-system/index.ts";
import type { HistoryEntry } from "../../useHistory.ts";
import {
  templateToCanonicalNode,
  resolveWorkflowTemplate,
  NODE_CATALOG,
  type NodeTemplate,
  type CatalogCategory,
} from "../../node-catalog.ts";

export type CanvasStatus = {
  zoom: number;
  nodes: number;
  edges: number;
  revision: number;
  running: boolean;
  selected: number;
};

export type CanvasHandle = {
  autoBuild(): Promise<void>;
  validate(): Promise<void>;
  compile(): Promise<void>;
  impactCheck(): Promise<void>;
  deleteSelected(): Promise<void>;
  fitView(): void;
  optimizeLayout(): Promise<void>;
  zoomIn(): void;
  zoomOut(): void;
  resetView(): void;
  addNodeFromTemplate(t: NodeTemplate, pos?: { x: number; y: number }, recordHistory?: boolean): Promise<void>;
  focusNode(nodeId: string): void;
  ensureNodePanelVisible(nodeId: string, panelWidth: number, panelHeight: number): void;
  submitManual(): Promise<void>;
  load(): Promise<void>;
  refresh(): Promise<void>;
};

export type CanvasProps = {
  projectId: string;
  comfyNodes?: Node<ComfyNodeData>[];
  comfyEdges?: Edge[];
  onComfyNodesChange?: (nodes: Node<ComfyNodeData>[]) => void;
  onComfyEdgesChange?: (edges: Edge[]) => void;
  onWorkflowChange?: (nodes: Node<ComfyNodeData>[], edges: Edge[]) => void | Promise<boolean>;
  onImportWorkflow?: (content: string, dropPos?: { x: number; y: number }, replaceNodeId?: string) => void | Promise<void>;
  onOpenInterior?: (nodeId: string) => void;
  onEditText?: (nodeId: string, text: string, format: "plain" | "markdown") => void | Promise<void>;
  onEditParam?: (nodeId: string, param: string, value: unknown) => void | Promise<void>;
  onFoldIsland?: () => void;
  hasWorkflow?: boolean;
  categories?: CatalogCategory[];
  onStatusChange?: (s: CanvasStatus) => void;
  onGraphChange?: (graph: ProjectGraphView) => void;
  onSelectionChange?: (nodeIds: string[]) => void;
  onInspectNode?: (nodeId: string | null) => void;
  onRunNode?: (node: any, options?: { confirm_publish?: boolean; retry_distribution_run_id?: string; retry_platforms?: string[]; randomize_seed?: boolean }) => void | Promise<void>;
  runMode?: "manual" | "agent";
  onBeforeLayout?: () => Promise<void>;
  onComfyLayoutChange?: (nodes: Node<ComfyNodeData>[]) => void;
  onCreateSubjectAgent?: (subjectId: string, name: string, position: { x: number; y: number }) => void;
  onHistoryEntry?: (entry: HistoryEntry) => void;
  canUndo?: boolean;
  canRedo?: boolean;
  onUndo?: () => void;
  onRedo?: () => void;
};
const CanvasInner = forwardRef<CanvasHandle, CanvasProps>((props, ref) => {
  const { scheme } = useSkin();
  const {
    projectId,
    comfyNodes = [],
    comfyEdges = [],
    onComfyNodesChange,
    onComfyLayoutChange,
    onBeforeLayout,
    onComfyEdgesChange,
    onWorkflowChange,
    onImportWorkflow,
    onOpenInterior,
    onEditText,
    onEditParam,
    onFoldIsland,
    hasWorkflow = false,
    categories,
    onStatusChange,
    onGraphChange,
    onSelectionChange,
    onInspectNode,
    onRunNode,
    onCreateSubjectAgent,
    onHistoryEntry,
    canUndo = false,
    canRedo = false,
    onUndo,
    onRedo,
  } = props;
  const { screenToFlowPosition, flowToScreenPosition, fitView: rfFitView, zoomIn: rfZoomIn, zoomOut: rfZoomOut, setViewport, getViewport } = useReactFlow();
  const updateNodeInternals = useUpdateNodeInternals();
  const nodesInitialized = useNodesInitialized();

  const { selectedNodeIds, selectedEdgeIds, setSelectedNodeIds, setSelectedEdgeIds,
    selectedNodeIdsRef, selectedEdgeIdsRef, onSelectionChangeRef, selectNodes, handleSelectionChange } = useCanvasSelection(onSelectionChange);
  const [zoom, setZoom] = useState<number>(1);
  const toast = useToast();
  const [, setOperating] = useState<boolean>(false);
  const clipboardNodeRef = useRef<{ type: "acp"; node: GraphNodeView } | { type: "comfy"; node: Node<ComfyNodeData> } | null>(null);
  const clipboardSelectionRef = useRef<SelectionClipboard | null>(null);
  const clipboardTokenRef = useRef<string | null>(null);
  const [clipboardAvailable, setClipboardAvailable] = useState(false);
  const connectingRef = useRef<{ nodeId: string; direction: "in" | "out"; portName: string } | null>(null);
  const didConnectRef = useRef(false);
  const onInspectNodeRef = useRef(onInspectNode);
  onInspectNodeRef.current = onInspectNode;
  const editingTextNodeRef = useRef<string | null>(null);
  const onOpenInteriorRef = useRef(onOpenInterior);
  onOpenInteriorRef.current = onOpenInterior;

  const onStatusChangeRef = useRef(onStatusChange);
  onStatusChangeRef.current = onStatusChange;

  const pendingPositionsRef = useRef<Record<string, { x: number; y: number; width?: number; height?: number }>>({});
  const positionsRef = useRef<Record<string, { x: number; y: number; width?: number; height?: number }>>({});
  const resizeStartRef = useRef<Map<string, { x: number; y: number; width: number; height: number }>>(new Map());
  const onResizeStartRef = useRef<(nodeId: string, rect: { x: number; y: number; width: number; height: number }) => void>(() => {});
  const onResizeNodeRef = useRef<(nodeId: string, rect: { x: number; y: number; width: number; height: number }) => void>(() => {});
  /** Ids whose positions come from local edits (drag/drop); late-arriving
   *  server values must not clobber them while their save is in flight. */
  const localPosRef = useRef<Set<string>>(new Set());
  const initialFitProjectRef = useRef<string | null>(null);
  const positionsProjectRef = useRef(projectId);
  positionsProjectRef.current = projectId;

  // Results are shown by the one global toast (an error stays until it is closed).
  const showToast = useCallback((text: string, type: "info" | "success" | "error") => {
    toast.show(text, { tone: type === "success" ? "ok" : type === "error" ? "danger" : "info" });
  }, [toast]);

  const { graph, graphRef, revisions, load, patchOps } = useCanvasDocument({ projectId, onGraphChange, showToast, onBusy: setOperating });
  const { contextMenu, setContextMenu, contextDownloadId, onPaneContextMenu, onNodeContextMenu, onSelectionContextMenu } = useCanvasMenus({
    projectId, graph, getGraph: () => graphRef.current, selectedNodeIdsRef, selectNodes, onInspectNode, screenToFlowPosition,
  });

  const showConnectedMenu = useCallback((nodeId: string, direction: "in" | "out", portName: string, x: number, y: number, dropped = false) => {
    const nodeElement = Array.from(document.querySelectorAll<HTMLElement>(".react-flow__node"))
      .find((element) => element.dataset.id === nodeId);
    const handleElement = Array.from(nodeElement?.querySelectorAll<HTMLElement>(".react-flow__handle") || [])
      .find((element) => element.dataset.handleid === portName && element.classList.contains(direction === "in" ? "react-flow__handle-left" : "react-flow__handle-right"));
    const handleRect = handleElement?.getBoundingClientRect();
    setSelectedNodeIds([nodeId]);
    selectedNodeIdsRef.current = [nodeId];
    onSelectionChangeRef.current?.([nodeId]);
    setContextMenu({
      type: "connect", x, y, nodeId, direction, portName, dropped,
      startX: handleRect ? handleRect.left + handleRect.width / 2 : x,
      startY: handleRect ? handleRect.top + handleRect.height / 2 : y,
    });
  }, []);

  const nodeTypes = useMemo(
    () => ({
      comfyNode: ComfyNode as any,
      comfy: ComfyWorkflowNode as any,
    }),
    []
  );
  const { impact, setImpact, nodeStates, isRunning, autoBuild, validate, compile, submitManual, impactCheck } = useCanvasExecution({
    projectId, reloadGraph: load, selectedNodeIds: () => selectedNodeIdsRef.current, showToast, onBusy: setOperating,
  });

  useEffect(() => {
    setSelectedNodeIds([]);
    setSelectedEdgeIds([]);
    setImpact(null);
    setContextMenu(null);
    pendingPositionsRef.current = {};
    positionsRef.current = {};
    localPosRef.current.clear();
  }, [projectId, load]);

  // SSE stream filtered by current project
  useEffect(() => {
    return subscribeRuntimeRefresh(load, { projectId, initialRead: true, events: ["message", "agent.run.updated", "agent.session.stepped"] });
  }, [projectId, load]);

  const renameGraphNode = useCallback(async (nodeId: string, title: string) => {
    const node = graphRef.current?.nodes.find((entry) => entry.id === nodeId);
    const next = title.trim();
    if (!node || !next || next === node.title) return;
    const previous = node.title;
    const apply = async (value: string, note: string) => {
      const current = await api.getGraph(projectId);
      await api.patchGraph(projectId, { base_revision: current.revision, note, ops: [{ op: "rename_node", node_id: nodeId, title: value }] });
      await load();
    };
    const ok = await patchOps(`重命名节点: ${next}`, [{ op: "rename_node", node_id: nodeId, title: next }]);
    if (ok) onHistoryEntry?.({ label: `重命名节点「${previous}」`, undo: () => apply(previous, "撤销节点重命名"), redo: () => apply(next, "重做节点重命名") });
  }, [projectId, patchOps, onHistoryEntry, load]);

  const recordAddedNode = useCallback((node: Record<string, unknown>, position: { x: number; y: number }, label: string, edge?: GraphEdgeView) => {
    if (!onHistoryEntry) return;
    const nodeId = String(node.id);
    onHistoryEntry({
      label,
      undo: async () => {
        const current = await api.getGraph(projectId);
        await api.patchGraph(projectId, {
          base_revision: current.revision,
          note: `撤销${label}`,
          ops: [{ op: "remove_node", node_id: nodeId }],
        });
        await load();
      },
      redo: async () => {
        const current = await api.getGraph(projectId);
        await api.patchGraph(projectId, {
          base_revision: current.revision,
          note: `重做${label}`,
          ops: [{ op: "add_node", node }, ...(edge ? [{ op: "add_edge", edge }] : [])],
        });
        await api.saveCanvasPositions(projectId, { [nodeId]: position });
        await load();
      },
    });
  }, [onHistoryEntry, projectId, load]);

  // Keep positionsRef in sync with graph without overwriting active local entries
  useEffect(() => {
    if (!graph) return;
    const liveIds = new Set(graph.nodes.map((node) => node.id));
    for (const id of Object.keys(positionsRef.current)) {
      if (!liveIds.has(id)) {
        delete positionsRef.current[id];
        delete pendingPositionsRef.current[id];
        localPosRef.current.delete(id);
      }
    }
    const byKind: Record<string, number> = {};
    for (const n of graph.nodes) {
      byKind[n.kind] = (byKind[n.kind] ?? 0) + 1;
      const inRef = n.id in positionsRef.current;
      const serverPos = graph.canvas?.positions?.[n.id];
      // Server truth wins over a grid fallback unless the entry came from a
      // local edit (drag/drop) whose save may still be in flight.
      if (
        serverPos &&
        typeof serverPos.x === "number" &&
        typeof serverPos.y === "number" &&
        (!inRef || !localPosRef.current.has(n.id))
      ) {
        positionsRef.current[n.id] = {
          x: Math.round(serverPos.x),
          y: Math.round(serverPos.y),
          width: serverPos.width,
          height: serverPos.height,
        };
      } else if (!inRef) {
        positionsRef.current[n.id] = {
          x: (Object.keys(byKind).length - 1) * 260 + 60,
          y: byKind[n.kind] * 140 + 40,
        };
      }
    }
  }, [graph]);

  const computedNodes = useMemo(() => {
    const adapted = adaptCanvasNodes(graph, projectId, positionsRef.current, selectedNodeIds, nodeStates, {
      onRunNode,
      onInspectNode: (nodeId) => { onSelectionChangeRef.current?.([nodeId]); onInspectNodeRef.current?.(nodeId); },
      onOpenInterior: (nodeId) => onOpenInteriorRef.current?.(nodeId), onHandleMenu: showConnectedMenu,
      onRenameNode: renameGraphNode, onEditText, onEditParam,
      onStartTextEdit: (nodeId) => { editingTextNodeRef.current = nodeId; onInspectNodeRef.current?.(null); },
      onEndTextEdit: (nodeId) => { if (editingTextNodeRef.current === nodeId) editingTextNodeRef.current = null; },
      onResizeStart: (nodeId, rect) => onResizeStartRef.current(nodeId, rect),
      onResizeNode: (nodeId, rect) => onResizeNodeRef.current(nodeId, rect),
    });
    Object.assign(positionsRef.current, adapted.missingPositions);
    return adapted.nodes;
  }, [graph, projectId, nodeStates, selectedNodeIds, onRunNode, showConnectedMenu, renameGraphNode, onEditText, onEditParam]);
  const computedEdges = useMemo(() => adaptCanvasEdges(graph, selectedEdgeIds, nodeStates, impact), [graph, selectedEdgeIds, nodeStates, impact]);

  const [nodes, setNodes] = useState<Node[]>([]);
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;
  const [edges, setEdges] = useState<Edge[]>([]);

  // Fit an existing project once after its initial nodes arrive. An empty
  // project keeps a stable viewport when the first file is dropped, so later
  // files land where the pointer was rather than chasing an automatic zoom.
  useEffect(() => {
    if (!graph || graph.project_id !== projectId || initialFitProjectRef.current === projectId) return;
    if (graph.nodes.length === 0 && comfyNodes.length === 0) {
      initialFitProjectRef.current = projectId;
      return;
    }
    if (nodes.length === 0 || (graph.nodes.length > 0 && !nodes.some((node) => graph.nodes.some((entry) => entry.id === node.id)))) return;
    if (!nodesInitialized) return;
    initialFitProjectRef.current = projectId;
    void rfFitView({ padding: 0.27, maxZoom: 1.1, duration: 0 });
  }, [graph, projectId, comfyNodes.length, nodes.length, nodesInitialized, rfFitView]);

  useEffect(() => {
    onStatusChangeRef.current?.({
      zoom: Number(zoom.toFixed(2)),
      nodes: nodes.length,
      edges: edges.length,
      revision: graph?.revision ?? 0,
      running: isRunning,
      selected: selectedNodeIds.length,
    });
  }, [zoom, nodes.length, edges.length, graph?.revision, isRunning, selectedNodeIds.length]);

  const syncNodes = useCallback(() => {
    setNodes((prev) => {
      // Map of latest positions from prev or positionsRef to prevent bouncing
      const prevPositions = new Map<string, { x: number; y: number }>();
      const prevNodes = new Map(prev.map((node) => [node.id, node]));
      for (const p of prev) {
        prevPositions.set(p.id, p.position);
      }

      const mergedAcpNodes = computedNodes.map((cn) => {
        const livePos = positionsRef.current[cn.id] ?? prevPositions.get(cn.id) ?? cn.position;
        const previous = prevNodes.get(cn.id);
        return {
          ...cn,
          position: livePos,
          measured: previous?.measured,
          width: previous?.width,
          height: previous?.height,
        };
      });

      const currentComfy = comfyNodes.map((cn) => ({
        ...cn,
        selected: selectedNodeIds.includes(cn.id),
        measured: cn.measured ?? prevNodes.get(cn.id)?.measured,
        data: { ...cn.data, onResizeStart: (rect: { x: number; y: number; width: number; height: number }) => onResizeStartRef.current(cn.id, rect), onResizeNode: (rect: { x: number; y: number; width: number; height: number }) => onResizeNodeRef.current(cn.id, rect) },
      }));

      return avoidNodeOverlap([...mergedAcpNodes, ...currentComfy]);
    });
  }, [computedNodes, comfyNodes, selectedNodeIds]);

  useEffect(() => {
    syncNodes();
  }, [computedNodes, comfyNodes, selectedNodeIds, syncNodes]);

  useEffect(() => {
    const currentComfyEdges = comfyEdges.map((ce) => ({
      ...ce,
      type: "acpRoute",
      selected: selectedEdgeIds.includes(ce.id),
    }));
    setEdges([...computedEdges, ...currentComfyEdges]);
  }, [computedEdges, comfyEdges, selectedEdgeIds]);

  // Drag/resize callbacks already arrive at gesture completion. Persist now so
  // navigating or refreshing immediately afterwards cannot discard a timer.
  const queueSavePosition = useCallback(
    (id: string, pos: { x: number; y: number; width?: number; height?: number }) => {
      if (positionsProjectRef.current !== projectId) return;
      const rounded = {
        x: Math.round(pos.x),
        y: Math.round(pos.y),
        ...(pos.width !== undefined ? { width: Math.round(pos.width) } : {}),
        ...(pos.height !== undefined ? { height: Math.round(pos.height) } : {}),
      };
      positionsRef.current[id] = { ...positionsRef.current[id], ...rounded };
      localPosRef.current.add(id);
      pendingPositionsRef.current[id] = { ...pendingPositionsRef.current[id], ...positionsRef.current[id] };
      const toSave = { ...pendingPositionsRef.current };
      void api.saveCanvasPositions(projectId, toSave).then(() => {
        if (positionsProjectRef.current !== projectId) return;
        for (const [savedId, saved] of Object.entries(toSave)) {
          // An older response must not clear a newer resize or another project.
          if (pendingPositionsRef.current[savedId] === saved) delete pendingPositionsRef.current[savedId];
        }
      }).catch((error) => {
        if (positionsProjectRef.current === projectId) showToast(formatApiError(error), "error");
      });
    },
    [projectId, showToast]
  );

  const onResizeStart = useCallback((id: string, rect: { x: number; y: number; width: number; height: number }) => {
    resizeStartRef.current.set(id, { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) });
  }, []);
  onResizeStartRef.current = onResizeStart;

  const applyNodeResize = useCallback((id: string, rect: { x: number; y: number; width: number; height: number }) => {
    const next = { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) };
    setNodes((current) => {
      const updated = avoidNodeOverlap(current.map((item) => item.id === id ? {
        ...item,
        position: { x: next.x, y: next.y },
        width: undefined,
        height: undefined,
        measured: undefined,
        style: { ...item.style, width: next.width, height: next.height },
        data: (item.data as any)?.kind === "comfy" ? { ...item.data, size: { width: next.width, height: next.height } } : item.data,
      } : item), new Set([id]));
      const target = updated.find((item) => item.id === id);
      if (target && !isComfyNode(target)) queueSavePosition(id, { ...next, ...target.position });
      if (target && ((target.data as any)?.kind === "comfy" || target.type === "comfy")) {
        const cNodes = updated.filter((item) => (item.data as any)?.kind === "comfy" || item.type === "comfy") as Node<ComfyNodeData>[];
        onComfyNodesChange?.(cNodes);
        onWorkflowChange?.(cNodes, edges.filter((edge) => /^\d+$/.test(edge.id) || (edge.data as any)?.linkType));
      }
      return updated;
    });
    requestAnimationFrame(() => updateNodeInternals(id));
  }, [queueSavePosition, onComfyNodesChange, onWorkflowChange, edges, updateNodeInternals]);

  const onResizeNode = useCallback((id: string, rect: { x: number; y: number; width: number; height: number }) => {
    const before = resizeStartRef.current.get(id);
    resizeStartRef.current.delete(id);
    const after = { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) };
    applyNodeResize(id, after);
    requestAnimationFrame(() => { void rfFitView({ padding: .27, maxZoom: 1.1, duration: 0 }); });
    if (!before || (before.x === after.x && before.y === after.y && before.width === after.width && before.height === after.height)) return;
    onHistoryEntry?.({
      label: "调整节点大小",
      undo: async () => { applyNodeResize(id, before); },
      redo: async () => { applyNodeResize(id, after); },
    });
  }, [applyNodeResize, onHistoryEntry, projectId, rfFitView]);
  onResizeNodeRef.current = onResizeNode;

  const onNodesChange = useCallback((changes: NodeChange[]) => {
    const valid = changes.filter(change => change.type !== "remove");
    const moving = new Set(valid.filter(change => change.type === "position" || change.type === "dimensions").map(change => change.id));
    const next = avoidNodeOverlap(applyNodeChanges(valid, nodesRef.current), moving);
    nodesRef.current = next;
    setNodes(next);
    for (const node of next) {
      if (!moving.has(node.id)) continue;
      positionsRef.current[node.id] = { ...positionsRef.current[node.id], ...node.position };
      if (valid.some(change => (change.type === "position" || (change.type === "dimensions" && change.resizing !== undefined)) && change.id === node.id)) localPosRef.current.add(node.id);
      if (!isComfyNode(node) && valid.some(change => change.type === "position" && change.id === node.id && change.dragging === false)) queueSavePosition(node.id, node.position);
    }
  }, [queueSavePosition]);

  // Measurements, imports and content expansion all pass the same geometry guard before paint.
  useLayoutEffect(() => {
    const safe = avoidNodeOverlap(nodes);
    if (safe.some((node, index) => node !== nodes[index])) { setNodes(safe); return; }
    for (const node of safe) {
      positionsRef.current[node.id] = { ...positionsRef.current[node.id], ...node.position };
    }
  }, [nodes]);

  const onNodeDragStart = useCallback<OnNodeDrag>((_, node) => {
    positionsRef.current[node.id] = { ...positionsRef.current[node.id],
      x: Math.round(node.position.x),
      y: Math.round(node.position.y),
    };
  }, []);

  const onNodeDragStop = useCallback<OnNodeDrag>((_, node) => {
    const position = positionsRef.current[node.id] ?? node.position;
    if (!isComfyNode(node)) queueSavePosition(node.id, position);
    if (nodesRef.current.some(isComfyNode)) {
      const current = nodesRef.current.filter(isComfyNode) as Node<ComfyNodeData>[];
      onComfyNodesChange?.(current);
      onWorkflowChange?.(current, edges.filter(isComfyEdge));
    }
  }, [queueSavePosition, edges, onComfyNodesChange, onWorkflowChange]);

  const onEdgesChange = useCallback(
    (changes: EdgeChange[]) => {
      setEdges((eds) => {
        const updated = applyEdgeChanges(changes, eds);
        const cEdges = updated.filter(
          (e) => e.id.match(/^\d+$/) || (e.data as any)?.linkType
        );
        onComfyEdgesChange?.(cEdges);
        return updated;
      });
    },
    [onComfyEdgesChange]
  );

  const connectContextReference = useCallback(async (sourceId: string, fromPort: string, targetId: string) => {
    const command = referenceConnection(graphRef.current, sourceId, fromPort, targetId, `ref-${crypto.randomUUID()}`);
    if (!command.ok) { showToast(command.issue.message, command.issue.tone); return; }
    const link = command.value;
    const added = await patchOps("添加 Agent 参考", [{ op: "add_context_link", link }]);
    if (added) onHistoryEntry?.({
      label: "添加 Agent 参考",
      undo: async () => {
        const current = await api.getGraph(projectId);
        await api.patchGraph(projectId, { base_revision: current.revision, note: "撤销添加参考", ops: [{ op: "remove_context_link", link_id: link.id }] });
        await load();
      },
      redo: async () => {
        const current = await api.getGraph(projectId);
        await api.patchGraph(projectId, { base_revision: current.revision, note: "重做添加参考", ops: [{ op: "add_context_link", link }] });
        await load();
      },
    });
  }, [patchOps, showToast, onHistoryEntry, projectId, load]);

  const connectExecutionPorts = useCallback(async (sourceId: string, fromPort: string, targetId: string, toPort: string) => {
    const command = executionConnection(graphRef.current, sourceId, fromPort, targetId, toPort, `e-${crypto.randomUUID()}`);
    if (!command.ok) { showToast(command.issue.message, command.issue.tone); return; }
    const edge = command.value;
    const added = await patchOps("添加连线", [{ op: "add_edge", edge }]);
    if (added) onHistoryEntry?.({
      label: "添加连线",
      undo: async () => {
        const current = await api.getGraph(projectId);
        await api.patchGraph(projectId, { base_revision: current.revision, note: "撤销添加连线", ops: [{ op: "remove_edge", edge_id: edge.id }] });
        await load();
      },
      redo: async () => {
        const current = await api.getGraph(projectId);
        await api.patchGraph(projectId, { base_revision: current.revision, note: "重做添加连线", ops: [{ op: "add_edge", edge }] });
        await load();
      },
    });
  }, [patchOps, showToast, onHistoryEntry, projectId, load]);

  const onConnect = useCallback(
    async (connection: Connection) => {
      didConnectRef.current = true;
      if (!connection.source || !connection.target) return;

      const sourceNode = nodes.find((n) => n.id === connection.source);
      const targetNode = nodes.find((n) => n.id === connection.target);

      const isSourceComfy =
        (sourceNode?.data as any)?.kind === "comfy" || sourceNode?.type === "comfy";
      const isTargetComfy =
        (targetNode?.data as any)?.kind === "comfy" || targetNode?.type === "comfy";

      // Reject inter-connection between Comfy nodes and ACP nodes
      if (isSourceComfy !== isTargetComfy) {
        showToast("工作流节点与 ACP 节点暂不支持互连", "info");
        return;
      }

      // Comfy to Comfy connection
      if (isSourceComfy && isTargetComfy) {
        let maxLinkId = 0;
        for (const e of edges) {
          const num = Number(e.id);
          if (!isNaN(num) && num > maxLinkId) maxLinkId = num;
        }
        const newLinkId = maxLinkId + 1;
        const newEdge: Edge = {
          id: String(newLinkId),
          source: connection.source,
          target: connection.target,
          sourceHandle: connection.sourceHandle,
          targetHandle: connection.targetHandle,
          type: "acpRoute",
          data: { linkType: "*" },
          style: { stroke: "var(--c-port-any)" },
        };
        const nextEdges = [...edges, newEdge];
        setEdges(nextEdges);

        const cEdges = nextEdges.filter(
          (e) => e.id.match(/^\d+$/) || (e.data as any)?.linkType
        );
        onComfyEdgesChange?.(cEdges);
        const cNodes = nodes.filter(
          (n) => (n.data as any)?.kind === "comfy" || n.type === "comfy"
        ) as Node<ComfyNodeData>[];
        onWorkflowChange?.(cNodes, cEdges);
        return;
      }

      if (!connection.sourceHandle || !connection.targetHandle) return;
      if (connection.targetHandle === "__context") {
        await connectContextReference(connection.source, connection.sourceHandle, connection.target);
      } else {
        await connectExecutionPorts(connection.source, connection.sourceHandle, connection.target, connection.targetHandle);
      }
    },
    [nodes, edges, showToast, onComfyEdgesChange, onWorkflowChange, connectContextReference, connectExecutionPorts]
  );

  const onConnectEnd = useCallback((event: MouseEvent | TouchEvent) => {
    const origin = connectingRef.current;
    connectingRef.current = null;
    if (!origin || didConnectRef.current) return;
    const point = "clientX" in event ? event : event.changedTouches[0];
    if (!point) return;
    const targetElement = document.elementFromPoint(point.clientX, point.clientY)?.closest<HTMLElement>(".react-flow__node");
    const targetId = targetElement?.dataset.id;
    const decision = decideBodyConnection(graphRef.current, origin, targetId);
    if (decision.kind === "reference") void connectContextReference(origin.nodeId, origin.portName, decision.targetId);
    else if (decision.kind === "execution") void connectExecutionPorts(origin.nodeId, origin.portName, decision.targetId, decision.portName);
    else if (decision.kind === "port-choice") setContextMenu({ type: "port_choice", x: point.clientX, y: point.clientY, sourceId: origin.nodeId, fromPort: origin.portName, targetId: decision.targetId, candidates: decision.ports });
    else if (decision.kind === "reject") showToast(decision.issue.message, decision.issue.tone);
    else showConnectedMenu(origin.nodeId, origin.direction, origin.portName, point.clientX, point.clientY, true);
  }, [showConnectedMenu, connectContextReference, connectExecutionPorts, showToast]);

  const addNodeFromTemplate = useCallback(
    async (t: NodeTemplate, pos?: { x: number; y: number }, recordHistory = false): Promise<void> => {
      t = await resolveWorkflowTemplate(projectId, t);
      const rand = Math.random().toString(36).substring(2, 6);
      const nodeId = `${t.kind}-${Date.now().toString(36)}${rand}`;
      const nodeData = templateToCanonicalNode(t, nodeId);

      let targetPos = pos;
      let fitAfterAdd = false;
      if (!targetPos) {
        const viewportCenter = screenToFlowPosition({
          x: window.innerWidth / 2,
          y: window.innerHeight / 2,
        });
        const selectedPosition = positionsRef.current[selectedNodeIdsRef.current[0] || ""];
        const base = selectedPosition || viewportCenter;
        const occupied = (graphRef.current?.nodes ?? [])
          .map((node) => positionsRef.current[node.id])
          .filter((value): value is { x: number; y: number } => Boolean(value));
        const offsets = selectedPosition
          ? [[280, 0], [0, 260], [-280, 0], [0, -260], [280, 260], [-280, 260], [280, -260], [-280, -260], [560, 0], [0, 520]]
          : [[0, 0], [280, 0], [-280, 0], [0, 260], [0, -260], [280, 260], [-280, 260], [280, -260], [-280, -260], [560, 0], [0, 520]];
        const candidates = offsets
          .map(([dx, dy]) => ({ x: base.x + dx, y: base.y + dy }))
          .filter((candidate) => occupied.every((existing) =>
            Math.abs(candidate.x - existing.x) >= 250 ||
            Math.abs(candidate.y - existing.y) >= 225
          ));
        const visibleCandidate = candidates.find((candidate) => {
          const screen = flowToScreenPosition(candidate);
          return screen.x >= 58 && screen.x + 220 * zoom <= window.innerWidth - 80 &&
            screen.y >= 54 && screen.y + 220 * zoom <= window.innerHeight - 70;
        });
        fitAfterAdd = !visibleCandidate;
        targetPos = visibleCandidate || candidates[0] || { x: base.x + 560, y: base.y + 520 };
      }
      const roundedPos = {
        x: Math.round(targetPos.x),
        y: Math.round(targetPos.y),
      };
      positionsRef.current[nodeId] = roundedPos;

      const ok = await patchOps(`添加节点: ${t.title}`, [
        { op: "add_node", node: nodeData },
      ]);

      if (ok) {
        try {
          await api.saveCanvasPositions(projectId, {
            [nodeId]: roundedPos,
          });
          setSelectedNodeIds([nodeId]);
          selectedNodeIdsRef.current = [nodeId];
          onSelectionChangeRef.current?.([nodeId]);
          onInspectNodeRef.current?.(null);
          if (recordHistory) recordAddedNode(nodeData, roundedPos, `添加节点「${t.title}」`);
          if (fitAfterAdd) {
            window.setTimeout(() => rfFitView({ padding: 0.27, duration: 260, maxZoom: 1.1 }), 120);
          }
        } catch (err: any) {
          showToast(formatApiError(err), "error");
        }
      } else {
        delete positionsRef.current[nodeId];
      }
    },
    [patchOps, screenToFlowPosition, flowToScreenPosition, rfFitView, zoom, projectId, showToast, recordAddedNode]
  );

  const insertOrReplaceMaterial = useCallback(async (
    imported: Extract<CanvasImport, { kind: "material" }>,
    position?: { x: number; y: number },
    replaceNodeId?: string,
  ) => {
    const target = replaceNodeId ? graphRef.current?.nodes.find((node) => node.id === replaceNodeId) : undefined;
    if (replaceNodeId) {
      const outputKind = target?.ports.find((port) => port.direction === "out")?.kind;
      const importedKind = imported.templateKey === "material.text" ? "scalar.text" : `material.${imported.typeId}`;
      if (!target || target.kind !== "material" || outputKind !== importedKind) {
        throw new Error(`选中节点与「${imported.name}」类型不一致，未替换内容`);
      }
    }
    const descriptor = await registerCanvasMaterial({
      projectId,
      name: imported.name,
      typeId: imported.typeId,
      mime: imported.mime,
      bytes: imported.bytes,
    });
    if (target) {
      const previousId = target.material_id ?? "mat_pending";
      const previousText = target.params.text;
      const previousMime = target.params.mime;
      const nextText = imported.text;
      const oldConfig = target.config && target.type_id === "material.text" ? structuredClone(target.config) : null;
      const replaceOps = (materialId: string, mime: string, text: unknown, restore: boolean): Record<string, unknown>[] => {
        const result: Record<string, unknown>[] = [
          { op: "set_material", node_id: target.id, material_id: materialId },
          { op: "bind_param", node_id: target.id, param: "mime", value: mime },
        ];
        if (nextText !== undefined) {
          if (oldConfig) result.push({ op: "set_node_config", node_id: target.id, type_id: "material.text", config_version: 1,
            config: restore ? oldConfig : { ...oldConfig, text: String(text), text_format: "markdown" } });
          else result.push({ op: "bind_param", node_id: target.id, param: "text", value: text });
        }
        return result;
      };
      const ops = replaceOps(descriptor.material_id, imported.mime, nextText, false);
      const ok = await patchOps(`替换节点内容: ${target.title}`, ops);
      if (!ok) return;
      onHistoryEntry?.({
        label: `替换节点「${target.title}」的内容`,
        undo: async () => {
          const current = await api.getGraph(projectId);
          await api.patchGraph(projectId, { base_revision: current.revision, note: "撤销替换节点内容",
            ops: replaceOps(previousId, String(previousMime ?? ""), previousText ?? "", true) });
          await load();
        },
        redo: async () => {
          const current = await api.getGraph(projectId);
          await api.patchGraph(projectId, { base_revision: current.revision, note: "重做替换节点内容", ops });
          await load();
        },
      });
      return;
    }
    const baseTemplate = NODE_CATALOG.find((category) => category.key === "material")?.items
      .find((template) => template.key === imported.templateKey);
    if (!baseTemplate) throw new Error(`未找到 ${imported.templateKey} 节点模板`);
    const configuredTemplate: NodeTemplate = {
      ...baseTemplate,
      title: imported.name,
      defaultParams: {
        ...baseTemplate.defaultParams,
        material_id: descriptor.material_id,
        label: imported.name,
        mime: imported.mime,
        ...(imported.text !== undefined ? { text: imported.text } : {}),
      },
    };
    await addNodeFromTemplate(configuredTemplate, position, true);
  }, [projectId, patchOps, onHistoryEntry, load, addNodeFromTemplate]);

  const addConnectedNode = useCallback(async (
    originId: string, direction: "in" | "out", originPort: string,
    template: NodeTemplate, otherPort: string, preferredPosition?: { x: number; y: number },
  ) => {
    const origin = graphRef.current?.nodes.find((node) => node.id === originId);
    if (!origin || compatiblePort(origin, direction, originPort, template) !== otherPort) {
      showToast("端口类型不匹配，无法添加连线", "info");
      return;
    }
    const nodeId = `${template.kind}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const node = templateToCanonicalNode(template, nodeId);
    const edge: GraphEdgeView = {
      id: `e-${Math.random().toString(36).slice(2, 10)}`,
      from_node: direction === "out" ? originId : nodeId,
      from_port: direction === "out" ? originPort : otherPort,
      to_node: direction === "out" ? nodeId : originId,
      to_port: direction === "out" ? otherPort : originPort,
    };
    const originPosition = positionsRef.current[originId] || { x: 120, y: 120 };
    const visibleNodeRects = Array.from(document.querySelectorAll<HTMLElement>(".react-flow__node"))
      .map((element) => element.getBoundingClientRect());
    const nextWidth = (template.key === "material.video" ? 400 : 220) * zoom;
    const nextHeight = 250 * zoom;
    const candidates = [direction === "out" ? 310 : -310, direction === "out" ? 620 : -620, 0, direction === "out" ? -310 : 310]
      .flatMap((dx) => [0, 300, -300, 600, -600].map((dy) => ({ x: originPosition.x + dx, y: originPosition.y + dy })));
    const fits = (candidate: { x: number; y: number }) => {
      const screen = flowToScreenPosition(candidate);
      if (screen.x < 68 || screen.y < 64 || screen.x + nextWidth > window.innerWidth - 18 || screen.y + nextHeight > window.innerHeight - 58) return false;
      return visibleNodeRects.every((rect) =>
        screen.x + nextWidth + 12 < rect.left || screen.x - 12 > rect.right ||
        screen.y + nextHeight + 12 < rect.top || screen.y - 12 > rect.bottom
      );
    };
    const position = preferredPosition || candidates.find(fits) || candidates[0];
    const ok = await patchOps(`添加并连接节点: ${template.title}`, [
      { op: "add_node", node },
      { op: "add_edge", edge },
    ]);
    if (!ok) return;
    positionsRef.current[nodeId] = position;
    await api.saveCanvasPositions(projectId, { [nodeId]: position });
    setSelectedNodeIds([nodeId]);
    selectedNodeIdsRef.current = [nodeId];
    onSelectionChangeRef.current?.([nodeId]);
    onInspectNodeRef.current?.(null);
    recordAddedNode(node, position, `添加并连接节点「${template.title}」`, edge);
    if (!fits(position)) window.setTimeout(() => rfFitView({ padding: .27, duration: 260, maxZoom: 1.1 }), 120);
  }, [patchOps, projectId, showToast, flowToScreenPosition, rfFitView, zoom, recordAddedNode]);

  const copyNode = useCallback((nodeId: string) => {
    clipboardSelectionRef.current = null;
    const acpNode = graphRef.current?.nodes.find((node) => node.id === nodeId);
    if (acpNode) {
      clipboardNodeRef.current = { type: "acp", node: structuredClone(acpNode) };
    } else {
      const comfyNode = nodes.find((node) => node.id === nodeId);
      if (!comfyNode) return;
      clipboardNodeRef.current = { type: "comfy", node: JSON.parse(JSON.stringify(comfyNode)) as Node<ComfyNodeData> };
    }
    setClipboardAvailable(true);
    clipboardTokenRef.current = `acp-node-copy:${crypto.randomUUID()}`;
    void navigator.clipboard?.writeText(clipboardTokenRef.current).catch(() => {});
    showToast("已复制节点", "info");
  }, [nodes, showToast]);

  const copySelection = useCallback((nodeIds: string[] = selectedNodeIdsRef.current) => {
    const copied = captureSelectionClipboard(graphRef.current, nodes, edges, positionsRef.current, nodeIds);
    if (!copied) return;
    clipboardNodeRef.current = null;
    clipboardSelectionRef.current = copied;
    setClipboardAvailable(true);
    clipboardTokenRef.current = `acp-node-copy:${crypto.randomUUID()}`;
    void navigator.clipboard?.writeText(clipboardTokenRef.current).catch(() => {});
  }, [nodes, edges]);

  const pasteSelection = useCallback(async (position?: { x: number; y: number }) => {
    const copied = clipboardSelectionRef.current;
    if (!copied) return;
    const regionBounds = document.querySelector<HTMLElement>(".canvas-region")?.getBoundingClientRect();
    const rects = Array.from(document.querySelectorAll<HTMLElement>(".react-flow__node"))
      .map((element) => ({ id: element.dataset.id, rect: element.getBoundingClientRect() }));
    const { offset, fitAfterPaste } = selectionPastePlacement(copied, rects, regionBounds, zoom, position);
    const seed = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const { positions: nextPositions, acpNodes, comfyNodes, comfyEdges, ops, createdIds } = planSelectionPaste(copied, nodes, edges, offset, seed);
    if (ops.length) {
      if (!(await patchOps(`复制 ${acpNodes.length + comfyNodes.length} 个节点`, ops))) return;
      Object.assign(positionsRef.current, nextPositions);
      try { await api.saveCanvasPositions(projectId, nextPositions); }
      catch (error) { showToast(formatApiError(error), "error"); }
    }
    const priorComfyNodes = nodes.filter((node) => (node.data as any)?.kind === "comfy" || node.type === "comfy") as Node<ComfyNodeData>[];
    const priorComfyEdges = edges.filter((edge) => /^\d+$/.test(edge.id) || (edge.data as any)?.linkType);
    const nextComfyNodes = [...priorComfyNodes.map((node) => ({ ...node, selected: false })), ...comfyNodes];
    const nextComfyEdges = [...priorComfyEdges, ...comfyEdges];
    if (comfyNodes.length) {
      onComfyNodesChange?.(nextComfyNodes);
      onComfyEdgesChange?.(nextComfyEdges);
      onWorkflowChange?.(nextComfyNodes, nextComfyEdges);
    }
    setSelectedNodeIds(createdIds);
    selectedNodeIdsRef.current = createdIds;
    onSelectionChangeRef.current?.(createdIds);
    onInspectNodeRef.current?.(null);
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => createdIds.forEach((id) => updateNodeInternals(id)));
    });
    if (fitAfterPaste) window.setTimeout(() => rfFitView({ padding: 0.27, duration: 260, maxZoom: 1.1 }), 140);
    onHistoryEntry?.({
      label: `复制 ${createdIds.length} 个节点`,
      undo: async () => {
        if (acpNodes.length) {
          const current = await api.getGraph(projectId);
          await api.patchGraph(projectId, { base_revision: current.revision, note: "撤销批量复制", ops: acpNodes.map((node) => ({ op: "remove_node", node_id: node.id })) });
          await load();
        }
        if (comfyNodes.length) {
          onComfyNodesChange?.(priorComfyNodes);
          onComfyEdgesChange?.(priorComfyEdges);
          onWorkflowChange?.(priorComfyNodes, priorComfyEdges);
        }
      },
      redo: async () => {
        if (acpNodes.length) {
          const current = await api.getGraph(projectId);
          await api.patchGraph(projectId, { base_revision: current.revision, note: "重做批量复制", ops });
          await api.saveCanvasPositions(projectId, nextPositions);
          await load();
        }
        if (comfyNodes.length) {
          onComfyNodesChange?.(nextComfyNodes);
          onComfyEdgesChange?.(nextComfyEdges);
          onWorkflowChange?.(nextComfyNodes, nextComfyEdges);
        }
      },
    });
  }, [nodes, edges, zoom, patchOps, projectId, showToast, onComfyNodesChange, onComfyEdgesChange, onWorkflowChange, onHistoryEntry, load, updateNodeInternals, rfFitView]);

  const pasteNode = useCallback(async (position?: { x: number; y: number }) => {
    const copied = clipboardNodeRef.current;
    if (!copied) return;
    const currentPosition = positionsRef.current[copied.node.id] || (copied.type === "comfy" ? copied.node.position : undefined) || { x: 120, y: 120 };
    const existingRects = Array.from(document.querySelectorAll<HTMLElement>(".react-flow__node"));
    const originalRect = existingRects.find((element) => element.dataset.id === copied.node.id)?.getBoundingClientRect();
    const newWidth = originalRect?.width || 220 * zoom;
    const newHeight = originalRect?.height || 250 * zoom;
    const occupied = existingRects.map((element) => element.getBoundingClientRect());
    const candidates = [280, -280, 0, 560, -560]
      .flatMap((dx) => [0, 300, -300, 600, -600].map((dy) => ({ x: currentPosition.x + dx, y: currentPosition.y + dy })));
    const isOpen = (candidate: { x: number; y: number }) => {
      const screen = flowToScreenPosition(candidate);
      if (screen.x < 68 || screen.y < 64 || screen.x + newWidth > window.innerWidth - 18 || screen.y + newHeight > window.innerHeight - 50) return false;
      return occupied.every((rect) =>
        screen.x + newWidth + 12 < rect.left || screen.x - 12 > rect.right ||
        screen.y + newHeight + 12 < rect.top || screen.y - 12 > rect.bottom
      );
    };
    const nextPosition = { ...currentPosition, ...(position || candidates.find(isOpen) || candidates[0]) };
    if (copied.type === "acp") {
      const nodeId = `${copied.node.kind}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
      const newNode: GraphNodeView = {
        ...structuredClone(copied.node), id: nodeId,
        title: `${copied.node.title} 副本`,
      };
      const ok = await patchOps(`复制节点: ${copied.node.title}`, [{ op: "add_node", node: newNode }]);
      if (!ok) return;
      positionsRef.current[nodeId] = nextPosition;
      await api.saveCanvasPositions(projectId, { [nodeId]: nextPosition });
      setSelectedNodeIds([nodeId]);
      selectedNodeIdsRef.current = [nodeId];
      onSelectionChangeRef.current?.([nodeId]);
      onInspectNodeRef.current?.(null);
      recordAddedNode(newNode as unknown as Record<string, unknown>, nextPosition, `复制节点「${copied.node.title}」`);
      return;
    }
    const numericIds = nodes.map((node) => Number(node.id)).filter(Number.isFinite);
    const nodeId = numericIds.length ? String(Math.max(...numericIds) + 1) : "1";
    const newNode: Node<ComfyNodeData> = {
      ...structuredClone(copied.node), id: nodeId, position: nextPosition,
      selected: true,
      data: {
        ...structuredClone(copied.node.data),
        id: Number(nodeId),
        raw: { ...structuredClone(copied.node.data.raw), id: Number(nodeId) },
      },
    };
    const nextNodes = [...nodes.map((node) => ({ ...node, selected: false })), newNode];
    setNodes(nextNodes);
    const nextComfyNodes = nextNodes.filter((node) => (node.data as any)?.kind === "comfy" || node.type === "comfy") as Node<ComfyNodeData>[];
    const comfyOnlyEdges = edges.filter((edge) => /^\d+$/.test(edge.id) || (edge.data as any)?.linkType);
    onComfyNodesChange?.(nextComfyNodes);
    onWorkflowChange?.(nextComfyNodes, comfyOnlyEdges);
    onHistoryEntry?.({
      label: `复制节点「${String((copied.node.data as any)?.title || copied.node.id)}」`,
      undo: () => {
        setNodes(nodes);
        onComfyNodesChange?.(nodes.filter((node) => (node.data as any)?.kind === "comfy" || node.type === "comfy") as Node<ComfyNodeData>[]);
        onWorkflowChange?.(nodes.filter((node) => (node.data as any)?.kind === "comfy" || node.type === "comfy") as Node<ComfyNodeData>[], comfyOnlyEdges);
      },
      redo: () => {
        setNodes(nextNodes);
        onComfyNodesChange?.(nextComfyNodes);
        onWorkflowChange?.(nextComfyNodes, comfyOnlyEdges);
      },
    });
  }, [nodes, edges, patchOps, projectId, onComfyNodesChange, onWorkflowChange, recordAddedNode, onHistoryEntry, flowToScreenPosition, zoom]);

  const deleteSelected = useCallback(async (): Promise<void> => {
    const nodeIds = selectedNodeIdsRef.current;
    const edgeIds = selectedEdgeIdsRef.current;
    if (nodeIds.length === 0 && edgeIds.length === 0) {
      showToast("请先在画布中选中要删除的节点或连线", "info");
      return;
    }

    const comfyNodeIds = new Set<string>();
    const acpNodeIds: string[] = [];

    for (const nid of nodeIds) {
      const node = nodes.find((n) => n.id === nid);
      if ((node?.data as any)?.kind === "comfy" || node?.type === "comfy") {
        comfyNodeIds.add(nid);
      } else {
        acpNodeIds.push(nid);
      }
    }

    const comfyEdgeIds = new Set<string>();
    const acpEdgeIds: string[] = [];

    for (const eid of edgeIds) {
      const edge = edges.find((e) => e.id === eid);
      const isComfyEdge = edge && (edge.id.match(/^\d+$/) || (edge.data as any)?.linkType);
      if (isComfyEdge) {
        comfyEdgeIds.add(eid);
      } else {
        acpEdgeIds.push(eid);
      }
    }

    const graphBefore = graphRef.current;
    const priorComfyNodes = nodes.filter((node) => (node.data as any)?.kind === "comfy" || node.type === "comfy") as Node<ComfyNodeData>[];
    const priorComfyEdges = edges.filter((edge) => /^\d+$/.test(edge.id) || (edge.data as any)?.linkType);
    const nextComfyNodes = priorComfyNodes.filter((node) => !comfyNodeIds.has(node.id));
    const nextComfyEdges = priorComfyEdges.filter((edge) => !comfyEdgeIds.has(edge.id) && !comfyNodeIds.has(edge.source) && !comfyNodeIds.has(edge.target));
    const hasComfyChanges = nextComfyNodes.length !== priorComfyNodes.length || nextComfyEdges.length !== priorComfyEdges.length;

    // Apply the graph patch first so a failed patch cannot leave a half-deleted selection.
    const ops: Record<string, unknown>[] = [];
    const nodeSet = new Set(acpNodeIds);
    const removedAcpNodes = (graphBefore?.nodes ?? []).filter((node) => nodeSet.has(node.id)).map((node) => structuredClone(node));
    const removedAcpEdges = (graphBefore?.edges ?? []).filter((edge) => acpEdgeIds.includes(edge.id) || nodeSet.has(edge.from_node) || nodeSet.has(edge.to_node)).map((edge) => structuredClone(edge));
    const removedContextLinks = (graphBefore?.context_links ?? []).filter((link) => acpEdgeIds.includes(link.id) || nodeSet.has(link.from_node) || nodeSet.has(link.to_node)).map((link) => structuredClone(link));
    const removedPositions = Object.fromEntries(acpNodeIds.map((id) => [id, positionsRef.current[id] ?? graphBefore?.canvas?.positions?.[id]]).filter((entry) => entry[1]));

    for (const eid of acpEdgeIds) {
      const edge = graphRef.current?.edges.find((e) => e.id === eid);
      if (edge && !nodeSet.has(edge.from_node) && !nodeSet.has(edge.to_node)) {
        ops.push({ op: "remove_edge", edge_id: eid });
      } else {
        const link = graphRef.current?.context_links?.find((entry) => entry.id === eid);
        if (link && !nodeSet.has(link.from_node) && !nodeSet.has(link.to_node)) {
          ops.push({ op: "remove_context_link", link_id: eid });
        }
      }
    }

    for (const nid of acpNodeIds) {
      ops.push({ op: "remove_node", node_id: nid });
    }
    if (ops.length > 0 && !(await patchOps(`删除所选项 (${ops.length} 项)`, ops))) return;
    for (const nid of acpNodeIds) {
      delete positionsRef.current[nid];
      delete pendingPositionsRef.current[nid];
    }
    if (hasComfyChanges) {
      onComfyNodesChange?.(nextComfyNodes);
      onComfyEdgesChange?.(nextComfyEdges);
      onWorkflowChange?.(nextComfyNodes, nextComfyEdges);
    }

    setSelectedNodeIds([]);
    setSelectedEdgeIds([]);
    selectedNodeIdsRef.current = [];
    selectedEdgeIdsRef.current = [];
    onSelectionChangeRef.current?.([]);
    onInspectNodeRef.current?.(null);
    if (ops.length || hasComfyChanges) onHistoryEntry?.({
      label: `删除 ${nodeIds.length + edgeIds.length} 个所选项`,
      undo: async () => {
        if (ops.length) {
          const current = await api.getGraph(projectId);
          await api.patchGraph(projectId, { base_revision: current.revision, note: "撤销删除所选项", ops: [...removedAcpNodes.map((node) => ({ op: "add_node", node })), ...removedAcpEdges.map((edge) => ({ op: "add_edge", edge })), ...removedContextLinks.map((link) => ({ op: "add_context_link", link }))] });
          if (Object.keys(removedPositions).length) await api.saveCanvasPositions(projectId, removedPositions);
          await load();
        }
        if (hasComfyChanges) {
          onComfyNodesChange?.(priorComfyNodes);
          onComfyEdgesChange?.(priorComfyEdges);
          onWorkflowChange?.(priorComfyNodes, priorComfyEdges);
        }
      },
      redo: async () => {
        if (ops.length) {
          const current = await api.getGraph(projectId);
          await api.patchGraph(projectId, { base_revision: current.revision, note: "重做删除所选项", ops });
          await load();
        }
        if (hasComfyChanges) {
          onComfyNodesChange?.(nextComfyNodes);
          onComfyEdgesChange?.(nextComfyEdges);
          onWorkflowChange?.(nextComfyNodes, nextComfyEdges);
        }
      },
    });
  }, [nodes, edges, patchOps, showToast, onComfyNodesChange, onComfyEdgesChange, onWorkflowChange, onHistoryEntry, projectId, load]);

  const [layoutBusy, setLayoutBusy] = useState(false);
  const [routing, setRouting] = useState<CanvasRoutingPreferences>(() => readCanvasRouting());
  useEffect(() => { setRouting(readCanvasRouting(graph?.canvas)); }, [projectId, graph?.canvas?.edge_style, graph?.canvas?.avoid_nodes]);
  const saveRouting = useCallback(async (value: CanvasRoutingPreferences) => {
    if (positionsProjectRef.current !== projectId) throw new Error("走线所属画布已切换");
    await api.saveCanvasDoc(projectId, value);
    if (positionsProjectRef.current !== projectId) throw new Error("走线所属画布已切换");
    setRouting(value);
  }, [projectId]);
  const changeRouting = async (value: CanvasRoutingPreferences) => {
    if (layoutBusy) return;
    setLayoutBusy(true);
    const before = routing;
    try {
      await saveRouting(value);
      onHistoryEntry?.({ label: "修改画布走线", undo: () => saveRouting(before), redo: () => saveRouting(value) });
      showToast("连线样式已保存", "success");
    } catch (error) { showToast(formatApiError(error), "error"); }
    finally { setLayoutBusy(false); }
  };
  const [layoutMode, setLayoutMode] = useState<CanvasLayoutMode>("balanced");
  useEffect(() => { setLayoutMode(graph?.canvas?.layout_mode ?? "balanced"); }, [projectId, graph?.canvas?.layout_mode]);
  const saveLayout = useCallback(async (next: Node[], mode: CanvasLayoutMode) => {
    if (positionsProjectRef.current !== projectId) throw new Error("布局所属画布已切换，请返回原画布");
    await onBeforeLayout?.();
    if (positionsProjectRef.current !== projectId) throw new Error("布局所属画布已切换，请返回原画布");
    const positions = Object.fromEntries(next.filter(node => !isComfyNode(node)).map(node => [node.id, {
      ...node.position, width: Number(node.style?.width), height: Number(node.style?.height),
    }]));
    const comfyPositions = Object.fromEntries(next.filter(isComfyNode).map(node => [node.id, { ...node.position, ...canvasNodeSize(node) }]));
    await api.saveCanvasDoc(projectId, { positions: { ...positions, ...comfyPositions }, layout_mode: mode });
    if (positionsProjectRef.current !== projectId) throw new Error("布局所属画布已切换，请返回原画布");
    for (const [id, position] of Object.entries(positions)) { positionsRef.current[id] = position; localPosRef.current.add(id); }
    setNodes(next); setLayoutMode(mode);
    const workflow = next.filter(isComfyNode) as Node<ComfyNodeData>[];
    if (workflow.length) {
      if (onComfyLayoutChange) onComfyLayoutChange(workflow);
      else if (onWorkflowChange) {
        if (await onWorkflowChange(workflow, edges.filter(isComfyEdge)) === false) throw new Error("工作流布局保存失败，修改仍待保存");
      } else onComfyNodesChange?.(workflow);
    }
    requestAnimationFrame(() => { if (positionsProjectRef.current === projectId) void rfFitView({ padding: .27, maxZoom: 1.1, duration: 0 }); });
  }, [projectId, edges, onBeforeLayout, onComfyNodesChange, onComfyLayoutChange, onWorkflowChange, rfFitView]);

  const optimizeLayout = useCallback(async (mode: CanvasLayoutMode = layoutMode) => {
    if (layoutBusy || !nodes.length) return;
    setLayoutBusy(true);
    const before = nodes, previousMode = layoutMode, after = layoutCanvasNodes(nodes, edges, mode);
    try {
      await saveLayout(after, mode);
      if (positionsProjectRef.current !== projectId) return;
      onHistoryEntry?.({ label: "自动优化画布布局", undo: () => saveLayout(before, previousMode), redo: () => saveLayout(after, mode) });
      showToast("布局已保存", "success");
    } catch (error) { showToast(formatApiError(error), "error"); }
    finally { setLayoutBusy(false); }
  }, [layoutBusy, layoutMode, nodes, edges, saveLayout, onHistoryEntry, showToast, projectId]);

  const fitView = useCallback(() => {
    rfFitView({ padding: 0.27, duration: 0, maxZoom: 1.1 });
  }, [rfFitView]);

  const zoomIn = useCallback(() => {
    rfZoomIn({ duration: 200 });
  }, [rfZoomIn]);

  const zoomOut = useCallback(() => {
    rfZoomOut({ duration: 200 });
  }, [rfZoomOut]);

  const resetView = useCallback(() => {
    setViewport({ x: 0, y: 0, zoom: 1 }, { duration: 200 });
  }, [setViewport]);

  const focusNode = useCallback(
    (nodeId: string) => {
      setSelectedNodeIds([nodeId]);
      selectedNodeIdsRef.current = [nodeId];
      onSelectionChangeRef.current?.([nodeId]);
      onInspectNodeRef.current?.(null);
      try {
        rfFitView({ nodes: [{ id: nodeId }], padding: 0.8, duration: 400, maxZoom: 1.1 });
      } catch {
        // ignore if node not found
      }
    },
    [rfFitView]
  );

  const ensureNodePanelVisible = useCallback((nodeId: string, panelWidth: number, panelHeight: number) => {
    const region = document.querySelector<HTMLElement>(".canvas-region");
    const target = Array.from(region?.querySelectorAll<HTMLElement>(".react-flow__node") ?? [])
      .find((element) => element.dataset.id === nodeId);
    if (!region || !target) return;
    const regionBounds = region.getBoundingClientRect();
    const nodeBounds = target.getBoundingClientRect();
    const preferredLeft = (nodeBounds.left + nodeBounds.right - panelWidth) / 2;
    const railBounds = document.querySelector<HTMLElement>(".studio .tb-rail")?.getBoundingClientRect();
    const clearRail = railBounds && regionBounds.width >= panelWidth + railBounds.right - regionBounds.left + 24;
    const safeLeft = clearRail ? railBounds.right + 12 : regionBounds.left + 12;
    const rightLimit = regionBounds.right;
    const minimapBounds = region.querySelector<HTMLElement>(".react-flow__minimap")?.getBoundingClientRect();
    const minimapLeft = minimapBounds ? minimapBounds.right + 12 : 0;
    const minimapInPanelRow = minimapBounds && nodeBounds.bottom + 12 < minimapBounds.bottom + 8 && nodeBounds.bottom + 12 + panelHeight > minimapBounds.top - 8;
    const canPlaceRightOfMinimap = minimapLeft + panelWidth + 12 <= rightLimit;
    const minimapShift = minimapInPanelRow && canPlaceRightOfMinimap && preferredLeft < minimapLeft ? minimapLeft - preferredLeft : 0;
    const left = minimapShift > 0 ? minimapLeft : preferredLeft;
    const rightOverflow = left + panelWidth + 12 - rightLimit;
    const leftOverflow = safeLeft - left;
    const actionbarBounds = region.querySelector<HTMLElement>(".canvas-actionbar")?.getBoundingClientRect();
    const sharesActionbarColumn = actionbarBounds && left < actionbarBounds.right + 8 && left + panelWidth > actionbarBounds.left - 8;
    const sharesMinimapColumn = minimapBounds && left < minimapBounds.right + 8 && left + panelWidth > minimapBounds.left - 8;
    const safeBottom = Math.min(regionBounds.bottom - 12, sharesActionbarColumn ? actionbarBounds.top - 12 : Infinity, sharesMinimapColumn ? minimapBounds.top - 12 : Infinity);
    const bottomOverflow = nodeBounds.bottom + 12 + panelHeight - safeBottom;
    const topAllowance = Math.max(0, nodeBounds.top - regionBounds.top - 58);
    const shiftX = minimapShift > 1 ? minimapShift : leftOverflow > 1 ? leftOverflow : rightOverflow > 1 ? -rightOverflow : 0;
    const shiftY = bottomOverflow > 1 ? -Math.min(bottomOverflow, topAllowance) : 0;
    const viewport = getViewport();
    // A tall node can leave no room below it even after panning. Fit the node
    // and its anchored composer together instead of clipping the send button.
    if (bottomOverflow > topAllowance + 2 && nodeBounds.height > 0) {
      const availableHeight = safeBottom - regionBounds.top - 58 - panelHeight - 12;
      const nextZoom = Math.max(0.15, viewport.zoom * Math.max(0.1, availableHeight / nodeBounds.height));
      if (nextZoom < viewport.zoom - 0.01) {
        const centerX = (nodeBounds.left + nodeBounds.right) / 2;
        const flowX = (centerX - regionBounds.left - viewport.x) / viewport.zoom;
        const flowY = (nodeBounds.top - regionBounds.top - viewport.y) / viewport.zoom;
        setViewport({ zoom: nextZoom, x: centerX + shiftX - regionBounds.left - flowX * nextZoom, y: 58 - flowY * nextZoom }, { duration: 180 });
        return;
      }
    }
    if (!shiftX && !shiftY) return;
    setViewport({ ...viewport, x: viewport.x + shiftX, y: viewport.y + shiftY }, { duration: 180 });
  }, [getViewport, setViewport]);

  // Imperative handle exposed to ShellWiring
  useImperativeHandle(
    ref,
    () => ({
      autoBuild,
      validate,
      compile,
      impactCheck,
      deleteSelected,
      fitView,
      optimizeLayout,
      zoomIn,
      zoomOut,
      resetView,
      addNodeFromTemplate,
      focusNode,
      ensureNodePanelVisible,
      submitManual,
      load,
      refresh: load,
    }),
    [
      autoBuild,
      validate,
      compile,
      impactCheck,
      deleteSelected,
      fitView,
      zoomIn,
      zoomOut,
      resetView,
      addNodeFromTemplate,
      focusNode,
      ensureNodePanelVisible,
      submitManual,
      load,
    ]
  );

  const { isDraggingFile, onDragOver, onDragLeave, onDrop } = useCanvasInput({
    screenToFlow: screenToFlowPosition,
    viewport: () => ({ width: window.innerWidth, height: window.innerHeight }),
    selectedNodeIds: () => selectedNodeIdsRef.current,
    nodeKind: (id) => graphRef.current?.nodes.find((node) => node.id === id)?.kind,
    clipboard: () => ({ token: clipboardTokenRef.current, hasNode: Boolean(clipboardNodeRef.current), hasSelection: Boolean(clipboardSelectionRef.current) }),
    copyNode, copySelection, pasteNode, pasteSelection,
    importWorkflow: onImportWorkflow,
    insertMaterial: insertOrReplaceMaterial,
    addNode: addNodeFromTemplate,
    createSubject: onCreateSubjectAgent,
    message: showToast,
    hasSelection: () => selectedNodeIdsRef.current.length > 0 || selectedEdgeIdsRef.current.length > 0,
    deleteSelected,
    selectAll: () => {
      const ids = nodes.map((node) => node.id);
      setSelectedNodeIds(ids);
      selectedNodeIdsRef.current = ids;
      setSelectedEdgeIds([]);
      selectedEdgeIdsRef.current = [];
      onSelectionChangeRef.current?.(ids);
      onInspectNodeRef.current?.(null);
      setContextMenu(null);
    },
  });

  return (
    <div className="comfy-canvas-viewport">
      <div
        className="reactflow-container"
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
      >
        {isDraggingFile && (
          <div className="canvas-drop-overlay">
            <UiIcon name="upload" size={36} />
            <span className="canvas-drop-overlay-title">释放以导入 ComfyUI 工作流 (.json)</span>
            <span className="canvas-drop-overlay-desc">将以落点为包围盒左上角保真重定位工作流孤岛</span>
          </div>
        )}

        <ReactFlow
          proOptions={{ hideAttribution: true }}
          colorMode={scheme}
          nodes={nodes}
          edges={edges.map(edge => ({ ...edge, data: { ...edge.data, ...routing } }))}
          nodeTypes={nodeTypes}
          edgeTypes={CANVAS_EDGE_TYPES}
          nodesDraggable={!layoutBusy}
          nodesConnectable={!layoutBusy}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          onConnect={onConnect}
          onConnectStart={(_, params) => {
            didConnectRef.current = false;
            connectingRef.current = params.nodeId && params.handleId ? {
              nodeId: params.nodeId,
              direction: params.handleType === "target" ? "in" : "out",
              portName: params.handleId,
            } : null;
          }}
          onConnectEnd={onConnectEnd}
          onNodeClick={(event, node) => {
            if (event.button === 0 && !event.shiftKey && !event.ctrlKey && !event.metaKey) {
              // Keep the controlled selection and the inspector in step even
              // when React Flow emits an intermediate empty selection while a
              // run refreshes node data. A plain click always selects one node.
              selectedNodeIdsRef.current = [node.id];
              selectedEdgeIdsRef.current = [];
              setSelectedNodeIds([node.id]);
              setSelectedEdgeIds([]);
              onSelectionChangeRef.current?.([node.id]);
              requestAnimationFrame(() => { if (editingTextNodeRef.current !== node.id) onInspectNodeRef.current?.(node.id); });
            }
          }}
          onNodeDoubleClick={(_, node) => {
            if ((node.data as any)?.node?.params?.type_id === "material.text") {
              onInspectNodeRef.current?.(null);
              return;
            }
            onInspectNodeRef.current?.(node.id);
            const isWorkflow =
              (node.data as any)?.node?.kind === "workflow" ||
              (node.data as any)?.kind === "workflow";
            if (isWorkflow && onOpenInterior) {
              onOpenInterior(node.id);
            }
          }}
          onPaneClick={() => {
            setSelectedNodeIds([]);
            setSelectedEdgeIds([]);
            selectedNodeIdsRef.current = [];
            selectedEdgeIdsRef.current = [];
            onSelectionChangeRef.current?.([]);
            onInspectNodeRef.current?.(null);
            setContextMenu(null);
          }}
          onPaneContextMenu={onPaneContextMenu}
          onNodeContextMenu={onNodeContextMenu}
          onSelectionContextMenu={onSelectionContextMenu}
          onSelectionStart={() => { setContextMenu(null); }}
          onNodeDragStart={onNodeDragStart}
          onNodeDragStop={onNodeDragStop}
          onSelectionChange={handleSelectionChange}
          selectionOnDrag={true}
          selectionMode={SelectionMode.Partial}
          panOnDrag={[1, 2]}
          selectionKeyCode={["Shift", "Meta"]}
          multiSelectionKeyCode={["Shift", "Control", "Meta"]}
          onMove={(_, viewport) => setZoom(viewport.zoom)}
          deleteKeyCode={null}
          minZoom={0.15}
          maxZoom={2.5}
        >
          <Background variant={BackgroundVariant.Dots} gap={16} size={1.2} />
          <CanvasMiniMap />
          <Panel position="bottom-right"><Inline><CanvasLayoutControls mode={layoutMode} busy={layoutBusy} disabled={!nodes.length} onLayout={mode => void optimizeLayout(mode)} /><CanvasRoutingControls value={routing} busy={layoutBusy} disabled={!nodes.length} onChange={value => void changeRouting(value)} /></Inline></Panel>
        </ReactFlow>
      </div>

      {contextMenu?.type === "connect" && contextMenu.dropped && (
        <svg className="canvas-connection-preview" aria-hidden="true">
          <path d={`M ${contextMenu.startX} ${contextMenu.startY} C ${(contextMenu.startX + contextMenu.x) / 2} ${contextMenu.startY}, ${(contextMenu.startX + contextMenu.x) / 2} ${contextMenu.y}, ${contextMenu.x} ${contextMenu.y}`} />
        </svg>
      )}

      {contextMenu?.type === "canvas" && (
        <CanvasContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          nodeMode={false}
          categories={categories || NODE_CATALOG}
          hasWorkflow={hasWorkflow}
          clipboardAvailable={clipboardAvailable}
          canUndo={canUndo}
          canRedo={canRedo}
          onOpenAssets={() => window.dispatchEvent(new Event("acp:open-assets"))}
          onUpload={() => window.dispatchEvent(new Event("acp:upload-material"))}
          onAction={(action) => {
            if (!menuAllowsAction(contextMenu, action)) return;
            if (action === "paste") {
              if (clipboardSelectionRef.current) void pasteSelection(contextMenu.flowPos);
              else void pasteNode(contextMenu.flowPos);
            }
            else if (action === "undo") onUndo?.();
            else if (action === "redo") onRedo?.();
          }}
          onFoldIsland={onFoldIsland}
          onAddNode={(template) => {
            void addNodeFromTemplate(template, contextMenu.flowPos, true);
            setContextMenu(null);
          }}
          onClose={() => setContextMenu(null)}
        />
      )}

      {contextMenu?.type === "selection" && (
        <CanvasContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          nodeMode
          batchCount={contextMenu.nodeIds.length}
          clipboardAvailable={clipboardAvailable}
          canUndo={canUndo}
          canRedo={canRedo}
          onAction={(action) => {
            if (!menuAllowsAction(contextMenu, action)) return;
            const ids = contextMenu.nodeIds;
            if (action === "copy_selection") copySelection(ids);
            else if (action === "duplicate_selection") { copySelection(ids); void pasteSelection(); }
            else if (action === "delete_selection") void deleteSelected();
            else if (action === "paste") {
              const position = screenToFlowPosition({ x: contextMenu.x, y: contextMenu.y });
              if (clipboardSelectionRef.current) void pasteSelection(position);
              else void pasteNode(position);
            } else if (action === "undo") onUndo?.();
            else if (action === "redo") onRedo?.();
            setContextMenu(null);
          }}
          onClose={() => setContextMenu(null)}
        />
      )}

      {contextMenu?.type === "connect" && (() => {
        const origin = graph?.nodes.find((node) => node.id === contextMenu.nodeId);
        if (!origin) return null;
        return <ConnectedNodeMenu
          x={contextMenu.x}
          y={contextMenu.y}
          origin={origin}
          direction={contextMenu.direction}
          portName={contextMenu.portName}
          templates={(categories || NODE_CATALOG).flatMap((category) => category.items)}
          onAdd={(template, otherPort) => {
            const position = contextMenu.dropped ? screenToFlowPosition({ x: contextMenu.x, y: contextMenu.y }) : undefined;
            void addConnectedNode(contextMenu.nodeId, contextMenu.direction, contextMenu.portName, template, otherPort, position);
            setContextMenu(null);
          }}
          onClose={() => setContextMenu(null)}
        />;
      })()}

      {contextMenu?.type === "port_choice" && (
        <div
          className="canvas-port-choice"
          role="menu"
          aria-label="选择输入端口"
          style={{ left: Math.min(contextMenu.x, window.innerWidth - 270), top: Math.min(contextMenu.y, window.innerHeight - Math.min(320, contextMenu.candidates.length * 42 + 50)) }}
        >
          <div className="canvas-port-choice-title">连接到哪个输入？</div>
          {contextMenu.candidates.map((candidate) => (
            <button
              key={candidate.name}
              type="button"
              role="menuitem"
              className="ds-menu-item"
              onClick={() => {
                void connectExecutionPorts(contextMenu.sourceId, contextMenu.fromPort, contextMenu.targetId, candidate.name);
                setContextMenu(null);
              }}
            >
              <span className="canvas-port-choice-kind"><UiIcon name={candidate.kind === "material.image" || candidate.kind === "material.mask" ? "image" : candidate.kind === "material.video" ? "video" : candidate.kind === "material.audio" ? "audio" : candidate.kind === "scalar.text" ? "type" : candidate.kind === "material.subject" ? "user" : "box"} size={16} /></span>
              <span>{candidate.name}</span>
              <small>{candidate.kind.replace("material.", "")}{candidate.required ? " · 必填" : ""}</small>
            </button>
          ))}
        </div>
      )}

      {contextMenu?.type === "node" && (
        <CanvasContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          nodeMode={true}
          nodeTitle={contextMenu.nodeTitle}
          isWorkflowNode={contextMenu.isWorkflowNode}
          canDownload={Boolean(contextDownloadId)}
          clipboardAvailable={clipboardAvailable}
          canUndo={canUndo}
          canRedo={canRedo}
          onAction={async (action) => {
            if (!menuAllowsAction(contextMenu, action)) return;
            const nodeId = contextMenu.nodeId;
            const nodeTitle = contextMenu.nodeTitle;
            setContextMenu(null);

            if (action === "copy") {
              copyNode(nodeId);
            } else if (action === "duplicate") {
              copyNode(nodeId);
              await pasteNode();
            } else if (action === "paste") {
              await pasteNode(screenToFlowPosition({ x: contextMenu.x, y: contextMenu.y }));
            } else if (action === "undo") {
              onUndo?.();
            } else if (action === "redo") {
              onRedo?.();
            } else if (action === "download") {
              if (contextDownloadId) {
                const link = document.createElement("a");
                link.href = materialDownloadUrl(contextDownloadId);
                link.download = nodeTitle;
                link.click();
              }
            } else if (action === "open_interior") {
              onOpenInterior?.(nodeId);
            } else if (action === "inspect") {
              onInspectNodeRef.current?.(nodeId);
            } else if (action === "impact") {
              setOperating(true);
              try {
                const r = await api.impactGraph(projectId, [nodeId]);
                setImpact({
                  invalidated: new Set(r.invalidated_node_ids),
                  reusable: new Set(r.reusable_node_ids),
                });
                showToast(
                  `影响分析完成: 下游失效 ${r.invalidated_node_ids.length} 个节点, 可复用 ${r.reusable_node_ids.length} 个节点`,
                  "info"
                );
              } catch (e: any) {
                showToast(formatApiError(e), "error");
              } finally {
                setOperating(false);
              }
            } else if (action === "disconnect") {
              const targetNode = nodes.find((n) => n.id === nodeId);
              const isComfy = (targetNode?.data as any)?.kind === "comfy" || targetNode?.type === "comfy";

              if (isComfy) {
                const remainingEdges = edges.filter((e) => e.source !== nodeId && e.target !== nodeId);
                if (remainingEdges.length === edges.length) {
                  showToast(`节点 ${nodeTitle} 当前无任何连线`, "info");
                  return;
                }
                setEdges(remainingEdges);
                const nextComfyEdges = remainingEdges.filter((e) => e.id.match(/^\d+$/) || (e.data as any)?.linkType);
                onComfyEdgesChange?.(nextComfyEdges);
                const nextComfyNodes = nodes.filter((n) => (n.data as any)?.kind === "comfy" || n.type === "comfy") as Node<ComfyNodeData>[];
                onWorkflowChange?.(nextComfyNodes, nextComfyEdges);
                showToast(`已断开节点 ${nodeTitle} 的全部连线`, "info");
                onHistoryEntry?.({
                  label: `断开节点「${nodeTitle}」的连线`,
                  undo: () => {
                    setEdges(edges);
                    const priorComfyEdges = edges.filter((e) => /^\d+$/.test(e.id) || (e.data as any)?.linkType);
                    onComfyEdgesChange?.(priorComfyEdges);
                    onWorkflowChange?.(nextComfyNodes, priorComfyEdges);
                  },
                  redo: () => {
                    setEdges(remainingEdges);
                    onComfyEdgesChange?.(nextComfyEdges);
                    onWorkflowChange?.(nextComfyNodes, nextComfyEdges);
                  },
                });
              } else {
                const disconnectedPlan = planMenuNodeDisconnect(graphRef.current, nodeId);
                if (disconnectedPlan.removeOps.length === 0) {
                  showToast(`节点 ${nodeTitle} 当前无任何连线`, "info");
                  return;
                }
                const ops = disconnectedPlan.removeOps;
                const disconnected = await patchOps(`断开节点 ${nodeTitle} 的全部连线`, ops);
                if (disconnected) onHistoryEntry?.({
                  label: `断开节点「${nodeTitle}」的连线`,
                  undo: async () => {
                    const current = await api.getGraph(projectId);
                    await api.patchGraph(projectId, { base_revision: current.revision, note: `撤销断开连线: ${nodeTitle}`, ops: disconnectedPlan.restoreOps });
                    await load();
                  },
                  redo: async () => {
                    const current = await api.getGraph(projectId);
                    await api.patchGraph(projectId, { base_revision: current.revision, note: `重做断开连线: ${nodeTitle}`, ops });
                    await load();
                  },
                });
              }
            } else if (action === "delete") {
              const targetNode = nodes.find((n) => n.id === nodeId);
              const isComfy = (targetNode?.data as any)?.kind === "comfy" || targetNode?.type === "comfy";

              if (isComfy) {
                const deletedNode = targetNode as Node<ComfyNodeData>;
                const deletedEdges = edges.filter((e) => e.source === nodeId || e.target === nodeId);
                const remainingNodes = nodes.filter((n) => n.id !== nodeId);
                const remainingEdges = edges.filter((e) => e.source !== nodeId && e.target !== nodeId);
                setNodes(remainingNodes);
                setEdges(remainingEdges);

                const nextComfyNodes = remainingNodes.filter(
                  (n) => (n.data as any)?.kind === "comfy" || n.type === "comfy"
                ) as Node<ComfyNodeData>[];
                const nextComfyEdges = remainingEdges.filter(
                  (e) => e.id.match(/^\d+$/) || (e.data as any)?.linkType
                );
                onComfyNodesChange?.(nextComfyNodes);
                onComfyEdgesChange?.(nextComfyEdges);
                onWorkflowChange?.(nextComfyNodes, nextComfyEdges);

                setSelectedNodeIds((ids) => ids.filter((id) => id !== nodeId));
                selectedNodeIdsRef.current = selectedNodeIdsRef.current.filter((id) => id !== nodeId);
                onSelectionChangeRef.current?.(selectedNodeIdsRef.current);
                onInspectNodeRef.current?.(null);
                showToast(`已删除工作流节点: ${nodeTitle}`, "success");
                onHistoryEntry?.({
                  label: `删除节点「${nodeTitle}」`,
                  undo: () => {
                    const restoredNodes = [...remainingNodes, deletedNode];
                    const restoredEdges = [...remainingEdges, ...deletedEdges];
                    setNodes(restoredNodes);
                    setEdges(restoredEdges);
                    const comfyOnlyNodes = restoredNodes.filter((n) => (n.data as any)?.kind === "comfy" || n.type === "comfy") as Node<ComfyNodeData>[];
                    const comfyOnlyEdges = restoredEdges.filter((e) => /^\d+$/.test(e.id) || (e.data as any)?.linkType);
                    onComfyNodesChange?.(comfyOnlyNodes);
                    onComfyEdgesChange?.(comfyOnlyEdges);
                    onWorkflowChange?.(comfyOnlyNodes, comfyOnlyEdges);
                  },
                  redo: () => {
                    setNodes(remainingNodes);
                    setEdges(remainingEdges);
                    onComfyNodesChange?.(nextComfyNodes);
                    onComfyEdgesChange?.(nextComfyEdges);
                    onWorkflowChange?.(nextComfyNodes, nextComfyEdges);
                  },
                });
              } else {
                const removalPlan = planMenuNodeRemoval(graphRef.current, nodeId);
                if (!removalPlan) return;
                const deletedNode = removalPlan.node;
                const deletedPosition = positionsRef.current[nodeId];
                const ok = await patchOps(`删除节点: ${nodeTitle}`, removalPlan.removeOps);
                if (ok) {
                  delete positionsRef.current[nodeId];
                  setSelectedNodeIds((ids) => ids.filter((id) => id !== nodeId));
                  selectedNodeIdsRef.current = selectedNodeIdsRef.current.filter((id) => id !== nodeId);
                  onSelectionChangeRef.current?.(selectedNodeIdsRef.current);
                  onInspectNodeRef.current?.(null);
                  if (deletedNode) onHistoryEntry?.({
                    label: `删除节点「${nodeTitle}」`,
                    undo: async () => {
                      const current = await api.getGraph(projectId);
                      await api.patchGraph(projectId, {
                        base_revision: current.revision,
                        note: `撤销删除节点: ${nodeTitle}`,
                        ops: removalPlan.restoreOps,
                      });
                      if (deletedPosition) await api.saveCanvasPositions(projectId, { [nodeId]: deletedPosition });
                      await load();
                    },
                    redo: async () => {
                      const current = await api.getGraph(projectId);
                      await api.patchGraph(projectId, { base_revision: current.revision, note: `重做删除节点: ${nodeTitle}`, ops: [{ op: "remove_node", node_id: nodeId }] });
                      await load();
                    },
                  });
                }
              }
            }
          }}
          onClose={() => setContextMenu(null)}
        />
      )}

    </div>
  );
});

CanvasInner.displayName = "CanvasInner";

export const CanvasWithHandle = forwardRef<CanvasHandle, CanvasProps>((props, ref) => {
  return (
    <ReactFlowProvider>
      <CanvasInner {...props} ref={ref} />
    </ReactFlowProvider>
  );
});

CanvasWithHandle.displayName = "CanvasWithHandle";

export const Canvas = CanvasWithHandle;
export default CanvasWithHandle;
