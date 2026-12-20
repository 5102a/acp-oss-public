import { StatusChip, type ChipTone } from "./design-system/index.ts";

export function time(value: string | null | undefined): string {
  if (!value) return "—";
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).format(new Date(value));
}

export function short(value: string | null | undefined, size = 12): string {
  if (!value) return "—";
  return value.length > size ? `${value.slice(0, size)}…` : value;
}

function statusLabel(status: string): string {
  const labels: Record<string, string> = {
    running: "运行中",
    succeeded: "已完成",
    failed: "失败",
    canceled: "已取消",
    paused_human: "等待人工",
    pending: "等待",
    cached: "缓存复用",
    invalidated: "待重跑",
    proposed: "待决策",
    accepted: "已接受",
    rejected: "已拒绝",
  };
  return labels[status] ?? status;
}

/** Production states mapped onto the five design-system states; the words stay the production words. */
const STATUS_TONE: Record<string, ChipTone> = {
  succeeded: "done",
  accepted: "done",
  cached: "done",
  failed: "fail",
  rejected: "fail",
  running: "run",
  paused_human: "decide",
  proposed: "decide",
  invalidated: "stall",
};

export function StatusPill({ status }: { status: string }) {
  return <StatusChip tone={STATUS_TONE[status] ?? "neutral"}>{statusLabel(status)}</StatusChip>;
}
