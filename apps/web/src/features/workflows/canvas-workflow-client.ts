import { PlatformError } from "@acp/sdk/client";
import type { WorkflowsApi } from "@acp/sdk/workflows";

type WorkflowSdk = Pick<WorkflowsApi, "getCanvasWorkflow" | "saveCanvasWorkflow">;

/** Keeps ComfyUI canvas-workflow writes ordered within a tab and revision checked across tabs. */
export class CanvasWorkflowClient {
  private readonly revisions = new Map<string, number>();
  private readonly pending = new Map<string, Promise<void>>();
  private readonly conflicted = new Set<string>();

  constructor(private readonly sdk: WorkflowSdk) {}

  async read(projectId: string): ReturnType<WorkflowSdk["getCanvasWorkflow"]> {
    await this.pending.get(projectId);
    const result = await this.sdk.getCanvasWorkflow(projectId);
    this.revisions.set(projectId, result.revision);
    this.conflicted.delete(projectId);
    return result;
  }

  save(projectId: string, doc: Record<string, unknown>) {
    const previous = this.pending.get(projectId) ?? Promise.resolve();
    const operation = previous.then(async () => {
      if (this.conflicted.has(projectId)) throw new PlatformError("GRAPH_CONFLICT", "画布工作流已被其他窗口修改", "重新读取工作流后再保存。", 409);
      let expected = this.revisions.get(projectId);
      if (expected === undefined) {
        expected = (await this.sdk.getCanvasWorkflow(projectId)).revision;
        this.revisions.set(projectId, expected);
      }
      try {
        const result = await this.sdk.saveCanvasWorkflow(projectId, { expected_revision: expected, doc });
        this.revisions.set(projectId, result.revision);
        return result;
      } catch (error) {
        if (error instanceof PlatformError && error.code === "GRAPH_CONFLICT") this.conflicted.add(projectId);
        throw error;
      }
    });
    const settled = operation.then(() => undefined, () => undefined);
    this.pending.set(projectId, settled);
    void settled.then(() => { if (this.pending.get(projectId) === settled) this.pending.delete(projectId); });
    return operation;
  }
}
