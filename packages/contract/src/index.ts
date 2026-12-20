import { z } from "zod";
export * from './schemas/operations.ts';
export * from './music/index.ts';
export * from './agent/index.ts';
export * from './schemas/advanced-creation.ts';
export * from './video/index.ts';
export * from './system/index.ts';
export * from './image/index.ts';
export * from './tasks/index.ts';
/**
 * JSON has no `undefined`, so Zod v4 throws at every `z.undefined()` site by default
 * (`unrepresentable: "throw"`). That crashed the public `acp schema get` / `acp schema example` /
 * `acp help <domain> <command> --schema` paths for every contract declaring a field as
 * `z.undefined().optional()` (the Autopilot / MvBrief family: such a field may only be absent).
 *
 * The faithful draft-07 encoding of "no JSON value may appear here" is `{ "not": {} }` — the shape
 * Zod itself emits for `z.never()`. The property stays in `properties` (nothing is dropped) and,
 * being optional, stays out of `required`; a JSON document that carries it is rejected. That is
 * narrower than `unrepresentable: "any"`, which would turn the field into `{}` (anything goes).
 *
 * Every other unrepresentable type (bigint, symbol, date, map, set, function, custom, transform,
 * NaN, `z.literal(undefined)`) keeps throwing, so a future contract cannot silently export a lossy
 * schema through the public CLI.
 *
 * The `{ not: {} }` schema is a fresh literal per call: Zod copies it into the generated schema with
 * `Object.assign` (shallow), so a shared constant would let every export alias the same nested `not`
 * object and any in-process edit would leak into later exports.
 */

/**
 * Export a contract as a JSON Schema (draft-07) document with a stable `{ $ref, definitions }` root.
 * The CLI schema/help commands resolve `#/definitions/<name>` inside the returned document, so the
 * schema body is wrapped under the caller's name; any shared sub-schemas Zod emits are hoisted beside it.
 */
export function exportJsonSchema(schema: z.ZodTypeAny, options: { name: string }): Record<string, unknown> {
  const { definitions: nested, ...body } = z.toJSONSchema(schema, {
    target: "draft-7",
    io: "input",
    unrepresentable: ({ zodSchema }) => (zodSchema._zod.def.type === "undefined" ? { not: {} } : "throw"),
  }) as Record<string, unknown>;
  const shared = nested && typeof nested === "object" ? nested as Record<string, unknown> : {};
  return { $schema: "http://json-schema.org/draft-07/schema#", $ref: `#/definitions/${options.name}`, definitions: { ...shared, [options.name]: body } };
}

export * from "./schemas/errors.ts";
export * from "./schemas/h3-rgb-motion.ts";
export * from "./schemas/pipeline.ts";
export * from './assets/index.ts';
export * from "./schemas/events.ts";
export * from "./schemas/variant.ts";
export * from './projects/index.ts';
export * from './sop/index.ts';
export * from './autopilot/index.ts';
export * from "./schemas/graph.ts";
export * from "./schemas/graph-run-http.ts";
export * from "./schemas/http-surface.ts";
export * from "./schemas/event-stream-http.ts";
export * from "./schemas/media.ts";
export * from './distribution/index.ts';
export * from "./schemas/production-media.ts";
export * from './workflows/index.ts';
export * from "./schemas/asr.ts";
export * from "./schemas/image-edit.ts";
export * from "./schemas/template.ts";
export * from "./schemas/canonical-migration.ts";
export * from "./nodes/definitions.ts";
export * from "./nodes/input-policy.ts";
export * from "./media-geometry.ts";

import { PipelineId, SubmitInputs } from "./schemas/pipeline.ts";
import { VARIANTS, type DescribeResult } from "./schemas/variant.ts";

/** Per-pipeline allowed-input rules (semantic, provider-agnostic). */
const INPUT_REQUIREMENTS: Record<string, { required: string[]; notes: string[] }> = {
  "text-to-image": {
    required: ["text"],
    notes: ["inputs.text is required; ref_images / first_frame are ignored for t2i."],
  },
  "image-to-image": {
    required: ["text", "first_frame"],
    notes: ["inputs.first_frame must reference an existing material handle."],
  },
  "image-edit": {
    required: ["text", "first_frame"],
    notes: ["inputs.first_frame must reference an existing material handle; edit prompt in inputs.text."],
  },
  "reference-assets-to-video": {
    required: ["first_frame"],
    notes: [
      "inputs.first_frame is required. All local H3 tiers use FL2VA for keyframes or Hybrid when ref_images are also supplied; last_frame is optional. Reference-only input is not supported.",
      "Natural-language direction in inputs.text (or inputs.scene); profile_ref selects the H3 production shape.",
    ],
  },
};

/**
 * describe(pipeline) -> JSON Schema for inputs + available variants + tiers.
 * This is the single artifact an Agent needs to call submit() correctly.
 */
export function describePipeline(pipeline: string): DescribeResult {
  const parsed = PipelineId.parse(pipeline);
  return {
    pipeline: parsed,
    input_json_schema: exportJsonSchema(SubmitInputs, { name: "SubmitInputs" }),
    variants: VARIANTS.filter((v) => v.pipeline === parsed),
    tiers: ["fast", "standard", "quality"],
  };
}

/** Semantic validation: required-input rules per pipeline (beyond shape). */
export function validateSemanticInput(
  pipeline: string,
  inputs: Record<string, unknown>,
): { ok: boolean; errors: string[] } {
  const req = INPUT_REQUIREMENTS[pipeline];
  const errors: string[] = [];
  if (!req) return { ok: false, errors: [`Unknown pipeline: ${pipeline}`] };
  if (inputs.last_frame && (pipeline !== "reference-assets-to-video" || inputs.preferred_backend !== "comfyui" || !inputs.first_frame)) errors.push("尾帧需要首帧，且仅接入本地视频生成");
  for (const field of req.required) {
    const v = (inputs as Record<string, unknown>)[field];
    if (v === undefined || v === null || v === "") {
      errors.push(`inputs.${field} is required for pipeline '${pipeline}'`);
    }
  }
  return { ok: errors.length === 0, errors };
}
export * from './schemas/production-evaluation.ts';
export * from './schemas/graph-node-snapshot.ts';
export * from './authorization.ts';

export * from './schemas/native-av-review.ts';
export * from './schemas/dual-model-consensus.ts';
export * from './pipeline/ci.ts';
