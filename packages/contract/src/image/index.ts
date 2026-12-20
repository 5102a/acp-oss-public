export { KREA_REQUIRED_LORAS, assertKreaRequiredLoras } from './krea-loras.ts';
import { z } from 'zod';
import { WorkflowIOSchema } from '../schemas/graph.ts';
import { GraphJob } from '../tasks/graph-job.ts';
import { CatalogLogicalWorkflowId } from '../workflows/capability-routing.ts';
import { SongMaterialIdentity } from '../music/song.ts';
import { ImageEditCropSize } from '../schemas/image-edit.ts';
import { CliErrorProtocolFields, CliNextProtocolFields, CliProtocolFields } from '../system/cli-result.ts';
import { ExecutionTarget, bindingTargetIssues } from '../workflows/inline-binding.ts';
const id = z.string().min(1).max(200), hash = z.string().regex(/^[a-f0-9]{64}$/);

/** docs/product-spec.md 4.1: an image is never generated before the user has chosen one of these three frames. */
export const IMAGE_ASPECT_VALUES = ['9:16', '16:9', '1:1'] as const;
export const IMAGE_ASPECT_MESSAGE = '生成图片前必须先问用户画幅（9:16 / 16:9 / 1:1）';
export const ImageAspect = z.enum(IMAGE_ASPECT_VALUES, { error: () => ({ message: IMAGE_ASPECT_MESSAGE }) });
export type ImageAspect = z.infer<typeof ImageAspect>;
/** docs/product-spec.md 4.1 and 5.1: at most 12 successful images per work; a hard limit, independent of the paid gate's audit/enforce mode. */
export const IMAGE_WORK_CAP = 12;
export const IMAGE_WORK_CAP_FIX = '本作品已成功生成 12 张：从已有图片中挑选，或新建作品';
const imageSize = z.object({ width: z.number().int().min(64).max(8192), height: z.number().int().min(64).max(8192) }).strict();
export type ImageSize = z.infer<typeof imageSize>;
/**
 * How a binding takes its output frame: the workflow ports that carry the width and height, and the exact size used for each aspect it supports.
 * A binding without `size_ports` only produces its `native_aspect` (default 1:1 for generation; an edit binding follows its source image), and the
 * Runtime refuses every other aspect with a message that names what the binding can do.
 */
