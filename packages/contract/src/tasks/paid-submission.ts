import { z } from "zod";

/**
 * Server-side paid submission gate (docs/acp-cli/P2-paid-gate-design.md, P2-paid-gate-spec.md).
 * A domain groups the targets that share one cap policy; a target is the unit the cap counts.
 */
export const PAID_POLICY_SCHEMA = "paid-submission-policy-v1" as const;
/** `image_generation` is the image workbench: target `image_project:<project_id>`, 12 successful images per work (docs/product-spec.md 4.1, 5.1). */
export const PaidDomain = z.enum(["music_render", "mv_generation", "image_generation", "generic"]);
export type PaidDomain = z.infer<typeof PaidDomain>;
export const PaidMode = z.enum(["off", "audit", "enforce"]);
export type PaidMode = z.infer<typeof PaidMode>;
/** Who vouched for one paid submission. `standing`/`token` come from the CLI; `page` is a consumed page confirmation; `operator` is reserved for humans. */
export const PaidAuthorizationSourceValue = z.enum(["standing", "token", "page", "operator", "retry_of"]);
export type PaidAuthorizationSourceValue = z.infer<typeof PaidAuthorizationSourceValue>;
export const PaidSubmissionSource = z.enum(["authorization", "sop_consent", "grandfathered", "none"]);
export type PaidSubmissionSource = z.infer<typeof PaidSubmissionSource>;
export const PaidDenyReason = z.enum(["authorization_required", "authorization_exhausted", "authorization_mismatch", "cap_exceeded", "failure_safety_stop",
  "pending_unresolved", "sync_run_forbidden", "sop_budget_reservation_missing", "target_mismatch"]);
export type PaidDenyReason = z.infer<typeof PaidDenyReason>;

const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const id = z.string().trim().min(1).max(200);

/**
 * `params.paid_target` of a paid node, frozen with the node. Music renders carry {song_id}; MV shots carry {song_id, shot_id, stage?, attempt?}.
 * The cap target is derived from it: `song:<song_id>` (music), `mv:<song_id>:<shot_id>` for stage `video` (also when the stage is missing: the
 * per-shot cap of 3 video versions) and `mv:<song_id>:<shot_id>:<stage>` for the other stages, so paid keyframe images or upscales never consume
 * the video versions of the shot.
 */
export const PaidTargetStage = z.enum(["video", "keyframe", "upscale", "final"]);
export type PaidTargetStage = z.infer<typeof PaidTargetStage>;
export const PaidTarget = z.object({ song_id: id, shot_id: id.optional(), stage: PaidTargetStage.optional(), attempt: z.number().int().positive().optional() }).strict()
  .refine((target) => target.shot_id !== undefined || target.stage === undefined, { message: "stage needs a shot_id", path: ["stage"] });
export type PaidTarget = z.infer<typeof PaidTarget>;
/** The image workbench cap target: every image of one work counts together, whatever its binding. */
export const IMAGE_TARGET_PREFIX = "image_project:";
export const imagePaidTargetKey = (projectId: string): string => `${IMAGE_TARGET_PREFIX}${projectId}`;
/** A standalone video shot's final-stage submissions (the extra paid step after the user approved a sample): its own target, apart from every sample. */
export const VIDEO_FINAL_TARGET_PREFIX = "video_final:";
export const videoFinalTargetKey = (shotId: string): string => `${VIDEO_FINAL_TARGET_PREFIX}${shotId}`;
export function mvPaidTargetKey(target: { song_id: string; shot_id: string; stage?: PaidTargetStage | undefined }): string {
  return !target.stage || target.stage === "video" ? `mv:${target.song_id}:${target.shot_id}` : `mv:${target.song_id}:${target.shot_id}:${target.stage}`;
}

