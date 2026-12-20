/** Contracts of `acp music-create` (the creative stage of one song) and its two music-eval extensions.
 * File contracts describe what the commands read and write under <run_root>/creative; result contracts describe each command's stdout.
 * Receipts written by the reviewer agents are only checked, never produced, by the CLI. */
import { z } from 'zod';
import { SongRejectReason } from './song-production.ts';

const Sha = z.string().regex(/^[a-f0-9]{64}$/);
const Ref = z.object({ path: z.string().min(1), sha256: Sha });
const NonEmpty = z.string().trim().min(1);

/** The eight review dimensions (same set as .agents/skills/music-production/scripts/creative_preflight.py DIMENSIONS). */
export const MUSIC_CREATE_REVIEW_DIMENSIONS = ['theme', 'title', 'lyric', 'development', 'prosody', 'motif', 'harmony', 'arrangement'] as const;
/** Song key: same pattern as packages/cli/src/music-auto.ts (song.key). */
export const MUSIC_SONG_KEY_PATTERN = /^[a-z0-9][a-z0-9-]{0,23}$/;
export const MUSIC_CREATE_STAGES = ['independent_proposal', 'cross_review', 'final_review', 'approval'] as const;
export const MUSIC_CREATE_KINDS = ['draft', 'final', 'revise'] as const;

// ---- configuration ---------------------------------------------------------------------------------------------------------------
export const MusicCreateDefaults = z.object({
  schema: z.literal('music-create-defaults-v1'),
  omp: z.object({
    timeout_s: z.number().int().min(1), stall_s: z.number().int().min(1), poll_s: z.number().min(0.001),
    max_attempts_per_round: z.number().int().min(1).max(10),
  }),
  review: z.object({ max_rounds_per_kind: z.number().int().min(1).max(10) }),
}).strict();

// ---- files -----------------------------------------------------------------------------------------------------------------------
export const MusicTitleCollisionVerdict = z.enum(['ok', 'caution', 'avoid', 'unknown']);
export const MusicTitleCollisionReport = z.object({
  policy: z.literal('title-collision-v1'),
  popular_threshold_netease_pop: z.number().optional(),
  titles: z.array(z.object({
    title: z.string(), verdict: MusicTitleCollisionVerdict,
    same_title: z.array(z.record(z.string(), z.unknown())).optional(), prefix_popular: z.array(z.record(z.string(), z.unknown())).optional(),
    platforms: z.record(z.string(), z.unknown()).optional(), netease_top_same_title_pop: z.number().optional(),
  }).passthrough()),
}).passthrough();

export const MakeSongDesignRecord = z.object({
  schema: z.literal('make-song-design-v1'), title: NonEmpty, key: z.string().regex(MUSIC_SONG_KEY_PATTERN), slot: z.string().min(1),
  bpm: z.number().int().min(20).max(400), started_at: z.string().min(1),
  design_doc: Ref, structured_design: Ref, design: z.record(z.string(), z.unknown()),
  title_collision_check: Ref.extend({ verdict: MusicTitleCollisionVerdict.optional() }).nullable(),
  /** Frozen at init (new): the creative-direction reference text that enters the brief; legacy records lack it. */
  direction_reference: z.string().min(1).optional(),
  /** Frozen at init (new): the policy file the lanes and the lead model selector come from. */
  policy: Ref.optional(),
}).passthrough();

export const MusicCreatePromptMeta = z.object({
  schema: z.literal('music-create-prompt-meta-v1'), kind: z.enum(MUSIC_CREATE_KINDS), label: z.string(), round: z.number().int().min(1), attempt: z.number().int().min(1),
  agents: z.array(z.string()), note: Ref.nullable(), template: Ref, draft_label: z.string().nullable().optional(), previous_label: z.string().nullable().optional(),
  retry_of: z.string().nullable().optional(), revision: z.number().int().nullable(), prompt_sha256: Sha, created_at: z.string(),
}).passthrough();

