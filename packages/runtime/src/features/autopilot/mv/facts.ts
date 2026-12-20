/**
 * Collects the MV planner's facts (docs/plans/production-autopilot-20261111.md section 8): the song, the singer library, the run directory and the MV pipeline view. Read only: nothing here writes
 * a row, a file or a job. The planner (planner.ts) is a pure function of what this returns.
 */
import type { MvAspectView, MVAspectRatio } from "@acp/contract";
import type { MvBrief, MvPreparation } from "@acp/contract/autopilot";
import type { MvDirectorSinger } from "@acp/contract";
import { loadSkillInstructions } from "../../../agent/skill-instructions.ts";
import { SingerService } from "../../../assets/singer-service.ts";
import { SubjectService } from "../../../assets/subject-service.ts";
import { resolveStyleSnapshots, type AutopilotStyleSource } from "../styles.ts";
import { SongService } from "../../../music/song-service.ts";
import type { RuntimeService } from "../../../store.ts";
import { MvPipelineService } from "../../video/services/mv-pipeline-service.ts";
import type { AutopilotJobRow, AutopilotProductionRow } from "../types.ts";
import { castGeneration, genKey, MV_JOB } from "./jobs.ts";
import { buildDirectorFacts, readRunFiles, samePath, type DirectorFactsRead } from "./facts-run.ts";
import { readReworkFacts } from "./facts-rework.ts";
import { outlineAssetMap } from "./outline-confirm.ts";
import type { MvKindFacts, MvMarkerFact, MvSingerFact, MvStageFact } from "./facts-types.ts";

export const MV_PAGE_PATH = "/productions";
export const SINGER_PAGE_PATH = "/singers";
const aspectTag = (aspect: MVAspectRatio): string => aspect === "9:16" ? "9x16" : "16x9";
export const mvPageHref = (songId: string, aspect: MVAspectRatio): string => `${MV_PAGE_PATH}?mv=${encodeURIComponent(songId)}:${aspectTag(aspect)}`;

/**
 * Does the planner still need the director's facts (the sung runs are measured with ffmpeg, so only while a director try can still be issued)? `gen` is the replan generation the cast step
 * works in (0 for the first pass): each generation draws its own draft.
 */
export function needsDirectorFacts(jobs: readonly AutopilotJobRow[], round: number, gen = 0): boolean {
  const mine = jobs.filter(job => job.round === round);
  if (mine.some(job => job.job_key === genKey(MV_JOB.pick, gen) || job.job_key === genKey(MV_JOB.planWrite, gen))) return false;
  if (mine.some(job => job.job_key === genKey(MV_JOB.compile, gen) && (job.state === "passed" || job.state === "passed_with_issues"))) return false;
  return true;
}

export interface MvFactsPorts {
  runtime: RuntimeService;
  preparation?: (id: string) => MvPreparation | null;
  /** Replaces the ffmpeg measurement of the sung runs (tests). */
  measure?: (vocalFile: string) => Promise<Array<{ start_frame: number; end_frame: number }>>;
  /** The style preset library (`AutopilotKindContext.styles`). */
  styles?: AutopilotStyleSource;
}

function singersOf(runtime: RuntimeService): { facts: MvSingerFact[]; ready: Map<string, MvDirectorSinger> } {
  const store = runtime.getStore(), facts: MvSingerFact[] = [], ready = new Map<string, MvDirectorSinger>();
  try {
    const service = new SingerService(store, new SubjectService(store));
    if (!service.hasTables()) return { facts, ready };
    for (const view of service.list()) {
      const card = view.state === "ready" ? view.card : null;
      facts.push({ subject_id: view.subject_id, name: view.name, ready: card !== null, missing: card ? [] : view.missing.length ? view.missing : [`状态 ${view.state}`] });
      if (!card) continue;
      const voice = card.voice ?? view.voice;
      ready.set(view.subject_id, { subject_id: view.subject_id, name: view.name.slice(0, 200), voice_tags: (voice?.style_tags ?? []).slice(0, 12).map(tag => tag.slice(0, 60)),
        card_summary: [card.outfit_hair, card.age_temperament, card.reusable_prompt].filter(Boolean).join("；").slice(0, 2000), card_version: card.version,
        portrait: { material_id: card.front_portrait_material_id, sha256: card.front_portrait_sha256 }, references: card.references.slice(0, 16).map(ref => ({ material_id: ref.material_id, sha256: ref.sha256, role: ref.role })) });
    }
  } catch { /* an unreadable library reads as no singer: the planner waits at the singer library */ }
  return { facts, ready };
}

