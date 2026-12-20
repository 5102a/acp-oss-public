import { randomUUID } from "node:crypto";
import {
  OPERATION_RUN_DEFAULT_TTL_SECONDS, OPERATION_RUN_LIST_DEFAULT_LIMIT, PlatformError, operationRunStatusOf, redactOperationArgv, redactOperationCommandLine, redactOperationResult, redactOperationText,
  type FinishOperationRunInput, type HeartbeatOperationRunInput, type OperationRun, type OperationRunListQuery, type OperationRunNext, type StartOperationRunInput,
} from "@acp/contract";
import type { Store } from "../db.ts";

interface Row {
  run_id: string; command: string; argv_json: string; subject: string | null; holder: string; host: string; pid: number | null; lease_id: string | null; ttl_seconds: number;
  status: string; exit_code: number | null; exit_class: string | null; error_code: string | null; fix_code: string | null;
  next_actor: string | null; next_action: string | null; next_command: string | null; next_detail: string | null; result_json: string | null;
  started_at_ms: number; heartbeat_at_ms: number; finished_at_ms: number | null;
}
const iso = (ms: number): string => new Date(ms).toISOString();
/** History kept: runs started within this long ago, and at most this many (the newest). Pruned when a run starts. */
const KEEP_MS = 30 * 24 * 3_600_000;
const KEEP_ROWS = 5000;

/** The Runtime's clock decides: a run that has no result and whose last heartbeat is older than its ttl is `abandoned`. */
const stale = (row: Row, now: number): boolean => row.status === "running" && now - row.heartbeat_at_ms > row.ttl_seconds * 1000;

function view(row: Row, now: number): OperationRun {
  const next: OperationRunNext | null = row.next_actor === null && row.next_action === null && row.next_command === null && row.next_detail === null ? null
    : { actor: row.next_actor as OperationRunNext["actor"], action: row.next_action, command: row.next_command, detail: row.next_detail };
  return {
    run_id: row.run_id, command: row.command, argv: JSON.parse(row.argv_json) as string[], subject: row.subject, holder: row.holder, host: row.host, pid: row.pid, lease_id: row.lease_id,
    status: stale(row, now) ? "abandoned" : row.status as OperationRun["status"], ttl_seconds: row.ttl_seconds,
    exit_code: row.exit_code, exit_class: row.exit_class as OperationRun["exit_class"], error_code: row.error_code, fix_code: row.fix_code as OperationRun["fix_code"], next,
    result: row.result_json === null ? null : JSON.parse(row.result_json) as Record<string, unknown>,
    started_at: iso(row.started_at_ms), heartbeat_at: iso(row.heartbeat_at_ms), finished_at: row.finished_at_ms === null ? null : iso(row.finished_at_ms),
  };
}

/** A string the Runtime keeps from a client: secrets in URLs and query parameters masked, a length cap (the contract has checked the length already; this is the last guard). */
const clean = (text: string | null | undefined, max: number): string | null => text === null || text === undefined ? null : redactOperationText(text).slice(0, max);

/** A result summary keeps no secret: the value under a token / secret / cookie key is replaced and every string is masked; the shape and the size were checked by the contract. */
function cleanResult(result: Record<string, unknown> | null | undefined): string | null {
  return result === null || result === undefined ? null : JSON.stringify(redactOperationResult(result));
}

/**
 * Operation runs (docs/cli-operations.md): the Runtime's record of the long `acp` operations, so any agent, shell or machine can read what is running or how it ended.
 * One row per run. A client-chosen run_id makes start idempotent. Heartbeats keep a run alive; the Runtime's own clock shows a silent one as `abandoned`. The first finish wins.
 */
export class OperationRunService {
  constructor(private readonly store: Store, private readonly clock: () => number = Date.now) {}

  private ready(): void {
    if (!this.store.hasTable("operation_runs")) throw new PlatformError("ADAPTER_UNAVAILABLE", "此 Runtime 数据库没有 operation_runs 表（迁移 0073 之前）", "使用已升级到最新迁移的版本化 Runtime；客户端遇到这个错误会照常执行命令，只是不记录这次运行。", 503);
  }

  private find(runId: string): Row {
    const row = this.store.db.prepare("SELECT * FROM operation_runs WHERE run_id=?").get(runId) as unknown as Row | undefined;
    if (!row) throw new PlatformError("TASK_NOT_FOUND", `操作运行 ${runId} 不存在：已过保留期，或 run_id 写错`, "acp runs list 看现有的运行。", 404);
    return row;
  }

