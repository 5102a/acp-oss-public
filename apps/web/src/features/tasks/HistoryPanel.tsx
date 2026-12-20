import { createReadCoordinator } from "../sop-wizard/read-coordinator.ts";
import React, { useState, useEffect } from "react";
import { api, formatApiError, materialDownloadUrl } from "../../api.ts";
import type { GraphJob } from "@acp/contract";
import { Stack, Alert, Button, Drawer, EmptyState, Loading, StatusChip, Pagination, usePagedItems, type ChipTone } from "../../design-system/index.ts";

type NodeRunSummary = Awaited<ReturnType<typeof api.listProjectNodeRuns>>["runs"][number];

export interface HistoryPanelProps {
  projectId: string;
  onClose: () => void;
}

export function HistoryPanel({
  projectId,
  onClose,
}: HistoryPanelProps): JSX.Element {
  const [nodeRuns, setNodeRuns] = useState<NodeRunSummary[]>([]);
  const [jobs, setJobs] = useState<GraphJob[]>([]);
  const [nodeTitles, setNodeTitles] = useState<Record<string, string>>({});
  const [canceling, setCanceling] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    let titlesRequested = false;
    setLoading(true);
    setNodeRuns([]);
    setJobs([]);
    setNodeTitles({});


    const fetchHistory = async () => {
      if (!titlesRequested) {
        titlesRequested = true;
        void api.getGraph(projectId).then(graph => {
          if (active) setNodeTitles(Object.fromEntries(graph.nodes.map(node => [node.id, node.title])));
        }).catch(() => { /* Historical runs retain their titles if the current graph is unavailable. */ });
      }
      try {
        const [nodeData, jobData] = await Promise.all([
          api.listProjectNodeRuns(projectId),
          api.listProjectGraphJobs(projectId),
        ]);
        if (!active) return;
        setNodeRuns(Array.isArray(nodeData.runs) ? nodeData.runs : []);
        setJobs(jobData);
        setError(null);
      } catch (err) {
        if (!active) return;
        setError(formatApiError(err));
      } finally {
        if (active) {
          setLoading(false);
        }
      }
    };

    const reader = createReadCoordinator({ read: async () => { await fetchHistory(); }, onData: () => {}, onError: () => {} });
    const poll = () => { if (!document.hidden) void reader.run(); };
    poll();
    const timer = setInterval(poll, 3000);
    document.addEventListener("visibilitychange", poll);
    window.addEventListener("focus", poll);

    return () => {
      active = false;
      reader.dispose();
      clearInterval(timer);
      document.removeEventListener("visibilitychange", poll);
      window.removeEventListener("focus", poll);
    };
  }, [projectId]);

  const cancelJob = async (jobId: string) => {
    setCanceling((ids) => new Set(ids).add(jobId));
    try {
      const changed = await api.cancelGraphJob(jobId);
      setJobs((entries) => entries.map((entry) => entry.job_id === jobId ? changed : entry));
      setError(null);
    } catch (err) { setError(formatApiError(err)); }
    finally { setCanceling((ids) => { const next = new Set(ids); next.delete(jobId); return next; }); }
  };

  const runsById = new Map(nodeRuns.map(run => [run.node_run_id, run]));
  const linkedIds = new Set(jobs.flatMap((job) => job.run_ids));
  const history = [
    ...jobs.map((job) => ({ job, run: runsById.get(job.run_ids.at(-1) ?? "") })),
    ...nodeRuns.filter((run) => !linkedIds.has(run.node_run_id)).map((run) => ({ job: undefined, run })),
  ].sort((a, b) => (b.job?.created_at ?? b.run!.created_at).localeCompare(a.job?.created_at ?? a.run!.created_at));

  const historyPage = usePagedItems(history, projectId + ":node-history");

  const chip = (tone: ChipTone, text: string) => <StatusChip tone={tone}>{text}</StatusChip>;
  const getStatusBadge = (status: string) => {
    switch (status) {
      case "succeeded":
        return chip("done", "已完成");
      case "failed":
        return chip("fail", "失败");
      case "canceled":
        return chip("neutral", "已取消");
      case "running":
        return chip("run", "运行中");
      case "paused":
        return chip("neutral", "已暂停");
      case "queued":
        return chip("neutral", "排队中");
      case "reconciling":
        return chip("run", "恢复确认中");
      default:
        return chip("neutral", status);
    }
  };
  const getNodeStatusBadge = (run: NodeRunSummary) => {
    if (run.status !== "succeeded" || !run.gate_decision) return getStatusBadge(run.status);
    if (run.gate_decision === "approved") return chip("done", "已放行");
    if (run.gate_decision === "rejected") return chip("fail", "已退回");
    return chip("decide", run.gate_decision === "awaiting_human" ? "待人工确认" : "已拦截");
  };

  return (
    <Drawer
      static
      open
      onClose={onClose}
      closeLabel="关闭面板"
      className="side-panel history-panel"
      aria-label="运行历史"
      title="运行历史"
    >
      {error && <Alert tone="danger">{error}</Alert>}

      {loading && history.length === 0 ? (
        <Loading label="加载历史中..." />
      ) : history.length === 0 ? (
        <EmptyState title={error ? "历史记录暂未完整读取" : "暂无历史运行记录"} />
      ) : (
        <Stack >
          {history.length > 0 && <div className="cv-heading">节点运行</div>}
          {historyPage.items.map(({ job, run }) => {
            const id = job?.job_id ?? run!.node_run_id;
            const title = run?.node_title ?? nodeTitles[job!.node_id] ?? job!.node_id;
            const status = job?.status ?? run!.status;
            const outputs = job?.outputs ?? run!.outputs;
            const failure = job?.error ?? run?.error;
            return (
            <details key={id} className="ds-card is-row cv-item run-item">
              <summary>
                <span>{title}</span>
                {run && status === run.status ? getNodeStatusBadge(run) : getStatusBadge(status)}
              </summary>
              <div className="cv-meta">
                {new Date(job?.created_at ?? run!.created_at).toLocaleString("zh-CN", { hour12: false })}{run ? ` · 图版本 v${run.graph_revision}` : ""}
              </div>
              <div className="cv-wrap-text">运行 ID：{id}</div>
              {Object.entries(run?.inputs ?? {}).map(([port, materialId]) => <div key={`in-${port}`} className="cv-wrap-text">输入 {port}：{materialId}</div>)}
              {Object.entries(outputs).map(([port, materialId]) => <div key={`out-${port}`} className="cv-wrap-text">输出 {port}：<a href={materialDownloadUrl(materialId)} download aria-label={`下载 ${title} 的 ${port} 输出`}>{materialId}</a></div>)}
              {failure?.message && (status === "canceled" ? <div className="cv-meta">{failure.message}</div> : <Alert tone="danger">{failure.message}</Alert>)}
              {job && ["queued", "running"].includes(status) && <Button size="sm" icon="circleX" busy={canceling.has(id)} onClick={() => void cancelJob(id)} aria-label={`取消 ${title} 的运行`}>{canceling.has(id) ? "取消中…" : "取消运行"}</Button>}
            </details>
          ); })}
          <Pagination {...historyPage} total={history.length} label="节点运行历史分页" />
        </Stack>
      )}
    </Drawer>
  );
}
