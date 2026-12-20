import type { FastifyInstance } from "fastify";
import { MusicCloudRenderHistory, MusicCloudRenderHistoryQuery } from "@acp/contract";
import type { RuntimeService } from "../../store.ts";
import { responseContract } from "../../api/response-validation.ts";
import { coerce } from "../../api/validation.ts";
import { musicCloudRenderHistory } from '../cloud-render-history.ts';

/** The music cloud render history (cost samples from the original successful receipts), split from the former runtime-parallel routes.
 * Nothing here calls a provider or model. The normal YuE2 cloud-pin view went with that route (2026-11-07). */
export function registerMusicRuntimeStatusRoutes(app: FastifyInstance, svc: RuntimeService): void {
  const store = svc.getStore();
  app.get('/music/cloud/render-history', async (req, reply) => {
    const { site } = coerce(MusicCloudRenderHistoryQuery, req.query as Record<string, unknown>);
    reply.header('cache-control', 'no-store');
    return responseContract(MusicCloudRenderHistory, musicCloudRenderHistory(store, site));
  });
}
