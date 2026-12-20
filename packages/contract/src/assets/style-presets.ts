import { z } from 'zod';
import { AssetCategory } from './library.ts';

/**
 * 风格预设库 (docs/plans/style-preset-library-20261108.md, phase 1): a preset is a reusable recipe that acts on exactly one dimension of a generated candidate
 * (skin, face accents, jewelry, lighting, colour grade, medium ...). Several presets stack under the rules below; the rules are pure functions shared by the
 * Runtime and the page. The exported schemas use only refine/superRefine (no preprocess/transform) so their JSON Schema export stays deterministic.
 */
const text = (max: number) => z.string().trim().min(1).max(max);
const slug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/, '只能用小写字母、数字和连字符');
export const STYLE_PRESET_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{2,79}$/;
const presetId = z.string().regex(STYLE_PRESET_ID_PATTERN, '预设 ID 只能含字母、数字、点、下划线和连字符');
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const unique = (value: readonly unknown[]) => new Set(value).size === value.length;

/** The preset that carries 真人质感; `realism: true` on a request is an alias for selecting it. */
export const REALISM_PRESET_ID = 'builtin.skin.real-person';
export const STYLE_PRESETS_PER_BATCH_MAX = 8;
/** English preset text appended to one candidate prompt: above `soft` a warning, above `hard` the batch is refused. */
export const STYLE_PROMPT_BUDGET = { soft: 1400, hard: 2000 } as const;
/** Whole-design requests go to the writer in chunks of this many candidates (equals IMAGE_WORK_CAP; a test pins that). */
export const STYLE_DESIGN_CHUNK = 12;

export const STYLE_DIMENSION_GROUPS = { subject: '质感与造型', accent: '点缀', scene: '光影与画面', look: '画风与题材', custom: '自由补充' } as const;
export type StyleDimensionGroup = keyof typeof STYLE_DIMENSION_GROUPS;
export const STYLE_DIMENSION_IDS = ['skin', 'material', 'hair', 'outfit', 'face', 'accessory', 'atmosphere', 'lighting', 'camera', 'color', 'medium', 'genre', 'custom'] as const;
export const StyleDimensionId = z.enum(STYLE_DIMENSION_IDS);
export type StyleDimensionId = z.infer<typeof StyleDimensionId>;
export type StyleDimension = { label: string; group: StyleDimensionGroup; mode: 'single' | 'multi'; max: number; order: number; applies_to: readonly AssetCategory[] };
const ALL: readonly AssetCategory[] = ['person', 'animal', 'object', 'scene', 'general'];
/** Platform-owned registry: ids only grow, never rename. `order` is the fixed order in which preset text is appended to a prompt. */
export const STYLE_DIMENSIONS: Readonly<Record<StyleDimensionId, StyleDimension>> = Object.freeze({
  skin:       { label: '皮肤质感',       group: 'subject', mode: 'single', max: 1, order: 10, applies_to: ['person'] },
  material:   { label: '材质与表面',     group: 'subject', mode: 'multi',  max: 2, order: 12, applies_to: ['animal', 'object', 'scene', 'general'] },
  hair:       { label: '发型',           group: 'subject', mode: 'single', max: 1, order: 14, applies_to: ['person'] },
  outfit:     { label: '服装风格',       group: 'subject', mode: 'single', max: 1, order: 16, applies_to: ['person'] },
  face:       { label: '妆容与面部点缀', group: 'accent',  mode: 'multi',  max: 4, order: 20, applies_to: ['person'] },
  accessory:  { label: '首饰与配饰',     group: 'accent',  mode: 'multi',  max: 4, order: 22, applies_to: ['person', 'animal'] },
  atmosphere: { label: '氛围与天气',     group: 'scene',   mode: 'multi',  max: 2, order: 30, applies_to: ALL },
  lighting:   { label: '光线',           group: 'scene',   mode: 'single', max: 1, order: 32, applies_to: ALL },
  camera:     { label: '镜头与构图',     group: 'scene',   mode: 'single', max: 1, order: 34, applies_to: ALL },
  color:      { label: '色调与调色',     group: 'scene',   mode: 'single', max: 1, order: 36, applies_to: ALL },
  medium:     { label: '媒介画风',       group: 'look',    mode: 'single', max: 1, order: 40, applies_to: ALL },
  genre:      { label: '题材美学',       group: 'look',    mode: 'multi',  max: 2, order: 42, applies_to: ALL },
  custom:     { label: '自由补充',       group: 'custom',  mode: 'multi',  max: 3, order: 90, applies_to: ALL },
});
export const styleDimension = (id: string): StyleDimension | undefined => (STYLE_DIMENSIONS as Readonly<Record<string, StyleDimension>>)[id];
/** The dimensions an asset category can use, in prompt order. */
export function styleDimensionsFor(category: AssetCategory): Array<[StyleDimensionId, StyleDimension]> {
  return (Object.entries(STYLE_DIMENSIONS) as Array<[StyleDimensionId, StyleDimension]>).filter(([, item]) => item.applies_to.includes(category)).sort((a, b) => a[1].order - b[1].order);
}

