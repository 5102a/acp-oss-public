import { WorkBoard } from '@acp/contract/tasks/work-board';
import { ExecutionProgressQuery, WorkbenchExecutionPage, WorkbenchTaskDetail, WorkbenchTaskSourceKind, WorkbenchTaskList, WorkbenchTaskListQuery } from '@acp/contract/tasks/workbench-tasks';
import type { z } from 'zod';
import type { createRuntimeRequests, parseRuntimeInput } from '../http-transport.ts';

export function createWorkbenchReadApi(requestSchema: ReturnType<typeof createRuntimeRequests>['requestSchema'], inputSchema: typeof parseRuntimeInput) {
  return {
    executionProgress(input: z.input<typeof ExecutionProgressQuery>) {
      const parsed=inputSchema(ExecutionProgressQuery,input);
      const query=new URLSearchParams(Object.entries(parsed).filter(([,value])=>value!==undefined).map(([key,value]):[string,string]=>[key,String(value)]));
      return requestSchema(WorkbenchExecutionPage,'GET','/workbench/execution-progress?'+query);
    },
    getWorkbenchTask(sourceKind: WorkbenchTaskSourceKind, sourceId: string, projectId?: string, includeMetrics = false) {
      inputSchema(WorkbenchTaskSourceKind, sourceKind);
      const query = projectId ? '?project_id=' + encodeURIComponent(projectId) : '';
      return requestSchema(WorkbenchTaskDetail, 'GET', `/workbench/tasks/${encodeURIComponent(sourceKind)}/${encodeURIComponent(sourceId)}${query}`, undefined, { 'x-acp-task-progress':'v1', ...(includeMetrics ? { 'x-acp-task-metrics':'v1' } : {}) });
    },

    listWorkbenchTasks(input: z.input<typeof WorkbenchTaskListQuery> = {}, includeMetrics = false) {
      const parsed = inputSchema(WorkbenchTaskListQuery, input);
      const query = new URLSearchParams(Object.entries(parsed).filter(([, value]) => value !== undefined).map(([key, value]): [string, string] => [key, String(value)]));
      return requestSchema(WorkbenchTaskList, 'GET', '/workbench/tasks?' + query, undefined, { 'x-acp-task-progress':'v1', ...(includeMetrics ? { 'x-acp-task-metrics':'v1' } : {}) });
    },
    /** The home work board: what waits for the user, what the agent is doing, and the works (one source failing never empties the rest). */
    getWorkBoard() {
      return requestSchema(WorkBoard, 'GET', '/workbench/board');
    },
  };
}
