import { constants, getPriority, setPriority } from "node:os";

/**
 * The Runtime process runs above normal priority, so work at normal priority on the same machine (local gates and test runs, local Whisper, builds) cannot starve it.
 * Starved, its host-lease heartbeat worker misses the lease window and the Runtime stops itself by design (production restarts of 2026-10-19 and 2026-11-07).
 * The lease guarantee is unchanged; only the scheduler's share is. Best effort: a host that refuses (POSIX without the privilege) keeps normal priority, logged.
 * Children the Runtime starts do not inherit it on Windows (a process created without a priority class runs normal unless its parent is idle or below normal), and the
 * CPU-heavy CLI children lower themselves anyway. `ACP_RUNTIME_PRIORITY=normal` keeps normal priority.
 */
export type RuntimePriorityResult = { requested: "above_normal" | "normal"; priority: number | null; applied: boolean; note: string };
export function raiseRuntimePriority(env: NodeJS.ProcessEnv = process.env, os: { set: (priority: number) => void; get: () => number } = { set: priority => setPriority(0, priority), get: () => getPriority(0) }): RuntimePriorityResult {
  const value = (env.ACP_RUNTIME_PRIORITY ?? "above_normal").trim().toLowerCase();
  if (value === "normal") return { requested: "normal", priority: safeGet(os.get), applied: false, note: "ACP_RUNTIME_PRIORITY=normal：保持普通优先级" };
  if (value !== "above_normal") return { requested: "above_normal", priority: safeGet(os.get), applied: false, note: `ACP_RUNTIME_PRIORITY 只接受 above_normal 或 normal，收到 ${value}；保持当前优先级` };
  const target = constants.priority.PRIORITY_ABOVE_NORMAL;
  try {
    const current = os.get();
    // A higher priority already (lower number) is kept, never lowered.
    if (current <= target) return { requested: "above_normal", priority: current, applied: false, note: "已经不低于高于普通优先级" };
    os.set(target);
    const now = os.get();
    return { requested: "above_normal", priority: now, applied: now <= target, note: now <= target ? "已设为高于普通优先级" : `设置后读回 ${now}，系统没有接受` };
  } catch (error) {
    return { requested: "above_normal", priority: safeGet(os.get), applied: false, note: `系统拒绝提高优先级：${error instanceof Error ? error.message : String(error)}` };
  }
}
function safeGet(get: () => number): number | null { try { return get(); } catch { return null; } }
