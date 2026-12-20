import { PlatformError } from "@acp/contract";
import type { AutopilotKind, DriveAutopilotResult } from "@acp/contract/autopilot";
import { AUTOPILOT_FINAL_JOB_STATES, AUTOPILOT_FINAL_PRODUCTION_STATES } from "@acp/contract/autopilot";
import type { DriveLeaseService } from "../../system/drive-lease-service.ts";
import { TRANSPORT_BLOCKED_AFTER_MS } from "./exit-map.ts";
import { MONEY_OUTCOME_CODES, SOURCE_GONE_OUTCOME_CODES, capDimensionOfCode, heldForMoney, nextAttemptNumber } from "./job-rules.ts";
import { runEndHook } from "./end-hooks.ts";
import { environmentWaiting, iso, isIdle, observationOfThrown, raiseBudgetWaiting, reconcileWaiting, sameDetail, stepOfLastJob, withEstimate } from "./driver-support.ts";
import type {
  AutopilotDriver, AutopilotJobRow, AutopilotKindModule, AutopilotProductionRow, AutopilotStateDetail, AutopilotStore, Decision, Executor, ExecutorContext, Facts, JobIntent, JobObservation,
} from "./types.ts";

/**
 * The driver that pushes productions forward inside the Runtime process (docs/plans/production-autopilot-20261111.md sections 3.4, 3.7, 10 and 11).
 * One tick = observe the open jobs (read only), then at most ONE new side effect: start one queued job, or ask the kind's pure planner what comes next and write its intent row first.
 * A job that runs for long is awaited in the background and wakes the production when it settles. Capabilities are limited globally (omp 1, cli 2).
 */
export interface AutopilotDriverOptions {
  store: AutopilotStore;
  kinds: ReadonlyMap<AutopilotKind, AutopilotKindModule>;
  executors: { omp: Executor; cli: Executor };
  leases: Pick<DriveLeaseService, "acquire" | "release">;
  baseUrl: () => string;
  /** false while the Runtime drains (exit 26): no new side effect is started; observing continues. */
  acceptingNewWork: () => boolean;
  now?: () => number;
  holder?: string;
  debounceMs?: number;
  sweepMs?: number;
  staggerMs?: number;
  leaseRenewMs?: number;
  limits?: { omp: number; cli: number };
  log?: (message: string, detail?: unknown) => void;
  /** Where GraphJobs end (GraphJobService.subscribe): a job that ends in a project a production owns wakes that production, so a drama's stage does not wait for the 60 s sweep. */
  jobEvents?: { subscribe(listener: (event: { project_id: string; status: string }) => void): () => void };
}

const LEASE_TTL_SECONDS = 120;
const UNKNOWN_RECHECK_MS = 5 * 60_000;
/** Rows of one job key in a round since it last passed: more means the planner does not converge (a defect). */
const MAX_ATTEMPT_ROWS = 12;
/** All rows of one job key in a round, passed ones too: the end of redoing (page rollbacks, rejections) within one round; the user starts another round or ends. */
const MAX_ROUND_ROWS = 40;

export class RuntimeAutopilotDriver implements AutopilotDriver {
  private readonly store: AutopilotStore;
  private readonly inflight = new Map<string, { production_id: string; capability: string; promise: Promise<void> }>();
  private readonly pending = new Map<string, ReturnType<typeof setTimeout>>();
  /** The clean-ups of productions that ended as failed (kind.onEnd); `idle` and `stop` wait for them. */
  private readonly endTasks = new Set<Promise<void>>();
  private readonly timed = new Map<string, { at: number; timer: ReturnType<typeof setTimeout> }>();
  private readonly ticks = new Map<string, { running: boolean; dirty: boolean; promise: Promise<void> | null }>();
  private readonly leaseIds = new Map<string, string>();
  private readonly holder: string;
  private abort = new AbortController();
  private stopping = false;
  private sweepTimer?: ReturnType<typeof setInterval>;
  private renewTimer?: ReturnType<typeof setInterval>;
  private unsubscribeJobs?: () => void;
  private leaseUnavailableLogged = false;

