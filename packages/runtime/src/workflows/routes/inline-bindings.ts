import type { FastifyInstance } from 'fastify';
import { InlineBindingInput, InlineBindingPreview } from '@acp/contract';
import { responseContract } from '../../api/response-validation.ts';
import { coerce, parseBody } from '../../api/validation.ts';
import type { InlineBindingService } from '../inline-binding-service.ts';

export function registerInlineBindingRoutes(app: FastifyInstance, bindings: InlineBindingService): void {
  app.post('/workflows/inline-bindings', async req => responseContract(InlineBindingPreview,
    await bindings.build(coerce(InlineBindingInput, parseBody(req.body)))));
}
