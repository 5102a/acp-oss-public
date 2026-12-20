import { spawn, execFileSync } from "node:child_process";
import { join } from "node:path";
import { machineConfig } from "../../config/machine.ts";
import { CLI_TIMEOUT_MS, mapExit, mapTimeout } from "./exit-map.ts";
import { environmentWaiting, paidGateCapWaiting } from "./driver-support.ts";
import type { AutopilotJobRow, AutopilotProductionRow, CliJobPayload, CliJobResult, Executor, ExecutorContext, ExitMapping, JobObservation } from "./types.ts";

/**
 * The `cli` executor (docs/plans/production-autopilot-20261111.md sections 3.1 and 3.6): spawns `acp <command> --base-url <this Runtime>` the way AutomaticMvExecution.runAuto does, reads the
 * result JSON and maps the exit code with the table of exit-map.ts. The `mv` commands continue from their files and keep their own leases, so the same argv run again is a continuation, never
 * a resubmission; an unknown outcome (25, or past 35 minutes) is only ever read, then the original command continues.
 */
export interface CliRunInput { argv: string[]; signal: AbortSignal; timeout_ms: number; onSpawn: (pid: number) => void }
export interface CliRunOutput { exit_code: number; stdout: string; timed_out: boolean }
export type CliRun = (input: CliRunInput) => Promise<CliRunOutput>;
export interface CliRunnerOptions {
  /** How a command is executed; tests inject a script. Default spawns the repo's CLI with the Node that runs the Runtime. */
  run?: CliRun;
  /** Is a recorded process still alive? Default `process.kill(pid, 0)`. */
  isAlive?: (pid: number) => boolean;
}

const STDOUT_LIMIT = 2 * 1024 * 1024;

/** The default runner: plain `spawn`, no shell, hidden window, the whole tree killed on timeout or abort. */
export const spawnAcp: CliRun = ({ argv, signal, timeout_ms, onSpawn }) => new Promise((resolve, reject) => {
  const config = machineConfig();
  const child = spawn(process.execPath, ["--import", "tsx", join(config.repoRoot, "packages/cli/src/index.ts"), ...argv], { cwd: config.repoRoot, windowsHide: true, shell: false, stdio: ["ignore", "pipe", "pipe"], signal });
  let stdout = "", timedOut = false;
  if (child.pid) onSpawn(child.pid);
  const stop = () => {
    if (process.platform === "win32" && child.pid) { try { execFileSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }); return; } catch { /* fall through */ } }
    child.kill();
  };
  const timer = setTimeout(() => { timedOut = true; stop(); }, timeout_ms);
  child.stdout!.on("data", (chunk: Buffer) => { if (stdout.length < STDOUT_LIMIT) stdout += chunk.toString("utf8"); });
  child.stderr!.on("data", () => { /* stderr is progress for humans; the result is stdout */ });
  child.on("error", error => { clearTimeout(timer); if (signal.aborted) resolve({ exit_code: 143, stdout, timed_out: false }); else reject(error); });
  child.on("close", code => { clearTimeout(timer); resolve({ exit_code: code ?? 1, stdout, timed_out: timedOut }); });
});

/** The final result JSON of a command: leading NDJSON progress lines (`{"event":...}`) are skipped, as parseAutomaticMvOutput does. */
export function parseCliResult(stdout: string): Record<string, unknown> | null {
  const lines = stdout.trim().split(/\r?\n/);
  let start = 0;
  for (; start < lines.length; start += 1) {
    try { const record = JSON.parse(lines[start]!) as { event?: unknown }; if (record && typeof record === "object" && "event" in record && lines.length > start + 1) continue; } catch { /* the result starts here */ }
    break;
  }
  try { const value = JSON.parse(lines.slice(start).join("\n")); return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null; } catch { return null; }
}

const withBaseUrl = (command: string[], baseUrl: string): string[] => (command.includes("--base-url") ? command : [...command, "--base-url", baseUrl]);
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; } };
const text = (value: unknown): string | null => (typeof value === "string" && value ? value : null);

export class CliRunner implements Executor {
  readonly capability = "cli" as const;
  constructor(private readonly options: CliRunnerOptions = {}) {}
  private get run(): CliRun { return this.options.run ?? spawnAcp; }

  async start(job: AutopilotJobRow, _production: AutopilotProductionRow, context: ExecutorContext): Promise<JobObservation> {
    const payload = job.intent as unknown as Partial<CliJobPayload>;
    if (!Array.isArray(payload.command) || !payload.command.length || payload.command.some(part => typeof part !== "string"))
      return { state: "failed", outcome: { code: "CLI_INTENT_INVALID", message: "命令作业缺少命令行", fix: "平台缺陷：规划器给出的作业不合法。", retryable: false, recoverable: false, issues: [] } };
    const output = await this.run({ argv: withBaseUrl(payload.command, context.base_url), signal: context.signal, timeout_ms: payload.timeout_ms ?? CLI_TIMEOUT_MS,
      onSpawn: pid => context.record({ pid, argv: payload.command! }) });
    // The Runtime is shutting down and killed the process: the row stays running; the next start recovers it.
    if (context.signal.aborted) return { state: "running" };
    if (output.timed_out) return this.observationOf(mapTimeout(), null, 35 * 60_000, job, context);
    const result = parseCliResult(output.stdout);
    if (output.exit_code !== 0 && Array.isArray(payload.ok_exit_codes) && payload.ok_exit_codes.includes(output.exit_code))
      return { state: "passed", result: { exit_code: output.exit_code, result } satisfies CliJobResult, heartbeat: true };
    return this.observationOf(this.mappingOf(output.exit_code, result, job, context), result, output.exit_code, job, context);
  }

