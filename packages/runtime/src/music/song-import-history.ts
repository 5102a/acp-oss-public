import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PlatformError, SongVersionImportReceipt, SongVersionRevalidation, SongVersionPackageTable, type SongVersionPackageTable as PackageTable } from "@acp/contract";
import type { RuntimeService } from "../store.ts";
import { LyricsFidelityService } from "./lyrics-fidelity-service.ts";
import { snapshotHash } from "../execution/json-snapshot.ts";

export const historyKey = (...values: Array<string | number>) => JSON.stringify(values);
export function importedHistory(runtime: RuntimeService, table: PackageTable, ...key: Array<string | number>): SongVersionImportReceipt | null {
  const db = runtime.getStore().db;
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='song_version_import_records'").get()) return null;
  const row = db.prepare("SELECT i.receipt_json FROM song_version_import_records r JOIN song_version_imports i ON i.import_id=r.import_id WHERE r.table_name=? AND r.record_key=?").get(table, historyKey(...key));
  return row ? SongVersionImportReceipt.parse(JSON.parse(String(row.receipt_json))) : null;
}
export function assertHistoryNotExecuted(runtime: RuntimeService, table: PackageTable, id: string): void {
  if (importedHistory(runtime, table, id)) throw new PlatformError("TASK_NOT_RUNNABLE", "导入的原回执仅为历史记录，禁止恢复派发或重发", "核验导入版本；新执行必须使用新任务身份和显式授权。", 409);
}
/** Changes to the validators invalidate a previous target-environment recheck. */
export function songRestorePolicySha(): string {
  const hash = createHash("sha256");
  for (const file of ["song-import-history.ts", "frozen-song-audio-proof.ts", "song-version-package-service.ts", "song-import-observation-service.ts", "song-service.ts", "cloud-r2t2-observation-service.ts", "../../../contract/src/music/song-version-package.ts", "lyrics-fidelity-service.ts", "native-audio-review-service.ts", "lyrics-arbitration-service.ts"]) {
    hash.update(file); hash.update(readFileSync(fileURLToPath(new URL(file, import.meta.url))));
  }
  return hash.digest("hex");
}
export function assertRestoredSongReady(runtime: RuntimeService, versionId: string): void {
  const receipt = importedHistory(runtime, "song_versions", versionId);
  if (!receipt) return;
  const supplied=runtime.getStore().db.prepare("SELECT 1 FROM song_version_materials s JOIN materials_v2 m ON m.material_id=s.material_id WHERE s.version_id=? AND (json_extract(m.metadata_json,'$.protocol') IN ('acp-t8-supplied-abc-render-v1','acp-t8-edited-abc-cloud-render-v1') OR json_extract(m.metadata_json,'$.provider')='runninghub.normal-yue2-v169')").get(versionId);
  if(supplied)throw new PlatformError('TASK_NOT_RUNNABLE','导入的曲谱渲染版本仅为历史候选，不能选版或定稿','CPU完整性再验不代表媒体、歌词或阶段1通过。',409);
  const validationRow=runtime.getStore().db.prepare("SELECT validation_json FROM song_version_import_validations WHERE import_id=? AND version_id=?").get(receipt.import_id,versionId),validation=validationRow?SongVersionRevalidation.parse(JSON.parse(String(validationRow.validation_json))):null;
  if (!validation||validation.version_id!==versionId||validation.import_id!==receipt.import_id||validation.status!=="revalidated"||validation.revalidation_result.integrity!=="passed") throw new PlatformError("TASK_NOT_RUNNABLE", "历史恢复版本尚未通过当前环境再验，不能选用或定稿", "显式运行导入再验；旧sealed报告不替代当前门禁。", 409);
  const versionRow=runtime.getStore().db.prepare("SELECT content_sha256 FROM song_versions WHERE version_id=?").get(versionId);if(versionRow?.content_sha256!==validation.version_sha256)throw new PlatformError("GRAPH_CONFLICT","版本再验摘要不匹配","重新核验冻结版本。",409);
  const db=runtime.getStore().db,rows=db.prepare("SELECT table_name,record_key,row_json FROM song_version_import_snapshots WHERE import_id=?").all(receipt.import_id);
  if(rows.length!==receipt.record_count)throw new PlatformError("GRAPH_CONFLICT","历史恢复闭包证据缺失","重新核验原版本包。",409);
  for(const entry of rows){
    const table=SongVersionPackageTable.parse(entry.table_name),original=JSON.parse(String(entry.row_json)) as Record<string,string|number|null>;
    const columns=db.prepare(`PRAGMA table_info(${table})`).all() as Array<{name:string;pk:number}>;
    const keys=columns.filter(c=>c.pk).sort((a,b)=>a.pk-b.pk),current=db.prepare(`SELECT * FROM ${table} WHERE ${keys.map(c=>`${c.name}=?`).join(" AND ")}`).get(...keys.map(c=>original[c.name]!));
    const proof=db.prepare("SELECT row_sha256 FROM song_version_import_records WHERE import_id=? AND table_name=? AND record_key=?").get(receipt.import_id,table,String(entry.record_key));
    if(!current||!proof||snapshotHash(original)!==proof.row_sha256||(!["songs","projects"].includes(table)&&snapshotHash(current)!==proof.row_sha256))throw new PlatformError("GRAPH_CONFLICT","原恢复证据已变化","显式再验，不使用过期确认。",409);
    if(table==="materials_v2"){const bytes=runtime.readMaterialV2Bytes(String(original.material_id)).bytes;if(bytes.length!==original.size_bytes||createHash("sha256").update(bytes).digest("hex")!==original.sha256)throw new PlatformError("GRAPH_CONFLICT","恢复素材实际字节已变化","恢复原CAS或重新核验。",409);}
  }
  if(validation.revalidation_result.lyrics==="pass"){
    const ref={material_id:validation.revalidation_result.report_material_id!,sha256:validation.revalidation_result.report_sha256!},bytes=runtime.readMaterialV2Bytes(ref.material_id).bytes;
    const report=JSON.parse(bytes.toString("utf8"));
    new LyricsFidelityService(runtime).assertPassed(receipt.song_id,versionId,report.audio,ref);
  }
}
