import type { FastifyInstance } from "fastify";
import { CreateSongMVConfirmationInput, SongMVConfirmation, SongMVConfirmationListResponse } from "@acp/contract";
import type { SongMVConfirmationService } from "../services/song-mv-confirmation-service.ts";
import { coerce, parseBody } from "../../../api/validation.ts";
import { responseContract } from "../../../api/response-validation.ts";

/**
 * 「确认 MV」 / 「不认可」 (migration 0048). POST: user-only Web page button (no identity verification; agents and the CLI must not call it by rule —
 * the same mechanism as human-acceptances and release-authorizations: fixed server-written actor, strict body without any actor field, enforced for
 * the CLI by scripts/check-cli-contracts.mjs HUMAN_ROUTE). GET by song: read (page, library, CLI/SDK read-only).
 */
export function registerSongMVConfirmationRoutes(app: FastifyInstance, service: SongMVConfirmationService, afterDecision?: (record: SongMVConfirmation) => void): void {
  app.post<{ Params: { song_id: string; version_id: string } }>("/songs/:song_id/versions/:version_id/mv-confirmations", async req => {
    const record = await service.create(req.params.song_id, req.params.version_id, coerce(CreateSongMVConfirmationInput, parseBody(req.body)));
    afterDecision?.(record);
    return responseContract(SongMVConfirmation, record);
  });
  app.get<{ Params: { song_id: string } }>("/songs/:song_id/mv-confirmations", async req =>
    responseContract(SongMVConfirmationListResponse, { confirmations: service.list(req.params.song_id) }));
}