  constructor(private readonly options: AutopilotDriverOptions) {
    this.store = options.store;
    // One holder label per database: a Runtime that was killed and started again takes its own leases over at once instead of waiting for them to expire; a second live process is kept out by the host lease.
    this.holder = options.holder ?? "autopilot:runtime";
  }

  private now(): number { return this.options.now?.() ?? Date.now(); }
  private log(message: string, detail?: unknown): void { (this.options.log ?? ((m, d) => console.error(`[autopilot] ${m}`, d ?? "")))(message, detail); }
  private get limits() { return this.options.limits ?? { omp: 1, cli: 2 }; }

  // ---- lifecycle and wake ---------------------------------------------------------------------------------------------------------------------------

  async start(): Promise<void> {
    this.stopping = false;
    this.abort = new AbortController();
    // Plan section 10.2: first classify what was running when the previous process ended (read only), then wake every unfinished production, two seconds apart.
    const productions = this.store.unfinishedProductions().filter(production => !isIdle(production.state));
    for (const production of productions) {
      for (const job of this.store.openJobs(production.production_id)) {
        if (!["running", "unknown"].includes(job.state) || this.inflight.has(job.job_id) || job.not_before_ms !== null) continue;
        try { await this.look(job, production, true); } catch (error) { this.log("recovery of a job failed; it stays as it was", { job_id: job.job_id, error: String(error) }); }
      }
    }
    const stagger = this.options.staggerMs ?? 2000;
    productions.forEach((production, index) => {
      const timer = setTimeout(() => this.wake(production.production_id, "restart"), index * stagger);
      timer.unref?.();
    });
    this.sweepTimer ??= setInterval(() => this.wakeAll("sweep"), this.options.sweepMs ?? 60_000);
    this.sweepTimer.unref?.();
    this.renewTimer ??= setInterval(() => this.renewLeases(), this.options.leaseRenewMs ?? 30_000);
    this.renewTimer.unref?.();
    this.unsubscribeJobs ??= this.options.jobEvents?.subscribe(event => {
      if (!["succeeded", "failed", "canceled"].includes(event.status)) return;
      try { const owner = this.store.productionOfProject(event.project_id); if (owner) this.wake(owner.production_id, "graph-job"); } catch { /* observation never changes execution */ }
    });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    if (this.renewTimer) clearInterval(this.renewTimer);
    this.sweepTimer = this.renewTimer = undefined;
    this.unsubscribeJobs?.(); this.unsubscribeJobs = undefined;
    for (const timer of this.pending.values()) clearTimeout(timer);
    for (const entry of this.timed.values()) clearTimeout(entry.timer);
    this.pending.clear();
    this.timed.clear();
    this.abort.abort();
    // A running OMP call cannot be interrupted from here; the drain of a restart waits for it (plan section 10.3). A spawned `acp` was just killed: its job stays `running` and the next start recovers it.
    await Promise.race([Promise.allSettled([...[...this.inflight.values()].map(entry => entry.promise), ...this.endTasks]), new Promise(done => setTimeout(done, 10_000).unref?.())]);
    for (const [id, leaseId] of this.leaseIds) { try { this.options.leases.release(leaseId); } catch { /* the lease expires by itself */ } this.leaseIds.delete(id); }
  }

  wake(productionId: string, reason: string): void {
    if (this.stopping || this.pending.has(productionId)) return;
    const timer = setTimeout(() => { this.pending.delete(productionId); void this.runTick(productionId, reason); }, this.options.debounceMs ?? 200);
    timer.unref?.();
    this.pending.set(productionId, timer);
  }

  wakeAll(reason: string): void {
    for (const production of this.store.unfinishedProductions()) if (!isIdle(production.state)) this.wake(production.production_id, reason);
  }

