import { z } from "zod";

/**
 * What the song pipeline page shows about the release side of one song (docs/product-spec.md sections 2.2, 2.5, 6, 7.2): who acts next, the per-platform
 * release status, and the 「授权发行」 summary card. Display state only, derived by the Runtime from the release records (metadata/platform-receipts,
 * metadata/distribution-events) and the release manifest the authorization binds to (its sha256); nothing here is a decision.
 */
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const timestamp = z.string().datetime();
const id = z.string().trim().min(1).max(160);

// ---------- Who acts: owner and the stall mark ----------
/** Who has to act for a stage or the next step to move: the user (a page button), the agent (a CLI command) or the system (automatic work). */
export const MusicPipelineOwner = z.enum(["user", "agent", "system"]);
export type MusicPipelineOwner = z.infer<typeof MusicPipelineOwner>;
export const MUSIC_PIPELINE_OWNER_LABELS = Object.freeze({ user: "你", agent: "Agent", system: "系统" } as const);
/** A stage owned by the agent or the system with no progress for this long is marked 「可能停滞」. */
export const MUSIC_PIPELINE_STALL_MINUTES = 15;
export const MUSIC_PIPELINE_STALL_LABEL = "可能停滞";

/**
 * The single next step of a song, whoever owns it. `continue_line` is the line the user pastes to the agent once their own decision is made
 * (「继续发行：<歌名>」 after 确认定稿 and after 授权发行); null while the user is the one to act or nothing is left to do.
 * `stalled` repeats the stall mark of the stage the step belongs to; `since` is when the step started waiting.
 */
export const MusicPipelineNextStep = z.object({
  owner: MusicPipelineOwner, action: z.string().min(1).max(600), command: z.string().max(600).nullable(),
  continue_line: z.string().min(1).max(600).nullable(), stalled: z.boolean(), since: timestamp.nullable(),
}).strict().superRefine((value, ctx) => {
  if (value.owner === "user" && value.continue_line !== null) ctx.addIssue({ code: "custom", path: ["continue_line"], message: "轮到用户时没有交给 Agent 的口令" });
});
export type MusicPipelineNextStep = z.infer<typeof MusicPipelineNextStep>;

// ---------- Per-platform release status ----------
export const MUSIC_PLATFORM_STATE_LABELS = Object.freeze({
  not_started: "尚未开始", prepared: "准备好", ready_for_user: "等你点按钮", submission_unknown: "提交待对账", submitted: "已提交", under_review: "审核中",
  approved: "审核通过", published: "已上线", rejected: "审核未通过", withdrawn: "已撤回", not_listed: "列表里没有这首歌", readback_blocked: "读取受阻",
} as const);
export const MusicPlatformState = z.enum(["not_started", "prepared", "ready_for_user", "submission_unknown", "submitted", "under_review", "approved", "published", "rejected", "withdrawn", "not_listed", "readback_blocked"]);
export type MusicPlatformState = z.infer<typeof MusicPlatformState>;
export const MusicPlatformCode = z.string().regex(/^[a-z][a-z0-9_-]{1,63}$/);
/** The button a headed handoff stopped before (publish_cli `user_action`): the user clicks it on the platform's own page. */
export const MusicPlatformUserAction = z.object({ button: z.string().min(1).max(200), where: z.string().min(1).max(400) }).strict();
export const MusicPipelinePlatformStatus = z.object({
  platform: MusicPlatformCode, name: z.string().min(1).max(80), state: MusicPlatformState, label: z.string().min(1).max(80),
  updated_at: timestamp.nullable(), needs_user: z.boolean(), user_action: MusicPlatformUserAction.nullable(),
  /** Extra context: the platform work id, an older real state hidden behind a newer read-back, "Agent 正在填表". */
  note: z.string().max(400).nullable(), platform_work_id: z.string().max(200).nullable(), source_url: z.string().max(2000).nullable(),
}).strict().superRefine((value, ctx) => {
  if (value.needs_user !== (value.state === "ready_for_user")) ctx.addIssue({ code: "custom", path: ["needs_user"], message: "needs_user 必须等于 state 为 ready_for_user" });
  if ((value.user_action !== null) !== value.needs_user) ctx.addIssue({ code: "custom", path: ["user_action"], message: "user_action 必须且仅在等待用户点按钮时给出" });
});
export type MusicPipelinePlatformStatus = z.infer<typeof MusicPipelinePlatformStatus>;

/** Page-only acknowledgement of an external action, bound to the version and release package the user saw. */
export const ConfirmMusicPlatformInput = z.object({
  version_id: id, release_slug: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,100}$/), manifest_sha256: sha,
  platform: MusicPlatformCode, expected_updated_at: timestamp.nullable(),
  state: z.enum(['submitted', 'under_review', 'approved', 'published', 'rejected', 'withdrawn']),
  platform_work_id: z.string().trim().min(1).max(200),
  source_url: z.string().trim().url().max(2000).refine(value => {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password
      && ![...url.searchParams.keys()].some(key => /token|secret|password|cookie|session|authorization|access_key|signature/i.test(key));
  }, '请填写不含登录凭据的平台或作品链接'),
  note: z.string().trim().min(1).max(300),
}).strict();
export type ConfirmMusicPlatformInput = z.infer<typeof ConfirmMusicPlatformInput>;

