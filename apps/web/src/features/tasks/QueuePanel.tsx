import { createReadCoordinator } from "../sop-wizard/read-coordinator.ts";
import React, { useState, useEffect } from "react";
import { api, formatApiError, type WorkItem } from "../../api.ts";
import { Stack, Inline, Alert, Card, Drawer, EmptyState, Loading, StatusChip, Tally, TallyRow } from "../../design-system/index.ts";

export interface QueuePanelProps {
  projectId: string;
  onClose: () => void;
}

interface SchedulerProject {
  project_id: string;
  name: string;
  priority: number;
  active_runs: number;
  queued_runs: number;
  max_active_runs: number;
  max_queued_runs: number;
}

interface QueueItem {
  id: string;
  title: string;
  status: string;
  progressText?: string;
  timestamp: string;
}

export function QueuePanel({ projectId, onClose }: QueuePanelProps): JSX.Element {
  const [items, setItems] = useState<QueueItem[]>([]);
  const [schedulerStats, setSchedulerStats] = useState<{ active: number; queued: number } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true); setItems([]); setSchedulerStats(null); setError(null);

    const fetchQueue = async () => {
      try {
        const [schedulerRes, workItemsRes] = await Promise.allSettled([
          api.getSchedulerState(),
          api.listWorkItems(projectId),
        ]);

        if (!active) return;

        // 1. Scheduler state parsing
        if (schedulerRes.status === "fulfilled" && schedulerRes.value) {
          const s = schedulerRes.value as { projects?: SchedulerProject[] };
          if (Array.isArray(s.projects)) {
            const currentProj = s.projects.find((p) => p.project_id === projectId);
            if (currentProj) {
              setSchedulerStats({
                active: currentProj.active_runs ?? 0,
                queued: currentProj.queued_runs ?? 0,
              });
            } else setSchedulerStats(null);
          }
        }

        const queueRows: QueueItem[] = [];

        // 2. Work items running/queued
        if (workItemsRes.status === "fulfilled" && Array.isArray(workItemsRes.value)) {
          const activeWorkItems = workItemsRes.value.filter((item: WorkItem) =>
            item.status === "running" || item.status === "queued"
          );
          for (const wi of activeWorkItems) {
            queueRows.push({
              id: wi.workitem_id,
              title: `任务 ${wi.pipeline_id || "无流水线"}`,
              status: wi.status,
              progressText: wi.status === "running" ? "执行中" : "排队中",
              timestamp: wi.created_at,
            });
          }
        }

        if (workItemsRes.status === "fulfilled") setItems(queueRows.sort((a, b) => b.timestamp.localeCompare(a.timestamp)));
        const failures = [
          schedulerRes.status === "rejected" ? "调度状态：" + formatApiError(schedulerRes.reason) : null,
          workItemsRes.status === "rejected" ? "任务队列：" + formatApiError(workItemsRes.reason) : null,
        ].filter(Boolean);
        setError(failures.length ? failures.join("；") + "。未更新来源保留上次成功数据，当前队列可能不完整。" : null);
      } catch (err) {
        if (!active) return;
        setError(formatApiError(err));
      } finally {
        if (active) {
          setLoading(false);
        }
      }
    };

    const reader = createReadCoordinator({ read: async () => { await fetchQueue(); }, onData: () => {}, onError: () => {} });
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

  return (
    <Drawer
      static
      open
      onClose={onClose}
      closeLabel="关闭面板"
      className="side-panel queue-panel"
      aria-label="执行队列"
      title="调度队列"
    >
      {schedulerStats && (
        <TallyRow>
          <Tally tone="run" count={schedulerStats.active} label="运行中" />
          <Tally tone="decide" count={schedulerStats.queued} label="排队中" />
        </TallyRow>
      )}

      {error && <Alert tone="danger">{error}</Alert>}

      {loading && items.length === 0 ? (
        <Loading label="加载队列中..." />
      ) : items.length === 0 ? (
        <EmptyState title={error ? "队列数据尚未完整读取" : "队列为空（无运行或排队中任务）"} />
      ) : (
        <Stack >
          {items.map((item) => {
            const isRunning = item.status === "running";
            const formattedTime = item.timestamp
              ? new Date(item.timestamp).toLocaleTimeString("zh-CN", { hour12: false })
              : "--";

            return (
              <Card key={item.id} variant="row" className="cv-item">
                <Inline  justify="between">
                  <strong className="cv-ellipsis">{item.title}</strong>
                  <StatusChip tone={isRunning ? "run" : "neutral"}>{isRunning ? "执行中" : "排队中"}</StatusChip>
                </Inline>

                <Inline className="cv-meta" justify="between">
                  <span>{item.progressText || item.status}</span>
                  <span>{formattedTime}</span>
                </Inline>
              </Card>
            );
          })}
        </Stack>
      )}
    </Drawer>
  );
}
