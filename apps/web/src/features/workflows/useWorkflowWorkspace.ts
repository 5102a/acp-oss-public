import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type RefObject, type MutableRefObject, type SetStateAction } from "react";
import type { Edge, Node } from "@xyflow/react";
import type { WorkflowIOSchema } from "@acp/contract/workflows";
import { api, getCanvasDoc, getCanvasWorkflow, saveCanvasDoc, saveCanvasWorkflow, formatApiError, type ProjectGraphView } from "../../api.ts";
import { buildComfyWorkflow, parseComfyWorkflow, type ComfyWorkflowDoc, type ComfyNodeData } from "./comfy-workflow.ts";
import { NODE_CATALOG, updateWorkflowCatalog, type CatalogCategory } from "../../node-catalog.ts";
import type { CanvasHandle } from "../canvas/Canvas.tsx";
import type { HistoryEntry } from "../../useHistory.ts";
import { canvasPath, parseAppRoute } from "../../app-route.ts";
import { importProjectWorkflow, updateProjectWorkflowInterface, WorkflowDocumentSaveQueue, workflowCanvasSnapshot, belongsToWorkflowScope, type WorkflowDetail, type WorkflowPosition } from "./workflow-workspace-service.ts";

type Setter<T> = Dispatch<SetStateAction<T>>;
export interface WorkflowWorkspaceBindings {
  projectId: string | null; projectName?: string; graphCache: ProjectGraphView | null;
  projectScopeRef: MutableRefObject<{ id: string | null; generation: number }>;
  history: { push(entry: HistoryEntry): void }; canvasRef: RefObject<CanvasHandle>;
  nodePositionsRef: MutableRefObject<Record<string, WorkflowPosition>>;
  setGraphCache: Setter<ProjectGraphView | null>; refreshGraph(projectId: string): Promise<void>;
  setCanvasKey: Setter<number>; setSelectedNodeIds: Setter<string[]>; setInspectingNodeId: Setter<string | null>;
  setStatusMessage: (message: string | undefined) => void;
}

