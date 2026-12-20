import { z } from "zod";

export const AgentBinding = z
  .object({
    role: z.string().min(1),
    omp_agent: z.string().min(1),
    label: z.string().min(1),
    blurb: z.string().default(""),
    tools: z.array(z.string()).optional(),
    model_hint: z.string().optional(),
  })
  .strict();
export type AgentBinding = z.infer<typeof AgentBinding>;

export const UpdateAgentBindingsInput = z
  .object({
    bindings: z.array(AgentBinding),
  })
  .strict();
export type UpdateAgentBindingsInput = z.infer<typeof UpdateAgentBindingsInput>;

export const AgentBindingsResponse = z
  .object({
    bindings: z.array(AgentBinding),
  })
  .strict();
export type AgentBindingsResponse = z.infer<typeof AgentBindingsResponse>;