  async drive(productionId: string): Promise<DriveAutopilotResult> {
    const production = this.store.getProduction(productionId);
    if (!production) throw new PlatformError("AUTOPILOT_NOT_FOUND", `制作 ${productionId} 不存在`, "acp autopilot list 查真实 id。", 404);
    if (isIdle(production.state)) return { production_id: productionId, state: production.state, accepted: false, detail: `制作现在是 ${production.state}，不会被驱动：${production.state === "draft" ? "等用户在页面确认开工" : production.state === "paused" ? "先 acp autopilot resume" : "已经结束"}` };
    let current = production;
    if (current.state_detail.halted) {
      // The one who fixed the defect says so by driving: the halt is lifted, the planner decides again from the facts.
      const { halted: _halted, ...rest } = current.state_detail;
      current = this.store.updateProduction(productionId, null, { state: "running", state_detail: { ...rest, resumed_at: iso(this.now()) } });
      this.store.appendEvent(productionId, "production.resumed", { by: "drive" });
    }
    this.wake(productionId, "drive");
    return { production_id: productionId, state: current.state, accepted: true, detail: this.hasInflight(productionId) ? "已有作业在跑，驱动会在它结束后接着推进" : "已唤醒驱动" };
  }

  async idle(): Promise<void> {
    for (;;) {
      const waits = [...[...this.ticks.values()].map(tick => tick.promise), ...[...this.inflight.values()].map(entry => entry.promise), ...this.endTasks].filter((value): value is Promise<void> => value !== null);
      if (!waits.length && !this.pending.size) return;
      if (waits.length) await Promise.allSettled(waits);
      else await new Promise(done => setTimeout(done, (this.options.debounceMs ?? 200) + 20));
    }
  }

  private hasInflight(productionId: string): boolean { return [...this.inflight.values()].some(entry => entry.production_id === productionId); }
  private slotsUsed(capability: string): number { return [...this.inflight.values()].filter(entry => entry.capability === capability).length; }
  private hasSlot(capability: string): boolean { return capability === "runtime" || this.slotsUsed(capability) < (capability === "omp" ? this.limits.omp : this.limits.cli); }

  private scheduleAt(productionId: string, atMs: number): void {
    const delay = Math.max(0, atMs - this.now()), existing = this.timed.get(productionId);
    if (existing && existing.at <= atMs && existing.at > this.now()) return;
    if (existing) clearTimeout(existing.timer);
    const timer = setTimeout(() => { this.timed.delete(productionId); this.wake(productionId, "not_before"); }, Math.min(delay, 2 ** 31 - 1));
    timer.unref?.();
    this.timed.set(productionId, { at: atMs, timer });
  }

  // ---- leases ----------------------------------------------------------------------------------------------------------------------------------------

  private acquireLease(productionId: string): boolean {
    try {
      const result = this.options.leases.acquire({ scope: `autopilot:${productionId}`, holder: this.holder, ttl_seconds: LEASE_TTL_SECONDS });
      if (!result.acquired) return false;
      if (result.lease_id) this.leaseIds.set(productionId, result.lease_id);
      return true;
    } catch (error) {
      if (!this.leaseUnavailableLogged) { this.leaseUnavailableLogged = true; this.log("drive leases are unavailable; driving without a lease", String(error)); }
      return true;
    }
  }
  private releaseLeaseIfQuiet(productionId: string): void {
    const leaseId = this.leaseIds.get(productionId);
    if (!leaseId || this.hasInflight(productionId)) return;
    try { this.options.leases.release(leaseId); } catch { /* it expires by itself */ }
    this.leaseIds.delete(productionId);
  }
  private renewLeases(): void { for (const entry of new Set([...this.inflight.values()].map(value => value.production_id))) this.acquireLease(entry); }

  // ---- the tick --------------------------------------------------------------------------------------------------------------------------------------

  private runTick(productionId: string, reason: string): Promise<void> {
    let state = this.ticks.get(productionId);
    if (!state) { state = { running: false, dirty: false, promise: null }; this.ticks.set(productionId, state); }
    if (state.running) { state.dirty = true; return state.promise ?? Promise.resolve(); }
    const entry = state;
    entry.running = true;
    entry.promise = (async () => {
      try {
        do {
          entry.dirty = false;
          try { await this.tick(productionId); }
          catch (error) {
            this.log("tick failed", { production_id: productionId, reason, error: String(error) });
            try { this.store.appendEvent(productionId, "alert", { where: "tick", error: String(error).slice(0, 500) }); } catch { /* the production may be gone */ }
          }
        } while (entry.dirty && !this.stopping);
      } finally { entry.running = false; entry.promise = null; }
    })();
    return entry.promise;
  }

