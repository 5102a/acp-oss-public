import {z} from 'zod';
export const GraphNodeRunSnapshot=z.object({
 graph_revision:z.number().int().nonnegative(),node_hash:z.string().regex(/^[a-f0-9]{64}$/),input_material_ids:z.record(z.string(), z.string().min(1)),
 foreground_local:z.boolean(),expected_run_count:z.number().int().positive(),
 execution_placement:z.object({policy:z.literal('local_required_cloud_first_v1'),processing_class:z.enum(['local_processing','model_task']),backend:z.enum(['comfyui','runninghub'])}).strict(),
}).strict();
export type GraphNodeRunSnapshot=z.infer<typeof GraphNodeRunSnapshot>;
