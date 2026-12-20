import { z } from "zod";

export const R2T2Language = z.enum(["Auto", "Chinese", "English", "Cantonese", "Japanese", "Korean", "German", "French", "Russian", "Portuguese", "Spanish", "Italian"]);
export const R2T2TranscriptionOptions = z.object({
  language: R2T2Language.default("Auto"), context: z.string().max(8000).default(""), hotwords: z.string().max(8000).default(""),
  channel: z.enum(["mean", "left", "right"]).default("mean"), mode: z.enum(["offline", "stream"]).default("offline"),
  auto_gain: z.boolean().default(true), offset_ms: z.number().int().min(-86400000).max(86400000).default(0),
  chinese_chars: z.number().int().min(4).max(80).default(16), english_chars: z.number().int().min(8).max(160).default(42),
  allow_partial: z.boolean().default(false), generate_srt: z.boolean().default(false),
}).strict().refine((options) => options.context.length + options.hotwords.length <= 8000, "context + hotwords must not exceed 8000 characters");
export type R2T2TranscriptionOptions = z.infer<typeof R2T2TranscriptionOptions>;
export type R2T2TranscriptionOptionsInput = z.input<typeof R2T2TranscriptionOptions>;
export const R2T2TranscriptSegment = z.object({ start_sec: z.number().nonnegative(), end_sec: z.number().nonnegative(), text: z.string() }).strict()
  .refine((segment) => segment.end_sec >= segment.start_sec, "segment end must not precede start");
export const R2T2TranscriptionResult = z.object({
  model: z.literal("Confucius4-R2T2-GGUF-Q8"), provider: z.enum(["comfyui.t8-r2t2", "t8-r2t2-worker"]),
  text: z.string(), language: z.string(), duration_sec: z.number().nonnegative(),
  segments: z.array(R2T2TranscriptSegment), srt: z.string(), cue_count: z.number().int().nonnegative(),
  timing_precision: z.literal("vad_segment"), requires_review: z.boolean(), warnings: z.array(z.string()),
  source_sha256: z.string().regex(/^[a-f0-9]{64}$/), raw_result: z.record(z.string(), z.unknown()),
  subtitle_document: z.record(z.string(), z.unknown()).nullable(), comfy_prompt_id: z.string().optional(),
}).strict();
export type R2T2TranscriptionResult = z.infer<typeof R2T2TranscriptionResult>;
export const R2T2CpuBinding = z.object({
  worker_gpu_layers: z.literal(0), source_pins: z.record(z.string(), z.string().regex(/^[a-f0-9]{64}$/)),
  model_files: z.array(z.object({ path: z.string(), sha256: z.string().regex(/^[a-f0-9]{64}$/), bytes: z.number().int().positive() }).strict()).min(2),
}).strict();
export type R2T2CpuBinding = z.infer<typeof R2T2CpuBinding>;
export const R2T2Execution = z.object({ mode: z.literal("cpu"), binding_sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
export const R2T2TranscriptionRequest = z.object({
  source_material_id: z.string().min(1), request_id: z.string().min(1).max(120).optional(),
  source_sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(), execution: R2T2Execution.optional(),
  options: R2T2TranscriptionOptions.prefault({}),
}).strict().refine(input => !input.execution || Boolean(input.request_id), "CPU execution requires the original request_id");
export type R2T2TranscriptionRequest = z.infer<typeof R2T2TranscriptionRequest>;
export type R2T2TranscriptionRequestInput = z.input<typeof R2T2TranscriptionRequest>;
export const R2T2TranscriptionResponse = z.object({
  transcription_id: z.string(), project_id: z.string(), source_material_id: z.string(), result: R2T2TranscriptionResult,
  execution: R2T2Execution.optional(), execution_binding: R2T2CpuBinding.optional(),
  outputs: z.object({ text_material_id: z.string().nullable(), transcript_material_id: z.string(), srt_material_id: z.string().nullable() }).strict(),
}).strict().refine(response => Boolean(response.execution) === Boolean(response.execution_binding), "CPU receipt requires execution and binding together");
export type R2T2TranscriptionResponse = z.infer<typeof R2T2TranscriptionResponse>;

export const R2T2_BUILTIN_WORKFLOW_IDS = ["r2t2_transcribe_audio", "r2t2_transcribe_video", "r2t2_subtitle_audio", "r2t2_subtitle_video"] as const;
export const R2T2ImportWorkflowRequest = z.object({ builtin_workflow_id: z.enum(R2T2_BUILTIN_WORKFLOW_IDS) }).strict();
export type R2T2ImportWorkflowRequest = z.infer<typeof R2T2ImportWorkflowRequest>;
