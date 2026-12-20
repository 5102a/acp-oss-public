import type { FastifyInstance } from 'fastify';
import { GeneratedPrompts, PromptGeneratorCatalog, PromptReverseCatalog, ReversedPrompt } from '@acp/contract';
import { responseContract } from '../../api/response-validation.ts';
import type { PromptGeneratorService } from '../prompt-generator.ts';

export function registerPromptGeneratorRoutes(app: FastifyInstance, service: PromptGeneratorService) {
  app.get('/prompt-reverse/catalog', () => responseContract(PromptReverseCatalog, service.reverseCatalog()));
  app.post('/prompt-reverse/generate', async req => responseContract(ReversedPrompt, await service.reverse(req.body)));
  app.get('/prompt-generator/catalog', () => responseContract(PromptGeneratorCatalog, service.catalog()));
  app.post('/prompt-generator/generate', async req => responseContract(GeneratedPrompts, await service.generate(req.body)));
}
