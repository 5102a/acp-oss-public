import type {Store} from '../db.ts';

/** Only single-image derivations join an identity; multi-reference composites stay independent. */
export function imageVersionCtes(store:Store):string {
 const refinements=store.hasTable('image_refinements')?`UNION SELECT source_material_id,output_material_id,CASE action WHEN 'upscale' THEN 'upscale' ELSE 'regenerated' END FROM image_refinements WHERE output_material_id IS NOT NULL`:'';
 return `image_edges(parent,child,kind) AS MATERIALIZED (
 SELECT p.value,l.material_id,'enhanced' FROM material_lineages l JOIN json_each(l.derived_from) p JOIN materials_v2 m ON m.material_id=p.value AND m.mime_type LIKE 'image/%' JOIN materials_v2 output ON output.material_id=l.material_id AND output.mime_type LIKE 'image/%'
 WHERE (SELECT COUNT(*) FROM json_each(l.derived_from) x JOIN materials_v2 i ON i.material_id=x.value WHERE i.mime_type LIKE 'image/%')=1
 UNION SELECT p.material_id,m.material_id,'copy' FROM materials_v2 m JOIN materials_v2 p ON p.material_id=json_extract(CASE WHEN json_valid(m.metadata_json) THEN m.metadata_json ELSE '{}' END,'$.migrated_from_material_id') AND p.sha256=m.sha256
 ${refinements}
 ), owned_images(asset_id,material_id) AS (
 SELECT s.subject_id,s.cover_material_id FROM subjects s LEFT JOIN subject_soft_deletes d ON d.subject_id=s.subject_id WHERE s.kind='person' AND s.cover_material_id IS NOT NULL AND (d.deleted_at IS NULL OR d.restored_at IS NOT NULL)
 UNION SELECT a.asset_id,a.picked_material_id FROM asset_generation_profiles a WHERE a.category='person' AND a.picked_material_id IS NOT NULL AND a.deleted_at IS NULL AND a.output_purpose='user'
 -- Split directions so SQLite can index each edge lookup instead of scanning every edge.
 UNION SELECT o.asset_id,e.child FROM owned_images o JOIN image_edges e ON e.parent=o.material_id
 UNION SELECT o.asset_id,e.parent FROM owned_images o JOIN image_edges e ON e.child=o.material_id
 )`;
}
export function imageFamily(store:Store,materialId:string) {
 return store.db.prepare(`WITH RECURSIVE ${imageVersionCtes(store)}, family(material_id) AS (VALUES(?) UNION SELECT CASE WHEN e.parent=f.material_id THEN e.child ELSE e.parent END FROM family f JOIN image_edges e ON e.parent=f.material_id OR e.child=f.material_id)
 SELECT m.material_id,m.sha256,m.created_at,COALESCE((SELECT kind FROM image_edges WHERE child=m.material_id AND kind<>'copy' ORDER BY CASE kind WHEN 'upscale' THEN 0 WHEN 'regenerated' THEN 1 ELSE 2 END LIMIT 1),'original') kind,
 CASE WHEN r.expired_at IS NULL AND d.material_id IS NULL THEN 1 ELSE 0 END available FROM family f JOIN materials_v2 m ON m.material_id=f.material_id AND m.mime_type LIKE 'image/%' LEFT JOIN generated_output_retention r ON r.material_id=m.material_id LEFT JOIN material_soft_deletes d ON d.material_id=m.material_id ORDER BY m.created_at,m.material_id`).all(materialId) as Array<{material_id:string;sha256:string;created_at:string;kind:'original'|'enhanced'|'upscale'|'regenerated';available:number}>;
}