/** The style presets of the brief in the words of the library (the Runtime's own style source, `AutopilotKindContext.styles`); without a source, the names the user saw. */
function stylesOf(brief: MvBrief, source: AutopilotStyleSource | undefined): Array<{ id: string; name: string; prompt_lines: string[] }> {
  return resolveStyleSnapshots(source, brief.styles).map(style => ({ id: style.id, name: style.name.slice(0, 80), prompt_lines: [style.text.slice(0, 300)] }));
}

function skillOf(runtime: RuntimeService): MvKindFacts["skill"] {
  try {
    const skill = runtime.getStore().getSkill("mv-storyboard-director");
    if (!skill) return { text: null, error: "没有找到导演 Skill（mv-storyboard-director）" };
    if (!skill.enabled) return { text: null, error: "导演 Skill（mv-storyboard-director）已停用，在技能页启用后会自动继续" };
    return { text: loadSkillInstructions(skill, undefined, {}).text, error: null };
  } catch (error) { return { text: null, error: `导演 Skill 读不到：${error instanceof Error ? error.message : String(error)}` }; }
}

function viewOf(runtime: RuntimeService, songId: string, aspect: MVAspectRatio): MvAspectView | null {
  try {
    const song = new SongService(runtime).get(songId);
    return new MvPipelineService(runtime, { automatic: true }).aspectView(song, aspect);
  } catch { return null; }
}

function markerOf(runtime: RuntimeService, songId: string, aspect: MVAspectRatio, board: { storyboard_id: string; plan_digest: string }): MvMarkerFact | null {
  try {
    const row = runtime.getStore().db.prepare("SELECT progress_json FROM mv_runs WHERE song_id=? AND aspect=?").get(songId, aspect) as { progress_json?: string } | undefined;
    const marker = row?.progress_json ? (JSON.parse(row.progress_json) as { automatic?: { storyboard_id?: string; plan_digest?: string; state?: MvMarkerFact["state"]; message?: string; updated_at?: string } }).automatic : undefined;
    if (!marker || marker.storyboard_id !== board.storyboard_id || marker.plan_digest !== board.plan_digest || !marker.state) return null;
    return { state: marker.state, message: marker.message ?? "", updated_at: marker.updated_at ?? "" };
  } catch { return null; }
}

/** What the director is given for this production (read only): the run's files, the singers it may pick among, the style lines and the notes. */
export async function directorFactsOf(ports: MvFactsPorts, production: AutopilotProductionRow): Promise<DirectorFactsRead> {
  const brief = production.brief as MvBrief, aspect = (production.aspect ?? brief.aspect) as MVAspectRatio;
  if (!production.run_root) return { facts: null, error: "这个制作还没有运行目录" };
  const singer = brief.flow_version === "script_first" ? { mode: "scene_only" as const } : brief.singer, mode = singer.mode;
  let pool: MvDirectorSinger[] = [];
  if (mode !== "scene_only") {
    const { ready } = singersOf(ports.runtime);
    pool = mode === "fixed" ? [ready.get(singer.subject_id)].filter((item): item is MvDirectorSinger => Boolean(item)) : [...ready.values()];
  }
  const songBrief = new SongService(ports.runtime).get(brief.song_id).brief;
  const built = await buildDirectorFacts({ runRoot: production.run_root, aspect, type: brief.flow_version === "script_first" ? "story" : brief.type, singerMode: mode, singers: pool, styles: stylesOf(brief, ports.styles), notes: brief.notes, songBrief: { style: songBrief.style, theme: songBrief.theme }, ...(ports.measure ? { measure: ports.measure } : {}) });
  const prep = brief.flow_version === "script_first" ? ports.preparation?.(production.production_id) : null;
  if (built.facts && prep?.confirmed && prep.assets_confirmed && prep.outline && prep.outline_version_id && prep.assets_digest) {
    built.facts.preparation = { production_id: production.production_id, outline_version_id: prep.outline_version_id, assets_digest: prep.assets_digest, ...(brief.flow_version === "script_first" ? { preflight_policy: brief.preflight_policy, lip_sync_ratio: brief.lip_sync_ratio } : {}), outline: prep.outline,
      ...(prep.outline.structure ? { outline_assets: outlineAssetMap(prep.outline, prep.assets ?? []) } : {}),
      assets: (prep.assets ?? []).map(asset => {
        const version = asset.versions.find(version => version.asset_version_id === asset.current_version_id)!;
        return { asset_id: asset.asset_id, asset_version_id: version.asset_version_id, kind: asset.kind, description: version.description, material_id: version.material_id, sha256: version.sha256 };
      }) };
  }
  return built;
}

