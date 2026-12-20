import { assertKreaRequiredLoras } from '@acp/contract/image';
import type {
  Estimate,
  PipelineId,
  SubmitInputs,
  SubmitOutput,
  Tier,
} from "@acp/contract";
import type {
  AdapterCapabilities,
  AdapterHealth,
  AdapterRunContext,
  AdapterRunResult,
  AdapterRecoveryResult,
  ExecutionAdapter,
} from "@acp/sdk";
import { RunningHubClient, RunningHubQueueRejectedError, RunningHubWorkflowOwnershipRejectedError, runningHubFailureSummary, type RunningHubClientOptions } from "./client.js";
import { PlatformError } from '@acp/contract';
import { guardRunningHubCreateCost, RunningHubCreateCostRejectedError } from './runninghub-create-cost-guard.js';

export * from "./client.js";
export * from "./runninghub-create-cost-guard.js";
export * from "./compile-for-site.js";
export * from "./site-resources.js";
export {
  addRegisteredWorkflow, assertRegisteredDefinition, assertRegisteredWorkflow, compiledInlineCarrier, entryKind, matchRegisteredWorkflow, registerPublicWorkflow, registeredEntry, runningHubDefinitionSha256,
  type AiAppEntry, type CompiledInlinePolicy, type InlineAdmission, type OwnedWorkflowPolicy, type PublicWorkflowEntry, type RegisteredWorkflowEntry, type RegisteredWorkflowKind, type RegisteredWorkflowPolicy,
} from "./workflow-ownership.js";

const DEFAULT_POLL_INTERVAL_MS = 2000;
const DEFAULT_TIMEOUT_MS = 900_000; // Long video workflows can exceed five minutes.

export class RunningHubLegacyUnknownError extends Error {
  readonly code = 'PAID_SAFETY_STOP';
  readonly reason = 'RUNNINGHUB_SUBMISSION_UNKNOWN';
  readonly fix = '查询原 RunningHub 任务或人工核对任务列表；不要使用新幂等键重新提交。';
  constructor(readonly external_task_id: string | null, cause: unknown) {
    super(`[RUNNINGHUB_SUBMISSION_UNKNOWN] ${external_task_id ? `RunningHub 原任务 ${external_task_id} 的结果未确认` : 'RunningHub 提交结果未知，尚未取得任务编号'}`, { cause });
    this.name = 'RunningHubLegacyUnknownError';
  }
}

export type MaterialResolverFn = (materialId: string) => Promise<{ bytes: Uint8Array; mime: string }>;

export interface RunningHubAdapterOptions extends RunningHubClientOptions {
  client?: RunningHubClient;
  pollIntervalMs?: number;
  timeoutMs?: number;
  materialResolver?: MaterialResolverFn;
}
const TIER_ESTIMATE: Record<Tier, Estimate> = {
  fast: { cost: 0.1, egress: 0.5 },
  standard: { cost: 0.25, egress: 1.0 },
  quality: { cost: 0.6, egress: 2.0 },
};

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("aborted"));
    let timer: NodeJS.Timeout | undefined;
    const onAbort = () => {
      if (timer) clearTimeout(timer);
      reject(new Error("aborted"));
    };
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    timer = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
  });
}

export class RunningHubAdapter implements ExecutionAdapter {
  readonly id = "runninghub";
  readonly supportedPipelines: readonly PipelineId[] = [
    "text-to-image",
    "reference-assets-to-video",
  ];

  readonly capabilities: AdapterCapabilities = {
    supportedPipelines: this.supportedPipelines,
    executionMode: "cloud",
    inputFormat: "graph_json",
    supportsCancel: true,
    supportsProgress: false,
    estimatedCostCoins: 2,
  };

  readonly client: RunningHubClient;
  private readonly pollIntervalMs: number;
  private readonly timeoutMs: number;
  private materialResolver?: MaterialResolverFn;

