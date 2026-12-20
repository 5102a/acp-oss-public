import { PlatformError } from "@acp/sdk/client";
import type { WorkflowsApi } from "@acp/sdk/workflows";
import type { CanvasViewWriteInput } from "@acp/contract/workflows";

type CanvasSdk = Pick<WorkflowsApi, "getCanvasDoc" | "saveCanvasDoc" | "saveCanvasPositions">;

/** Serializes one browser tab's view writes and preserves the revision it observed. */
export class CanvasViewClient {
  private readonly revisions = new Map<string, number>();
  private readonly pending = new Map<string, Promise<void>>();
  private readonly conflicted = new Set<string>();

  constructor(private readonly sdk: CanvasSdk) {}

  private observe(projectId: string, revision: number): void {
    this.revisions.set(projectId, Math.max(this.revisions.get(projectId) ?? 0, revision));
  }

  async read(projectId: string): ReturnType<CanvasSdk["getCanvasDoc"]> {
    await this.pending.get(projectId);
    const result = await this.sdk.getCanvasDoc(projectId);
    this.observe(projectId, result.view_revision);
    this.conflicted.delete(projectId);
    return result;
  }

  private enqueue<T extends { view_revision: number }>(projectId: string, save: (expectedRevision: number) => Promise<T>): Promise<T> {
    const previous = this.pending.get(projectId) ?? Promise.resolve();
    const operation = previous.then(async () => {
      if (this.conflicted.has(projectId)) {
        throw new PlatformError("GRAPH_CONFLICT", "画布视图已被其他窗口修改", "重新读取画布后再保存。", 409);
      }
      let expected = this.revisions.get(projectId);
      if (expected === undefined) {
        const current = await this.sdk.getCanvasDoc(projectId);
        expected = current.view_revision;
        this.observe(projectId, expected);
      }
      try {
        const result = await save(expected);
        this.observe(projectId, result.view_revision);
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

  savePositions(projectId: string, positions: NonNullable<CanvasViewWriteInput["positions"]>) {
    return this.enqueue(projectId, (revision) => this.sdk.saveCanvasPositions(projectId, positions, revision));
  }

  saveDoc(projectId: string, payload: Omit<CanvasViewWriteInput, "expected_view_revision">) {
    return this.enqueue(projectId, (revision) => this.sdk.saveCanvasDoc(projectId, { ...payload, expected_view_revision: revision }));
  }
}
