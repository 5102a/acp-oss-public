import { z } from 'zod';
import { AssetCategory } from './library.ts';
import { STYLE_PRESETS_PER_BATCH_MAX, StylePresetShape, StylePresetSelection, StylePresetSource, StylePresetView, StyleDimensionId, refineStylePresetDefinition } from './style-presets.ts';

/**
 * The write side of the 风格预设库 (phase 2): custom presets (written by hand, copied from a built-in, written by an agent or drafted by the AI), the AI draft, and the
 * 常用组合 (stacks). Everything here is checked twice with the same code, in the page while the user types and in the Runtime before it saves; the naming and hard-rule
 * checks live in style-preset-lint.ts.
 */
const text = (max: number) => z.string().trim().min(1).max(max);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const unique = (value: readonly unknown[]) => new Set(value).size === value.length;
const presetId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{2,79}$/, '预设 ID 只能含字母、数字、点、下划线和连字符');

/**
 * A definition a user or an agent may write: a built-in's shape without the paid post-pass (only the platform can add a paid step) and without taking the default casting
 * text over (the casting paragraph carries the adult-individual rule of the designer instruction).
 */
export const CustomStylePresetDefinition = StylePresetShape.superRefine(refineStylePresetDefinition).superRefine((value, ctx) => {
  if (value.post_pass) ctx.addIssue({ code: 'custom', path: ['post_pass'], message: '自定义预设不能带后处理（后处理会额外付费，只有内置预设可以）' });
  if (value.replaces.includes('casting')) ctx.addIssue({ code: 'custom', path: ['replaces'], message: '自定义预设不能替换默认的选角文字' });
});
export type CustomStylePresetDefinition = z.infer<typeof CustomStylePresetDefinition>;
export type CustomStylePresetDefinitionInput = z.input<typeof CustomStylePresetDefinition>;

export const StyleLintFinding = z.object({ code: z.string(), severity: z.enum(['error', 'warning']), path: z.string(), message: z.string(), fix: z.string() }).strict();
export type StyleLintFinding = z.infer<typeof StyleLintFinding>;
export const StyleLintReport = z.object({ errors: z.array(StyleLintFinding), warnings: z.array(StyleLintFinding) }).strict();
export type StyleLintReport = z.infer<typeof StyleLintReport>;

/** Where a saved preset came from, beyond its source tag: the digest of the draft request (never the images) or the preset a copy was made from. */
export const StylePresetProvenance = z.object({
  /** The `source` of a draft result is accepted as it comes, so it can be handed straight back to create. */
  kind: z.literal('ai_draft').optional(),
  input_sha256: sha256.optional(), description: text(200).optional(), feature_count: z.number().int().nonnegative().max(18).optional(),
  copy_of: presetId.optional(), copy_of_revision: z.number().int().positive().optional(), copy_of_sha256: sha256.optional(),
}).strict();
export type StylePresetProvenance = z.infer<typeof StylePresetProvenance>;

export const StylePresetCreateInput = z.object({
  definition: CustomStylePresetDefinition,
  /** manual: written on the page; agent: written through the CLI; ai_draft: saved from a reviewed draft. A copy is made with `copy`. */
  source: z.enum(['manual', 'agent', 'ai_draft']).default('manual'),
  idempotency_key: text(120).optional(), validate_only: z.boolean().default(false),
  provenance: StylePresetProvenance.optional(),
}).strict();
export type StylePresetCreateInput = z.input<typeof StylePresetCreateInput>;
export const StylePresetUpdateInput = z.object({ base_revision: z.number().int().positive(), definition: CustomStylePresetDefinition, validate_only: z.boolean().default(false) }).strict();
export type StylePresetUpdateInput = z.input<typeof StylePresetUpdateInput>;
export const StylePresetCopyInput = z.object({ name: text(24).optional(), idempotency_key: text(120).optional() }).strict();
export type StylePresetCopyInput = z.input<typeof StylePresetCopyInput>;
/** The answer of create, update and copy. A dry run saves nothing: `preset` is null and `saved` false. */
export const StylePresetWriteResult = z.object({
  saved: z.boolean(), validate_only: z.boolean(), preset: StylePresetView.nullable(), definition_sha256: sha256, lint: StyleLintReport,
}).strict();
export type StylePresetWriteResult = z.infer<typeof StylePresetWriteResult>;

export const StylePresetRevisionRow = z.object({
  revision: z.number().int().positive(), definition_sha256: sha256, created_at: z.string().nullable(), current: z.boolean(), name: z.string(), summary: z.string(),
  provenance: StylePresetProvenance.nullable(),
}).strict();
export const StylePresetHistory = z.object({ preset_id: presetId, source: StylePresetSource, revisions: z.array(StylePresetRevisionRow) }).strict();
export type StylePresetHistory = z.infer<typeof StylePresetHistory>;

// ---------------------------------------------------------------------------------------------------------------- AI draft