/** UI state and project ownership; backend use cases live in workflow-workspace-service. */
export function useWorkflowWorkspace(bindings: WorkflowWorkspaceBindings) {
  const { projectId: currentProjectId, graphCache, projectScopeRef, history, canvasRef, nodePositionsRef,
    setGraphCache, refreshGraph, setCanvasKey, setSelectedNodeIds, setInspectingNodeId, setStatusMessage } = bindings;
  const bindingsRef = useRef(bindings); bindingsRef.current = bindings;
  const [workflowDoc, setWorkflowDoc] = useState<ComfyWorkflowDoc | null>(null);
  const [comfyNodes, setComfyNodes] = useState<Node<ComfyNodeData>[]>([]);
  const [comfyEdges, setComfyEdges] = useState<Edge[]>([]);
  const [workflowCatalog, setWorkflowCatalog] = useState<CatalogCategory[]>(NODE_CATALOG);
  const [interiorNodeId, setInteriorNodeIdState] = useState<string | null>(null);
  const interiorOpenSequenceRef = useRef(0);
  const setInteriorNodeId = useCallback((value: SetStateAction<string | null>) => {
    interiorOpenSequenceRef.current++;
    setInteriorNodeIdState(value);
  }, []);
  const [interiorWorkflow, setInteriorWorkflow] = useState<WorkflowDetail | null>(null);
  const [interiorTargetNodeId, setInteriorTargetNodeId] = useState<string | null>(null);
  const workflowDocRef = useRef(workflowDoc); workflowDocRef.current = workflowDoc;
  const comfyNodesRef = useRef(comfyNodes); comfyNodesRef.current = comfyNodes;
  const comfyEdgesRef = useRef(comfyEdges); comfyEdgesRef.current = comfyEdges;
  const interiorWorkflowRef = useRef(interiorWorkflow); interiorWorkflowRef.current = interiorWorkflow;
  const interiorNodeIdRef = useRef(interiorNodeId); interiorNodeIdRef.current = interiorNodeId;
  const hasWorkflow = useMemo(() => Boolean(workflowDoc?.nodes?.length || comfyNodes.length), [workflowDoc, comfyNodes.length]);
  const isCurrent = useCallback((owner: typeof projectScopeRef.current) => belongsToWorkflowScope(owner, projectScopeRef.current), [projectScopeRef]);
  const notifyError = useCallback((projectId: string, label: string, error: unknown) => {
    console.error(label, error);
    if (projectScopeRef.current?.id === projectId) setStatusMessage(`${label}：${formatApiError(error)}`);
  }, [projectScopeRef, setStatusMessage]);
  const saveQueueRef = useRef<WorkflowDocumentSaveQueue | null>(null);
  if (!saveQueueRef.current) saveQueueRef.current = new WorkflowDocumentSaveQueue(async (projectId, value) => {
    await saveCanvasWorkflow(projectId, value.doc);
    await saveCanvasDoc(projectId, { positions: value.positions });
  }, (projectId, error) => notifyError(projectId, "自动保存画布失败，修改仍待保存", error));
  const queueSaveWorkflowDoc = useCallback((nodes: Node<ComfyNodeData>[], edges: Edge[]) => {
    const projectId = bindingsRef.current.projectId;
    if (!projectId) return;
    const graph = bindingsRef.current.graphCache;
    const doc = buildComfyWorkflow(workflowCanvasSnapshot(nodes, graph?.project_id === projectId ? graph : null), edges, workflowDocRef.current ?? { nodes: [], links: [] });
    const positions = Object.fromEntries(nodes.map((node) => [node.id, { x: Math.round(node.position.x), y: Math.round(node.position.y) }]));
    saveQueueRef.current!.schedule(projectId, { doc, positions });
    setWorkflowDoc(doc); workflowDocRef.current = doc;
  }, []);

  const refreshWorkflows = useCallback(async (requestedProject?: string) => {
    const projectId = requestedProject || bindingsRef.current.projectId;
    if (!projectId) return;
    const owner = projectScopeRef.current;
    try { const result = await api.listWorkflows(projectId); if (isCurrent(owner) && owner?.id === projectId) setWorkflowCatalog([...updateWorkflowCatalog(result.workflows)]); }
    catch (error) { notifyError(projectId, "读取工作流库失败", error); }
  }, [projectScopeRef, isCurrent, notifyError]);
  const clearWorkflow = useCallback(() => {
    setWorkflowDoc(null); workflowDocRef.current = null; setComfyNodes([]); comfyNodesRef.current = []; setComfyEdges([]); comfyEdgesRef.current = [];
    nodePositionsRef.current = {};
  }, [nodePositionsRef]);
  const loadCanvasDoc = useCallback(async (projectId: string) => {
    const owner = projectScopeRef.current;
    try {
      await saveQueueRef.current!.flush(projectId);
      const [view, workflow] = await Promise.all([getCanvasDoc(projectId), getCanvasWorkflow(projectId)]);
      if (!isCurrent(owner) || owner?.id !== projectId) return;
      if (workflow.source === "empty" || !Array.isArray(workflow.doc.nodes)) { clearWorkflow(); return; }
      const { nodes, edges, doc } = parseComfyWorkflow(workflow.doc);
      const positioned = nodes.map((node) => view.doc.positions?.[node.id] ? { ...node, position: view.doc.positions[node.id] } : node);
      setWorkflowDoc(doc); workflowDocRef.current = doc; setComfyNodes(positioned); comfyNodesRef.current = positioned; setComfyEdges(edges); comfyEdgesRef.current = edges;
      nodePositionsRef.current = Object.fromEntries(positioned.map((node) => [node.id, { x: Math.round(node.position.x), y: Math.round(node.position.y) }]));
    } catch (error) { if (isCurrent(owner)) notifyError(projectId, "读取画布工作流失败，未丢弃待保存修改", error); }
  }, [projectScopeRef, isCurrent, clearWorkflow, notifyError, nodePositionsRef]);

  const flushBeforeLayout = useCallback(async () => { if (currentProjectId) await saveQueueRef.current!.flush(currentProjectId); }, [currentProjectId]);

  const handleComfyLayoutChange = useCallback((nodes: Node<ComfyNodeData>[]) => {
    setComfyNodes(nodes); comfyNodesRef.current = nodes;
    nodePositionsRef.current = Object.fromEntries(nodes.map(n => [n.id, { ...n.position }]));
  }, [nodePositionsRef]);

  const handleComfyNodesChange = useCallback(
    (nodes: Node<ComfyNodeData>[]) => {
      setComfyNodes(nodes);
      comfyNodesRef.current = nodes;
      queueSaveWorkflowDoc(nodes, comfyEdgesRef.current);

      // 比较位置快照，若发生位置变动，记录一条 view 操作（只通过 saveCanvasDoc 回写位置，不 bump revision）
      const changed: { id: string; oldPos: { x: number; y: number }; newPos: { x: number; y: number } }[] = [];
      for (const n of nodes) {
        const curPos = { x: Math.round(n.position.x), y: Math.round(n.position.y) };
        const prevPos = nodePositionsRef.current[n.id];
        if (prevPos && (prevPos.x !== curPos.x || prevPos.y !== curPos.y)) {
          changed.push({ id: n.id, oldPos: prevPos, newPos: curPos });
        }
        nodePositionsRef.current[n.id] = curPos;
      }

      if (changed.length > 0) {
        const owner = projectScopeRef.current;
        const oldPosMap = Object.fromEntries(changed.map((c) => [c.id, c.oldPos]));
        const newPosMap = Object.fromEntries(changed.map((c) => [c.id, c.newPos]));

        const applyPositions = async (positionsToApply: Record<string, { x: number; y: number }>) => {
          if (!isCurrent(owner)) throw new Error("移动操作所属画布已切换");
          if (owner.id) await saveQueueRef.current!.flush(owner.id);
          setComfyNodes((prev) => {
            const next = prev.map((n) => {
              const p = positionsToApply[n.id];
              return p ? { ...n, position: { x: p.x, y: p.y } } : n;
            });
            comfyNodesRef.current = next;
            for (const [id, pos] of Object.entries(positionsToApply)) {
              nodePositionsRef.current[id] = pos;
            }
            return next;
          });
          if (currentProjectId) {
            await saveCanvasDoc(currentProjectId, { positions: positionsToApply });
          }
          if (isCurrent(owner)) setCanvasKey((prev) => prev + 1);
        };

        history.push({
          label: changed.length === 1 ? "移动节点" : `移动 ${changed.length} 个节点`,
          undo: async () => {
            await applyPositions(oldPosMap);
          },
          redo: async () => {
            await applyPositions(newPosMap);
          },
        });
      }
    },
    [queueSaveWorkflowDoc, currentProjectId, history.push, projectScopeRef, isCurrent, setCanvasKey]
  );

  const handleComfyEdgesChange = useCallback(
    (edges: Edge[]) => {
      const prevEdges = comfyEdgesRef.current;
      setComfyEdges(edges);
      comfyEdgesRef.current = edges;
      queueSaveWorkflowDoc(comfyNodesRef.current, edges);

      if (
        prevEdges !== edges &&
        (prevEdges.length !== edges.length || prevEdges.some((e, i) => e.id !== edges[i]?.id))
      ) {
        const isAdd = edges.length > prevEdges.length;
        const isRemove = edges.length < prevEdges.length;
        const label = isAdd ? "添加连线" : isRemove ? "删除连线" : "调整连线";
        const owner = projectScopeRef.current;

        const applyEdges = (targetEdges: Edge[]) => {
          if (!isCurrent(owner)) throw new Error("连线操作所属画布已切换");
          setComfyEdges(targetEdges);
          comfyEdgesRef.current = targetEdges;
          queueSaveWorkflowDoc(comfyNodesRef.current, targetEdges);
          setCanvasKey((prev) => prev + 1);
        };

        history.push({
          label,
          undo: () => applyEdges(prevEdges),
          redo: () => applyEdges(edges),
        });
      }
    },
    [queueSaveWorkflowDoc, history.push, projectScopeRef, isCurrent, setCanvasKey]
  );

  const handleWorkflowChange = useCallback(
    async (nodes: Node<ComfyNodeData>[], edges: Edge[]) => {
      setComfyNodes(nodes);
      comfyNodesRef.current = nodes;
      setComfyEdges(edges);
      comfyEdgesRef.current = edges;
      queueSaveWorkflowDoc(nodes, edges);
      if (!currentProjectId) return false;
      try { await saveQueueRef.current!.flush(currentProjectId); return true; }
      catch { return false; }
    },
    [queueSaveWorkflowDoc, currentProjectId]
  );



  const importWorkflowIntoGraph = useCallback(async (content: string, position?: WorkflowPosition, filename?: string, replaceNodeId?: string) => {
    const owner = projectScopeRef.current; const projectId = owner?.id;
    if (!projectId) { setStatusMessage("请先选择或创建一个项目"); return; }
    try {
      await saveQueueRef.current!.flush(projectId);
      const result = await importProjectWorkflow(api, { projectId, projectName: bindingsRef.current.projectName, content, position, filename, replaceNodeId });
      if (!result.previous) await saveCanvasWorkflow(projectId, { nodes: [], links: [] });
      if (!isCurrent(owner)) return;
      setGraphCache(result.graph); if (!result.previous) clearWorkflow();
      const restore = async (node: typeof result.node | null) => {
        if (!isCurrent(owner)) throw new Error("撤销所属项目已切换，请返回原画布");
        const graph = await api.getGraph(projectId);
        await api.patchGraph(projectId, { base_revision: graph.revision, note: "恢复工作流导入状态", ops: [
          ...(graph.nodes.some((current) => current.id === result.node.id) ? [{ op: "remove_node" as const, node_id: result.node.id }] : []),
          ...(node ? [{ op: "add_node" as const, node }, ...result.edges.map((edge) => ({ op: "add_edge" as const, edge })), ...result.links.map((link) => ({ op: "add_context_link" as const, link }))] : [])] });
        if (node && !result.previous) await api.saveCanvasPositions(projectId, { [node.id]: result.position });
        if (isCurrent(owner)) { await refreshGraph(projectId); setCanvasKey((value) => value + 1); }
      };
      history.push({ label: `${result.previous ? "替换" : "导入"}工作流「${result.node.title}」`, undo: () => restore(result.previous ?? null), redo: () => restore(result.node) });
      await refreshWorkflows(projectId); if (!isCurrent(owner)) return;
      setSelectedNodeIds([result.node.id]); setInspectingNodeId(null); await canvasRef.current?.refresh(); setStatusMessage(undefined);
    } catch (error) { if (isCurrent(owner)) notifyError(projectId, "导入工作流失败", error); }
  }, [projectScopeRef, isCurrent, setStatusMessage, setGraphCache, clearWorkflow, refreshGraph, setCanvasKey, history.push, refreshWorkflows, setSelectedNodeIds, setInspectingNodeId, canvasRef, notifyError]);
  const handleImportWorkflowContent = useCallback((content: string, position?: WorkflowPosition, replaceNodeId?: string) => importWorkflowIntoGraph(content, position, undefined, replaceNodeId), [importWorkflowIntoGraph]);
  const handleImportWorkflowFile = useCallback(async (file: File) => {
    const owner = projectScopeRef.current;
    try { const text = await file.text(); if (isCurrent(owner)) await importWorkflowIntoGraph(text, undefined, file.name); }
    catch (error) { if (owner?.id && isCurrent(owner)) notifyError(owner.id, "读取工作流文件失败", error); }
  }, [projectScopeRef, isCurrent, importWorkflowIntoGraph, notifyError]);
  const handleFoldIsland = useCallback(async () => {
    const nodes = comfyNodesRef.current; const base = workflowDocRef.current ?? { nodes: [], links: [] };
    if (!nodes.length && !base.nodes.length) { setStatusMessage("画布中暂无可折叠的 ComfyUI 孤岛节点"); return; }
    await importWorkflowIntoGraph(JSON.stringify(buildComfyWorkflow(nodes, comfyEdgesRef.current, base)),
      nodes.length ? { x: Math.min(...nodes.map((node) => node.position.x)), y: Math.min(...nodes.map((node) => node.position.y)) } : { x: 200, y: 160 },
      bindingsRef.current.projectName ? `${bindingsRef.current.projectName}-封装工作流` : undefined);
  }, [importWorkflowIntoGraph, setStatusMessage]);

  const openingInteriorRef = useRef<string | null>(null);
  const interiorWriteRef = useRef(Promise.resolve());
  const handleOpenInterior = useCallback(async (nodeId: string, updateRoute = true) => {
    const sequence = ++interiorOpenSequenceRef.current;
    const owner = projectScopeRef.current; const projectId = owner?.id; if (!projectId) return;
    try {
      const cached = bindingsRef.current.graphCache;
      const graph = cached?.project_id === projectId ? cached : await api.getGraph(projectId); const node = graph.nodes.find((candidate) => candidate.id === nodeId);
      if (!node || typeof node.params.workflow_id !== "string") throw new Error("未找到对应的工作流定义");
      const detail = await api.getWorkflow(projectId, node.params.workflow_id); if (!isCurrent(owner) || sequence !== interiorOpenSequenceRef.current) return;
      setInteriorNodeIdState(nodeId); interiorNodeIdRef.current = nodeId; setInteriorWorkflow(detail); interiorWorkflowRef.current = detail;
      if (updateRoute) { const path = canvasPath(projectId, nodeId); if (window.location.pathname !== path) window.history.pushState({}, "", path); }
      setStatusMessage(undefined);
    } catch (error) { if (isCurrent(owner)) notifyError(projectId, "加载内部工作流失败", error); }
  }, [projectScopeRef, isCurrent, setStatusMessage, notifyError]);
  const handleInteriorUpdate = useCallback((doc: ComfyWorkflowDoc, io: WorkflowIOSchema) => {
    const owner = projectScopeRef.current; const projectId = owner?.id; const nodeId = interiorNodeIdRef.current; const workflowId = interiorWorkflowRef.current?.workflow_id;
    if (!projectId || !nodeId || !workflowId) return Promise.resolve(false);
    const operation = interiorWriteRef.current.then(async () => {
      if (!isCurrent(owner) || interiorNodeIdRef.current !== nodeId || interiorWorkflowRef.current?.workflow_id !== workflowId) throw new Error("工作流编辑所属画布已切换");
      const result = await updateProjectWorkflowInterface(api, { projectId, nodeId, workflow: interiorWorkflowRef.current, doc, io });
      if (!isCurrent(owner) || interiorNodeIdRef.current !== nodeId) return;
      setInteriorWorkflow(result.workflow); interiorWorkflowRef.current = result.workflow; setGraphCache(result.graph); await refreshWorkflows(projectId);
      if (isCurrent(owner)) setStatusMessage("已更新工作流内部定义与封装接口");
    });
    const observed = operation.catch((error) => { if (isCurrent(owner)) notifyError(projectId, "更新工作流接口失败，保留当前编辑", error); });
    interiorWriteRef.current = observed; return operation.then(() => true, () => false);
  }, [projectScopeRef, isCurrent, setGraphCache, refreshWorkflows, setStatusMessage, notifyError]);
  const handleExportWorkflow = useCallback(() => {
    const nodes = comfyNodesRef.current; const doc = workflowDocRef.current;
    if (!doc || !nodes.length) { setStatusMessage("画布中暂无可导出的 ComfyUI 工作流"); return; }
    const output = buildComfyWorkflow(workflowCanvasSnapshot(nodes, bindingsRef.current.graphCache), comfyEdgesRef.current, doc);
    const url = URL.createObjectURL(new Blob([JSON.stringify(output, null, 2)], { type: "application/json" }));
    try { const anchor = document.createElement("a"); anchor.href = url; anchor.download = bindingsRef.current.projectName ? `${bindingsRef.current.projectName}.json` : "comfy-workflow.json";
      document.body.appendChild(anchor); anchor.click(); anchor.remove(); }
    finally { URL.revokeObjectURL(url); }
  }, [setStatusMessage]);
  useEffect(() => {
    interiorOpenSequenceRef.current++;
    clearWorkflow(); setInteriorNodeId(null); setInteriorWorkflow(null); setInteriorTargetNodeId(null); setWorkflowCatalog(NODE_CATALOG);
    if (currentProjectId) { void loadCanvasDoc(currentProjectId); void refreshWorkflows(currentProjectId); }
    return () => { if (currentProjectId) void saveQueueRef.current!.flush(currentProjectId).catch((error) => notifyError(currentProjectId, "离开画布时保存失败，修改仍待保存", error)); };
  }, [currentProjectId, clearWorkflow, loadCanvasDoc, refreshWorkflows, notifyError]);
  useEffect(() => {
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape" && interiorNodeId) { setInteriorNodeId(null); setInteriorWorkflow(null); } };
    window.addEventListener("keydown", escape); return () => window.removeEventListener("keydown", escape);
  }, [interiorNodeId]);
  useEffect(() => {
    const route = parseAppRoute(window.location.pathname);
    if (route.kind !== "canvas" || route.projectId !== currentProjectId || !route.workflowNodeId || route.workflowNodeId === interiorNodeId || route.workflowNodeId === openingInteriorRef.current) return;
    openingInteriorRef.current = route.workflowNodeId;
    void handleOpenInterior(route.workflowNodeId, false).finally(() => { openingInteriorRef.current = null; });
  }, [currentProjectId, interiorNodeId, handleOpenInterior]);
  return { workflowDoc, comfyNodes, comfyEdges, hasWorkflow, workflowCatalog, interiorNodeId, interiorWorkflow, interiorTargetNodeId,
    setComfyNodes, setComfyEdges, comfyNodesRef, comfyEdgesRef, setInteriorNodeId, setInteriorWorkflow, setInteriorTargetNodeId,
    refreshWorkflows, loadCanvasDoc, queueSaveWorkflowDoc, flushBeforeLayout, handleComfyLayoutChange, handleComfyNodesChange, handleComfyEdgesChange, handleWorkflowChange,
    importWorkflowIntoGraph, handleImportWorkflowContent, handleImportWorkflowFile, handleFoldIsland, handleOpenInterior, handleInteriorUpdate, handleExportWorkflow };
}