/** Closed feature vocabulary (platform-maintained). */
export const STYLE_TRAITS = [
  'photographic', 'semi-real', 'painterly', 'illustrated', 'anime', '3d',
  'monochrome', 'low-key', 'high-key', 'warm', 'cool', 'neon',
  'mole', 'freckle', 'glitter', 'necklace', 'earrings', 'hair-ornament', 'hand-jewelry', 'face-paint',
  'face', 'eyes', 'ears', 'neck', 'hands', 'hair', 'full-body',
  // Age and atmosphere of a youthful campus look; later adult-themed presets exclude it, so the two kinds never stack.
  'youthful_campus',
  // Phase 2: the 性感 presets (adult glamour, fashion-editorial level) carry `glamour` and the page marks them with a badge; `chibi` is the 2-3 heads tall Q-version look.
  'glamour', 'chibi',
] as const;
export const StyleTrait = z.enum(STYLE_TRAITS);
export type StyleTrait = z.infer<typeof StyleTrait>;
/** Which dimension decides a medium or tone trait: a `requires` on it is checked against that dimension. */
const TRAIT_HOME: Readonly<Record<string, StyleDimensionId>> = {
  photographic: 'medium', 'semi-real': 'medium', painterly: 'medium', illustrated: 'medium', anime: 'medium', '3d': 'medium',
  monochrome: 'color', 'high-key': 'color', warm: 'color', cool: 'color', 'low-key': 'lighting', neon: 'lighting',
};
const traits = (max: number) => z.array(StyleTrait).max(max).refine(unique, '特征标签不可重复').default([]);

/** One text piece of a preset: `en` goes to the Krea 2 text-to-image prompt, `zh` to the Qwen reference edit and the design writer; `lead_*` open the appended line. */
export const StyleFragment = z.object({ en: text(1000), zh: text(400), lead_en: text(40).optional(), lead_zh: text(24).optional(), edit_zh: text(400).optional() }).strict();
export const StylePresetVariant = z.object({ id: slug, label: text(24), en: text(240), zh: text(160), unless_claimed: traits(4) }).strict();
export const StylePostPassMark = z.object({ zh: text(200), claims: traits(3), fallback_zh: text(200).optional() }).strict();
/** The edit sentence of one style of a mark preset (美人痣, 泪痣, 面部亮片): where, what, how big, how many. The candidate that wears the style gets this sentence in its one merged edit. */
export const StylePostPassPlacement = z.object({ variant_id: slug, zh: text(240) }).strict();
/**
 * A paid single-image edit run once per candidate after the whole batch exists (built-in presets only). Several presets with a post-pass in one batch merge into ONE edit per
 * candidate (never two paid edits per image): the first one in registry order brings the template. `edit_zh` is that template: `{mark}` is replaced with the candidate's own
 * small mark (`marks` rotate by candidate index: 真人质感) or, for a mark preset, with the `placements` of the styles the candidate wears; `{kept}` with the sentence that keeps
 * the other selected accents.
 */
export const StylePostPass = z.object({ kind: z.literal('qwen_edit'), label_zh: text(40), edit_zh: text(900), marks: z.array(StylePostPassMark).max(12).default([]), placements: z.array(StylePostPassPlacement).max(8).default([]) }).strict()
  .superRefine((value, ctx) => {
    const marks = value.edit_zh.split('{mark}').length - 1, kept = value.edit_zh.split('{kept}').length - 1, slots = value.marks.length || value.placements.length;
    if (slots ? marks !== 1 : marks !== 0) ctx.addIssue({ code: 'custom', path: ['edit_zh'], message: slots ? 'edit_zh 须恰好含一个 {mark}' : '没有 marks 或 placements 时 edit_zh 不能含 {mark}' });
    if (kept > 1) ctx.addIssue({ code: 'custom', path: ['edit_zh'], message: 'edit_zh 至多含一个 {kept}' });
    if (value.marks.length && value.placements.length) ctx.addIssue({ code: 'custom', path: ['placements'], message: 'marks 和 placements 只能用一种' });
    if (!unique(value.placements.map(item => item.variant_id))) ctx.addIssue({ code: 'custom', path: ['placements'], message: '同一款式只能有一条 placements' });
  });
