import {imageVersionCtes} from './asset-image-versions.ts';
import { randomUUID } from 'node:crypto';
import { AssetCatalogQuery, CreateMaterialPackInput, MaterialLibraryQuery, PlatformError, SetMaterialAssetsInput, SetLibraryDeletedInput } from '@acp/contract';
import type { RuntimeService } from '../store.ts';
import type { Store } from '../db.ts';
import { snapshotHash } from '../execution/json-snapshot.ts';
import type { AssetGenerationService } from './asset-generation-service.ts';

const materialKind = (alias: string, metadata: string) => `CASE WHEN ${alias}.mime_type LIKE 'image%' OR ${alias}.type_id IN ('image','reference') THEN 'image' WHEN ${alias}.mime_type LIKE 'video%' OR ${alias}.type_id='video' THEN 'video' WHEN ${alias}.mime_type LIKE 'audio%' OR ${alias}.type_id='audio' THEN 'audio' WHEN ${alias}.mime_type LIKE 'text/%' OR json_extract(${metadata},'$.prompt_asset.version')=1 THEN 'text' WHEN ${alias}.type_id LIKE '%lora%' THEN 'lora' ELSE 'other' END`;

// CROSS JOIN keeps each plan slot outside the indexed run lookup; reversing them scans all successful runs for every generation.
const catalog = (assetsOnly = false, indexBatchMaterials = false, promptsOnly = false, preserveBatchOrder = false, deferLabels = false, deferNames = false, deferKind = false) => {
  // Known kinds need no JSON here; list display metadata is fetched after pagination.
  const deferPackFields = deferKind && !deferNames;
  const metadata = deferKind ? "'{}'" : deferLabels
    ? "CASE WHEN type_id IN ('image','reference','video','audio') OR mime_type LIKE 'image%' OR mime_type LIKE 'video%' OR mime_type LIKE 'audio%' OR mime_type LIKE 'text/%' THEN '{}' ELSE metadata_json END"
    : "CASE WHEN json_valid(metadata_json) THEN metadata_json ELSE '{}' END";
  const selectedOnly = assetsOnly ? 'material_id IN (SELECT material_id FROM material_asset_selections) AND ' : '';
  const batchScope = promptsOnly ? 'prompt_materials' : assetsOnly ? 'material_asset_selections' : null;
  const batchFilter = batchScope ? ` AND CAST(json_extract(r.outputs_json,'$.image') AS TEXT) IN (SELECT material_id FROM ${batchScope})` : '';
  return `WITH ${promptsOnly ? `prompt_materials AS MATERIALIZED (
  SELECT material_id FROM materials_v2 WHERE ${selectedOnly}CASE WHEN json_valid(metadata_json) THEN json_extract(metadata_json,'$.prompt_asset.version') END=1
 ), ` : ''}batch_materials${indexBatchMaterials ? '_raw' : ''} AS (
 SELECT DISTINCT json_extract(r.outputs_json,'$.image') material_id,'batch:'||g.generation_id source_pack,
   s.name||' · 人物候选' source_name,json_extract(slot.value,'$.label') candidate_label
 FROM singer_candidate_generations g JOIN subjects s ON s.subject_id=g.subject_id JOIN json_each(g.plan_json) slot
 CROSS JOIN graph_node_runs r ON r.node_id=json_extract(slot.value,'$.node_id') AND r.project_id=COALESCE(json_extract(slot.value,'$.project_id'),g.project_id) AND r.status='succeeded'${batchFilter}
 UNION ALL SELECT DISTINCT json_extract(r.outputs_json,'$.image'),'batch:'||g.generation_id,s.name||' · 资产候选',json_extract(slot.value,'$.label')
 FROM asset_candidate_generations g JOIN asset_generation_profiles s ON s.asset_id=g.subject_id JOIN json_each(g.plan_json) slot
 CROSS JOIN graph_node_runs r ON r.node_id=json_extract(slot.value,'$.node_id') AND r.project_id=COALESCE(json_extract(slot.value,'$.project_id'),g.project_id) AND r.status='succeeded'${batchFilter}
), ${indexBatchMaterials ? `batch_materials AS MATERIALIZED (
 -- Cast after DISTINCT preserves numeric/text output IDs that both match one stored TEXT ID.
 SELECT CAST(material_id AS TEXT) material_id,source_pack,source_name,candidate_label${preserveBatchOrder ? ',ROW_NUMBER() OVER () batch_order' : ''} FROM batch_materials_raw
), ` : ''}originals AS (
 SELECT material_id,${deferPackFields ? 'NULL type_id,NULL mime_type,NULL sha256' : 'type_id,mime_type,sha256'},project_id,created_at,${metadata} metadata_json,NULL task_handle${deferPackFields ? ',rowid source_rowid,1 source_v2' : ''} FROM materials_v2 WHERE ${selectedOnly}${deferLabels ? "CASE WHEN json_valid(metadata_json) THEN json_extract(metadata_json,'$.style_preset_example') IS NULL ELSE 1 END" : "NOT (json_valid(metadata_json) AND json_extract(metadata_json,'$.style_preset_example') IS NOT NULL)"}${promptsOnly ? ' AND material_id IN (SELECT material_id FROM prompt_materials)' : `
 UNION ALL SELECT material_id,${deferPackFields ? 'NULL,NULL,NULL' : 'kind,kind,NULL'},NULL,created_at,'{}',task_handle${deferPackFields ? ',rowid,0' : ''} FROM materials WHERE ${selectedOnly}material_id NOT IN (SELECT material_id FROM materials_v2)`}
), library AS (
 SELECT m.material_id,${deferPackFields ? 'm.source_rowid,m.source_v2,' : ''}${preserveBatchOrder ? 'b.batch_order,' : ''}${deferLabels ? deferNames ? "b.candidate_label,m.type_id" : "b.candidate_label,p.name||' · '||m.type_id fallback_label" : "COALESCE(json_extract(m.metadata_json,'$.name'),b.candidate_label,json_extract(m.metadata_json,'$.label'),json_extract(m.metadata_json,'$.title'),json_extract(m.metadata_json,'$.original_filename'),json_extract(m.metadata_json,'$.filename'),p.name||' · '||m.type_id,m.material_id) label"},
 ${deferKind ? 'NULL' : materialKind('m', deferLabels ? "CASE WHEN json_valid(m.metadata_json) THEN m.metadata_json ELSE '{}' END" : 'm.metadata_json')} kind,${deferKind && !deferNames ? 'm.type_id,' : ''}
 m.mime_type,m.sha256,m.project_id,m.created_at,m.metadata_json,CASE WHEN a.material_id IS NULL THEN 0 ELSE 1 END asset,COALESCE(a.category,'general') category,
 COALESCE(pm.pack_id,b.source_pack,CASE WHEN m.project_id IS NOT NULL THEN 'project:'||m.project_id WHEN m.task_handle IS NOT NULL THEN 'task:'||m.task_handle ELSE 'import:'||substr(m.created_at,1,10) END) pack_id,
 ${deferNames ? 'm.task_handle,b.source_name,pm.pack_id manual_pack_id' : "COALESCE(pack.name,b.source_name,p.name,CASE WHEN m.task_handle IS NOT NULL THEN '历史任务素材' ELSE '导入素材 · '||substr(m.created_at,1,10) END) pack_name"},
 CASE WHEN pm.pack_id IS NULL THEN 0 ELSE 1 END manual,CASE WHEN r.preserved_at IS NULL AND a.material_id IS NULL AND pm.material_id IS NULL THEN r.expires_at END expires_at,CASE WHEN d.material_id IS NULL THEN 0 ELSE 1 END deleted
 FROM originals m LEFT JOIN batch_materials b ON b.material_id=m.material_id${deferNames ? '' : ' LEFT JOIN projects p ON p.project_id=m.project_id'}
 LEFT JOIN material_asset_selections a ON a.material_id=m.material_id LEFT JOIN material_pack_members pm ON pm.material_id=m.material_id${deferNames ? '' : ' LEFT JOIN material_packs pack ON pack.pack_id=pm.pack_id'}
 LEFT JOIN material_soft_deletes d ON d.material_id=m.material_id LEFT JOIN generated_output_retention r ON r.material_id=m.material_id WHERE r.expired_at IS NULL
)`;
};

