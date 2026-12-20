import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { PlatformError } from "@acp/contract";
import { ProviderTaskReceipts } from "./provider-task-receipts.ts";
import { snapshotHash } from "./json-snapshot.ts";

const execFileAsync = promisify(execFile);
export interface StylistExecutionContext {
  cli_root: string; project_root: string; python: string; spec_path: string; output_dir: string;
  evidence: Record<string, unknown>;
}
type PersistedContext = StylistExecutionContext & { task_id: string; task_root: string; request_file: string; argv: string[] };

/** ACP-owned recovery of frozen legacy receipts; never submits through the retired CLI. */
export class StylistCliRunner {
  private readonly canceling = new Map<string, Promise<void>>();
  private readonly frozenSpecs = new WeakMap<PersistedContext, unknown>();
  constructor(private readonly receipts: ProviderTaskReceipts, private readonly assertRunning: (runId: string) => void) {}

  private context(runId: string): PersistedContext {
    const receipt = this.receipts.get(runId);
    if (!receipt || receipt.provider !== "comfy-cli.stylist") throw new PlatformError("TASK_NOT_FOUND", "造型 CLI 回执不存在", "使用真实节点运行 ID。", 404);
    const context = JSON.parse(receipt.receipt_json).context as PersistedContext;
    const specBytes = context?.spec_path ? readFileSync(context.spec_path) : Buffer.alloc(0);
    if (!context || receipt.external_task_id !== context.task_id ||
      snapshotHash(JSON.parse(readFileSync(context.request_file, "utf8"))) !== snapshotHash(context) ||
      createHash("sha256").update(specBytes).update(JSON.stringify(context.argv)).digest("hex") !== receipt.request_hash) {
      throw new PlatformError("GRAPH_CONFLICT", "历史请求文件、规格或任务身份与冻结回执不符", "保留原回执；不得恢复或取消重定向任务。", 409);
    }
    this.frozenSpecs.set(context, JSON.parse(specBytes.toString("utf8")));
    return context;
  }
  private async invoke(context: PersistedContext, operation: "submit" | "status" | "result" | "cancel" | "recover"): Promise<Record<string, unknown>> {
    const helper = fileURLToPath(new URL("./stylist-cli.py", import.meta.url));
    const environment: NodeJS.ProcessEnv = { ...process.env, PYTHONIOENCODING: "utf-8" };
    delete environment.PYTHONPATH;
    delete environment.COMFY_CLI_TASK_ROOT;
    const temporary = mkdtempSync(join(tmpdir(), "acp-legacy-stylist-request-"));
    try {
      const frozenRequest = join(temporary, "request.json");
      if (!this.frozenSpecs.has(context)) throw new Error("请求缺少已验证规格快照");
      writeFileSync(frozenRequest, JSON.stringify({ ...context, _acp_spec: this.frozenSpecs.get(context) }), "utf8");
      const result = await execFileAsync(context.python, [helper, operation, frozenRequest], {
        cwd: dirname(helper), timeout: operation === "cancel" ? 240_000 : 30_000, maxBuffer: 4 * 1024 * 1024,
        windowsHide: true, env: environment,
      });
      return JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1) ?? "{}") as Record<string, unknown>;
    } catch (error) {
      const detail = String((error as { stderr?: string | Buffer }).stderr ?? (error instanceof Error ? error.message : error)).slice(-700);
      throw new PlatformError("TASK_NOT_RUNNABLE", `造型 CLI ${operation} 未确认：${detail}`, "核对本次 CLI 回执、任务目录和后端队列；不要重复提交。", 502);
    } finally {
      const target = resolve(temporary);
      if (!target.startsWith(resolve(tmpdir()) + sep) || !basename(target).startsWith("acp-legacy-stylist-request-")) throw new Error("Unsafe legacy request cleanup path");
      rmSync(target, { recursive: true, force: true });
    }
  }

  async run(_runId: string, _input: StylistExecutionContext, _signal?: AbortSignal): Promise<PersistedContext> {
    throw new PlatformError("ADAPTER_UNAVAILABLE", "旧造型CLI提交入口已退役", "使用ACP原生造型节点；历史任务只能恢复或取消。", 503);
  }

  async recover(runId: string): Promise<PersistedContext | null> {
    const context = this.context(runId);
    const receipt = this.receipts.get(runId)!;
    if (["failed", "canceled"].includes(receipt.state)) throw new PlatformError("TASK_NOT_RUNNABLE", "造型 CLI 原任务已失败或取消", "核对原回执后按需创建新任务。", 409);
    const state = await this.invoke(context, "status");
    if (this.canceling.has(runId)) return null;
    if (["queued", "running", "submitted", "needs_reconciliation"].includes(String(state.status))) return null;
    if (state.status !== "succeeded") {
      if (state.status === "cancelled") {
        const details = JSON.parse(this.receipts.get(runId)!.receipt_json);
        if (details.cancel_receipt?.backend_terminal_confirmed !== true) {
          this.receipts.record(runId, "unknown", { cli_status: state });
          if (details.cancel_requested_at) await this.cancel(runId);
          else throw new PlatformError("RUNTIME_BUSY", "CLI worker 已停止但后端 prompt 终态尚未确认", "按原回执核对后端，不能把停止 worker 当作 GPU 已停。", 409);
        }
        throw new PlatformError("TASK_NOT_RUNNABLE", "造型 CLI 原任务已确认取消", "按需新建运行。", 409);
      }
      this.receipts.record(runId, "failed", { cli_status: state });
      throw new PlatformError("TASK_NOT_RUNNABLE", `造型 CLI 批次未成功：${String(state.status)}`, "核对原任务日志和已保留的部分结果。", 502);
    }
    const result = await this.invoke(context, "result");
    const saved = result.result as { ok?: boolean; value?: { status?: string } } | undefined;
    if (saved?.ok !== true || saved.value?.status !== "success") throw new PlatformError("GRAPH_INVALID", "造型 CLI 成功状态缺少有效批次回执", "核对任务 result.json 和 asset-batch.json。", 502);
    this.receipts.record(runId, "succeeded", { cli_result: result, completed_at: new Date().toISOString() });
    return context;
  }

  async cancel(runId: string): Promise<void> {
    const receipt = this.receipts.get(runId);
    if (!receipt || receipt.provider !== "comfy-cli.stylist" || ["failed", "canceled", "succeeded"].includes(receipt.state)) return;
    const pending = this.canceling.get(runId);
    if (pending) return pending;
    const operation = (async () => {
      this.receipts.record(runId, receipt.state, { cancel_requested_at: new Date().toISOString() });
      const result = await this.invoke(this.context(runId), "cancel");
      if (result.backend_terminal_confirmed !== true) throw new PlatformError("RUNTIME_BUSY", "造型 CLI 未确认后端任务终态", "按原 prompt ID 继续核对。", 409);
      this.receipts.record(runId, result.status === "already_completed" ? "succeeded" : "canceled", { cancel_receipt: result });
    })();
    this.canceling.set(runId, operation);
    try { await operation; } finally { this.canceling.delete(runId); }
  }

  async acceptVerifiedOriginalOutputs(runId: string): Promise<void> {
    const proof = await this.invoke(this.context(runId), "recover");
    this.receipts.acceptVerifiedRecovery(runId, proof as { task_id: string; verified_prompt_ids: string[]; verified_output_hashes: string[]; gpu_resubmitted: false });
  }
}