export const StylePresetShape = z.object({
  format: z.literal(1), name: text(24), summary: text(80), dimension: StyleDimensionId,
  applies_to: z.array(AssetCategory).min(1).max(5).refine(unique, '适用类别不可重复'),
  /** Presets of one dimension that share a group exclude each other (for example two whole-face makeup looks). */
  group: slug.optional(),
  provides: traits(6), requires: traits(4), excludes: traits(6), claims: traits(4), needs_visible: traits(4),
  replaces: z.array(z.enum(['casting', 'medium_rotation', 'framing'])).max(3).refine(unique, 'replaces 不可重复').default([]),
  prompt: StyleFragment,
  by_category: z.object({ person: StyleFragment, animal: StyleFragment, object: StyleFragment, scene: StyleFragment, general: StyleFragment }).partial().strict().optional(),
  claim_overrides: z.array(z.object({ when: StyleTrait, prompt: StyleFragment }).strict()).max(4).default([]),
  variants: z.array(StylePresetVariant).max(8).default([]),
  designer_note_zh: text(400).optional(),
  post_pass: StylePostPass.optional(),
  ui: z.object({ hint: text(160), confirm_zh: text(300).optional(), cost_note: text(120).optional() }).strict(),
}).strict();
/** The cross-field rules of a definition; custom presets add their own on top (style-preset-library.ts). */
export function refineStylePresetDefinition(value: z.infer<typeof StylePresetShape>, ctx: z.RefinementCtx): void {
  const dimension = STYLE_DIMENSIONS[value.dimension];
  for (const category of value.applies_to) if (!dimension.applies_to.includes(category)) ctx.addIssue({ code: 'custom', path: ['applies_to'], message: `${dimension.label}不适用于 ${category}` });
  if (!unique(value.variants.map(item => item.id))) ctx.addIssue({ code: 'custom', path: ['variants'], message: '变体 id 不可重复' });
  if (!unique(value.claim_overrides.map(item => item.when))) ctx.addIssue({ code: 'custom', path: ['claim_overrides'], message: '同一占位只能有一条改写' });
  for (const key of Object.keys(value.by_category ?? {})) if (!(value.applies_to as readonly string[]).includes(key)) ctx.addIssue({ code: 'custom', path: ['by_category', key], message: `${key} 不在适用类别内` });
  if (value.dimension === 'custom' && value.post_pass) ctx.addIssue({ code: 'custom', path: ['post_pass'], message: '自由补充不能带后处理' });
  if (value.post_pass) {
    const known = new Set(value.variants.map(item => item.id));
    value.post_pass.placements.forEach((item, index) => { if (!known.has(item.variant_id)) ctx.addIssue({ code: 'custom', path: ['post_pass', 'placements', index, 'variant_id'], message: `款式 ${item.variant_id} 不在 variants 里` }); });
    if (value.post_pass.placements.length && value.post_pass.placements.length !== value.variants.length) ctx.addIssue({ code: 'custom', path: ['post_pass', 'placements'], message: '每个款式都要有一条 placements' });
  }
  if (value.provides.some(item => value.excludes.includes(item))) ctx.addIssue({ code: 'custom', path: ['excludes'], message: '不能排除自己提供的特征' });
  if (value.requires.some(item => value.excludes.includes(item))) ctx.addIssue({ code: 'custom', path: ['requires'], message: '不能同时要求并排除同一特征' });
}
export const StylePresetDefinition = StylePresetShape.superRefine(refineStylePresetDefinition);
export type StylePresetDefinition = z.infer<typeof StylePresetDefinition>;
export type StylePresetDefinitionInput = z.input<typeof StylePresetDefinition>;

/** Where a preset comes from: the platform's own catalog, or (phase 2) written by the user, by an agent, drafted by the AI, or copied from another preset. */
export const STYLE_PRESET_SOURCES = ['builtin', 'manual', 'agent', 'ai_draft', 'copy'] as const;
export const StylePresetSource = z.enum(STYLE_PRESET_SOURCES);
export type StylePresetSource = z.infer<typeof StylePresetSource>;
export const STYLE_SOURCE_LABELS: Readonly<Record<StylePresetSource, string>> = { builtin: '内置', manual: '我的', agent: '智能体创建', ai_draft: 'AI 起草', copy: '复制自内置' };
/** The label of a source tag; a copy of a custom preset is just "我的副本". */
export const styleSourceLabel = (source: StylePresetSource, copyOf?: string | null): string => source === 'copy' && copyOf && !copyOf.startsWith('builtin.') ? '我的副本' : STYLE_SOURCE_LABELS[source];

