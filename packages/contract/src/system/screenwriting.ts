import { z } from 'zod';

export const SCREENWRITING_TEXT_LIMIT = 100_000;
export const SCREENWRITING_FILE_LIMIT = 20 * 1024 * 1024;
export const ScreenwritingKind = z.enum(['mv', 'short_film', 'feature', 'short_video', 'drama', 'comic', 'novel']);
export type ScreenwritingKind = z.infer<typeof ScreenwritingKind>;
export const SCREENWRITING_KINDS: Record<ScreenwritingKind, string> = { mv: 'MV', short_film: '短片', feature: '长篇影视', short_video: '短视频', drama: '短剧', comic: '漫剧', novel: '小说' };
export const ScreenwritingStage = z.enum(['brief', 'bible', 'outline', 'treatment', 'script']);
export const SCREENWRITING_STAGES = [
  { value: 'brief', label: '创作简报' }, { value: 'bible', label: '人物与设定' },
  { value: 'outline', label: '故事总纲' }, { value: 'treatment', label: '分章／分场' }, { value: 'script', label: '正文' },
] as const;
const id = z.string().min(1).max(200), sha = z.string().regex(/^[a-f0-9]{64}$/);
const text = z.string().min(1).max(SCREENWRITING_TEXT_LIMIT);
export const ScreenwritingVersion = z.object({ version: z.number().int().positive(), material_id: id, sha256: sha, created_at: z.string(), origin: z.string(), request_id: id.nullable() }).strict();
export const ScreenwritingDocument = z.object({ document_id: id, title: z.string().min(1).max(160), stage: ScreenwritingStage, versions: ScreenwritingVersion.array() }).strict();
export const ScreenwritingFinding = z.object({ dimension: z.string().min(1).max(100), verdict: z.enum(['pass', 'rework', 'cannot_judge']),
  location: z.string().min(1).max(300), quote: z.string().max(2000), reason: z.string().min(1).max(2000), suggestion: z.string().max(2000) }).strict();
export const ScreenwritingReview = z.object({ review_id: id, document_id: id, source_sha256: sha, context_sha256: sha,
  rubric_version: z.literal('screenwriting-rubric-v1'), findings: ScreenwritingFinding.array(), passed: z.boolean(),
  receipt_material_ids: id.array(), created_at: z.string(), current: z.boolean().default(false) }).strict();
export const ScreenwritingSource = z.object({ material_id: id, parsed_material_id: id, name: z.string(), sha256: sha }).strict();
export const ScreenwritingBinding = z.object({ target_project_id: id, document_id: id, version: z.number().int().positive(), material_id: id, sha256: sha, created_at: z.string() }).strict();
export const ScreenwritingWorkspace = z.object({ project_id: id, name: z.string(), kind: ScreenwritingKind, idea: z.string().max(SCREENWRITING_TEXT_LIMIT), target: z.string().max(1000),
  revision: z.number().int().nonnegative(), sources: ScreenwritingSource.array(), documents: ScreenwritingDocument.array(), reviews: ScreenwritingReview.array(),
  bindings: ScreenwritingBinding.array(), created_at: z.string(), updated_at: z.string() }).strict();
export type ScreenwritingWorkspace = z.infer<typeof ScreenwritingWorkspace>;
export type ScreenwritingDocument = z.infer<typeof ScreenwritingDocument>;
export type ScreenwritingReview = z.infer<typeof ScreenwritingReview>;
export const ScreenwritingList = z.object({ items: ScreenwritingWorkspace.array() }).strict();
export const CreateScreenwritingInput = z.object({ name: z.string().trim().min(1).max(160), kind: ScreenwritingKind, idea: z.string().max(SCREENWRITING_TEXT_LIMIT).default(''), target: z.string().max(1000).default(''), idempotency_key: id }).strict();
export const SaveScreenwritingInput = z.object({ expected_revision: z.number().int().nonnegative(), document_id: id.optional(), title: z.string().trim().min(1).max(160), stage: ScreenwritingStage, content: text, idempotency_key: id }).strict();
export const GenerateScreenwritingInput = z.object({ expected_revision: z.number().int().nonnegative(), stage: ScreenwritingStage,
  action: z.enum(['generate', 'revise', 'continue']).default('generate'), document_id: id.optional(), title: z.string().min(1).max(160), instruction: z.string().max(6000).default(''),
  idempotency_key: id }).strict();
export const ImportScreenwritingInput = z.object({ expected_revision: z.number().int().nonnegative(), material_id: id, name: z.string().min(1).max(200), idempotency_key: id }).strict();
export const ReviewScreenwritingInput = z.object({ expected_revision: z.number().int().nonnegative(), document_id: id, idempotency_key: id }).strict();
export const ScreenwritingReadInput = z.object({ document_id: id, version: z.coerce.number().int().positive().optional() }).strict();
export const ScreenwritingRead = z.object({ document: ScreenwritingDocument, version: ScreenwritingVersion, content: z.string() }).strict();
export const ReuseScreenwritingInput = z.object({ target_project_id: id, document_id: id, version: z.number().int().positive(), expected_sha256: sha,
  mode: z.enum(['reference', 'production']).default('reference') }).strict();
export const ScreenwritingReuse = z.object({ binding: ScreenwritingBinding, content: text, requires_target_confirmation: z.literal(true) }).strict();
export const ScreenwritingCall = z.object({ request_id: id, project_id: id, state: z.enum(['running', 'succeeded', 'failed']),
  request: z.record(z.string(), z.unknown()), response: z.unknown().nullable(), error: z.string().nullable(), material_id: id.nullable(), created_at: z.string() }).strict();
export const ScreenwritingCalls = z.object({ items: ScreenwritingCall.array() }).strict();
