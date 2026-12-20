import { z } from 'zod';
import { WorkflowIOSchema } from '../schemas/graph.ts';
import { GraphJob } from '../tasks/graph-job.ts';
import { SongMaterialIdentity } from '../music/song.ts';
import { CatalogLogicalWorkflowId } from '../workflows/capability-routing.ts';
import { WorkbenchTaskDetail } from '../tasks/workbench-tasks.ts';
import { H3MotionSopRun } from './h3-motion-sop.ts';
import { CliErrorProtocolFields, CliNextProtocolFields, CliProtocolFields } from '../system/cli-result.ts';
import { PipelineJob, PipelineJobCounts, PipelineStageJobs, pipelineStageJobsIssue } from '../pipeline/ci.ts';
import { ExecutionTarget, bindingTargetIssues } from '../workflows/inline-binding.ts';

const id = z.string().trim().min(1).max(160), hash = z.string().regex(/^[a-f0-9]{64}$/);
const cloudWorkflowId = z.string().regex(/^\d{12,25}$/);
const geometryPort = z.object({ node_id: id, class_type: id, field: id }).strict();
/** A standalone video shot is generated once, at about 1MP (768 px short side). The user looks at that `sample`; once approved it IS the `final` (adopted as is, no second generation). */
export const VideoStage = z.enum(['sample', 'final']);
export type VideoStage = z.infer<typeof VideoStage>;
const videoSize = z.object({ width: z.number().int().positive(), height: z.number().int().positive() }).strict();
/** How a sample is generated: from a fixed first-frame image, or from the prompt alone (no reference image of any kind). */
export const VideoInputMode = z.enum(['first_frame', 'text', 'reference_video']);
export type VideoInputMode = z.infer<typeof VideoInputMode>;
/**
 * A fixed cloud video route. Without `input_mode` it is the original first-frame route, so existing configuration keeps its definition SHA.
 * A text route has no source or duration port: its duration is the graph's own frame count, and the Runtime refuses any other combination.
 * Qualification evidence of an earlier successful inference is null when none exists; qualification is then the owned graph's SHA, IO and node check.
 */
