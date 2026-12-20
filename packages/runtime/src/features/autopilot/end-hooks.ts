import type { DramaSopService } from "../../sop/service.ts";
import type { AutopilotKindModule, AutopilotProductionRow, AutopilotStore } from "./types.ts";

/**
 * What a production leaves behind when it ends (docs/plans/production-autopilot-20261111.md section 11): the user's 「结束」, a source that is gone, a defect. The production row is final first
 * (nothing is driven any more); then the kind stops what it started, so that an ended drama does not leave its SOP run, with its cloud tasks and their cost, running unseen.
 * The hook is best effort and never changes the end: a failure is written as an `alert` event (`where: onEnd`) with the reason and the way to finish the clean-up by hand.
 */
export async function runEndHook(kind: AutopilotKindModule | undefined, production: AutopilotProductionRow, store: Pick<AutopilotStore, "appendEvent">, log?: (message: string, detail?: unknown) => void): Promise<void> {
  if (!kind?.onEnd) return;
  try {
    const done = await kind.onEnd(production);
    store.appendEvent(production.production_id, "production.end_cleanup", { kind: production.kind, ...(done?.detail ? { detail: done.detail } : {}) });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log?.("the clean-up of an ended production failed", { production_id: production.production_id, error: message });
    try { store.appendEvent(production.production_id, "alert", { where: "onEnd", error: message.slice(0, 500), fix: endFixOf(production) }); } catch { /* the production may be gone */ }
  }
}

/** How to finish a failed clean-up by hand, by kind (review2 finding 6: an MV is closed with the MV commands, not the SOP's). */
export function endFixOf(production: Pick<AutopilotProductionRow, "kind" | "song_id" | "aspect" | "project_id" | "sop_run_id">): string {
  if (production.kind === "mv") {
    const target = production.song_id && production.aspect ? ` --song ${production.song_id} --aspect ${production.aspect}` : "";
    return `制作已结束，但它的 MV 运行没有关掉：等在途的处理停下（acp leases list 看谁在驱动），再用 acp mv close${target} --reason abandoned --note <说明> --user-words <用户原话> 结束运行。`;
  }
  const run = production.project_id && production.sop_run_id ? ` ${production.project_id} ${production.sop_run_id}` : "";
  return `制作已结束，但它的 SOP 运行没有取消：用 acp sop get${run} 看当前 revision，再按 acp help sop cancel 取消这次运行。`;
}

/** A SOP run in one of these states has nothing left to cancel. */
const SETTLED_RUN_STATUSES: readonly string[] = ["canceled", "completed"];

/**
 * The drama's clean-up: cancel its SOP run (the SOP's own cancel also asks the bridge and the cloud producer to cancel what is still owned: external tasks, with their receipts kept for a read-only
 * check, are never resubmitted). A run that is already canceled or completed, or gone, needs nothing. The cancel is bound to the run's revision, so a driver that moved the run a moment ago is
 * read again once (the production is final, so nothing writes to the run after that).
 */
export function dramaEndHook(sop: Pick<DramaSopService, "get" | "cancel"> | undefined): NonNullable<AutopilotKindModule["onEnd"]> {
  return async production => {
    if (!sop || !production.project_id || !production.sop_run_id) return { detail: "还没有建运行，没有需要取消的" };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let run;
      try { run = sop.get(production.project_id, production.sop_run_id); } catch { return { detail: "运行已不存在" }; }
      if (SETTLED_RUN_STATUSES.includes(run.status)) return { detail: `运行已是 ${run.status}` };
      try {
        await sop.cancel(production.project_id, production.sop_run_id, { expected_revision: run.revision, idempotency_key: `autopilot-end:${production.production_id}:r${run.revision}` });
        return { detail: "已取消 SOP 运行" };
      } catch (error) {
        if (attempt === 1 || (error as { code?: string }).code !== "GRAPH_CONFLICT") throw error;
      }
    }
    return undefined;
  };
}
