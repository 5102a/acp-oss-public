import type { DatabaseSync } from "node:sqlite";
import { PlatformError } from "@acp/contract";
import { DramaSopRun, DramaSopEvent } from "@acp/contract/sop";

export interface DramaSopRepository {
  get(projectId: string, runId: string): DramaSopRun | undefined;
  list(projectId: string): DramaSopRun[];
  events(projectId: string, runId: string): DramaSopEvent[];
  replay(projectId: string, key: string, requestHash: string): DramaSopRun | undefined;
  create(run: DramaSopRun, key: string, requestHash: string, event: DramaSopEvent): DramaSopRun;
  commit(run: DramaSopRun, expectedRevision: number, key: string, requestHash: string, event: DramaSopEvent, guard?: () => void): DramaSopRun;
}

/** Application migration owns schema. Aggregate CAS, command receipt and event commit atomically. */
export class SqliteDramaSopRepository implements DramaSopRepository {
  constructor(private readonly db: DatabaseSync) {}
  private ready(): void {
    const row = this.db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name IN ('drama_sop_runs','drama_sop_commands','drama_sop_events','drama_sop_review_jobs')").get();
    if (Number(row?.n) !== 4) throw new PlatformError("ADAPTER_UNAVAILABLE", "当前数据库尚未安装SOP版本31迁移", "先在备份和在途任务对账后使用versioned数据库；SOP命令不会隐式修改生产schema。", 503);
  }
  private decode(row: unknown): DramaSopRun | undefined {
    if (!row) return undefined;
    const r = row as { revision: number; state_json: string; project_id: string; run_id: string };
    const state = DramaSopRun.parse(JSON.parse(r.state_json));
    if (state.revision !== r.revision || state.project_id !== r.project_id || state.run_id !== r.run_id) throw new PlatformError("GRAPH_CONFLICT", "SOP持久状态身份或revision失配", "审计原运行记录。", 409);
    return state;
  }
  get(projectId: string, runId: string): DramaSopRun | undefined { this.ready(); return this.decode(this.db.prepare("SELECT * FROM drama_sop_runs WHERE project_id=? AND run_id=?").get(projectId, runId)); }
  list(projectId: string): DramaSopRun[] { this.ready(); return this.db.prepare("SELECT * FROM drama_sop_runs WHERE project_id=? ORDER BY created_at,run_id").all(projectId).map(row => this.decode(row)!); }
  events(projectId: string, runId: string): DramaSopEvent[] { this.ready(); return this.db.prepare("SELECT event_json FROM drama_sop_events WHERE project_id=? AND run_id=? ORDER BY revision").all(projectId, runId).map(row => DramaSopEvent.parse(JSON.parse(String(row.event_json)))); }
  replay(projectId: string, key: string, requestHash: string): DramaSopRun | undefined {
    this.ready();
    const row = this.db.prepare("SELECT request_hash,result_json FROM drama_sop_commands WHERE project_id=? AND command_key=?").get(projectId, key);
    if (!row) return undefined;
    if (row.request_hash !== requestHash) throw new PlatformError("IDEMPOTENCY_CONFLICT", "SOP命令幂等键已绑定另一请求", "使用原请求或新幂等键。", 409);
    return DramaSopRun.parse(JSON.parse(String(row.result_json)));
  }
  private transaction<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try { const value = work(); this.db.exec("COMMIT"); return value; } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
  private append(run: DramaSopRun, key: string, requestHash: string, event: DramaSopEvent): void {
    if (event.run_id !== run.run_id || event.project_id !== run.project_id || event.revision !== run.revision) throw new Error("SOP事件与状态不一致");
    this.db.prepare("INSERT INTO drama_sop_events VALUES(?,?,?,?,?,?)").run(event.event_id, run.run_id, run.project_id, run.revision, JSON.stringify(event), event.created_at);
    this.db.prepare("INSERT INTO drama_sop_commands VALUES(?,?,?,?,?,?)").run(run.project_id, key, requestHash, run.run_id, JSON.stringify(run), run.updated_at);
  }
  create(run: DramaSopRun, key: string, requestHash: string, event: DramaSopEvent): DramaSopRun {
    return this.transaction(() => { const saved = this.replay(run.project_id, key, requestHash); if (saved) return saved;
      this.db.prepare("INSERT INTO drama_sop_runs VALUES(?,?,?,?,?,?)").run(run.run_id, run.project_id, run.revision, JSON.stringify(run), run.created_at, run.updated_at);
      this.append(run, key, requestHash, event); return run; });
  }
  commit(run: DramaSopRun, expectedRevision: number, key: string, requestHash: string, event: DramaSopEvent, guard?: () => void): DramaSopRun {
    return this.transaction(() => { const saved = this.replay(run.project_id, key, requestHash); if (saved) return saved;
      guard?.();
      if (run.revision !== expectedRevision + 1) throw new Error("SOP revision必须单步递增");
      const changed = this.db.prepare("UPDATE drama_sop_runs SET revision=?,state_json=?,updated_at=? WHERE project_id=? AND run_id=? AND revision=?").run(run.revision, JSON.stringify(run), run.updated_at, run.project_id, run.run_id, expectedRevision).changes;
      if (changed !== 1) throw new PlatformError("GRAPH_CONFLICT", "SOP状态已变化，命令未提交", "重新读取revision，不跳过阶段。", 409);
      this.append(run, key, requestHash, event); return run; });
  }
}