export const VideoExecutionBinding = z.object({
  binding_id: id, title: id, region: ExecutionTarget,
  /** The saved workflow, or the inline carrier, on the binding's site; absent for a local binding (it runs on this machine's ComfyUI, see bindingTargetIssues). */
  cloud_workflow_id: cloudWorkflowId.optional(), revision: z.number().int().positive(),
  doc: z.record(z.string(), z.unknown()), io_schema: WorkflowIOSchema,
  input_mode: VideoInputMode.optional(),
  family: z.literal('registered_public').optional(),
  /** `inline`: the platform submits `saved_api_graph` compiled for the binding's site, `cloud_workflow_id` being only the carrier workflow; absent: the saved graph on the site runs as before. Inside the definition digest. */
  submit_mode: z.literal('inline').optional(),
  prompt_mode: z.enum(['direct', 'captioner', 'auto_reference']).optional(),
  /** Catalog metadata only: excluded from the definition digest, so adding it keeps the original digest and qualification. */
  logical_workflow_id: CatalogLogicalWorkflowId.optional(),
  /** Bindings of the same model, site and input mode this one replaces (an inline binding cloned from the saved workflow). Configuration, outside the definition digest: while this
   * binding is ready the catalog reports the replaced ones as not ready (one ready binding per site and mode); when it is not ready they come back. */
  supersedes: z.array(id).max(20).optional(),
  prompt_port: id.optional(), source_port: id.optional(), reference_video_port: id.optional(), duration_port: id.optional(), width_port: id.optional(), height_port: id.optional(), size_port: id.optional(), steps_port: id, seed_port: id,
  geometry: z.union([
    z.object({ width: geometryPort, height: geometryPort, stride: z.number().int().min(1).max(128) }).strict(),
    z.object({ kind: z.enum(['resolution_selector', 'aspect_scale']), size: geometryPort, stride: z.number().int().min(1).max(128) }).strict(),
  ]),
  saved_api_graph: z.record(z.string(), z.object({ class_type: z.string(), inputs: z.record(z.string(), z.unknown()), _meta: z.unknown().optional() }).strict()),
  definition_sha256: hash,
  qualification: z.object({ external_task_id: id.nullable(), provider_prompt_sha256: hash, output_sha256: hash.nullable(), observed_at: z.string().datetime(),
    /** Inline bindings: the compile plan of the qualifying run; a different plan today (compile rules or the site's node catalog changed) needs a new qualifying run. */
    compile_plan_sha256: hash.optional() }).strict()
    .refine(q => (q.external_task_id === null) === (q.output_sha256 === null), '历史推理任务与产物SHA必须同时存在或同时为空'),
}).strict();
export type VideoExecutionBinding = z.infer<typeof VideoExecutionBinding>;
export const VideoBindingConfig = z.object({ schema: z.literal('acp-video-bindings-v1'), bindings: VideoExecutionBinding.superRefine(bindingTargetIssues).array() }).strict();
/** `fixed_sample` is what a text route's workflow fixes (duration from its frame count, sample size from its own aspect); null for a first-frame route. */
export const VideoBindingCatalog = z.object({ bindings: z.array(z.object({ binding_id: id, title: id, region: ExecutionTarget,
  input_mode: VideoInputMode.default('first_frame'), ready: z.boolean(), reason: z.string(), stage: z.literal('sample'), evidence_task_id: id.nullable(), evidence_at: z.string(),
  prompt_mode: z.enum(['direct', 'captioner', 'auto_reference']).default('direct'),
  fixed_sample: z.object({ duration_seconds: z.number().positive(), frames: z.number().int().positive(), width: z.number().int().positive(), height: z.number().int().positive() }).strict().nullable().default(null),
}).strict()) }).strict();
export type VideoBindingCatalog = z.infer<typeof VideoBindingCatalog>;
export const CreateVideoWorkspaceInput = z.object({ name: z.string().trim().min(1).max(160), idempotency_key: id }).strict();
export type CreateVideoWorkspaceInput = z.infer<typeof CreateVideoWorkspaceInput>;
/** `input_mode` defaults to the original first-frame semantics; a first-frame request needs `source`, a text request must not carry one (checked by the Runtime). */
export const PrepareVideoCandidateInput = z.object({ idempotency_key: id, binding_id: id, shot_id: id, shot_title: id, input_mode: VideoInputMode.default('first_frame'),
  paid_target: z.object({ song_id: id, shot_id: id.regex(/^(9x16|16x9)\.[A-Za-z0-9_-]+$/), stage: z.literal('video') }).strict().optional(),
  prompt: z.string().trim().max(12000).default(''), prompt_format: z.enum(['standard', 'natural_language']).default('standard'),
  source: SongMaterialIdentity.optional(), reference_video: SongMaterialIdentity.optional(), duration_seconds: z.number().finite().min(2).max(15), steps: z.number().int().min(1).max(100).default(25),
  seed: z.number().int().min(0).max(2 ** 32 - 1), instance_type: z.enum(['default', 'plus']).default('plus'),
  /** How the caller picked this site (international first, cn fallback); only recorded on the candidate. */
  site_reason: z.string().trim().min(1).max(500).optional(),
}).strict();
export type PrepareVideoCandidateInput = z.input<typeof PrepareVideoCandidateInput>;
/**
 * A reference-video (motion) route whose prompt port is H3's own prompt field has no auto-describe node: the agent writes the prompt (the h3-prompt-writing six-part Ref2VA
 * template); the platform never writes it and never asks a model to. The same words are used by the Runtime refusal and the CLI.
 */
export const MOTION_PROMPT_REQUIRED = '动作迁移路线没有自动描述参考视频的节点，提示词必须由智能体自己写，平台不会代写，也不会调用模型生成';
export const MOTION_PROMPT_FIX = '按 h3-prompt-writing 的六段模板（Ref2VA：subject_definitions、summary、retention_analysis、detailed_description、overall_soundscape、non_diegetic_music）'
  + '写出提示词：<Picture 1> 是源图片，<Video 1> 是参考视频，<Audio 1> 是参考视频自带原音；先用 acp h3 check-prompt 校验（prompt_format 用 standard，reference_counts 与 acp video-workspace bindings 所示一致），'
  + '通过后放进请求的 prompt；没有生成，也没有扣费。';
