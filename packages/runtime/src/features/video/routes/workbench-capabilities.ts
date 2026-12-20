import type { FastifyInstance } from 'fastify';
import { WorkbenchCapabilities } from '@acp/contract';
import { responseContract } from '../../../api/response-validation.ts';
import type { WorkbenchCapabilityService } from '../workbench/capabilities.ts';

/** Read-only: which creation entries have a ready route right now. The web hides the entries that are unavailable. */
export function registerWorkbenchCapabilityRoutes(app: FastifyInstance, service: WorkbenchCapabilityService): void {
  app.get('/workbench/capabilities', async (_req, reply) => {
    reply.header('cache-control', 'no-store');
    return responseContract(WorkbenchCapabilities, await service.get());
  });
}
