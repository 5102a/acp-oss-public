import type { FastifyInstance } from 'fastify';
import { RuntimeOperationCatalog, PLATFORM_OPERATIONS } from '@acp/contract';
import type { RuntimeService } from '../../store.ts';
import { responseContract } from '../../api/response-validation.ts';
import { reconcileNativeAVMaintenance } from '../../media/native-av-maintenance.ts';
import type { GraphNodeExecutor } from '../../graph-node-executor.ts';
export function registerOperationRoutes(app: FastifyInstance, svc: RuntimeService, executor?: Pick<GraphNodeExecutor, 'isRunActive'>): void {
  const active = (id: string) => executor?.isRunActive(id) ?? false;
  app.get('/runtime/operations', async () => responseContract(RuntimeOperationCatalog, { schema: 'acp-operations-v1', operations: PLATFORM_OPERATIONS }));
  app.post('/runtime/media-review/reconcile-lock', async req => reconcileNativeAVMaintenance(svc, 'lock', req.body, active));
  app.post('/runtime/media-review/reconcile-completed-image', async req => reconcileNativeAVMaintenance(svc, 'completed-image', req.body, active));
  app.post('/runtime/media-review/reconcile-gateway-lost', async req => reconcileNativeAVMaintenance(svc, 'gateway-lost', req.body, active));
}
