import { z } from 'zod';
export const ExecutionStage = z.enum(['preparing','uploading','queued','loading','generating','decoding','encoding','downloading','validating','saving','completed','failed','canceled','reconciling']);
export type ExecutionStage = z.infer<typeof ExecutionStage>;
export const ExecutionActivity = z.object({
  stage: ExecutionStage, step_key: z.string().max(160).optional(),
  completed: z.number().finite().nonnegative().optional(), total: z.number().finite().positive().optional(),
  unit: z.enum(['steps','frames','bytes','items']).optional(), at: z.string().datetime(),
}).strict().refine(item => item.total === undefined || item.completed !== undefined && item.completed <= item.total);
export type ExecutionActivity = z.infer<typeof ExecutionActivity>;
export const ExecutionProgress = z.object({current:ExecutionActivity, observed_at:z.string().datetime(), history:ExecutionActivity.array().max(100)}).strict();
export type ExecutionProgress = z.infer<typeof ExecutionProgress>;
export const ExecutionProgressQuery = z.object({
  project_id:z.string().min(1).max(300).optional(), generation_id:z.string().min(1).max(300).optional(),
  offset:z.coerce.number().int().min(0).max(1000000).default(0),limit:z.coerce.number().int().min(1).max(200).default(200),
}).strict().refine(value=>Number(Boolean(value.project_id))+Number(Boolean(value.generation_id))===1,'指定作品或生成批次');
export type ExecutionProgressQuery = z.infer<typeof ExecutionProgressQuery>;
