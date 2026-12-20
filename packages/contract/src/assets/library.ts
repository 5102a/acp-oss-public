import { z } from 'zod';

const id = z.string().trim().min(1).max(240);
const kind = z.enum(['image', 'video', 'audio', 'text', 'lora', 'reference', 'other']);
const ids = z.array(id).min(1).max(1000).refine(values => new Set(values).size === values.length, '素材不可重复');
export const ASSET_CATEGORY_LABELS = { general: '通用', person: '人物', animal: '动物', object: '物品', scene: '场景' } as const;
export const AssetCategory = z.enum(['general', 'person', 'animal', 'object', 'scene']);
export type AssetCategory = z.infer<typeof AssetCategory>;
// Historical callers may still submit the old name; every response uses person.
const categoryInput = z.preprocess(value => value === 'singer' ? 'person' : value, AssetCategory);
export const MaterialLibraryQuery = z.object({
  collection: z.enum(['materials', 'assets']).default('materials'), kind: kind.optional(), search: z.string().trim().max(200).default(''),
  prompt_media_type: z.enum(['all', 'image', 'video', 'music']).optional(), prompt_generator_only: z.literal('true').optional(),
  category: categoryInput.optional(), temporary: z.enum(['true', 'false']).optional(),
  material_ids: z.preprocess(value => typeof value === 'string' ? value.split(',') : value, ids.optional()),
  deleted: z.enum(['true', 'false']).default('false'),
  pack_id: id.optional(), offset: z.coerce.number().int().nonnegative().default(0), limit: z.coerce.number().int().min(1).max(1000).default(200),
}).strict();
export type MaterialLibraryQuery = z.input<typeof MaterialLibraryQuery>;
export const MaterialLibraryItem = z.object({
  material_id: id, label: z.string(), kind, mime_type: z.string(), sha256: z.string().nullable(), project_id: z.string().nullable(), created_at: z.string(),
  expires_at: z.string().nullable().optional(),
  metadata_json: z.record(z.string(), z.unknown()), asset: z.boolean(), category: AssetCategory, pack_id: id, pack_name: z.string(),
}).strict();
export type MaterialLibraryItem = z.infer<typeof MaterialLibraryItem>;
export const MaterialLibraryPage = z.object({ items: MaterialLibraryItem.array(), total: z.number().int().nonnegative(), offset: z.number().int(), limit: z.number().int() }).strict();
export const MaterialPack = z.object({ pack_id: id, name: z.string(), count: z.number().int().positive(), cover_material_id: id, cover_kind: kind, created_at: z.string(), manual: z.boolean(), expires_at: z.string().nullable().optional() }).strict();
export type MaterialPack = z.infer<typeof MaterialPack>;
export const MaterialPackPage = z.object({ packs: MaterialPack.array(), total: z.number().int().nonnegative(), offset: z.number().int(), limit: z.number().int() }).strict();
export const MaterialGallery = z.object({ items: MaterialLibraryItem.pick({ material_id: true, label: true, kind: true }).array() }).strict();
export const SetMaterialAssetsInput = z.object({ material_ids: ids, selected: z.boolean(), category: categoryInput.optional() }).strict();
export const MaterialLibraryMutation = z.object({ updated: z.number().int().nonnegative() }).strict();
export const SetLibraryDeletedInput = z.object({
  output_purpose: z.literal('debug').optional(),
  material_ids: ids.optional(), asset_ids: ids.optional(), pack_ids: ids.optional(), deleted: z.boolean(),
}).strict().refine(value => Boolean(value.material_ids?.length || value.asset_ids?.length || value.pack_ids?.length), '请选择要删除或恢复的资源')
  .refine(value => !value.output_purpose || value.deleted && Boolean(value.material_ids?.length) && !value.asset_ids && !value.pack_ids, '调试隔离须明确列出生成产物，并移入回收站');
export const CreateMaterialPackInput = z.object({ name: z.string().trim().min(1).max(120), material_ids: ids.optional(), source_pack_id: id.optional(), idempotency_key: id }).strict().refine(value => Boolean(value.material_ids) !== Boolean(value.source_pack_id), '请选择素材或整个来源批次');
export const AssetCatalogQuery = MaterialLibraryQuery.omit({ collection: true, pack_id: true, temporary: true, material_ids: true, prompt_media_type: true, prompt_generator_only: true });
export type AssetCatalogQuery = z.input<typeof AssetCatalogQuery>;
export const AssetCatalogItem = z.object({
  asset_id: id, entry_type: z.enum(['material', 'profile', 'generation']), label: z.string(), description: z.string(), category: AssetCategory,
  kind, material_id: id.nullable(), profile_id: id.nullable(), created_at: z.string(),
}).strict();
export type AssetCatalogItem = z.infer<typeof AssetCatalogItem>;
export const AssetCatalogPage = z.object({ items: AssetCatalogItem.array(), total: z.number().int().nonnegative(), offset: z.number().int(), limit: z.number().int() }).strict();
