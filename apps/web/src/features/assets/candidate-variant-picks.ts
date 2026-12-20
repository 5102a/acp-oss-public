import type { StylePresetSummary } from '@acp/contract/assets';

/**
 * The style subsets (variant ids per preset) the generation panel carries into the next batch. The last batch records the ids it used; a newer version of the preset may no
 * longer have some of them, and the Runtime then refuses the whole request (UNKNOWN_VARIANT) while the picker shows no button for the missing id, so the user could not see
 * what to cancel. Once the preset list is read, only ids the list still has are kept.
 */
export type VariantPicks = Record<string, string[]>;

/** What the last batch recorded, as the panel's starting value (before the preset list is read). */
export const recordedVariantPicks = (generation: { style_presets?: Array<{ preset_id: string; variant_ids?: string[] }> } | null | undefined): VariantPicks =>
  Object.fromEntries((generation?.style_presets ?? []).filter(item => item.variant_ids?.length).map(item => [item.preset_id, [...item.variant_ids!]]));

/** The picks that still exist in the preset list: a style id the preset no longer has is dropped, and so is the entry of a preset that is gone. */
export function knownVariantPicks(picks: Readonly<Record<string, readonly string[]>>, rules: readonly Pick<StylePresetSummary, 'preset_id' | 'variants'>[]): VariantPicks {
  const byId = new Map(rules.map(rule => [rule.preset_id, new Set(rule.variants.map(item => item.id))])), out: VariantPicks = {};
  for (const [presetId, ids] of Object.entries(picks)) {
    const kept = ids.filter(id => byId.get(presetId)?.has(id));
    if (kept.length) out[presetId] = kept;
  }
  return out;
}