/** `paid_authorization` of a production plan review: the authorization basis the caller already holds for the paid stages that review releases. */
export const PaidReviewAuthorization = z.discriminatedUnion("source", [
  z.object({ source: z.enum(["standing", "token"]), song_id: id, request_digest: sha256, journal_token: z.string().min(1).max(200).optional(),
    policy: z.object({ mode: z.enum(["automatic", "manual"]), authorization_source: z.string().min(1).max(300), authorization_reference: z.string().min(1).max(1000).optional() }).strict().optional() }).strict(),
  z.object({ source: z.literal("page"), confirmation_id: id }).strict(),
  z.object({ source: z.literal("retry_of"), authorization_id: id }).strict(),
]);
export type PaidReviewAuthorization = z.infer<typeof PaidReviewAuthorization>;

export const PaidCapView = z.object({
  limit: z.number().int().nonnegative().nullable(), used: z.number().int().nonnegative(), in_flight: z.number().int().nonnegative(),
  pending: z.number().int().nonnegative(), failure_streak: z.number().int().nonnegative(), failure_safety_stop: z.number().int().positive(),
  overrides: z.number().int().nonnegative(), reserved: z.number().int().nonnegative(), remaining: z.number().int().nonnegative().nullable(),
}).strict();
export type PaidCapView = z.infer<typeof PaidCapView>;

export const PaidQuoteRequest = z.object({ idempotency_key: id }).strict();
export type PaidQuoteRequest = z.infer<typeof PaidQuoteRequest>;
export const PaidQuote = z.object({
  schema: z.literal("acp-paid-quote-v1"), project_id: z.string(), node_id: z.string(), idempotency_key: z.string(),
  paid: z.boolean(), mode: PaidMode.nullable(), domain: PaidDomain.nullable(), target_key: z.string().nullable(), scope_key: z.string().nullable(),
  expected_submissions: z.number().int().nonnegative(), standing_allowed: z.boolean(), token_allowed: z.boolean(),
  request_digest: sha256, confirm_token: z.string().regex(/^[a-f0-9]{16}$/), cap: PaidCapView.nullable(),
}).strict();
export type PaidQuote = z.infer<typeof PaidQuote>;

export const CreatePaidAuthorizationInput = z.object({
  project_id: id, node_id: id, idempotency_key: id, request_digest: sha256,
  source: z.enum(["standing", "token", "retry_of"]),
  source_ref: z.record(z.string(), z.unknown()).default({}),
}).strict();
export type CreatePaidAuthorizationInput = z.input<typeof CreatePaidAuthorizationInput>;
export const PaidAuthorization = z.object({
  authorization_id: z.string(), project_id: z.string(), idempotency_key: z.string(), domain: PaidDomain, target_key: z.string(), scope_key: z.string(),
  node_id: z.string(), request_digest: sha256, source: PaidAuthorizationSourceValue, source_ref: z.record(z.string(), z.unknown()), max_submissions: z.number().int().min(1).max(16),
  state: z.enum(["active", "revoked"]), consumed: z.number().int().nonnegative(), created_at: z.string(),
}).strict();
export type PaidAuthorization = z.infer<typeof PaidAuthorization>;
export const PaidAuthorizationResult = z.object({
  authorization: PaidAuthorization, reused: z.boolean(), mode: PaidMode, would_deny: PaidDenyReason.nullable(),
}).strict();
export type PaidAuthorizationResult = z.infer<typeof PaidAuthorizationResult>;

export const PaidSubmissionRecord = z.object({
  submission_id: z.string(), node_run_id: z.string().nullable(), project_id: z.string(), domain: PaidDomain, target_key: z.string(),
  authorization_id: z.string().nullable(), source: PaidSubmissionSource, cap_limit: z.number().int().nullable(), cap_used_before: z.number().int().nullable(),
  mode: z.enum(["audit", "enforce"]), decision: z.enum(["allowed", "would_deny"]), deny_reason: PaidDenyReason.nullable(),
  charge_state: z.enum(["counted", "released_no_provider_task"]), outcome: z.enum(["success", "in_flight", "pending", "failed", "unknown", "canceled", "released"]),
  created_at: z.string(),
}).strict();
export type PaidSubmissionRecord = z.infer<typeof PaidSubmissionRecord>;
export const PaidSubmissionListQuery = z.object({ project_id: id, target_key: id.optional() }).strict();
export type PaidSubmissionListQuery = z.infer<typeof PaidSubmissionListQuery>;
export const PaidSubmissionListResponse = z.object({ submissions: z.array(PaidSubmissionRecord) }).strict();
export type PaidSubmissionListResponse = z.infer<typeof PaidSubmissionListResponse>;

