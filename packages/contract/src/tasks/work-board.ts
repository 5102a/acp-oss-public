import { z } from 'zod';
import { PipelineJob, PipelineJobCounts, PipelineStageJobs, pipelineStageJobsIssue } from '../pipeline/ci.ts';

/**
 * GET /workbench/board (docs/product-spec.md 7.1 and 7.2): the home page of the platform in one read.
 * `decisions` is what only the user can do (waiting longest first), `running` is the work queue (stalled records last), `works` is the works wall.
 * Read only and display only: a card carries a link (`href`), never a decision, and no decision is ever made from the board (docs/product-spec.md 6.2).
 * Each source is read on its own: when one fails its `sources[]` entry says so and only that part is missing; the rest of the board is still there.
 */
export const WORK_BOARD_SCHEMA = 'acp-work-board-v1' as const;
const id = z.string().min(1).max(300);
const at = z.string().datetime();

export const WORK_BOARD_SOURCES = ['songs', 'releases', 'mv', 'singers', 'assets', 'license', 'videos', 'images', 'plans', 'tasks'] as const;
export const WorkBoardSourceName = z.enum(WORK_BOARD_SOURCES);
export type WorkBoardSourceName = z.infer<typeof WorkBoardSourceName>;
export const WorkBoardSource = z.object({ source: WorkBoardSourceName, ok: z.boolean(), error: z.string().optional() }).strict();
export type WorkBoardSource = z.infer<typeof WorkBoardSource>;

export const WORK_BOARD_DECISION_KINDS = ['listen_finalize', 'release_steps', 'authorize_release', 'confirm_storyboard', 'confirm_sample', 'confirm_mv', 'select_clips',
  'platform_submit', 'pick_singer', 'pick_asset', 'confirm_license', 'approve_video_sample', 'review_plan', 'task_paused'] as const;
export const WorkBoardDecisionKind = z.enum(WORK_BOARD_DECISION_KINDS);
export type WorkBoardDecisionKind = z.infer<typeof WorkBoardDecisionKind>;

const Aspect = z.enum(['9:16', '16:9']);
/** "已用 n/上限 · 累计 X 币" and the estimate (docs/product-spec.md 5.2). `cap` is null where the work has no cap (a standalone video); a number the Runtime does not know is null, never 0. */
export const WorkBoardUsage = z.object({
  used: z.number().int().nonnegative(), cap: z.number().int().positive().nullable(), coins_total: z.number().nonnegative().nullable(), estimate_coins: z.number().nonnegative().nullable(),
}).strict();
export type WorkBoardUsage = z.infer<typeof WorkBoardUsage>;
const Fact = z.object({ label: z.string(), value: z.string() }).strict();

export const WorkBoardDecision = z.object({
  /** Stable while the question stays the same (`<kind>:<subject id>:<digest>`): a page can use it as its key and to tell a new question from a re-read. */
  key: z.string().min(1).max(400),
  kind: WorkBoardDecisionKind,
  /** The song, work or singer the question is about. */
  title: z.string(),
  /** One sentence: what the user is asked to decide. */
  ask: z.string(),
  project_id: z.string().nullable(),
  subject: z.object({ type: z.enum(['song', 'mv', 'singer', 'asset', 'video', 'plan', 'task', 'license']), id, aspect: Aspect.optional() }).strict(),
  cover_material_id: z.string().nullable(),
  /** When the wait began; "waited N minutes" is now minus this. */
  since: at,
  facts: z.array(Fact),
  usage: WorkBoardUsage.nullable(),
  /** In-app link to the page where the user decides. */
  href: z.string(),
}).strict();
export type WorkBoardDecision = z.infer<typeof WorkBoardDecision>;

export const WorkBoardStripState = z.enum(['done', 'running', 'waiting_user', 'blocked', 'pending', 'skipped']);
export const WorkBoardRunning = z.object({
  key: z.string().min(1).max(400),
  /** `release` is a song whose current step is the release (package, authorization, platforms); `task` is a task that belongs to no song, MV, image or video above. */
  kind: z.enum(['song', 'mv', 'release', 'video', 'image', 'task']),
  title: z.string(),
  cover_material_id: z.string().nullable(),
  stage: z.object({ id: z.string(), label: z.string(), state: z.string() }).strict(),
  strip: z.array(z.object({ id: z.string(), label: z.string(), state: WorkBoardStripState, stalled: z.boolean(), detail: z.string().optional(),
    jobs: z.array(PipelineJob).max(80).optional(), counts: PipelineJobCounts.optional() }).strict().superRefine((stage, ctx) => {
      if (stage.jobs !== undefined || stage.counts !== undefined) {
        const result = PipelineStageJobs.safeParse({ jobs: stage.jobs, counts: stage.counts });
        if (!result.success) for (const issue of result.error.issues) ctx.addIssue({ ...issue });
        const issue = pipelineStageJobsIssue(stage.state, stage.jobs);
        if (issue) ctx.addIssue({ code: 'custom', path: ['state'], message: issue });
      }
    })),
  owner: z.enum(['agent', 'system', 'user']),
  last_progress_at: at.nullable(),
  /** 15 minutes without progress, decided by the Runtime (the page does not compute it again). */
  stalled: z.boolean(),
  stalled_minutes: z.number().int().nonnegative().nullable(),
  /** The user's decision is recorded and the agent has not picked it up yet ("等 Agent 接手"). */
  handoff: z.boolean(),
  /** A line to paste to the agent to continue, when there is one. */
  continue_line: z.string().nullable(),
  usage: WorkBoardUsage.nullable(),
  platforms: z.array(z.object({ platform: z.string(), name: z.string(), state: z.string(), label: z.string(), needs_user: z.boolean() }).strict()).optional(),
  href: z.string(),
}).strict();
export type WorkBoardRunning = z.infer<typeof WorkBoardRunning>;

export const WorkBoardWork = z.object({
  key: z.string().min(1).max(400),
  type: z.enum(['song', 'mv', 'image', 'video']),
  title: z.string(),
  cover_material_id: z.string().nullable(),
  /** decide = waits for you; run = the agent is on it; stall = 可能停滞; done = finished; fail = blocked or the latest attempt failed; idle = nothing waits for you, nothing runs, nothing is finished. */
  state: z.enum(['decide', 'run', 'stall', 'done', 'fail', 'idle']),
  /** A short Chinese status line. */
  status: z.string(),
  updated_at: at,
  usage: WorkBoardUsage.nullable(),
  href: z.string(),
}).strict();
export type WorkBoardWork = z.infer<typeof WorkBoardWork>;

export const WorkBoard = z.object({
  schema: z.literal(WORK_BOARD_SCHEMA),
  generated_at: at,
  sources: z.array(WorkBoardSource),
  /** `works` is how many works exist; the `works` list is capped at 100 (newest first). */
  /** running counts recent active work only; stalled, blocked and handoff records remain in the queue for its collapsed section. */
  counts: z.object({ decide: z.number().int().nonnegative(), running: z.number().int().nonnegative(), stalled: z.number().int().nonnegative(), works: z.number().int().nonnegative() }).strict(),
  decisions: z.array(WorkBoardDecision),
  running: z.array(WorkBoardRunning),
  works: z.array(WorkBoardWork),
}).strict();
export type WorkBoard = z.infer<typeof WorkBoard>;
