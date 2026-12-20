import { REALISM_PRESET_ID, STYLE_DIMENSIONS, STYLE_DIMENSION_GROUPS, describeStyleConflicts, resolveStyleSelection, styleDimensionsFor, styleSourceLabel, type AssetCategory, type StyleDimensionGroup, type StylePresetSummary, type StyleResolution,
  type StyleStackView } from '@acp/contract/assets';

/**
 * 风格预设 picker model: what the generation panel shows and says, derived from the rules the Runtime lists. The stacking checks themselves are the contract's pure
 * functions (shared with the Runtime), so the page greys out, replaces and prices a choice exactly as the Runtime will accept it.
 */
export type PickerDimension = { id: string; label: string; mode: 'single' | 'multi'; max: number; group: StyleDimensionGroup; presets: StylePresetSummary[] };
export type PickerGroup = { id: StyleDimensionGroup; label: string; dimensions: PickerDimension[] };

/** The groups and dimensions that apply to a category and have at least one preset, in prompt order. */
export function pickerGroups(rules: readonly StylePresetSummary[], category: AssetCategory): PickerGroup[] {
  const groups = new Map<StyleDimensionGroup, PickerDimension[]>();
  for (const [id, dimension] of styleDimensionsFor(category)) {
    const presets = rules.filter(rule => rule.dimension === id && rule.applies_to.includes(category) && rule.status === 'active');
    if (presets.length) groups.set(dimension.group, [...groups.get(dimension.group) ?? [], { id, label: dimension.label, mode: dimension.mode, max: dimension.max, group: dimension.group, presets }]);
  }
  return [...groups.entries()].map(([id, dimensions]) => ({ id, label: STYLE_DIMENSION_GROUPS[id], dimensions }));
}

/** The selection a new panel starts with: the presets the last batch froze, or 真人质感 for a batch written before the library that only has the `realism` flag. */
export function carriedSelection(generation: { style_presets?: Array<{ preset_id: string }>; realism?: boolean } | null | undefined, category: AssetCategory): string[] {
  if (generation?.style_presets?.length) return generation.style_presets.map(item => item.preset_id);
  return category === 'person' && generation?.realism === true ? [REALISM_PRESET_ID] : [];
}

/** The tag of a preset with a post-pass: a mark preset (美人痣, 泪痣, 面部亮片) is added by the edit and shares it with the other post-pass presets of the batch; the others bring the edit. */
export const postPassBadge = (postPass: { accent?: true }): string => postPass.accent ? '生成后编辑加上' : '+1次编辑/张';
/** The progress label of the edit step: 质感增强 when the batch has the 真人质感 skin pass, else 后期编辑 (marks only). */
export const enhancementLabel = (generation: { style_presets?: Array<{ preset_id: string }>; realism?: boolean } | null | undefined): string =>
  generation?.realism === true || generation?.style_presets?.some(item => item.preset_id === REALISM_PRESET_ID) ? '质感增强' : '后期编辑';
/** The small tags after a preset's name: 性感 (the adult glamour group), who made it when it is not built in, the per-candidate rotation, the extra paid edit, and 实验性 for a built-in preset no trial batch has confirmed yet. */
export const presetBadges = (rule: StylePresetSummary): string[] => [...rule.provides.includes('glamour') ? ['性感'] : [], ...rule.origin === 'custom' ? [styleSourceLabel(rule.source, rule.copy_of)] : [],
  ...rule.variant_count > 1 ? ['每张不同'] : [], ...rule.post_pass ? [postPassBadge(rule.post_pass)] : [], ...rule.verified_at || rule.origin === 'custom' ? [] : ['实验性']];

/** `variants` limits a rotating preset to some of its styles: the style ids picked for it; a preset without an entry (or with none picked) rotates through all of them. */
export type PickerContext = { category: AssetCategory; count: number; reference: boolean; guidance: string; features: Array<{ dimension: string; value: string }>; variants?: Readonly<Record<string, readonly string[]>> };
/** The selection as a request carries it: ids in the order chosen, with the style subsets that were picked. */
export const selectionOf = (selected: readonly string[], variants: PickerContext['variants'] = {}): Array<{ preset_id: string; variant_ids?: string[] }> =>
  selected.map(preset_id => ({ preset_id, ...(variants[preset_id]?.length ? { variant_ids: [...variants[preset_id]!] } : {}) }));