  /** A running row that this process holds no call for (after a restart), or an unknown one. Read only, except that an unknown `mv` job is continued with its original command. */
  async observe(job: AutopilotJobRow, _production: AutopilotProductionRow, context: ExecutorContext): Promise<JobObservation> {
    const pid = job.external_ref?.pid;
    if (job.state === "running") {
      if (pid !== undefined && (this.options.isAlive ?? alive)(pid)) return { state: "running", heartbeat: true, not_before_ms: context.now_ms + 30_000 };
      // The process is gone: the same argv continues (a resumable command reads its files; the lease of the run keeps a second driver out).
      return { state: "queued", not_before_ms: context.now_ms };
    }
    // unknown: read-only reconciliation from the result's next.argv, then the original command continues.
    const recorded = (job.result as CliJobResult | null)?.result as { next?: { argv?: unknown } } | null | undefined;
    const argv = Array.isArray(recorded?.next?.argv) && recorded!.next!.argv!.every(part => typeof part === "string") ? recorded!.next!.argv as string[] : null;
    const command = (job.intent as Partial<CliJobPayload>).command;
    if (argv) {
      const read = await this.run({ argv: withBaseUrl(argv, context.base_url), signal: context.signal, timeout_ms: 5 * 60_000, onSpawn: () => undefined });
      if (read.exit_code === 0 && !context.signal.aborted) return { state: "queued", not_before_ms: context.now_ms };
      return { state: "unknown", not_before_ms: context.now_ms + 5 * 60_000, outcome: { code: "RESULT_UNKNOWN", message: "结果未知，已冻结，不会重提；只读对账没有成功，稍后再读", fix: "看 next.command 的只读对账命令。", retryable: false, recoverable: true, issues: [] } };
    }
    if (command?.[0] === "mv") return { state: "queued", not_before_ms: context.now_ms };
    return { state: "unknown", not_before_ms: context.now_ms + 5 * 60_000 };
  }

  private mappingOf(exitCode: number, result: Record<string, unknown> | null, job: AutopilotJobRow, context: ExecutorContext): ExitMapping {
    const error = (result?.error ?? {}) as Record<string, unknown>, since = Date.parse(job.external_ref?.transport_since ?? "");
    const mapping = mapExit(exitCode, { fix_code: text(error.fix_code), error_code: text(error.code), message: text(error.message), fix: text(error.fix), transport_retries: job.transport_retries,
      transport_failing_ms: Number.isFinite(since) ? context.now_ms - since : 0 });
    // A job whose input is made fresh on every attempt (a rework prompt) treats a rejection as one failed attempt: the planner tries again or offers 再来一轮 instead of halting the production.
    if (exitCode === 2 && mapping.action === "alert" && (job.intent as Partial<CliJobPayload>).rejection_is_attempt === true)
      return { ...mapping, action: "none", production_state: "running" };
    return mapping;
  }

  private observationOf(mapping: ExitMapping, result: Record<string, unknown> | null, exitCode: number, job: AutopilotJobRow, context: ExecutorContext): JobObservation {
    const value: CliJobResult = { exit_code: exitCode, result };
    const transport = mapping.action === "rerun_same_argv" && mapping.outcome !== undefined && mapping.job_state === "queued" && (exitCode === 6 || exitCode === 10);
    const observation: JobObservation = { state: mapping.job_state, result: value, ...(mapping.outcome ? { outcome: { ...mapping.outcome, issues: [] } } : {}),
      ...(mapping.rerun_after_ms !== null ? { not_before_ms: context.now_ms + mapping.rerun_after_ms } : {}), ...(transport ? { transport_failure: true } : {}), heartbeat: true };
    const message = mapping.outcome?.message ?? "";
    if (mapping.end_reason) return { ...observation, production: { state: "failed", end_reason: mapping.end_reason, end_user_words: message || "歌曲、画幅或项目已经变化，制作无法继续", reason: mapping.outcome?.code } };
    if (exitCode === 28) return { ...observation, production: { state: "blocked", halted: true, reason: message, waiting: paidGateCapWaiting(message, job.production_id) } };
    if (mapping.action === "alert") return { ...observation, production: { state: "blocked", halted: true, reason: message, waiting: environmentWaiting(`${message || "平台内部错误"}，已停下；修好后 acp autopilot drive ${job.production_id}`.slice(0, 190), `acp autopilot drive ${job.production_id}`) } };
    if (exitCode === 29) return { ...observation, production: { state: "blocked", halted: true, reason: message, waiting: environmentWaiting("付费安全停：连续失败次数到了上限，acp paid caps 看上限", "acp paid caps") } };
    return observation;
  }
}
