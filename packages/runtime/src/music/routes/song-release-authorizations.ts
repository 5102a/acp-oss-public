import type { FastifyInstance } from "fastify";
import { CreateSongReleaseAuthorizationInput, SongReleaseAuthorization, SongReleaseAuthorizationListResponse } from "@acp/contract";
import type { SongReleaseAuthorizationService } from "../song-release-authorization-service.ts";
import { coerce, parseBody } from "../../api/validation.ts";
import { responseContract } from "../../api/response-validation.ts";

/**
 * 「授权发行」 (migration 0046). POST: page button only (user, no identity verification; agents must not call it by rule — the same
 * mechanism as human-acceptances: fixed server-written actor, strict body without any actor field). GET by song: read (page, publish tooling).
 */
export function registerSongReleaseAuthorizationRoutes(app: FastifyInstance, service: SongReleaseAuthorizationService): void {
  app.post<{ Params: { song_id: string; version_id: string } }>("/songs/:song_id/versions/:version_id/release-authorizations", async req =>
    responseContract(SongReleaseAuthorization, service.create(req.params.song_id, req.params.version_id, coerce(CreateSongReleaseAuthorizationInput, parseBody(req.body)))));
  app.get<{ Params: { song_id: string } }>("/songs/:song_id/release-authorizations", async req =>
    responseContract(SongReleaseAuthorizationListResponse, { authorizations: service.list(req.params.song_id) }));
}
