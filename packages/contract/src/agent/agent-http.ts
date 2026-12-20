import { z } from "zod";
import { AgentMessage, AgentStepResponse, AgentMentionRef } from "./agent.ts";

export const AgentCreateSessionInput = z.object({ project_id: z.string().trim().min(1), title: z.string().optional() }).strict();
export const AgentHttpStepResponse = AgentStepResponse.extend({ project_id: z.string().min(1).optional() }).strict();
/** The existing CLI message surface; wider HTTP roles/context are not forwarded by this operation. */
export const AgentSessionStepInput = z.object({ text: z.string().min(1).refine(text => text.trim().length > 0, 'text must not be blank'), refs: z.array(AgentMentionRef).optional() }).strict();
export type AgentSessionStepInput = z.infer<typeof AgentSessionStepInput>;
export const AgentNodeStatesResponse = z.array(z.object({ node_id: z.string().min(1),
  status: z.enum(["pending", "running", "succeeded", "failed", "invalidated", "canceled", "cached"]),
  output_material_id: z.string().nullable(), error_code: z.string().nullable(), attempt: z.number().int().nonnegative() }).strict());
export const AgentSessionMessagesResponse = z.object({ messages: z.array(AgentMessage.extend({
  id: z.string().min(1), text: z.string(),
}).strict()) }).strict();
