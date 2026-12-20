import { CustomStylePresetDefinition, STYLE_DIMENSIONS, STYLE_DIMENSION_GROUPS, STYLE_DIMENSION_IDS, lintStylePreset, styleSourceLabel, type AssetCategory, type StyleDimensionGroup, type StyleDimensionId,
  type StyleLintItem, type StyleLintable, type StylePresetSummary, type StyleTrait } from '@acp/contract/assets';

/**
 * Model of the 风格库 page (docs/plans/style-preset-library-20261108.md 7.4): which presets a filter shows, the group → dimension tree with counts, the blank definition of a
 * new preset, and the one check the form runs while the user types. The check is the contract's own (`lintStylePreset` and the custom-preset schema), the code the Runtime runs
 * again before it saves, so the form never promises a save the Runtime would refuse.
 */
export type SourceFilter = 'active' | 'builtin' | 'mine' | 'ai' | 'inactive';
export const SOURCE_FILTERS: ReadonlyArray<{ value: SourceFilter; label: string }> = [
  { value: 'active', label: '全部' }, { value: 'builtin', label: '内置' }, { value: 'mine', label: '我的' }, { value: 'ai', label: 'AI 起草' }, { value: 'inactive', label: '已停用 / 已归档' },
];
export type LibraryFilter = { source: SourceFilter; search: string; category: AssetCategory | 'all'; group: StyleDimensionGroup | 'all'; dimension: string };
export const BLANK_FILTER: LibraryFilter = { source: 'active', search: '', category: 'all', group: 'all', dimension: 'all' };

export const isInactive = (rule: Pick<StylePresetSummary, 'disabled' | 'archived' | 'status'>): boolean => rule.disabled || rule.archived || rule.status === 'disabled';
export const isGlamour = (rule: Pick<StylePresetSummary, 'provides'>): boolean => rule.provides.includes('glamour');
export const isMine = (rule: Pick<StylePresetSummary, 'source'>): boolean => rule.source === 'manual' || rule.source === 'agent' || rule.source === 'copy';

const inSource = (rule: StylePresetSummary, source: SourceFilter): boolean => {
  if (source === 'inactive') return isInactive(rule);
  if (isInactive(rule)) return false;
  return source === 'active' || (source === 'builtin' ? rule.source === 'builtin' : source === 'mine' ? isMine(rule) : rule.source === 'ai_draft');
};
const matchesSearch = (rule: StylePresetSummary, search: string): boolean => {
  const needle = search.trim().toLowerCase();
  return !needle || [rule.name, rule.summary, rule.ui.hint, STYLE_DIMENSIONS[rule.dimension as StyleDimensionId]?.label ?? rule.dimension].some(text => text.toLowerCase().includes(needle));
};

/** The presets a filter shows, in the order of the dimension registry and then by name. */
export function filterLibrary(rules: readonly StylePresetSummary[], filter: LibraryFilter): StylePresetSummary[] {
  return rules.filter(rule => inSource(rule, filter.source) && (filter.category === 'all' || rule.applies_to.includes(filter.category)) && matchesSearch(rule, filter.search)
    && (filter.group === 'all' || STYLE_DIMENSIONS[rule.dimension as StyleDimensionId]?.group === filter.group) && (filter.dimension === 'all' || rule.dimension === filter.dimension))
    .sort((a, b) => (STYLE_DIMENSIONS[a.dimension as StyleDimensionId]?.order ?? 99) - (STYLE_DIMENSIONS[b.dimension as StyleDimensionId]?.order ?? 99) || a.name.localeCompare(b.name, 'zh-CN'));
}

export type TreeNode = { group: StyleDimensionGroup; label: string; count: number; dimensions: Array<{ id: string; label: string; count: number }> };
/** The group → dimension tree with how many presets each holds under the source / search / category filter (the group and dimension picks themselves do not change the counts). */
export function libraryTree(rules: readonly StylePresetSummary[], filter: LibraryFilter): TreeNode[] {
  const visible = filterLibrary(rules, { ...filter, group: 'all', dimension: 'all' }), tree = new Map<StyleDimensionGroup, TreeNode>();
  for (const id of STYLE_DIMENSION_IDS) {
    const dimension = STYLE_DIMENSIONS[id], count = visible.filter(rule => rule.dimension === id).length;
    const node = tree.get(dimension.group) ?? { group: dimension.group, label: STYLE_DIMENSION_GROUPS[dimension.group], count: 0, dimensions: [] };
    node.count += count; node.dimensions.push({ id, label: dimension.label, count }); tree.set(dimension.group, node);
  }
  return [...tree.values()];
}

export const sourceTag = (rule: Pick<StylePresetSummary, 'source' | 'copy_of'>): string => styleSourceLabel(rule.source, rule.copy_of);