export const ImageSizePorts = z.object({
  width_port: id, height_port: id,
  sizes: z.object({ '9:16': imageSize.optional(), '16:9': imageSize.optional(), '1:1': imageSize.optional() }).strict()
    .refine(sizes => Object.values(sizes).some(Boolean), '至少声明一个画幅的尺寸'),
}).strict();
export type ImageSizePorts = z.infer<typeof ImageSizePorts>;
export const ImageExecutionBinding = z.object({
  binding_id: id, title: id, mode: z.enum(['generate', 'edit', 'local_edit', 'upscale']), region: ExecutionTarget,
  /** The saved workflow, or the inline carrier, on the binding's site; absent for a local binding (it runs on this machine's ComfyUI, see bindingTargetIssues). */
  cloud_workflow_id: z.string().regex(/^\d{12,25}$/).optional(), revision: z.number().int().positive(),
  // Upscale workflows can take only an image; Runtime requires the prompt port for generation and editing.
  prompt_port: id.optional(), source_port: id.optional(), doc: z.record(z.string(), z.unknown()), io_schema: WorkflowIOSchema,
  seed_port: id.optional(),
  saved_api_graph: z.record(z.string(), z.object({ class_type: z.string(), inputs: z.record(z.string(), z.unknown()), _meta: z.unknown().optional() }).strict()).optional(),
  /** Catalog metadata only; the definition digest covers doc and io_schema, so it never changes qualification. */
  logical_workflow_id: CatalogLogicalWorkflowId.optional(),
  /** Output frame control (see ImageSizePorts); like logical_workflow_id it is configuration, outside the definition digest. */
  size_ports: ImageSizePorts.optional(),
  native_aspect: ImageAspect.optional(),
  /**
   * Bindings of the same model, site and mode this one replaces (an inline binding cloned from the saved workflow). Configuration, outside the definition digest: while this
   * binding is ready the catalog reports the replaced ones as not ready (one ready binding per site and mode); when it is not ready they come back.
   */
  supersedes: z.array(id).max(20).optional(),
  /**
   * `inline`: the platform submits `saved_api_graph` (its canonical graph) compiled for the binding's site, with `cloud_workflow_id` only the carrier workflow the site asks for
   * (docs/plans/portable-runninghub-workflows-20261110.md). Absent: the graph saved on the site under `cloud_workflow_id` runs, exactly as before. Part of the executed
   * definition: an inline binding's `definition_sha256` covers it; a binding without it hashes as it always did.
   */
  submit_mode: z.literal('inline').optional(),
  definition_sha256: hash,
  /** Evidence of a real successful run of this site and graph. An inline binding waiting for its first qualifying run carries nulls (never ready); any other binding needs it. */
  qualification: z.object({ external_task_id: id.nullable(), provider_prompt_sha256: hash, output_sha256: hash.nullable(), observed_at: z.string().datetime(),
    /** Inline bindings: the compile plan of the qualifying run; a different plan today (compile rules or the site's node catalog changed) needs a new qualifying run. */
    compile_plan_sha256: hash.optional() }).strict()
    .refine(q => (q.external_task_id === null) === (q.output_sha256 === null), '历史推理任务与产物SHA必须同时存在或同时为空'),
}).strict();
export type ImageExecutionBinding = z.infer<typeof ImageExecutionBinding>;
export const ImageBindingConfig = z.object({ schema: z.literal('acp-image-bindings-v1'), bindings: ImageExecutionBinding.superRefine(bindingTargetIssues).array() }).strict();
/** What one more image is expected to cost (RunningHub coins), from the saved receipts of the same workflow on the same site. Always an estimate; null coins = no history yet. */
export const ImageEstimate = z.object({ per_image_coins: z.number().nonnegative().nullable(), basis: z.string() }).strict();
export type ImageEstimate = z.infer<typeof ImageEstimate>;
/** Bindings are ordered by available paid points (highest first), with local last. `aspects` are the frames the binding can produce; `aspect_note` says what happens otherwise (an edit binding without size ports follows its source image). */
export const ImageBindingCatalog = z.object({ bindings: z.array(z.object({ binding_id: id, title: id, mode: z.enum(['generate', 'edit', 'local_edit', 'upscale']), region: ExecutionTarget, ready: z.boolean(), reason: z.string(), evidence_task_id: id.nullable(), evidence_at: z.string(),
  aspects: ImageAspect.array(), aspect_note: z.string(), estimate: ImageEstimate.nullable().default(null) }).strict()) }).strict();
export type ImageBindingCatalog = z.infer<typeof ImageBindingCatalog>;
export const EnhanceImagePromptInput = z.object({
  binding_id: id, prompt: z.string().trim().min(1).max(12000), aspect: ImageAspect.nullish(),
  source_material_id: id.nullish(), mask_material_id: id.nullish(), replacement_material_ids: z.array(id).max(2).default([]),
}).strict();
export type EnhanceImagePromptInput = z.infer<typeof EnhanceImagePromptInput>;
export const EnhancedImagePrompt = z.object({ binding_id: id, model: z.string().min(1), prompt: z.string().trim().min(1).max(12000), enhancement_id: id.optional(), cache_hit: z.boolean().optional() }).strict();
export type EnhancedImagePrompt = z.infer<typeof EnhancedImagePrompt>;
/** `output_purpose: 'debug'` makes a debug work: hidden from every list, readable by id, its outputs kept 7 days like any generated output (product-spec 9.3). */
const OutputPurpose = z.enum(['user', 'debug']);
export const CreateImageWorkspaceInput = z.object({ name: z.string().trim().min(1).max(160), idempotency_key: id, output_purpose: OutputPurpose.optional() }).strict();
/** `aspect` is required (4.1); `site_reason` is how the caller picked this site (international first, cn fallback) and is only recorded on the candidate. */
export const PrepareImageCandidateInput = z.object({ binding_id: id, prompt: z.string().trim().min(1).max(12000), source_material_id: id.optional(), mask_material_id: id.optional(), aspect: ImageAspect,
  size: imageSize.optional(),
  seed: z.number().int().min(0).max(2 ** 32 - 1).optional(),
  site_reason: z.string().trim().min(1).max(500).optional(), idempotency_key: id }).strict();