export const MusicCreateOmpRunRecord = z.object({
  schema: z.literal('music-create-omp-run-v1').optional(),
  executor: z.literal('local_OMP'), model_selector: z.string(), exit_code: z.number().int().nullable(), elapsed_seconds: z.number(),
  prompt_sha256: Sha, tools_enabled: z.literal(false), media_generation: z.literal(false),
  /** New records only: how the process ended. Legacy run records (written only after a normal exit) lack it. */
  outcome: z.enum(['ok', 'exit_nonzero', 'timeout', 'stall', 'interrupted']).optional(),
  label: z.string().optional(), started_at: z.string().optional(), finished_at: z.string().optional(), signal: z.string().nullable().optional(),
  killed: z.boolean().optional(), process_exited: z.boolean().optional(), recovered: z.boolean().optional(), retry_of: z.string().nullable().optional(),
  validation: z.object({ ok: z.boolean(), code: z.string().optional(), message: z.string().optional() }).optional(),
}).passthrough();

export const MusicCreateOmpModelProof = z.object({
  schema: z.literal('music-create-omp-model-proof-v1').optional(),
  executor: z.literal('local_OMP'), provider: z.string(), observed_model: z.string(), session_id: z.string().nullable(), stop_reason: z.string().nullable(),
  usage: z.unknown(), response_sha256: Sha, source_events_sha256: Sha, tools_enabled: z.literal(false), prompt_sha256: Sha.optional(),
}).passthrough();

const Section = z.object({ id: z.string().min(1), label: z.string().optional(), lines: z.array(z.object({ id: z.string(), text: z.string() }).passthrough()) }).passthrough();
const VoiceChoice = z.object({ voice: z.string().optional(), reason: z.string().optional() }).passthrough();
/** The first-draft lyrics answer of the lead writer. */
export const OmpSongLyricsResponse = z.object({
  schema: z.enum(['omp-song-lyrics-v1', 'host-song-lyrics-v1']).optional(), title: NonEmpty, intent: z.string(), central_conceit: z.string(), voice_choice: VoiceChoice.optional(),
  release_genre: z.string().optional(), sections: z.array(Section), style: z.string(), lyrics_text: z.string(),
  revision: z.object({ before: z.string(), after: z.string(), reason: z.string() }).passthrough().optional(),
}).passthrough();
/** The final (and revised) answer: everything the dossier is built from. */
export const OmpSongFinalResponse = z.object({
  schema: z.enum(['omp-song-final-v1', 'host-song-final-v1']).optional(), title: NonEmpty, intent: z.string(), central_conceit: z.string(), release_genre: z.string(),
  voice_choice: VoiceChoice.optional(), listener_motivation: z.string().optional(), creative_lane: z.string().optional(), direction_rationale: z.string().optional(),
  sections: z.array(Section), style: z.string(), lyrics_text: z.string(),
  revision: z.object({ before: z.string(), after: z.string(), reason: z.string() }).passthrough(),
  design: z.record(z.string(), z.unknown()),
}).passthrough();
export const MusicHostSongFinalResponse = OmpSongFinalResponse.extend({
  schema: z.literal('host-song-final-v1'), kind: z.enum(['sung', 'instrumental']).default('sung'), design_brief: z.record(z.string(), z.unknown()).optional(), planned_duration_seconds: z.number().positive().optional(),
}).strict();

