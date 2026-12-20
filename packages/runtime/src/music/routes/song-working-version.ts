import type { FastifyInstance } from "fastify";
import { SetSongWorkingVersionInput, SongWorkingVersion } from "@acp/contract";
import type { SongWorkingVersionService } from "../song-working-version-service.ts";
import { coerce, parseBody } from "../../api/validation.ts";
import { responseContract } from "../../api/response-validation.ts";

/** A Song's working version: GET reads it (archived projects too); POST sets it by value compare-and-set. Neither touches selection or finalization. */
export function registerSongWorkingVersionRoutes(app: FastifyInstance, service: SongWorkingVersionService): void {
  app.get<{ Params: { song_id: string } }>("/songs/:song_id/working-version", async req =>
    responseContract(SongWorkingVersion, service.get(req.params.song_id)));
  app.post<{ Params: { song_id: string } }>("/songs/:song_id/working-version", async req =>
    responseContract(SongWorkingVersion, service.set(req.params.song_id, coerce(SetSongWorkingVersionInput, parseBody(req.body)))));
}