/** `variant_ids` limits the rotation to some of the preset's styles (phase 2, "只用其中几款"); without it every style rotates. */
export const StylePresetSelection = z.object({ preset_id: presetId, revision: z.number().int().positive().optional(), variant_ids: z.array(slug).min(1).max(8).refine(unique, '款式不可重复').optional() }).strict();
export type StylePresetSelection = z.infer<typeof StylePresetSelection>;
/** The selection field of a candidate request: at most one entry per preset, at most STYLE_PRESETS_PER_BATCH_MAX. */
export const styleSelections = z.array(StylePresetSelection).max(STYLE_PRESETS_PER_BATCH_MAX).refine(items => unique(items.map(item => item.preset_id)), '风格预设不可重复');
/** What a batch read-back says about the presets it froze. `dimension` is a plain string so later dimensions need no contract change. */
export const StyleBatchPreset = z.object({ preset_id: presetId, revision: z.number().int().positive(), name: z.string(), dimension: z.string(), variant_ids: z.array(slug).max(8).optional() }).strict();
export type StyleBatchPreset = z.infer<typeof StyleBatchPreset>;

const str = z.string(), strs = z.array(z.string());
/** List shape: the rules without the text. Everything the page needs to disable, replace and explain a choice before it asks the Runtime. */
export const StylePresetSummary = z.object({
  preset_id: presetId, revision: z.number().int().positive(), origin: z.enum(['builtin', 'custom']), name: str, summary: str, dimension: str,
  applies_to: z.array(AssetCategory), group: str.optional(),
  provides: strs, requires: strs, excludes: strs, claims: strs, needs_visible: strs, replaces: strs,
  /** `accent` (only present on a mark preset): its edit merges into the one edit of the batch, so it can stand beside another post-pass preset. */
  variant_count: z.number().int().nonnegative(), post_pass: z.object({ label_zh: str, accent: z.literal(true).optional() }).strict().nullable(),
  /** The rotating styles by id and label (phase 2): the page lists them so a batch can use only some of them. */
  variants: z.array(z.object({ id: str, label: str }).strict()).max(8),
  /** Longest English / Chinese line this preset can add to one candidate prompt, for the length budget. */
  size: z.object({ en_chars: z.number().int().nonnegative(), zh_chars: z.number().int().nonnegative() }).strict(),
  ui: z.object({ hint: str, confirm_zh: str.optional(), cost_note: str.optional() }).strict(),
  status: z.enum(['active', 'disabled']),
  /** The date a trial batch confirmed the preset; null shows as 实验性 on the page. */
  verified_at: str.nullable(),
  /** Phase 2 (fields only added): who made the preset, its version (the same number as `revision`), whether it is switched off or archived, and where a copy came from. */
  source: StylePresetSource, version: z.number().int().positive(), disabled: z.boolean(), archived: z.boolean(), copy_of: str.optional(), updated_at: str.nullable(),
}).strict();
export type StylePresetSummary = z.infer<typeof StylePresetSummary>;
export const StylePresetView = StylePresetSummary.extend({ definition: StylePresetDefinition, definition_sha256: sha256 }).strict();
export type StylePresetView = z.infer<typeof StylePresetView>;
export const StylePresetListResponse = z.object({ presets: z.array(StylePresetSummary) }).strict();
export type StylePresetListResponse = z.infer<typeof StylePresetListResponse>;
export const StylePresetListQuery = z.object({ category: AssetCategory.optional(), dimension: z.string().max(40).optional(), include_disabled: z.enum(['true', 'false']).default('false'),
  source: StylePresetSource.optional() }).strict();
export type StylePresetListQuery = z.input<typeof StylePresetListQuery>;
export const StylePresetGetQuery = z.object({ revision: z.coerce.number().int().positive().optional() }).strict();
export type StylePresetGetQuery = z.input<typeof StylePresetGetQuery>;

export const StyleResolveInput = z.object({
  category: AssetCategory, count: z.number().int().min(1),
  style_presets: styleSelections.default([]), realism: z.boolean().optional(),
  mode: z.enum(['style', 'variations', 'rotation']).default('style'), reference: z.boolean().default(false),
  appearance_brief: z.string().max(1000).optional(), guidance_note: z.string().max(1000).optional(),
  preference_features: z.array(z.object({ dimension: text(40), value: text(120) }).strict()).max(18).optional(),
  variation_dimensions: z.array(text(40)).max(6).optional(),
}).strict();
export type StyleResolveInput = z.input<typeof StyleResolveInput>;

const conflict = z.object({ code: str, preset_ids: strs, message: str, fix: str }).strict();
const warning = z.object({ code: str, message: str }).strict();
export const StyleResolution = z.object({
  ok: z.boolean(), category: AssetCategory,
  presets: z.array(z.object({ preset_id: presetId, revision: z.number().int().positive(), name: str, dimension: str, source: z.enum(['selected', 'legacy_realism']), variant_ids: z.array(slug).optional() }).strict()),
  locked_traits: strs, conflicts: z.array(conflict), warnings: z.array(warning),
  framing: z.object({ en: str, zh: str }).strict().nullable(),
  cost: z.object({ base_images: z.number().int().nonnegative(), edit_images: z.number().int().nonnegative(), designer_calls: z.number().int().nonnegative() }).strict(),
  /** Only the Runtime fills this (it holds the text): one example candidate prompt block, and which variants the first candidates would wear (illustrative until submitted). */
  preview: z.object({ en_block: str, zh_block: str, slots: z.array(z.object({ index: z.number().int().positive(), styles: z.array(z.object({ preset_id: str, preset: str, variant_id: str, variant: str }).strict()) }).strict()) }).strict().optional(),
}).strict();
export type StyleResolution = z.infer<typeof StyleResolution>;
export type StyleConflict = z.infer<typeof conflict>;