/** The portrait (confirmed front image) of a ready singer, or null. */
export function singerPortrait(runtime: RuntimeService, subjectId: string): { material_id: string; sha256: string } | null {
  return singersOf(runtime).ready.get(subjectId)?.portrait ?? null;
}

export function createMvFactsCollector(ports: MvFactsPorts): (production: AutopilotProductionRow, jobs: readonly AutopilotJobRow[]) => Promise<MvKindFacts> {
  const { runtime } = ports;
  return async (production, jobs) => {
    const brief = production.brief as MvBrief, songId = production.song_id ?? brief.song_id, aspect = (production.aspect ?? brief.aspect) as MVAspectRatio;
    let song: MvKindFacts["song"] = { found: false, title: "", finalized_version_id: null };
    try { const row = new SongService(runtime).get(songId); song = { found: true, title: row.brief.title, finalized_version_id: row.finalized_version_id ?? null }; } catch { /* gone */ }
    const files = readRunFiles(production.run_root), view = song.found ? viewOf(runtime, songId, aspect) : null;
    const singers = brief.flow_version !== "script_first" && brief.singer.mode !== "scene_only" ? singersOf(runtime).facts : [];
    const own = view?.storyboard && samePath(view.storyboard.run_root, production.run_root) ? view.storyboard : null;
    const pendingEdits = own?.edits?.status === "pending" ? own.edits : null;
    const storyboard = own ? { ...(own.preparation ? { preparation: own.preparation } : {}), storyboard_id: own.storyboard_id, plan_digest: own.plan_digest, cast_confirmed: Boolean(own.cast_confirmation || own.confirmation), confirmed: own.confirmation !== null, confirmed_at: own.confirmation?.created_at ?? null,
      edits_pending: pendingEdits !== null, created_at: own.created_at,
      edits: pendingEdits ? { edits_id: pendingEdits.edits_id, updated_at: pendingEdits.updated_at, note: pendingEdits.note,
        shots: pendingEdits.shots } : null } : null;
    const stages: MvStageFact[] = own && view ? view.stages.map(stage => ({ key: stage.key, state: stage.state, owner: stage.owner, detail: stage.detail })) : [];
    const draftsStage = own ? view?.stages.find(stage => stage.key === "platform_drafts") : null;
    let director: MvKindFacts["director"] = null, skill: MvKindFacts["skill"] = { text: null, error: null }, lineCounts: MvKindFacts["song_line_counts"] = null;
    // The director is needed before the storyboard stands on the page, and again when the user changed it there (the replan draws a new draft).
    const gen = pendingEdits ? castGeneration(jobs, production.round) : 0;
    if (files.window_ready && production.run_root && (brief.flow_version === "script_first" || (!own || pendingEdits) && needsDirectorFacts(jobs, production.round, gen))) {
      const built = await directorFactsOf(ports, production);
      director = built.facts; lineCounts = built.line_counts ?? null;
      skill = built.facts ? skillOf(runtime) : { text: null, error: built.error };
    }
    const marker = own ? markerOf(runtime, songId, aspect, own) : null;
    // The shots the automatic run stopped at for a rework (its agent stop), and the Skill the new prompts are written under.
    const rework = storyboard?.confirmed && marker?.state === "agent" ? readReworkFacts(production.run_root) : null;
    if (rework?.shots.length && !skill.text) skill = skillOf(runtime);
    return {
      song, preparation: ports.preparation?.(production.production_id) ?? null,
      run: { root: production.run_root, started: files.started, window_ready: files.window_ready, plan_frozen: files.plan_frozen, closed: files.started && Boolean(own && view?.closure), version_id: files.version_id, project_id: files.project_id },
      singers, storyboard, marker, stages,
      drafts: draftsStage?.progress ? { saved: draftsStage.progress.done, total: draftsStage.progress.total } : null,
      aspect_view: own ? view : null, director, song_line_counts: lineCounts, skill, rework,
      href: mvPageHref(songId, aspect), singer_href: SINGER_PAGE_PATH,
    };
  };
}
