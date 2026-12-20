/**
 * Per-site resource names (docs/plans/portable-runninghub-workflows-20261110.md). A canonical graph carries one spelling of a resource; the compiler rewrites it
 * for the target site from this table. The table is data, not logic: adding a resource is one entry here.
 *
 *  - Private LoRA files are uploaded per site and addressed as `<prefix>/<md5>.safetensors`. The prefixes are exactly `api-lora-cn/` and `api-lora-usa/` (the
 *    international site is `usa`, never `international`), so they are written out rather than built from the region name. A local ComfyUI has no such storage.
 *  - Public LoRA files exist on both sites under different file names, and on the local ComfyUI under a third one (`local`, when the entry has it).
 *  - Model files (checkpoints, diffusion models, VAEs ...) that the two sites spell differently: one entry per model, added as they are found.
 */
export type SiteTarget = 'local' | 'cn' | 'international';
export type RemoteSiteTarget = Exclude<SiteTarget, 'local'>;

/** `local` is the file name as the local ComfyUI lists it (a model folder prefix with a Windows backslash, exact). Optional: an entry without it keeps whatever name the graph carries on the local target. */
export interface PublicLoraEntry { id: string; cn: string; international: string; local?: string }
export interface SiteModelEntry { id: string; cn: string; international: string; local?: string }
export interface SiteResourceTable {
  private_lora_prefixes: Record<RemoteSiteTarget, string>;
  public_loras: readonly PublicLoraEntry[];
  /** Model files the two sites spell differently; mapped like a public LoRA, recorded in the plan with rule `model_name`. */
  models: readonly SiteModelEntry[];
}

export const SITE_RESOURCES: SiteResourceTable = Object.freeze({
  private_lora_prefixes: Object.freeze({ cn: 'api-lora-cn/', international: 'api-lora-usa/' }),
  public_loras: Object.freeze([
    Object.freeze({ id: 'motion_repair_v2', cn: 'Motion_Repair_V2.safetensors', international: 'Motion_RepairV2.safetensors', local: 'H3\\Motion_Repair_V2.safetensors' }),
    Object.freeze({ id: 'better_motion', cn: 'mvmt_h3_lora_v1_500-1.safetensors', international: 'mvmt_h3_lora_v1_500.safetensors', local: 'H3\\mvmt_h3_lora_v1_500.safetensors' }),
  ]),
  models: Object.freeze([]),
});

export type SiteResourceRule = 'private_lora_prefix' | 'public_lora' | 'model_name';
export type SiteResourceMapping =
  | { kind: 'unchanged' }
  | { kind: 'mapped'; rule: SiteResourceRule; to: string; entry?: string }
  | { kind: 'refused'; code: 'PRIVATE_LORA_NOT_LOCAL' };

/** How one string input value is spelled on the target site; the caller records each `mapped` result in the compile plan. */
export function mapSiteResource(value: string, target: SiteTarget, table: SiteResourceTable = SITE_RESOURCES): SiteResourceMapping {
  const prefixes = Object.values(table.private_lora_prefixes);
  const prefix = prefixes.find(candidate => value.startsWith(candidate));
  if (prefix !== undefined) {
    if (target === 'local') return { kind: 'refused', code: 'PRIVATE_LORA_NOT_LOCAL' };
    const wanted = table.private_lora_prefixes[target];
    return prefix === wanted ? { kind: 'unchanged' } : { kind: 'mapped', rule: 'private_lora_prefix', to: wanted + value.slice(prefix.length) };
  }
  // Any spelling an entry has (both sites, and the local one when it has one) names the same file.
  const spelled = (candidate: PublicLoraEntry | SiteModelEntry) => candidate.cn === value || candidate.international === value || candidate.local === value;
  const lora = table.public_loras.find(spelled), entry = lora ?? table.models.find(spelled);
  if (!entry) return { kind: 'unchanged' };
  // A local ComfyUI keeps the name the graph carries unless the entry says how its own model folder spells it.
  const wanted = target === 'local' ? entry.local : entry[target];
  if (wanted === undefined) return { kind: 'unchanged' };
  return value === wanted ? { kind: 'unchanged' } : { kind: 'mapped', rule: lora ? 'public_lora' : 'model_name', to: wanted, entry: entry.id };
}