// ---------------------------------------------------------------------------------------------------------------- the rules

const FRAMING_PARTS: Readonly<Record<string, readonly [string, string]>> = {
  face: ['face', '脸'], eyes: ['eyes', '眼睛'], ears: ['ears', '耳朵'], neck: ['neckline', '颈部'], hands: ['hands', '双手'], hair: ['hairstyle', '发型'],
};
/** The tightest shot that still shows every part the selected presets need to see; null when none needs a part. */
export function styleFraming(visible: Iterable<string>): { en: string; zh: string } | null {
  const parts = new Set(visible);
  if (!parts.size) return null;
  const shot = parts.has('full-body') ? ['full-length view of the whole figure', '全身像'] : parts.has('hands') ? ['half-length shot from the waist upward', '腰部以上的半身像']
    : parts.has('neck') ? ['medium close-up from the chest upward', '胸部以上的中近景'] : ['close-up portrait from the shoulders upward', '肩部以上的近景'];
  const listed = Object.keys(FRAMING_PARTS).filter(key => parts.has(key));
  if (!listed.length) return { en: `Framing: ${shot[0]}.`, zh: `构图：${shot[1]}。` };
  const english = listed.map(key => FRAMING_PARTS[key]![0]), chinese = listed.map(key => FRAMING_PARTS[key]![1]);
  return { en: `Framing: ${shot[0]}; ${english.length > 1 ? `${english.slice(0, -1).join(', ')} and ${english.at(-1)}` : english[0]} clearly visible.`, zh: `构图：${shot[1]}，${chinese.join('、')}清楚可见。` };
}

export type StyleRule = StylePresetSummary;
type Chosen = { rule: StyleRule; source: 'selected' | 'legacy_realism'; variant_ids?: string[] };
const quote = (rule: Pick<StyleRule, 'name'>) => `「${rule.name}」`;
const categoryLabels = (categories: readonly string[]) => categories.map(item => ({ person: '人物', animal: '动物', object: '物品', scene: '场景', general: '通用' } as Record<string, string>)[item] ?? item).join('、');
const MEDIA_WORDS = /动漫|二次元|插画|卡通|3D|三维|水彩|油画|漫画|anime|cartoon|illustration/i;
/** Short name table for "feature point vs preset dimension" overlap; only a hint, never a refusal. */
const PREFERENCE_WORDS: Readonly<Record<string, RegExp>> = {
  skin: /肤|皮肤|质感|毛孔/, face: /妆|眼影|眼线|亮片|痣|雀斑|点缀/, accessory: /首饰|配饰|饰品|项链|耳饰|耳环|发饰|发夹/, lighting: /光线|光影|打光|逆光|灯光/,
  color: /色调|调色|色彩|滤镜|饱和/, medium: /画风|媒介|风格|渲染/, genre: /题材|国风|赛博|复古/,
};

/**
 * The pure stacking check shared by the Runtime (which refuses a bad batch with a 422) and the page (which greys out and replaces). It decides nothing that needs the
 * text: conflicts, warnings, the shot that shows every accent, locked features and the cost. The Runtime adds the `preview` from its catalog.
 */
