import { PlatformError } from "@acp/contract";
import { AUTOPILOT_ERROR_CODES } from "@acp/contract/autopilot";
import type { AutopilotOwnership } from "../../features/autopilot/types.ts";

/**
 * Ownership guard of the SOP write routes (plan section 3.7). A drama run that an unfinished autopilot production drives is written only by the driver, which calls the services in
 * process and never comes through these routes. Every other caller of start, review, advance, cancel, validate, cross-review, revise, execute, the execution recover and reconcile
 * routes and select-best is refused with AUTOPILOT_OWNS_RUN (HTTP 409, `details.production_id`; the CLI shows exit 24 and `next.command` = `acp autopilot get <id>`).
 *
 * Not guarded on purpose: the human routes (checkpoint approval, decide), the reads, and the operator-credential configuration routes (policies, profile refresh, acceptance standards,
 * review reconciliation), which an operator uses to repair a run and which no agent holds a credential for.
 */
/** The ownership itself, or a function that looks it up when a request arrives (the Runtime assembly installs it on the app after the routes are registered: `autopilotOwnershipOf(app)`). */
export type OwnershipSource = AutopilotOwnership | (() => AutopilotOwnership | undefined);

export function assertRunNotOwnedByAutopilot(source: OwnershipSource | undefined, projectId: string, runId: string): void {
  const ownership = typeof source === "function" ? source() : source;
  const owner = ownership?.ownerOfRun(projectId, runId);
  if (!owner) return;
  // The production id rides in `details`: the CLI turns it into exit 24 with `next.command = acp autopilot get <id>` (cli/src/autopilot/result.ts).
  throw PlatformError.fromEnvelope({ code: AUTOPILOT_ERROR_CODES.OWNS_RUN, message: `这个漫剧运行由自动制作 ${owner.production_id} 驱动（${owner.state}），其它调用不能改它`,
    fix: `acp autopilot get ${owner.production_id} 看它做到哪一步、在等什么；要停下它请在页面「结束」或运行 acp autopilot end ${owner.production_id}。`, details: { production_id: owner.production_id, state: owner.state } }, 409);
}