export const VideoCandidateParameters = PrepareVideoCandidateInput.pick({ duration_seconds: true, steps: true, seed: true, prompt_format: true, instance_type: true }).extend({
  steps: PrepareVideoCandidateInput.shape.steps.removeDefault(), prompt_format: PrepareVideoCandidateInput.shape.prompt_format.removeDefault(),
  /** `local` for a run on this machine's ComfyUI (it has no RunningHub instance tier). */
  instance_type: z.enum(['default', 'plus', 'local']), width: z.number().int().positive(), height: z.number().int().positive(),
}).strict();
export const PreparedVideoCandidate = z.object({ project_id: id, node_id: id, shot_id: id, graph_revision: z.number().int().nonnegative(),
  binding_id: id, region: ExecutionTarget, stage: VideoStage, width: z.number().int().positive(), height: z.number().int().positive(),
  site_reason: z.string().nullable().default(null), generation_submitted: z.literal(false) }).strict();
export type PreparedVideoCandidate = z.infer<typeof PreparedVideoCandidate>;
export const SelectVideoCandidateInput = z.object({ shot_id: id, material_id: id, expected_revision: z.number().int().nonnegative() }).strict();
export type SelectVideoCandidateInput = z.infer<typeof SelectVideoCandidateInput>;
export const VideoWorkspaceSummary = z.object({ project_id: id, name: z.string(), candidate_count: z.number().int().nonnegative(), shot_count: z.number().int().nonnegative(), updated_at: z.string() }).strict();
export const VideoWorkspaceList = z.object({ workspaces: VideoWorkspaceSummary.array() }).strict();
export type VideoWorkspaceList = z.infer<typeof VideoWorkspaceList>;
/** The approval of one sample (the web page button, protected by the web-only credential): the only thing that allows a final-stage submission of that shot. */
export const VideoSampleApproval = z.object({
  approval_id: id, project_id: id, shot_id: id, job_id: id, node_run_id: id, sample_material_id: id, sample_sha256: hash,
  /** The size of the final: the same ~1MP size as the sample (the approved sample is adopted as the final). */
  final_size: videoSize, note: z.string().nullable(), created_at: z.string(),
}).strict();
export type VideoSampleApproval = z.infer<typeof VideoSampleApproval>;
export const ApproveVideoSampleInput = z.object({ note: z.string().trim().min(1).max(1000).optional() }).strict();
export type ApproveVideoSampleInput = z.infer<typeof ApproveVideoSampleInput>;
/** Confirming the final of a shot: names the user's approval of one sample; the Runtime verifies it and adopts that sample's video as the final. Nothing is generated or paid. */
export const PrepareVideoFinalInput = z.object({ idempotency_key: id, approval_id: id }).strict();
export type PrepareVideoFinalInput = z.infer<typeof PrepareVideoFinalInput>;
/** The result of adopting an approved sample as the shot's final (the sample is ~1MP already): the same video, no node, no job, no extra coins. Idempotent per approval. */
export const AdoptedVideoFinal = z.object({
  project_id: id, shot_id: id, approval_id: id, stage: z.literal('final'), adopted: z.literal(true),
  sample: z.object({ node_run_id: id, material_id: id, sha256: hash }).strict(),
  width: z.number().int().positive(), height: z.number().int().positive(),
  generation_submitted: z.literal(false), extra_coins: z.literal(0), graph_revision: z.number().int().nonnegative(), note: z.string(),
}).strict();
export type AdoptedVideoFinal = z.infer<typeof AdoptedVideoFinal>;
/** Sample versus final of one shot, for the page and for agents deciding the next step. */
export const VideoShotStages = z.object({
  shot_id: id, shot_title: id, sample_count: z.number().int().nonnegative(), final_count: z.number().int().nonnegative(),
  approved_sample: z.object({ approval_id: id, node_run_id: id, material_id: id }).strict().nullable(),
  final: z.object({ material_id: id, node_run_id: id, width: z.number().int().positive(), height: z.number().int().positive() }).strict().nullable(),
  final_in_flight: z.boolean(),
  /** What making the final of this shot costs: 0 coins for a ~1MP sample (the approved sample is adopted as the final, nothing is generated again); `expected_coins` null only for an older
   *  ~0.5MP sample that cannot be adopted. Null when the shot has no sample with known parameters yet, and once the shot has its final. Optional so an older Runtime still parses. */
  final_estimate: z.object({ expected_coins: z.number().nonnegative().nullable(), basis: z.literal('estimate'), note: z.string() }).strict().nullable().default(null),
}).strict();
export type VideoShotStages = z.infer<typeof VideoShotStages>;
/** "已用 n · 累计 X 币" of a standalone video work: samples and finals made so far (a standalone video has no cap), and what they cost (null = unknown). */
export const VideoWorkUsage = z.object({ samples: z.number().int().nonnegative(), finals: z.number().int().nonnegative(), coins_total: z.number().nonnegative().nullable() }).strict();
export type VideoWorkUsage = z.infer<typeof VideoWorkUsage>;
export const VideoPipelineStage = z.object({ id, label: z.string(), state: z.enum(['done', 'running', 'waiting_user', 'blocked', 'pending', 'skipped']),
  detail: z.string(), jobs: z.array(PipelineJob).max(80), counts: PipelineJobCounts,
}).strict().superRefine((stage, ctx) => {
  const result = PipelineStageJobs.safeParse({ jobs: stage.jobs, counts: stage.counts });
  if (!result.success) for (const issue of result.error.issues) ctx.addIssue({ ...issue });
  const issue = pipelineStageJobsIssue(stage.state, stage.jobs);
  if (issue) ctx.addIssue({ code: 'custom', path: ['state'], message: issue });
});
export type VideoPipelineStage = z.infer<typeof VideoPipelineStage>;
export const VideoWorkspaceView = z.object({ project_id: id, name: z.string(), graph_revision: z.number().int().nonnegative(),
  selected_shots: z.record(z.string(), SongMaterialIdentity),
  candidates: z.array(z.object({ material_id: id, sha256: hash, node_id: id, node_run_id: id, shot_id: id, shot_title: id,
    prompt: z.string(), original_prompt: z.string().optional(), prompt_enhancement_id: id.optional(), binding_id: id, region: ExecutionTarget,
    /** `sample` (~1MP) or `final` (the approved sample adopted as is, or an older ~0.7MP final); `approval_id` names that approval for a final. */
    stage: VideoStage.default('sample'), approval_id: id.nullable().default(null), site_reason: z.string().nullable().default(null),
    /** From the run's frozen gate receipt; null for older unknown modes or four-reference motion (whose exact roles are in the motion view/manifest). */
    input_mode: VideoInputMode.nullable().default(null),
    prompt_mode: z.enum(['direct', 'captioner', 'auto_reference']).default('direct'),
    /** The run's actual first frame; null when the route has no first frame. Motion keeps every reference in its frozen manifest. */
    source: SongMaterialIdentity.nullable(), reference_video: SongMaterialIdentity.nullable().default(null), parameters: VideoCandidateParameters.nullable().default(null),
    outputs: z.record(z.string(), SongMaterialIdentity.extend({ mime_type: z.string() })), created_at: z.string() }).strict()),
  /** `input_mode` is null for older unknown modes or multi-reference motion, whose exact inputs remain in its motion view. */
  prepared: z.array(z.object({ node_id: id, shot_id: id, shot_title: id, prompt: z.string(), original_prompt: z.string().optional(), prompt_enhancement_id: id.optional(), binding_id: id, input_mode: VideoInputMode.nullable().default(null),
    prompt_mode: z.enum(['direct', 'captioner', 'auto_reference']).default('direct'),
    stage: VideoStage.default('sample'), submitted: z.boolean() }).strict()),
  sample_approvals: VideoSampleApproval.array().default([]),
  shots: VideoShotStages.array().default([]),
  usage: VideoWorkUsage.nullable().default(null),
  jobs: GraphJob.array(),
  /** Read-only CI projection over frozen gate, provider, output and human-approval records. Older Runtime versions omit it. */
  pipeline: VideoPipelineStage.array().optional(),
}).strict();
export type VideoWorkspaceView = z.infer<typeof VideoWorkspaceView>;