export function resolveStyleSelection(rules: readonly StyleRule[], input: StyleResolveInput): Omit<StyleResolution, 'preview'> {
  const category = input.category, mode = input.mode ?? 'style', reference = input.reference ?? false, count = input.count;
  const byId = new Map(rules.map(rule => [rule.preset_id, rule] as const));
  const conflicts: StyleConflict[] = [], warnings: Array<{ code: string; message: string }> = [];
  const refuse = (code: string, ids: string[], message: string, fix: string) => conflicts.push({ code, preset_ids: ids, message, fix });
  const chosen: Chosen[] = [], seen = new Set<string>();
  for (const selection of input.style_presets ?? []) {
    if (seen.has(selection.preset_id)) { refuse('DUPLICATE_PRESET', [selection.preset_id], `风格预设重复：${selection.preset_id}`, '每个预设只选一次。'); continue; }
    seen.add(selection.preset_id);
    const rule = byId.get(selection.preset_id);
    if (!rule) { refuse('UNKNOWN_PRESET', [selection.preset_id], `没有这个风格预设：${selection.preset_id}`, '用 acp style-preset list 查看可用预设。'); continue; }
    if (rule.disabled || rule.status === 'disabled') { refuse('PRESET_DISABLED', [rule.preset_id], `${quote(rule)}已${rule.archived ? '归档' : '停用'}，不能用于新的批次`, `换一个预设，或在风格库里${rule.archived ? '恢复' : '启用'}它。`); continue; }
    if (selection.revision !== undefined && selection.revision !== rule.revision)
      refuse('REVISION_CHANGED', [rule.preset_id], `${quote(rule)}已更新到第 ${rule.revision} 版，请求里是第 ${selection.revision} 版`, '去掉 revision 字段，或改用当前版本。');
    if (selection.variant_ids) {
      const known = new Set(rule.variants.map(item => item.id)), unknown = selection.variant_ids.filter(item => !known.has(item));
      if (!rule.variants.length) refuse('NO_VARIANTS', [rule.preset_id], `${quote(rule)}没有可挑选的款式`, '去掉 variant_ids。');
      else if (unknown.length) refuse('UNKNOWN_VARIANT', [rule.preset_id], `${quote(rule)}没有这些款式：${unknown.join('、')}`, `可用款式：${rule.variants.map(item => item.id).join('、')}。`);
    }
    chosen.push({ rule, source: 'selected', ...(selection.variant_ids ? { variant_ids: selection.variant_ids } : {}) });
  }
  if (input.realism === true && !seen.has(REALISM_PRESET_ID)) {
    const rule = byId.get(REALISM_PRESET_ID);
    if (rule) chosen.push({ rule, source: 'legacy_realism' });
    else refuse('UNKNOWN_PRESET', [REALISM_PRESET_ID], '真人质感预设不可用', '用 acp style-preset list 查看可用预设。');
  }
  if (chosen.length > STYLE_PRESETS_PER_BATCH_MAX) refuse('TOO_MANY_PRESETS', chosen.map(item => item.rule.preset_id), `一批最多 ${STYLE_PRESETS_PER_BATCH_MAX} 个风格预设，现在选了 ${chosen.length} 个`, '去掉几个预设。');
  // Applicability first; the later checks only look at what can be used for this category.
  const usable: Chosen[] = [];
  for (const item of chosen) {
    const dimension = styleDimension(item.rule.dimension);
    if (!dimension) { refuse('UNKNOWN_DIMENSION', [item.rule.preset_id], `${quote(item.rule)}的维度「${item.rule.dimension}」不在注册表里`, '换一个预设。'); continue; }
    if (!item.rule.applies_to.includes(category) || !dimension.applies_to.includes(category)) {
      refuse('NOT_APPLICABLE', [item.rule.preset_id], `${item.rule.name}只用于${categoryLabels(item.rule.applies_to.filter(value => dimension.applies_to.includes(value)))}`, `${categoryLabels([category])}类不选「${item.rule.name}」。`);
      continue;
    }
    usable.push(item);
  }
  const dimensions = new Map<string, Chosen[]>();
  for (const item of usable) dimensions.set(item.rule.dimension, [...dimensions.get(item.rule.dimension) ?? [], item]);
  const reported = new Set<string>();
  const pair = (a: StyleRule, b: StyleRule) => [a.preset_id, b.preset_id].sort().join('|');
  for (const [id, items] of dimensions) {
    const dimension = styleDimension(id)!;
    if (dimension.mode === 'single' && items.length > 1) {
      refuse('SAME_DIMENSION', items.map(item => item.rule.preset_id), `${items.map(item => quote(item.rule)).join('和')}同属${dimension.label}，只能选一个`, `去掉其中一个，只留一个${dimension.label}预设。`);
      for (const a of items) for (const b of items) reported.add(pair(a.rule, b.rule));
    } else if (dimension.mode === 'multi' && items.length > dimension.max) {
      refuse('DIMENSION_FULL', items.map(item => item.rule.preset_id), `${dimension.label}最多选 ${dimension.max} 个，现在选了 ${items.length} 个`, `去掉 ${items.length - dimension.max} 个${dimension.label}预设。`);
    }
    const groups = new Map<string, Chosen[]>();
    for (const item of items) if (item.rule.group) groups.set(item.rule.group, [...groups.get(item.rule.group) ?? [], item]);
    for (const members of groups.values()) if (members.length > 1) {
      refuse('GROUP_EXCLUSIVE', members.map(item => item.rule.preset_id), `${members.map(item => quote(item.rule)).join('和')}不能同时使用（同一类，只能选一个）`, '去掉其中一个。');
      for (const a of members) for (const b of members) reported.add(pair(a.rule, b.rule));
    }
  }
  const provided = (rule: StyleRule) => new Set(rule.provides);
  // What a preset carries for the exclusion check: the features it provides and the placements it claims (a tag on either side counts).
  const carried = (rule: StyleRule) => new Set([...rule.provides, ...rule.claims]);
  for (const a of usable) for (const b of usable) {
    if (a === b || reported.has(pair(a.rule, b.rule))) continue;
    if (a.rule.excludes.some(item => carried(b.rule).has(item)) || b.rule.excludes.some(item => carried(a.rule).has(item))) {
      const [x, y] = a.rule.excludes.some(item => carried(b.rule).has(item)) ? [a.rule, b.rule] : [b.rule, a.rule];
      refuse('TRAIT_EXCLUDED', [x.preset_id, y.preset_id], `${quote(x)}和${quote(y)}冲突，不能一起用`, `去掉${quote(y)}，或去掉${quote(x)}。`);
      reported.add(pair(a.rule, b.rule));
    }
  }
  const lockedTraits = new Set<string>();
  for (const a of usable) for (const required of a.rule.requires) {
    const home = TRAIT_HOME[required], others = usable.filter(item => item !== a && (!home || item.rule.dimension === home));
    if (home && others.length) {
      if (!others.some(item => provided(item.rule).has(required)) && !others.some(item => reported.has(pair(a.rule, item.rule))))
        refuse('REQUIRES_UNMET', [a.rule.preset_id, ...others.map(item => item.rule.preset_id)], `${quote(a.rule)}需要「${required}」，与${others.map(item => quote(item.rule)).join('、')}冲突`, `去掉${others.map(item => quote(item.rule)).join('、')}，或去掉${quote(a.rule)}。`);
    } else if (!usable.some(item => item !== a && provided(item.rule).has(required))) lockedTraits.add(required);
  }
  // Presets with a post-pass merge into ONE edit per candidate, however many of them are selected (design doc 4.5): the cost below is one edit per candidate. The mark presets
  // (`accent`) add their sentence to whatever template the batch has; two presets that each bring a whole-image template cannot merge, so only one of those is allowed.
  const posts = usable.filter(item => item.rule.post_pass), bases = posts.filter(item => !item.rule.post_pass!.accent);
  if (bases.length > 1) refuse('TOO_MANY_POST_PASS', bases.map(item => item.rule.preset_id), `${bases.map(item => quote(item.rule)).join('和')}都带整张图的后处理，不能合并；一批最多一个`, '去掉其中一个。');
  if (reference) for (const item of usable) if (item.rule.dimension === 'camera')
    refuse('REFERENCE_CAMERA', [item.rule.preset_id], `${quote(item.rule)}是镜头与构图预设，沿所选图片继续设计时改不了构图`, '去掉这个预设，或不选参考图。');
  const visible = new Set(usable.flatMap(item => item.rule.needs_visible)), framing = styleFraming(visible);
  const length = usable.reduce((sum, item) => sum + item.rule.size.en_chars, 0) + (framing?.en.length ?? 0);
  if (length > STYLE_PROMPT_BUDGET.hard) refuse('BUDGET_EXCEEDED', usable.map(item => item.rule.preset_id), `所选预设给每张图加的英文文字约 ${length} 字符，超过 ${STYLE_PROMPT_BUDGET.hard} 的上限`, '去掉几个预设。');
  else if (length > STYLE_PROMPT_BUDGET.soft) warnings.push({ code: 'LONG_PROMPT', message: `所选预设给每张图加的文字约 ${length} 字符，叠加较多，效果可能互相稀释。` });
  if (usable.length > 5) warnings.push({ code: 'MANY_PRESETS', message: `一批叠加了 ${usable.length} 个预设，效果可能互相稀释。` });
  const withPart = (part: string) => usable.filter(item => item.rule.needs_visible.includes(part));
  if (withPart('eyes').length > 1) warnings.push({ code: 'EYES_CROWDED', message: `${withPart('eyes').map(item => quote(item.rule)).join('和')}都在眼周，眼周可能显得杂乱。` });
  if (visible.has('full-body') && (visible.has('eyes') || visible.has('ears'))) warnings.push({ code: 'FRAMING_FAR', message: '全身构图时眼妆、耳饰这类小细节看不清，建议用胸像近景。' });
  if (usable.some(item => item.rule.provides.includes('monochrome')) && usable.some(item => ['face', 'accessory'].includes(item.rule.dimension)))
    warnings.push({ code: 'MONOCHROME_ACCENT', message: '黑白调色下，点缀的颜色看不出来。' });
  if (reference) for (const item of usable) if (item.rule.dimension === 'medium') warnings.push({ code: 'MEDIUM_OVER_REFERENCE', message: `${quote(item.rule)}的画风优先于参考图的媒介，人物可能明显改变。` });
  for (const item of usable) {
    const styles = item.variant_ids?.length ?? item.rule.variant_count;
    if (styles > 1 && styles < count) warnings.push({ code: 'VARIANT_REUSE', message: `${quote(item.rule)}${item.variant_ids ? '只用' : '有'} ${styles} 款样式，本批 ${count} 张，样式会重复使用。` });
  }
  const guidance = input.guidance_note ?? '';
  if (guidance && (lockedTraits.has('photographic') || usable.some(item => item.rule.provides.includes('photographic'))) && MEDIA_WORDS.test(guidance))
    warnings.push({ code: 'GUIDANCE_CONFLICT', message: '补充说明里写了与写实摄影相反的画风；本批按所选预设生成，要按说明来，请取消对应预设。' });
  for (const tag of input.preference_features ?? []) for (const item of usable) {
    const pattern = PREFERENCE_WORDS[item.rule.dimension];
    if (pattern?.test(tag.dimension)) warnings.push({ code: 'PREFERENCE_OVERRIDDEN', message: `特征点「${tag.dimension}：${tag.value}」与${quote(item.rule)}同属一个方面，已被预设覆盖。` });
  }
  for (const name of input.variation_dimensions ?? []) for (const item of usable) {
    const dimension = styleDimension(item.rule.dimension)!;
    if (name === dimension.label || name === item.rule.name) warnings.push({ code: 'DIFF_OVERLAP', message: `差分维度「${name}」与${quote(item.rule)}重名，两边都会生效。` });
  }
  const sorted = [...usable].sort((a, b) => styleDimension(a.rule.dimension)!.order - styleDimension(b.rule.dimension)!.order || a.rule.preset_id.localeCompare(b.rule.preset_id));
  return {
    ok: conflicts.length === 0, category,
    presets: sorted.map(item => ({ preset_id: item.rule.preset_id, revision: item.rule.revision, name: item.rule.name, dimension: item.rule.dimension, source: item.source, ...(item.variant_ids ? { variant_ids: item.variant_ids } : {}) })),
    locked_traits: [...lockedTraits].sort(), conflicts, warnings, framing,
    cost: { base_images: count, edit_images: posts.length ? count : 0, designer_calls: mode === 'style' ? Math.ceil(count / STYLE_DESIGN_CHUNK) : mode === 'variations' ? 1 : 0 },
  };
}

