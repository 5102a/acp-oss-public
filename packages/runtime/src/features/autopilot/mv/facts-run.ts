/**
 * Read-only reading of an MV run directory for the autopilot (docs/plans/production-autopilot-20261111.md section 8.2): which files exist, and the director's facts built from
 * `source-lock.json`, `window/selection.json`, `source/lyrics.srt` and the measured vocal envelope. Nothing here writes; the measured envelope is kept in memory only (the CLI's own
 * cache `window/vocal-segments.json` is written by `mv plan`, whose copy this must not pre-empt).
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { MV_FPS, MV_SAMPLES_PER_FRAME, MVSourceLock, MVWindowSelection, MvDirectorFacts, MV_DIRECTOR_MAX_SHOTS, MV_DIRECTOR_FULL_MAX_SHOTS, MV_SHOT_LIMITS, mvOutlineLineCounts, type MvDirectorSinger } from "@acp/contract";
import { parseSrt } from "../../video/media/mv-subtitles.ts";
import { measureVocalEnvelope, vocalSegmentsInFrames } from "../../video/media/mv-window.ts";

export interface RunFiles {
  started: boolean;
  window_ready: boolean;
  plan_frozen: boolean;
  version_id: string | null;
  project_id: string | null;
}

const readJson = (file: string): unknown => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } };

/** Which of the run's files exist and what they pin (version and project). A missing directory is "not started". */
export function readRunFiles(runRoot: string | null): RunFiles {
  const none: RunFiles = { started: false, window_ready: false, plan_frozen: false, version_id: null, project_id: null };
  if (!runRoot || !existsSync(runRoot)) return none;
  const lock = MVSourceLock.safeParse(readJson(join(runRoot, "source-lock.json")));
  const project = readJson(join(runRoot, "mv-project.json")) as { project_id?: unknown } | null;
  return {
    started: existsSync(join(runRoot, "mv-state.json")),
    window_ready: MVWindowSelection.safeParse(readJson(join(runRoot, "window", "selection.json"))).success,
    plan_frozen: existsSync(join(runRoot, "plan", "current.json")),
    version_id: lock.success ? lock.data.version_id : null,
    project_id: typeof project?.project_id === "string" ? project.project_id : null,
  };
}

/** Same path, whatever the separators or the case of the drive letter (Windows). */
export const samePath = (a: string | null | undefined, b: string | null | undefined): boolean => Boolean(a && b) && resolve(a!).toLowerCase() === resolve(b!).toLowerCase();

type Frames = Array<{ start_frame: number; end_frame: number }>;
const vocalCache = new Map<string, Promise<Frames>>();
/** The sung runs of the vocal stem in frames; measured once per vocal stem and kept in memory. */
export async function measuredVocal(runRoot: string, vocalSha: string, measure: (file: string) => Promise<Frames> = async file => vocalSegmentsInFrames(await measureVocalEnvelope(file))): Promise<Frames> {
  const key = `${resolve(runRoot).toLowerCase()}|${vocalSha}`, hit = vocalCache.get(key);
  if (hit) return hit;
  const cached = readJson(join(runRoot, "window", "vocal-segments.json")) as { vocal_sha256?: string; segments?: Frames } | null;
  const pending = cached?.vocal_sha256 === vocalSha && Array.isArray(cached.segments)
    ? Promise.resolve(cached.segments) : measure(join(runRoot, "source", "vocal.wav"));
  vocalCache.set(key, pending);
  try { return await pending; }
  catch (error) { vocalCache.delete(key); throw error; }
}

export interface DirectorInputs {
  runRoot: string;
  aspect: "9:16" | "16:9";
  type: "story" | "singing";
  singerMode: "auto" | "fixed" | "scene_only";
  singers: MvDirectorSinger[];
  styles: Array<{ id: string; name: string; prompt_lines: string[] }>;
  notes: string;
  songBrief?: { style: string; theme: string };
  measure?: (file: string) => Promise<Frames>;
}

/**
 * What `buildDirectorFacts` reads from a run directory. `line_counts` is how often each lyric line is sung in the whole song (`mvOutlineLineCounts` over every SRT cue), the outline prompt's
 * chorus hint; it stays beside the facts and never goes into `window.lyric_lines`, so the outline's source digest (outline.ts) does not change.
 */