/** Chinese names of the closed trait vocabulary, for the advanced part of the form. */
export const TRAIT_LABELS: Readonly<Record<StyleTrait, string>> = {
  photographic: '写实摄影', 'semi-real': '半写实', painterly: '绘画感', illustrated: '插画感', anime: '动漫', '3d': '3D', monochrome: '单色', 'low-key': '低调光', 'high-key': '高调光', warm: '暖调', cool: '冷调', neon: '霓虹',
  mole: '痣', freckle: '雀斑', glitter: '亮片', necklace: '项链', earrings: '耳饰', 'hair-ornament': '发饰', 'hand-jewelry': '手部饰品', 'face-paint': '面部彩绘', face: '脸部', eyes: '眼睛', ears: '耳朵', neck: '颈部', hands: '手部',
  hair: '头发', 'full-body': '全身', youthful_campus: '校园青春', glamour: '性感', chibi: 'Q 版',
};

export type DefinitionDraft = Record<string, unknown> & { name: string; summary: string; dimension: StyleDimensionId; applies_to: AssetCategory[]; prompt: { en: string; zh: string }; ui: { hint: string };
  variants: Array<{ id: string; label: string; en: string; zh: string; unless_claimed?: StyleTrait[] }>; provides: StyleTrait[]; excludes: StyleTrait[]; claims: StyleTrait[]; needs_visible: StyleTrait[] };

/** A blank definition for a new preset; the category decides the first dimension and applies-to. */
export function blankDefinition(dimension: StyleDimensionId = 'lighting', category: AssetCategory = 'person'): DefinitionDraft {
  const allowed = STYLE_DIMENSIONS[dimension].applies_to as readonly AssetCategory[];
  return { format: 1, name: '', summary: '', dimension, applies_to: allowed.includes(category) ? [category] : [allowed[0]!], provides: [], requires: [], excludes: [], claims: [], needs_visible: [], replaces: [],
    prompt: { en: '', zh: '' }, variants: [], claim_overrides: [], ui: { hint: '' } };
}
/** The draft of a preset that already exists (an edit, a copy): its definition as plain data, without anything the form cannot carry (the paid post-pass, taking the casting text over). */
export function draftOf(definition: unknown): DefinitionDraft {
  const copy = structuredClone(definition) as DefinitionDraft & { post_pass?: unknown; replaces?: string[] };
  delete copy.post_pass; copy.replaces = (copy.replaces ?? []).filter(item => item !== 'casting');
  return copy;
}
/** Switching the dimension keeps the text and drops the categories the new dimension does not apply to. */
export function withDimension(draft: DefinitionDraft, dimension: StyleDimensionId): DefinitionDraft {
  const allowed = STYLE_DIMENSIONS[dimension].applies_to as readonly AssetCategory[], kept = draft.applies_to.filter(item => allowed.includes(item));
  return { ...draft, dimension, applies_to: kept.length ? kept : [allowed[0]!] };
}
export function nextVariantId(variants: ReadonlyArray<{ id: string }>): string {
  const taken = new Set(variants.map(item => item.id));
  for (let index = 1; index < 99; index++) if (!taken.has(`style-${index}`)) return `style-${index}`;
  return `style-${Date.now()}`;
}

export type FormCheck = { schema: string[]; errors: StyleLintItem[]; warnings: StyleLintItem[]; ok: boolean; definition: CustomStylePresetDefinition | null };
/** The live check of the form: the custom-preset schema (required fields, lengths, closed lists), then the lint of the same definition (named references, platform rules, advice). */
export function checkDraft(draft: DefinitionDraft): FormCheck {
  const parsed = CustomStylePresetDefinition.safeParse(draft);
  const lint = lintStylePreset(draft as unknown as StyleLintable);
  const schema = parsed.success ? [] : parsed.error.issues.map(issue => `${issuePath(issue.path)}${issue.message}`);
  return { schema, errors: lint.errors, warnings: lint.warnings, ok: parsed.success && lint.errors.length === 0, definition: parsed.success ? parsed.data : null };
}
const FIELD_NAMES: Record<string, string> = { name: '名称', summary: '概述', dimension: '方面', applies_to: '适用类别', prompt: '文字', en: '英文片段', zh: '中文片段', ui: '界面提示', hint: '提示', variants: '款式', label: '款式名',
  id: '款式 id', provides: '特征', excludes: '互斥特征', claims: '占用细节', needs_visible: '需要可见' };
const issuePath = (path: ReadonlyArray<PropertyKey>): string => {
  const names = path.filter(item => typeof item === 'string').map(item => FIELD_NAMES[item as string] ?? item);
  return names.length ? `${names.join(' · ')}：` : '';
};

/** Name of the lint finding's field in the form, used to put the message next to the field. */
export function findingFor(items: readonly StyleLintItem[], prefix: string): StyleLintItem[] { return items.filter(item => item.path === prefix || item.path.startsWith(`${prefix}.`) || item.path.startsWith(`${prefix}[`)); }

/** One line for a preset card: where it applies and how many styles rotate. */
export function cardFacts(rule: StylePresetSummary, labels: Readonly<Record<string, string>>): string {
  const where = rule.applies_to.map(item => labels[item] ?? item).join('、'), styles = rule.variant_count > 1 ? ` · 每张换 ${rule.variant_count} 款` : '';
  return `${where}${styles}`;
}
