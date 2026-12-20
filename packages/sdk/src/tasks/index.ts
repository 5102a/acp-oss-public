import * as Tasks from '@acp/contract/tasks';
import { createWorkbenchReadApi } from './workbench-read.ts';

export { createProductionPlanApi } from './productionPlanApi.ts';
export type { ProductionPlanApi } from './productionPlanApi.ts';

/** Task observation and recovery reuse the existing HTTP transport. */
export function createTasksApi(
  requestSchema: <T>(schema: { parse(data: unknown): T }, method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<T>,
  inputSchema: <T>(schema: { parse(data: unknown): T }, input: unknown) => T,
) {
  return {
    ...createWorkbenchReadApi(requestSchema, inputSchema),
    reconcileCloudGraphJob(jobId: string, input: Tasks.RecoverCloudGraphJobInput): Promise<Tasks.GraphJob> {
      return requestSchema(Tasks.GraphJob, "POST", `/graph/jobs/${encodeURIComponent(jobId)}/reconcile-cloud`, inputSchema(Tasks.RecoverCloudGraphJobInput, input));
    },
    listTasks(): Promise<Tasks.TaskView[]> {
      return requestSchema(Tasks.TaskView.array(), "GET", "/tasks");
    },
  };
}

export type TasksApi = ReturnType<typeof createTasksApi>;