const Evidence = z.object({ pointer: z.string(), quote: z.string() });
const Dimension = z.object({ dimension: z.string(), score: z.number().int().min(1).max(3), reason: z.string(), evidence: z.array(Evidence), residual: z.string().optional() }).passthrough();
const Base = { agent_id: NonEmpty, song: z.string().optional() };
/** One reviewer's receipt, by stage. Written by the reviewer itself; unknown fields are kept. */
export const MusicCreativeReviewerReceipt = z.discriminatedUnion('stage', [
  z.object({ ...Base, stage: z.literal('independent_proposal'), blocking: z.array(z.unknown()).optional(), minor: z.array(z.unknown()).optional() }).passthrough(),
  z.object({ ...Base, stage: z.literal('cross_review'), reviewed_agents: z.array(z.string()).min(1) }).passthrough(),
  z.object({ ...Base, stage: z.literal('final_review'), blocking: z.array(z.unknown()), minor: z.array(z.unknown()).optional(), review: z.array(Dimension),
    /** New (reviewer-brief): the lyrics_sha256 this review was written for. Absent in legacy receipts. */
    reviewed_lyrics_sha256: Sha.optional(), reviewed_generation_sha256: Sha.optional(), round_label: z.string().min(1).optional() }).passthrough(),
  z.object({ ...Base, stage: z.literal('approval'), decision: z.string(), unresolved_objections: z.array(z.unknown()),
    approved_briefs: z.array(z.object({ title: z.string(), brief_sha256: z.string() })), approved_lyrics_sha256: Sha.optional() }).passthrough(),
]);

/** Moved from packages/cli/src/music-creative-consensus.ts (which re-exports it). Fields added since: lyrics_sha256 and final_reviews (P3), then
 * consensus_basis / best_of / unresolved_objections (2026-10-23 rule: after 3 review rounds the best round goes on without both approvals).
 * consensus_basis 'agreed' (the default for receipts written before the field existed): both reviewers approved, every participant has an approval.
 * consensus_basis 'best_of': the third round was still blocked; best_of.json (referenced by sha) names the round, the receipt is bound to its lyrics,
 * carries both original final_reviews and all three rounds' evidence, and records every unresolved objection verbatim (approvals may be missing or disagree).
 * Original scores of 1 remain visible in the best round; missing dimensions, reused evidence or a false ranking are refused. */
export const MusicCreativeConsensusReceipt = z.object({
  schema: z.literal('music-creative-consensus-v1'), status: z.literal('agreed'),
  consensus_basis: z.enum(['agreed', 'best_of']).optional(),
  brief_sha256: Sha,
  participants: z.array(z.object({ agent_id: z.string().trim().min(1), independent_proposal: Ref, cross_review: Ref, approval: Ref.optional() })).min(2),
  lyrics_sha256: Sha.optional(),
  final_reviews: z.array(Ref.extend({ agent_id: z.string().trim().min(1) })).optional(),
  best_of: Ref.extend({ selected_label: NonEmpty, selected_round: z.number().int().min(1), total: z.number().int() }).optional(),
  unresolved_objections: z.array(z.object({ agent_id: NonEmpty, stage: z.enum(['final_review', 'approval']) }).passthrough()).optional(),
}).superRefine((r, ctx) => {
  const issue = (message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, message });
  if ((r.consensus_basis ?? 'agreed') === 'agreed') {
    if (r.participants.some(p => !p.approval)) issue('consensus_basis agreed needs an approval from every participant');
    return;
  }
  if (!r.best_of) issue('consensus_basis best_of needs best_of (path and sha256 of best_of.json)');
  if (!r.lyrics_sha256) issue('consensus_basis best_of needs lyrics_sha256');
  if (!r.final_reviews || r.final_reviews.length < r.participants.length) issue('consensus_basis best_of needs a final_review of every participant');
  if (!r.unresolved_objections) issue('consensus_basis best_of needs unresolved_objections (may be empty only if nothing was left open)');
});

export const MusicRevisionIssues = z.object({
  schema: z.literal('music-revision-issues-v1'),
  source: z.string().optional(), user_notes: z.unknown().optional(), rejected_master_version_id: z.string().nullable().optional(), finish_run_dir: z.string().nullable().optional(),
  model_issues: z.unknown().optional(), gaps: z.array(z.unknown()).optional(), listening: z.unknown().optional(), lyrics: z.unknown().optional(),
}).passthrough();

// The `music-eval auto` input (music-auto-v1, auto.json) went with the old T8 auto route: `auto-input` was retired on 2026-10-24 and the
// old music routes were deleted on 2026-11-07.