export type PrepareImageCandidateInput = z.infer<typeof PrepareImageCandidateInput>;
export const PrepareImageRegionEditInput = z.object({
  source: SongMaterialIdentity, mask: SongMaterialIdentity, replacement_refs: SongMaterialIdentity.array().min(1).max(2),
  /** `cn` / `international`: a RunningHub site. `local`: this machine's ComfyUI (docs/product-spec.md 4.4): only ever on an explicit request, only the inline route, free and outside the paid gate, never a cloud fallback. */
  region: z.enum(['cn', 'international', 'local']), prompt: PrepareImageCandidateInput.shape.prompt,
  seed: z.number().int().min(0).max(2 ** 32 - 1), crop_size: ImageEditCropSize,
  idempotency_key: PrepareImageCandidateInput.shape.idempotency_key,
  /**
   * How the edit is submitted (docs/plans/portable-runninghub-workflows-20261110.md). `auto` (default): the platform's own canonical graph inline when the site has a
   * qualified inline run of it, else the case's saved workflow on the site. `saved_id`: always the saved workflow. `inline`: the canonical graph; refused until a real
   * successful inline run of this site exists. `inline_probe`: the canonical graph, allowed while that run is still missing: the one run that qualifies the route.
   * With `region: 'local'` there is no saved workflow: `auto` is `inline` (refused until the local entry is qualified, never a cloud fallback), `saved_id` is refused, and
   * the `inline_probe` run is free (no paid quote, no `--confirm`).
   */
  submit_mode: z.enum(['auto', 'saved_id', 'inline', 'inline_probe']).optional(),
}).strict();
export type PrepareImageRegionEditInput = z.infer<typeof PrepareImageRegionEditInput>;
export const ImageRegionEditBindingCatalog = z.object({ bindings: z.array(z.object({
  binding_id: id, title: id, region: z.enum(['cn', 'international']), replacement_count: z.union([z.literal(1), z.literal(2)]),
  ready: z.boolean(), reason: z.string(), cloud_workflow_id: id, evidence_task_id: id,
  provider_prompt_sha256: hash.nullable(), observed_at: z.string().datetime().nullable(), missing_nodes: z.array(z.string()),
  /** The inline route of the same case: `ready` above is the saved workflow's, `inline.ready` the platform's canonical graph's (see `workflows inline-capabilities`). */
  inline: z.object({ binding_id: id, state: z.enum(['qualified', 'pending', 'drift', 'blocked']), ready: z.boolean(), reason: z.string(), carrier_workflow_id: z.string().nullable(),
    expected_provider_prompt_sha256: hash, canonical_graph_sha256: hash, qualification_task_id: z.string().nullable() }).strict().optional(),
}).strict()) }).strict();
export type ImageRegionEditBindingCatalog = z.infer<typeof ImageRegionEditBindingCatalog>;
export const PreparedImageCandidate = z.object({ project_id: id, node_id: id, graph_revision: z.number().int(), binding_id: id, region: ExecutionTarget,
  /** Set when the candidate was prepared for the platform's canonical graph inline: that capability binding. Absent for the saved workflow. */
  inline_binding_id: id.optional(),
  aspect: ImageAspect.nullable().default(null), size: imageSize.nullable().default(null), site_reason: z.string().nullable().default(null), generation_submitted: z.literal(false) }).strict();
