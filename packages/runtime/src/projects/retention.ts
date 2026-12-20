import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync, unlinkSync } from "node:fs";
import { resolve, sep } from "node:path";
import {
  PlatformError,
  type ProjectPurgeCounts, type ProjectPurgeMode, type ProjectPurgePlan, type ProjectPurgePlanList, type ProjectPurgeReason, type ProjectPurgeResult,
  type ProjectPurgeSchedulerStatus,
} from "@acp/contract";
import type { RuntimeService } from "../store.ts";
import type { Store } from "../db.ts";
import { isRuntimeDraining } from "../runtime-maintenance.ts";
import { getProjectRunningWork } from "./project-running-work.ts";
import {
  buildReferenceIndex, documentMentions, DOCUMENT_TABLES, erasureOrder, forgetPurged, keptMaterials, normalizeSlugs,
  type PurgeCandidate, type ReferenceIndex, type SweepOptions,
} from "./purge-references.ts";
import { readReleaseFacts, releasedWorkReason, type ReleaseFacts } from "./purge-protection.ts";

/**
 * Recycle bin retention and permanent deletion (docs/product-spec.md 7.5).
 *
 * A project in the bin is removed for good after `retention_days` (default 30) by the automatic run, or earlier by the user's 「彻底删除」 button.
 * The days count from the later of the day the project went into the bin and the day this rule started (migration 0055 applied): a project that
 * was already in the bin before the platform had a countdown gets the full retention window from that day, never an immediate removal.
 * Removed means: the project's materials (rows, then the bytes nothing else references) and its canvas / workflow / graph documents are erased.
 * The project row itself stays (many append-only tables reference it by foreign key, and their rows are the record of every decision and every charge);
 * the removal is written to the append-only `project_purges` table (migration 0055) and the project disappears from the project list.
 *
 * Never removed, automatically or by hand: a project that holds a released work (purge-protection.ts: release authorizations, imported release packages,
 * release choices, MV drafts, the release records of ACP_RELEASES_DIR, MV projects of such songs; unreadable release records protect everything). Not
 * removed while work is in flight. A material that any retained record names stays, row and bytes (purge-references.ts: one sweep over every table).
 *
 * The removal runs in small steps so no request or scheduled run blocks the event loop or holds the SQLite write lock for long (the host lease renews from
 * another thread through the same database): the reference sweep reads the database in slices with yields (once per plan list or purge run, reused for at
 * most 60 s), then the documents and the removable materials are deleted in short transactions. Before every step the host lease (`beforeRun`) and the plan
 * (still in the bin, still not protected, still idle) are checked again. The step state lives in project_purge_runs (migration 0058): a process that dies
 * mid-way is continued by the next run (or the next 「彻底删除」), the project cannot be restored meanwhile, and the tombstone is written once, after the
 * last step.
 */

export const DEFAULT_PROJECT_RETENTION_DAYS = 30;
export const DEFAULT_PROJECT_PURGE_INTERVAL_HOURS = 6;
const DAY_MS = 86_400_000;
const NEW_FILE_GRACE_MS = 3_600_000;
/** The longest a reference sweep is reused. */
export const MAX_REFERENCE_SWEEP_AGE_MS = 60_000;
const PLAN_SLICE_MS = 40;

export interface ProjectPurgeConfig { retention_days: number; interval_hours: number; enabled: boolean; warnings: string[] }
/**
 * ACP_PROJECT_PURGE_RETENTION_DAYS (whole days, 1-3650, default 30), ACP_PROJECT_PURGE_INTERVAL_HOURS (0.01-168, default 6),
 * ACP_PROJECT_PURGE_ENABLED (0 / false / off switches the automatic run off). A value that does not parse is ignored with a warning,
 * never read as "purge immediately".
 */
export function resolveProjectPurgeConfig(env: NodeJS.ProcessEnv = process.env): ProjectPurgeConfig {
  const warnings: string[] = [];
  const number = (name: string, fallback: number, min: number, max: number, whole: boolean): number => {
    const raw = env[name]?.trim();
    if (!raw) return fallback;
    const value = Number(raw);
    if (!Number.isFinite(value) || value < min || value > max || (whole && !Number.isInteger(value))) {
      warnings.push(`${name}=${raw} 无效（${whole ? "整数" : "数字"} ${min}-${max}），使用默认值 ${fallback}`);
      return fallback;
    }
    return value;
  };
  const flag = env.ACP_PROJECT_PURGE_ENABLED?.trim().toLowerCase();
  return {
    retention_days: number("ACP_PROJECT_PURGE_RETENTION_DAYS", DEFAULT_PROJECT_RETENTION_DAYS, 1, 3650, true),
    interval_hours: number("ACP_PROJECT_PURGE_INTERVAL_HOURS", DEFAULT_PROJECT_PURGE_INTERVAL_HOURS, 0.01, 168, false),
    enabled: !(flag === "0" || flag === "false" || flag === "off" || flag === "no"),
    warnings,
  };
}

