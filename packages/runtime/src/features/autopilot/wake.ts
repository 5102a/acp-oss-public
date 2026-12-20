import type { FastifyInstance } from "fastify";
import { HUMAN_ONLY_ROUTES } from "../../api/human-only.ts";

/**
 * The user's decisions wake the driver (docs/plans/production-autopilot-20261111.md section 3.4): when the user confirms the storyboard, edits it, confirms the samples or the MV, picks the short
 * videos, confirms a singer image, approves a SOP checkpoint or decides a SOP stage on the page, the production that was waiting for it goes on at once instead of at the next 60 s sweep.
 * Every route of `HUMAN_ONLY_ROUTES` is one of those decisions, so the hook is the whole list, not a copy of it; a refused request (403 from the guard, any 4xx or 5xx) wakes nothing.
 * The decision does not name its production (a storyboard belongs to a song, a checkpoint to a run), and a tick is a cheap read when nothing changed, so every unfinished production is woken.
 */
export function registerHumanDecisionWake(app: FastifyInstance, wakeAll: (reason: string) => void): void {
  app.addHook("onResponse", async (req, reply) => {
    const route = req.routeOptions?.url;
    if (!route || reply.statusCode >= 400 || !HUMAN_ONLY_ROUTES.has(`${req.method} ${route}`)) return;
    try { wakeAll(`human:${req.method} ${route}`); } catch { /* waking never changes the decision that was just saved */ }
  });
}
