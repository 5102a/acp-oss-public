import type { MvAspectView } from "@acp/contract";
import type { RuntimeService } from "../store.ts";
import type { MvPipelineService } from "../features/video/services/mv-pipeline-service.ts";
import { SongService } from "../music/song-service.ts";

/**
 * The started MV aspects the production list shows next to the drama runs. Read-only: it goes through the MV pipeline's own exported reads (`hasTables`,
 * `pipeline`) and one SELECT for the songs that have a run or a storyboard; nothing is written and no MV file is touched. Same song selection as the home board
 * (tasks/work-board-service.ts mvSongIds): songs of active projects, minus debug projects.
 */
export function listStartedMvAspects(runtime: RuntimeService, mv: Pick<MvPipelineService, "hasTables" | "pipeline">): { song: { song_id: string; title: string }; view: MvAspectView }[] {
  if (!mv.hasTables()) return [];
  const store = runtime.getStore(), songs = new SongService(runtime), result: { song: { song_id: string; title: string }; view: MvAspectView }[] = [];
  const rows = store.db.prepare("SELECT s.song_id,s.project_id FROM songs s JOIN projects p ON p.project_id=s.project_id WHERE p.status='active' AND s.song_id IN (SELECT song_id FROM mv_runs UNION SELECT song_id FROM mv_storyboards) ORDER BY s.song_id").all();
  for (const row of rows) {
    if (store.isDebugProject(String(row.project_id))) continue;
    try {
      const song = songs.get(String(row.song_id));
      for (const view of mv.pipeline(song.song_id).aspects) if (view.started) result.push({ song: { song_id: song.song_id, title: song.brief.title }, view });
    } catch { /* one unreadable MV must not hide the others */ }
  }
  return result;
}
