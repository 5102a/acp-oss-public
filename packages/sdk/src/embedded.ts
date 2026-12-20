import {
  PlatformError,
  describePipeline,
  validateSemanticInput,
  type DescribeResult,
  type Estimate,
  type PlanResult,
  type SubmitInputs,
  type SubmitRequest,
  type ValidationResult,
} from "@acp/contract";
import type { ExecutionAdapter } from "./adapter.ts";

export interface ResolvedExecution {
  adapter: ExecutionAdapter;
  adapterId: string;
  variantId: string;
  effectiveConfig: Record<string, unknown> | null;
  notes: string[];
}

export type ExecutionResolver = (pipeline: SubmitRequest["pipeline"], inputs: SubmitInputs) => ResolvedExecution;

/**
 * Embeddable, side-effect-free application core.
 *
 * It owns contract discovery, semantic validation, backend resolution, planning,
 * and estimation. It deliberately does not own persistence or long-running task
 * execution; those belong to Runtime Host. Applications may use this class
 * directly for local describe/validate/plan/estimate flows.
 */
export class EmbeddedCreativePlatform {
  constructor(private readonly resolveExecution: ExecutionResolver) {}

  describe(pipeline: string): DescribeResult {
    try {
      return describePipeline(pipeline);
    } catch {
      throw new PlatformError(
        "VALIDATION_FAILED",
        `Unknown pipeline '${pipeline}'`,
        "Call describe('text-to-image') to see a valid pipeline contract.",
        400,
      );
    }
  }

  validate(req: SubmitRequest): ValidationResult {
    const result = validateSemanticInput(req.pipeline, req.inputs as Record<string, unknown>);
    return { ok: result.ok, errors: result.errors };
  }

  resolve(req: SubmitRequest): ResolvedExecution {
    const validation = this.validate(req);
    if (!validation.ok) {
      throw new PlatformError(
        "VALIDATION_FAILED",
        validation.errors.join("; "),
        `Fix: ${validation.errors.join("; ")}`,
        400,
      );
    }
    return this.resolveExecution(req.pipeline, req.inputs);
  }

  estimate(req: SubmitRequest): Estimate {
    const { adapter } = this.resolve(req);
    return adapter.estimate({
      pipeline: req.pipeline,
      tier: req.tier,
      inputs: req.inputs,
      output: req.output,
    });
  }

  plan(req: SubmitRequest): PlanResult {
    const resolved = this.resolve(req);
    return {
      pipeline: req.pipeline,
      variant_id: resolved.variantId,
      tier: req.tier,
      would_submit: true,
      estimate: resolved.adapter.estimate({
        pipeline: req.pipeline,
        tier: req.tier,
        inputs: req.inputs,
        output: req.output,
      }),
      notes: [...resolved.notes, "dry-run only; nothing was enqueued"],
      effective_config: resolved.effectiveConfig,
    };
  }
}