/** One committed step of a removal (tests use afterStep to stop the process between two steps). */
export type ProjectPurgeStep = { project_id: string; phase: "documents" | "materials" | "files"; table?: string; rows: number };

export interface ProjectRetentionOptions {
  retentionDays?: number;
  intervalHours?: number;
  /** Whether the automatic run is switched on (reported in the plan list); the scheduler decides whether it really runs. */
  autoEnabled?: boolean;
  now?: () => number;
  /** Called before every automatic run and before every step of a removal; throw to stop (the production Runtime checks that it still owns the host lease). */
  beforeRun?: () => void;
  env?: NodeJS.ProcessEnv;
  /** The release records folder (default: ACP_RELEASES_DIR of `env`); null = none configured. */
  releasesDir?: string | null;
  /** How long one reference sweep is reused, ms (default and maximum 60 000). */
  sweepMaxAgeMs?: number;
  /** Materials per delete transaction (default 50) and document rows per delete transaction (default 200). */
  materialBatch?: number;
  documentBatch?: number;
  /** Sweep tuning and test hooks (slice size, a callback per sweep, a callback per yield). */
  sweep?: Pick<SweepOptions, "sliceRows" | "sliceBytes" | "onSweep" | "onYield">;
  /** Called after every committed step of a removal. */
  afterStep?: (step: ProjectPurgeStep) => void | Promise<void>;
}

type ProjectRow = { project_id: string; name: string; status: "active" | "archived" | "trashed"; archived_at: string | null };
type RunRow = { project_id: string; purge_id: string; mode: ProjectPurgeMode; reason: string; retention_days: number; trashed_at: string | null; actor_json: string;
  plan_json: string; progress_json: string; started_at: string; updated_at: string };
type Progress = { documents: number; materials: number; material_bytes: number; bytes_deleted: number; bytes_left: number; steps: number;
  /** Storage keys (and sizes) of the last committed material batch whose files are not unlinked yet. */
  pending_keys: Array<[string, number]>;
  /** Document tables whose rows could not be erased (an append-only trigger or a foreign key); they stay and keep the materials they name. */
  kept_tables: string[] };
type Context = { index: ReferenceIndex; facts: ReleaseFacts };

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
const KEY = /^[0-9a-f]{2}\/[0-9a-f]{64}$/;
const yieldNow = () => new Promise<void>(done => setImmediate(done));
const EMPTY_PROGRESS: Progress = { documents: 0, materials: 0, material_bytes: 0, bytes_deleted: 0, bytes_left: 0, steps: 0, pending_keys: [], kept_tables: [] };

/** A removal stopped between two steps because the host lease was lost or the Runtime is draining; the next run continues it. */
class PurgeInterrupted extends Error {
  constructor(readonly deferred: "failed" | "runtime_draining", message: string) { super(message); this.name = "PurgeInterrupted"; }
}
/** SQLITE_CONSTRAINT (a foreign key, or a trigger's RAISE) in any of its extended codes. */
const isConstraintFailure = (error: unknown): boolean => (Number((error as { errcode?: unknown } | null)?.errcode) & 0xff) === 19;

export class ProjectRetentionService {
  private readonly store: Store;
  private readonly retentionDays: number;
  private readonly intervalHours: number;
  private readonly now: () => number;
  private readonly scheduler: ProjectPurgeSchedulerStatus;
  private readonly releasesDir: string | null;
  private readonly sweepMaxAgeMs: number;
  private readonly materialBatch: number;
  private readonly documentBatch: number;
  private index: ReferenceIndex | null = null;
  private building: { promise: Promise<ReferenceIndex>; key: string; generation: number } | null = null;
  private generation = 0;
  private readonly purging = new Set<string>();

  constructor(private readonly runtime: RuntimeService, private readonly options: ProjectRetentionOptions = {}) {
    this.store = runtime.getStore();
    const config = resolveProjectPurgeConfig(options.env);
    this.retentionDays = options.retentionDays ?? config.retention_days;
    this.intervalHours = options.intervalHours ?? config.interval_hours;
    if (!Number.isInteger(this.retentionDays) || this.retentionDays < 1) throw new Error("Project retention must be a whole number of days, at least 1");
    this.now = options.now ?? Date.now;
    this.scheduler = { enabled: options.autoEnabled ?? false, interval_hours: this.intervalHours, last_run_at: null, last_purged: [], last_error: null };
    this.releasesDir = options.releasesDir !== undefined ? options.releasesDir : ((options.env ?? process.env).ACP_RELEASES_DIR?.trim() || null);
    this.sweepMaxAgeMs = Math.min(options.sweepMaxAgeMs ?? MAX_REFERENCE_SWEEP_AGE_MS, MAX_REFERENCE_SWEEP_AGE_MS);
    this.materialBatch = Math.max(1, Math.floor(options.materialBatch ?? 50));
    this.documentBatch = Math.max(1, Math.floor(options.documentBatch ?? 200));
  }

