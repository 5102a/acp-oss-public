import { REALISM_PRESET_ID, STYLE_DIMENSIONS, StylePresetDefinition, styleDimension, type StylePresetSource, type StylePresetSummary } from '@acp/contract';
import { BUILTIN_STYLE_PRESETS, type BuiltinStylePreset } from './builtin.ts';
import { definitionSha256, fragmentOf, type CatalogEntry, type StyleSnapshot } from './compose.ts';
import { buildStyleSnapshot } from './compose.ts';

/** A catalog row: the definition validated, its digest, and what the list shows beside it. Custom rows (phase 2) come from the style_presets table; `archived` implies `status: 'disabled'`. */
export type CatalogRow = CatalogEntry & { verified_at: string | null; status: 'active' | 'disabled'; source?: StylePresetSource; archived?: boolean; copy_of?: string | undefined; updated_at?: string | null };

const ID = /^builtin\.([a-z]+)\.([a-z0-9][a-z0-9-]*)$/;

/**
 * Validates a built-in list and indexes it. A bad entry stops the Runtime from starting, so a mistake in the data file shows up in the first test run and never in
 * a batch: every definition passes the contract schema, ids follow `builtin.<dimension>.<name>`, names are unique (the name becomes the candidate tag), and the
 * 真人质感 preset the `realism` alias points to exists.
 */
export function loadCatalog(entries: readonly BuiltinStylePreset[] = BUILTIN_STYLE_PRESETS): Map<string, CatalogRow> {
  const rows = new Map<string, CatalogRow>(), names = new Map<string, string>();
  for (const entry of entries) {
    const match = ID.exec(entry.preset_id);
    if (!match) throw new Error(`内置风格预设 ID 不合规：${entry.preset_id}（应为 builtin.<维度>.<名称>）`);
    const parsed = StylePresetDefinition.safeParse(entry.definition);
    if (!parsed.success) throw new Error(`内置风格预设 ${entry.preset_id} 不合规：${parsed.error.issues.map(issue => `${issue.path.join('.')} ${issue.message}`).join('；')}`);
    const definition = parsed.data;
    if (match[1] !== definition.dimension) throw new Error(`内置风格预设 ${entry.preset_id} 的 ID 维度与定义不一致（${definition.dimension}）`);
    if (!Number.isInteger(entry.revision) || entry.revision < 1) throw new Error(`内置风格预设 ${entry.preset_id} 的 revision 必须是正整数`);
    if (rows.has(entry.preset_id)) throw new Error(`内置风格预设重复：${entry.preset_id}`);
    const clash = names.get(definition.name);
    if (clash) throw new Error(`内置风格预设重名：${definition.name}（${clash}、${entry.preset_id}）`);
    names.set(definition.name, entry.preset_id);
    rows.set(entry.preset_id, { preset_id: entry.preset_id, revision: entry.revision, origin: 'builtin', definition, definition_sha256: definitionSha256(definition), verified_at: entry.verified_at, status: 'active' });
  }
  if (entries.length && !rows.has(REALISM_PRESET_ID)) throw new Error(`内置风格预设缺少 ${REALISM_PRESET_ID}（realism 别名指向它）`);
  return rows;
}

/** The longest line a preset can add to one prompt, per language (rotating presets: the longest variant), for the budget check. */
function sizeOf(definition: StylePresetDefinition): { en_chars: number; zh_chars: number } {
  const lengths = (lang: 'en' | 'zh') => {
    const categories = [undefined, ...definition.applies_to] as const;
    const fragments = categories.flatMap(category => category ? [fragmentOf(definition, category)] : [definition.prompt]);
    const lead = (fragment: typeof fragments[number]) => ((lang === 'en' ? fragment.lead_en : fragment.lead_zh) ?? '').length + 1;
    const parts = [...fragments.map(fragment => (lang === 'en' ? fragment.en : fragment.zh).length + lead(fragment)),
      ...definition.claim_overrides.map(item => (lang === 'en' ? item.prompt.en : item.prompt.zh).length + lead(item.prompt)),
      ...definition.variants.map(variant => (lang === 'en' ? variant.en : variant.zh).length + lead(definition.prompt))];
    return Math.max(...parts);
  };
  return { en_chars: lengths('en'), zh_chars: lengths('zh') };
}

export function summaryOf(row: CatalogRow): StylePresetSummary {
  const { definition } = row, archived = row.archived === true;
  return { preset_id: row.preset_id, revision: row.revision, origin: row.origin, name: definition.name, summary: definition.summary, dimension: definition.dimension,
    applies_to: [...definition.applies_to], ...(definition.group ? { group: definition.group } : {}),
    provides: [...definition.provides], requires: [...definition.requires], excludes: [...definition.excludes], claims: [...definition.claims], needs_visible: [...definition.needs_visible],
    replaces: [...definition.replaces], variant_count: definition.variants.length, post_pass: definition.post_pass ? { label_zh: definition.post_pass.label_zh, ...definition.post_pass.placements.length ? { accent: true as const } : {} } : null,
    variants: definition.variants.map(item => ({ id: item.id, label: item.label })),
    size: sizeOf(definition), ui: { ...definition.ui }, status: row.status, verified_at: row.verified_at,
    source: row.source ?? (row.origin === 'builtin' ? 'builtin' : 'manual'), version: row.revision, disabled: row.status === 'disabled' || archived, archived, ...(row.copy_of ? { copy_of: row.copy_of } : {}), updated_at: row.updated_at ?? null };
}

let shared: Map<string, CatalogRow> | undefined;
/** The built-in catalog of this process (validated once). */
export function builtinCatalog(): Map<string, CatalogRow> { return shared ??= loadCatalog(); }

/**
 * The snapshot of a `realism: true` request, or of a batch written before the preset library existed that only has the `realism` flag: 真人质感 alone, with the text of
 * the code constants, so the prompts it produces are the same as they always were.
 */
export function legacyRealismSnapshot(count = 1): StyleSnapshot {
  const row = builtinCatalog().get(REALISM_PRESET_ID)!;
  return buildStyleSnapshot({ presets: [{ preset_id: row.preset_id, revision: row.revision, name: row.definition.name, dimension: row.definition.dimension, source: 'legacy_realism' }], locked_traits: ['photographic'], framing: null, warnings: [] },
    new Map([[row.preset_id, row]]), count);
}

export const dimensionLabel = (id: string): string => styleDimension(id)?.label ?? id;
export const DIMENSION_COUNT = Object.keys(STYLE_DIMENSIONS).length;
