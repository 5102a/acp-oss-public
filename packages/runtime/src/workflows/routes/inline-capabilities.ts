import type { FastifyInstance } from 'fastify';
import { InlineCapabilityCatalog, InlineCapabilityQuery } from '@acp/contract';
import { responseContract } from '../../api/response-validation.ts';
import { coerce } from '../../api/validation.ts';
import type { InlineCapabilityService } from '../inline-capability-service.ts';

/** Read-only: where each platform capability stands on each site for the inline route. Reads the sites' node definitions; creates nothing and submits nothing. */
export function registerInlineCapabilityRoutes(app: FastifyInstance, capabilities: InlineCapabilityService): void {
  app.get('/workflows/inline-capabilities', async req => responseContract(InlineCapabilityCatalog,
    await capabilities.list(coerce(InlineCapabilityQuery, { ...(req.query as Record<string, unknown> | undefined) }))));
}
