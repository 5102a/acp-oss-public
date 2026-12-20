import type { FastifyInstance } from 'fastify';
import { LlmSettings, SaveLlmSettings, LlmTestResult } from '@acp/contract';
import type { LlmSettingsService } from '../llm-settings.ts';
import { coerce, parseBody } from '../../api/validation.ts';
import { responseContract } from '../../api/response-validation.ts';

export function registerLlmRoutes(app: FastifyInstance, service: LlmSettingsService): void {
  app.get('/runtime/llm', async () => responseContract(LlmSettings, service.get()));
  app.put('/runtime/llm', async req => responseContract(LlmSettings, service.save(coerce(SaveLlmSettings, parseBody(req.body)))));
  app.post('/runtime/llm/test', async () => responseContract(LlmTestResult, await service.test()));
}
