import type { Estimate, PipelineId, SubmitInputs, SubmitOutput, Tier } from "@acp/contract";
import type {
  AdapterCapabilities,
  AdapterHealth,
  AdapterRunContext,
  AdapterRunResult,
  ExecutionAdapter,
} from "@acp/sdk";

/**
 * @acp/adapter-mock
 * ------------------
 * Deterministic, side-effect-free execution adapter used for E2E and tests.
 * It never touches a real GPU. It sleeps (abort-aware) for a fixed duration,
 * emits qualitative progress events, then returns a valid, self-contained PNG
 * placeholder. The Runtime Host handles disk + hashing.
 */

// A valid 1x1 PNG (RGBA, transparent). Verified to start with the PNG magic
// bytes so the Runtime's readability check passes.
const PLACEHOLDER_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const TIER_ESTIMATE: Record<Tier, Estimate> = {
  fast: { cost: 0.02, egress: 0.3 },
  standard: { cost: 0.1, egress: 0.6 },
  quality: { cost: 0.4, egress: 1.2 },
};

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error("aborted"));
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export class MockAdapter implements ExecutionAdapter {
  readonly id = "mock";
  readonly supportedPipelines: readonly PipelineId[] = [
    "text-to-image",
    "image-to-image",
    "image-edit",
  ];

  readonly capabilities: AdapterCapabilities = {
    supportedPipelines: ["text-to-image", "image-to-image", "image-edit"],
    executionMode: "mock",
    inputFormat: "flat_parameters",
    supportsCancel: true,
    supportsProgress: true,
    estimatedCostCoins: 0,
  };

  async health(): Promise<AdapterHealth> {
    return {
      ok: true,
      status: 200,
      backendId: this.id,
    };
  }
  estimate(_req: {
    pipeline: PipelineId;
    tier: Tier;
    inputs: SubmitInputs;
    output: SubmitOutput;
  }): Estimate {
    return TIER_ESTIMATE[_req.tier] ?? TIER_ESTIMATE.fast;
  }

  async run(ctx: AdapterRunContext): Promise<AdapterRunResult> {
    ctx.emit({ type: "progress", payload: { stage: "preparing" } });
    await sleep(600, ctx.signal);

    ctx.emit({ type: "progress", payload: { stage: "rendering" } });
    await sleep(500, ctx.signal);

    ctx.emit({ type: "progress", payload: { stage: "finalizing" } });

    const bytes = new Uint8Array(Buffer.from(PLACEHOLDER_PNG_B64, "base64"));
    return { kind: "image/png", bytes };
  }
}

export const mockAdapter = new MockAdapter();