  start(input: StartOperationRunInput): OperationRun {
    this.ready();
    return this.store.transaction(() => {
      const now = this.clock(), db = this.store.db;
      const row: Row = {
        run_id: input.run_id ?? `oprun_${randomUUID()}`, command: input.command, argv_json: JSON.stringify(redactOperationArgv(input.argv ?? [])), subject: clean(input.subject, 200), holder: input.holder,
        host: input.host, pid: input.pid ?? null, lease_id: input.lease_id ?? null, ttl_seconds: input.ttl_seconds ?? OPERATION_RUN_DEFAULT_TTL_SECONDS, status: "running", exit_code: null, exit_class: null, error_code: null, fix_code: null,
        next_actor: null, next_action: null, next_command: null, next_detail: null, result_json: null, started_at_ms: now, heartbeat_at_ms: now, finished_at_ms: null,
      };
      const existing = input.run_id ? db.prepare("SELECT * FROM operation_runs WHERE run_id=?").get(row.run_id) as unknown as Row | undefined : undefined;
      if (existing) {
        // A retried start (same request) answers the same row. The same id for another operation is a client bug, not a retry.
        const same = existing.command === row.command && existing.argv_json === row.argv_json && existing.subject === row.subject && existing.holder === row.holder && existing.host === row.host && existing.pid === row.pid;
        if (!same) throw new PlatformError("IDEMPOTENCY_CONFLICT", `run_id ${row.run_id} 已用于另一次操作（${existing.command}，持有者 ${existing.holder}）`, "每次运行换一个新的 run_id；重试同一次开始请原样重发。", 409);
        return view(existing, now);
      }
      db.prepare("DELETE FROM operation_runs WHERE started_at_ms < ?").run(now - KEEP_MS);
      db.prepare("DELETE FROM operation_runs WHERE run_id NOT IN (SELECT run_id FROM operation_runs ORDER BY started_at_ms DESC, run_id DESC LIMIT ?)").run(KEEP_ROWS - 1);
      db.prepare(`INSERT INTO operation_runs (run_id,command,argv_json,subject,holder,host,pid,lease_id,ttl_seconds,status,started_at_ms,heartbeat_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(row.run_id, row.command, row.argv_json, row.subject, row.holder, row.host, row.pid, row.lease_id, row.ttl_seconds, row.status, row.started_at_ms, row.heartbeat_at_ms);
      return view(row, now);
    });
  }

  /** Keeps a running run alive (a late heartbeat revives one that already shows as abandoned). A finished run is returned as it is. */
  heartbeat(runId: string, input: HeartbeatOperationRunInput = {}): OperationRun {
    this.ready();
    return this.store.transaction(() => {
      const now = this.clock(), current = this.find(runId);
      if (current.status !== "running") return view(current, now);
      const row: Row = { ...current, heartbeat_at_ms: now, lease_id: input.lease_id ?? current.lease_id, ttl_seconds: input.ttl_seconds ?? current.ttl_seconds };
      this.store.db.prepare("UPDATE operation_runs SET heartbeat_at_ms=?, lease_id=?, ttl_seconds=? WHERE run_id=?").run(row.heartbeat_at_ms, row.lease_id, row.ttl_seconds, runId);
      return view(row, now);
    });
  }

  /** The first finish wins: finishing a finished run (a retried request) returns it unchanged. A run that showed as abandoned may still be finished: the late truth is kept. */
  finish(runId: string, input: FinishOperationRunInput): OperationRun {
    this.ready();
    return this.store.transaction(() => {
      const now = this.clock(), current = this.find(runId);
      if (current.status !== "running") return view(current, now);
      const next = input.next ?? null;
      const row: Row = { ...current, status: operationRunStatusOf(input.exit_class), exit_code: input.exit_code, exit_class: input.exit_class, error_code: input.error_code ?? null, fix_code: input.fix_code ?? null,
        next_actor: next?.actor ?? null, next_action: next?.action ?? null, next_command: next?.command ? redactOperationCommandLine(next.command).slice(0, 2000) : null, next_detail: next?.detail ? redactOperationCommandLine(next.detail).slice(0, 500) : null, result_json: cleanResult(input.result),
        lease_id: input.lease_id ?? current.lease_id, heartbeat_at_ms: now, finished_at_ms: now };
      this.store.db.prepare(`UPDATE operation_runs SET status=?, exit_code=?, exit_class=?, error_code=?, fix_code=?, next_actor=?, next_action=?, next_command=?, next_detail=?, result_json=?, lease_id=?, heartbeat_at_ms=?, finished_at_ms=? WHERE run_id=?`)
        .run(row.status, row.exit_code, row.exit_class, row.error_code, row.fix_code, row.next_actor, row.next_action, row.next_command, row.next_detail, row.result_json, row.lease_id, row.heartbeat_at_ms, row.finished_at_ms, runId);
      return view(row, now);
    });
  }

  get(runId: string): OperationRun {
    this.ready();
    return view(this.find(runId), this.clock());
  }

  list(query: OperationRunListQuery = {}): OperationRun[] {
    this.ready();
    const now = this.clock(), where: string[] = [], params: Array<string | number> = [];
    if (query.status === "running") { where.push("status='running' AND heartbeat_at_ms + ttl_seconds*1000 >= ?"); params.push(now); }
    else if (query.status === "abandoned") { where.push("status='running' AND heartbeat_at_ms + ttl_seconds*1000 < ?"); params.push(now); }
    else if (query.status) { where.push("status=?"); params.push(query.status); }
    // `music-workspace auto` is one command; `music-workspace` is the whole group.
    if (query.command) { where.push(query.command.includes(" ") ? "command=?" : "(command=? OR command LIKE ? ESCAPE '\\')"); params.push(query.command); if (!query.command.includes(" ")) params.push(`${query.command.replace(/[\\%_]/g, "\\$&")} %`); }
    if (query.subject) { where.push("subject=?"); params.push(query.subject); }
    if (query.holder) { where.push("holder=?"); params.push(query.holder); }
    if (query.since) { where.push("started_at_ms >= ?"); params.push(Date.parse(query.since)); }
    const limit = Number(query.limit ?? OPERATION_RUN_LIST_DEFAULT_LIMIT);
    const rows = this.store.db.prepare(`SELECT * FROM operation_runs ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY started_at_ms DESC, run_id DESC LIMIT ?`).all(...params, limit) as unknown as Row[];
    return rows.map(row => view(row, now));
  }
}