  get retention_days(): number { return this.retentionDays; }
  /** Called by the scheduler when it starts or stops. */
  setSchedulerEnabled(enabled: boolean): void { this.scheduler.enabled = enabled; }

  private has(table: string): boolean { return this.store.hasTable(table); }
  /** Migrations 0055 (tombstones) and 0058 (step state) are applied. */
  available(): boolean { return this.has("project_purges") && this.has("project_purge_runs"); }
  private ruleStartedMs?: number | null;
  /** When the retention rule started on this database: migration 0055's applied_at (null when it is not applied or unreadable). */
  private ruleStarted(): number | null {
    if (this.ruleStartedMs !== undefined) return this.ruleStartedMs;
    let started: number | null = null;
    try {
      const row = this.store.db.prepare("SELECT applied_at FROM schema_migrations WHERE version=55").get() as { applied_at: string } | undefined;
      const parsed = row ? Date.parse(row.applied_at) : NaN;
      started = Number.isFinite(parsed) ? parsed : null;
    } catch { started = null; }
    return (this.ruleStartedMs = started);
  }
  private count(sql: string, ...args: string[]): number {
    return Number((this.store.db.prepare(sql).get(...args) as { n: number }).n);
  }

  // ---------------------------------------------------------------------------------------------------------------------------------------
  // Reference sweeps may be reused; release protection is reread before every plan and destructive step.
  // ---------------------------------------------------------------------------------------------------------------------------------------
  private releaseFacts(): ReleaseFacts {
    return readReleaseFacts(this.store, this.releasesDir, Date.now());
  }
  /** The reference sweep for these slugs: the cached one while it is fresh, the one being built, or a new one. */
  private referenceIndex(slugs: Iterable<string>): Promise<ReferenceIndex> {
    const normalized = normalizeSlugs(slugs), key = normalized.join("\n");
    const cached = this.index;
    if (cached && Date.now() - cached.built_at <= this.sweepMaxAgeMs && cached.slugs.join("\n") === key) return Promise.resolve(cached);
    if (this.building && this.building.key === key && this.building.generation === this.generation) return this.building.promise;
    const generation = this.generation;
    const promise = buildReferenceIndex(this.store.db, { ...this.options.sweep, slugs: normalized }).then(index => {
      if (this.generation === generation) this.index = index;
      return index;
    }).finally(() => { if (this.building?.promise === promise) this.building = null; });
    this.building = { promise, key, generation };
    return promise;
  }
  private async context(): Promise<Context> {
    const facts = this.releaseFacts();
    return { facts, index: await this.referenceIndex(facts.slugs.keys()) };
  }
  /** Any removal makes the shared sweep and the release facts stale. */
  private invalidate(): void { this.generation++; this.index = null; }

  private purgedAt(projectId: string): string | null {
    if (!this.has("project_purges")) return null;
    const row = this.store.db.prepare("SELECT purged_at FROM project_purges WHERE project_id=?").get(projectId) as { purged_at: string } | undefined;
    return row?.purged_at ?? null;
  }
  private runRow(projectId: string): RunRow | null {
    if (!this.has("project_purge_runs")) return null;
    return (this.store.db.prepare("SELECT * FROM project_purge_runs WHERE project_id=?").get(projectId) as RunRow | undefined) ?? null;
  }
  private progressOf(run: RunRow): Progress { return { ...EMPTY_PROGRESS, ...(JSON.parse(run.progress_json) as Partial<Progress>) }; }

  /** The project's materials and which of them stay. `alsoRetained`: ids named by document rows of the project that could not be erased. */
  private materialsOf(projectId: string, index: ReferenceIndex, alsoRetained?: ReadonlySet<string>): { candidates: PurgeCandidate[]; kept: Set<string> } {
    const candidates = this.store.db.prepare("SELECT material_id, retention_class, size_bytes, storage_object_id FROM materials_v2 WHERE project_id=? ORDER BY created_at, material_id")
      .all(projectId) as PurgeCandidate[];
    return { candidates, kept: keptMaterials(index, projectId, candidates, alsoRetained) };
  }
  /** Ids named by the project's document rows that stay (tables the removal could not erase). */
  private retainedDocumentMentions(projectId: string, keptTables: readonly string[]): Set<string> {
    const tables = keptTables.filter(table => this.has(table));
    return tables.length ? documentMentions(this.store.db, projectId, tables) : new Set();
  }
  private documentCount(projectId: string, skip: readonly string[] = []): number {
    let documents = 0;
    for (const table of DOCUMENT_TABLES) if (this.has(table) && !skip.includes(table)) documents += this.count(`SELECT COUNT(*) AS n FROM ${quote(table)} WHERE project_id=?`, projectId);
    return documents;
  }

