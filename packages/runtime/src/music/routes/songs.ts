import type { FastifyInstance } from "fastify";
import { CreateSongInput, CreateSongVersionInput, FinalizeSongVersionInput, SelectSongVersionInput,
  Song, SongEventsResponse, SongListResponse, SongVersion, SongVersionsResponse } from "@acp/contract";
import type { SongService } from "../song-service.ts";
import { coerce, parseBody } from "../../api/validation.ts";
import { responseContract } from "../../api/response-validation.ts";

export function registerSongRoutes(app: FastifyInstance, songs: SongService, onFinalized?: (songId: string) => void): void {
  app.post<{ Params: { project_id: string } }>("/projects/:project_id/songs", async req =>
    responseContract(Song, songs.create(req.params.project_id, coerce(CreateSongInput, parseBody(req.body)))));
  app.get<{ Params: { project_id: string } }>("/projects/:project_id/songs", async req =>
    responseContract(SongListResponse, { songs: songs.list(req.params.project_id) }));
  app.get<{ Params: { song_id: string } }>("/songs/:song_id", async req => responseContract(Song, songs.get(req.params.song_id)));
  app.post<{ Params: { song_id: string } }>("/songs/:song_id/versions", async req =>
    responseContract(SongVersion, songs.createVersion(req.params.song_id, coerce(CreateSongVersionInput, parseBody(req.body)))));
  app.get<{ Params: { song_id: string } }>("/songs/:song_id/versions", async req =>
    responseContract(SongVersionsResponse, { versions: songs.listVersions(req.params.song_id) }));
  app.get<{ Params: { song_id: string; version_id: string } }>("/songs/:song_id/versions/:version_id", async req =>
    responseContract(SongVersion, songs.getVersion(req.params.song_id, req.params.version_id)));
  app.post<{ Params: { song_id: string } }>("/songs/:song_id/select", async req =>
    responseContract(Song, songs.select(req.params.song_id, coerce(SelectSongVersionInput, parseBody(req.body)))));
  app.post<{ Params: { song_id: string } }>("/songs/:song_id/finalize", async req => {
    const result = responseContract(Song, await songs.finalizeAsync(req.params.song_id, coerce(FinalizeSongVersionInput, parseBody(req.body))));
    try { onFinalized?.(req.params.song_id); } catch (error) { console.error('[runtime] after-finalization scheduling failed', error); }
    return result;
  });
  app.get<{ Params: { song_id: string } }>("/songs/:song_id/events", async (req, reply) => {
    reply.header('vary', [reply.getHeader('vary'), 'x-acp-music-model-events'].filter(Boolean).join(', '));
    const events = songs.events(req.params.song_id);
    // Older clients validate the lifecycle kind enum strictly.
    return responseContract(SongEventsResponse, { events: req.headers['x-acp-music-model-events'] === 'v1' ? events
      : events.filter(event => !['music_model_requested', 'music_model_result'].includes(event.kind)) });
  });
}
