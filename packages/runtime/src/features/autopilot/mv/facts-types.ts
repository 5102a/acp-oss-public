/**
 * What the MV planner is given besides the common facts (`Facts<MvKindFacts>`): everything read from the song, the singer library, the run directory and the MV pipeline. Types only; collecting
 * them is `facts.ts` (read only), deciding is `planner.ts` (a pure function of these).
 */
import type { MvAspectView, MvDirectorFacts, MvStoryboardShotEdit } from "@acp/contract";
import type { MvPreparation } from "@acp/contract/autopilot";

/** The automatic execution's marker of this storyboard (`AutomaticMvProgress`), or null when none belongs to it. */
export type MvMarkerState = "queued" | "running" | "waiting_user" | "agent" | "blocked" | "done" | "delivered";
export interface MvMarkerFact { state: MvMarkerState; message: string; updated_at: string }

export interface MvSingerFact {
  subject_id: string;
  name: string;
  /** Image confirmed and character card complete (SingerService.ready). */
  ready: boolean;
  /** What is still missing, in the library's own words (empty when ready). */
  missing: string[];
}

export interface MvStoryboardFact {
  preparation?: Pick<NonNullable<MvDirectorFacts["preparation"]>, "production_id" | "outline_version_id" | "assets_digest">;
  cast_confirmed?: boolean;
  storyboard_id: string;
  plan_digest: string;
  confirmed: boolean;
  /** When the user confirmed it (null before). */
  confirmed_at: string | null;
  /** The user changed shots on the page and nobody has replanned yet. */
  edits_pending: boolean;
  /** What the user changed (only while the edits are pending): the work order of the replan. Absent in a bare fake; the planner then asks the agent. */
  edits?: MvStoryboardEditsFact | null;
  created_at: string;
}

/** The user's pending per-shot changes of the pushed storyboard (MvStoryboardEdits, as far as the replan needs them). */
export interface MvStoryboardEditsFact {
  edits_id: string;
  /** The record changes when the user edits again; with the id it tells one work order from the next. */
  updated_at: string;
  shots: MvStoryboardShotEdit[];
  note: string | null;
}

/** One shot that `mv auto` stopped at because it needs another take (shotNextAction: agent_rework), with what a new prompt is written from. */
export interface MvReworkShotFact {
  shot_id: string;
  /** The attempt the rework creates in the shot's ledger: the attempts it holds so far plus one. */
  attempt: number;
  after_version: number;
  /** review:fail, syncnet:fail, review:unavailable, or the reasons the user ticked when rejecting the shot. */
  reasons: string[];
  performance: "sing" | "act" | "speak";
  /** The lyric lines the shot claims, and its goal as the page shows it. */
  lyrics: string[];
  goal: string;
  /** The generation length (delivered frames plus both margins): the H3 prompt is checked against it. */
  length_frames: number;
  /** A lip-sync shot driven by the song mix: its H3 prompt carries the sung lines. */
  sing: boolean;
  has_person?: boolean;
  /** The prompt of the shot's latest attempt (the frozen one, or the one the previous rework wrote), cut to a few thousand characters. */
  prompt: string;
  /** The versions so far and how they were judged. */
  versions: Array<{ version: number; syncnet: string; verdict: string | null; final_fail_checks: number | null }>;
  /** Why the failed attempts of the shot's current budget failed, newest last. */
  failures: string[];
  /** Set when the user rejected this shot on the page: their reasons (labels) and note decide how it is redone. */
  user_reject: { reasons: string[]; note: string | null } | null;
}
export interface MvReworkFacts {
  /** The number of attempts all shot ledgers hold: only ever grows, so it names one round of reworks. */
  cycle: number;
  shots: MvReworkShotFact[];
}

export interface MvStageFact {
  key: string;
  state: "pending" | "running" | "waiting_user" | "done" | "skipped" | "blocked";
  owner: "user" | "agent" | "system";
  detail: string;
}

export interface MvKindFacts {
  preparation?: MvPreparation | null;
  song: { found: boolean; title: string; finalized_version_id: string | null };
  run: {
    root: string | null;
    /** The CLI has written mv-state.json (doctor and source-lock ran). */
    started: boolean;
    window_ready: boolean;
    /** plan/current.json exists: a plan was frozen. */
    plan_frozen: boolean;
    /** The run was ended with `mv close` (the user's words are in the closure). */
    closed: boolean;
    /** From source-lock.json and mv-project.json. */
    version_id: string | null;
    project_id: string | null;
  };
  singers: MvSingerFact[];
  /** The storyboard that belongs to this production's run directory (null before the plan is pushed). */
  storyboard: MvStoryboardFact | null;
  marker: MvMarkerFact | null;
  stages: MvStageFact[];
  /** The platform drafts of the aspect: saved / wanted (null before there is a delivery). */
  drafts: { saved: number; total: number } | null;
  /** The pipeline view of the aspect, for the CI rows of the run's own jobs; null when the song has no MV tables yet. */
  aspect_view: MvAspectView | null;
  /** What the director is given (null while the window is not chosen, or once the storyboard stands on the page and nobody has changed it). */
  director: MvDirectorFacts | null;
  /**
   * How often each lyric line is sung in the whole song (`mvOutlineLineCounts` over the run's `source/lyrics.srt`, keyed by `mvOutlineLineKey`), read with the director's facts: the outline
   * prompt's chorus hint `repeats`. Kept out of the facts so the outline's source digest does not change; absent (an older or bare fake) means the window's own counts.
   */
  song_line_counts?: Record<string, number> | null;
  /** The shots the automatic run stopped at for a rework (null unless the run stands at its agent stop). */
  rework?: MvReworkFacts | null;
  /** The text of the mv-storyboard-director Skill (with direction.md and handoff.md), or null with the reason. */
  skill: { text: string | null; error: string | null };
  /** The page that shows this MV's run (the production's wizard). */
  href: string;
  /** The page that lists the singer library. */
  singer_href: string;
}
