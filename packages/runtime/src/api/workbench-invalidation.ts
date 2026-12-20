import type { FastifyInstance } from 'fastify';
import type { EventEmitter } from 'node:events';
import type { RuntimeService } from '../store.ts';

/** Publish only an invalidation after a successful music HTTP mutation; business facts stay in their original services. */
export function registerWorkbenchInvalidation(app: FastifyInstance, runtime: RuntimeService, bus: EventEmitter): void {
  app.addHook('onResponse', async (req, reply) => {
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) || reply.statusCode >= 300) return;
    const route = (req.routeOptions.url ?? '').replace(/^\/api\//, '/');
    if (!/^\/(music\/|workbench\/music\/|songs\/|projects\/:[^/]+\/songs(?:\/|$))/.test(route)) return;
    const params = req.params as Record<string, string | undefined>;
    let projectId = params.project_id ?? params.projectId;
    const songId = params.song_id;
    try {
      if (!projectId && songId) {
        const row = runtime.getStore().db.prepare('SELECT project_id FROM songs WHERE song_id=?').get(songId);
        if (typeof row?.project_id === 'string') projectId = row.project_id;
      }
      bus.emit('acp', { type: 'workbench.changed', domain: 'music', operation: route,
        ...(projectId ? { project_id: projectId } : {}), ...(songId ? { song_id: songId } : {}) });
    } catch { /* Observation cannot undo a committed operation or cause an HTTP retry. */ }
  });
}