  constructor(options: RunningHubAdapterOptions = {}) {
    this.client = options.client ?? new RunningHubClient(options);
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.materialResolver = options.materialResolver;
  }

  attachMaterialResolver(resolver: MaterialResolverFn): void {
    this.materialResolver = resolver;
  }

  estimate(req: {
    pipeline: PipelineId;
    tier: Tier;
    inputs: SubmitInputs;
    output: SubmitOutput;
  }): Estimate {
    return TIER_ESTIMATE[req.tier] ?? TIER_ESTIMATE.standard;
  }

  async health(): Promise<AdapterHealth> {
    try {
      const status = await this.client.accountStatus();
      return {
        ok: true,
        status: 200,
        backendId: this.id,
        remainCoins: status.remainCoins,
        details: {
          remainMoney: status.remainMoney,
          currentTaskCounts: status.currentTaskCounts,
        },
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        status: 503,
        backendId: this.id,
        error: message,
      };
    }
  }

  async run(ctx: AdapterRunContext): Promise<AdapterRunResult> {
    ctx.emit({ type: "progress", payload: { stage: "preparing_cloud_task", runninghub_submit_state: 'not_created' } });

    // Determine task parameters from inputs
    const rawInputs = ctx.inputs as unknown as Record<string, unknown>;
    let workflowId: string | undefined;
    let nodeInfoList: Array<{ nodeId: string; fieldName: string; fieldValue: string | number }> | undefined;
    let workflow: Record<string, unknown> | undefined;

    // Material Staging for image-edit or reference-assets-to-video
    if (ctx.pipeline === "image-edit" || ctx.pipeline === "reference-assets-to-video") {
      if (this.materialResolver) {
        const firstFrame = typeof rawInputs.first_frame === "string" ? rawInputs.first_frame.trim() : undefined;
        if (firstFrame) {
          ctx.emit({ type: "progress", payload: { stage: "uploading_first_frame_to_cloud" } });
          const { bytes, mime } = await this.materialResolver(firstFrame);
          const ext = mime.includes("png") ? "png" : mime.includes("jpeg") || mime.includes("jpg") ? "jpg" : mime.includes("webp") ? "webp" : "bin";
          const uploadRes = await this.client.upload(bytes, `rh_first_frame_${Date.now()}.${ext}`);
          rawInputs.first_frame_file_name = uploadRes.fileName;
        }

        if (Array.isArray(rawInputs.ref_images) && rawInputs.ref_images.length > 0) {
          ctx.emit({ type: "progress", payload: { stage: "uploading_ref_images_to_cloud" } });
          const refFileNames: string[] = [];
          for (let i = 0; i < rawInputs.ref_images.length; i++) {
            const refId = String(rawInputs.ref_images[i]).trim();
            if (refId) {
              const { bytes, mime } = await this.materialResolver(refId);
              const ext = mime.includes("png") ? "png" : mime.includes("jpeg") || mime.includes("jpg") ? "jpg" : "bin";
              const uploadRes = await this.client.upload(bytes, `rh_ref_${i}_${Date.now()}.${ext}`);
              refFileNames.push(uploadRes.fileName);
            }
          }
          rawInputs.ref_image_file_names = refFileNames;
        }
      }
    }

    if (typeof rawInputs.workflowId === "string") {
      workflowId = rawInputs.workflowId;
    }
    if (Array.isArray(rawInputs.nodeInfoList)) {
      nodeInfoList = rawInputs.nodeInfoList as Array<{ nodeId: string; fieldName: string; fieldValue: string | number }>;
    }
    if (rawInputs.workflow && typeof rawInputs.workflow === "object") {
      workflow = rawInputs.workflow as Record<string, unknown>;
    }
    if (!workflowId && !workflow) throw new Error("RunningHub workflowId or a verified workflow definition is required");

    // If nodeInfoList exists, inject staged material URLs if corresponding node fields match
    if (nodeInfoList && rawInputs.first_frame_file_name) {
      for (const node of nodeInfoList) {
        if (node.fieldName === "first_frame" || node.fieldName === "image") {
          node.fieldValue = String(rawInputs.first_frame_file_name);
        }
      }
    }

    const request = guardRunningHubCreateCost({ workflowId, nodeInfoList, workflow });
    this.client.assertWorkflowOwnership(request);
    this.client.credentialFingerprint(); // A missing credential is a known pre-HTTP failure.
    if (ctx.signal.aborted) throw new Error('Task canceled before RunningHub submission');
    const effective = structuredClone(workflow ?? (workflowId ? await this.client.getWorkflowPrompt(workflowId) : {}));
    for (const field of nodeInfoList ?? []) {
      const node = effective[field.nodeId] as { inputs?: Record<string, unknown> } | undefined;
      if (node?.inputs) node.inputs[field.fieldName] = field.fieldValue;
    }
    assertKreaRequiredLoras(effective);
    ctx.emit({ type: 'progress', payload: { stage: 'submitting_cloud_task', runninghub_submit_state: 'submitting' } });
    if (ctx.signal.aborted) {
      ctx.emit({ type: 'progress', payload: { stage: 'cloud_task_not_created', runninghub_submit_state: 'not_created' } });
      throw new Error('Task canceled before RunningHub submission');
    }
    let taskId: string;
    try {
      ({ taskId } = await this.client.createTask(request));
    } catch (error) {
      if (error instanceof RunningHubQueueRejectedError || error instanceof RunningHubCreateCostRejectedError || error instanceof RunningHubWorkflowOwnershipRejectedError) {
        ctx.emit({ type: 'progress', payload: { stage: 'cloud_task_not_created', runninghub_submit_state: 'not_created' } });
        throw error;
      }
      ctx.emit({ type: 'progress', payload: { stage: 'cloud_task_submission_unknown', runninghub_submit_state: 'unknown' } });
      throw new RunningHubLegacyUnknownError(null, error);
    }
    ctx.emit({ type: "progress", payload: { stage: `cloud_task_queued:${taskId}`, external_task_id: taskId, runninghub_submit_state: 'submitted' } });

    const startTime = Date.now();
    let isFinished = false;
    let outputFiles: Array<{ fileUrl: string; fileType?: string }> = [];

    const handleAbort = async () => {
      try {
        await this.client.cancelTask(taskId);
      } catch {
        // ignore cancel error on abort
      }
    };

    let providerFailed = false;
    ctx.signal.addEventListener("abort", handleAbort, { once: true });
    try {
      if (ctx.signal.aborted) { await handleAbort(); throw new Error('Task aborted before execution completed'); }
      while (!isFinished) {
        if (ctx.signal.aborted) {
          throw new Error("Task aborted");
        }
        if (Date.now() - startTime > this.timeoutMs) {
          throw new Error(`RunningHub task ${taskId} timed out after ${this.timeoutMs}ms`);
        }

        await sleep(this.pollIntervalMs, ctx.signal);

        const pollRes = await this.client.queryOutputs(taskId);
        // Code handling:
        // 0 / 200: success
        // Task processing codes usually indicate still pending or queued
        if (pollRes.code === 0 || pollRes.code === 200) {
          if (pollRes.data && pollRes.data.length > 0) {
            outputFiles = pollRes.data;
            isFinished = true;
            break;
          }
        } else if (pollRes.code === 804 || pollRes.code === 813 || (pollRes.code > 200 && pollRes.code < 300)) {
          // RunningHub documents 804 as running and 813 as queued. These are
          // task states, not failures; keep polling the original taskId.
          ctx.emit({ type: "progress", payload: { stage: `cloud_task_running:${taskId}` } });
        } else if (pollRes.failure) {
          providerFailed = true;
          ctx.emit({ type: 'progress', payload: { stage: 'cloud_task_failed', external_task_id: taskId, runninghub_submit_state: 'failed' } });
          const failure = runningHubFailureSummary(pollRes);
          throw new PlatformError(failure.code, failure.message, failure.fix, 502);
        } else {
          throw new Error('RunningHub observation did not prove the original task outcome');
        }
      }
      ctx.emit({ type: "progress", payload: { stage: "downloading_artifacts", external_task_id: taskId, runninghub_submit_state: 'submitted' } });
      const result = await this.downloadOutput(taskId, ctx.pipeline, outputFiles, ctx.signal);
      ctx.emit({ type: 'progress', payload: { stage: 'cloud_artifacts_downloaded', external_task_id: taskId, runninghub_submit_state: 'succeeded' } });
      return result;
    } catch (error) {
      if (providerFailed) throw error;
      ctx.emit({ type: 'progress', payload: { stage: 'cloud_task_outcome_unknown', external_task_id: taskId, runninghub_submit_state: 'unknown' } });
      throw new RunningHubLegacyUnknownError(taskId, error);
    } finally {
      ctx.signal.removeEventListener("abort", handleAbort);
    }
  }