export const RunVideoWorkspaceInput = PrepareVideoCandidateInput.omit({ idempotency_key: true, site_reason: true }).extend({
  binding_id: id.optional(), input_mode: VideoInputMode.optional(), shot_id: id.optional(), shot_title: id.optional(),
  seed: PrepareVideoCandidateInput.shape.seed.optional(), duration_seconds: PrepareVideoCandidateInput.shape.duration_seconds.optional(),
  prompt_format: PrepareVideoCandidateInput.shape.prompt_format.removeDefault().default('natural_language'),
  name: CreateVideoWorkspaceInput.shape.name.optional(), region: ExecutionTarget.optional(),
}).strict();
export type RunVideoWorkspaceInput = z.infer<typeof RunVideoWorkspaceInput>;
export const VideoWorkspaceRunResult = z.object({
  task_id: z.string().uuid(), project_id: id.nullable(), job_id: id.nullable(),
  stage: z.enum(['create', 'prepare', 'submit', 'generate', 'result']),
  state: z.enum(['succeeded', 'failed', 'in_progress', 'unknown', 'awaiting_confirmation', 'blocked_by_paid_gate', 'retry_later']),
  generation_input: PrepareVideoCandidateInput.omit({ idempotency_key: true }),
  candidate: VideoWorkspaceView.shape.candidates.element.nullable(), output_url: z.string().url().nullable(),
  paid_gate: z.literal('would_deny').optional(),
  /** The site the work actually ran on and why (international first, cn fallback); null before a site was chosen. */
  site: z.object({ region: ExecutionTarget, binding_id: id, reason: z.string() }).strict().nullable().default(null),
  error: z.object({ code: z.string(), message: z.string(), fix: z.string(), ...CliErrorProtocolFields }).strict().nullable(),
  next: z.object({ command: z.string().nullable(), detail: z.string(), actor: z.enum(['user', 'agent', 'system']), ...CliNextProtocolFields }).strict(),
  receipt_path: z.string(), exit_code: z.number().int(), ...CliProtocolFields,
}).strict();
export type VideoWorkspaceRunResult = z.infer<typeof VideoWorkspaceRunResult>;