  // ---------------------------------------------------------------------------------------------------------------------------------------
  // Plans
  // ---------------------------------------------------------------------------------------------------------------------------------------
  private requireRow(projectId: string): ProjectRow {
    return this.runtime.requireProject(projectId) as ProjectRow;
  }

  async plan(projectId: string): Promise<ProjectPurgePlan> {
    const row = this.requireRow(projectId);
    return this.planOf(row, await this.context());
  }

  private planOf(row: ProjectRow, context: Context): ProjectPurgePlan {
    const purgedAt = this.purgedAt(row.project_id);
    const base = { project_id: row.project_id, name: row.name, project_status: row.status, retention_days: this.retentionDays, purged_at: purgedAt };
    const none: ProjectPurgeCounts = { materials: 0, material_bytes: 0, documents: 0 };
    if (purgedAt) {
      return { ...base, state: "purged", trashed_at: row.archived_at, purge_at: null, days_left: null, protected: false, can_purge_now: false,
        reasons: [{ code: "already_purged", message: `项目已在 ${purgedAt} 彻底删除`, evidence: [] }], will_remove: none, will_keep: { materials: 0, material_bytes: 0 } };
    }
    const run = this.runRow(row.project_id), progress = run ? this.progressOf(run) : null;
    const { candidates, kept } = this.materialsOf(row.project_id, context.index, progress ? this.retainedDocumentMentions(row.project_id, progress.kept_tables) : undefined);
    const keptBytes = candidates.filter(item => kept.has(item.material_id)).reduce((sum, item) => sum + Number(item.size_bytes), 0);
    const totalBytes = candidates.reduce((sum, item) => sum + Number(item.size_bytes), 0);
    const will_remove: ProjectPurgeCounts = { materials: candidates.length - kept.size, material_bytes: totalBytes - keptBytes, documents: this.documentCount(row.project_id, progress?.kept_tables) };
    const will_keep = { materials: kept.size, material_bytes: keptBytes };
    const reasons: ProjectPurgeReason[] = [];
    const released = releasedWorkReason(context.facts, row, context.index, Boolean(run));
    if (row.status !== "trashed") {
      reasons.push({ code: "not_in_trash", message: row.status === "archived" ? "项目只是归档，没有进回收站；归档的项目随时可以恢复" : "项目还在使用；先删除进回收站", evidence: [] });
      if (released) reasons.push(released);
      return { ...base, state: "not_in_trash", trashed_at: null, purge_at: null, days_left: null, protected: Boolean(released), can_purge_now: false, reasons, will_remove, will_keep };
    }
    const trashedAt = row.archived_at ?? new Date(this.now()).toISOString();
    const running = getProjectRunningWork(this.store, row.project_id);
    if (!this.available()) reasons.push({ code: "purge_unavailable", message: "这个 Runtime 还没有应用迁移 0055 和 0058，不能清理项目", evidence: [] });
    if (run && progress) reasons.push({ code: "purge_in_progress", message: `彻底删除已于 ${run.started_at} 开始，尚未完成（已删除 ${progress.documents} 份文档、${progress.materials} 项素材）；${released ? "发行记录出现后清理已停止，剩下的内容保留" : "下一次清理会继续"}，完成前不能恢复`,
      evidence: [run.purge_id] });
    if (released) reasons.push(released);
    if (running) reasons.push(running);
    if (released) return { ...base, state: "protected", trashed_at: trashedAt, purge_at: null, days_left: null, protected: true, can_purge_now: false, reasons, will_remove, will_keep };
    if (run) return { ...base, state: running ? "blocked" : "due", trashed_at: run.trashed_at ?? trashedAt, purge_at: run.started_at, days_left: 0, protected: false,
      can_purge_now: !running && this.available(), reasons, will_remove, will_keep };
    const purgeAtMs = Math.max(Date.parse(trashedAt), this.ruleStarted() ?? this.now()) + this.retentionDays * DAY_MS;
    const due = this.now() >= purgeAtMs;
    const state = running ? "blocked" : due ? "due" : "scheduled";
    return { ...base, state, trashed_at: trashedAt, purge_at: new Date(purgeAtMs).toISOString(), days_left: due ? 0 : Math.ceil((purgeAtMs - this.now()) / DAY_MS),
      protected: false, can_purge_now: !running && this.available(), reasons, will_remove, will_keep };
  }

