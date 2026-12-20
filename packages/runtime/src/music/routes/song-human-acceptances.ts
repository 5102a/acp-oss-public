import type { FastifyInstance } from "fastify";
import { CreateSongHumanAcceptanceInput, SongHumanAcceptance, SongHumanAcceptanceCheck, SongHumanAcceptanceCheckQuery, SongHumanAcceptanceListResponse } from "@acp/contract";
import type { SongHumanAcceptanceService } from "../song-human-acceptance-service.ts";
import { coerce, parseBody } from "../../api/validation.ts";
import { responseContract } from "../../api/response-validation.ts";

/** User-only Web page button endpoint (no identity verification; agents must not call it by rule). */
export function registerSongHumanAcceptanceRoutes(app: FastifyInstance, service: SongHumanAcceptanceService): void {
  app.post<{ Params: { song_id: string; version_id: string } }>("/songs/:song_id/versions/:version_id/human-acceptances", async req =>
    responseContract(SongHumanAcceptance, await service.create(req.params.song_id, req.params.version_id,
      coerce(CreateSongHumanAcceptanceInput, parseBody(req.body)))));
  app.get<{ Params: { song_id: string; version_id: string } }>("/songs/:song_id/versions/:version_id/human-acceptances", async req =>
    responseContract(SongHumanAcceptanceListResponse, { acceptances: service.list(req.params.song_id, req.params.version_id) }));
  /** Read-only, no human credential: the Runtime's verdict on whether the song's current finalization is backed by a valid user acceptance (the release gate reads it instead of re-implementing the rule). */
  app.get<{ Params: { song_id: string }; Querystring: Record<string, unknown> }>("/songs/:song_id/finalization/human-acceptance-check", async req =>
    responseContract(SongHumanAcceptanceCheck, service.checkFinalization(req.params.song_id, coerce(SongHumanAcceptanceCheckQuery, (req.query ?? {}) as Record<string, unknown>))));
}