  async recoverExternalTask(taskId: string, pipeline: PipelineId, signal: AbortSignal): Promise<AdapterRecoveryResult> {
    const response = await this.client.queryOutputs(taskId);
    if (response.code === 804 || response.code === 813 || (response.code > 200 && response.code < 300)) return { status: "pending" };
    if (response.failure) return { status: "failed", message: runningHubFailureSummary(response).message };
    if (response.code !== 0 && response.code !== 200) throw new RunningHubLegacyUnknownError(taskId, new Error('RunningHub observation did not prove the original task outcome'));
    if (!response.data?.length) return { status: "pending" };
    return { status: "succeeded", result: await this.downloadOutput(taskId, pipeline, response.data, signal) };
  }

  private async downloadOutput(taskId: string, pipeline: PipelineId, outputFiles: Array<{ fileUrl: string; fileType?: string }>, signal: AbortSignal): Promise<AdapterRunResult> {
    const firstOutput = pipeline === "reference-assets-to-video"
      ? outputFiles.find((file) => /mp4|video/i.test(file.fileType ?? "") || /\.mp4$/i.test(new URL(file.fileUrl).pathname)) ?? outputFiles[0]
      : outputFiles[0];
    if (!firstOutput || !firstOutput.fileUrl) {
      throw new Error(`RunningHub task ${taskId} completed but returned no output file URLs`);
    }
    const fileRes = await fetch(firstOutput.fileUrl, { signal });
    if (!fileRes.ok) {
      throw new Error(`Failed to download result file from ${firstOutput.fileUrl}: ${fileRes.statusText}`);
    }

    const arrayBuffer = await fileRes.arrayBuffer();
    const bytes = new Uint8Array(arrayBuffer);

    let kind = "image/png";
    const rawType = firstOutput.fileType ?? "";
    const pathName = new URL(firstOutput.fileUrl).pathname.toLowerCase();
    if (rawType.includes("mp4") || pathName.endsWith(".mp4") || (bytes.length > 12 && String.fromCharCode(...bytes.subarray(4, 8)) === "ftyp")) {
      kind = "video/mp4";
    } else if (rawType.includes("webp") || pathName.endsWith(".webp")) {
      kind = "image/webp";
    } else if (rawType.includes("jpeg") || rawType.includes("jpg") || pathName.endsWith(".jpg") || pathName.endsWith(".jpeg")) {
      kind = "image/jpeg";
    } else {
      const header = fileRes.headers.get("content-type");
      if (header && (header.startsWith("image/") || header.startsWith("video/"))) {
        kind = header.split(";")[0]!;
      }
    }

    return {
      kind,
      bytes,
      metadata: {
        taskId,
        sourceUrl: firstOutput.fileUrl,
        fileType: firstOutput.fileType,
      },
    };
  }
}
export { buildPublicWorkflowDocument, type PublicWorkflowPortMapping } from './public-workflow-binding.js';
