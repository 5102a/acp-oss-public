import { createReadCoordinator } from "../sop-wizard/read-coordinator.ts";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, formatApiError, type AgentRunView } from "../../api.ts";
import { CanvasRequestScope } from "./request-scope.ts";

type Options = { projectId: string; reloadGraph: () => Promise<void>; selectedNodeIds: () => string[];
  showToast: (message: string, tone: "info" | "success" | "error") => void; onBusy: (busy: boolean) => void };
export function canvasAgentRunActive(run: AgentRunView | null): boolean {
  return Boolean(run && !["succeeded", "failed", "paused_human"].includes(run.status));
}
export function useCanvasExecution(options: Options) {
  const latest = useRef(options); latest.current = options;
  const scope = useRef(new CanvasRequestScope()); scope.current.update(options.projectId);
  const [agentRun, setAgentRun] = useState<AgentRunView | null>(null);
  const [nodeStates, setNodeStates] = useState<Record<string, { status: string }>>({});
  const [impact, setImpact] = useState<{ invalidated: Set<string>; reusable: Set<string> } | null>(null);
  const runRef = useRef(agentRun); runRef.current = agentRun;
  useEffect(() => { setAgentRun(null); setNodeStates({}); setImpact(null); }, [options.projectId]);
  useEffect(() => () => scope.current.invalidate(), []);
  useEffect(() => {
    if (!canvasAgentRunActive(agentRun)) return;
    let active = true;
    const projectId = options.projectId; const runId = agentRun!.agent_run_id;
    const ticket = scope.current.begin("poll");
    const reader = createReadCoordinator({ read: async () => {
        try {
          const run = await api.getAgentRun(runId);
          if (!active || !scope.current.isCurrent(ticket) || latest.current.projectId !== projectId || runRef.current?.agent_run_id !== runId) return;
          setAgentRun(run);
          const states = await api.listAgentNodeStates(runId);
          if (active && scope.current.isCurrent(ticket) && runRef.current?.agent_run_id === runId) setNodeStates(Object.fromEntries(states.map((state) => [state.node_id, { status: state.status }])));
        } catch { /* A transient poll failure must not fabricate a terminal state. */ }
    }, onData: () => {}, onError: () => {} });
    const poll = () => { if (!document.hidden) void reader.run(); };
    const timer = setInterval(poll, 1500);
    document.addEventListener("visibilitychange", poll);
    window.addEventListener("focus", poll);
    return () => { active = false; reader.dispose(); clearInterval(timer); document.removeEventListener("visibilitychange", poll); window.removeEventListener("focus", poll); };
  }, [agentRun?.agent_run_id, agentRun?.status, options.projectId]);
  const operation = useCallback(async (name: string, action: (current: Options, isCurrent: () => boolean) => Promise<void>) => {
    const current = latest.current; const ticket = scope.current.begin(name);
    const isCurrent = () => scope.current.isCurrent(ticket);
    current.onBusy(true);
    try { await action(current, isCurrent); }
    catch (cause) { if (isCurrent()) current.showToast(formatApiError(cause), "error"); }
    finally { if (isCurrent()) current.onBusy(false); }
  }, []);
  const autoBuild = useCallback(() => operation("auto-build", async (current, isCurrent) => {
    const run = await api.startAgentRun({ project_id: current.projectId, goal: "three-shot t2i", auto_mode_confirm: true, idempotency_key: `web-${crypto.randomUUID()}` });
    if (!isCurrent()) return;
    runRef.current = run; setAgentRun(run);
    current.showToast("已唤起 Agent 自动编排流水线，正在向画布生成节点...", "info"); void current.reloadGraph();
  }), [operation]);
  const validate = useCallback(() => operation("validate", async (current, isCurrent) => {
    const result = await api.validateGraph(current.projectId); if (!isCurrent()) return;
    current.showToast(result.ok ? "画布结构校验通过 (VALID)，无循环或断连错误" : `校验发现问题: ${result.issues.map((issue) => issue.message).join("; ")}`, result.ok ? "success" : "error");
  }), [operation]);
  const compile = useCallback(() => operation("compile", async (current, isCurrent) => {
    const snapshot = await api.compileGraph(current.projectId); if (!isCurrent()) return;
    current.showToast(`已成功编译快照: ${snapshot.snapshot_id} (hash: ${snapshot.content_hash.slice(0, 10)})`, "success");
  }), [operation]);
  const submitManual = useCallback(() => operation("compile-manual", async (current, isCurrent) => {
    const snapshot = await api.compileGraph(current.projectId); if (!isCurrent()) return;
    current.showToast(`画布快照已编译：${snapshot.snapshot_id} (hash: ${snapshot.content_hash.slice(0, 10)})`, "success"); void current.reloadGraph();
  }), [operation]);
  const impactCheck = useCallback(() => operation("impact", async (current, isCurrent) => {
    const ids = current.selectedNodeIds();
    if (!ids.length) { current.showToast("请先在画布中点击选中任意节点", "info"); return; }
    const result = await api.impactGraph(current.projectId, ids); if (!isCurrent()) return;
    setImpact({ invalidated: new Set(result.invalidated_node_ids), reusable: new Set(result.reusable_node_ids) });
    current.showToast(`影响分析完成: 下游失效重算 ${result.invalidated_node_ids.length} 个节点, 可复用 ${result.reusable_node_ids.length} 个节点`, "info");
  }), [operation]);
  return { impact, setImpact, nodeStates, isRunning: canvasAgentRunActive(agentRun), autoBuild, validate, compile, submitManual, impactCheck };
}
