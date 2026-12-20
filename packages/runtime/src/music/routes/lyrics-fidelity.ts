import type { FastifyInstance } from "fastify";
import { CreateLyricsFidelityReport, LyricsFidelityResult, LyricsFidelityReports } from "@acp/contract";
import type { LyricsFidelityService } from "../lyrics-fidelity-service.ts";
import { coerce, parseBody } from "../../api/validation.ts";
import { responseContract } from "../../api/response-validation.ts";
export function registerLyricsFidelityRoutes(app: FastifyInstance, service: LyricsFidelityService): void {
  app.post<{ Params: { song_id: string; version_id: string } }>("/songs/:song_id/versions/:version_id/lyrics-fidelity", async req => responseContract(LyricsFidelityResult,
    await service.createAsync(req.params.song_id, req.params.version_id, coerce(CreateLyricsFidelityReport, parseBody(req.body)))));
  app.get<{ Params: { song_id: string; version_id: string } }>("/songs/:song_id/versions/:version_id/lyrics-fidelity", async req => responseContract(LyricsFidelityReports,
    { reports: await service.listAsync(req.params.song_id, req.params.version_id) }));
}
