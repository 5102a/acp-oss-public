import { readExecutionProgress, recordExecutionProgress } from "./execution-progress.ts";
import type { ExecutionActivity } from "@acp/contract/tasks";
import { PlatformError } from "@acp/contract";
import type { Store } from "../db.ts";
import { cloudQueueFor } from './cloud-execution-queue.ts';
import { jsonSnapshot } from "./json-snapshot.ts";
import { paidGateFor, type PaidAdmissionContext } from "./paid-submission-gate.ts";

export type ProviderTaskState = "submitting" | "submitted" | "succeeded" | "failed" | "canceled" | "unknown";
export interface ProviderTaskReceipt {
  node_run_id: string;
  provider: string;
  external_task_id: string | null;
  workflow_id: string;
  workflow_revision: number;
  request_hash: string;
  state: ProviderTaskState;
  receipt_json: string;
  updated_at: string;
}

/** A durable submit intent closes the dangerous crash-before-task-ID retry window. */
export class ProviderTaskReceipts {
  constructor(private readonly store: Store) {}
  progress(runId: string, activity: Omit<ExecutionActivity,"at"> | null): void { recordExecutionProgress(this.store, `node:${runId}`, activity); }
  running(runId:string): void {
    const current=readExecutionProgress(this.store,`node:${runId}`)?.current;
    this.progress(runId,!current || ['preparing','queued','reconciling'].includes(current.stage)?{stage:'generating'}:null);
  }
  get(runId: string): ProviderTaskReceipt | null {
    if (!this.store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='graph_provider_tasks'").get()) return null;
    return this.store.db.prepare("SELECT * FROM graph_provider_tasks WHERE node_run_id=?").get(runId) as ProviderTaskReceipt | undefined ?? null;
  }
  begin(input: Omit<ProviderTaskReceipt, "external_task_id" | "state" | "updated_at">): ProviderTaskReceipt {
    input = { ...input, receipt_json: JSON.stringify(jsonSnapshot(JSON.parse(input.receipt_json))) };
    if (!this.store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='graph_provider_tasks'").get()) {
      throw new PlatformError("ADAPTER_UNAVAILABLE", "云端工作流持久任务存储尚未升级", "完成 Runtime 数据库迁移后再执行。", 503);
    }
    const existing = this.get(input.node_run_id);
    if (existing) {
      if (existing.request_hash !== input.request_hash || existing.provider !== input.provider || existing.workflow_id !== input.workflow_id || existing.workflow_revision !== input.workflow_revision) {
        throw new PlatformError("GRAPH_CONFLICT", "外部任务与固定工作流快照不匹配", "查看原运行回执，不要重用该运行 ID。", 409);
      }
      return existing;
    }
    this.store.db.prepare("INSERT INTO graph_provider_tasks (node_run_id,provider,external_task_id,workflow_id,workflow_revision,request_hash,state,receipt_json,updated_at) VALUES (?,?,NULL,?,?,?,'submitting',?,?)")
      .run(input.node_run_id, input.provider, input.workflow_id, input.workflow_revision, input.request_hash, input.receipt_json, new Date().toISOString());
    return this.get(input.node_run_id)!;
  }

  /**
   * The ONLY path that opens a receipt for a NEW paid RunningHub create (workflow-runner-cloud). An existing receipt is returned
   * untouched (replay / recovery never passes the gate). Otherwise the paid gate (`admit`), its ledger row and the receipt intent are one transaction:
   * inline when the caller already holds one, BEGIN IMMEDIATE otherwise. Import/adoption services keep using `begin`.
   */
  beginPaidCreate(input: Parameters<ProviderTaskReceipts["begin"]>[0], admission: Pick<PaidAdmissionContext, "project_id" | "node">): ProviderTaskReceipt {
    if (this.get(input.node_run_id)) return this.begin(input);
    const gate = paidGateFor(this.store);
    if (!gate) return this.begin(input);
    const open = () => {
      if (this.get(input.node_run_id)) return this.begin(input);
      gate.admit({ project_id: admission.project_id, node: admission.node, node_run_id: input.node_run_id });
      return this.begin(input);
    };
    return this.store.db.isTransaction ? open() : this.store.transaction(open);
  }

  record(runId: string, state: ProviderTaskState, details: Record<string, unknown> = {}, externalTaskId?: string): void {
    const row = this.get(runId);
    if (!row) throw new PlatformError("TASK_NOT_FOUND", "外部任务回执不存在", "使用真实节点运行 ID。", 404);
    if (row.external_task_id && externalTaskId && row.external_task_id !== externalTaskId) throw new PlatformError("GRAPH_CONFLICT", "外部任务 ID 不可覆盖", "核对原任务的提供方回执。", 409);
    if (row.provider === "runninghub") {
      const original = JSON.parse(row.receipt_json) as Record<string, unknown>;
      for (const key of ["runninghub_site", "runninghub_workflow_id"]) {
        if (Object.hasOwn(details, key) && JSON.stringify(details[key]) !== JSON.stringify(original[key])) {
          throw new PlatformError("GRAPH_CONFLICT", "RunningHub 原站点与工作流绑定不可覆盖", "查询原任务，不允许改站或改工作流。", 409);
        }
      }
    }
    if (["succeeded", "failed", "canceled"].includes(row.state) && row.state !== state) {
      // A late poll/create response cannot reverse an acknowledged provider terminal state.
      return;
    }
    this.store.db.prepare("UPDATE graph_provider_tasks SET state=?,external_task_id=?,receipt_json=?,updated_at=? WHERE node_run_id=?")
      .run(state, externalTaskId ?? row.external_task_id, JSON.stringify({ ...JSON.parse(row.receipt_json), ...details }), new Date().toISOString(), runId);
    if (row.provider === 'runninghub' || row.provider.startsWith('runninghub.')) cloudQueueFor(this.store).observe(`node:${runId}`, state);
  }

  /** Remove the automatic observation budget (`observation_recovery`) from a receipt, leaving the provider, task id, state and every other field untouched.
   * The budget measures one continuous outage of the read-only query, so a query that answered normally clears it, and a human-requested reconcile starts
   * with a fresh one. Returns whether there was a budget to remove. */
  clearObservationRecovery(runId: string): boolean {
    const row = this.get(runId);
    if (!row) return false;
    const receipt = JSON.parse(row.receipt_json) as Record<string, unknown>;
    if (!Object.hasOwn(receipt, "observation_recovery")) return false;
    delete receipt.observation_recovery;
    this.store.db.prepare("UPDATE graph_provider_tasks SET receipt_json=?,updated_at=? WHERE node_run_id=?").run(JSON.stringify(receipt), new Date().toISOString(), runId);
    return true;
  }

  /** Explicitly accept verified original outputs after a transport/file-registration false failure. */
  acceptVerifiedRecovery(runId: string, proof: { task_id: string; verified_prompt_ids: string[]; verified_output_hashes: string[]; gpu_resubmitted: false; [key: string]: unknown }): void {
    const row = this.get(runId);
    if (!row || row.provider !== "comfy-cli.stylist" || row.external_task_id !== proof.task_id || proof.gpu_resubmitted !== false || proof.verified_prompt_ids.length !== 4 || new Set(proof.verified_prompt_ids).size !== 4 || proof.verified_output_hashes.length !== 4 || proof.verified_output_hashes.some((hash) => !/^[a-f0-9]{64}$/.test(hash))) {
      throw new PlatformError("GRAPH_INVALID", "原任务产物恢复缺少精确 ID 和文件完整性证据", "核对已有四个 prompt 与已验证产物，不要重提生成。", 422);
    }
    if (row.state === "canceled") throw new PlatformError("TASK_NOT_RUNNABLE", "已确认取消的任务不能自动转为成功", "人工查看保留的原产物。", 409);
    this.store.db.prepare("UPDATE graph_provider_tasks SET state='succeeded',receipt_json=?,updated_at=? WHERE node_run_id=?")
      .run(JSON.stringify({ ...JSON.parse(row.receipt_json), verified_recovery: { ...proof, prior_provider_state: row.state, accepted_at: new Date().toISOString() } }), new Date().toISOString(), runId);
  }
}
