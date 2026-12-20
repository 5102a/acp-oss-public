import { z } from "zod";

export const MediaSHA = z.string().regex(/^[a-f0-9]{64}$/);
export const MediaRelativePath = z.string().min(1).refine(value => !/^(?:[a-z]:|[\\/])|(?:^|[\\/])\.\.(?:[\\/]|$)/i.test(value), "路径须相对job-root且不可越界");
const Id = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/i).refine(value => !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(value), "不可使用Windows保留名");
const Sample = z.number().int().safe().nonnegative();
export const AudioSliceRequest = z.object({
  schema_version: z.literal(1), source: z.object({ path: MediaRelativePath, sha256: MediaSHA }).strict(),
  segments: z.array(z.object({ id: Id, start_sample: Sample, end_sample: Sample.positive().nullable() }).strict()).min(1).max(10000),
}).strict();
export type AudioSliceRequest = z.infer<typeof AudioSliceRequest>;

export const AudioBundleManifest = z.object({
  schema_version: z.literal(1), source: z.object({ path: MediaRelativePath, sha256: MediaSHA }).strict(),
  master: z.object({ path: MediaRelativePath, sha256: MediaSHA, pcm_sha256: MediaSHA, sample_rate: z.literal(48000), channels: z.literal(2), samples: Sample.positive() }).strict(),
  segments: z.array(z.object({ id: Id, start_sample: Sample, end_sample: Sample.positive(), path: MediaRelativePath, sha256: MediaSHA, pcm_sha256: MediaSHA }).strict()).min(1).max(10000),
}).strict();
export type AudioBundleManifest = z.infer<typeof AudioBundleManifest>;

const Asset = z.object({ path: MediaRelativePath, sha256: MediaSHA, role: z.string().min(1), material_id: z.string().min(1).optional(), revision: z.string().min(1).optional() }).strict();
const Workflow = z.object({ id: z.string().min(1), revision: z.string().min(1), parameters: z.record(z.string(), z.unknown()) }).strict();
export const ProductionPackageRequest = z.object({
  schema_version: z.literal(1), project_id: z.string().min(1), revision: z.string().min(1),
  audio_bundle: z.object({ path: MediaRelativePath, sha256: MediaSHA }).strict(),
  segments: z.array(z.object({
    id: Id,
    references: z.array(Asset.extend({ kind: z.enum(["image", "video", "audio"]) })).max(64),
    prompt: z.object({ path: MediaRelativePath, sha256: MediaSHA }).strict(),
    workflow: Workflow,
    snapshots: z.array(Asset).max(64).default([]),
    outputs: z.array(Asset).max(64).default([]),
  }).strict()).min(1).max(10000),
}).strict();
export type ProductionPackageRequest = z.infer<typeof ProductionPackageRequest>;

export const ProductionPackageIndex = z.object({
  schema_version: z.literal(1), project_id: z.string().min(1), revision: z.string().min(1),
  files: z.array(z.object({ path: MediaRelativePath, sha256: MediaSHA, bytes: Sample }).strict()).min(1).max(65534),
}).strict();
export const PackagedProduction = z.object({
  schema_version: z.literal(1), project_id: z.string().min(1), revision: z.string().min(1), source_request_sha256: MediaSHA,
  submission_performed: z.literal(false), media_review_verified: z.literal(false),
  segments: z.array(z.object({
    id: Id, start_sample: Sample, end_sample: Sample.positive(), sample_rate: z.literal(48000), duration_seconds: z.number().finite().positive(),
    source_audio: MediaRelativePath,
    references: z.array(Asset.extend({ kind: z.enum(["image", "video", "audio"]), input_label: z.string().min(1) })).max(64),
    prompt: MediaRelativePath, workflow: Workflow,
    snapshots: z.array(Asset).max(64), outputs: z.array(Asset).max(64),
  }).strict()).min(1).max(10000),
}).strict();
