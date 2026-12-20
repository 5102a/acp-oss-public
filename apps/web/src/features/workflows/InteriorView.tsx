import { CanvasRoutingControls } from "../canvas/CanvasRoutingControls.tsx";
import { readCanvasRouting, type CanvasRoutingPreferences } from "@acp/sdk/canvas-routing";
import { CanvasLayoutControls } from "../canvas/CanvasLayoutControls.tsx";
import { CANVAS_EDGE_TYPES } from "../canvas/CanvasViewport.tsx";
import { canvasPositions } from "@acp/sdk/canvas-layout-documents";
import type { CanvasLayoutMode } from "@acp/sdk/canvas-layout";
import { api, formatApiError } from "../../api.ts";
import { avoidNodeOverlap, layoutCanvasNodes } from "@acp/sdk/canvas-layout";
import { Field, Inline, FormGrid, Button, Card, Checkbox, IconButton, Input, Select, StatusChip, Tabs, useSkin, useToast } from "../../design-system/index.ts";
import React, { useState, useEffect, useLayoutEffect, useMemo, useCallback, useRef } from "react";
import {
  ReactFlow,
  Background,
  MiniMap,
  BackgroundVariant,
  ReactFlowProvider,
  applyNodeChanges,
  applyEdgeChanges,
  addEdge,
  type Node,
  type Edge,
  type NodeChange,
  type EdgeChange,
  type Connection,
  type ReactFlowInstance,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import type { PortType, PortDirection } from "@acp/contract";
import type { WorkflowIOSchema, WorkflowIOPort, WorkflowIOBind } from "@acp/contract/workflows";
import {
  parseComfyWorkflow,
  buildComfyWorkflow,
  inferIOSchema,
  getBindKey,
  type ComfyWorkflowDoc,
  type ComfyNodeData,
} from "./comfy-workflow.ts";
import { ComfyNode } from "../../ComfyNode.tsx";
import ComfyWorkflowNode from "./ComfyWorkflowNode.tsx";
import type { HistoryEntry } from "../../useHistory.ts";

export interface InteriorViewProps {
  projectId: string;
  workflow: {
    workflow_id: string;
    name: string;
    doc: ComfyWorkflowDoc;
    io_schema: WorkflowIOSchema;
  };
  projectName?: string;
  onBack: () => void;
  onUpdate: (doc: ComfyWorkflowDoc, io_schema: WorkflowIOSchema) => Promise<void | boolean> | void;
  onHistoryEntry?: (entry: HistoryEntry) => void;
  targetNodeId?: string | null;
  onFocusHandled?: () => void;
  runMode?: "manual" | "agent";
}

const PORT_TYPES: { value: PortType; label: string }[] = [
  { value: "material.image", label: "素材 / 图像 (material.image)" },
  { value: "material.video", label: "素材 / 视频 (material.video)" },
  { value: "material.audio", label: "素材 / 音频 (material.audio)" },
  { value: "material.timeline", label: "素材 / 时间线 (material.timeline)" },
  { value: "material.subtitle", label: "素材 / 字幕 (material.subtitle)" },
  { value: "material.any", label: "素材 / 通用 (material.any)" },
  { value: "material.latent", label: "续接上下文 (material.latent)" },
  { value: "scalar.text", label: "标量 / 文本 (scalar.text)" },
  { value: "scalar.number", label: "标量 / 数值 (scalar.number)" },
];

function formatBindDisplay(bind: WorkflowIOBind): string {
  if (bind.kind === "artifact") {
    return `节点 #${bind.node_id} · 产物输出 (artifact)`;
  }
  if (bind.kind === "input") {
    return `节点 #${bind.node_id} · 输入槽位 [${bind.slot}]`;
  }
  return `节点 #${bind.node_id} · 参数控件 [${bind.widget_index}]`;
}

interface SlotItem {
  bindKey: string;
  isExposed: boolean;
  port: string;
  label: string;
  type: PortType;
  direction: PortDirection;
  required: boolean;
  advanced: boolean;
  bind: WorkflowIOBind;
  default?: unknown;
}

export function InteriorView(props: InteriorViewProps): JSX.Element {
  const { scheme } = useSkin();
  const { workflow, projectId, projectName, onBack, onUpdate: persistUpdate, onHistoryEntry, targetNodeId, onFocusHandled } = props;
  // ReactFlow nodes & edges parsed from ComfyWorkflowDoc
  const workflowIdentityRef = useRef(projectId + "/" + workflow.workflow_id);
  workflowIdentityRef.current = projectId + "/" + workflow.workflow_id;
  const pendingUpdate = useRef<Promise<unknown>>(Promise.resolve());
  const onUpdate = useCallback((doc: ComfyWorkflowDoc, io: WorkflowIOSchema) => {
    const owner = workflowIdentityRef.current;
    const operation = pendingUpdate.current.then(() => owner === workflowIdentityRef.current ? persistUpdate(doc, io) : false);
    pendingUpdate.current = operation.then(() => undefined, () => undefined);
    return operation;
  }, [persistUpdate]);
  const [nodes, setNodes] = useState<Node<ComfyNodeData>[]>([]);
  const [edges, setEdges] = useState<Edge[]>([]);
  const [routing, setRouting] = useState<CanvasRoutingPreferences>(() => readCanvasRouting());
  const [layoutMode, setLayoutMode] = useState<CanvasLayoutMode>("balanced");
  const [layoutLoading, setLayoutLoading] = useState(true);
  const workflowDocRef = useRef(workflow.doc);
  const flowRef = useRef<ReactFlowInstance<Node<ComfyNodeData>> | null>(null);
  const resizeStartRef = useRef<Map<string, { pos: number[]; size?: number[] | { 0: number; 1: number }; minHeight: number }>>(new Map());

  // Mapping sidebar state
  const [mappingOpen, setMappingOpen] = useState(true);
  const [filterTab, setFilterTab] = useState<"all" | "exposed" | "in" | "out" | "advanced">("all");
  const [searchQuery, setSearchQuery] = useState("");
  const toast = useToast();

  // Registered custom node types
  const nodeTypes = useMemo(
    () => ({
      comfy: ComfyWorkflowNode as any,
      comfyNode: ComfyNode as any,
    }),
    []
  );

  // Esc keyboard shortcut to return to orchestration
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onBack();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onBack]);

  // The view is independent from the workflow's pinned execution document.
  useEffect(() => {
    let disposed = false;
    workflowDocRef.current = workflow.doc; setLayoutLoading(true); setNodes([]);
    const parsed = parseComfyWorkflow(workflow.doc);
    void api.getCanvasDoc(projectId).then(result => {
      if (disposed) return;
      const view = result.doc.workflow_views?.[workflow.workflow_id], mode = view?.layout_mode ?? 'balanced';
      const initial = view?.positions ? parsed.nodes.map(n => { const p = view.positions?.[n.id]; return p ? { ...n, position: { x: p.x, y: p.y }, style: { ...n.style, width: p.width ?? n.style?.width, height: p.height ?? n.style?.height } } : n; }) : layoutCanvasNodes(parsed.nodes, parsed.edges, mode);
      setRouting(readCanvasRouting(view));
      setLayoutMode(mode); setNodes(avoidNodeOverlap(initial)); setEdges(parsed.edges); setLayoutLoading(false);
    }).catch(() => { if (!disposed) { setLayoutLoading(false); toast.show('读取工作流布局失败，请重新打开', { tone: 'danger' }); } });
    return () => { disposed = true; };
  }, [projectId, workflow.workflow_id, workflow.doc]);

  // Handle target node selection & highlight when requested
  useEffect(() => {
    if (!targetNodeId) return;
    setNodes((prevNodes) =>
      prevNodes.map((n) => ({
        ...n,
        selected: n.id === targetNodeId,
      }))
    );
    onFocusHandled?.();
  }, [targetNodeId, onFocusHandled]);
  // ReactFlow event handlers
  const onNodesChange = useCallback((changes: NodeChange[]) => {
    const moving = new Set(changes.filter(change => change.type === "position" || change.type === "dimensions").map(change => change.id));
    setNodes(nds => avoidNodeOverlap(applyNodeChanges(changes, nds) as Node<ComfyNodeData>[], moving));
  }, []);

  useLayoutEffect(() => {
    const safe = avoidNodeOverlap(nodes);
    if (safe.some((node, index) => node !== nodes[index])) setNodes(safe);
  }, [nodes]);

  const [layoutBusy, setLayoutBusy] = useState(false);
  const saveRouting = useCallback(async (value: CanvasRoutingPreferences) => {
    if (workflowIdentityRef.current !== projectId + '/' + workflow.workflow_id) throw new Error('走线所属工作流已切换');
    await pendingUpdate.current;
    if (workflowIdentityRef.current !== projectId + '/' + workflow.workflow_id) throw new Error('走线所属工作流已切换');
    await api.saveCanvasDoc(projectId, { workflow_views: { [workflow.workflow_id]: value } });
    if (workflowIdentityRef.current !== projectId + '/' + workflow.workflow_id) throw new Error('走线所属工作流已切换');
    setRouting(value);
  }, [projectId, workflow.workflow_id]);
  const changeRouting = async (value: CanvasRoutingPreferences) => {
    if (layoutBusy) return;
    setLayoutBusy(true); const before = routing;
    try {
      await saveRouting(value);
      onHistoryEntry?.({ label: '修改内部画布走线', undo: () => saveRouting(before), redo: () => saveRouting(value) });
      toast.show('连线样式已保存', { tone: 'ok' });
    } catch (error) { toast.show(formatApiError(error), { tone: 'danger' }); }
    finally { setLayoutBusy(false); }
  };
  const applyLayout = useCallback(async (next: Node<ComfyNodeData>[], mode: CanvasLayoutMode) => {
    if (workflowIdentityRef.current !== projectId + "/" + workflow.workflow_id) throw new Error("布局所属工作流已切换");
    await pendingUpdate.current;
    if (workflowIdentityRef.current !== projectId + "/" + workflow.workflow_id) throw new Error("布局所属工作流已切换");
    const doc = buildComfyWorkflow(avoidNodeOverlap(next), edges, workflowDocRef.current);
    await api.saveCanvasDoc(projectId, { workflow_views: { [workflow.workflow_id]: { positions: canvasPositions(next), layout_mode: mode } } });
    if (workflowIdentityRef.current !== projectId + "/" + workflow.workflow_id) throw new Error("布局所属工作流已切换");
    workflowDocRef.current = doc;
    setLayoutMode(mode);
    setNodes(avoidNodeOverlap(next));
    requestAnimationFrame(() => { void flowRef.current?.fitView({ padding: .27, maxZoom: 1.1, duration: 0 }); });
  }, [edges, projectId, workflow.workflow_id]);
  const optimizeLayout = async (mode: CanvasLayoutMode = layoutMode) => {
    if (layoutBusy) return;
    setLayoutBusy(true);
    const before = nodes, previousMode = layoutMode, after = layoutCanvasNodes(nodes, edges, mode);
    try {
      await applyLayout(after, mode);
      onHistoryEntry?.({ label: "自动优化内部画布布局", undo: () => applyLayout(before, previousMode), redo: () => applyLayout(after, mode) });
      toast.show("布局已保存", { tone: "ok" });
    } catch (error) { toast.show(formatApiError(error), { tone: "danger" }); }
    finally { setLayoutBusy(false); }
  };

  const handleInternalRename = useCallback((nodeId: string, title: string) => {
    const next = title.trim();
    if (!next) return;
    const nextNodes = nodes.map((node) => node.id === nodeId ? { ...node, data: { ...node.data, title: next } } : node);
    if (nextNodes.every((node, index) => node.data.title === nodes[index].data.title)) return;
    setNodes(nextNodes);
    onUpdate(buildComfyWorkflow(nextNodes, edges, workflow.doc), workflow.io_schema);
  }, [nodes, edges, workflow.doc, workflow.io_schema, onUpdate]);

  const persistInternalGeometry = useCallback(async (nodeId: string, pos: number[], size?: number[] | { 0: number; 1: number }) => {
    const currentDoc = workflowDocRef.current;
    const nextDoc: ComfyWorkflowDoc = {
      ...currentDoc,
      nodes: currentDoc.nodes.map((node) => {
        if (String(node.id) !== nodeId) return node;
        const nextNode = { ...node, pos: [...pos] };
        if (size === undefined) delete nextNode.size;
        else nextNode.size = Array.isArray(size) ? [...size] : { ...size };
        return nextNode;
      }),
    };
    const parsed = parseComfyWorkflow(nextDoc);
    const safe = avoidNodeOverlap(parsed.nodes, new Set([nodeId]));
    const safeDoc = buildComfyWorkflow(safe, edges, nextDoc);
    workflowDocRef.current = safeDoc;
    setNodes((previous) => safe.map((node) => ({
      ...node,
      selected: previous.find((item) => item.id === node.id)?.selected,
    })));
    await onUpdate(safeDoc, workflow.io_schema);
    requestAnimationFrame(() => { void flowRef.current?.fitView({ padding: .27, maxZoom: 1.1, duration: 0 }); });
  }, [onUpdate, workflow.io_schema, edges]);

  const handleInternalResizeStart = useCallback((nodeId: string, rect: { x: number; y: number; width: number; height: number }) => {
    const raw = workflowDocRef.current.nodes.find((node) => String(node.id) === nodeId);
    if (!raw) return;
    resizeStartRef.current.set(nodeId, {
      pos: [...raw.pos],
      size: Array.isArray(raw.size) ? [...raw.size] : raw.size ? { ...raw.size } : undefined,
      minHeight: Math.max(120, Math.ceil(rect.height)),
    });
  }, []);

  const handleInternalResize = useCallback((nodeId: string, rect: { x: number; y: number; width: number; height: number }) => {
    const before = resizeStartRef.current.get(nodeId);
    resizeStartRef.current.delete(nodeId);
    const raw = workflowDocRef.current.nodes.find((node) => String(node.id) === nodeId);
    if (!raw) return;
    const oldPos = before?.pos ?? [...raw.pos];
    const oldSize = before?.size ?? raw.size;
    const newPos = [Math.round(rect.x), Math.round(rect.y)];
    const newSize = [Math.max(180, Math.round(rect.width)), Math.max(before?.minHeight ?? 120, Math.round(rect.height))];
    if (oldPos[0] === newPos[0] && oldPos[1] === newPos[1] && Array.isArray(oldSize) && oldSize[0] === newSize[0] && oldSize[1] === newSize[1]) return;
    void persistInternalGeometry(nodeId, newPos, newSize).then(() => {
      onHistoryEntry?.({
        label: `缩放内部节点「${raw.title || raw.type}」`,
        undo: () => persistInternalGeometry(nodeId, oldPos, oldSize),
        redo: () => persistInternalGeometry(nodeId, newPos, newSize),
      });
    });
  }, [onHistoryEntry, persistInternalGeometry]);

  const visibleNodes = useMemo(() => nodes.map((node) => ({ ...node, data: { ...node.data, onRenameInternal: handleInternalRename, onResizeStart: (rect: { x: number; y: number; width: number; height: number }) => handleInternalResizeStart(node.id, rect), onResizeNode: (rect: { x: number; y: number; width: number; height: number }) => handleInternalResize(node.id, rect) } })), [nodes, handleInternalRename, handleInternalResizeStart, handleInternalResize]);

  const onEdgesChange = useCallback((changes: EdgeChange[]) => {
    setEdges((eds) => applyEdgeChanges(changes, eds));
  }, []);

  const onNodeDragStop = useCallback(
    (_event: any, _node: any) => {
      const updatedDoc = buildComfyWorkflow(nodes, edges, workflow.doc);
      onUpdate(updatedDoc, workflow.io_schema);
    },
    [nodes, edges, workflow.doc, workflow.io_schema, onUpdate]
  );
  const onConnect = useCallback(
    (connection: Connection) => {
      setEdges((eds) => {
        const nextEdges = addEdge({ ...connection, type: "default" }, eds);
        const updatedDoc = buildComfyWorkflow(nodes, nextEdges, workflow.doc);
        onUpdate(updatedDoc, workflow.io_schema);
        return nextEdges;
      });
    },
    [nodes, workflow.doc, workflow.io_schema, onUpdate]
  );

  // Discovered all candidate slots (inputs & outputs) from doc
  const candidateSlots: SlotItem[] = useMemo(() => {
    if (!workflow.doc) return [];
    const inferred = inferIOSchema(workflow.doc, workflow.io_schema);

    // Map of currently exposed ports by bindKey
    const exposedInputsMap = new Map<string, WorkflowIOPort>();
    for (const p of workflow.io_schema?.inputs || []) {
      exposedInputsMap.set(getBindKey(p.bind), p);
    }
    const exposedOutputsMap = new Map<string, WorkflowIOPort>();
    for (const p of workflow.io_schema?.outputs || []) {
      exposedOutputsMap.set(getBindKey(p.bind), p);
    }

    const items: SlotItem[] = [];
    const seenKeys = new Set<string>();

    // 1. Process candidate inputs
    for (const p of inferred.inputs) {
      const key = getBindKey(p.bind);
      seenKeys.add(key);
      const exposed = exposedInputsMap.get(key);
      items.push({
        bindKey: key,
        isExposed: Boolean(exposed),
        port: exposed ? exposed.port : p.port,
        label: exposed ? exposed.label : p.label,
        type: exposed ? exposed.type : p.type,
        direction: "in",
        required: exposed ? exposed.required : p.required,
        advanced: exposed ? exposed.advanced : p.advanced,
        bind: p.bind,
        default: exposed ? exposed.default : p.default,
      });
    }

    // 2. Process candidate outputs
    for (const p of inferred.outputs) {
      const key = getBindKey(p.bind);
      seenKeys.add(key);
      const exposed = exposedOutputsMap.get(key);
      items.push({
        bindKey: key,
        isExposed: Boolean(exposed),
        port: exposed ? exposed.port : p.port,
        label: exposed ? exposed.label : p.label,
        type: exposed ? exposed.type : p.type,
        direction: "out",
        required: exposed ? exposed.required : p.required,
        advanced: exposed ? exposed.advanced : p.advanced,
        bind: p.bind,
        default: exposed ? exposed.default : p.default,
      });
    }

    // 3. Keep any user-defined exposed ports that weren't detected by heuristic
    for (const p of workflow.io_schema?.inputs || []) {
      const key = getBindKey(p.bind);
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        items.push({
          bindKey: key,
          isExposed: true,
          port: p.port,
          label: p.label,
          type: p.type,
          direction: "in",
          required: p.required,
          advanced: p.advanced,
          bind: p.bind,
          default: p.default,
        });
      }
    }
    for (const p of workflow.io_schema?.outputs || []) {
      const key = getBindKey(p.bind);
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        items.push({
          bindKey: key,
          isExposed: true,
          port: p.port,
          label: p.label,
          type: p.type,
          direction: "out",
          required: p.required,
          advanced: p.advanced,
          bind: p.bind,
          default: p.default,
        });
      }
    }

    return items;
  }, [workflow.doc, workflow.io_schema]);

  // Count exposed ports
  const exposedCount = useMemo(() => {
    const inCount = workflow.io_schema?.inputs?.length || 0;
    const outCount = workflow.io_schema?.outputs?.length || 0;
    return inCount + outCount;
  }, [workflow.io_schema]);

  // Update a single slot item and push rebuilt io_schema to onUpdate
  const handleSlotChange = useCallback(
    (bindKey: string, patch: Partial<SlotItem>) => {
      const existingItem = candidateSlots.find((s) => s.bindKey === bindKey);
      if (!existingItem) return;

      const updated = { ...existingItem, ...patch };

      // Rebuild inputs and outputs arrays for WorkflowIOSchema
      const newInputs: WorkflowIOPort[] = [];
      const newOutputs: WorkflowIOPort[] = [];

      for (const slot of candidateSlots) {
        const item = slot.bindKey === bindKey ? updated : slot;
        if (!item.isExposed) continue;

        const portObj: WorkflowIOPort = {
          port: item.port.trim() || `port_${item.bindKey.replace(/[^a-zA-Z0-9_]/g, "_")}`,
          label: item.label.trim() || item.port,
          type: item.type,
          direction: item.direction,
          required: item.required,
          advanced: item.advanced,
          bind: item.bind,
          ...(item.default !== undefined ? { default: item.default } : {}),
        };

        if (item.direction === "out") {
          newOutputs.push(portObj);
        } else {
          newInputs.push(portObj);
        }
      }

      onUpdate(workflow.doc, { inputs: newInputs, outputs: newOutputs });
    },
    [candidateSlots, workflow.doc, onUpdate]
  );

  // Toggle expose switch for a slot
  const handleToggleExpose = useCallback(
    (bindKey: string, currentlyExposed: boolean) => {
      handleSlotChange(bindKey, { isExposed: !currentlyExposed });
    },
    [handleSlotChange]
  );

  // Re-infer all candidate ports
  const handleAutoInfer = useCallback(() => {
    if (!workflow.doc) return;
    const inferred = inferIOSchema(workflow.doc);
    onUpdate(workflow.doc, inferred);
    toast.show("已根据内层节点拓扑自动推导接口", { tone: "ok" });
  }, [workflow.doc, onUpdate, toast]);

  // Expose all slots
  const handleExposeAll = useCallback(() => {
    const newInputs: WorkflowIOPort[] = [];
    const newOutputs: WorkflowIOPort[] = [];

    for (const item of candidateSlots) {
      const portObj: WorkflowIOPort = {
        port: item.port.trim() || `port_${item.bindKey.replace(/[^a-zA-Z0-9_]/g, "_")}`,
        label: item.label.trim() || item.port,
        type: item.type,
        direction: item.direction,
        required: item.required,
        advanced: item.advanced,
        bind: item.bind,
        ...(item.default !== undefined ? { default: item.default } : {}),
      };
      if (item.direction === "out") {
        newOutputs.push(portObj);
      } else {
        newInputs.push(portObj);
      }
    }

    onUpdate(workflow.doc, { inputs: newInputs, outputs: newOutputs });
    toast.show("已暴露全部内层槽位", { tone: "ok" });
  }, [candidateSlots, workflow.doc, onUpdate, toast]);

  // Hide all slots
  const handleHideAll = useCallback(() => {
    onUpdate(workflow.doc, { inputs: [], outputs: [] });
    toast.show("已隐藏全部接口槽位", { tone: "info" });
  }, [workflow.doc, onUpdate, toast]);

  // Export JSON
  const handleExportJson = useCallback(() => {
    if (!workflow.doc) return;
    try {
      const jsonStr = JSON.stringify(workflow.doc, null, 2);
      const blob = new Blob([jsonStr], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${workflow.name || "comfy-workflow"}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      toast.show("内部工作流 JSON 已导出", { tone: "ok" });
    } catch {
      toast.show("工作流导出失败", { tone: "danger" });
    }
  }, [workflow.doc, workflow.name, toast]);

  // Filter slots
  const filteredSlots = useMemo(() => {
    return candidateSlots.filter((slot) => {
      // Tab filter
      if (filterTab === "exposed" && !slot.isExposed) return false;
      if (filterTab === "in" && slot.direction !== "in") return false;
      if (filterTab === "out" && slot.direction !== "out") return false;
      if (filterTab === "advanced" && !slot.advanced) return false;

      // Search filter
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase();
        const matchPort = slot.port.toLowerCase().includes(q);
        const matchLabel = slot.label.toLowerCase().includes(q);
        const matchKey = slot.bindKey.toLowerCase().includes(q);
        const matchType = slot.type.toLowerCase().includes(q);
        if (!matchPort && !matchLabel && !matchKey && !matchType) return false;
      }

      return true;
    });
  }, [candidateSlots, filterTab, searchQuery]);

  return (
    <div className="interior-view">
      {/* 1. Top Breadcrumb Bar */}
      <header className="interior-topbar">
        <Inline className="interior-topbar-start">
          <Button size="sm" icon="chevronLeft" onClick={onBack} title="返回顶层编排 (Esc)">
            <span>返回编排</span>
            <kbd className="interior-kbd">Esc</kbd>
          </Button>

          <span className="interior-crumbs-sep">/</span>

          {/* Breadcrumb Navigation */}
          <nav className="interior-crumbs" aria-label="面包屑导航">
            <span>{projectName || "项目"}</span>
            <span className="interior-crumbs-sep">/</span>
            <span>编排</span>
            <span className="interior-crumbs-sep">/</span>
            <span className="interior-crumbs-here">
              <span className="interior-crumbs-dot" />
              <span>{workflow.name || "工作流内部"}</span>
              <code className="interior-code">{workflow.workflow_id}</code>
            </span>
          </nav>
        </Inline>

        {/* Top Right Quick Actions */}
        <Inline className="interior-topbar-end" justify="end">
          <CanvasLayoutControls mode={layoutMode} busy={layoutBusy || layoutLoading} disabled={!nodes.length} onLayout={mode => void optimizeLayout(mode)} />
          <CanvasRoutingControls value={routing} busy={layoutBusy || layoutLoading} disabled={!nodes.length} onChange={value => void changeRouting(value)} />
          <Button size="sm" onClick={handleAutoInfer} title="根据内层节点重新推导接口">自动推导接口</Button>
          <Button size="sm" onClick={handleExportJson} title="导出 ComfyUI 内部工作流 JSON">导出 JSON</Button>
          <Button size="sm" variant={mappingOpen ? "primary" : "default"} onClick={() => setMappingOpen(!mappingOpen)} title="展开/收起接口映射侧板">
            接口映射 ({exposedCount})
          </Button>
        </Inline>
      </header>

      {/* 2. Main Stage Area */}
      <div className="interior-stage">
        {/* ComfyUI Interior ReactFlow Canvas */}
        <div className="interior-canvas">
          <ReactFlowProvider>
            <ReactFlow<Node<ComfyNodeData>>
              onInit={instance => { flowRef.current = instance; }}
              colorMode={scheme}
              nodes={visibleNodes}
              edges={edges.map(edge => ({ ...edge, type: "acpRoute", data: { ...edge.data, ...routing } }))}
              edgeTypes={CANVAS_EDGE_TYPES}
              nodesDraggable={!layoutBusy}
              nodesConnectable={!layoutBusy}
              nodeTypes={nodeTypes}
              onNodesChange={onNodesChange}
              onEdgesChange={onEdgesChange}
              onConnect={onConnect}
              onNodeDragStop={onNodeDragStop}
              fitView
              minZoom={0.15}
              maxZoom={2.5}
            >
              <Background variant={BackgroundVariant.Dots} gap={20} size={1.5} />
              <MiniMap
                ariaLabel="内部工作流小地图，拖动视口框移动画布"
                pannable
                zoomable
                position="bottom-left"
              />
            </ReactFlow>
          </ReactFlowProvider>
        </div>

        {/* 3. Right-hand Interface Mapping Side Panel */}
        {mappingOpen && (
          <aside className="interior-mapping-panel">
            {/* Header */}
            <Inline className="interior-mapping-head" justify="between">
              <div className="interior-mapping-title">
                <h2 className="interior-mapping-heading">接口映射 (I/O)</h2>
                <StatusChip tone="neutral">{exposedCount} 暴露</StatusChip>
              </div>
              <IconButton variant="quiet" size="sm" icon="x" onClick={() => setMappingOpen(false)} title="收起接口映射面板" aria-label="收起接口映射面板" />
            </Inline>

            {/* Filter Tabs & Search */}
            <div className="interior-mapping-tools">
              <Tabs
                aria-label="接口槽位筛选"
                value={filterTab}
                onChange={(value) => setFilterTab(value as typeof filterTab)}
                items={[
                  { value: "all", label: "全部", count: candidateSlots.length },
                  { value: "exposed", label: "已暴露", count: exposedCount },
                  { value: "in", label: "输入 (In)" },
                  { value: "out", label: "输出 (Out)" },
                  { value: "advanced", label: "高级参数" },
                ]}
              />

              <div className="interior-mapping-search">
                <Input
                  type="text"
                  placeholder="搜索端口 / 槽位 / 节点..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                />
                <Button size="sm" onClick={handleExposeAll} title="暴露全部槽位">全暴露</Button>
                <Button size="sm" onClick={handleHideAll} title="隐藏全部槽位">全隐藏</Button>
              </div>
            </div>

            {/* Slots List */}
            <div className="interior-mapping-list">
              {filteredSlots.length === 0 ? (
                <div className="interior-empty">未找到匹配的内层槽位</div>
              ) : (
                filteredSlots.map((slot) => {
                  return (
                    <Card key={slot.bindKey} variant="block" className="interior-slot" selected={slot.isExposed}>
                      {/* Slot Top Header: Toggle + Bind Target + Tags */}
                      <Inline className="interior-slot-head" justify="between">
                        <Checkbox
                          label={slot.isExposed ? "已暴露" : "未暴露"}
                          checked={slot.isExposed}
                          onCheckedChange={() => handleToggleExpose(slot.bindKey, slot.isExposed)}
                        />

                        <Inline className="interior-slot-tags">
                          <StatusChip tone="neutral" className={slot.direction === "in" ? "interior-dir-in" : "interior-dir-out"}>
                            {slot.direction === "in" ? "输入 (IN)" : "输出 (OUT)"}
                          </StatusChip>
                          {slot.advanced && <StatusChip tone="neutral">高级</StatusChip>}
                        </Inline>
                      </Inline>

                      {/* Binding Description */}
                      <div className="interior-slot-bind">{formatBindDisplay(slot.bind)}</div>

                      {/* Editable Fields (Active when exposed, or editable preview) */}
                      <FormGrid className="interior-slot-fields">
                        {/* Port Name */}
                        <Field className="interior-slot-row" label="端口名">

                          <Input
                            type="text"
                            value={slot.port}
                            onChange={(e) => handleSlotChange(slot.bindKey, { port: e.target.value })}
                            placeholder="唯一端口名"
                            disabled={!slot.isExposed}
                          />
                        </Field>

                        {/* Label */}
                        <Field className="interior-slot-row" label="展示名">

                          <Input
                            type="text"
                            value={slot.label}
                            onChange={(e) => handleSlotChange(slot.bindKey, { label: e.target.value })}
                            placeholder="UI 显示标签"
                            disabled={!slot.isExposed}
                          />
                        </Field>

                        {/* Type & Direction */}
                        <Field className="interior-slot-row" label="类型">

                          <Select
                            value={slot.type}
                            onValueChange={(e) =>
                              handleSlotChange(slot.bindKey, { type: e as PortType })}
                            disabled={!slot.isExposed}
                          >
                            {PORT_TYPES.map((pt) => (
                              <option key={pt.value} value={pt.value}>
                                {pt.label}
                              </option>
                            ))}
                          </Select>
                        </Field>

                        {/* Direction & Required */}
                        <Inline className="interior-slot-split" justify="between">
                          <Field className="interior-slot-row" label="方向">

                            <Select
                              value={slot.direction}
                              onValueChange={(e) =>
                                handleSlotChange(slot.bindKey, {
                                  direction: e as PortDirection,
                                })}
                              disabled={!slot.isExposed}
                            >
                              <option value="in">输入 (in)</option>
                              <option value="out">输出 (out)</option>
                            </Select>
                          </Field>

                          <Checkbox
                            label="必填 (required)"
                            checked={slot.required}
                            onCheckedChange={(e) =>
                              handleSlotChange(slot.bindKey, { required: e })}
                            disabled={!slot.isExposed}
                          />
                        </Inline>
                      </FormGrid>
                    </Card>
                  );
                })
              )}
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}

export default InteriorView;