  /** Everything the automatic run looks at: the projects in the bin that are not removed yet, oldest first; one reference sweep for all of them. */
  async planAll(): Promise<ProjectPurgePlanList> {
    const context = await this.context();
    const rows = this.store.db.prepare("SELECT project_id,name,status,archived_at FROM projects WHERE status='trashed' ORDER BY archived_at ASC, project_id ASC").all() as ProjectRow[];
    const plans: ProjectPurgePlan[] = [];
    let slice = performance.now();
    for (const row of rows) {
      const plan = this.planOf(row, context);
      if (plan.state !== "purged") plans.push(plan);
      if (performance.now() - slice > PLAN_SLICE_MS) { await yieldNow(); slice = performance.now(); }
    }
    return { retention_days: this.retentionDays, checked_at: new Date(this.now()).toISOString(), scheduler: { ...this.scheduler, last_purged: [...this.scheduler.last_purged] }, plans };
  }

  // ---------------------------------------------------------------------------------------------------------------------------------------
  // Removal
  // ---------------------------------------------------------------------------------------------------------------------------------------
  /** The user's 「彻底删除」 (the route is web-credential only): the project must be in the bin, hold no released work and have nothing in flight. */
  async purgeManual(projectId: string): Promise<ProjectPurgeResult> {
    const plan = await this.plan(projectId);
    if (plan.state === "purged") throw new PlatformError("TASK_NOT_RUNNABLE", "项目已经彻底删除", "不需要再次删除。", 409);
    if (plan.state === "not_in_trash") throw new PlatformError("TASK_NOT_RUNNABLE", "项目不在回收站，不能彻底删除", "先把项目删除进回收站，再在回收站里彻底删除。", 409);
    if (plan.protected) throw new PlatformError("TASK_NOT_RUNNABLE", plan.reasons.find(reason => reason.code === "released_work")!.message, "已发行作品的素材永不清理；项目留在回收站即可，不会被自动清理。", 409);
    if (!this.available()) throw new PlatformError("ADAPTER_UNAVAILABLE", "项目清理记录未迁移", "应用版本化迁移 0055 和 0058 后重试。", 503);
    if (plan.state === "blocked") throw new PlatformError("TASK_NOT_RUNNABLE", plan.reasons.find(reason => reason.code === "running_work")!.message, "等项目里的任务结束或取消后再彻底删除。", 409);
    try { return await this.execute(projectId, "manual"); }
    catch (error) {
      if (error instanceof PurgeInterrupted) throw new PlatformError("ADAPTER_UNAVAILABLE", `彻底删除已暂停：${error.message}`, "已删除的部分不会恢复；下一次清理（或再次点「彻底删除」）会继续完成。", 503);
      throw error;
    }
  }

  /** The automatic run: removals that started and did not finish first, then every project in the bin past the retention days that is not protected and not busy. */
  async purgeExpired(): Promise<{ purged: ProjectPurgeResult[]; skipped: Array<{ project_id: string; state: string; reason: string }>; deferred: string | null }> {
    const outcome = { purged: [] as ProjectPurgeResult[], skipped: [] as Array<{ project_id: string; state: string; reason: string }>, deferred: null as string | null };
    try {
      this.options.beforeRun?.();
      if (!this.available()) { outcome.deferred = "migration_0055_missing"; return outcome; }
      if (isRuntimeDraining(this.store)) { outcome.deferred = "runtime_draining"; return outcome; }
      const listed = (await this.planAll()).plans;
      const started = new Set(listed.filter(plan => plan.reasons.some(reason => reason.code === "purge_in_progress")).map(plan => plan.project_id));
      for (const { project_id } of [...listed.filter(plan => started.has(plan.project_id)), ...listed.filter(plan => !started.has(plan.project_id))]) {
        this.options.beforeRun?.();
        if (isRuntimeDraining(this.store)) { outcome.deferred = "runtime_draining"; break; }
        const plan = await this.plan(project_id);
        if (plan.state !== "due") { if (plan.state !== "scheduled") outcome.skipped.push({ project_id: plan.project_id, state: plan.state, reason: plan.reasons[0]?.message ?? plan.state }); continue; }
        try { outcome.purged.push(await this.execute(project_id, "auto", true)); }
        catch (error) {
          if (error instanceof PurgeInterrupted) throw error;
          outcome.skipped.push({ project_id: plan.project_id, state: "failed", reason: error instanceof Error ? error.message : String(error) });
        }
        await yieldNow();
      }
      this.scheduler.last_error = null;
    } catch (error) {
      if (error instanceof PurgeInterrupted && error.deferred === "runtime_draining") { outcome.deferred = "runtime_draining"; this.scheduler.last_error = null; }
      else { outcome.deferred = "failed"; this.scheduler.last_error = error instanceof Error ? error.message : String(error); }
    } finally { this.invalidate(); }
    this.scheduler.last_run_at = new Date(this.now()).toISOString();
    this.scheduler.last_purged = outcome.purged.map(result => result.project_id);
    return outcome;
  }

