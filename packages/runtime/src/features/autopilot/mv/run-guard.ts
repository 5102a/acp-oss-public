/**
 * The one run per song and aspect (docs/plans/production-autopilot-20261111.md section 8.1: "同一首歌、同一画幅没有未结束的运行，否则报 AUTOPILOT_MV_RUN_EXISTS"). The MV pipeline keeps a single row
 * per (song, aspect) and a new storyboard repoints it, so a production created next to an unfinished run that an agent drives would silently take that run over. This reads the aspect (read
 * only) and answers whether such a run stands in the way. A run that belongs to an autopilot production (finished ones included: an ended production leaves its run folder behind) does not.
 */
import type { MVAspectRatio } from "@acp/contract";
import type { Song } from "@acp/contract";
import { MvPipelineService } from "../../video/services/mv-pipeline-service.ts";
import type { RuntimeService } from "../../../store.ts";
import { samePath } from "./facts-run.ts";

export interface ForeignRun { run_root: string | null; stage: string }

/** The unfinished run of this song and aspect that no autopilot production owns, or null. `ownRoots` are the run folders of the autopilot's productions of the song and aspect. */
export function foreignRunOf(runtime: RuntimeService, song: Song, aspect: MVAspectRatio, ownRoots: ReadonlyArray<string | null>): ForeignRun | null {
  let view;
  try { view = new MvPipelineService(runtime, { automatic: true }).aspectView(song, aspect); } catch { return null; }
  if (!view.started || view.closure) return null;
  const open = view.stages.find(stage => stage.state !== "done" && stage.state !== "skipped");
  if (!open) return null;
  let runRoot: string | null = null;
  try {
    const row = runtime.getStore().db.prepare("SELECT run_root FROM mv_runs WHERE song_id=? AND aspect=?").get(song.song_id, aspect) as { run_root?: string | null } | undefined;
    runRoot = row?.run_root ?? view.storyboard?.run_root ?? null;
  } catch { runRoot = view.storyboard?.run_root ?? null; }
  if (runRoot && ownRoots.some(root => samePath(root, runRoot))) return null;
  return { run_root: runRoot, stage: open.label };
}
