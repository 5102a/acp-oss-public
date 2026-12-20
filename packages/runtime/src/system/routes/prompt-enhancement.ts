import type { FastifyInstance } from 'fastify';
import type { WorkbenchPromptEnhancement } from '../prompt-enhancement-targets.ts';
import type { PromptEnhancementService } from '../prompt-enhancement.ts';

export function registerPromptEnhancementRoutes(app: FastifyInstance, service: WorkbenchPromptEnhancement, shared: PromptEnhancementService) {
  app.post('/projects/:id/prompt-enhancements', req => service.enhance((req.params as { id: string }).id, req.body));
  app.post('/projects/:id/prompt-enhancements/:enhancementId/asset', req => {
    const params = req.params as { id: string; enhancementId: string };
    return shared.saveAsset(params.id, params.enhancementId, req.body);
  });
  app.get('/projects/:id/prompt-enhancements/:enhancementId', req => {
    const params = req.params as { id: string; enhancementId: string };
    return shared.get(params.id, params.enhancementId);
  });
}
