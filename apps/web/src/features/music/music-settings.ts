/** A material-audio node in the music mode is a historical YuE2 song or MuLaCover remix. Both routes are deleted (MuLaCover with the other old
 * music routes on 2026-11-07): such a node keeps its parameters and results read-only and nothing edits or runs it. New songs are made in the
 * music workspace. */
export type MusicTask = "generate" | "remix";
export function musicTask(values: Record<string, unknown>): MusicTask {
  if (values.music_task === "generate" || values.music_task === "remix") return values.music_task;
  return values.music_model === "mulacover" ? "remix" : "generate";
}
export function musicSummary(values: Record<string, unknown>): string {
  return musicTask(values) === "remix" ? "历史 MuLaCover 重新编曲 · 只读" : "历史 YuE2 歌曲 · 只读";
}
