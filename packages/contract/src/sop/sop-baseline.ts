import { z } from "zod";
import { ProjectBaseline } from "../projects/project.ts";
import { ProductionBible } from "./production.ts";
import { DramaSopArtifactRef } from "./drama-sop.ts";

export const DramaSopBaseline = z.object({
  schema: z.literal("drama-sop-baseline-v1"), project_id: z.string().min(1),
  project_baseline: ProjectBaseline, production_bible: ProductionBible,
}).strict().superRefine((value, ctx) => {
  if (!value.project_baseline.locked || value.project_baseline.project_id !== value.project_id || value.production_bible.project_id !== value.project_id) ctx.addIssue({ code: "custom", message: "SOP基线必须来自本项目真实已锁定基线和Bible" });
});
export type DramaSopBaseline = z.infer<typeof DramaSopBaseline>;
export const DramaSopPrepareRequest = z.object({ project_id: z.string().min(1), bible: DramaSopArtifactRef }).strict();
export type DramaSopPrepareRequest = z.infer<typeof DramaSopPrepareRequest>;
export const DramaSopPrepareResult = z.object({ project_id: z.string().min(1), baseline: DramaSopArtifactRef, plan: DramaSopArtifactRef }).strict();
export type DramaSopPrepareResult = z.infer<typeof DramaSopPrepareResult>;
