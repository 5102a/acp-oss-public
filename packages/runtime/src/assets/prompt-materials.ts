import { PromptAsset, type PromptEnhancement } from '@acp/contract';
import type { RuntimeService } from '../store.ts';
export class PromptMaterials {
  constructor(private readonly runtime: RuntimeService) {}
  ensure(result: PromptEnhancement, name?: string) {
    const store = this.runtime.getStore();
    const existing = store.db.prepare("SELECT material_id FROM materials_v2 WHERE json_valid(metadata_json) AND json_extract(metadata_json,'$.prompt_asset.enhancement_id')=? AND json_extract(metadata_json,'$.prompt_asset.source_project_id')=? ORDER BY created_at LIMIT 1").get(result.enhancement_id, result.project_id);
    if (existing) {
      if ((result.point.startsWith('prompt.generator.') || result.point.startsWith('prompt.reverse.'))) store.db.prepare("UPDATE materials_v2 SET metadata_json=json_set(metadata_json,'$.prompt_generator',json('true')) WHERE material_id=?").run(String(existing.material_id));
      return this.runtime.getMaterialV2(String(existing.material_id));
    }
    const media = result.point.startsWith('prompt.') ? result.point.split('.').at(-1) : result.point.split('.')[0];
    const asset = PromptAsset.parse({ version: 1, name: (name ?? '提示词 · ' + result.model).slice(0, 120), media_type: media, model: result.model, prompt: result.prompt,
      original_prompt: result.original_prompt, source_project_id: result.project_id, enhancement_id: result.enhancement_id, enhanced_sha256: result.enhanced_sha256, created_at: result.created_at });
    return store.transaction(() => {
      const material = this.runtime.registerMaterial({ type_id: 'structured-data', mime_type: 'text/plain', project_id: result.project_id, retention_class: 'ephemeral', bytes_base64: Buffer.from(result.prompt).toString('base64'),
        metadata_json: { name: asset.name, filename: asset.name + '.txt', prompt_asset: asset, prompt_generator: (result.point.startsWith('prompt.generator.') || result.point.startsWith('prompt.reverse.')) } });
      store.db.prepare('INSERT OR IGNORE INTO generated_output_retention(material_id,completed_at,expires_at) VALUES(?,?,?)').run(material.material_id, result.created_at, new Date(Date.parse(result.created_at) + 7 * 86400000).toISOString());
      return material;
    });
  }
  backfillGeneratorHistory(): number {
    const store = this.runtime.getStore(); if (!store.hasTable('prompt_enhancements')) return 0;
    const cutoff = new Date(Date.now() - 7 * 86400000).toISOString();
    const rows = store.db.prepare("SELECT result_json,request_json FROM prompt_enhancements WHERE state='succeeded' AND project_id IN (SELECT project_id FROM projects WHERE status='active') AND created_at>=? AND json_extract(result_json,'$.point') LIKE 'prompt.generator.%' ORDER BY created_at").all(cutoff);
    for (const row of rows) { const result = JSON.parse(String(row.result_json)), request = JSON.parse(String(row.request_json)); this.ensure(result, this.name(result, request.target?.context)); }
    return rows.length;
  }
  name(result: Pick<PromptEnhancement, 'model'>, context: any): string {
    return [context?.series?.name ?? '自由创作', context?.random_style?.name, result.model].filter(Boolean).join(' · ').slice(0, 120);
  }
}