export function resolveSelection(rules: readonly StylePresetSummary[], selected: readonly string[], context: PickerContext): Omit<StyleResolution, 'preview'> {
  return resolveStyleSelection(rules, { category: context.category, count: Math.max(1, context.count), style_presets: selectionOf(selected, context.variants), mode: 'style', reference: context.reference,
    ...(context.guidance ? { guidance_note: context.guidance } : {}), ...(context.features.length ? { preference_features: context.features } : {}) });
}

/** What the last batch's choice looks like now: which presets can be carried over, which can not (and why), and which were changed since the batch (they are carried at their newest version). */
export type CarriedNotices = { kept: string[]; dropped: Array<{ id: string; name: string; reason: 'disabled' | 'archived' | 'missing' }>; updated: Array<{ id: string; name: string; from: number; to: number }>; variants: Record<string, string[]> };
export function carriedNotices(generation: { style_presets?: Array<{ preset_id: string; revision?: number; name?: string; variant_ids?: string[] }>; realism?: boolean } | null | undefined, category: AssetCategory,
  all: readonly StylePresetSummary[]): CarriedNotices {
  const byId = new Map(all.map(rule => [rule.preset_id, rule])), frozen = new Map((generation?.style_presets ?? []).map(item => [item.preset_id, item]));
  const out: CarriedNotices = { kept: [], dropped: [], updated: [], variants: {} };
  for (const id of carriedSelection(generation, category)) {
    const rule = byId.get(id), batch = frozen.get(id), name = rule?.name ?? batch?.name ?? id;
    if (!rule) out.dropped.push({ id, name, reason: 'missing' });
    else if (rule.archived) out.dropped.push({ id, name, reason: 'archived' });
    else if (rule.disabled || rule.status === 'disabled') out.dropped.push({ id, name, reason: 'disabled' });
    else {
      out.kept.push(id);
      if (batch?.revision !== undefined && batch.revision !== rule.revision) out.updated.push({ id, name, from: batch.revision, to: rule.revision });
      const styles = (batch?.variant_ids ?? []).filter(variant => rule.variants.some(item => item.id === variant));
      if (styles.length) out.variants[id] = styles;
    }
  }
  return out;
}
const DROPPED_REASON: Record<CarriedNotices['dropped'][number]['reason'], string> = { disabled: '已停用', archived: '已归档', missing: '已不存在' };
export const droppedText = (items: CarriedNotices['dropped']): string[] => (['disabled', 'archived', 'missing'] as const).flatMap(reason => {
  const names = items.filter(item => item.reason === reason).map(item => item.name);
  return names.length ? [`上一批用过的预设「${names.join('」「')}」${DROPPED_REASON[reason]}，已从选择中移出。`] : [];
});
export const updatedText = (items: CarriedNotices['updated']): string[] => items.map(item => `「${item.name}」已更新到第 ${item.to} 版（上一批用的是第 ${item.from} 版），本批使用最新版。`);

/** Applying a 常用组合: the members that can be used now (in the stack's order), what was skipped, and whether the rest stacks. */
export type StackApplication = { ok: true; ids: string[]; variants: Record<string, string[]>; skipped: string[] } | { ok: false; message: string };
export function applyStack(rules: readonly StylePresetSummary[], stack: StyleStackView, context: Omit<PickerContext, 'variants'>): StackApplication {
  const byId = new Map(rules.map(rule => [rule.preset_id, rule])), usable = stack.items.filter(item => byId.get(item.preset_id)?.applies_to.includes(context.category)), skipped = stack.items.filter(item => !usable.includes(item)).map(item => item.preset_id);
  if (!usable.length) return { ok: false, message: `「${stack.name}」里的预设现在都用不了（已停用、不存在或不适用这个类别）。` };
  const variants: Record<string, string[]> = {};
  for (const item of usable) {
    const known = new Set(byId.get(item.preset_id)!.variants.map(style => style.id)), styles = (item.variant_ids ?? []).filter(style => known.has(style));
    if (styles.length) variants[item.preset_id] = styles;
  }
  const ids = usable.map(item => item.preset_id), resolution = resolveSelection(rules, ids, { ...context, variants });
  if (!resolution.ok) { const { message, fix } = describeStyleConflicts(resolution); return { ok: false, message: `${message}。${fix}` }; }
  return { ok: true, ids, variants, skipped };
}

