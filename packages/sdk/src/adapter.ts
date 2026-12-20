import type {
  Estimate,
  PipelineId,
  RunEvent,
  SubmitInputs,
  SubmitOutput,
  Tier,
} from "@acp/contract";

export interface AdapterCapabilities {
  /** Pipelines supported by this adapter. */
  readonly supportedPipelines: readonly PipelineId[];
  /** Execution environment mode. */
  readonly executionMode: "local" | "cloud" | "mock";
  /** Graph-based workflow JSON vs direct flat parameters. */
  readonly inputFormat: "graph_json" | "flat_parameters";
  /** Whether mid-run cancellation is supported. */
  readonly supportsCancel: boolean;
  /** Whether qualitative/quantitative progress events are emitted. */
  readonly supportsProgress: boolean;
  /** Optional estimated cost per run in coins. */
  readonly estimatedCostCoins?: number;
}

export interface AdapterHealth {
  readonly ok: boolean;
  readonly status: number;
  readonly backendId: string;
  readonly vramFreeMb?: number;
  readonly remainCoins?: number;
  readonly error?: string;
  readonly details?: Record<string, unknown>;
}

/**
 * ExecutionAdapter port. Adapters are pluggable backends (mock, comfyui...).
 * The Runtime Host owns persistence, the single-task serial lease, the event
 * outbox, and ATOMIC material writes. An adapter only:
 *   1. estimates cost for a request, and
 *   2. given an AbortSignal, produces artifact bytes (plus a mime kind).
 * It NEVER writes to disk, leaks provider internals, or touches the DB.
 */

/** A run event before the Runtime stamps `seq` and `at`. */
export type AdapterEventInput = Omit<RunEvent, "seq" | "at">;

export interface AdapterRunContext {
  taskHandle: string;
  runId: string;
  pipeline: PipelineId;
  tier: Tier;
  inputs: SubmitInputs;
  output: SubmitOutput;
  signal: AbortSignal;
  /** Emit a qualitative progress event (NO fabricated percentages). */
  emit: (evt: AdapterEventInput) => void;
}

export interface AdapterRunResult {
  /** MIME kind, e.g. image/png. */
  kind: string;
  /** Raw artifact bytes. The Runtime writes these atomically + hashes them. */
  bytes: Uint8Array;
  /** Optional resolved media metadata (width/height/duration/fps...). Never provider internals. */
  metadata?: Record<string, unknown>;
}

export type AdapterRecoveryResult =
  | { status: "pending" }
  | { status: "failed"; message: string }
  | { status: "succeeded"; result: AdapterRunResult };

export interface ExecutionAdapter {
  /** Stable adapter id (e.g. "mock", "comfyui"). Leaked only via inspect(). */
  readonly id: string;
  readonly supportedPipelines: readonly PipelineId[];
  /** Capability declaration of the adapter. */
  readonly capabilities?: AdapterCapabilities;
  /** Health and readiness probe. */
  health?(): Promise<AdapterHealth>;
  /** Pure estimate; must never trigger real work. */
  estimate(req: {
    pipeline: PipelineId;
    tier: Tier;
    inputs: SubmitInputs;
    output: SubmitOutput;
  }): Estimate;
  /** Execute one run. Must respect ctx.signal for cancellation. */
  run(ctx: AdapterRunContext): Promise<AdapterRunResult>;
  /** Inspect an already submitted provider task without creating a second task. */
  recoverExternalTask?(taskId: string, pipeline: PipelineId, signal: AbortSignal, context?: Record<string, unknown>): Promise<AdapterRecoveryResult>;
}
