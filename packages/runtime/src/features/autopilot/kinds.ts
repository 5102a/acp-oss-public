import type { AutopilotKind } from "@acp/contract/autopilot";
import type { FastifyInstance } from "fastify";
import type { RuntimeService } from "../../store.ts";
import type { GraphService } from "../../graph-service.ts";
import type { GraphJobService } from "../../graph-job-service.ts";
import type { GraphNodeExecutor } from "../../graph-node-executor.ts";
import type { DramaSopService } from "../../sop/service.ts";
import type { DramaSopPreparationService } from "../../sop/prepare.ts";
import type { DramaSopExecutionBridge } from "../../sop/execution-bridge.ts";
import type { AutomaticMvExecution } from "../video/execution/automatic-mv.ts";
import type { SopBudgetCeilingPort } from "../../sop/synthesized-consent.ts";
import type { AutopilotGrants, AutopilotKindModule, AutopilotOwnership, AutopilotStore } from "./types.ts";
import { createMvKind } from "./mv/index.ts";
import type { AutopilotStyleSource } from "./styles.ts";
import { createDramaKind } from "./drama/index.ts";
import { dramaEndHook } from "./end-hooks.ts";

/**
 * Where the kind modules (MV, drama) are plugged in (docs/plans/production-autopilot-20261111.md section 3.2). A kind is a factory: it gets what the Runtime has built and returns its steps,
 * its fact collector, its pure planner and its `runtime` executor; the driver, the store, the omp and cli runners and the view are the platform's and are the same for every kind.
 * The Runtime assembly (bootstrap/server.ts) calls `buildKindModules` with the services it has; a test assembles the same context with fakes.
 */
export interface AutopilotKindContext {
  runtime: RuntimeService;
  autopilotStore: AutopilotStore;
  grants: AutopilotGrants;
  ownership: AutopilotOwnership;
  graph?: GraphService;
  graphJobs?: GraphJobService;
  nodeExecutor?: GraphNodeExecutor;
  dramaSop?: DramaSopService;
  dramaSopPreparation?: DramaSopPreparationService;
  dramaSopExecutions?: DramaSopExecutionBridge;
  automaticMv?: AutomaticMvExecution;
  /** The SOP's RunningHub budget ledger, read only here: a cloud stage compares what is left with its upper estimate before it submits (review2 finding 2). */
  budget?: SopBudgetCeilingPort;
  /** The style preset library, for the writing prompts of the brief's `styles` (`resolveStyleSnapshots` in ./styles.ts). Absent in a bare fake: the kinds then use the names the user saw. */
  styles?: AutopilotStyleSource;
  /** The Runtime's data directory (the operator files, the OMP receipts). */
  dataDir: string;
  /** The Runtime a spawned `acp` points back at. */
  baseUrl: () => string;
  now: () => number;
}
export type AutopilotKindFactory = (context: AutopilotKindContext) => AutopilotKindModule;

/**
 * The installed kinds. Each implementer adds exactly one entry (the MV one, the drama one); leave the lines between them alone so that the two merge without touching each other.
 */
export const KIND_FACTORIES: Partial<Record<AutopilotKind, AutopilotKindFactory>> = {
  mv: context => createMvKind(context),   // owned by the MV implementer: features/autopilot/mv/index.ts






  drama: (context) => createDramaKind(context),   // owned by the drama implementer: features/autopilot/drama/index.ts
};

export function buildKindModules(context: AutopilotKindContext, factories: Partial<Record<AutopilotKind, AutopilotKindFactory>> = KIND_FACTORIES): Map<AutopilotKind, AutopilotKindModule> {
  const modules = new Map<AutopilotKind, AutopilotKindModule>();
  for (const [kind, factory] of Object.entries(factories) as Array<[AutopilotKind, AutopilotKindFactory]>) {
    const module = factory(context);
    if (module.kind !== kind) throw new Error(`autopilot kind factory for ${kind} returned a ${module.kind} module`);
    if (module.steps.length !== 8) throw new Error(`autopilot kind ${kind} must define exactly 8 steps`);
    // What an ended production leaves running is stopped by the kind; the drama's default is the cancel of its SOP run (a kind that brings its own `onEnd` keeps it).
    if (!module.onEnd && kind === "drama" && context.dramaSop) (module as { onEnd?: AutopilotKindModule["onEnd"] }).onEnd = dramaEndHook(context.dramaSop);
    modules.set(kind, module);
  }
  return modules;
}

/**
 * The ownership guard reaches the SOP write routes through the app (their registration is another owner's): `registerAutopilotOwnership` is called by the Runtime assembly,
 * `autopilotOwnershipOf(app)` by a route that must refuse a caller other than the driver (AUTOPILOT_OWNS_RUN, exit 24, next `acp autopilot get <id>`).
 */
const OWNERSHIP = Symbol.for("acp.autopilot.ownership");
export function registerAutopilotOwnership(app: FastifyInstance, ownership: AutopilotOwnership): void { (app as unknown as Record<symbol, AutopilotOwnership>)[OWNERSHIP] = ownership; }
export function autopilotOwnershipOf(app: FastifyInstance): AutopilotOwnership | undefined { return (app as unknown as Record<symbol, AutopilotOwnership | undefined>)[OWNERSHIP]; }
