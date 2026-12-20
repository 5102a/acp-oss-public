import type { FastifyInstance } from 'fastify';
import { ExecutionBindingEvidenceList } from '@acp/contract';
import type { ExecutionBindingEvidenceService } from '../execution-binding-evidence-service.ts';
import { responseContract } from '../../api/response-validation.ts';

/** Read-only evidence per execution binding; each read reruns the workspace catalogs, so it is never cached. */
export function registerExecutionBindingEvidenceRoutes(app: FastifyInstance, service: ExecutionBindingEvidenceService): void {
  app.get('/capabilities/bindings', async (_req, reply) => {
    reply.header('cache-control', 'no-store');
    return responseContract(ExecutionBindingEvidenceList, await service.list());
  });
}