/** What the AI may return for one draft: a single-dimension preset in the small shape of the writing guide, no post-pass, no free-form rule fields beyond the closed trait lists. */
export const AI_DRAFT_MAX = 3;
const draftVariant = z.object({ id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/), label: text(24), en: text(240), zh: text(160) }).strict();
export const AiStyleDraftShape = z.object({
  dimension: StyleDimensionId, name: text(24), summary: text(80), applies_to: z.array(AssetCategory).min(1).max(5), en: text(600), zh: text(300),
  variants: z.array(draftVariant).max(8).optional(), provides: StylePresetShape.shape.provides.optional(), excludes: StylePresetShape.shape.excludes.optional(),
  claims: StylePresetShape.shape.claims.optional(), needs_visible: StylePresetShape.shape.needs_visible.optional(), hint: text(160), rationale: text(300),
}).strict();
export type AiStyleDraftShape = z.infer<typeof AiStyleDraftShape>;
export const AiStyleDraftReply = z.object({
  drafts: z.array(AiStyleDraftShape).min(1).max(AI_DRAFT_MAX),
  suggested_stack: z.object({ name: text(24), draft_indexes: z.array(z.number().int().min(0).max(AI_DRAFT_MAX - 1)).min(1).max(AI_DRAFT_MAX), note: text(200) }).strict().nullable().optional(),
  rationale: text(400),
}).strict();
export type AiStyleDraftReply = z.infer<typeof AiStyleDraftReply>;

export const StyleDraftInput = z.object({
  description: text(500).optional(),
  /** The feature points the user picked from the last batch ("存为风格预设"); only their text is used, the images are not looked at again. */
  preference_features: z.array(z.object({ dimension: text(40), value: text(120) }).strict()).max(18).optional(),
  category: AssetCategory.optional(),
  /** Limit the drafts to some dimensions. */
  dimensions: z.array(StyleDimensionId).max(AI_DRAFT_MAX).refine(unique, '维度不可重复').optional(),
}).strict().refine(value => Boolean(value.description) || Boolean(value.preference_features?.length), { message: '需要一句描述，或至少一个特征点', path: ['description'] });
export type StyleDraftInput = z.input<typeof StyleDraftInput>;
export const StyleDraft = z.object({ definition: CustomStylePresetDefinition, lint: StyleLintReport, rationale: z.string() }).strict();
export type StyleDraft = z.infer<typeof StyleDraft>;
export const StyleDraftResult = z.object({
  drafts: z.array(StyleDraft).min(1).max(AI_DRAFT_MAX),
  suggested_stack: z.object({ name: z.string(), draft_indexes: z.array(z.number().int().nonnegative()), note: z.string() }).strict().nullable(),
  lint: z.array(StyleLintFinding.extend({ draft_index: z.number().int().nonnegative() }).strict()),
  rationale: z.string(),
  /** The drafts are not saved; `savable` is false while a draft still has an error (a named reference, a platform rule). */
  savable: z.boolean(),
  source: z.object({ kind: z.literal('ai_draft'), input_sha256: sha256, description: z.string().optional(), feature_count: z.number().int().nonnegative() }).strict(),
}).strict();
export type StyleDraftResult = z.infer<typeof StyleDraftResult>;

// ---------------------------------------------------------------------------------------------------------------- stacks (常用组合)

export const StyleStackItem = StylePresetSelection.pick({ preset_id: true, variant_ids: true });
export type StyleStackItem = z.infer<typeof StyleStackItem>;
export const SaveStyleStackInput = z.object({
  stack_id: z.string().regex(/^stack_[A-Za-z0-9-]{8,60}$/).optional(), name: text(24), category: AssetCategory,
  items: z.array(StyleStackItem).min(1).max(STYLE_PRESETS_PER_BATCH_MAX).refine(items => unique(items.map(item => item.preset_id)), '风格预设不可重复'),
}).strict();
export type SaveStyleStackInput = z.input<typeof SaveStyleStackInput>;
/** `unavailable` lists the items the stack cannot apply right now (the preset is gone, switched off, archived or does not fit the category); the page greys them out. */
export const StyleStackView = z.object({
  stack_id: z.string(), name: z.string(), category: AssetCategory, items: z.array(StyleStackItem),
  unavailable: z.array(z.object({ preset_id: presetId, reason: z.enum(['missing', 'disabled', 'not_applicable']) }).strict()), created_at: z.string(), updated_at: z.string(),
}).strict();
export type StyleStackView = z.infer<typeof StyleStackView>;
export const StyleStackListQuery = z.object({ category: AssetCategory.optional() }).strict();
export type StyleStackListQuery = z.input<typeof StyleStackListQuery>;
export const StyleStackListResponse = z.object({ stacks: z.array(StyleStackView) }).strict();
export type StyleStackListResponse = z.infer<typeof StyleStackListResponse>;
export const StyleStackDeleteResponse = z.object({ stack_id: z.string(), deleted: z.literal(true) }).strict();
export type StyleStackDeleteResponse = z.infer<typeof StyleStackDeleteResponse>;