  private async tick(productionId: string): Promise<void> {
    if (this.stopping) return;
    const production = this.store.getProduction(productionId);
    if (!production || isIdle(production.state)) return;
    if (!this.acquireLease(productionId)) return;
    try { await this.step(production); } finally { this.releaseLeaseIfQuiet(productionId); }
  }

  /** The cheap, pure bookkeeping of a tick that needs no planner. Returns true when the tick is over. */
  private async step(first: AutopilotProductionRow): Promise<void> {
    const id = first.production_id;
    let production = first;
    if (production.state === "queued") production = this.setState(production, "running", { reason: "已确认开工，驱动接手" });
    if (production.state_detail.halted) return;
    const kind = this.options.kinds.get(production.kind);
    if (!kind) { this.setState(production, "blocked", { reason: `${production.kind} 类制作还没有安装`, waiting: environmentWaiting(`${production.kind === "mv" ? "MV" : "漫剧"}自动制作还没有上线`) }); return; }
    const accepting = this.options.acceptingNewWork();
    let started = false;
    for (const job of this.store.openJobs(id)) {
      if (this.inflight.has(job.job_id)) continue;
      const now = this.now();
      if (job.not_before_ms !== null && job.not_before_ms > now) { this.scheduleAt(id, job.not_before_ms); continue; }
      if (job.state === "unknown" || (job.state === "running" && job.not_before_ms === null)) { await this.look(job, production, false); continue; }
      if (heldForMoney(job) && !this.raisedSince(id, job)) continue;
      if (started || !accepting || !this.hasSlot(job.capability)) continue;
      this.launch(job, production, kind);
      started = true;
    }
    production = this.store.getProduction(id)!;
    if (isIdle(production.state) || production.state_detail.halted) return;
    if (!started && accepting && this.store.openJobs(id).some(job => job.state === "queued" && (job.not_before_ms ?? 0) <= this.now() && !heldForMoney(job) && !this.inflight.has(job.job_id) && this.hasSlot(job.capability))) this.wake(id, "startable");
    const jobs = this.store.jobs(id);
    const unknown = jobs.filter(job => job.state === "unknown");
    if (unknown.length) {
      // An unknown outcome freezes the production: nothing new is planned, the job is only read again (a never-resubmit rule, plan section 11).
      this.setState(production, "blocked", { reason: "结果未知，已冻结", waiting: reconcileWaiting(unknown) });
      this.scheduleAt(id, this.now() + UNKNOWN_RECHECK_MS);
      return;
    }
    const held = jobs.find(job => heldForMoney(job) && !this.raisedSince(id, job));
    if (held) {
      // The page may have moved the run while the row waited for the raise (a rollback): such a row is canceled, never run later, and the planner plans from the run as it is now.
      const heldFacts = kind.heldIsStale ? await this.factsOf(production, jobs, kind) : null;
      if (!heldFacts || !kind.heldIsStale!(held, heldFacts)) { this.moneyHold(production, held); return; }
      this.store.updateJob(held.job_id, { state: "canceled", not_before_ms: null, outcome: { code: "HELD_JOB_SUPERSEDED", message: "等加预算期间页面改了进度，这一步不再需要；没有提交任何任务", fix: "不用处理：规划器按现在的进度继续。", retryable: false, recoverable: false, issues: [] } });
      this.store.appendEvent(id, "job.superseded", { job_id: held.job_id, job_key: held.job_key });
      this.wake(id, "held job superseded");
      return;
    }
    if (started || !accepting) return;
    const facts = await this.factsOf(production, jobs, kind);
    if (!facts) return;
    this.apply(facts.production, jobs, kind.plan(facts), kind);
  }