/** Preparing a replacement freezes only this failed shot; submission remains the existing paid GraphJob operation. */
export const PrepareVideoRetryInput = z.object({ job_id: id, idempotency_key: id, expected_revision: z.number().int().nonnegative() }).strict();
export type PrepareVideoRetryInput = z.infer<typeof PrepareVideoRetryInput>;
export const VideoWorkspaceAttempts = z.object({ project_id: id, attempts: z.array(z.object({
  job_id: id, node_id: id, graph_revision: z.number().int().nonnegative(), shot_id: id, shot_title: id,
  generation_input: PrepareVideoCandidateInput.omit({ idempotency_key: true }).nullable(),
  binding_revision: z.number().int().positive().nullable(), binding_definition_sha256: hash.nullable(), provider_prompt_sha256: hash.nullable(),
  retry_of_job_id: id.nullable(), task: WorkbenchTaskDetail,
  retry: z.object({ allowed: z.boolean(), reason: z.string(), generation_submitted: z.literal(false) }).strict(),
}).strict()) }).strict();
export type VideoWorkspaceAttempts = z.infer<typeof VideoWorkspaceAttempts>;

export const VideoMotionReferenceKind = z.enum(['rgb', 'depth', 'skeleton']);
/** Links an already qualified managed run; it never constructs a new renderer or submits generation. */
export const PrepareVideoMotionInput = z.object({ idempotency_key: id, expected_revision: z.number().int().nonnegative(), shot_id: id, shot_title: id,
  reference_kind: VideoMotionReferenceKind, run_id: id, run_revision: z.number().int().nonnegative(), input_config_sha256: hash }).strict();
export type PrepareVideoMotionInput = z.infer<typeof PrepareVideoMotionInput>;
export const VideoMotionWorkspace = z.object({ project_id: id, graph_revision: z.number().int().nonnegative(), generation_submitted: z.literal(false),
  routes: z.array(z.object({ reference_kind: VideoMotionReferenceKind, input_roles: z.array(z.string()), first_frame: z.enum(['required', 'forbidden']),
    original_audio: z.literal('preserve_source'), can_link_qualified_run: z.boolean(), generation_ready: z.literal(false), reason: z.string() }).strict()),
  links: z.array(z.object({ node_id: id, shot_id: id, shot_title: id, reference_kind: z.literal('rgb'), run_id: id, linked_run_revision: z.number().int().nonnegative(),
    input_config_sha256: hash, binding_id: id, binding_sha256: hash,
    sources: z.array(z.object({ role: id, path: z.string(), sha256: hash }).strict()),
    current_run: H3MotionSopRun.nullable(), references_verified: z.boolean(), reason: z.string(),
  }).strict()),
}).strict();
export type VideoMotionWorkspace = z.infer<typeof VideoMotionWorkspace>;