  /** Before every step: the host lease, then the plan (still in the bin, not removed, not protected, idle). */
  private checkStep(projectId: string, index: ReferenceIndex): void {
    try { this.options.beforeRun?.(); } catch (error) { throw new PurgeInterrupted("failed", error instanceof Error ? error.message : String(error)); }
    if (isRuntimeDraining(this.store)) throw new PurgeInterrupted("runtime_draining", "Runtime 正在维护（drain），清理在下一次运行时继续");
    const row = this.store.getProject(projectId) as ProjectRow | undefined;
    if (!row || row.status !== "trashed") throw new PlatformError("TASK_NOT_RUNNABLE", "项目已不在回收站，清理停止", "核对项目状态。", 409);
    if (this.store.isProjectPurged(projectId)) throw new PlatformError("TASK_NOT_RUNNABLE", "项目已经彻底删除", "不需要再次删除。", 409);
    const facts = this.releaseFacts();
    if (normalizeSlugs(facts.slugs.keys()).join("\n") !== index.slugs.join("\n"))
      throw new PlatformError("TASK_NOT_RUNNABLE", "发行记录已变化，清理停止", "重新读取清理计划，核对最新发行保护后再继续。", 409);
    const released = releasedWorkReason(facts, row, index, Boolean(this.runRow(projectId)));
    if (released) throw new PlatformError("TASK_NOT_RUNNABLE", released.message, "已发行作品的素材永不清理；清理停止。", 409);
    const running = getProjectRunningWork(this.store, projectId);
    if (running) throw new PlatformError("TASK_NOT_RUNNABLE", running.message, "等项目里的任务结束或取消后，清理会继续。", 409);
  }

  /** `withinRun`: part of an automatic run, which keeps its sweep up to date after each project and drops it when the run ends; otherwise it is dropped now. */
  private async execute(projectId: string, mode: ProjectPurgeMode, withinRun = false): Promise<ProjectPurgeResult> {
    if (this.purging.has(projectId)) throw new PlatformError("TASK_NOT_RUNNABLE", "项目正在彻底删除", "等这次清理完成。", 409);
    this.purging.add(projectId);
    try { return await this.executeSteps(projectId, mode); }
    finally { this.purging.delete(projectId); if (!withinRun) this.invalidate(); }
  }