/** The refusal text of a failed resolution: one message listing every conflict, and one fix that names what to remove. */
export function describeStyleConflicts(resolution: Pick<StyleResolution, 'conflicts'>): { message: string; fix: string } {
  const first = resolution.conflicts[0];
  return { message: resolution.conflicts.map(item => item.message).join('；'), fix: first ? first.fix : '检查所选风格预设。' };
}

export type StyleToggle = { kind: 'free' | 'replace' | 'blocked'; remove: string[]; reason: string | null };
/**
 * What happens when the page adds `candidate` to `selected`: free; replace the selected ones it collides with (the page asks, then offers an undo); or blocked
 * (not applicable, batch full, camera with a reference ...).
 */
export function toggleStylePreset(rules: readonly StyleRule[], selected: readonly string[], candidate: string, context: Pick<StyleResolveInput, 'category' | 'count'> & Partial<Pick<StyleResolveInput, 'reference' | 'mode'>>): StyleToggle {
  const base = { category: context.category, count: context.count, reference: context.reference ?? false, mode: context.mode ?? 'style' };
  const attempt = (ids: readonly string[]) => resolveStyleSelection(rules, { ...base, style_presets: ids.map(preset_id => ({ preset_id })) });
  const first = attempt([...selected, candidate]);
  if (first.ok) return { kind: 'free', remove: [], reason: null };
  // Replacing only settles a collision with a choice already made; a full dimension, a full batch, the length budget and a choice the category cannot use stay blocked.
  const replaceable = new Set(['SAME_DIMENSION', 'GROUP_EXCLUSIVE', 'TRAIT_EXCLUDED', 'REQUIRES_UNMET', 'TOO_MANY_POST_PASS']);
  const own = first.conflicts.filter(item => item.preset_ids.includes(candidate));
  // Take out what the candidate collides with first, then judge again: swapping the light of a full batch is a replacement, not "batch full" (review 2026-11-08).
  const involved = new Set(own.filter(item => replaceable.has(item.code)).flatMap(item => item.preset_ids));
  const remove = selected.filter(id => id !== candidate && involved.has(id));
  if (!remove.length) return { kind: 'blocked', remove: [], reason: describeStyleConflicts({ conflicts: own.length ? own : first.conflicts }).message };
  const second = attempt([...selected.filter(id => !remove.includes(id)), candidate]);
  if (second.ok) {
    const names = remove.map(id => rules.find(rule => rule.preset_id === id)?.name ?? id);
    return { kind: 'replace', remove, reason: `替换${names.map(name => `「${name}」`).join('、')}？` };
  }
  return { kind: 'blocked', remove: [], reason: describeStyleConflicts(second).message };
}