// ---- command results -------------------------------------------------------------------------------------------------------------
const Result = <T extends z.ZodRawShape>(schema: string, shape: T) => z.object({ schema: z.literal(schema), ok: z.boolean(), ...shape }).passthrough();
const Warnings = z.array(z.string()).optional();
export const MusicCreateInitResult = Result('music-create-init-result-v1', {
  state: z.enum(['initialized', 'already_initialized', 'updated']), run_root: z.string(), creative: z.string(), slot: z.string(), bpm: z.number(),
  title_collision_check: Ref.extend({ verdict: MusicTitleCollisionVerdict.optional() }).nullable(), warnings: Warnings,
  /** `idea`: started from one sentence (--idea), the writer derives title/theme/style; absent or `design`: started from a design document. */
  mode: z.enum(['idea', 'design']).optional(), key: z.string().optional(),
  idea: z.object({ text: z.string(), title_hint: z.string().nullable(), style_hint: z.string().nullable(), language: z.string() }).passthrough().optional(),
});
export const MusicCreateBriefShaResult = Result('music-create-brief-sha-result-v1', { state: z.literal('computed'), brief_sha256: Sha, title: z.string() });
export const MusicCreatePromptResult = Result('music-create-prompt-result-v1', {
  state: z.enum(['prompt_written', 'round_cap_reached']), label: z.string().nullable(), round: z.number().int().optional(), attempt: z.number().int().optional(),
  prompt: z.string().optional(), meta: z.string().optional(), chars: z.number().int().optional(), next_labels: z.object({ retry: z.string().nullable(), new_round: z.string().nullable() }).optional(),
});
export const MusicCreateOmpResult = Result('music-create-omp-result-v1', {
  state: z.enum(['responded', 'recovered', 'failed', 'in_progress', 'unknown', 'dry_run']), label: z.string(),
  next_label: z.string().nullable().optional(), reason: z.string().optional(), response: z.string().optional(), argv: z.array(z.string()).optional(),
});
export const MusicCreateDossierResult = Result('music-create-dossier-result-v1', {
  state: z.literal('dossier_written'), dossier: z.string(), lyrics: z.string(), style: z.string(), brief_sha256: Sha, lyrics_sha256: Sha, generation_sha256: Sha,
  reviewed: z.boolean(), consensus: z.boolean(), frozen: z.literal(false),
  embedded: z.object({ review: z.boolean(), consensus: z.boolean(), skipped_reason: z.array(z.string()).optional() }),
  title_collision_verdict: MusicTitleCollisionVerdict.nullable().optional(), warnings: Warnings,
});
export const MusicCreateConsensusResult = Result('music-create-consensus-result-v1', {
  state: z.enum(['consensus_written', 'awaiting_independent', 'awaiting_cross', 'awaiting_final_review', 'awaiting_approval']),
  review: z.array(z.tuple([z.string(), z.number().int().nullable()])).optional(), brief_sha256: Sha.optional(), lyrics_sha256: Sha.optional(), receipt: z.string().optional(),
  consensus_basis: z.enum(['agreed', 'best_of']).optional(),
});
export const MusicDimensionsFreezeResult = Result('music-dimensions-freeze-result-v1', {
  state: z.enum(['frozen', 'already_frozen']), dossier: z.string(), unfrozen: z.string(), dimension_entries: z.number().int(), init_result: z.string().nullable(),
});
export const MusicCreateFreezeResult = Result('music-create-freeze-result-v1', {
  state: z.enum(['frozen', 'already_frozen']), dossier: z.string(), unfrozen: z.string(), dimension_entries: z.number().int(),
  // The Runtime registration of this freeze (song created when the creative dir had none; creative freeze posted idempotently).
  project_id: z.string().optional(), song_id: z.string().optional(), song_created: z.boolean().optional(), freeze_id: z.string().optional(),
  freeze_revision: z.number().int().optional(), freeze_sha256: Sha.optional(), consensus_basis: z.enum(['agreed', 'best_of']).optional(),
  unresolved_objections: z.number().int().optional(), receipt: z.string().optional(), receipt_sha256: Sha.optional(),
  next: z.object({ command: z.string().nullable(), why: z.string() }).optional(), warnings: Warnings,
});
export const MusicCreatePreflightResult = Result('music-create-preflight-result-v1', {
  state: z.enum(['passed', 'preflight_failed']), passed: z.boolean(), errors: z.array(z.string()), result_path: z.string(),
});
/** `music-create review-check`: one hand-written reviewer receipt checked against its contract and the CURRENT dossier / lyrics bindings. `stale` = well formed but bound to another lyrics or generation. */
export const MusicCreateReviewCheckResult = Result('music-create-review-check-v1', {
  state: z.enum(['valid', 'invalid', 'stale']), file: z.string(), file_sha256: Sha, stage: z.string().nullable(), agent_id: z.string().nullable(),
  run_root: z.string(), creative_dir: z.string(), revision: z.number().int().nullable(),
  errors: z.array(z.string()), warnings: z.array(z.string()), checks: z.array(z.string()).optional(), scores: z.record(z.string(), z.number()).nullable().optional(),
  blocking: z.number().int().optional(),
  bound_to: z.object({ brief_sha256: Sha, lyrics_sha256: Sha, generation_sha256: Sha, dossier_label: z.string().nullable() }).optional(),
  next: z.object({ command: z.string().nullable(), why: z.string() }).optional(),
});
export const MusicCreateReviseInitResult = Result('music-create-revise-init-result-v1', {
  state: z.enum(['initialized', 'already_initialized']), revision: z.number().int(), creative: z.string(), revises_round: z.number().int().nullable(), issues: z.string(),
  // Native route: the revision answers the user's reject read from the production view.
  run_root: z.string().optional(), song_id: z.string().optional(), project_id: z.string().optional(), production_round: z.number().int().optional(),
  reasons: z.array(z.object({ code: SongRejectReason, label: z.string() })).optional(), note: z.string().nullable().optional(),
  next: z.object({ command: z.string().nullable(), why: z.string() }).optional(),
});
export const MusicCreateAutoInputResult = Result('music-create-auto-input-result-v1', {
  state: z.enum(['written', 'unchanged', 'binding_changed']), auto_input: z.string(), seed: z.number().int(), binding_id: z.string(), revise: z.unknown().nullable(),
});
const NextStep = z.object({ command: z.string().nullable(), why: z.string() });
export const MusicCreateReviewStatus = Result('music-create-review-status-v1', {
  state: z.enum(['foreign', 'needs_draft', 'needs_final', 'needs_revise', 'needs_dossier', 'awaiting_independent', 'awaiting_cross', 'awaiting_final_review', 'awaiting_approval',
    'ready_for_consensus', 'needs_freeze', 'needs_preflight', 'ready_for_auto', 'rendered', 'omp_failed', 'omp_in_progress', 'omp_unknown', 'rework_required', 'best_of_selected']),
  layout: z.enum(['make-song', 'foreign']), run_root: z.string(), creative_dir: z.string(), revision: z.number().int().nullable(),
  next: NextStep.nullable(), warnings: z.array(z.string()), problems: z.array(z.string()),
  next_labels: z.object({ retry: z.string().nullable(), new_round: z.string().nullable() }).optional(), unrecognized_files: z.array(z.string()).optional(),
});
export const MusicTitleCheckResultV2 = z.object({
  schema: z.literal('music-title-check-result-v2'), ok: z.boolean(), title: z.string(), normalized: z.string(), exit_code: z.union([z.literal(0), z.literal(2), z.literal(21)]),
  verdict: MusicTitleCollisionVerdict.nullable(),
  runtime: z.object({ checked: z.boolean(), collisions: z.array(z.string()), error: z.string().optional() }),
  released: z.object({ collisions: z.array(z.string()) }),
  platforms: z.object({ verdict: MusicTitleCollisionVerdict, same_title: z.number().int(), report: z.string().nullable(), report_sha256: Sha.optional() }),
}).passthrough();