export function materialUsableInProject(store: Store, material: { material_id: string; project_id: string | null }, projectId: string): boolean {
  return material.project_id === null || material.project_id === projectId || Boolean(store.db.prepare('SELECT 1 FROM material_asset_selections WHERE material_id=?').get(material.material_id));
}

export class MaterialLibraryService {
  constructor(private readonly runtime: RuntimeService, private readonly assets?: AssetGenerationService) {}
  private get db() { return this.runtime.getStore().db; }
  private filter(raw: unknown, indexBatchMaterials = false, preserveBatchOrder = false, deferPageLabels = false, deferNames = false, deferCoverKind = false) {
    const query = MaterialLibraryQuery.parse(raw), where = [query.deleted === 'true' ? 'deleted=1' : 'deleted=0'], args: Array<string | number> = [];
    if (query.temporary === 'true') where.push('expires_at IS NOT NULL');
    if (query.temporary === 'false') where.push('expires_at IS NULL');
    if (query.material_ids) { where.push(`material_id IN (${query.material_ids.map(() => '?').join(',')})`); args.push(...query.material_ids); }
    if (query.collection === 'assets') where.push('asset=1');
    if (query.prompt_media_type && query.prompt_media_type !== 'all') {
      where.push("json_extract(metadata_json,'$.prompt_asset.media_type')=?"); args.push(query.prompt_media_type);
    }
    if (query.prompt_generator_only) where.push("json_extract(metadata_json,'$.prompt_generator')=1");
    if (query.kind) { where.push('kind=?'); args.push(query.kind); }
    if (query.category) { where.push('category=?'); args.push(query.category); }
    if (query.pack_id) { where.push('pack_id=?'); args.push(query.pack_id); }
    if (query.search) { where.push('(label LIKE ? OR pack_name LIKE ? OR material_id LIKE ?)'); args.push(...Array(3).fill(`%${query.search}%`)); }
    // shortcut: defer labels for scanned material pages up to 200 rows; remeasure before widening.
    const deferLabels = deferPageLabels && query.collection === 'materials' && !query.material_ids && query.limit <= 200 && !query.search && !query.prompt_media_type && !query.prompt_generator_only;
    // Without a kind filter, classify only the displayed page or pack representative.
    const deferKind = (deferNames || deferCoverKind) && deferLabels && !query.kind;
    return { query, deferLabels, deferKind, where: where.join(' AND '), args, source: catalog(query.collection === 'assets', indexBatchMaterials, Boolean(query.prompt_media_type), preserveBatchOrder, deferLabels, deferNames && deferLabels, deferKind) };
  }
  list(raw: unknown, includeMediaMetadata = true) {
    const { query, where, args, source, deferLabels, deferKind } = this.filter(raw, true, false, true, true);
    const metadata = deferLabels
      ? "CASE WHEN json_valid(detail.metadata_json) THEN detail.metadata_json ELSE '{}' END"
      : "COALESCE((SELECT CASE WHEN json_valid(m.metadata_json) THEN m.metadata_json END FROM materials_v2 m WHERE m.material_id=page.material_id),'{}')";
    const kind = deferKind ? materialKind('page', metadata) : 'page.kind';
    const columns = deferKind ? `page.material_id,page.candidate_label,page.fallback_label,${kind} kind,page.mime_type,page.sha256,page.project_id,page.created_at,page.asset,page.category,page.pack_id,page.pack_name,page.expires_at,page.page_total` : 'page.*';
    // Keep metadata validation and labels out of the window spool until the page is known.
    const label = deferLabels
      ? `COALESCE(json_extract(${metadata},'$.name'),page.candidate_label,${['label','title','original_filename','filename'].map(key => `json_extract(${metadata},'$.${key}')`).join(',')},page.fallback_label,page.material_id) label,`
      : '';
    // Carry the manual membership ID: computed pack IDs can collide with project or batch packs.
    const rows = this.db.prepare(`${source}, page AS (
      SELECT material_id,${deferLabels ? 'candidate_label,type_id' : 'label'},kind,mime_type,sha256,project_id,created_at,asset,category,pack_id,${deferLabels ? 'task_handle,source_name,manual_pack_id' : 'pack_name'},expires_at,COUNT(*) OVER() page_total
      FROM library WHERE ${where} ORDER BY created_at DESC,material_id DESC LIMIT ? OFFSET ?
    )${deferLabels ? `, named_page AS (
      SELECT page.material_id,page.candidate_label,${deferKind ? 'page.type_id,' : ''}p.name||' · '||page.type_id fallback_label,
        page.kind,page.mime_type,page.sha256,page.project_id,page.created_at,page.asset,page.category,page.pack_id,
        COALESCE(pack.name,page.source_name,p.name,CASE WHEN page.task_handle IS NOT NULL THEN '历史任务素材' ELSE '导入素材 · '||substr(page.created_at,1,10) END) pack_name,
        page.expires_at,page.page_total
      FROM page LEFT JOIN projects p ON p.project_id=page.project_id
        LEFT JOIN material_packs pack ON pack.pack_id=page.manual_pack_id
    )` : ''} SELECT ${columns},${label}${includeMediaMetadata ? metadata : `CASE WHEN ${deferKind ? `(${kind})` : 'kind'}='text' THEN ${metadata} ELSE '{}' END`} metadata_json
      FROM ${deferLabels ? 'named_page' : 'page'} page${deferLabels ? ' LEFT JOIN materials_v2 detail ON detail.material_id=page.material_id' : ''} ORDER BY page.created_at DESC,page.material_id DESC`).all(...args, query.limit, query.offset);
    const total = rows.length ? Number(rows[0]!.page_total) : Number(this.db.prepare(`${source} SELECT COUNT(*) n FROM library WHERE ${where}`).get(...args)!.n);
    return { items: rows.map(({ page_total, candidate_label, fallback_label, ...row }) => ({ ...row, label: String(row.label), metadata_json: JSON.parse(String(row.metadata_json)), asset: Boolean(row.asset) })), total, offset: query.offset, limit: query.limit };
  }
  packs(raw: unknown) {
    const { query, where, args, source, deferKind } = this.filter(raw, true, false, true, false, true);
    // Carry a row locator; read display fields only after the pack page is known.
    const coverKind = materialKind('ranked', 'ranked.metadata_json');
    const grouped = deferKind
      ? `${source}, member_groups AS (
        SELECT pack_id,MAX(pack_name) name,COUNT(*) count,json_group_array(json_array(source_v2,source_rowid) ORDER BY created_at DESC,material_id DESC)->'$[0]' cover,
          MAX(created_at) created_at,MAX(manual) manual,MIN(expires_at) expires_at FROM library WHERE ${where} GROUP BY pack_id
      ), packs AS (SELECT pack_id,name,count,cover,created_at,manual,expires_at FROM member_groups)`
      : `${source}, ranked AS (SELECT pack_id,pack_name,material_id,kind,created_at,manual,expires_at,ROW_NUMBER() OVER(PARTITION BY pack_id ORDER BY created_at DESC,material_id DESC) rn FROM library WHERE ${where}), packs AS (
      SELECT pack_id,MAX(pack_name) name,COUNT(*) count,MAX(CASE WHEN rn=1 THEN material_id END) cover_material_id,MAX(CASE WHEN rn=1 THEN kind END) cover_kind,MAX(created_at) created_at,MAX(manual) manual,MIN(expires_at) expires_at FROM ranked GROUP BY pack_id)`;
    // Keep the first-page plan; later pages cache only groups to retain totals when their page is empty.
    const sql = query.offset === 0
      ? `${grouped} SELECT *,COUNT(*) OVER() page_total FROM packs ORDER BY created_at DESC,pack_id DESC LIMIT ? OFFSET ?`
      : `${grouped.replace('originals AS (','originals AS NOT MATERIALIZED (').replace('batch_materials_raw AS (','batch_materials_raw AS NOT MATERIALIZED (').replace('ranked AS (','ranked AS NOT MATERIALIZED (')},
        page AS (SELECT * FROM packs ORDER BY created_at DESC,pack_id DESC LIMIT ? OFFSET ?), totals AS (SELECT COUNT(*) page_total FROM packs)
        SELECT page.*,totals.page_total FROM totals LEFT JOIN page ON 1 ORDER BY page.created_at DESC,page.pack_id DESC`;
    const displaySql = deferKind ? `SELECT ranked.pack_id,ranked.name,ranked.count,ranked.material_id cover_material_id,${coverKind} cover_kind,
      ranked.created_at,ranked.manual,ranked.expires_at,ranked.page_total FROM (
        SELECT page.*,CASE WHEN json_extract(page.cover,'$[0]')=1 THEN detail.material_id ELSE legacy.material_id END material_id,
          CASE WHEN json_extract(page.cover,'$[0]')=1 THEN detail.type_id ELSE legacy.kind END type_id,
          CASE WHEN json_extract(page.cover,'$[0]')=1 THEN detail.mime_type ELSE legacy.kind END mime_type,
          CASE WHEN detail.material_id IS NOT NULL AND json_valid(detail.metadata_json) THEN detail.metadata_json ELSE '{}' END metadata_json
        FROM (${sql}) page
          LEFT JOIN materials_v2 detail ON json_extract(page.cover,'$[0]')=1 AND detail.rowid=json_extract(page.cover,'$[1]')
          LEFT JOIN materials legacy ON json_extract(page.cover,'$[0]')=0 AND legacy.rowid=json_extract(page.cover,'$[1]')
      ) ranked ORDER BY ranked.created_at DESC,ranked.pack_id DESC` : sql;
    const rows = this.db.prepare(displaySql).all(...args, query.limit, query.offset);
    const total = rows.length ? Number(rows[0]!.page_total) : 0;
    return { packs: rows.filter(row => row.pack_id !== null).map(({ page_total, ...row }) => ({ ...row, manual: Boolean(row.manual) })), total, offset: query.offset, limit: query.limit };
  }
  // Keep historical caption order when multiple batches reuse one material ID.
  gallery(raw: unknown) {
    const { where, args, source } = this.filter(raw, true, true);
    return { items: this.db.prepare(`${source} SELECT material_id,label,kind FROM library WHERE ${where} AND kind IN ('image','video','audio') ORDER BY created_at DESC,material_id DESC,batch_order`).all(...args) };
  }
  catalog(raw: unknown) {
    const query = AssetCatalogQuery.parse(raw), where = ['1=1'], args: Array<string | number> = [];
    if (query.category) { where.push('category=?'); args.push(query.category); }
    if (query.kind) { where.push('kind=?'); args.push(query.kind); }
    if (query.search) { where.push('(label LIKE ? OR description LIKE ? OR asset_id LIKE ?)'); args.push(...Array(3).fill(`%${query.search}%`)); }
    const entries = `${catalog(true, true).replace('WITH batch_materials','WITH RECURSIVE batch_materials')}, ${imageVersionCtes(this.runtime.getStore())}, entries AS (
      SELECT material_id asset_id,'material' entry_type,CAST(label AS TEXT) label,pack_name description,category,kind,material_id,NULL profile_id,created_at FROM library WHERE asset=1 AND deleted=${query.deleted === 'true' ? '1' : '0'} AND NOT EXISTS (SELECT 1 FROM owned_images o WHERE o.material_id=library.material_id)
      UNION ALL SELECT s.subject_id,'profile',s.name,COALESCE(s.description,''),s.kind,
      'image',s.cover_material_id,s.subject_id,s.updated_at FROM subjects s LEFT JOIN subject_soft_deletes d ON d.subject_id=s.subject_id
      WHERE ${query.deleted === 'true' ? 'd.deleted_at IS NOT NULL AND d.restored_at IS NULL' : '(d.deleted_at IS NULL OR d.restored_at IS NOT NULL)'}
      AND NOT EXISTS (SELECT 1 FROM asset_generation_profiles x WHERE x.subject_id=s.subject_id AND x.output_purpose='debug')
      UNION ALL SELECT a.asset_id,'generation',a.name,a.description,a.category,'image',a.picked_material_id,a.asset_id,a.updated_at
      FROM asset_generation_profiles a WHERE a.subject_id IS NULL AND a.output_purpose='user' AND ${query.deleted === 'true' ? 'a.deleted_at IS NOT NULL' : 'a.deleted_at IS NULL'}
    )`;
    // Keep the first-page plan; cache only matching entries for exact totals on later empty pages.
    const sql = query.offset === 0
      ? `${entries} SELECT *,COUNT(*) OVER() page_total FROM entries WHERE ${where.join(' AND ')} ORDER BY created_at DESC,asset_id DESC LIMIT ? OFFSET ?`
      : `${entries}, filtered AS MATERIALIZED (SELECT * FROM entries WHERE ${where.join(' AND ')}),
        page AS (SELECT * FROM filtered ORDER BY created_at DESC,asset_id DESC LIMIT ? OFFSET ?), totals AS (SELECT COUNT(*) page_total FROM filtered)
        SELECT page.*,totals.page_total FROM totals LEFT JOIN page ON 1 ORDER BY page.created_at DESC,page.asset_id DESC`;
    const rows = this.db.prepare(sql).all(...args, query.limit, query.offset);
    const total = rows.length ? Number(rows[0]!.page_total) : 0;
    const items = rows.filter(row => row.entry_type !== null).map(({ page_total, ...row }) => row);
    return { items, total, offset: query.offset, limit: query.limit };
  }
  select(raw: unknown) {
    const input = SetMaterialAssetsInput.parse(raw);
    for (const id of input.material_ids) { this.runtime.resolveMaterialFile(id); if (input.selected) this.assertVisible(id); }
    return this.runtime.getStore().transaction(() => {
      for (const id of input.material_ids) {
        if (input.selected) {
          this.db.prepare('INSERT INTO material_asset_selections(material_id,created_at,category) VALUES (?,?,?) ON CONFLICT(material_id) DO UPDATE SET category=COALESCE(?,material_asset_selections.category)').run(id, new Date().toISOString(), input.category ?? 'general', input.category ?? null);
          this.db.prepare("UPDATE materials_v2 SET retention_class='durable' WHERE material_id=?").run(id);
        } else this.db.prepare('DELETE FROM material_asset_selections WHERE material_id=?').run(id);
      }
      return { updated: input.material_ids.length };
    });
  }
  private assertVisible(id: string): void {
    if (this.db.prepare('SELECT 1 FROM material_soft_deletes WHERE material_id=?').get(id)) throw new PlatformError('GRAPH_CONFLICT', '素材已在回收站', '先恢复素材，再选入资产库或打包。', 409);
  }
  setDeleted(raw: unknown) {
    const input = SetLibraryDeletedInput.parse(raw);
    return this.runtime.getStore().transaction(() => {
      const materialIds = new Set(input.material_ids ?? []);
      if (input.pack_ids?.length) {
        const rows = this.db.prepare(`${catalog()} SELECT material_id,pack_id FROM library WHERE pack_id IN (${input.pack_ids.map(() => '?').join(',')})`).all(...input.pack_ids);
        const found = new Set(rows.map(row => row.pack_id));
        if (input.pack_ids.some(id => !found.has(id))) throw new PlatformError('MATERIAL_NOT_FOUND', '素材包已变化或不在当前列表中', '刷新素材包后再操作。', 404);
        for (const row of rows) materialIds.add(String(row.material_id));
      }
      for (const id of materialIds) {
        if (!this.db.prepare('SELECT 1 FROM materials_v2 WHERE material_id=? UNION ALL SELECT 1 FROM materials WHERE material_id=?').get(id, id)) throw new PlatformError('MATERIAL_NOT_FOUND', '素材不存在', '刷新列表后重新选择；本次操作未保存。', 404);
        if (!input.deleted) this.runtime.resolveMaterialFile(id);
        if (input.output_purpose === 'debug') {
          const material = this.runtime.getStore().getMaterialV2(id), metadata = material ? JSON.parse(material.metadata_json) : {};
          if (!material || !(metadata.node_run_id || metadata.produced_by_run_id || this.db.prepare('SELECT 1 FROM material_lineages WHERE material_id=? AND produced_by IS NOT NULL').get(id))) throw new PlatformError('VALIDATION_FAILED', '只能隔离已登记的生成产物', '导入文件和未知来源不能按调试产物自动清理。', 422);
          if (this.db.prepare('SELECT 1 FROM material_asset_selections WHERE material_id=? UNION ALL SELECT 1 FROM material_pack_members WHERE material_id=? UNION ALL SELECT 1 FROM generated_output_retention WHERE material_id=? AND preserved_at IS NOT NULL').get(id,id,id)) throw new PlatformError('GRAPH_CONFLICT', '产物已被明确保存，不能改成调试临时产物', '保留已保存的素材包和资产。', 409);
          this.db.prepare("INSERT OR IGNORE INTO generated_output_retention(material_id,completed_at,expires_at) VALUES(?,strftime('%Y-%m-%dT%H:%M:%fZ','now'),strftime('%Y-%m-%dT%H:%M:%fZ','now','+7 days'))").run(id);
        }
        if (input.deleted) this.db.prepare('INSERT INTO material_soft_deletes VALUES (?,?) ON CONFLICT(material_id) DO NOTHING').run(id, new Date().toISOString());
        else this.db.prepare('DELETE FROM material_soft_deletes WHERE material_id=?').run(id);
      }
      for (const id of input.asset_ids ?? []) {
        if (!this.assets) throw new PlatformError('ADAPTER_UNAVAILABLE', '资产档案服务暂不可用', '恢复服务后重试；本次操作未保存。', 503);
        if (input.deleted) this.assets.remove(id); else this.assets.restore(id);
      }
      return { updated: materialIds.size + (input.asset_ids?.length ?? 0) };
    });
  }
  createPack(raw: unknown) {
    const input = CreateMaterialPackInput.parse(raw), digest = snapshotHash({ name: input.name, ...(input.material_ids ? { ids: [...input.material_ids].sort() } : { source_pack_id: input.source_pack_id }) });
    const previous = this.db.prepare('SELECT * FROM material_packs WHERE request_key=?').get(input.idempotency_key);
    if (previous && previous.request_sha256 !== digest) throw new PlatformError('GRAPH_CONFLICT', '同一打包请求的内容已变化', '新的素材包使用新的请求键；原包和素材均保留。', 409);
    if (previous) {
      const pack = this.packs({ pack_id: previous.pack_id }).packs[0];
      if (!pack) throw new PlatformError('GRAPH_CONFLICT', '这些素材已经重新归类，原请求不会重复打包', '查看当前素材包；需要重新归类时使用新的打包请求。', 409);
      return pack;
    }
    return this.runtime.getStore().transaction(() => {
      const materialIds = input.material_ids ?? this.db.prepare(`${catalog()} SELECT material_id FROM library WHERE pack_id=? AND deleted=0 ORDER BY material_id`).all(input.source_pack_id!).map(row => String(row.material_id));
      if (!materialIds.length) throw new PlatformError('MATERIAL_NOT_FOUND', '该批次没有可保存的产物', '刷新生成结果后再保存。', 404);
      for (const material of materialIds) { this.runtime.resolveMaterialFile(material); this.assertVisible(material); }
      const id = `pack_${randomUUID()}`;
      this.db.prepare('INSERT INTO material_packs VALUES (?,?,?,?,?)').run(id, input.name, input.idempotency_key, digest, new Date().toISOString());
      for (const material of materialIds) this.db.prepare('INSERT INTO material_pack_members VALUES (?,?) ON CONFLICT(material_id) DO UPDATE SET pack_id=excluded.pack_id').run(material, id);
      return this.packs({ pack_id: id }).packs[0]!;
    });
  }
}