// ---------- A delivery made outside ACP, recorded from the platform's own readback (docs/product-spec.md 2.5) ----------
/** The platform has the song: submitted, under review, approved or live. Nothing else can be recorded as a delivery. */
export const SONG_RELEASE_HISTORY_STATES = ["submitted", "under_review", "approved", "published"] as const;
const releaseSource = z.object({ path: z.string().trim().min(1).max(400), sha256: sha }).strict();
/**
 * POST /songs/:song_id/release-history: the agent records that the platforms already have the song the user finalized (a release submitted outside ACP), from
 * readback files under the release folder (path relative to it, sha256 of the bytes). Display only: it is never a release authorization or a permission to submit.
 */
export const RecordSongReleaseHistoryInput = z.object({
  version_id: id,
  platforms: z.array(z.object({
    platform: MusicPlatformCode, state: z.enum(SONG_RELEASE_HISTORY_STATES), observed_at: timestamp,
    platform_work_id: z.string().trim().min(1).max(200).nullable().default(null), source_url: z.string().url().max(2000).nullable().default(null),
  }).strict()).min(1).max(8),
  sources: z.array(releaseSource).min(1).max(16),
  note: z.string().trim().min(1).max(300),
  user_words: z.string().trim().min(1).max(2000),
}).strict();
export type RecordSongReleaseHistoryInput = z.infer<typeof RecordSongReleaseHistoryInput>;
export const SongReleaseHistoryRecord = z.object({
  state: z.enum(["recorded", "already_recorded"]), song_id: id, version_id: id, event_id: z.string().min(1).max(200),
  status: z.enum(["published", "submitted"]), observed_at: timestamp, platforms: z.array(MusicPipelinePlatformStatus), sources: z.array(releaseSource),
}).strict();
export type SongReleaseHistoryRecord = z.infer<typeof SongReleaseHistoryRecord>;

// ---------- The authorization summary card ----------
export const MusicReleaseCardTerms = z.object({
  platform: MusicPlatformCode, name: z.string().min(1).max(80), mode: z.string().max(80).nullable(), mode_label: z.string().max(80).nullable(),
  term: z.string().max(80).nullable(), territories: z.array(z.string().max(80)).max(64), rights: z.array(z.string().max(80)).max(32),
  delivery_platforms: z.array(z.string().max(80)).max(32),
}).strict();
export type MusicReleaseCardTerms = z.infer<typeof MusicReleaseCardTerms>;
export const MusicReleaseCardPreflightPlatform = z.object({
  platform: MusicPlatformCode, name: z.string().min(1).max(80), state: z.enum(["ready", "missing", "in_progress", "unknown"]),
  missing: z.array(z.string().max(1000)).max(50), in_progress: z.array(z.string().max(1000)).max(50),
}).strict();
export const MusicReleaseCard = z.object({
  release_slug: z.string().min(1).max(100), manifest_sha256: sha,
  /** false when the manifest file on disk is no longer the bytes the authorization binds to (or is unreadable): the card then carries no manifest values. */
  manifest_matches: z.boolean(), blocker: z.string().max(600).nullable(),
  title: z.string().max(400).nullable(), artist: z.string().max(400).nullable(),
  /** The release cover: its sha256 from the manifest and, when the song project holds that exact image, the material to show as a thumbnail. */
  cover: z.object({ sha256: sha.nullable(), material_id: id.nullable(), image_url: z.string().max(400).nullable() }).strict(),
  /** Platform codes the package will be submitted to (the preflight's expected platforms, else the manifest's distribution plan). */
  platforms_to_submit: z.array(MusicPlatformCode).max(16),
  terms: z.array(MusicReleaseCardTerms).max(16),
  pronunciation: z.object({ match_rate: z.number().min(0).max(1).nullable(), min: z.number().min(0).max(1), source: z.enum(["local_check", "lyrics_report"]).nullable() }).strict(),
  preflight: z.object({
    release_ready: z.boolean().nullable(), checked_at: timestamp.nullable(), finding_count: z.number().int().nonnegative(),
    platforms: z.array(MusicReleaseCardPreflightPlatform).max(16),
  }).strict(),
  profile: z.object({
    artist_name: z.string().max(400).nullable(), lyricist_real_name: z.string().max(400).nullable(), composer_real_name: z.string().max(400).nullable(),
    territories: z.array(z.string().max(80)).max(64), rights: z.array(z.string().max(80)).max(32),
  }).strict(),
}).strict();
export type MusicReleaseCard = z.infer<typeof MusicReleaseCard>;