/** Fixed short depth sample; new cloud objects must be independently registered and read back before installation. */
export const DepthMotionBinding = z.object({ binding_id: id, title: id, region: z.enum(['cn', 'international']), cloud_workflow_id: cloudWorkflowId,
  revision: z.number().int().positive(), reference_kind: z.literal('depth'), doc: z.record(z.string(), z.unknown()), io_schema: WorkflowIOSchema,
  saved_api_graph: VideoExecutionBinding.shape.saved_api_graph, definition_sha256: hash, qualification: VideoExecutionBinding.shape.qualification,
  ports: z.object({ background: id, character_card: id, reference_video: id, original_audio: id, prompt: id, seed: id }).strict(),
  sample: z.object({ width: z.number().int().positive(), height: z.number().int().positive(), frames: z.number().int().min(48).max(240), fps: z.literal(24), steps: z.number().int().min(1).max(100) }).strict(),
}).strict();
export type DepthMotionBinding = z.infer<typeof DepthMotionBinding>;
export const DepthMotionBindingConfig = z.object({ schema: z.literal('acp-depth-motion-bindings-v1'), bindings: DepthMotionBinding.array() }).strict();
export const PrepareDepthMotionInput = z.object({ idempotency_key: id, binding_id: id, shot_id: id, shot_title: id, reference_kind: z.literal('depth'),
  background: SongMaterialIdentity, character_card: SongMaterialIdentity, reference_video: SongMaterialIdentity, original_audio: SongMaterialIdentity,
  prompt: z.string().trim().min(1).max(12000), prompt_format: z.enum(['standard', 'natural_language']).default('standard'),
  seed: z.number().int().min(0).max(2 ** 32 - 1), instance_type: z.enum(['default', 'plus']).default('plus'), expected_revision: z.number().int().nonnegative(),
}).strict();
export type PrepareDepthMotionInput = z.input<typeof PrepareDepthMotionInput>;
export const PreparedDepthMotion = z.object({ project_id: id, node_id: id, shot_id: id, graph_revision: z.number().int().nonnegative(), binding_id: id,
  reference_kind: z.literal('depth'), stage: z.literal('sample'), generation_submitted: z.literal(false), sample: DepthMotionBinding.shape.sample }).strict();
export type PreparedDepthMotion = z.infer<typeof PreparedDepthMotion>;
export const DepthMotionBindings = z.object({ bindings: z.array(z.object({ binding_id: id, title: id, region: z.enum(['cn', 'international']), cloud_workflow_id: id,
  revision: z.number().int().positive(), provider_prompt_sha256: hash, sample: DepthMotionBinding.shape.sample, ready: z.boolean(), reason: z.string(), historical_task_id: id.nullable() }).strict()) }).strict();
export type DepthMotionBindings = z.infer<typeof DepthMotionBindings>;
export const DepthMotionWorkspace = z.object({ project_id: id, graph_revision: z.number().int().nonnegative(), candidates: z.array(z.object({
  node_id: id, shot_id: id, shot_title: id, binding_id: id, binding_revision: z.number().int().positive(), provider_prompt_sha256: hash,
  input: PrepareDepthMotionInput, sample: DepthMotionBinding.shape.sample,
  jobs: GraphJob.array(),
}).strict()) }).strict();
export type DepthMotionWorkspace = z.infer<typeof DepthMotionWorkspace>;
export const DepthMotionStageGate = z.object({ schema: z.literal('acp-depth-motion-gate-v1'), stage: z.literal('sample'), reference_kind: z.literal('depth'),
  binding_id: id, binding_revision: z.number().int().positive(), definition_sha256: hash, provider_prompt_sha256: hash,
  region: z.enum(['cn', 'international']), cloud_workflow_id: id, sample: DepthMotionBinding.shape.sample, input: PrepareDepthMotionInput,
  input_ports: DepthMotionBinding.shape.ports, source_sha256: hash, configuration_sha256: hash,
  resources: z.array(z.object({ node_id: id, class_type: id, field: id, value: z.string().min(1), schema_sha256: hash }).strict()).min(4),
  authenticated_human_approval: z.literal(false), final_authorized: z.literal(false),
}).strict();
export type DepthMotionStageGate = z.infer<typeof DepthMotionStageGate>;

export { WORKBENCH_CAPABILITY_IDS, WorkbenchCapabilityId, WorkbenchCapability, WorkbenchCapabilities } from './workbench-capabilities.ts';