export interface DirectorFactsRead { facts: MvDirectorFacts | null; error: string | null; line_counts?: Record<string, number> }

/** `MvDirectorFacts` of a run whose window is chosen, or null (with the reason) when a file the director needs is missing or does not parse. */
export async function buildDirectorFacts(input: DirectorInputs): Promise<DirectorFactsRead> {
  const { runRoot } = input;
  const lock = MVSourceLock.safeParse(readJson(join(runRoot, "source-lock.json"))), selection = MVWindowSelection.safeParse(readJson(join(runRoot, "window", "selection.json")));
  if (!lock.success) return { facts: null, error: "运行目录里的 source-lock.json 读不到或不合规" };
  if (!selection.success) return { facts: null, error: "运行目录里的 window/selection.json 读不到或不合规" };
  const srtFile = join(runRoot, "source", "lyrics.srt");
  if (!existsSync(srtFile)) return { facts: null, error: "运行目录里没有 source/lyrics.srt" };
  const { start_frame, end_frame } = selection.data.selected, sec = (frame: number): number => Math.round((frame / MV_FPS) * 1000) / 1000;
  const cues = parseSrt(readFileSync(srtFile, "utf8")).map(cue => ({ srt_index: cue.index, start_frame: Math.round(cue.start_sample / MV_SAMPLES_PER_FRAME), end_frame: Math.round(cue.end_sample / MV_SAMPLES_PER_FRAME), text: cue.text }));
  const inside = cues.filter(cue => cue.end_frame > start_frame && cue.start_frame < end_frame);
  const sung = await measuredVocal(runRoot, lock.data.vocal.sha256, input.measure);
  const songFrames = Math.ceil(lock.data.master.samples / MV_SAMPLES_PER_FRAME);
  const envelope: Array<{ start_frame: number; end_frame: number; start_sec: number; end_sec: number; kind: "sung" | "instrumental" }> = [];
  let cursor = 0;
  for (const run of [...sung].sort((a, b) => a.start_frame - b.start_frame)) {
    if (run.start_frame > cursor) envelope.push({ start_frame: cursor, end_frame: run.start_frame, start_sec: sec(cursor), end_sec: sec(run.start_frame), kind: "instrumental" });
    envelope.push({ start_frame: run.start_frame, end_frame: run.end_frame, start_sec: sec(run.start_frame), end_sec: sec(run.end_frame), kind: "sung" });
    cursor = Math.max(cursor, run.end_frame);
  }
  if (cursor < songFrames) envelope.push({ start_frame: cursor, end_frame: songFrames, start_sec: sec(cursor), end_sec: sec(songFrames), kind: "instrumental" });
  const parsed = MvDirectorFacts.safeParse({
    schema: "mv-director-facts-v1",
    song: { song_id: lock.data.song_id, version_id: lock.data.version_id, title: lock.data.title, bpm: null, duration_sec: songFrames / MV_FPS, ...input.songBrief },
    source: { master: lock.data.master, vocal: lock.data.vocal, instrumental: lock.data.instrumental, srt: lock.data.srt },
    window: { start_frame, end_frame, start_sec: sec(start_frame), end_sec: sec(end_frame), scope: selection.data.scope,
      lyric_lines: inside.map(cue => ({ ...cue, start_sec: sec(cue.start_frame), end_sec: sec(cue.end_frame), text: cue.text.slice(0, 200) })) },
    vocal_envelope: envelope, aspect: input.aspect, type: input.type, singer_mode: input.singerMode, singers: input.singers.slice(0, 12), styles: input.styles.slice(0, 4),
    notes: input.notes.slice(0, 1000), limits: { max_shots: selection.data.scope === "full" ? MV_DIRECTOR_FULL_MAX_SHOTS : MV_DIRECTOR_MAX_SHOTS, min_shot_sec: MV_SHOT_LIMITS.min_shot_sec, max_shot_sec: MV_SHOT_LIMITS.max_shot_sec },
  });
  return parsed.success ? { facts: parsed.data, error: null, line_counts: mvOutlineLineCounts(cues.map(cue => ({ text: cue.text.slice(0, 200) }))) } : { facts: null, error: `导演事实不合规：${parsed.error.issues.slice(0, 3).map(issue => `${issue.path.join(".")}: ${issue.message}`).join("；")}` };
}