  private async factsOf(production: AutopilotProductionRow, jobs: readonly AutopilotJobRow[], kind: AutopilotKindModule): Promise<Facts | null> {
    try {
      const kindFacts = await kind.collectFacts(production, jobs);
      let facts: Facts = { production, jobs, root_grant: this.store.rootGrant(production.production_id), caps: this.store.currentCaps(production.production_id), spend: this.store.spendCounts(production.production_id), now_ms: this.now(), kind_facts: kindFacts };
      // The kind reports the references its facts reveal; the driver is the only writer of the production row.
      const refs = kind.refs?.(facts) ?? {}, patch: Record<string, string> = {};
      for (const key of ["project_id", "sop_run_id", "version_id", "run_root"] as const) if (refs[key] && refs[key] !== production[key]) patch[key] = refs[key]!;
      if (Object.keys(patch).length) facts = { ...facts, production: this.store.updateProduction(production.production_id, null, patch) };
      return facts;
    } catch (error) {
      // Reading the facts failed (a file is gone, the Runtime is half up): shown as blocked, read again by the next sweep; never guessed around.
      const message = error instanceof Error ? error.message : String(error);
      this.setState(production, "blocked", { reason: `读取现状失败：${message}`.slice(0, 300), waiting: environmentWaiting(`读取现状失败：${message}`.slice(0, 190)) });
      return null;
    }
  }

  private apply(production: AutopilotProductionRow, jobs: readonly AutopilotJobRow[], decision: Decision, kind: AutopilotKindModule): void {
    const carry = (extra: AutopilotStateDetail): AutopilotStateDetail => ({ ...(production.state_detail.resumed_at ? { resumed_at: production.state_detail.resumed_at } : {}), ...extra });
    switch (decision.kind) {
      case "run": return this.runIntent(production, jobs, decision.intent, kind);
      case "wait_job":
        this.setState(production, "running", carry({ reason: decision.detail }));
        if (decision.until_ms !== undefined) this.scheduleAt(production.production_id, decision.until_ms);
        return;
      case "wait_user": {
        const step = stepOfLastJob(jobs);
        this.setState(production, "waiting_user", carry({ waiting: withEstimate(production, decision.waiting, this.store.currentCaps(production.production_id), step, null, this.store), ...(decision.waiting.kind === "retry_round" && step ? { retry_step: step } : {}) }));
        return;
      }
      case "wait_agent": this.setState(production, "waiting_agent", carry({ waiting: decision.waiting })); return;
      case "blocked": this.setState(production, "blocked", carry({ waiting: decision.waiting, reason: decision.reason })); return;
      case "delivered": this.setState(production, "delivered", carry({ reason: decision.detail })); return;
      case "done": this.finish(production, "completed"); return;
      case "fail": this.finish(production, "failed", decision.end_reason, decision.user_words ?? decision.reason, decision.reason); return;
    }
  }

  private runIntent(production: AutopilotProductionRow, jobs: readonly AutopilotJobRow[], intent: JobIntent, kind: AutopilotKindModule): void {
    const attempt = nextAttemptNumber(jobs, intent.job_key, production.round);
    const rows = jobs.filter(job => job.job_key === intent.job_key && job.round === production.round);
    const sincePass = rows.length - (rows.map(job => job.state === "passed" || job.state === "passed_with_issues").lastIndexOf(true) + 1);
    if (attempt > MAX_ROUND_ROWS) {
      this.setState(production, "waiting_user", { waiting: { kind: "retry_round", label: `「${intent.label}」这一轮已经做了 ${attempt - 1} 次，到了一轮的上限。点「再来一轮」重新开始，或「结束」。`.slice(0, 200), href: null, command: null, estimate: null } });
      this.store.appendEvent(production.production_id, "alert", { where: "round_cap", job_key: intent.job_key, rows: attempt - 1 });
      return;
    }
    if (sincePass >= MAX_ATTEMPT_ROWS) {
      this.setState(production, "blocked", { reason: `${intent.job_key} 在这一轮已经写了 ${attempt - 1} 行，规划器没有收敛`, waiting: environmentWaiting("平台内部错误：同一作业重复规划，已停下") });
      this.store.appendEvent(production.production_id, "alert", { where: "planner", job_key: intent.job_key, rows: attempt - 1 });
      return;
    }
    let job: AutopilotJobRow;
    try { job = this.store.insertJob(production, intent, production.round, attempt); }
    // The production ended while this tick was planning: no new work for it.
    catch (error) { if ((error as { code?: string }).code === "AUTOPILOT_PRODUCTION_FINAL") return; throw error; }
    this.setState(production, "running", { reason: intent.label, ...(production.state_detail.resumed_at ? { resumed_at: production.state_detail.resumed_at } : {}) });
    if (this.options.acceptingNewWork() && this.hasSlot(job.capability)) this.launch(job, this.store.getProduction(production.production_id)!, kind);
  }

