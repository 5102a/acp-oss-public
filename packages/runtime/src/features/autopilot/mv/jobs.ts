/**
 * Names of the MV autopilot's steps and jobs (docs/plans/production-autopilot-20261111.md section 8.1). The step ids are the wizard's own (`mv/mv-wizard-model.ts`): the page puts a job
 * under the step it names. Plain constants and pure helpers only; no enums, namespaces or parameter properties.
 */
import { IMAGE_WORK_CAP } from "@acp/contract";
import type { AutopilotJobRow, StepDefinition } from "../types.ts";

export const MV_STEPS: readonly StepDefinition[] = [
  { id: "song", label: "选歌与类型" },
  { id: "window", label: "选段" },
  { id: "cast", label: "人物与场景" },
  { id: "storyboard", label: "分镜" },
  { id: "shots", label: "镜头视频" },
  { id: "samples", label: "确认样片" },
  { id: "review", label: "成片审片" },
  { id: "delivery", label: "交付" },
] as const;
export const MV_SCRIPT_FIRST_STEPS: readonly StepDefinition[] = [
  { id: "song", label: "选歌" }, { id: "window", label: "范围" }, { id: "script", label: "大纲剧本" },
  ...MV_STEPS.slice(2),
];

export const MV_JOB = {
  window: "window.auto",
  singer: "cast.singer",
  director: "cast.director",
  compile: "cast.compile",
  /** The closest of three tries (decision 4); only run when none of the tries compiled cleanly. */
  pick: "cast.pick",
  /** Binds the key frames into the plan and writes plan.json and the prompt files (the one runtime step between the key frames and `mv plan`). */
  planWrite: "cast.plan_write",
  planCheck: "cast.plan_check",
  planPush: "cast.plan_push",
  drafts: "delivery.drafts",
  /** Step 5, shots: wakes the automatic run once the platform's own reworks are applied (`resumeJobKey`). */
  resume: "shots.resume",
} as const;

/**
 * Replan generations (section 8.1, step 4): the first pass of the cast step uses the plain keys above; when the user changes the storyboard on the page, the n-th replan runs the same jobs
 * with the key suffixed `.p<n>`, so every generation counts its own tries and its own rows. `baseKeyOf` takes the suffix off again.
 */
export const genKey = (base: string, gen: number): string => (gen > 0 ? `${base}.p${gen}` : base);
export const baseKeyOf = (jobKey: string): string => jobKey.replace(/\.p\d+$/u, "");
export const genOf = (jobKey: string): number => Number(/\.p(\d+)$/u.exec(jobKey)?.[1] ?? 0);

/** The generation the cast step works in while the user's page edits are pending: the number of storyboards this round has pushed already (a push that passed, or stands waiting for the user). */
export function castGeneration(jobs: readonly AutopilotJobRow[], round: number): number {
  return jobs.filter(job => job.round === round && baseKeyOf(job.job_key) === MV_JOB.planPush && (job.state === "passed" || job.state === "passed_with_issues" || job.state === "waiting_user")).length;
}

/** `cast.keyframe.S03`, and `cast.keyframe.S03.p1` in the first replan */
export const keyframeJobKey = (shotId: string, gen = 0): string => genKey(`cast.keyframe.${shotId}`, gen);
export const keyframeShotOf = (jobKey: string): string | null => /^cast\.keyframe\.(S\d{2})(?:\.p\d+)?$/u.exec(jobKey)?.[1] ?? null;
export const assetImageOf = (jobKey: string): string | null => /^cast\.asset\.(mva_[a-f0-9-]{32,36})\.g[1-9]\d*$/u.exec(jobKey)?.[1] ?? null;

/**
 * The jobs of one shot's rework (step 5). `attempt` is the number of the attempt the rework creates in the shot's ledger (the attempts it holds so far plus one), so the keys of two reworks
 * of the same shot never meet: `shots.rework.S02.a2` asks the OMP for a new prompt, `shots.rework_compile.S02.a2` turns the reply into a checked prompt file, `shots.rework_apply.S02.a2` is
 * `acp mv rework`.
 */
export type ReworkJobKind = "write" | "compile" | "apply";
const REWORK_PREFIX: Record<ReworkJobKind, string> = { write: "shots.rework", compile: "shots.rework_compile", apply: "shots.rework_apply" };
export const reworkJobKey = (kind: ReworkJobKind, shotId: string, attempt: number): string => `${REWORK_PREFIX[kind]}.${shotId}.a${attempt}`;
export function reworkJobOf(jobKey: string): { kind: ReworkJobKind; shot_id: string; attempt: number } | null {
  const match = /^(shots\.rework|shots\.rework_compile|shots\.rework_apply)\.([A-Za-z][A-Za-z0-9_-]{0,31})\.a(\d+)$/u.exec(jobKey);
  if (!match) return null;
  const kind = (Object.keys(REWORK_PREFIX) as ReworkJobKind[]).find(item => REWORK_PREFIX[item] === match[1])!;
  return { kind, shot_id: match[2]!, attempt: Number(match[3]) };
}
/** `shots.resume.c7`: wakes the automatic run once the reworks of cycle 7 are applied (the cycle is the number of attempts all shot ledgers hold, which only grows). */
export const resumeJobKey = (cycle: number): string => `${MV_JOB.resume}.c${cycle}`;
export const isResumeJob = (jobKey: string): boolean => /^shots\.resume\.c\d+$/u.test(jobKey);

/** A rework prompt request is answered in a few sentences; a reply larger than this is refused. The director's limit is much higher. */
export const REWORK_REPLY_MAX_BYTES = 16 * 1024;
export const REWORK_MAX_ATTEMPTS = 3;

/** An image work holds at most this many pictures (the paid gate's hard IMAGE_WORK_CAP); the key frame jobs of a round roll over to the next work after this many (keyframes.ts, keyframeWorkKey). */
export const KEYFRAMES_PER_WORK = IMAGE_WORK_CAP;

/** The director gets 3 tries per round (docs/product-spec.md 11.6); the key frame of one shot gets 3 seeds; the CLI jobs are continued by the driver, so one attempt each. */
export const DIRECTOR_MAX_ATTEMPTS = 3;
export const KEYFRAME_MAX_ATTEMPTS = 3;
/** A parsed draft or a model reply larger than this is refused (docs/plans/production-autopilot-20261111.md section 8.2). */
export const DIRECTOR_REPLY_MAX_BYTES = 512 * 1024;

/** The run directory of an MV production: the folder name the plan fixes (`<song_id>-excerpt-<9x16|16x9>-<yyyymmdd>-<short id>`). */
export function mvRunDirName(songId: string, aspect: "9:16" | "16:9", shortId: string, now: Date = new Date()): string {
  const day = `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, "0")}${String(now.getUTCDate()).padStart(2, "0")}`;
  return `${songId}-excerpt-${aspect === "9:16" ? "9x16" : "16x9"}-${day}-${shortId}`;
}
