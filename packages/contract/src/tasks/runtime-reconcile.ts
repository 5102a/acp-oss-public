import { z } from "zod";
const count = z.number().int().nonnegative();
export const RuntimeReconcileResponse = z.object({ recovered: count, failed: count, notes: z.array(z.string()), workitems_unknown: count, workitems_reconciling: count }).strict();
