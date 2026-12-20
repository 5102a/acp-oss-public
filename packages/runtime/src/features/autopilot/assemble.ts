import type { AutopilotKind } from "@acp/contract/autopilot";
import type { Store } from "../../db.ts";
import type { RuntimeService } from "../../store.ts";
import { DriveLeaseService } from "../../system/drive-lease-service.ts";
import type { SopBudgetCeilingPort } from "../../sop/synthesized-consent.ts";
import { CliRunner, spawnAcp, type CliRun } from "./cli-runner.ts";
import { RuntimeAutopilotDriver, type AutopilotDriverOptions } from "./driver.ts";
import { SqliteAutopilotGrants } from "./grants.ts";
import { buildKindModules, KIND_FACTORIES, type AutopilotKindContext, type AutopilotKindFactory } from "./kinds.ts";
import { OmpRunner, type OmpAgentLike, type OmpReceiptSource } from "./omp-runner.ts";
import { RuntimeAutopilotService } from "./service.ts";
import { summaryOf } from "./view.ts";
import { SqliteAutopilotStore } from "./store.ts";
import { ScreenwritingService } from "../screenwriting/service.ts";

/**
 * The autopilot assembled from what the Runtime has built (docs/plans/production-autopilot-20261111.md section 3): the store, the grants, the drive leases, the omp and cli runners, the driver,
 * the kind modules and the service. bootstrap/server.ts and the browser harness (tests/e2e/support/harness.ts) call this one function, so a product path in the tests runs the same objects the
 * Runtime does; only the OMP route, the `acp` runner and the kind factories differ.
 */
export interface AutopilotAssemblyOptions {
  runtime: RuntimeService;
  store: Store;
  /** The store and the grants when the Runtime built them early (the SOP model admission needs the grants before the rest exists); otherwise built here. */
  autopilotStore?: SqliteAutopilotStore;
  grants?: SqliteAutopilotGrants;
  dataDir: string;
  /** The Runtime a spawned `acp` points back at (the listening address is known only after `listen`). */
  baseUrl: () => string;
  /** false while the Runtime drains: no new side effect starts. */
  acceptingNewWork: () => boolean;
  omp: {
    /** The AgentService of the authorized OMP route; undefined when none is configured. */
    agent: () => OmpAgentLike | undefined;
    /** Throws when the route is not authorized right now. */
    routeCheck: (projectId: string) => void;
    receipts: OmpReceiptSource;
    deferMs?: number;
  };
  /** The SOP's RunningHub budget ledger: a user's raise of the coin ceiling moves its account (sop/synthesized-consent.ts). */
  budget?: SopBudgetCeilingPort;
  /** How `acp` commands run; the default spawns the repo's CLI. */
  cliRun?: CliRun;
  cliIsAlive?: (pid: number) => boolean;
  /** What the kind factories get besides the autopilot's own pieces (graph, jobs, executors, SOP services, the automatic MV executor). */
  kindContext?: Partial<Omit<AutopilotKindContext, "runtime" | "autopilotStore" | "grants" | "ownership" | "dataDir" | "baseUrl" | "now">>;
  factories?: Partial<Record<AutopilotKind, AutopilotKindFactory>>;
  now?: () => number;
  driver?: Partial<AutopilotDriverOptions>;
}

export function createAutopilot(options: AutopilotAssemblyOptions) {
  const now = options.now ?? Date.now;
  const store = options.autopilotStore ?? new SqliteAutopilotStore(options.store), grants = options.grants ?? new SqliteAutopilotGrants(store), leases = new DriveLeaseService(options.store);
  // The kinds are built before the driver; `wake` is bound late so a kind (the MV marker hook) can wake the driver as soon as something changes, not at the next sweep.
  let driverRef: { wake(productionId: string, reason: string): void } | undefined;
  const lateWake = (productionId: string, reason: string) => driverRef?.wake(productionId, reason);
  const kinds = buildKindModules({
    runtime: options.runtime, autopilotStore: store, grants, ownership: grants, dataDir: options.dataDir, baseUrl: options.baseUrl, now, wake: lateWake,
    ...(options.budget ? { budget: options.budget } : {}), ...options.kindContext,
  } as Parameters<typeof buildKindModules>[0], options.factories ?? KIND_FACTORIES);
  const omp = new OmpRunner({ screenwriting: new ScreenwritingService(options.runtime), grants, agent: options.omp.agent, routeCheck: options.omp.routeCheck, receipts: options.omp.receipts, ...(options.omp.deferMs === undefined ? {} : { deferMs: options.omp.deferMs }) });
  const cli = new CliRunner({ run: options.cliRun ?? spawnAcp, ...(options.cliIsAlive ? { isAlive: options.cliIsAlive } : {}) });
  const graphJobs = options.kindContext?.graphJobs;
  const driver = new RuntimeAutopilotDriver({ store, kinds, executors: { omp, cli }, leases, baseUrl: options.baseUrl, acceptingNewWork: options.acceptingNewWork, now: options.now,
    ...(graphJobs ? { jobEvents: { subscribe: listener => graphJobs.subscribe(job => listener({ project_id: job.project_id, status: job.status })) } } : {}), ...options.driver });
  driverRef = driver;
  const service = new RuntimeAutopilotService({ store, runtime: options.runtime, kinds, driver: () => driver, now: options.now, ...(options.budget ? { budget: options.budget } : {}) });
  return { store, grants, ownership: grants, leases, kinds, omp, cli, driver, service };
}
export type AutopilotAssembly = ReturnType<typeof createAutopilot>;

/**
 * The parts of the autopilot that other services need before the rest can be built: the store, the grants (the SOP model admission asks them) and the list source of the production list
 * (the wizard service asks it). `createAutopilot` takes them back so that the Runtime has one store and one grants object.
 */
export function createAutopilotCore(store: Store) {
  const autopilotStore = new SqliteAutopilotStore(store), grants = new SqliteAutopilotGrants(autopilotStore);
  return { autopilotStore, grants, indexSource: { list: () => autopilotStore.listProductions({ limit: 200 }).map(row => summaryOf(row, autopilotStore)) } };
}
export type AutopilotCore = ReturnType<typeof createAutopilotCore>;

/**
 * What `buildServer` takes from an assembled autopilot: the service for the routes, the driver (started when the server listens) and the ownership the SOP write routes ask. The Runtime
 * bootstrap and the browser harness both spread this, so a guard that works in a test is the guard the Runtime has.
 */
export function autopilotServerServices(autopilot: ReturnType<typeof createAutopilot> | undefined, options: { driver?: boolean } = {}) {
  return autopilot ? { autopilot: autopilot.service, autopilotOwnership: autopilot.ownership, ...(options.driver === false ? {} : { autopilotDriver: autopilot.driver }) } : {};
}
