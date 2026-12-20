import { createHash } from 'node:crypto';
import { PlatformError, SetStylePresetExampleInput, StylePresetExampleQuery, type StylePresetExample, type StylePresetExampleList } from '@acp/contract';
import type { RuntimeService } from '../../store.ts';
import type { StylePresetService } from './service.ts';

type Row = {
  preset_id: string; variant_key: string; category: StylePresetExample['category']; material_id: string; baseline_material_id: string | null; preset_revision: number | null;
  model: string; width: number | null; height: number | null; note: string | null; source_material_id: string; source_baseline_material_id: string | null; updated_at: string;
};

/**
 * 风格示例图 (user 2026-11-08): one example picture per preset (per style of a rotating preset) and asset category, on a common baseline picture.
 * Setting one copies the picture (and the baseline) into durable materials of no project, so a debug trial output that expires after 7 days can be the source;
 * the copies are neither assets nor packs and do not show in the material library.
 */
export class StylePresetExampleService {
  constructor(private readonly runtime: RuntimeService, private readonly presets: StylePresetService, private readonly now: () => string = () => new Date().toISOString()) {}

  private get db() { return this.runtime.getStore().db; }
  private ready(): void {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='style_preset_examples'").get())
      throw new PlatformError('ADAPTER_UNAVAILABLE', '风格示例图存储未迁移', '应用版本化迁移 0084 后重试。', 503);
  }
  private view(row: Row): StylePresetExample {
    return { preset_id: row.preset_id, variant_id: row.variant_key || null, category: row.category, material_id: row.material_id, baseline_material_id: row.baseline_material_id,
      preset_revision: row.preset_revision, model: row.model, width: row.width, height: row.height, note: row.note, source_material_id: row.source_material_id,
      source_baseline_material_id: row.source_baseline_material_id, updated_at: row.updated_at };
  }

  list(raw: unknown = {}): StylePresetExampleList {
    const query = StylePresetExampleQuery.parse(raw);
    this.ready();
    const where: string[] = [], args: string[] = [];
    if (query.category) { where.push('category=?'); args.push(query.category); }
    if (query.preset_id) { where.push('preset_id=?'); args.push(query.preset_id); }
    const rows = this.db.prepare(`SELECT * FROM style_preset_examples ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY preset_id, variant_key, category`).all(...args) as Row[];
    return { examples: rows.map(row => this.view(row)) };
  }

  /** A durable copy of an image material: same bytes, no project, metadata naming the preset. Refuses what is not an image or has expired. */
  /** Reads and checks a source picture without writing anything (both pictures are checked before either is copied). */
  private source(sourceId: string, role: 'example' | 'baseline'): { mime: string; bytes: Buffer } {
    const source = this.runtime.getMaterialV2(sourceId);
    if (!source.mime_type.startsWith('image/')) throw new PlatformError('VALIDATION_FAILED', `${role === 'example' ? '示例图' : '基准图'}不是图片：${sourceId}（${source.mime_type}）`, '传入图片素材的 material_id。', 422);
    return { mime: source.mime_type, bytes: this.runtime.readMaterialV2Bytes(sourceId).bytes };
  }
  /**
   * The durable copy. Its metadata names only the source and the role (the example one also the preset), so setting the same picture again returns the same copy
   * (registerMaterial reuses a descriptor with the same bytes, project and metadata) and one baseline shared by many presets is one copy. The material library leaves
   * out every material with `style_preset_example` in its metadata.
   */
  private copy(sourceId: string, source: { mime: string; bytes: Buffer }, presetId: string, variant: string, role: 'example' | 'baseline'): string {
    const metadata = role === 'baseline' ? { style_preset_example: 'baseline', style_preset_example_role: role, source_material_id: sourceId }
      : { style_preset_example: presetId, style_preset_example_role: role, ...(variant ? { variant_id: variant } : {}), source_material_id: sourceId };
    // registerMaterial only compares the first descriptor with these bytes (often the source itself), so look for an earlier copy with the same metadata first.
    const sha = createHash('sha256').update(source.bytes).digest('hex');
    const earlier = this.db.prepare("SELECT material_id FROM materials_v2 WHERE sha256=? AND project_id IS NULL AND mime_type=? AND metadata_json=? AND retention_class='durable' ORDER BY created_at LIMIT 1")
      .get(sha, source.mime, JSON.stringify(metadata)) as { material_id: string } | undefined;
    if (earlier) return earlier.material_id;
    return this.runtime.registerMaterial({ project_id: null, type_id: 'image', mime_type: source.mime, retention_class: 'durable', bytes_base64: source.bytes.toString('base64'), metadata_json: metadata }).material_id;
  }

  set(presetId: string, raw: unknown): StylePresetExample {
    const input = SetStylePresetExampleInput.parse(raw);
    this.ready();
    const preset = this.presets.list({ include_disabled: 'true' }).presets.find(item => item.preset_id === presetId);
    if (!preset) throw new PlatformError('VALIDATION_FAILED', `没有这个风格预设：${presetId}`, '用 acp style-preset list 查看可用的 preset_id。', 404);
    if (!preset.applies_to.includes(input.category)) throw new PlatformError('VALIDATION_FAILED', `「${preset.name}」不适用于这个资产类别：${input.category}`, `改用它适用的类别：${preset.applies_to.join('、')}。`, 422);
    const variant = input.variant_id ?? '';
    if (variant && !preset.variants.some(item => item.id === variant))
      throw new PlatformError('VALIDATION_FAILED', `「${preset.name}」没有款式 ${variant}`, `可用款式：${preset.variants.map(item => item.id).join('、') || '无'}。`, 422);
    const exampleSource = this.source(input.material_id, 'example'), baselineSource = input.baseline_material_id ? this.source(input.baseline_material_id, 'baseline') : null;
    const material = this.copy(input.material_id, exampleSource, presetId, variant, 'example');
    const baseline = input.baseline_material_id && baselineSource ? this.copy(input.baseline_material_id, baselineSource, presetId, variant, 'baseline') : null;
    const row: Row = { preset_id: presetId, variant_key: variant, category: input.category, material_id: material, baseline_material_id: baseline, preset_revision: input.preset_revision,
      model: input.model, width: input.width, height: input.height, note: input.note, source_material_id: input.material_id, source_baseline_material_id: input.baseline_material_id, updated_at: this.now() };
    this.db.prepare(`INSERT INTO style_preset_examples (preset_id,variant_key,category,material_id,baseline_material_id,preset_revision,model,width,height,note,source_material_id,source_baseline_material_id,updated_at)
      VALUES (@preset_id,@variant_key,@category,@material_id,@baseline_material_id,@preset_revision,@model,@width,@height,@note,@source_material_id,@source_baseline_material_id,@updated_at)
      ON CONFLICT(preset_id,variant_key,category) DO UPDATE SET material_id=excluded.material_id, baseline_material_id=excluded.baseline_material_id, preset_revision=excluded.preset_revision,
        model=excluded.model, width=excluded.width, height=excluded.height, note=excluded.note, source_material_id=excluded.source_material_id,
        source_baseline_material_id=excluded.source_baseline_material_id, updated_at=excluded.updated_at`).run(row);
    return this.view(row);
  }
}
