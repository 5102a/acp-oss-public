import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative, isAbsolute } from "node:path";
import { MVSourceLock, MV_SAMPLES_PER_FRAME, PutMvStoryboardInput } from "@acp/contract/video";
import { parseSrt } from "../media/mv-subtitles.ts";
import type { RuntimeService } from "../../../store.ts";

/** Older storyboards did not carry cue times; read only a hash-verified SRT inside the platform's own MV root. */
export function legacyWindowCues(runtime: RuntimeService, board: { song_id: string; version_id: string; run_root: string; window?: { start_frame: number; end_frame: number } }): Array<{ start_frame: number; end_frame: number; text: string }> | undefined {
  try {
    const root = realpathSync(join(dirname(runtime.getMaterialStorageRoot()), "..", "mv"));
    const safeFile = (file: string, limit: number): string => {
      const actual = realpathSync(file), rel = relative(root, actual);
      if (!rel || rel === ".." || rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) || isAbsolute(rel) || statSync(actual).size > limit) throw new Error("MV source outside owned root or too large");
      return actual;
    };
    const lock = MVSourceLock.parse(JSON.parse(readFileSync(safeFile(join(board.run_root, "source-lock.json"), 64 * 1024), "utf8")));
    if (lock.song_id !== board.song_id || lock.version_id !== board.version_id) return undefined;
    const bytes = readFileSync(safeFile(join(board.run_root, "source", "lyrics.srt"), 2 * 1024 * 1024));
    if (createHash("sha256").update(bytes).digest("hex") !== lock.srt.sha256) return undefined;
    const cues = parseSrt(bytes.toString("utf8").replace(/^\uFEFF/, "")).map(cue => ({ start_frame: Math.round(cue.start_sample / MV_SAMPLES_PER_FRAME), end_frame: Math.round(cue.end_sample / MV_SAMPLES_PER_FRAME), text: cue.text }))
      .filter(cue => !board.window || cue.end_frame > board.window.start_frame && cue.start_frame < board.window.end_frame);
    const parsed = PutMvStoryboardInput.shape.lyric_cues.safeParse(cues);
    return parsed.success ? parsed.data : undefined;
  } catch { return undefined; }
}