  private async executeSteps(projectId: string, requestedMode: ProjectPurgeMode): Promise<ProjectPurgeResult> {
    const db = this.store.db;
    let context = await this.context();
    this.checkStep(projectId, context.index);
    // 1. The step record: a new one, or the one a stopped removal left behind (its mode and actor are kept).
    let run = this.runRow(projectId);
    if (!run) {
      const plan = this.planOf(this.requireRow(projectId), context);
      if (plan.protected || !plan.can_purge_now) throw new PlatformError("TASK_NOT_RUNNABLE", "项目现在不能清理", plan.reasons[0]?.message ?? "核对清理计划。", 409);
      const actor = requestedMode === "manual"
        ? { kind: "human", surface: "project_trash_page", identity: "user-web-project-trash" }
        : { kind: "system", surface: "project_purge_scheduler", identity: "runtime-project-purge" };
      const at = new Date(this.now()).toISOString();
      run = this.store.transaction(() => {
        const existing = this.runRow(projectId);
        if (existing) return existing;
        db.prepare("INSERT INTO project_purge_runs(project_id,purge_id,mode,reason,retention_days,trashed_at,actor_json,plan_json,progress_json,started_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
          .run(projectId, `purge_${randomUUID()}`, requestedMode, requestedMode === "manual" ? "user_requested" : "retention_elapsed", this.retentionDays, plan.trashed_at, JSON.stringify(actor),
            JSON.stringify({ will_remove: plan.will_remove, will_keep: plan.will_keep, reasons: plan.reasons }), JSON.stringify(EMPTY_PROGRESS), at, at);
        return this.runRow(projectId)!;
      });
    }
    let progress = this.progressOf(run);
    const commit = (next: Progress): Progress => {
      db.prepare("UPDATE project_purge_runs SET progress_json=?, updated_at=? WHERE project_id=?").run(JSON.stringify(next), new Date(this.now()).toISOString(), projectId);
      return next;
    };
    // 2. Files of a material batch that committed before the process stopped.
    if (progress.pending_keys.length) {
      const files = this.removeBytes(new Map(progress.pending_keys), true);
      progress = this.store.transaction(() => commit({ ...progress, bytes_deleted: progress.bytes_deleted + files.deleted, bytes_left: progress.bytes_left + files.left, pending_keys: [] }));
    }
    // 3. The documents, a batch of rows per transaction.
    for (const table of DOCUMENT_TABLES) {
      if (!this.has(table) || progress.kept_tables.includes(table)) continue;
      for (;;) {
        this.checkStep(projectId, context.index);
        let rows = 0;
        try {
          progress = this.store.transaction(() => {
            rows = Number(db.prepare(`DELETE FROM ${quote(table)} WHERE rowid IN (SELECT rowid FROM ${quote(table)} WHERE project_id=? LIMIT ?)`).run(projectId, this.documentBatch).changes);
            return commit({ ...progress, documents: progress.documents + rows, steps: progress.steps + 1 });
          });
        } catch (error) {
          // A table an append-only trigger or a foreign key protects keeps its rows; they keep naming (and keeping) their materials. Anything else (a busy
          // lock, a full disk, an I/O error) stops this run; the next one resumes the same table.
          if (!isConstraintFailure(error)) throw new PurgeInterrupted("failed", `删除 ${table} 时出错：${error instanceof Error ? error.message : String(error)}`);
          progress = this.store.transaction(() => commit({ ...progress, kept_tables: [...progress.kept_tables, table] }));
          break;
        }
        if (rows) await this.options.afterStep?.({ project_id: projectId, phase: "documents", table, rows });
        if (rows < this.documentBatch) break;
        await yieldNow();
      }
    }
    // 4. The removable materials, a batch per transaction, their files after the batch commits. The sweep is refreshed when it gets older than its limit.
    context = await this.context();
    let index = context.index;
    const alsoRetained = this.retainedDocumentMentions(projectId, progress.kept_tables);
    let { candidates, kept } = this.materialsOf(projectId, index, alsoRetained);
    const order = erasureOrder(index, candidates.filter(item => !kept.has(item.material_id)).map(item => item.material_id));
    const erased: string[] = [];
    for (let at = 0; at < order.length; at += this.materialBatch) {
      context = await this.context();
      if (context.index !== index) { index = context.index; forgetPurged(index, projectId, erased, alsoRetained); ({ candidates, kept } = this.materialsOf(projectId, index, alsoRetained)); }
      this.checkStep(projectId, index);
      const batch = order.slice(at, at + this.materialBatch).filter(id => !kept.has(id));
      if (!batch.length) continue;
      const keys = new Map<string, number>(), done: string[] = [];
      progress = this.store.transaction(() => {
        let materials = 0, bytes = 0;
        for (const id of batch) {
          const row = db.prepare("SELECT storage_object_id, size_bytes, retention_class, project_id FROM materials_v2 WHERE material_id=?").get(id) as
            { storage_object_id: string; size_bytes: number; retention_class: string; project_id: string | null } | undefined;
          if (!row || row.project_id !== projectId || row.retention_class === "durable") continue;
          // Records that describe the material go with it (they have no foreign key to it but would dangle).
          if (this.has("material_lineages")) db.prepare("DELETE FROM material_lineages WHERE material_id=?").run(id);
          if (this.has("production_materials")) db.prepare("DELETE FROM production_materials WHERE material_id=?").run(id);
          if (this.has("material_media_info")) db.prepare("DELETE FROM material_media_info WHERE material_id=?").run(id);
          // The refinements started from this image go with it; the ones whose output this was stay as history (the output is cleared, the idempotency key still replays).
          if (this.has("image_refinements")) {
            if (this.has("image_refinement_aliases")) db.prepare("DELETE FROM image_refinement_aliases WHERE refinement_id IN (SELECT refinement_id FROM image_refinements WHERE source_material_id=?)").run(id);
            db.prepare("DELETE FROM image_refinements WHERE source_material_id=?").run(id);
            db.prepare("UPDATE image_refinements SET output_material_id=NULL,output_width=NULL,output_height=NULL,error=?,updated_at=? WHERE output_material_id=?").run("输出图片已随作品永久删除", new Date().toISOString(), id);
          }
          if (!Number(db.prepare("DELETE FROM materials_v2 WHERE material_id=?").run(id).changes)) continue;
          materials++; bytes += Number(row.size_bytes); done.push(id);
          keys.set(row.storage_object_id, Math.max(keys.get(row.storage_object_id) ?? 0, Number(row.size_bytes)));
        }
        return commit({ ...progress, materials: progress.materials + materials, material_bytes: progress.material_bytes + bytes, steps: progress.steps + 1, pending_keys: [...keys] });
      });
      erased.push(...done);
      await this.options.afterStep?.({ project_id: projectId, phase: "materials", rows: done.length });
      if (keys.size) {
        const files = this.removeBytes(keys);
        progress = this.store.transaction(() => commit({ ...progress, bytes_deleted: progress.bytes_deleted + files.deleted, bytes_left: progress.bytes_left + files.left, pending_keys: [] }));
        await this.options.afterStep?.({ project_id: projectId, phase: "files", rows: keys.size });
      }
      await yieldNow();
    }
    // 5. The tombstone, once every step committed (written with the step record's mode and actor; the step record goes in the same transaction).
    try { this.options.beforeRun?.(); } catch (error) { throw new PurgeInterrupted("failed", error instanceof Error ? error.message : String(error)); }
    const left = db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(size_bytes),0) AS b FROM materials_v2 WHERE project_id=?").get(projectId) as { n: number; b: number };
    const removed: ProjectPurgeCounts = { materials: progress.materials, material_bytes: progress.material_bytes, documents: progress.documents };
    const keptNow = { materials: Number(left.n), material_bytes: Number(left.b) };
    const purgedAt = new Date(this.now()).toISOString();
    const finalRun = run;
    this.store.transaction(() => {
      db.prepare("INSERT INTO project_purges(purge_id,project_id,mode,reason,retention_days,trashed_at,actor_json,plan_json,result_json,purged_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
        .run(finalRun.purge_id, projectId, finalRun.mode, finalRun.reason, finalRun.retention_days, finalRun.trashed_at, finalRun.actor_json, finalRun.plan_json,
          JSON.stringify({ removed, kept: keptNow, bytes_deleted: progress.bytes_deleted, bytes_left_on_disk: progress.bytes_left, steps: progress.steps, started_at: finalRun.started_at,
            ...(progress.kept_tables.length ? { kept_document_tables: progress.kept_tables } : {}) }), purgedAt);
      db.prepare("DELETE FROM project_purge_runs WHERE project_id=?").run(projectId);
    });
    // The shared sweep stays exact for the next project of the run: this project's documents and the erased materials' own rows no longer name anything,
    // except the rows of the tables that kept them, which are now retained records.
    forgetPurged(index, projectId, erased, alsoRetained);
    return { purge_id: finalRun.purge_id, project_id: projectId, mode: finalRun.mode, purged_at: purgedAt, removed, kept: keptNow, bytes_deleted: progress.bytes_deleted, bytes_left_on_disk: progress.bytes_left };
  }

  /** Deletes the files nothing references any more. A file another project's material still points at, or one written in the last hour (an upload may be
   * about to reference it), is left; the orphan sweep (check:material-gc) removes it later when it really is unreferenced. `resumed`: the keys of a batch whose
   * files a stopped removal may already have deleted (a missing file counts as neither deleted nor left). */
  private removeBytes(keys: Map<string, number>, resumed = false): { deleted: number; left: number } {
    let deleted = 0, left = 0;
    if (!keys.size) return { deleted, left };
    let root: string;
    try { root = realpathSync(resolve(this.runtime.getMaterialStorageRoot())); } catch { for (const size of keys.values()) left += size; return { deleted, left }; }
    for (const [key, size] of keys) {
      try {
        if (!KEY.test(key) || key.slice(0, 2) !== key.slice(3, 5)) throw new Error("not a content-addressed key");
        if (this.store.db.prepare("SELECT 1 FROM materials_v2 WHERE storage_object_id=? LIMIT 1").get(key)) { left += size; continue; }
        const path = resolve(root, key.slice(0, 2), key.slice(3));
        if (!path.startsWith(root + sep)) throw new Error("outside the material root");
        const shard = lstatSync(resolve(root, key.slice(0, 2)), { throwIfNoEntry: false });
        if (!shard && resumed) continue;
        if (!shard || !shard.isDirectory() || shard.isSymbolicLink()) throw new Error("unsafe shard directory");
        const stat = lstatSync(path, { throwIfNoEntry: false });
        if (!stat && resumed) continue;
        if (!stat || !stat.isFile() || stat.isSymbolicLink()) throw new Error("not a regular file");
        if (this.now() - stat.mtimeMs < NEW_FILE_GRACE_MS) { left += stat.size; continue; }
        unlinkSync(path);
        deleted += stat.size;
      } catch { left += size; }
    }
    return { deleted, left };
  }
}
