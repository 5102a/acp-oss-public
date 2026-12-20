import { createReadCoordinator } from "./features/sop-wizard/read-coordinator.ts";
import { DescriptionList, Inline, Stack, Button, Card, Dialog, Drawer, DrawerSection, EmptyState, Loading, StatusChip } from "./design-system/index.ts";
import { useNotify } from "./features/canvas/notify.ts";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { LazySuspense } from "./lazy-recovery.tsx";
import {
  api,
  formatApiError,
  type Project,
  type ProjectBaseline,
  type WorkItem,
  type MaterialBinding,
  type MaterialDescriptor,
  type GraphNodeView,
  type ProjectGraphView,
} from "./api.ts";
import {
  listUnifiedMaterials,
  materialSearchText,
  materialReferenceKind,
  materialThumbUrl,
  materialPreviewInfo,
  registerCanvasMaterial,
  type UnifiedMaterialItem,
  type SubjectView,
} from "./api.ts";
import type { GraphPatchOp, GraphPort } from "@acp/contract";
const InteriorView = React.lazy(() => import("./features/workflows/InteriorView.tsx"));
import type { CanvasHandle, CanvasStatus } from "./features/canvas/Canvas.tsx";
const CanvasWithHandle = React.lazy(() => import("./features/canvas/Canvas.tsx"));
import { isRunnableNodeKind } from "./features/node-ops/run-policy.ts";
import { LeftRail, type PanelId } from "./LeftRail.tsx";
import { NodeLibraryPanel } from "./NodeLibraryPanel.tsx";
import { QueuePanel } from "./features/tasks/QueuePanel.tsx";
import { HistoryPanel } from "./features/tasks/HistoryPanel.tsx";
const ArchivedProjectView = React.lazy(() => import("./features/projects/ArchivedProjectView.tsx").then(module => ({ default: module.ArchivedProjectView })));
import "./features/projects/archived-project.css";
const HomeShell = React.lazy(() => import("./HomeShell.tsx").then((module) => ({ default: module.HomeShell })));
import {
  BaselineProposalPanel,
} from "./features/projects/BaselineProposalPanel.tsx";
import { TopMenuBar } from "./TopMenuBar.tsx";
import {
  canonicalizeNewNode,
  ioSchemaToPorts,
  visibleCatalog,
  type NodeTemplate,
} from "./node-catalog.ts";
const TemplateTools = React.lazy(() => import("./TemplateTools.tsx").then(module => ({ default: module.TemplateTools })));
import { LegacyMigrationModal } from "./LegacyMigrationModal.tsx";
import type { CanvasTemplate } from "./templates/index.ts";
const NodeOpsPanel = React.lazy(() => import("./NodeOpsPanel.tsx").then((module) => ({ default: module.NodeOpsPanel })));
import { ProjectDeleteDialog } from "./features/projects/ProjectDeleteDialog.tsx";
import { useHistory, type HistoryEntry } from "./useHistory.ts";
import { canvasPath, homePath, parseAppRoute, type HomeSection } from "./app-route.ts";
import { buildCanonicalConfigEdit, isNodePresentationField } from "./node-config-write.ts";
import { useAppNavigation } from "./features/navigation/useAppNavigation.ts";
import { useProjectResources } from "./features/projects/useProjectResources.ts";
import { useWorkflowWorkspace } from "./features/workflows/useWorkflowWorkspace.ts";
import "./layout.css";
import { useWorkbenchCapabilities } from "./features/workbench/useWorkbenchCapabilities.ts";
export function StudioApp({ initialSubject }: { initialSubject?: SubjectView } = {}): JSX.Element {
  const nodeConfigWriteQueueRef = useRef(new Map<string, Promise<void>>());
  const queueNodeConfigWrite = useCallback((nodeId: string, task: () => Promise<void>): Promise<void> => {
    const previous = nodeConfigWriteQueueRef.current.get(nodeId) ?? Promise.resolve();
    const operation = previous.then(task);
    const settled = operation.then(() => undefined, () => undefined);
    nodeConfigWriteQueueRef.current.set(nodeId, settled);
    void settled.then(() => {
      if (nodeConfigWriteQueueRef.current.get(nodeId) === settled) nodeConfigWriteQueueRef.current.delete(nodeId);
    });
    return operation;
  }, []);
  const { view, setView, homeSection, setHomeSection, currentProjectId, selectProject, goHome } = useAppNavigation(
    (id) => { setInteriorNodeId(null); setInteriorWorkflow(null); if (id) void refreshWorkflows(id); },
    () => { setInteriorNodeId(null); setInteriorWorkflow(null); },
  );
  const studioProjectId = view === 'studio' ? currentProjectId : null;
  // The right drawer is declared before the project resources: the baseline is only read while its drawer is open.
  const [activeDrawer, setActiveDrawer] = useState<"baseline" | "assets" | null>(null);
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const resources = useProjectResources(currentProjectId, view, homeSection, activeDrawer === "baseline", projectMenuOpen);
  const { projects, currentProject, baseline, baselineChecked, bindings, materials, queueCount, runningCount,
    skills, refreshProjects, refreshProjectResources, refreshSkills } = resources;
  useEffect(() => { document.documentElement.dataset.surface = view === 'home' || currentProject?.status === 'archived' ? 'home' : 'studio'; }, [view, currentProject?.status]);
  const projectScopeRef = useRef({ id: studioProjectId, generation: 0 });
  if (projectScopeRef.current.id !== studioProjectId) projectScopeRef.current = { id: studioProjectId, generation: projectScopeRef.current.generation + 1 };
  const nodeGenerationRef = useRef(new Map<string, number>());

  // 2. Workbench panels & drawer state
  const [activePanel, setActivePanel] = useState<PanelId | null>(null);
  useEffect(() => {
    if (!activePanel) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setActivePanel(null);
    };
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [activePanel]);
  // 3. Modals state
  const [projectToDelete, setProjectToDelete] = useState<Project | null>(null);
  const [projectDeleteBusy, setProjectDeleteBusy] = useState(false);

  // 4. Canvas handles, status, and telemetry
  const canvasRef = useRef<CanvasHandle>(null);
  const [canvasKey, setCanvasKey] = useState<number>(0);
  const history = useHistory(50);
  const nodePositionsRef = useRef<Record<string, { x: number; y: number }>>({});
  const lastBatchRunRef = useRef<number>(0);
  // Which creation entries have a ready route (read once and cached, never polled). The local GPU is an option only when the Runtime has it on.
  const capabilities = useWorkbenchCapabilities({ enabled: view !== "home" });
  const [canvasStatus, setCanvasStatus] = useState<CanvasStatus>({
    zoom: 1,
    nodes: 0,
    edges: 0,
    revision: 0,
    running: false,
    selected: 0,
  });
  // Results are toasts (design system): the old status line and its timers are gone; `undefined` clears nothing.
  const notify = useNotify();
  const setStatusMessage = useCallback((message?: string) => { if (message) notify(message); }, [notify]);
  const [busy, setBusy] = useState<boolean>(false);

  // 5. Node selection & inspection cache
  const [selectedNodeIds, setSelectedNodeIds] = useState<string[]>([]);
  const [inspectingNodeId, setInspectingNodeId] = useState<string | null>(null);
  const [graphCache, setGraphCache] = useState<ProjectGraphView | null>(null);
  // 5b. Template Gallery & Advanced Inspector drawer state
  const [templateGalleryOpen, setTemplateGalleryOpen] = useState<boolean>(false);
  const [legacyMigrationOpen, setLegacyMigrationOpen] = useState<boolean>(false);
  const [templateManagementOpen, setTemplateManagementOpen] = useState<boolean>(false);
  const [templateToolsLoaded, setTemplateToolsLoaded] = useState(false);

  // 6. Project sub-resources (baseline, materials, bindings)

  // Fetch project graph cache for inspector lookups
  const graphReadSequence = useRef(0);
  const refreshGraph = useCallback(async (projId: string) => {
    const owner = projectScopeRef.current, sequence = ++graphReadSequence.current;
    try {
      const g = await api.getGraph(projId);
      if (owner === projectScopeRef.current && owner.id === projId && sequence === graphReadSequence.current) setGraphCache(g);
    } catch (err) {
      console.error("Failed to load graph cache", err);
    }
  }, []);


  const workflowFeature = useWorkflowWorkspace({ projectId: studioProjectId, projectName: currentProject?.name, graphCache, projectScopeRef, history, canvasRef, nodePositionsRef, setGraphCache, refreshGraph, setCanvasKey, setSelectedNodeIds, setInspectingNodeId, setStatusMessage });
  const { comfyNodes, comfyEdges, hasWorkflow, workflowCatalog, interiorNodeId, interiorWorkflow, interiorTargetNodeId,
    setComfyNodes, setComfyEdges, comfyNodesRef, comfyEdgesRef, setInteriorNodeId, setInteriorWorkflow, setInteriorTargetNodeId,
    refreshWorkflows, queueSaveWorkflowDoc, flushBeforeLayout, handleComfyLayoutChange, handleComfyNodesChange, handleComfyEdgesChange, handleWorkflowChange,
    importWorkflowIntoGraph, handleImportWorkflowContent, handleImportWorkflowFile, handleFoldIsland, handleOpenInterior, handleInteriorUpdate, handleExportWorkflow } = workflowFeature;

  useEffect(() => {
    history.clear();
  }, [currentProjectId, history.clear]);

  useEffect(() => {
    const handleUndoRedoKeys = (e: KeyboardEvent) => {
      // event.target 为 INPUT/TEXTAREA/contentEditable 时不拦截
      const target = e.target as HTMLElement | null;
      if (target) {
        const tagName = target.tagName;
        if (
          tagName === "INPUT" ||
          tagName === "TEXTAREA" ||
          target.isContentEditable ||
          target.getAttribute?.("contenteditable") === "true"
        ) {
          return;
        }
      }

      const isMac = typeof navigator !== "undefined" && /(Mac|iPhone|iPod|iPad)/i.test(navigator.platform);
      const cmdOrCtrl = isMac ? e.metaKey : e.ctrlKey;

      if (cmdOrCtrl && !e.altKey) {
        // Redo: Ctrl+Shift+Z or Ctrl+Y
        if (
          (e.shiftKey && (e.key === "z" || e.key === "Z")) ||
          (!e.shiftKey && (e.key === "y" || e.key === "Y"))
        ) {
          e.preventDefault();
          if (history.canRedo && !busy) {
            void history.redo();
          }
          return;
        }
        // Undo: Ctrl+Z
        if (!e.shiftKey && (e.key === "z" || e.key === "Z")) {
          e.preventDefault();
          if (history.canUndo && !busy) {
            void history.undo();
          }
          return;
        }
      }
    };

    window.addEventListener("keydown", handleUndoRedoKeys);
    return () => window.removeEventListener("keydown", handleUndoRedoKeys);
  }, [history.undo, history.redo, history.canUndo, history.canRedo, busy]);



  const handleUseTemplate = useCallback(
    async (template: CanvasTemplate) => {
      if (template.payload.kind === "blank") {
        setTemplateGalleryOpen(false);
        setStatusMessage("已切换至空白画布");
        return;
      }

      if (template.payload.kind === "workflow") {
        setTemplateGalleryOpen(false);
        await importWorkflowIntoGraph(
          template.payload.workflowJson,
          { x: 300, y: 200 },
          template.payload.name
        );
        return;
      }

      if (template.payload.kind === "catalog") {
        setTemplateGalleryOpen(false);
        if (!currentProjectId) {
          setStatusMessage("请先选择或创建一个项目");
          return;
        }

        const allTemplates: NodeTemplate[] = [];
        for (const cat of workflowCatalog) {
          allTemplates.push(...cat.items);
        }

        const prevGraph = graphCache || (await api.getGraph(currentProjectId));
        const prevNodeIds = new Set(prevGraph.nodes.map((n) => n.id));

        const items = template.payload.items;
        for (let i = 0; i < items.length; i++) {
          const itemKey = items[i];
          const tmpl = allTemplates.find((t) => t.key === itemKey);
          if (tmpl && canvasRef.current) {
            await canvasRef.current.addNodeFromTemplate(tmpl, {
              x: 180 + i * 320,
              y: 200,
            });
          }
        }

        const updatedGraph = await api.getGraph(currentProjectId);
        setGraphCache(updatedGraph);
        const newNodes = updatedGraph.nodes.filter((n) => !prevNodeIds.has(n.id));
        const newPositions: Record<string, { x: number; y: number }> = {};
        for (const n of newNodes) {
          if (updatedGraph.canvas?.positions?.[n.id]) {
            newPositions[n.id] = updatedGraph.canvas.positions[n.id];
          }
        }

        if (newNodes.length > 0) {
          const doRemoveBatch = async () => {
            if (!currentProjectId) return;
            const cur = await api.getGraph(currentProjectId);
            await api.patchGraph(currentProjectId, {
              base_revision: cur.revision,
              note: `撤销模板: ${template.title}`,
              ops: newNodes.map((n) => ({ op: "remove_node", node_id: n.id })),
            });
            await refreshGraph(currentProjectId);
            setCanvasKey((prev) => prev + 1);
          };

          const doReAddBatch = async () => {
            if (!currentProjectId) return;
            const cur = await api.getGraph(currentProjectId);
            await api.patchGraph(currentProjectId, {
              base_revision: cur.revision,
              note: `恢复模板: ${template.title}`,
              ops: newNodes.map((n) => ({ op: "add_node", node: n })),
            });
            if (Object.keys(newPositions).length > 0) {
              await api.saveCanvasPositions(currentProjectId, newPositions);
            }
            await refreshGraph(currentProjectId);
            setCanvasKey((prev) => prev + 1);
          };

          history.push({
            label: `应用模板「${template.title}」`,
            undo: async () => {
              await doRemoveBatch();
            },
            redo: async () => {
              await doReAddBatch();
            },
          });
        }

        setStatusMessage(`已加载「${template.title}」预制节点集合`);
      }
    },
    [importWorkflowIntoGraph, currentProjectId, workflowCatalog, refreshGraph, graphCache, history]
  );
  useEffect(() => {
    if (!studioProjectId) { setGraphCache(null); return; }
    const reader = createReadCoordinator({ read: () => refreshGraph(studioProjectId), onData: () => {}, onError: () => {} });
    const poll = () => { if (!document.hidden) void reader.run(); };
    poll();
    const timer = setInterval(poll, 6000);
    document.addEventListener("visibilitychange", poll); window.addEventListener("focus", poll);
    return () => { reader.dispose(); graphReadSequence.current++; clearInterval(timer); document.removeEventListener("visibilitychange", poll); window.removeEventListener("focus", poll); };
  }, [studioProjectId, refreshGraph]);

  // Selected node formatted for NodeOpsPanel contract
  const selectedNodeForOps = useMemo(() => {
    const targetId = inspectingNodeId;
    if (!targetId) return null;

    if (graphCache?.nodes) {
      const acpNode = graphCache.nodes.find((n) => n.id === targetId);
      if (acpNode) {
        return {
          id: acpNode.id,
          material_id: acpNode.material_id,
          kind: acpNode.kind || "node",
          title: (acpNode as any).title || (acpNode.params?.title as string) || acpNode.id,
          params: (acpNode.params as Record<string, unknown>) || {},
          config: acpNode.config as Record<string, unknown> | undefined,
          surface: "graph" as const,
          data: {
            ...(acpNode as any),
            subject_id: (acpNode.params as any)?.subject_id,
          },
        };
      }
    }

    const comfy = comfyNodes.find((n) => n.id === targetId);
    if (comfy) {
      const data = comfy.data as any;
      return {
        id: comfy.id,
        kind: data?.kind || comfy.type || "comfy",
        title: data?.title || data?.name || comfy.id,
        params: (data?.params as Record<string, unknown>) || (data?.widgets_values ? { widgets: data.widgets_values } : {}),
        surface: "workflow" as const,
        data: data || {},
      };
    }

    return null;
  }, [inspectingNodeId, graphCache, comfyNodes]);

  useEffect(() => {
    if (!selectedNodeForOps) return;
    const frame = requestAnimationFrame(() => {
      const panel = document.querySelector<HTMLElement>(".studio .nop-panel");
      if (panel) canvasRef.current?.ensureNodePanelVisible(selectedNodeForOps.id, panel.offsetWidth, panel.offsetHeight);
    });
    return () => cancelAnimationFrame(frame);
  }, [selectedNodeForOps?.id]);

  // layoutMode: a canvas with no nodes is "empty" (template gallery in the middle), otherwise "working"
  const hasCanvasNodes = Boolean(
    (graphCache?.nodes && graphCache.nodes.length > 0) ||
    comfyNodes.length > 0
  );
  const layoutMode: "empty" | "working" = hasCanvasNodes ? "working" : "empty";
  const libraryCatalog = useMemo(() => visibleCatalog(workflowCatalog, capabilities.localGpuEnabled), [workflowCatalog, capabilities.localGpuEnabled]);

  // Handlers for Canvas and Agent coordination
  const handleSelectionChange = useCallback((nodeIds: string[]) => {
    setSelectedNodeIds(nodeIds);
    setInspectingNodeId((current) => nodeIds.length === 0 ? current : current && nodeIds.length === 1 && nodeIds[0] === current ? current : null);
  }, []);

  const handleInspectNode = useCallback((nodeId: string | null) => {
    setInspectingNodeId(nodeId);
  }, []);

  const handleRenameNodeOps = useCallback(
    async (id: string, title: string) => {
      if (graphCache?.nodes.some((n) => n.id === id)) {
        if (!currentProjectId) return;
        const targetNode = graphCache.nodes.find((n) => n.id === id);
        const oldTitle = targetNode?.title || id;
        if (oldTitle === title) return;

        const applyGraphRename = async (t: string) => {
          if (!currentProjectId) return;
          const curGraph = await api.getGraph(currentProjectId);
          await api.patchGraph(currentProjectId, {
            base_revision: curGraph.revision,
            note: `重命名节点: ${t}`,
            ops: [{ op: "rename_node", node_id: id, title: t }],
          });
          await refreshGraph(currentProjectId);
          setCanvasKey((prev) => prev + 1);
        };

        try {
          await applyGraphRename(title);
          history.push({
            label: `重命名节点「${title}」`,
            undo: async () => {
              await applyGraphRename(oldTitle);
            },
            redo: async () => {
              await applyGraphRename(title);
            },
          });
        } catch (err: any) {
          console.error("Failed to rename graph node", err);
        }
        return;
      }

      const comfyTarget = comfyNodes.find((n) => n.id === id);
      const oldComfyTitle = (comfyTarget?.data as any)?.title || comfyTarget?.data?.raw?.title || id;
      if (oldComfyTitle === title) return;

      const applyComfyRename = (t: string) => {
        setComfyNodes((prev) => {
          const next = prev.map((n) => {
            if (n.id !== id) return n;
            return {
              ...n,
              data: {
                ...n.data,
                title: t,
              },
            };
          });
          comfyNodesRef.current = next;
          queueSaveWorkflowDoc(next, comfyEdgesRef.current);
          return next;
        });
      };

      applyComfyRename(title);
      history.push({
        label: `重命名节点「${title}」`,
        undo: () => applyComfyRename(oldComfyTitle),
        redo: () => applyComfyRename(title),
      });
    },
    [graphCache, currentProjectId, refreshGraph, queueSaveWorkflowDoc, history, comfyNodes]
  );

  const handleEditParamOps = useCallback(
    async (id: string, param: string, value: unknown) => {
      if (graphCache?.nodes.some((n) => n.id === id)) {
        if (!currentProjectId) return;
        const targetNode = graphCache.nodes.find((n) => n.id === id);
        const oldValue = (targetNode?.params as any)?.[param];
        if (oldValue === value && !targetNode?.config) return;

        if (targetNode?.config && targetNode.type_id && !isNodePresentationField(param)) {
          try {
            await queueNodeConfigWrite(id, async () => {
              const curGraph = await api.getGraph(currentProjectId);
              const currentNode = curGraph.nodes.find((item) => item.id === id);
              if (!currentNode?.config || !currentNode.type_id) throw new Error(`节点 ${id} 已不存在或配置已变化`);
              const typeId = currentNode.type_id;
              const before = structuredClone(currentNode.config);
              const edits: Record<string, unknown> = { [param]: value };
              if (typeId === "workflow.new" && param === "workflow_revision") {
                const workflowId = String(currentNode.config.workflow_id ?? "");
                if (!workflowId) throw new Error("工作流节点缺少 workflow_id");
                const workflow = await api.getWorkflow(currentProjectId, workflowId, Number(value));
                edits.io_schema = workflow.io_schema;
              }
              const after = buildCanonicalConfigEdit(currentNode, edits);
              if (!after || JSON.stringify(after) === JSON.stringify(before)) return;
              const applySnapshot = async (config: Record<string, unknown>, note: string) => {
                const graph = await api.getGraph(currentProjectId);
                await api.patchGraph(currentProjectId, { base_revision: graph.revision, note, ops: [{
                  op: "set_node_config", node_id: id, type_id: typeId, config_version: 1, config,
                }] });
                await refreshGraph(currentProjectId);
                await canvasRef.current?.refresh();
              };
              await applySnapshot(after, `更新节点配置 ${param}`);
              history.push({ label: `更新参数「${param}」`, undo: () => applySnapshot(before, `撤销节点配置 ${param}`), redo: () => applySnapshot(after, `重做节点配置 ${param}`) });
            });
          } catch (err) {
            console.error("Failed to update typed node config", err);
            setStatusMessage(`更新节点参数失败：${formatApiError(err)}`);
          }
          return;
        }

        const applyGraphParam = async (val: unknown) => {
          if (!currentProjectId) return;
          const curGraph = await api.getGraph(currentProjectId);
          const currentNode = curGraph.nodes.find((item) => item.id === id);
          if (!currentNode) throw new Error(`节点 ${id} 已不存在`);
          const ops: GraphPatchOp[] = [val === undefined
            ? { op: "unbind_param", node_id: id, param }
            : { op: "bind_param", node_id: id, param, value: val }];
          const typeId = String(currentNode.params?.type_id ?? "");
          if (param === "preferred_backend" && (typeId === "material.image" || typeId === "material.video")) {
            const backend = String(val ?? "runninghub");
            const mode = String(currentNode.params?.mode ?? "import");
            const profile = typeId === "material.video"
              ? backend === "runninghub" ? "runninghub.h3.workflow" : "video.h3.standard"
              : backend === "runninghub" ? "runninghub.workflow" : mode === "image_to_image" ? "qwen.i2i" : mode === "image_edit" ? "image-edit.qwen.standard" : "krea.turbo";
            ops.push({ op: "bind_param", node_id: id, param: "profile_ref", value: profile });
          }
          if ((typeId === "tool.image.grid" && (param === "rows" || param === "columns")) ||
              (typeId === "tool.video.frames" && param === "count")) {
            const rows = Number(param === "rows" ? val : currentNode.params?.rows ?? 2);
            const columns = Number(param === "columns" ? val : currentNode.params?.columns ?? 2);
            const outputCount = typeId === "tool.image.grid" ? rows * columns : Number(val);
            if (!Number.isInteger(outputCount) || outputCount < 1 || outputCount > 9 ||
                (typeId === "tool.image.grid" && (!Number.isInteger(rows) || !Number.isInteger(columns) || rows < 1 || columns < 1))) {
              throw new Error("编号输出端口需要 1–9 个，请调整行列数或抽帧数量");
            }
            const prefix = typeId === "tool.image.grid" ? "cell" : "frame";
            const ports = [
              ...currentNode.ports.filter((port) => port.direction === "in").map((port) => ({ ...port, kind: port.kind as GraphPort["kind"] })),
              ...Array.from({ length: outputCount }, (_, index) => ({ name: `${prefix}_${index + 1}`, kind: "material.image" as const, direction: "out" as const, required: false })),
            ];
            ops.push({ op: "set_ports", node_id: id, ports });
          }
          if (typeId === "material.image" && (param === "mode" || param === "edit_scene" || param === "ref_count")) {
            const mode = String(param === "mode" ? val ?? "import" : currentNode.params?.mode ?? "import");
            const editScene = String(param === "edit_scene" ? val ?? "instruct" : currentNode.params?.edit_scene ?? "instruct");
            if (!["import", "text_to_image", "image_to_image", "image_edit"].includes(mode)) throw new Error("不支持的图片模式");
            if (mode === "text_to_image" || mode === "image_to_image" || mode === "image_edit") {
              // Image-to-image and editing have no cloud route on the canvas, so they use the local GPU; text-to-image starts on the cloud.
              const backend = mode === "text_to_image" ? String(currentNode.params?.preferred_backend ?? "runninghub") : "comfyui";
              const profile = backend === "runninghub" ? "runninghub.workflow" : mode === "image_to_image" ? "qwen.i2i" : mode === "image_edit" ? "image-edit.qwen.standard" : "krea.turbo";
              ops.push({ op: "bind_param", node_id: id, param: "profile_ref", value: profile });
              const defaultWorkflow = mode === "text_to_image"
                ? "krea2_turbo_t2i_i2i"
                : (editScene === "multi_ref" || editScene === "head_swap" || editScene === "outfit_swap")
                  ? "qwen_edit_multi_ref"
                  : "qwen_edit_basic";
              if (param === "mode" || !currentNode.params?.workflow_id) {
                ops.push({ op: "bind_param", node_id: id, param: "workflow_id", value: defaultWorkflow });
              }
              if (!Number.isInteger(currentNode.params.width)) ops.push({ op: "bind_param", node_id: id, param: "width", value: 512 });
              if (!Number.isInteger(currentNode.params.height)) ops.push({ op: "bind_param", node_id: id, param: "height", value: 512 });
            }
            if (mode !== "text_to_image" && currentNode.params.preferred_backend === "runninghub") ops.push({ op: "bind_param", node_id: id, param: "preferred_backend", value: "comfyui" });
            const ports: GraphPort[] = [];
            if (mode !== "import") ports.push({ name: "text", kind: "scalar.text", direction: "in", required: false });
            if (mode === "image_to_image") {
              ports.push({ name: "image", kind: "material.image", direction: "in", required: true });
            } else if (mode === "image_edit") {
              if (editScene === "head_swap" || editScene === "outfit_swap") {
                ports.push({ name: "image", kind: "material.image", direction: "in", required: true });
                ports.push({ name: "ref_image", kind: "material.image", direction: "in", required: true });
              } else if (editScene === "multi_ref") {
                const count = Number(currentNode.params?.ref_count ?? 2);
                ports.push({ name: "image", kind: "material.image", direction: "in", required: true });
                if (count <= 2) {
                  ports.push({ name: "ref_image", kind: "material.image", direction: "in", required: true });
                } else {
                  for (let i = 1; i < count; i++) {
                    ports.push({ name: `ref_image_${i}`, kind: "material.image" as const, direction: "in" as const, required: false });
                  }
                }
              } else {
                ports.push({ name: "image", kind: "material.image", direction: "in", required: true });
              }
            }
            ports.push({ name: "image", kind: "material.image", direction: "out", required: false });
            ops.push({ op: "set_ports", node_id: id, ports });
          }
          if (typeId === "material.audio" && ["mode", "music_task", "music_model", "reference_audio_material_id"].includes(param)) {
            const mode = String(param === "mode" ? val ?? "import" : currentNode.params?.mode ?? "import");
            if (!["import", "tts", "music"].includes(mode)) throw new Error("不支持的音频模式");
            const ports: GraphPort[] = [];
            if (mode === "tts" || mode === "music") ports.push({ name: "text", kind: "scalar.text", direction: "in", required: false });
            const task = param === "music_task" ? val : currentNode.params.music_task;
            const model = param === "music_model" ? val : currentNode.params.music_model;
            const referenceAudio = param === "reference_audio_material_id" ? val : currentNode.params.reference_audio_material_id;
            if (mode === "music" && (task === "remix" || task === undefined && model === "mulacover")) ports.push({ name: "reference_audio", kind: "material.audio", direction: "in", required: !referenceAudio });
            ports.push({ name: "audio", kind: "material.audio", direction: "out", required: false });
            ops.push({ op: "set_ports", node_id: id, ports });
          }
          if (typeId === "material.video" && param === "mode") {
            const mode = String(val ?? "import");
            if (!["import", "first_frame_to_video"].includes(mode)) throw new Error("不支持的视频模式");
            const ports: GraphPort[] = [];
            if (mode === "first_frame_to_video") {
              ops.push({ op: "bind_param", node_id: id, param: "profile_ref", value: "video.h3.standard" });
              if (!Number.isInteger(currentNode.params.width)) ops.push({ op: "bind_param", node_id: id, param: "width", value: 768 });
              if (!Number.isInteger(currentNode.params.height)) ops.push({ op: "bind_param", node_id: id, param: "height", value: 432 });
              if (!Number.isInteger(currentNode.params.length)) ops.push({ op: "bind_param", node_id: id, param: "length", value: 124 });
              if (!Number.isInteger(currentNode.params.runninghub_duration_seconds)) ops.push({ op: "bind_param", node_id: id, param: "runninghub_duration_seconds", value: 5 });
              ports.push({ name: "text", kind: "scalar.text", direction: "in", required: false });
              ports.push({ name: "first_frame", kind: "material.image", direction: "in", required: true });
            }
            ports.push({ name: "video", kind: "material.video", direction: "out", required: false });
            ops.push({ op: "set_ports", node_id: id, ports });
          }
          if (currentNode.kind === "workflow" && param === "workflow_revision") {
            const workflowId = String(currentNode.params.workflow_id ?? "");
            if (!workflowId) throw new Error("工作流节点缺少 workflow_id");
            const workflow = await api.getWorkflow(currentProjectId, workflowId, Number(val));
            ops.push({ op: "bind_param", node_id: id, param: "io_schema", value: workflow.io_schema });
            ops.push({ op: "set_ports", node_id: id, ports: ioSchemaToPorts(workflow.io_schema).map((port) => ({ ...port, kind: port.kind as GraphPort["kind"] })) });
          }
          await api.patchGraph(currentProjectId, {
            base_revision: curGraph.revision,
            note: `更新参数 ${param}`,
            ops,
          });
          await refreshGraph(currentProjectId);
          await canvasRef.current?.refresh();
        };

        try {
          await applyGraphParam(value);
          history.push({
            label: `更新参数「${param}」`,
            undo: async () => {
              await applyGraphParam(oldValue);
            },
            redo: async () => {
              await applyGraphParam(value);
            },
          });
        } catch (err: any) {
          console.error("Failed to update node param", err);
          setStatusMessage(`更新节点参数失败：${formatApiError(err)}`);
        }
        return;
      }

      const comfyTarget = comfyNodes.find((n) => n.id === id);
      const oldComfyValue = (comfyTarget?.data as any)?.params?.[param];
      if (oldComfyValue === value) return;

      const applyComfyParam = (val: unknown) => {
        setComfyNodes((prev) => {
          const next = prev.map((n) => {
            if (n.id !== id) return n;
            const data = n.data as any;
            const nextParams = { ...(data.params || {}) };
            if (val === undefined) delete nextParams[param];
            else nextParams[param] = val;
            return {
              ...n,
              data: {
                ...data,
                params: nextParams,
              },
            };
          });
          comfyNodesRef.current = next;
          queueSaveWorkflowDoc(next, comfyEdgesRef.current);
          return next;
        });
      };

      applyComfyParam(value);
      history.push({
        label: `更新参数「${param}」`,
        undo: () => applyComfyParam(oldComfyValue),
        redo: () => applyComfyParam(value),
      });
    },
    [graphCache, currentProjectId, refreshGraph, queueSaveWorkflowDoc, history, comfyNodes, queueNodeConfigWrite]
  );

  const handleEditParamsOps = useCallback((id: string, values: Record<string, unknown>): Promise<void> => queueNodeConfigWrite(id, async () => {
    if (!currentProjectId) throw new Error("请先选择项目");
    const allowed = new Set([
      "mode", "edit_scene", "workflow_id", "profile_ref", "preferred_backend", "shot_size", "camera_angle", "camera_move",
      "image_edit_capability", "crop_size", "outpaint", "mask_material_id", "lora_stack", "steps",
      "mask_expand_pixels", "mask_blend_pixels",
      "context_expand_factor",
      "music_task", "music_model", "reference_audio_material_id", "cover_shift", "text", "lyrics", "seed",
      "backend", "workflow_revision", "io_schema", "instance_overrides", "music_inputs",
      "aspect_ratio", "width", "height", "output_count", "length", "runninghub_duration_seconds", "duration_seconds",
      "runninghub_region", "runninghub_workflow_id", "runninghub_prompt_node_id", "runninghub_image_node_id",
      "runninghub_duration_node_id", "runninghub_steps_node_id", "runninghub_seed_node_id",
    ]);
    if (Object.keys(values).some((key) => !allowed.has(key))) throw new Error("不支持的节点设置参数");
    const original = await api.getGraph(currentProjectId);
    const node = original.nodes.find((entry) => entry.id === id);
    if (!node) throw new Error("节点已不存在，请刷新画布");
    const changed = Object.fromEntries(Object.entries(values).filter(([key, value]) => node.params[key] !== value));
    if (!Object.keys(changed).length) return;
    if (node.config && node.type_id) {
      const typeId = node.type_id;
      const before = structuredClone(node.config);
      const after = buildCanonicalConfigEdit(node, changed);
      if (!after) return;
      const applyConfig = async (config: Record<string, unknown>, note: string) => {
        const current = await api.getGraph(currentProjectId);
        await api.patchGraph(currentProjectId, { base_revision: current.revision, note, ops: [{
          op: "set_node_config", node_id: id, type_id: typeId, config_version: 1, config,
        }] });
        await refreshGraph(currentProjectId);
        await canvasRef.current?.refresh();
      };
      await applyConfig(after, "更新画面设置");
      history.push({ label: "更新画面设置", undo: () => applyConfig(before, "撤销画面设置"), redo: () => applyConfig(after, "重做画面设置") });
      return;
    }
    const previous = Object.fromEntries(Object.keys(changed).map((key) => [key, node.params[key]]));
    const apply = async (updates: Record<string, unknown>) => {
      const current = await api.getGraph(currentProjectId);
      const ops: GraphPatchOp[] = Object.entries(updates).map(([param, value]) => value === undefined
        ? { op: "unbind_param", node_id: id, param }
        : { op: "bind_param", node_id: id, param, value });
      const currentNode = current.nodes.find((entry) => entry.id === id);
      if (currentNode?.params.type_id === "material.audio") {
        const next = { ...currentNode.params, ...updates };
        const mode = String(next.mode ?? "import");
        const ports: GraphPort[] = [];
        if (mode === "tts" || mode === "music") ports.push({ name: "text", kind: "scalar.text", direction: "in", required: false });
        if (mode === "music" && (next.music_task === "remix" || next.music_task === undefined && next.music_model === "mulacover")) ports.push({ name: "reference_audio", kind: "material.audio", direction: "in", required: !next.reference_audio_material_id });
        ports.push({ name: "audio", kind: "material.audio", direction: "out", required: false });
        ops.push({ op: "set_ports", node_id: id, ports });
      }
      await api.patchGraph(currentProjectId, { base_revision: current.revision, note: "更新画面设置", ops });
      await refreshGraph(currentProjectId);
      await canvasRef.current?.refresh();
    };
    await apply(changed);
    history.push({ label: "更新画面设置", undo: () => apply(previous), redo: () => apply(changed) });
  }), [currentProjectId, refreshGraph, history, queueNodeConfigWrite]);

  /** The node input runs the node with the user's own prompt: write it into the node, then run it. No chat session is involved. */
  const handleRunWithPrompt = useCallback(async (nodeId: string, promptText: string): Promise<void> => {
    if (!currentProjectId) throw new Error("请先选择项目");
    const owner = projectScopeRef.current;
    const key = `${currentProjectId}:${nodeId}`;
    const generation = (nodeGenerationRef.current.get(key) ?? 0) + 1;
    nodeGenerationRef.current.set(key, generation);
    const assertCurrent = () => {
      if (owner !== projectScopeRef.current || nodeGenerationRef.current.get(key) !== generation) throw new Error("运行已取消：已切换项目或开始新的节点请求");
    };
    const graph = await api.getGraph(currentProjectId);
    assertCurrent();
    const target = graph.nodes.find((node) => node.id === nodeId);
    if (!target || target.kind !== "material") throw new Error("当前节点不支持媒体生成");
    const typeId = String(target.params.type_id ?? "");
    const mode = String(target.params.mode ?? "import");
    const mediaType = typeId === "material.image" && ["text_to_image", "image_to_image", "image_edit"].includes(mode) ? "image"
      : typeId === "material.video" && mode === "first_frame_to_video" ? "video"
      : typeId === "material.audio" && ["tts", "music"].includes(mode) ? "audio" : null;
    if (!mediaType) throw new Error("先选择已接通的生成模式");
    const expectedKind = `material.${mediaType}`;
    if (!target.ports.some((port) => port.direction === "out" && port.kind === expectedKind)) throw new Error("节点输出端口与生成类型不一致");

    const prompt = promptText.trim();
    if (!prompt || prompt.length > 10000) throw new Error("提示词为空或过长，生成未启动");
    const param = mediaType === "audio" ? "text" : "prompt";
    await handleEditParamOps(nodeId, param, prompt);
    assertCurrent();
    const configured = await api.getGraph(currentProjectId);
    assertCurrent();
    if (configured.nodes.find((node) => node.id === nodeId)?.params[param] !== prompt) throw new Error("提示词未保存，生成未启动");

    const result = await api.runGraphNode(currentProjectId, nodeId);
    assertCurrent();
    const outputIds = Object.values(result.outputs ?? {});
    if (result.status !== "succeeded" || outputIds.length !== 1) throw new Error("生成未返回唯一的节点产物，请检查运行历史");
    const descriptorResponse = await fetch(`/api/materials-v2/${outputIds[0]}`);
    if (!descriptorResponse.ok) throw new Error("生成产物未写入素材库");
    const descriptor = await descriptorResponse.json() as { type_id?: string };
    assertCurrent();
    if (descriptor.type_id !== mediaType) throw new Error(`产物类型 ${descriptor.type_id ?? "未知"} 与节点要求 ${mediaType} 不一致`);
    await refreshGraph(currentProjectId);
    await canvasRef.current?.refresh();
    setStatusMessage(`已生成${mediaType === "image" ? "图片" : mediaType === "video" ? "视频" : "音频"}，可在节点内预览`);
  }, [currentProjectId, handleEditParamOps, refreshGraph]);

  const handleApplyText = useCallback(async (nodeId: string, text: string, format?: "plain" | "markdown", source: "editor" = "editor") => {
    if (!currentProjectId) return;
    try {
      const current = await api.getGraph(currentProjectId);
      const node = current.nodes.find((entry) => entry.id === nodeId);
      if (!node || node.kind !== "material" || !node.ports.some((port) => port.direction === "out" && port.kind === "scalar.text")) {
        throw new Error("当前节点不是文本产物节点");
      }
      const previousId = node.material_id ?? "mat_pending";
      const previousText = typeof node.params.text === "string" ? node.params.text : "";
      const previousFormat = node.params.text_format === "markdown" || node.params.mime === "text/markdown" ? "markdown" : "plain";
      const resolvedFormat = node.config && node.type_id === "material.text" ? "markdown" : format ?? previousFormat;
      const material = text.trim() ? await registerCanvasMaterial({
        projectId: currentProjectId,
        name: `${node.title}.${resolvedFormat === "markdown" ? "md" : "txt"}`,
        typeId: "structured-data",
        mime: resolvedFormat === "markdown" ? "text/markdown" : "text/plain",
        bytes: new TextEncoder().encode(text),
      }) : null;
      const nextId = material?.material_id ?? "mat_pending";
      const apply = async (materialId: string, content: string, contentFormat: "plain" | "markdown", note: string) => {
        const graph = await api.getGraph(currentProjectId);
        const live = graph.nodes.find((entry) => entry.id === nodeId);
        const ops: GraphPatchOp[] = [{ op: "set_material", node_id: nodeId, material_id: materialId }];
        if (live?.config && live.type_id === "material.text") {
          ops.push({ op: "set_node_config", node_id: nodeId, type_id: "material.text", config_version: 1,
            config: { ...live.config, text: content, text_format: "markdown" } });
        } else {
          ops.push({ op: "bind_param", node_id: nodeId, param: "text", value: content });
          ops.push({ op: "bind_param", node_id: nodeId, param: "text_format", value: contentFormat });
        }
        ops.push({ op: "bind_param", node_id: nodeId, param: "mime", value: contentFormat === "markdown" ? "text/markdown" : "text/plain" });
        await api.patchGraph(currentProjectId, { base_revision: graph.revision, note, ops });
        await refreshGraph(currentProjectId);
        await canvasRef.current?.refresh();
      };
      await apply(nextId, text, resolvedFormat, "保存文本节点正文");
      history.push({
        label: `编辑文本「${node.title}」`,
        undo: () => apply(previousId, previousText, previousFormat, "撤销文本修改"),
        redo: () => apply(nextId, text, resolvedFormat, "重做文本修改"),
      });
    } catch (error) {
      setStatusMessage(`应用文本失败：${formatApiError(error)}`);
    }
  }, [currentProjectId, refreshGraph, history]);
  const handleInlineTextEdit = useCallback((nodeId: string, text: string, format: "plain" | "markdown") => handleApplyText(nodeId, text, format, "editor"), [handleApplyText]);

  const handleDeleteNodeOps = useCallback(
    async (id: string) => {
      if (graphCache?.nodes.some((n) => n.id === id)) {
        if (!currentProjectId) return;
        const deletedNode = graphCache.nodes.find((n) => n.id === id);
        if (!deletedNode) return;
        const deletedEdges = (graphCache.edges || []).filter(
          (e) => e.from_node === id || e.to_node === id
        );
        const deletedPos = graphCache.canvas?.positions?.[id];

        const doDelete = async () => {
          if (!currentProjectId) return;
          const curGraph = await api.getGraph(currentProjectId);
          await api.patchGraph(currentProjectId, {
            base_revision: curGraph.revision,
            note: `删除节点: ${id}`,
            ops: [{ op: "remove_node", node_id: id }],
          });
          await refreshGraph(currentProjectId);
          setCanvasKey((prev) => prev + 1);
        };

        const doRestore = async () => {
          if (!currentProjectId) return;
          const curGraph = await api.getGraph(currentProjectId);
          const ops: Record<string, unknown>[] = [
            { op: "add_node", node: deletedNode },
            ...deletedEdges.map((edge) => ({
              op: "add_edge",
              edge: {
                id: edge.id,
                from_node: edge.from_node,
                from_port: edge.from_port,
                to_node: edge.to_node,
                to_port: edge.to_port,
              },
            })),
          ];
          await api.patchGraph(currentProjectId, {
            base_revision: curGraph.revision,
            note: `恢复节点: ${id}`,
            ops,
          });
          if (deletedPos) {
            await api.saveCanvasPositions(currentProjectId, { [id]: deletedPos });
          }
          await refreshGraph(currentProjectId);
          setCanvasKey((prev) => prev + 1);
        };

        try {
          await doDelete();
          setSelectedNodeIds([]);
          setInspectingNodeId(null);
          setStatusMessage("节点已删除");

          history.push({
            label: `删除节点「${deletedNode.title || id}」`,
            undo: async () => {
              await doRestore();
            },
            redo: async () => {
              await doDelete();
            },
          });
        } catch (err: any) {
          setStatusMessage(`删除节点失败: ${err.message || String(err)}`);
        }
        return;
      }

      const comfy = comfyNodes.find((n) => n.id === id);
      if (comfy) {
        const deletedComfyNode = comfy;
        const deletedComfyEdges = comfyEdges.filter((e) => e.source === id || e.target === id);
        const nextNodes = comfyNodes.filter((n) => n.id !== id);
        const nextEdges = comfyEdges.filter((e) => e.source !== id && e.target !== id);

        const doComfyDelete = () => {
          setComfyNodes(nextNodes);
          comfyNodesRef.current = nextNodes;
          setComfyEdges(nextEdges);
          comfyEdgesRef.current = nextEdges;
          setSelectedNodeIds([]);
          setInspectingNodeId(null);
          queueSaveWorkflowDoc(nextNodes, nextEdges);
        };

        const doComfyRestore = () => {
          setComfyNodes((prev) => {
            const next = [...prev, deletedComfyNode];
            comfyNodesRef.current = next;
            return next;
          });
          setComfyEdges((prev) => {
            const next = [...prev, ...deletedComfyEdges];
            comfyEdgesRef.current = next;
            return next;
          });
          queueSaveWorkflowDoc(comfyNodesRef.current, comfyEdgesRef.current);
          setCanvasKey((prev) => prev + 1);
        };

        doComfyDelete();
        setStatusMessage("工作流节点已删除");

        history.push({
          label: `删除工作流节点「${comfy.data?.title || id}」`,
          undo: () => doComfyRestore(),
          redo: () => doComfyDelete(),
        });
      }
    },
    [graphCache, currentProjectId, refreshGraph, comfyNodes, comfyEdges, queueSaveWorkflowDoc, history]
  );

  const handleGraphUpdated = useCallback(() => {
    if (currentProjectId) {
      void refreshGraph(currentProjectId);
      }
    setCanvasKey((prev) => prev + 1);
  }, [currentProjectId, refreshGraph, refreshProjectResources]);

  const handleAddNode = useCallback(async (t: NodeTemplate) => {
    if (!canvasRef.current || !currentProjectId) return;
    try {
      let template = t;
      if (t.key === "workflow.new") {
        const name = `工作流 ${new Date().toLocaleString("zh-CN", { hour12: false })}`;
        const ioSchema = { inputs: [], outputs: [] };
        const created = await api.createWorkflow(currentProjectId, {
          name,
          doc: { nodes: [], links: [], version: 0.4 },
          io_schema: ioSchema,
        });
        template = {
          ...t,
          title: created.name,
          workflowId: created.workflow_id,
          ioSchema,
          defaultParams: { ...t.defaultParams, workflow_id: created.workflow_id, workflow_revision: created.revision },
        };
        await refreshWorkflows();
      }
      const prevGraph = graphCache || (await api.getGraph(currentProjectId));
      const prevNodeIds = new Set(prevGraph.nodes.map((n) => n.id));

      await canvasRef.current.addNodeFromTemplate(template);

      const newGraph = await api.getGraph(currentProjectId);
      setGraphCache(newGraph);
      const addedNodes = newGraph.nodes.filter((n) => !prevNodeIds.has(n.id));

      if (addedNodes.length > 0) {
        const addedNode = addedNodes[0];
        const addedPos = newGraph.canvas?.positions?.[addedNode.id];

        const doRemove = async () => {
          if (!currentProjectId) return;
          const cur = await api.getGraph(currentProjectId);
          await api.patchGraph(currentProjectId, {
            base_revision: cur.revision,
            note: `撤销添加节点: ${addedNode.id}`,
            ops: [{ op: "remove_node", node_id: addedNode.id }],
          });
          await refreshGraph(currentProjectId);
          setCanvasKey((prev) => prev + 1);
        };

        const doReAdd = async () => {
          if (!currentProjectId) return;
          const cur = await api.getGraph(currentProjectId);
          await api.patchGraph(currentProjectId, {
            base_revision: cur.revision,
            note: `恢复添加节点: ${addedNode.id}`,
            ops: [{ op: "add_node", node: addedNode }],
          });
          if (addedPos) {
            await api.saveCanvasPositions(currentProjectId, { [addedNode.id]: addedPos });
          }
          await refreshGraph(currentProjectId);
          setCanvasKey((prev) => prev + 1);
        };

        history.push({
          label: `添加节点「${t.title}」`,
          undo: async () => {
            await doRemove();
          },
          redo: async () => {
            await doReAdd();
          },
        });
      }
    } catch (err) {
      console.error("Failed to add node or push history", err);
      setStatusMessage(`添加节点失败：${formatApiError(err)}`);
    }
  }, [currentProjectId, graphCache, refreshGraph, refreshWorkflows, history]);
  const handleLockBaseline = async () => {
    if (!currentProjectId) return;
    try {
      await api.lockBaseline(currentProjectId);
      if (currentProjectId) {
          }
      setStatusMessage("基线锁定成功");
    } catch (err) {
      setStatusMessage(formatApiError(err));
    }
  };

  const handleBaselineChanged = useCallback(() => {
    if (currentProjectId) {
      }
  }, [currentProjectId, refreshProjectResources]);

  // Project management handlers
  const handleCreateProject = async (name: string, priority: number) => {
    const created = await api.createProject({ name, priority });
    await refreshProjects();
    selectProject(created.project_id);
    window.history.pushState({}, "", canvasPath(created.project_id));
    setView("studio");
    setActivePanel(null);
  };

  const handleOpenProject = (id: string) => {
    selectProject(id);
    window.history.pushState({}, "", canvasPath(id));
    setView("studio");
    setActivePanel(null);
  };

  const handleArchiveProject = async (id: string) => {
    await api.archiveProject(id);
    await refreshProjects();
    if (currentProjectId === id) {
      selectProject(null);
      goHome();
    }
  };

  const handleTrashProject = async (project: Project) => {
    setProjectDeleteBusy(true);
    try {
      await api.projects.trashProject(project.project_id);
      await refreshProjects();
      setProjectToDelete(null);
      if (currentProjectId === project.project_id) {
        selectProject(null);
        goHome();
      }
    } catch (error) {
      setStatusMessage(`删除画布失败：${formatApiError(error)}`);
    } finally {
      setProjectDeleteBusy(false);
    }
  };

  // TopMenuBar operations
  const handleEnterProject = useCallback(
    (projectId: string) => {
      selectProject(projectId);
      const path = canvasPath(projectId);
      if (window.location.pathname !== path) window.history.pushState({}, "", path);
      setView("studio");
    },
    [selectProject]
  );

  const handleQuickCreateCanvas = useCallback(async () => {
    try {
      const created = await api.createProject({ name: "未命名画布" });
      await refreshProjects();
      handleEnterProject(created.project_id);
    } catch (error) {
      setStatusMessage(`新建画布失败：${formatApiError(error)}`);
    }
  }, [refreshProjects, handleEnterProject]);

  // 主体拖入画布后保留主体身份，造型 Agent 是独立节点。
  const handleCreateSubjectAgent = useCallback(
    async (
      subjectId: string,
      name: string,
      position: { x: number; y: number },
      targetProjectId?: string
    ) => {
      const projId = targetProjectId || currentProjectId;
      if (!projId) {
        setStatusMessage("未找到当前项目，无法创建主体节点");
        return;
      }
      try {
        const curGraph = await api.getGraph(projId);
        const rand = Math.random().toString(36).substring(2, 6);
        const nodeId = `subject-${Date.now().toString(36)}${rand}`;

        const subjectNode = canonicalizeNewNode({
          id: nodeId,
          kind: "subject",
          title: name,
          params: {
            type_id: "subject.profile",
            subject_id: subjectId,
            label: name,
          },
          ports: [
            { name: "subject", kind: "material.subject", direction: "out", required: false },
          ],
        }, "subject.profile");

        const newGraph = await api.patchGraph(projId, {
          base_revision: curGraph.revision,
          note: `添加主体节点: ${name}`,
          ops: [{ op: "add_node", node: subjectNode as any }],
        });

        // Persist the drop position before publishing the graph so the canvas
        // never falls back to the auto-grid slot for this node (G04 view-state).
        const roundedPos = { x: Math.round(position.x), y: Math.round(position.y) };
        await api.saveCanvasPositions(projId, { [nodeId]: roundedPos });
        newGraph.canvas = {
          ...(newGraph.canvas ?? {}),
          positions: { ...(newGraph.canvas?.positions ?? {}), [nodeId]: roundedPos },
        };
        setGraphCache(newGraph);

        setSelectedNodeIds([nodeId]);
        setInspectingNodeId(null);

        // Push undo/redo to history
        const doRemove = async () => {
          if (!projId) return;
          const cur = await api.getGraph(projId);
          await api.patchGraph(projId, {
            base_revision: cur.revision,
            note: `撤销添加主体: ${nodeId}`,
            ops: [{ op: "remove_node", node_id: nodeId }],
          });
          await refreshGraph(projId);
          setCanvasKey((prev) => prev + 1);
        };

        const doReAdd = async () => {
          if (!projId) return;
          const cur = await api.getGraph(projId);
          await api.patchGraph(projId, {
            base_revision: cur.revision,
            note: `恢复添加主体: ${nodeId}`,
            ops: [{ op: "add_node", node: subjectNode as any }],
          });
          await api.saveCanvasPositions(projId, {
            [nodeId]: { x: Math.round(position.x), y: Math.round(position.y) },
          });
          await refreshGraph(projId);
          setCanvasKey((prev) => prev + 1);
        };

        history.push({
          label: `添加主体「${name}」`,
          undo: doRemove,
          redo: doReAdd,
        });

        await refreshGraph(projId);
        if (canvasRef.current?.refresh) {
          await canvasRef.current.refresh();
        } else if (canvasRef.current?.load) {
          await canvasRef.current.load();
        }

      } catch (err: any) {
        console.error("Failed to create subject node", err);
        setStatusMessage(`创建主体节点失败: ${formatApiError(err)}`);
      }
    },
    [currentProjectId, refreshGraph, history]
  );

  // 首页主体卡「放入画布」：进入最近项目 + 画布中心偏移落同一造型卡 + toast
  const handlePlaceSubject = useCallback(
    async (subject: SubjectView) => {
      let targetId = projects.find(project => project.status === 'active')?.project_id;
      if (!targetId) {
        try { targetId = (await api.listProjects()).find(project => project.status === 'active')?.project_id; }
        catch (error) { setStatusMessage(`读取项目失败：${formatApiError(error)}`); return; }
      }
      if (!targetId) {
        setStatusMessage("暂无可进入的项目，请先创建项目后再放入画布");
        return;
      }

      selectProject(targetId);
      window.history.pushState({}, "", canvasPath(targetId));
      setView("studio");

      // 画布中心随机微偏移落造型卡
      const offsetX = 220 + Math.round((Math.random() - 0.5) * 80);
      const offsetY = 180 + Math.round((Math.random() - 0.5) * 80);

      setTimeout(() => {
        void handleCreateSubjectAgent(
          subject.subject_id,
          subject.name,
          { x: offsetX, y: offsetY },
          targetId
        );
      }, 100);
    },
    [projects, currentProjectId, selectProject, handleCreateSubjectAgent]
  );

  const placedInitialSubject = useRef<SubjectView>();
  useEffect(() => {
    if (initialSubject && placedInitialSubject.current !== initialSubject) {
      placedInitialSubject.current = initialSubject;
      void handlePlaceSubject(initialSubject);
    }
  }, [initialSubject, handlePlaceSubject]);

  // TopMenuBar operations
  const handleRun = async (mode: "manual" | "agent" = "agent") => {
    if (!canvasRef.current) return;
    setBusy(true);
    try {
      if (mode === "manual") {
        if (canvasRef.current.submitManual) {
          await canvasRef.current.submitManual();
        } else if (currentProjectId) {
          const snapshot = await api.compileGraph(currentProjectId);
          setStatusMessage(`手动执行完成：已编译快照 ${snapshot.snapshot_id.slice(0, 10)}`);
        } else {
          await canvasRef.current.compile();
          setStatusMessage("手动执行：已编译现有图");
        }
      } else {
        await canvasRef.current.autoBuild();
        setStatusMessage("已触发 Agent 自动编排执行");
      }
    } catch (err) {
      setStatusMessage(`执行失败: ${formatApiError(err)}`);
    } finally {
      setBusy(false);
    }
  };
  const handleBatchRun = useCallback(async () => {
    if (!currentProjectId) {
      setStatusMessage("请先选择或创建一个项目");
      return;
    }

    const now = Date.now();
    if (now - lastBatchRunRef.current < 3000) {
      setStatusMessage("操作过于频繁，请稍后重试");
      return;
    }
    lastBatchRunRef.current = now;

    const totalSelected = selectedNodeIds.length;
    if (totalSelected === 0) return;

    let currentNodes = graphCache?.nodes;
    if (!currentNodes || currentNodes.length === 0) {
      try {
        const g = await api.getGraph(currentProjectId);
        setGraphCache(g);
        currentNodes = g.nodes;
      } catch {
        currentNodes = [];
      }
    }

    const runnableNodes: Array<{ id: string; kind: string; title?: string; params?: Record<string, unknown> }> = [];

    for (const id of selectedNodeIds) {
      const acpNode = currentNodes?.find((n) => n.id === id);
      if (acpNode && isRunnableNodeKind(acpNode)) {
        runnableNodes.push({
          id: acpNode.id,
          kind: acpNode.kind,
          title: (acpNode as any).title || (acpNode.params?.title as string) || acpNode.id,
          params: acpNode.params as Record<string, unknown>,
        });
        continue;
      }
      const comfy = comfyNodes.find((n) => n.id === id);
      if (comfy) {
        const rawNode = (comfy.data as any)?.node || {
          kind: (comfy.data as any)?.kind || (comfy.type === "comfyWorkflow" ? "workflow" : comfy.type),
          params: (comfy.data as any)?.params,
        };
        if (isRunnableNodeKind(rawNode)) {
          runnableNodes.push({
            id: comfy.id,
            kind: rawNode.kind,
            title: (comfy.data as any)?.title || comfy.id,
            params: (comfy.data as any)?.params as Record<string, unknown>,
          });
        }
      }
    }
    if (runnableNodes.length === 0) {
      setStatusMessage(`选中的 ${totalSelected} 个节点中无已接通的可运行节点`);
      return;
    }

    setBusy(true);
    let submittedCount = 0;
    let failedCount = 0;
    let lastError = "";
    try {
      for (let i = 0; i < runnableNodes.length; i++) {
        const targetNode = runnableNodes[i];
        try {
          await api.runGraphNode(currentProjectId, targetNode);
          submittedCount++;
        } catch (err: any) {
          failedCount++;
          lastError = formatApiError(err).slice(0, 60);
          console.error(`[BatchRun] 节点 ${targetNode.id} 提交失败:`, err);
        }
        if (i < runnableNodes.length - 1) {
          await new Promise((resolve) => setTimeout(resolve, 800));
        }
      }
      const failNote = failedCount > 0 ? `，${failedCount} 个失败${lastError ? `（${lastError}）` : ""}` : "";
      setStatusMessage(`已提交 ${submittedCount}/${totalSelected} 个节点${failNote}`);
    } catch (err: any) {
      setStatusMessage(`批量执行异常: ${formatApiError(err)}`);
    } finally {
      setBusy(false);
    }
  }, [currentProjectId, selectedNodeIds, graphCache, comfyNodes]);
  const handleRunNodeOps = useCallback(async (
    node: { id: string; kind: string; title?: string; params?: Record<string, unknown> } | string | null | undefined,
    options?: { confirm_publish?: boolean; retry_distribution_run_id?: string; retry_platforms?: string[]; randomize_seed?: boolean }
  ) => {
    if (!node || !currentProjectId) return;
    const owner = projectScopeRef.current;
    try {
      if (typeof api.runGraphNode === "function") {
        const res = await api.runGraphNode(currentProjectId, node, options);
        if (owner !== projectScopeRef.current) return;
        const nodeKind = typeof node === "string" ? "" : node.kind;
        setStatusMessage(res?.status === "succeeded"
          ? nodeKind === "stage_gate" ? Object.keys(res.outputs ?? {}).some((port) => port.startsWith("accepted_")) ? "质检门禁已放行，媒体可进入下游" : "质检门禁已拦截，下游媒体输出未生成" : `节点运行完成，已生成 ${Object.keys(res.outputs ?? {}).length} 个真实素材`
          : `任务已提交，等待实际执行结果：${res?.task_handle || "已提交"}`);
        if (res?.status === "succeeded") await canvasRef.current?.refresh();
        const nodeId = typeof node === "string" ? node : node.id;
        window.dispatchEvent(new CustomEvent("acp:node-runs-updated", { detail: { nodeId } }));
      } else {
        await handleRun("manual");
      }
    } catch (err: any) {
      if (owner !== projectScopeRef.current) return;
      const message = formatApiError(err);
      setStatusMessage(message.includes("节点运行已被新的本地任务中断") ? "旧任务已中断，正在执行最新请求"
        : message.includes("运行已取消") ? message : `执行失败：${message}`);
    }
  }, [currentProjectId, handleRun]);



  const handleValidate = async () => {
    if (!canvasRef.current) return;
    setBusy(true);
    try {
      await canvasRef.current.validate();
    } finally {
      setBusy(false);
    }
  };

  const handleCompile = async () => {
    if (!canvasRef.current) return;
    setBusy(true);
    try {
      await canvasRef.current.compile();
    } finally {
      setBusy(false);
    }
  };

  const handleImpact = async () => {
    if (!canvasRef.current) return;
    setBusy(true);
    try {
      await canvasRef.current.impactCheck();
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async () => {
    if (selectedNodeIds.length === 1) {
      await handleDeleteNodeOps(selectedNodeIds[0]);
      return;
    }
    if (!canvasRef.current) return;
    setBusy(true);
    try {
      await canvasRef.current.deleteSelected();
      if (currentProjectId) {
        void refreshGraph(currentProjectId);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleView = (kind: "fit" | "zoomIn" | "zoomOut" | "reset" | "layout") => {
    if (!canvasRef.current) return;
    if (kind === "fit") canvasRef.current.fitView();
    else if (kind === "zoomIn") canvasRef.current.zoomIn();
    else if (kind === "zoomOut") canvasRef.current.zoomOut();
    else if (kind === "reset") canvasRef.current.resetView();
    else if (kind === "layout") void canvasRef.current.optimizeLayout();
  };

  const canDelete = selectedNodeIds.length > 0 || canvasStatus.selected > 0;

  const studioVisible = view === 'studio' && (!currentProjectId || currentProject?.status === 'active');
  const templateTools = templateToolsLoaded && <LazySuspense fallback={view === 'studio' ? <Loading label="正在打开模板…" /> : null}>
    <TemplateTools active={studioVisible}
      galleryOpen={templateGalleryOpen} managementOpen={templateManagementOpen} inline={layoutMode === 'empty'}
      localGpuEnabled={capabilities.localGpuEnabled} onUse={handleUseTemplate}
      onCloseGallery={() => setTemplateGalleryOpen(false)} onOpenManagement={() => setTemplateManagementOpen(true)}
      onCloseManagement={() => setTemplateManagementOpen(false)} onStatus={setStatusMessage} />
  </LazySuspense>;
  const withTemplateTools = (page: React.ReactNode) => <div className={studioVisible ? "studio" : undefined} style={studioVisible ? undefined : { display: "contents" }}>{page}{templateTools}</div>;

  if (view === "home") {
    return withTemplateTools(
      <LazySuspense fallback={<Loading block label="正在加载首页…" />}>
      <HomeShell
        initialSection={homeSection}
        onNavigateSection={goHome}
        onEnterProject={handleEnterProject}
        onProjectsChanged={(deletedId) => { void refreshProjects(); if (deletedId && deletedId === currentProjectId) selectProject(null); }}
        skills={skills}
        onSkillsChanged={refreshSkills}
        onPlaceSubject={handlePlaceSubject}
      />
      </LazySuspense>
    );
  }

  if (currentProjectId && (!currentProject || currentProject.status === 'trashed')) {
    return withTemplateTools(<main className="canvas-state"><EmptyState role="status" title={currentProject?.status === 'trashed' ? '项目已移入回收站，请先恢复。' : '正在读取项目状态，暂不能编辑。'} action={<Inline className="canvas-state-actions"><Button onClick={() => goHome(currentProject?.status === 'trashed' ? 'trash' : 'projects')}>返回工作台</Button><Button onClick={() => void refreshProjectResources(currentProjectId)}>重新读取</Button></Inline>} /></main>);
  }
  if (currentProject?.status === 'archived') {
    return withTemplateTools(<LazySuspense fallback={<Loading block label="正在读取归档内容…" />}><ArchivedProjectView key={currentProject.project_id} project={currentProject} onBack={() => goHome('projects')} onRestored={async () => { await refreshProjects(); await refreshProjectResources(currentProject.project_id); }} /></LazySuspense>);
  }

  return withTemplateTools(
    <>
      {/* 1. Left Vertical Icon Rail */}
      <LeftRail
        active={activePanel}
        onSelect={setActivePanel}
        onAddNode={handleAddNode}
        categories={libraryCatalog}
        projectId={currentProjectId || ""}
      />

      {/* 2. Side Panel (Library / Queue / History) */}
      {activePanel === "library" && (
        <NodeLibraryPanel
          categories={libraryCatalog}
          onAddNode={handleAddNode}
          onClose={() => setActivePanel(null)}
        />
      )}
      {activePanel === "queue" && (
        <QueuePanel projectId={currentProjectId || ""} onClose={() => setActivePanel(null)} />
      )}
      {activePanel === "history" && (
        <HistoryPanel
          projectId={currentProjectId || ""}
          onClose={() => setActivePanel(null)}
        />
      )}

      {/* 3. Stage (Top Menu + Stage Body [Canvas + Right Drawer]) */}
      <section className="stage">
        <TopMenuBar
          projectName={currentProject?.name || ""}
          projects={projects}
          onProjectMenuOpenChange={setProjectMenuOpen}
          currentProjectId={currentProjectId}
          onSelectProject={handleEnterProject}
          onCreateCanvas={handleQuickCreateCanvas}
          onDeleteCanvas={() => { const project = projects.find((item) => item.project_id === currentProjectId); if (project) setProjectToDelete(project); }}
          historyOpen={activePanel === "history"}
          queueOpen={activePanel === "queue"}
          revision={canvasStatus.revision}
          nodeCount={canvasStatus.nodes}
          busy={busy}
          canDelete={canDelete}
          hasWorkflow={hasWorkflow}
          onImportWorkflow={handleImportWorkflowFile}
          onExportWorkflow={handleExportWorkflow}
          onFoldIsland={handleFoldIsland}
          onRun={handleRun}
          onValidate={handleValidate}
          onCompile={handleCompile}
          onImpact={handleImpact}
          onDelete={handleDelete}
          onView={handleView}
          onToggleDrawer={(drawer) => setActiveDrawer(drawer)}
          activeDrawer={activeDrawer}
          onOpenPanel={(panel) => {
            if (panel === "history" || panel === "queue") {
              setActiveDrawer(null);
            }
            setActivePanel((current) => current === panel ? null : panel);
          }}
          onArchive={currentProjectId ? () => handleArchiveProject(currentProjectId) : undefined}
          onOpenTemplates={() => { setTemplateToolsLoaded(true); setTemplateGalleryOpen(true); }}
          onOpenMigration={() => setLegacyMigrationOpen(true)}
          onBackHome={() => goHome()}
          batchCount={selectedNodeIds.length}
          onBatchRun={handleBatchRun}

        />
        <ProjectDeleteDialog project={projectToDelete} busy={projectDeleteBusy} onCancel={() => setProjectToDelete(null)} onConfirm={(project) => void handleTrashProject(project)} />

        <div className="stage-body">
          {/* Canvas Region */}
          <div className="canvas-region" onPointerDown={() => { if (activePanel) setActivePanel(null); }}>
            <LazySuspense fallback={<div className="canvas-state"><Loading label="正在加载画布…" /></div>}>
            {interiorNodeId && interiorWorkflow ? (
              <InteriorView
                projectId={currentProjectId!}
                workflow={interiorWorkflow}
                projectName={currentProject?.name}
                onBack={() => {
                  setInteriorNodeId(null);
                  setInteriorWorkflow(null);
                  if (currentProjectId) window.history.pushState({}, "", canvasPath(currentProjectId));
                }}
                onUpdate={handleInteriorUpdate}
                onHistoryEntry={history.push}
                targetNodeId={interiorTargetNodeId}
                onFocusHandled={() => setInteriorTargetNodeId(null)}
              />
            ) : currentProjectId ? (
              <>
                <CanvasWithHandle
                  key={canvasKey}
                  ref={canvasRef}
                  projectId={currentProjectId}
                  comfyNodes={comfyNodes}
                  comfyEdges={comfyEdges}
                  hasWorkflow={hasWorkflow}
                  categories={libraryCatalog}
                  onComfyNodesChange={handleComfyNodesChange}
                  onComfyLayoutChange={handleComfyLayoutChange}
                  onBeforeLayout={flushBeforeLayout}
                  onComfyEdgesChange={handleComfyEdgesChange}
                  onWorkflowChange={handleWorkflowChange}
                  onImportWorkflow={handleImportWorkflowContent}
                  onOpenInterior={handleOpenInterior}
                  onEditText={handleInlineTextEdit}
                  onEditParam={handleEditParamOps}
                  onFoldIsland={handleFoldIsland}
                  onStatusChange={setCanvasStatus}
                  onGraphChange={setGraphCache}
                  onSelectionChange={handleSelectionChange}
                  onInspectNode={handleInspectNode}
                  onCreateSubjectAgent={handleCreateSubjectAgent}
                  onHistoryEntry={history.push}
                  canUndo={history.canUndo && !busy}
                  canRedo={history.canRedo && !busy}
                  onUndo={history.undo}
                  onRedo={history.redo}
                  onRunNode={handleRunNodeOps}
                />
                {/* Working mode: Node Operations Console (Bottom) */}
                {layoutMode === "working" && selectedNodeForOps && (
                  <LazySuspense fallback={null}>
                  <NodeOpsPanel
                    projectId={currentProjectId || ""}
                    node={selectedNodeForOps}
                    onEnsureVisible={(nodeId, width, height) => canvasRef.current?.ensureNodePanelVisible(nodeId, width, height)}
                    onRename={handleRenameNodeOps}
                    onEditParam={handleEditParamOps}
                    onEditParams={handleEditParamsOps}
                    onRunWithPrompt={handleRunWithPrompt}
                    onOpenInterior={handleOpenInterior}
                    onRunNode={handleRunNodeOps}
                    onClose={() => {
                      setSelectedNodeIds([]);
                      setInspectingNodeId(null);
                    }}
                    onToast={setStatusMessage}
                    onGraphUpdated={handleGraphUpdated}
                  />
                  </LazySuspense>
                )}

              </>
            ) : (
              <div className="canvas-state">
                <EmptyState
                  title="AI 创作工作台"
                  hint="基于 ComfyUI 风格的全流程无限画布与 Agent-First 混合算力生成工作台"
                  action={<Button variant="primary" onClick={() => goHome()}>前往平台首页</Button>}
                />
              </div>
            )}
            </LazySuspense>
          </div>

          {/* Right drawer: docked, so the canvas stays usable beside it */}
          {activeDrawer === "baseline" && (
            <Drawer static open onClose={() => setActiveDrawer(null)} closeLabel="关闭抽屉" className="right-drawer" aria-label="生产基线与变更提案" title="生产基线与变更提案">
              {!baseline && baselineChecked && (
                <DrawerSection title="当前基线状态">
                  <EmptyState title="这个项目还没有生产基线。" />
                </DrawerSection>
              )}
              {baseline && (
                <DrawerSection title="当前基线状态">
                  <DescriptionList rows={[["基线版本", <strong>v{baseline.version}</strong>], ["锁定状态", <StatusChip tone={baseline.locked ? "done" : "decide"}>{baseline.locked ? "已锁定" : "未锁定"}</StatusChip>], ["默认流水线", <code>{baseline.default_pipeline ?? "-"}</code>]]} />
                  {!baseline.locked && (
                    <Button variant="primary" className="cv-fill" onClick={handleLockBaseline}>
                      锁定当前基线 (Lock)
                    </Button>
                  )}
                </DrawerSection>
              )}
              {currentProjectId && (
                <BaselineProposalPanel
                  projectId={currentProjectId}
                  onBaselineChanged={handleBaselineChanged}
                />
              )}
            </Drawer>
          )}

          {activeDrawer === "assets" && (
            <Drawer static open onClose={() => setActiveDrawer(null)} closeLabel="关闭抽屉" className="right-drawer" aria-label="物料资产库与配方" title="物料资产库与配方">
              {/* Material Bindings */}
              <DrawerSection title="角色与参考图绑定">
                <Stack >
                  {["first_frame", "storyboard", "subject_reference", "reference_image"].map((role) => {
                    const bound = bindings.filter((b) => b.role === role);
                    return (
                      <Stack key={role} >
                        <span className="cv-meta">{role} ({bound.length})</span>
                        {bound.length === 0 ? (
                          <span className="cv-meta">暂无绑定</span>
                        ) : (
                          <ul className="cv-list">
                            {bound.map((b) => (
                              <li key={b.binding_id}>
                                <code>{b.material_id.slice(0, 14)}…</code> ({b.label})
                              </li>
                            ))}
                          </ul>
                        )}
                      </Stack>
                    );
                  })}
                </Stack>
              </DrawerSection>

              {/* Registered Materials */}
              <DrawerSection title="已登记物料" aside={`(${materials.length})`}>
                <Stack className="cv-scroll">
                  {materials.length === 0 ? (
                    <EmptyState title="暂无登记物料" />
                  ) : (
                    materials.map((m) => (
                      <Card key={m.material_id} variant="block" className="cv-item">
                        <code className="cv-code">{m.material_id.slice(0, 14)}…</code> · {m.type_id} · {m.size_bytes}B
                      </Card>
                    ))
                  )}
                </Stack>
              </DrawerSection>

            </Drawer>
          )}
        </div>
      </section>
      <LegacyMigrationModal
        open={legacyMigrationOpen}
        projectId={currentProjectId}
        projectName={currentProject?.name || "当前画布"}
        onClose={() => setLegacyMigrationOpen(false)}
        onCopyCreated={async (copyId) => {
          await refreshProjects();
          handleEnterProject(copyId);
        }}
        onRollback={async () => {
          if (!currentProjectId) return;
          await refreshGraph(currentProjectId);
          setCanvasKey((key) => key + 1);
        }}
      />


    </>
  );
}
