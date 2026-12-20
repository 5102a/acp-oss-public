import { createSongApi } from "@acp/sdk/music";
import type { CreateLyricsFidelityReport, FinalizeSongVersionInput } from "@acp/contract/music";

/** The browser writes selection only on an explicit action; fetching never selects a version. */
export class MusicSongClient {
  private readonly songs: ReturnType<typeof createSongApi>;
  constructor(base = "/api", transport: typeof fetch = fetch) { this.songs = createSongApi(base, transport); }
  async list(projectId: string) { return (await this.songs.list(projectId)).songs; }
  async versions(songId: string) { return (await this.songs.versions(songId)).versions; }
  select(songId: string, input: { version_id: string; expected_revision: number }) { return this.songs.select(songId, input); }
  finalize(songId: string, input: FinalizeSongVersionInput) { return this.songs.finalize(songId, input); }
  checkLyrics(songId: string, versionId: string, input: CreateLyricsFidelityReport) { return this.songs.checkLyrics(songId, versionId, input); }
  async lyricsReports(songId: string, versionId: string) { return (await this.songs.lyricsReports(songId, versionId)).reports; }
}
