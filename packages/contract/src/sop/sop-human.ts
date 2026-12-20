import { z } from "zod";
export const SopHumanOperator = z.object({
  schema: z.literal("acp-sop-human-operator-v1"),
  actors: z.array(z.object({
    subject_id: z.string().min(1).max(200),
    token_sha256: z.string().regex(/^[a-f0-9]{64}$/),
    allowed_projects: z.array(z.string().min(1).max(200)).min(1).max(1000),
    expires_at: z.string().datetime().nullable().optional(),
  }).strict()).min(1).max(50),
}).strict().superRefine((value, ctx) => {
  if (new Set(value.actors.map(a => a.subject_id)).size !== value.actors.length || new Set(value.actors.map(a => a.token_sha256)).size !== value.actors.length || value.actors.some(a => new Set(a.allowed_projects).size !== a.allowed_projects.length)) ctx.addIssue({ code: "custom", message: "SOP人类身份配置存在重复" });
});
export type SopHumanOperator = z.infer<typeof SopHumanOperator>;
