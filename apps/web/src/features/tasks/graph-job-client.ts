import { PlatformError, type GraphJob, type SubmitGraphJobInput } from "@acp/contract";
import type { GraphJobsApi } from "@acp/sdk";

type JobOptions = Omit<SubmitGraphJobInput, "idempotency_key">;
type PendingSubmission = { projectId: string; nodeId: string; input: SubmitGraphJobInput };
type PendingStore = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** A lost submit response must be retried with its original key, never as a new paid run. */
export class GraphJobClient {
  private readonly pending = new Map<string, PendingSubmission[]>();
  private readonly submitting = new Set<string>();
  private storageAvailable = true;
  constructor(
    private readonly sdk: GraphJobsApi,
    private readonly storage?: PendingStore,
    private readonly pause: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ) {}

  private key(projectId: string, nodeId: string): string {
    return `acp.graph-job.pending:${encodeURIComponent(projectId)}:${encodeURIComponent(nodeId)}`;
  }

  private read(key: string): PendingSubmission[] {
    if (!this.storage || !this.storageAvailable) return this.pending.get(key) ?? [];
    try {
      const value = this.storage.getItem(key);
      const parsed = value ? JSON.parse(value) as PendingSubmission | PendingSubmission[] : [];
      const pending = (Array.isArray(parsed) ? parsed : [parsed]).filter((entry) => entry?.input?.idempotency_key);
      this.pending.set(key, pending);
      return pending;
    } catch { this.storageAvailable = false; return this.pending.get(key) ?? []; }
  }

  private save(key: string, value: PendingSubmission[]): void {
    this.pending.set(key, value);
    try {
      if (value.length) this.storage?.setItem(key, JSON.stringify(value));
      else this.storage?.removeItem(key);
    } catch { this.storageAvailable = false; /* Storage restrictions must not prevent a run in this tab. */ }
  }

  private uncertain(error: unknown): boolean {
    return !(error instanceof PlatformError) || error.httpStatus >= 500 || error.httpStatus === 408;
  }

  async submit(projectId: string, nodeId: string, options: JobOptions = {}): Promise<GraphJob> {
    const key = this.key(projectId, nodeId);
    const pending = this.read(key).find((entry) => entry.projectId === projectId && entry.nodeId === nodeId && !this.submitting.has(entry.input.idempotency_key));
    // Only an uncertain previous submission is resumed. A deliberate concurrent click gets a new key.
    const submission: PendingSubmission = pending
      ? pending
      : { projectId, nodeId, input: { ...options, idempotency_key: `web_graph_${crypto.randomUUID()}` } };
    if (!pending) this.save(key, [...this.read(key), submission]);
    this.submitting.add(submission.input.idempotency_key);
    const forget = () => this.save(key, this.read(key).filter((entry) => entry.input.idempotency_key !== submission.input.idempotency_key));
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          const job = await this.sdk.submitGraphJob(projectId, nodeId, submission.input);
          forget();
          return job;
        } catch (error) {
          if (!this.uncertain(error)) { forget(); throw error; }
          if (attempt >= 2) {
            throw new Error(`运行提交结果暂未确认。重新点击运行会使用原提交记录继续确认，请勿重复新建任务。提交记录：${submission.input.idempotency_key}`, { cause: error });
          }
          await this.pause(500 * (attempt + 1));
        }
      }
    } finally { this.submitting.delete(submission.input.idempotency_key); }
  }

  async wait(initial: GraphJob): Promise<GraphJob> {
    let job = initial;
    let readFailures = 0;
    while (!["succeeded", "failed", "canceled"].includes(job.status)) {
      await this.pause(readFailures ? Math.min(1000 * readFailures, 5000) : 1000);
      try {
        job = await this.sdk.getGraphJob(job.job_id);
        readFailures = 0;
      } catch (error) {
        if (!this.uncertain(error) || ++readFailures >= 8) {
          throw new Error(`运行状态暂时无法读取，任务仍可在运行历史中查看。任务：${job.job_id}`, { cause: error });
        }
      }
    }
    if (job.status !== "succeeded") {
      throw new Error(`${job.status === "canceled" ? "运行已取消" : "运行失败"}${job.error?.message ? `：${job.error.message}` : ""}（${job.job_id}）`);
    }
    return job;
  }

  async run(projectId: string, nodeId: string, options: JobOptions = {}): Promise<GraphJob> {
    return this.wait(await this.submit(projectId, nodeId, options));
  }
}
