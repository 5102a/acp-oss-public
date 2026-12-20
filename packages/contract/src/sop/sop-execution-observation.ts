import {z} from 'zod';
import {DramaSopStage} from './drama-sop.ts';
const Id=z.string().min(1).max(180);
export const SopExecutionObservation=z.object({
 schema:z.literal('sop-execution-observation-v1'),status:z.literal('observed'),read_only:z.literal(true),observation_only:z.literal(true),no_execution_permit:z.literal(true),
 project_id:Id,run_id:Id,execution_id:Id,stage:DramaSopStage,attempt:z.number().int().positive(),expected_revision:z.number().int().nonnegative(),
 current_revision:z.number().int().nonnegative(),execution_status:z.string(),revoked:z.boolean(),terminal:z.boolean(),has_unknown:z.boolean(),
 jobs:z.array(z.object({job_id:Id.nullable(),node_id:Id,status:z.string(),updated_at:z.string().datetime().nullable(),event_seq:z.number().int().nonnegative(),runs:z.array(z.object({node_run_id:Id,status:z.string()}).strict()),children:z.array(z.object({child_run_id:Id,status:z.string(),provider_status:z.string().nullable()}).strict())}).strict()),
}).strict();
export type SopExecutionObservation=z.infer<typeof SopExecutionObservation>;