  // ---- jobs: start, look, settle ---------------------------------------------------------------------------------------------------------------------

  private executorOf(job: AutopilotJobRow, kind: AutopilotKindModule): Executor | undefined {
    return job.capability === "runtime" ? kind.runtimeExecutor : this.options.executors[job.capability];
  }

  private contextOf(job: AutopilotJobRow): ExecutorContext {
    return {
      now_ms: this.now(), signal: this.abort.signal, base_url: this.options.baseUrl(), acceptingNewWork: this.options.acceptingNewWork,
      record: ref => {
        const latest = this.store.getJob(job.job_id);
        if (latest && !AUTOPILOT_FINAL_JOB_STATES.includes(latest.state)) this.store.updateJob(job.job_id, { external_ref: { ...(latest.external_ref ?? {}), ...ref } });
      },
      heartbeat: () => {
        const latest = this.store.getJob(job.job_id);
        if (latest && !AUTOPILOT_FINAL_JOB_STATES.includes(latest.state)) this.store.updateJob(job.job_id, { heartbeat_at: iso(this.now()) });
        this.acquireLease(job.production_id);
      },
    };
  }

  /** The one side effect of a job whose intent row is already written: set it running first, then call the executor in the background. */
  private launch(job: AutopilotJobRow, production: AutopilotProductionRow, kind: AutopilotKindModule): void {
    // Read the production again right before the side effect: one that ended since the job was queued starts nothing (review2 finding 8).
    const fresh = this.store.getProduction(job.production_id);
    if (!fresh || AUTOPILOT_FINAL_PRODUCTION_STATES.includes(fresh.state)) return;
    const executor = this.executorOf(job, kind);
    if (!executor) {
      this.applyObservation(job, production, { state: "failed", outcome: { code: "AUTOPILOT_NO_EXECUTOR", message: `这类制作没有 ${job.capability} 执行器`, fix: "平台缺陷，已停下；修好后用 acp autopilot drive <id> 续跑。", retryable: false, recoverable: true, issues: [] },
        production: { state: "blocked", halted: true, reason: "没有执行器", waiting: environmentWaiting("平台内部错误：这类作业没有执行器，已停下") } });
      return;
    }
    const first = job.state === "queued" && job.transport_retries === 0 && job.external_ref === null;
    const running = this.store.updateJob(job.job_id, { state: "running", not_before_ms: null, heartbeat_at: iso(this.now()) });
    if (first) this.store.appendEvent(job.production_id, "job.started", { job_key: job.job_key, step: job.step, round: job.round, attempt: job.attempt, capability: job.capability });
    const promise = (async () => {
      let observation: JobObservation;
      try { observation = await executor.start(running, production, this.contextOf(running)); }
      catch (error) { observation = observationOfThrown(error); }
      // A stop aborted the call: the row stays `running` and the next start recovers it from its external reference.
      if (this.stopping && this.abort.signal.aborted) return;
      this.settle(running.job_id, observation);
    })().catch(error => this.log("job settle failed", { job_id: job.job_id, error: String(error) })).finally(() => {
      this.inflight.delete(job.job_id);
      this.releaseLeaseIfQuiet(job.production_id);
      if (!this.stopping) this.wakeAll("job-settled");
    });
    this.inflight.set(job.job_id, { production_id: job.production_id, capability: job.capability, promise });
  }

  /** Read only: where is this open job now? `recovering` = right after a restart (the executor's recover, which defaults to observe). */
  private async look(job: AutopilotJobRow, production: AutopilotProductionRow, recovering: boolean): Promise<void> {
    const kind = this.options.kinds.get(production.kind), executor = kind ? this.executorOf(job, kind) : undefined;
    if (!executor) return;
    const context = this.contextOf(job);
    const observation = recovering && executor.recover ? await executor.recover(job, production, context) : await executor.observe(job, production, context);
    this.applyObservation(job, production, observation);
  }

