import type { FastifyInstance } from 'fastify';
import { ScreenwritingService } from './service.ts';
export function registerScreenwritingRoutes(app: FastifyInstance, service: ScreenwritingService) {
  app.get('/screenwriting', () => service.list());
  app.post('/screenwriting', req => service.create(req.body));
  app.get('/screenwriting/:id', req => service.get((req.params as { id: string }).id));
  app.get('/screenwriting/:id/document', req => service.read((req.params as { id: string }).id, req.query));
  app.get('/screenwriting/:id/calls', req => ({ items: service.calls((req.params as { id: string }).id) }));
  app.post('/screenwriting/:id/save', req => service.save((req.params as { id: string }).id, req.body));
  app.post('/screenwriting/:id/import', req => service.importSource((req.params as { id: string }).id, req.body));
  app.post('/screenwriting/:id/generate', req => service.generate((req.params as { id: string }).id, req.body));
  app.post('/screenwriting/:id/review', req => service.review((req.params as { id: string }).id, req.body));
  app.post('/screenwriting/:id/reuse', req => service.reuse((req.params as { id: string }).id, req.body));
}
