import type { FastifyInstance } from "fastify";
import { CreateMusicSongInput, CreateSongCreativeFreezeInput, MusicSongCreated, Song, SongCreativeFreeze, SongProductionListResponse, SongProductionView, SongPronunciationCheck, Yue2License, Yue2LicenseCurrent } from "@acp/contract";
import { MusicLicenseService } from "../music-license-service.ts";
import type { SongCreativeFreezeService } from "../song-creative-freeze-service.ts";
import type { SongProductionService } from "../song-production-service.ts";
import type { SongPronunciationCheckService } from "../song-pronunciation-check-service.ts";
import { coerce, parseBody } from "../../api/validation.ts";
import { responseContract } from "../../api/response-validation.ts";
import { RequestSongRegenerationInput } from '@acp/contract';

/**
 * Song production routes (docs/product-spec.md section 1): song creation without rendering, the creative freeze, the production view, the free local pronunciation
 * check and the release-import selection. The user's decisions (human-acceptances, select, finalize, ...) live in their own route files and need the web credential.
 */
export function registerSongProductionRoutes(app: FastifyInstance, deps: { freezes: SongCreativeFreezeService; production: SongProductionService; checks: SongPronunciationCheckService; licenses?: MusicLicenseService; onLicenseConfirmed?: () => void }): void {
  const { freezes, production, checks } = deps, licenses = deps.licenses ?? new MusicLicenseService(production.runtime);
  app.post("/music/songs", async req => responseContract(MusicSongCreated, production.createSong(coerce(CreateMusicSongInput, parseBody(req.body)))));
  app.get("/music/production", async req => {
    const query = req.query as { project_id?: string };
    return responseContract(SongProductionListResponse, { songs: production.list(query.project_id) });
  });
  app.post<{ Params: { song_id: string } }>("/songs/:song_id/creative-freeze", async req =>
    responseContract(SongCreativeFreeze, await freezes.createAsync(req.params.song_id, coerce(CreateSongCreativeFreezeInput, parseBody(req.body)))));
  app.get<{ Params: { song_id: string } }>("/songs/:song_id/creative-freeze", async req => responseContract(SongCreativeFreeze, freezes.require(req.params.song_id)));
  app.get<{ Params: { song_id: string } }>("/songs/:song_id/production", async req => responseContract(SongProductionView, production.view(req.params.song_id)));
  app.post<{ Params: { song_id: string } }>("/songs/:song_id/regenerate", async req => responseContract(SongProductionView, production.requestRegeneration(req.params.song_id, coerce(RequestSongRegenerationInput, parseBody(req.body)))));
  app.post<{ Params: { song_id: string; version_id: string } }>("/songs/:song_id/versions/:version_id/pronunciation-check", async req =>
    responseContract(SongPronunciationCheck, checks.start(req.params.song_id, req.params.version_id)));
  app.get<{ Params: { song_id: string; version_id: string } }>("/songs/:song_id/versions/:version_id/pronunciation-check", async req =>
    responseContract(SongPronunciationCheck, checks.get(req.params.song_id, req.params.version_id)));
  app.post<{ Params: { song_id: string; version_id: string } }>("/songs/:song_id/versions/:version_id/import-select", async req =>
    responseContract(Song, production.importSelect(req.params.song_id, req.params.version_id, parseBody(req.body))));
  // YuE2 license (product spec 1.11): the agent submits the official terms, the user confirms them once on the page (the confirm route is human-only).
  app.post("/music/licenses/yue2", async req => responseContract(Yue2License, licenses.submitYue2(parseBody(req.body))));
  app.get("/music/licenses/yue2", async () => responseContract(Yue2LicenseCurrent, licenses.current()));
  app.post<{ Params: { license_id: string } }>("/music/licenses/yue2/:license_id/confirm", async req => {
    const result = responseContract(Yue2License, licenses.confirmYue2(req.params.license_id, parseBody(req.body)));
    try { deps.onLicenseConfirmed?.(); } catch (error) { console.error('[runtime] after-license scheduling failed', error); }
    return result;
  });
}