  private settle(jobId: string, observation: JobObservation): void {
    const job = this.store.getJob(jobId);
    if (!job) return;
    const production = this.store.getProduction(job.production_id);
    if (!production) return;
    this.applyObservation(job, production, observation);
  }

  private applyObservation(job: AutopilotJobRow, production: AutopilotProductionRow, obs: JobObservation): void {
    const current = this.store.getJob(job.job_id);
    if (!current || AUTOPILOT_FINAL_JOB_STATES.includes(current.state)) return;
    const now = this.now(), transport = obs.transport_failure === true;
    const external_ref = obs.external_ref || transport ? { ...(current.external_ref ?? {}), ...(obs.external_ref ?? {}), ...(transport ? { transport_since: current.external_ref?.transport_since ?? iso(now) } : {}) } : undefined;
    const outcome = obs.outcome ? { ...obs.outcome, issues: obs.outcome.issues ?? [] }
      : obs.state === "failed" && !current.outcome ? { code: "JOB_FAILED", message: "作业失败", fix: "看事件和作业详情；修好后用 acp autopilot drive <id> 续跑。", retryable: false, recoverable: true, issues: [] } : undefined;
    const updated = this.store.updateJob(job.job_id, {
      state: obs.state, ...(external_ref ? { external_ref } : {}), ...("result" in obs ? { result: obs.result } : {}), ...(outcome ? { outcome } : {}),
      ...(obs.not_before_ms !== undefined ? { not_before_ms: obs.not_before_ms } : {}), ...(obs.heartbeat ? { heartbeat_at: iso(now) } : {}),
      ...(obs.coins_actual !== undefined ? { coins_actual: obs.coins_actual } : {}), ...(transport ? { transport_retries: current.transport_retries + 1 } : {}),
    });
    if (obs.spend) { const root = this.store.rootGrant(job.production_id); if (root) this.store.recordSpend(job.production_id, obs.spend.kind, obs.spend.spend_key, root.grant_id); }
    if (transport) {
      this.store.appendEvent(job.production_id, "job.retry", { job_key: job.job_key, attempt: job.attempt, retries: updated.transport_retries, code: updated.outcome?.code, next_at: updated.not_before_ms === null ? null : iso(updated.not_before_ms) });
    } else if (obs.state !== "running" && obs.state !== "queued" && (obs.state !== current.state || AUTOPILOT_FINAL_JOB_STATES.includes(obs.state))) {
      this.store.appendEvent(job.production_id, `job.${obs.state}`, { job_key: job.job_key, attempt: job.attempt, ...(updated.outcome ? { code: updated.outcome.code } : {}), ...(updated.outcome?.issues.length ? { issues: updated.outcome.issues } : {}) });
    }
    if (updated.not_before_ms !== null && !AUTOPILOT_FINAL_JOB_STATES.includes(updated.state)) this.scheduleAt(job.production_id, updated.not_before_ms);
    const fresh = this.store.getProduction(job.production_id);
    if (!fresh || isIdle(fresh.state)) return;
    if (obs.production) this.applyHint(fresh, updated, obs.production);
    else if (updated.state === "failed" && updated.outcome && SOURCE_GONE_OUTCOME_CODES.includes(updated.outcome.code)) this.finish(fresh, "failed", "source_gone", updated.outcome.message, updated.outcome.code);
    else if (obs.state === "queued" && updated.outcome && MONEY_OUTCOME_CODES.includes(updated.outcome.code)) this.moneyHold(fresh, updated);
    else if (transport) this.transportState(fresh, updated);
  }

