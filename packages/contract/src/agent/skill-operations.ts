import { z } from "zod";
import { CreativeSkill, SkillInstructionsInput, SkillInstructionsResponse } from "./skills.ts";
import { WorkflowImplementation } from "../workflows/capability-routing.ts";
import { OperationDefinition } from "../schemas/operations.ts";

/** Associations describe entrypoints, never backend qualification or approval. */
export const SkillOperationLinks = z.object({
  skill_id: z.string().min(1),
  enabled: z.boolean(),
  entry_kind: z.enum(["guidance", "execution", "orchestration"]),
  capabilities: z.array(z.object({
    capability_id: z.string().min(1),
    implementations: z.array(WorkflowImplementation),
    operation_ids: z.array(z.string().min(1)),
    missing_operation_ids: z.array(z.string().min(1)),
    state: z.enum(["mapped", "partial", "guidance", "unmapped"]),
    reason: z.string().min(1),
  }).strict()),
  operations: z.array(OperationDefinition),
  recipes: z.array(z.object({
    recipe_id: z.string().min(1),
    kind: z.enum(["fixed_recipe", "plan_builder"]),
    source_ref: z.string().startsWith("packages/"),
    source_sha256: z.string().regex(/^[a-f0-9]{64}$/),
    operation_ids: z.array(z.string().min(1)),
    missing_operation_ids: z.array(z.string().min(1)),
    state: z.enum(["mapped", "partial", "unmapped"]),
    reason: z.string().min(1),
  }).strict()),
  qualification: z.literal("not_evaluated"),
}).strict().superRefine((value, ctx) => {
  const ids = new Set(value.operations.map(operation => operation.operation_id));
  if (ids.size !== value.operations.length || value.capabilities.some(capability => capability.operation_ids.some(id => !ids.has(id)))
    || value.recipes.some(recipe => recipe.operation_ids.some(id => !ids.has(id)))) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Skill operation references must resolve to unique operation definitions" });
  }
});
export type SkillOperationLinks = z.infer<typeof SkillOperationLinks>;

/** Stored in existing session metadata or immutable plan source materials. */
export const SkillExecutionSnapshot = z.object({
  schema: z.literal("acp-skill-execution-v1"),
  definition: CreativeSkill,
  context: SkillInstructionsInput,
  instructions: SkillInstructionsResponse,
  links: SkillOperationLinks,
  snapshot_sha256: z.string().regex(/^[a-f0-9]{64}$/),
}).strict().superRefine((value, ctx) => {
  if (value.definition.skill_id !== value.instructions.skill_id || value.definition.skill_id !== value.links.skill_id
    || value.context.capability_id && !value.definition.capability_ids.includes(value.context.capability_id)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Skill snapshot identity and capability must match its frozen definition" });
  }
});
export type SkillExecutionSnapshot = z.infer<typeof SkillExecutionSnapshot>;

/** A caller pins the previously read instructions; only Runtime creates the snapshot. */
export const SkillExecutionSource = z.object({
  skill_id: z.string().min(1),
  definition_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  text_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  context: SkillInstructionsInput.default({}),
}).strict();
export type SkillExecutionSource = z.infer<typeof SkillExecutionSource>;

export const SkillExecutionReceipt = z.object({
  schema: z.literal("acp-skill-operation-v1"),
  subject: z.object({ kind: z.enum(["graph_job", "production_plan"]), id: z.string().min(1), project_id: z.string().min(1),
    operation_id: z.enum(["graph.job-submit", "production-plan.advance"]), request_sha256: z.string().regex(/^[a-f0-9]{64}$/),
    execution_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  }).strict(),
  source: SkillExecutionSource,
  snapshot: SkillExecutionSnapshot,
  inherited_from: z.object({ plan_id: z.string().min(1), stage_id: z.string().min(1), attempt: z.number().int().positive(), receipt_sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict().optional(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export type SkillExecutionReceipt = z.infer<typeof SkillExecutionReceipt>;