export const SelectImageCandidateInput = z.object({ material_id: id, expected_revision: z.number().int().nonnegative() }).strict();
export const ImageWorkspaceSummary = z.object({ project_id: id, name: z.string(), selected_material_id: id.nullable(), candidate_count: z.number().int().nonnegative(), updated_at: z.string() }).strict();
export const ImageWorkspaceList = z.object({ workspaces: ImageWorkspaceSummary.array() }).strict();
/** The work's image budget: `used` successful candidates and `in_flight` running ones count against `cap` (12). `coins_total` is what the work's candidates cost so far (null = unknown),
 *  `estimate` what the next image is expected to cost; both optional so an older Runtime still parses. */
export const ImageGenerationUsage = z.object({ used: z.number().int().nonnegative(), in_flight: z.number().int().nonnegative(), cap: z.literal(IMAGE_WORK_CAP),
  remaining: z.number().int().nonnegative(), coins_total: z.number().nonnegative().nullable().default(null), estimate: ImageEstimate.nullable().default(null) }).strict();
export type ImageGenerationUsage = z.infer<typeof ImageGenerationUsage>;
export const ImageWorkspaceView = z.object({
  project_id: id, name: z.string(), graph_revision: z.number().int(), selected_material_id: id.nullable(),
  candidates: z.array(z.object({ material_id: id, sha256: hash, node_id: id, node_run_id: id, prompt: z.string(), original_prompt: z.string().optional(), prompt_enhancement_id: id.optional(), binding_id: id, region: ExecutionTarget, source_material_id: id.nullable(), mask_material_id: id.optional(),
    /** The frame the user chose (null on images made before frames were recorded) and the exact size sent to the workflow (null when the workflow's own size applies). */
    aspect: ImageAspect.nullable().default(null), size: imageSize.nullable().default(null), site_reason: z.string().nullable().default(null), created_at: z.string() }).strict()),
  prepared: z.array(z.object({ node_id: id, prompt: z.string(), binding_id: id, aspect: ImageAspect.nullable().default(null), submitted: z.boolean() }).strict()),
  generation: ImageGenerationUsage,
  jobs: GraphJob.array(),
}).strict();
export type ImageWorkspaceView = z.infer<typeof ImageWorkspaceView>;

export const RunImageWorkspaceInput = PrepareImageCandidateInput.omit({ idempotency_key: true, site_reason: true }).extend({
  binding_id: id.optional(), region: ExecutionTarget.optional(),
  name: CreateImageWorkspaceInput.shape.name.optional(), output_purpose: OutputPurpose.optional(),
}).strict();
export type RunImageWorkspaceInput = z.infer<typeof RunImageWorkspaceInput>;
export const ImageWorkspaceRunResult = z.object({
  task_id: z.string().uuid(), project_id: id.nullable(), job_id: id.nullable(),
  stage: z.enum(['create', 'prepare', 'submit', 'generate', 'result']),
  state: z.enum(['succeeded', 'failed', 'in_progress', 'unknown', 'awaiting_confirmation', 'blocked_by_paid_gate', 'retry_later']),
  candidate: ImageWorkspaceView.shape.candidates.element.nullable(),
  output_url: z.string().url().nullable(),
  paid_gate: z.literal('would_deny').optional(),
  /** The site the work actually ran on and why (international first, cn fallback); null before a site was chosen. */
  site: z.object({ region: ExecutionTarget, binding_id: id, reason: z.string() }).strict().nullable().default(null),
  error: z.object({ code: z.string(), message: z.string(), fix: z.string(), ...CliErrorProtocolFields }).strict().nullable(),
  next: z.object({ command: z.string().nullable(), detail: z.string(), actor: z.enum(['user', 'agent', 'system']), ...CliNextProtocolFields }).strict(),
  receipt_path: z.string(), exit_code: z.number().int(), ...CliProtocolFields,
}).strict();
export type ImageWorkspaceRunResult = z.infer<typeof ImageWorkspaceRunResult>;