  private applyHint(production: AutopilotProductionRow, job: AutopilotJobRow, hint: NonNullable<JobObservation["production"]>): void {
    if (hint.state === "failed" || hint.end_reason) {
      this.finish(production, "failed", hint.end_reason ?? "fatal", hint.end_user_words ?? hint.reason ?? job.outcome?.message ?? "制作失败", hint.reason);
      return;
    }
    const waiting = hint.waiting ? withEstimate(production, hint.waiting, this.store.currentCaps(production.production_id), job.step, null, this.store) : undefined;
    const detail: AutopilotStateDetail = { ...(production.state_detail.resumed_at ? { resumed_at: production.state_detail.resumed_at } : {}), ...(hint.reason ? { reason: hint.reason } : {}), ...(waiting ? { waiting } : {}),
      ...(hint.halted ? { halted: { job_id: job.job_id, code: job.outcome?.code ?? "", at: iso(this.now()) } } : {}) };
    this.setState(production, hint.state, detail);
    if (hint.halted) this.store.appendEvent(production.production_id, "alert", { where: "job", job_key: job.job_key, code: job.outcome?.code ?? null, message: job.outcome?.message ?? hint.reason ?? "" });
  }

  private moneyHold(production: AutopilotProductionRow, job: AutopilotJobRow): void {
    const label = (job.outcome?.message ?? "预算用完，等你加预算").slice(0, 190);
    // A cloud stage that stopped before submitting says which ceiling it needs (its upper estimate on top of what is spent): the card suggests at least that.
    const needed = (job.result as { needed_rh_ceiling?: unknown } | null)?.needed_rh_ceiling;
    this.setState(production, "waiting_user", { reason: label, waiting: withEstimate(production, raiseBudgetWaiting(label, capDimensionOfCode(job.outcome?.code)), this.store.currentCaps(production.production_id), null,
      typeof needed === "number" && Number.isFinite(needed) ? needed : null, this.store) });
  }

  /** Transport failures retry for ever with backoff; after 30 unbroken minutes the page says "blocked" with the next time, the driver does not stop. */
  private transportState(production: AutopilotProductionRow, job: AutopilotJobRow): void {
    const since = Date.parse(job.external_ref?.transport_since ?? ""), now = this.now();
    if (Number.isFinite(since) && now - since >= TRANSPORT_BLOCKED_AFTER_MS) {
      const next = job.not_before_ms === null ? "稍后" : new Date(job.not_before_ms).toTimeString().slice(0, 5);
      const text = `第 ${job.transport_retries} 次重试，下次 ${next}：${job.outcome?.message ?? "传输失败"}`.slice(0, 190);
      this.setState(production, "blocked", { reason: text, waiting: environmentWaiting(text) });
    } else this.setState(production, "running", { reason: job.outcome?.message ?? "传输失败，稍后自动重试" });
  }

  private raisedSince(productionId: string, job: AutopilotJobRow): boolean {
    const last = this.store.grants(productionId).at(-1);
    return Boolean(last && last.created_at > job.updated_at);
  }

  private setState(production: AutopilotProductionRow, state: AutopilotProductionRow["state"], detail: AutopilotStateDetail): AutopilotProductionRow {
    if (production.state === state && sameDetail(production.state_detail, detail)) return production;
    try { return this.store.updateProduction(production.production_id, null, { state, state_detail: detail }); }
    catch (error) { if ((error as { code?: string }).code === "AUTOPILOT_PRODUCTION_FINAL") return production; throw error; }
  }

  private finish(production: AutopilotProductionRow, state: "completed" | "failed", endReason?: NonNullable<AutopilotProductionRow["end_reason"]>, words?: string, reason?: string): void {
    const timer = this.timed.get(production.production_id);
    if (timer) { clearTimeout(timer.timer); this.timed.delete(production.production_id); }
    let ended: AutopilotProductionRow;
    try {
      ended = this.store.updateProduction(production.production_id, null, { state, state_detail: reason ? { reason } : {}, ...(state === "failed" ? { end_reason: endReason ?? "fatal", end_user_words: (words ?? "制作失败").slice(0, 500) } : {}) });
    } catch (error) { if ((error as { code?: string }).code !== "AUTOPILOT_PRODUCTION_FINAL") throw error; return; }
    // A production that ended as failed leaves nothing of its own running: the kind stops what it started (a drama's SOP run), after the row is final.
    if (state === "failed") this.cleanUpEnded(ended);
  }

  cleanUpEnded(production: AutopilotProductionRow): void {
    const task: Promise<void> = runEndHook(this.options.kinds.get(production.kind), production, this.store, (message, detail) => this.log(message, detail)).finally(() => { this.endTasks.delete(task); });
    this.endTasks.add(task);
  }
}
