import type { FastifyInstance } from 'fastify';
import { AdvancedCreationOverview, AdvancedCreationPlan, PrepareAdvancedCreationInput, PrepareSingingExecutionInput, PreparedSingingExecution, PrepareReferenceExecutionInput, PreparedReferenceExecution } from '@acp/contract';
import type { AdvancedCreationService } from '../../workbench/advanced-creation-service.ts';
import { coerce, parseBody } from '../validation.ts';
import { responseContract } from '../response-validation.ts';

export function registerAdvancedCreationRoutes(app: FastifyInstance, service: AdvancedCreationService): void {
  const path = '/projects/:projectId/advanced-creation';
  app.get(path, req => responseContract(AdvancedCreationOverview, service.overview((req.params as { projectId: string }).projectId)));
  app.post(`${path}/plans`, async req => responseContract(AdvancedCreationPlan,
    await service.prepare((req.params as { projectId: string }).projectId, coerce(PrepareAdvancedCreationInput, parseBody(req.body)))));
  app.post(`${path}/singing-executions`, async req => responseContract(PreparedSingingExecution,
    await service.prepareSingingExecution((req.params as { projectId: string }).projectId, coerce(PrepareSingingExecutionInput, parseBody(req.body)))));
  app.post(`${path}/reference-executions`, async req => responseContract(PreparedReferenceExecution,
    await service.prepareReferenceExecution((req.params as { projectId: string }).projectId, coerce(PrepareReferenceExecutionInput, parseBody(req.body)))));
  app.get(`${path}/plans/:materialId`, req => {
    const { projectId, materialId } = req.params as { projectId: string; materialId: string };
    return responseContract(AdvancedCreationPlan, service.get(projectId, materialId));
  });
}