export const PaidCapsQuery = PaidSubmissionListQuery;
export type PaidCapsQuery = z.infer<typeof PaidCapsQuery>;
export const PaidCapsEntry = z.object({ target_key: z.string(), domain: PaidDomain, mode: PaidMode, cap: PaidCapView }).strict();
export type PaidCapsEntry = z.infer<typeof PaidCapsEntry>;
export const PaidCapsResponse = z.object({ project_id: z.string(), caps: z.array(PaidCapsEntry) }).strict();
export type PaidCapsResponse = z.infer<typeof PaidCapsResponse>;

export const PaidDomainPolicy = z.object({ mode: PaidMode, standing: z.boolean(), token_allowed: z.boolean(), cap: z.number().int().positive().nullable() }).strict();
export type PaidDomainPolicy = z.infer<typeof PaidDomainPolicy>;
/** The policy file ACP_DATA_DIR/paid-submission-policy.json. Absent file = every domain in `audit`. Only this file switches a mode. */
export const PaidSubmissionPolicy = z.object({
  schema: z.literal(PAID_POLICY_SCHEMA).optional(),
  domains: z.object({ music_render: PaidDomainPolicy.partial().strict().optional(), mv_generation: PaidDomainPolicy.partial().strict().optional(),
    image_generation: PaidDomainPolicy.partial().strict().optional(), generic: PaidDomainPolicy.partial().strict().optional() }).strict().default({}),
  failure_safety_stop: z.number().int().min(1).max(20).default(3),
  enforce_from: z.string().datetime({ offset: true }).nullable().default(null),
}).strict();
export type PaidSubmissionPolicy = z.infer<typeof PaidSubmissionPolicy>;
export const PaidSubmissionPolicyView = z.object({
  schema: z.literal(PAID_POLICY_SCHEMA), source: z.enum(["file", "default"]),
  domains: z.object({ music_render: PaidDomainPolicy, mv_generation: PaidDomainPolicy, image_generation: PaidDomainPolicy, generic: PaidDomainPolicy }).strict(),
  failure_safety_stop: z.number().int().positive(), enforce_from: z.string().nullable(),
}).strict();
export type PaidSubmissionPolicyView = z.infer<typeof PaidSubmissionPolicyView>;

/**
 * Releasing a stuck target (docs/product-spec.md 5.3). `verified_no_charge` is the agent's own statement of the RunningHub task-list check it made (which
 * tasks it looked at and that none was charged); it is required whenever a blocking submission has no definite outcome, and it is kept in the audit.
 */
export const PaidReleaseInput = z.object({
  project_id: id, reason: z.string().trim().min(3).max(500), verified_no_charge: z.string().trim().min(12).max(1000).optional(),
}).strict();
export type PaidReleaseInput = z.infer<typeof PaidReleaseInput>;
export const PaidReleaseCheck = z.object({ name: z.string(), ok: z.boolean(), detail: z.string() }).strict();
export const PaidReleaseResult = z.object({
  project_id: z.string(), target_key: z.string(), release_id: z.string(), blocker: z.enum(["failure_safety_stop", "pending_unresolved"]),
  cleared: z.array(z.object({ submission_id: z.string(), outcome: z.enum(["failed", "canceled", "unknown", "pending", "released"]), definite: z.boolean() }).strict()),
  evidence_recorded: z.boolean(), health: z.object({ ok: z.boolean(), checks: z.array(PaidReleaseCheck) }).strict(), cap: PaidCapView,
}).strict();
export type PaidReleaseResult = z.infer<typeof PaidReleaseResult>;