/** The default-casting sentence of the confirmation applies unless a preset (today 真人质感) takes the casting over. */
export const castingReplaced = (rules: readonly StylePresetSummary[], selected: readonly string[]): boolean => rules.some(rule => selected.includes(rule.preset_id) && rule.replaces.includes('casting'));

/** One line per selected preset for the confirmation: its own wording (the 真人质感 line keeps the original sentence), then the extra paid edit it brings. */
export function confirmationLines(rules: readonly StylePresetSummary[], resolution: Omit<StyleResolution, 'preview'>): string[] {
  const byId = new Map(rules.map(rule => [rule.preset_id, rule])), posts = resolution.presets.filter(item => byId.get(item.preset_id)?.post_pass);
  const lines = resolution.presets.map(item => {
    const rule = byId.get(item.preset_id)!;
    // Presets with a post-pass merge into ONE edit per candidate: the first one says the edit (and its cost) once, the others only say they join it.
    const post = !rule.post_pass ? '' : posts.length > 1 ? item === posts[0] ? `生成后每张只做一次合并的图片编辑（${posts.map(entry => byId.get(entry.preset_id)!.name).join('、')}），另提交 ${resolution.cost.edit_images} 张云端图片编辑。` : '这一项并入同一次编辑，不另外增加图片编辑。'
      : `生成后每张再做一次${rule.post_pass.label_zh}，另提交 ${resolution.cost.edit_images} 张云端图片编辑。`;
    return `${rule.ui.confirm_zh ?? `${rule.name}：${rule.ui.hint}`}${post}`;
  });
  if (resolution.framing) lines.push(resolution.framing.zh);
  for (const warning of resolution.warnings) lines.push(`提醒：${warning.message}`);
  return lines;
}

/** "真人质感→皮肤" style effect lines of the expanded overlay panel. */
export function effectLines(rules: readonly StylePresetSummary[], resolution: Omit<StyleResolution, 'preview'>): string[] {
  const byId = new Map(rules.map(rule => [rule.preset_id, rule]));
  return resolution.presets.map(item => {
    const rule = byId.get(item.preset_id)!;
    return `${rule.name}→${STYLE_DIMENSIONS[rule.dimension as keyof typeof STYLE_DIMENSIONS]?.label ?? rule.dimension}${resolution.locked_traits.includes('photographic') && rule.requires.includes('photographic') ? '（本批全部写实摄影）' : ''}`;
  });
}

export function costText(rules: readonly StylePresetSummary[], resolution: Pick<StyleResolution, 'cost' | 'presets'>): string {
  const byId = new Map(rules.map(rule => [rule.preset_id, rule])), posts = resolution.presets.map(item => byId.get(item.preset_id)).filter(rule => rule?.post_pass), post = posts[0];
  // Several presets with a post-pass are ONE edit per candidate: one count, named by what it adds.
  const editName = posts.length > 1 ? `合并图片编辑（${posts.map(rule => rule!.name).join('、')}）` : post?.post_pass?.label_zh.replace(/（.*$/, '');
  const edit = resolution.cost.edit_images && post?.post_pass ? ` + ${resolution.cost.edit_images} 张千问${editName}${posts.find(rule => rule!.ui.cost_note)?.ui.cost_note ? `（${posts.find(rule => rule!.ui.cost_note)!.ui.cost_note}）` : ''}` : '';
  return `${resolution.cost.base_images} 张 Krea 2 文生图${edit} + 整体设计 ${resolution.cost.designer_calls} 次（API 用量）`;
}
