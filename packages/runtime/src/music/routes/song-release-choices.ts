import type { FastifyInstance } from "fastify";
import { CreateSongReleaseChoiceInput, SongReleaseChoice, SongReleaseChoiceListResponse } from "@acp/contract";
import type { SongReleaseChoiceService } from "../song-release-choice-service.ts";
import { coerce, parseBody } from "../../api/validation.ts";
import { responseContract } from "../../api/response-validation.ts";

/**
 * User release choices (docs/music-pipeline-page-spec-20261017.md §7).
 * POST: page button 「保存发行选择」 only (user, no identity verification; agents must not call it by rule). GET: read (release-prepare, page).
 */
export function registerSongReleaseChoiceRoutes(app: FastifyInstance, service: SongReleaseChoiceService): void {
  app.post<{ Params: { song_id: string; version_id: string } }>("/songs/:song_id/versions/:version_id/release-choices", async req =>
    responseContract(SongReleaseChoice, service.create(req.params.song_id, req.params.version_id, coerce(CreateSongReleaseChoiceInput, parseBody(req.body)))));
  app.get<{ Params: { song_id: string; version_id: string } }>("/songs/:song_id/versions/:version_id/release-choices", async req =>
    responseContract(SongReleaseChoiceListResponse, { choices: service.list(req.params.song_id, req.params.version_id) }));
}
