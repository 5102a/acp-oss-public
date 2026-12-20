import type { FastifyInstance } from 'fastify';
import { BuildPublicWorkflowBindingInput, PublicWorkflowBindingPreview, RegisteredPublicWorkflow, RegisterPublicWorkflowInput } from '@acp/contract';
import { responseContract } from '../../api/response-validation.ts';
import { coerce, parseBody } from '../../api/validation.ts';
import type { PublicWorkflowService } from '../public-workflow-service.ts';

export function registerPublicWorkflowRoutes(app: FastifyInstance, workflows: PublicWorkflowService): void {
  app.post('/workflows/register-public', async req => responseContract(RegisteredPublicWorkflow,
    await workflows.register(coerce(RegisterPublicWorkflowInput, parseBody(req.body)))));
  app.post('/workflows/build-binding', async req => responseContract(PublicWorkflowBindingPreview,
    await workflows.build(coerce(BuildPublicWorkflowBindingInput, parseBody(req.body)))));
}
