import type { FastifyInstance } from 'fastify';
import { PlatformError, ExecutionProgressQuery, WorkbenchExecutionPage, WorkbenchTaskDetail, WorkbenchTaskDetailQuery, WorkbenchTaskListQuery, WorkbenchTaskSourceKind } from '@acp/contract';
import type { WorkbenchTaskObservationService } from '../task-observation-service.ts';
import { coerce } from '../../api/validation.ts';
import { responseContract } from '../../api/response-validation.ts';

/** Read-only shared task observation (M02); every original action stays on its own route. */
export function registerWorkbenchTaskRoutes(app: FastifyInstance, tasks: WorkbenchTaskObservationService): void {
  app.get('/workbench/execution-progress', async req => responseContract(WorkbenchExecutionPage,await tasks.progress(coerce(ExecutionProgressQuery,req.query as Record<string,unknown>))));
  app.get('/workbench/tasks', async (req, reply) => {
    reply.header('vary', [reply.getHeader('vary'), 'x-acp-task-metrics','x-acp-task-progress'].filter(Boolean).join(', '));
    return tasks.list(coerce(WorkbenchTaskListQuery, (req.query ?? {}) as Record<string, unknown>), req.headers['x-acp-task-metrics'] === 'v1',req.headers['x-acp-task-progress'] === 'v1');
  });
  app.get('/workbench/tasks/:source_kind/:source_id', async (req, reply) => {
    reply.header('vary', [reply.getHeader('vary'), 'x-acp-task-metrics','x-acp-task-progress'].filter(Boolean).join(', '));
    const { source_kind, source_id } = req.params as { source_kind: string; source_id: string };
    const kind = WorkbenchTaskSourceKind.safeParse(source_kind);
    if (!kind.success) throw new PlatformError('VALIDATION_FAILED', `未知任务来源 ${source_kind}`, '使用 workitem、graph_job 或 generation。', 400);
    const { project_id } = coerce(WorkbenchTaskDetailQuery, (req.query ?? {}) as Record<string, unknown>);
    return responseContract(WorkbenchTaskDetail, await tasks.detail(kind.data, source_id, project_id, req.headers['x-acp-task-metrics'] === 'v1',req.headers['x-acp-task-progress'] === 'v1'));
  });
}
