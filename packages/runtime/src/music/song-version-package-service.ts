import {NativeAudioReviewService} from './native-audio-review-service.ts';
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, lstatSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { PlatformError, SONG_VERSION_PACKAGE_MAX_BYTES, SONG_VERSION_PACKAGE_MIME, SONG_VERSION_PACKAGE_TABLES,
  SongVersionPackage, SongVersionImportInput, SongVersionImportReceipt, SongVersionImportStatus, SongVersionRevalidateInput,SongVersionRevalidation,
  type SongVersionPackageTable, type SongVersionPackageRecord } from "@acp/contract";
import type { RuntimeService } from "../store.ts";
import { SongService, canonicalSongJson } from "./song-service.ts";
import { ProductionPlanService } from "../tasks/production-plan-service.ts";
import { LyricsFidelityService } from "./lyrics-fidelity-service.ts";
import { snapshotHash } from "../execution/json-snapshot.ts";
import { historyKey, importedHistory, assertRestoredSongReady } from "./song-import-history.ts";
import { CloudR2T2ObservationService, assertCloudR2T2Partition } from "./cloud-r2t2-observation-service.ts";
import { CloudR2T2ObservationReceipt } from "@acp/contract";
import { isRetiredMusicMaterial, isRetiredMusicReceipt, rejectRetiredMusicVersion } from './generation-retirement.ts';

type PackageProofContext={cloudReceipts:CloudR2T2ObservationReceipt[]};
type Row = Record<string, string | number | null>;
const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const digest = (value: unknown) => sha(canonicalSongJson(value));
const now = () => new Date().toISOString();
function fail(message: string, status = 409): never { throw new PlatformError("GRAPH_CONFLICT", message, "使用完整同ID版本闭包包；冲突或缺损不可覆盖，导入不会执行provider。", status); }
const parse = (value: unknown) => JSON.parse(String(value));
const secretKeys = new Set(["authorization", "api_key", "apikey", "access_token", "refresh_token", "password", "cookie", "cookies", "client_secret"]);
function checkSecrets(value: unknown, depth=0): void {
  if(depth>128)fail("版本证据JSON嵌套超过安全上限",422);
  if (Array.isArray(value)) { value.forEach(item=>checkSecrets(item,depth+1)); return; }
  if (!value || typeof value !== "object") return;
  for (const [key, item] of Object.entries(value)) {
    if (secretKeys.has(key.toLowerCase()) && item !== null && item !== "") fail("版本闭包包含凭证字段，拒绝导出/导入", 422);
    checkSecrets(item,depth+1);
  }
}
function checkMaterialSecrets(_row: Row, bytes: Buffer): void { checkSecrets(parse(bytes.toString('utf8'))); }

/** Version-scoped row closure and real CAS bytes. Never a whole database backup. */
export class SongVersionPackageService {
  constructor(private readonly runtime: RuntimeService) {}
  private get db() { return this.runtime.getStore().db; }
  private ready() { if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='song_version_imports'").get()) throw new PlatformError("ADAPTER_UNAVAILABLE", "版本导入存储尚未迁移", "应用统一迁移0023；不要在请求中创建表。", 503); }
  private columns(table: SongVersionPackageTable) {
    return this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string; pk: number }>;
  }
  private key(table: SongVersionPackageTable, row: Row): string { return historyKey(...this.columns(table).filter(c => c.pk).sort((a,b) => a.pk-b.pk).map(c => row[c.name] as string | number)); }
  private one(table: SongVersionPackageTable, where: string, ...values: Array<string | number>): Row {
    const row = this.db.prepare(`SELECT * FROM ${table} WHERE ${where}`).get(...values) as Row | undefined;
    if (!row) fail(`版本闭包缺少 ${table} 所需记录`, 422); return row;
  }
  private rows(table: SongVersionPackageTable, where: string, ...values: Array<string | number>): Row[] {
    return this.db.prepare(`SELECT * FROM ${table} WHERE ${where}`).all(...values) as Row[];
  }
  private cloudAuxScope(receipts: CloudR2T2ObservationReceipt[], find: (table: SongVersionPackageTable, fields: Record<string,string|number>)=>Row[]) {
    const allowed=new Set<string>(), rows=new Map<string,{table:SongVersionPackageTable;row:Row}>(), materialIds=new Set<string>();
    const add=(table:SongVersionPackageTable,row:Row)=>{const key=`${table}:${this.key(table,row)}`;allowed.add(key);rows.set(key,{table,row});};
    const required=(table:SongVersionPackageTable,fields:Record<string,string|number>)=>{const matches=find(table,fields);if(matches.length!==1)fail(`云观察缺少唯一${table}关联记录`,422);add(table,matches[0]!);return matches[0]!;};
    for(const receipt of receipts){materialIds.add(receipt.audio.material_id);for(const p of receipt.parts){
      required('projects',{project_id:p.project_id});const job=required('graph_jobs',{job_id:p.job_id}),run=required('graph_node_runs',{node_run_id:p.node_run_id}),provider=required('graph_provider_tasks',{node_run_id:p.node_run_id});
      if(job.project_id!==p.project_id||run.project_id!==p.project_id||job.status!=='succeeded'||run.status!=='succeeded'||provider.state!=='succeeded'||provider.provider!=='runninghub'||provider.external_task_id!==p.external_task_id||provider.workflow_id!==p.workflow_id||provider.workflow_revision!==p.workflow_revision||canonicalSongJson(parse(job.run_ids_json))!==canonicalSongJson([p.node_run_id]))fail('云观察关联的Task/项目/终态不符',422);
      required('graph_revisions',{project_id:p.project_id,revision:Number(run.graph_revision)});required('workflow_document_revisions',{project_id:p.project_id,workflow_id:p.workflow_id,revision:p.workflow_revision});
      find('workflow_documents',{project_id:p.project_id,workflow_id:p.workflow_id,revision:p.workflow_revision}).forEach(r=>add('workflow_documents',r));find('graph_job_events',{job_id:p.job_id}).forEach(r=>add('graph_job_events',r));
      for(const ref of [p.source,p.transcript,p.raw_transcript,p.loader_status,p.provider_prompt_material]){materialIds.add(ref.material_id);const m=required('materials_v2',{material_id:ref.material_id});if(m.sha256!==ref.sha256)fail('云观察关联CAS SHA不符',422);if(m.project_id&&m.project_id!==receipt.project_id)required('projects',{project_id:String(m.project_id)});find('material_lineages',{material_id:ref.material_id}).forEach(r=>add('material_lineages',r));}
    }}
    return {allowed,rows:[...rows.values()],materialIds};
  }
  /** A version made by a deleted music route (Music 3, T8, normal YuE2, MuLaCover): one of its assets is a retired artifact or comes from a retired provider task. */
  private retiredVersion(version:ReturnType<SongService['getVersion']>):boolean{
    return version.assets.some(asset=>isRetiredMusicMaterial(this.runtime.getMaterialV2(asset.material_id).metadata_json)||this.rows('material_lineages','material_id=?',asset.material_id).some(line=>{
      const provider=line.produced_by?this.db.prepare('SELECT provider,receipt_json FROM graph_provider_tasks WHERE node_run_id=?').get(line.produced_by):undefined;
      if(!provider)return false;let receipt:unknown=null;try{receipt=parse(provider.receipt_json);}catch{/* an unreadable receipt is judged by its provider alone */}
      return isRetiredMusicReceipt(provider.provider,receipt);}));
  }
  /** Versions of the deleted routes stay listed and readable, but are no longer exported, imported or revalidated (2026-11-07). */
  private assertLiveVersion(version:ReturnType<SongService['getVersion']>){if(this.retiredVersion(version))rejectRetiredMusicVersion();}
  private retiredArchive(archive:SongVersionPackage){
    return archive.records.some(r=>r.table==='graph_provider_tasks'&&isRetiredMusicReceipt(r.row.provider,(()=>{try{return parse(r.row.receipt_json);}catch{return null;}})())
      ||r.table==='materials_v2'&&(()=>{try{return isRetiredMusicMaterial(parse(r.row.metadata_json));}catch{return false;}})());
  }
  private async proofContext(songId:string,versionId:string){
    const context:PackageProofContext={cloudReceipts:[]},songs=new SongService(this.runtime),seen=new Set<string>();
    const walk=async(id:string):Promise<void>=>{if(seen.has(id))return;seen.add(id);const version=songs.getVersion(songId,id);this.assertLiveVersion(version);
      context.cloudReceipts.push(...await new CloudR2T2ObservationService(this.runtime).listHistoricalAsync(songId,id));
      for(const row of this.rows('native_audio_reviews','version_id=?',id))await new NativeAudioReviewService(this.runtime).getHistoricalAsync(songId,id,String(row.review_id));
      await new LyricsFidelityService(this.runtime).listAsync(songId,id);
      if(version.parent_version_id)await walk(version.parent_version_id);
    };await walk(versionId);return context;
  }
  exportPackage(songId:string,versionId:string):Buffer{return this.exportPackageCore(songId,versionId);}
  async exportPackageAsync(songId:string,versionId:string){try{const context=await this.proofContext(songId,versionId);return this.exportPackageCore(songId,versionId,context);}catch(error){if(error instanceof PlatformError)throw error;fail('版本包强来源未通过：'+(error instanceof Error?error.message:'invalid'));}}
  private exportPackageCore(songId: string, versionId: string,context?:PackageProofContext): Buffer {
    const songs = new SongService(this.runtime), root = songs.getVersion(songId, versionId);
    const history = importedHistory(this.runtime, "song_versions", versionId);
    if (history) { if (history.version_id !== versionId) fail("祖先版本必须从原根闭包恢复，不能裁掉历史隔离信息"); const bytes=this.runtime.readMaterialV2Bytes(history.package_material_id).bytes; if(sha(bytes)!==history.package_sha256)fail("历史版本归档包损坏"); return bytes; }
    songs.validateVersionAssets(root);
    const cloudReceipts:CloudR2T2ObservationReceipt[]=[],reachableVersions=new Set<string>();
    const cloudVersions=(id:string)=>{if(reachableVersions.has(id))return;reachableVersions.add(id);const v=songs.getVersion(songId,id);this.assertLiveVersion(v);if(!context)cloudReceipts.push(...new CloudR2T2ObservationService(this.runtime).listHistorical(songId,id));if(v.parent_version_id)cloudVersions(v.parent_version_id);};cloudVersions(versionId);if(context)cloudReceipts.push(...context.cloudReceipts);
    const cloudScope=this.cloudAuxScope(cloudReceipts,(table,fields)=>this.rows(table,Object.keys(fields).map(k=>`${k}=?`).join(' AND '),...Object.values(fields)));
    const records = new Map<string, SongVersionPackageRecord>(), objects = new Map<string, { sha256: string; size_bytes: number; bytes_base64: string }>();
    const versions = new Set<string>(), materials = new Set<string>(), runs = new Set<string>(), jobs = new Set<string>(), plans = new Set<string>(), asrs = new Set<string>(), natives = new Set<string>(), arbitrations=new Set<string>();
    const add = (table: SongVersionPackageTable, row: Row) => {
      const key = this.key(table, row); if (records.has(`${table}:${key}`)) return;
      let owner=row.project_id;if(table==='graph_provider_tasks')owner=this.one('graph_node_runs','node_run_id=?',String(row.node_run_id)).project_id;if(table==='graph_job_events')owner=this.one('graph_jobs','job_id=?',String(row.job_id)).project_id;if(table==='material_lineages')owner=this.one('materials_v2','material_id=?',String(row.material_id)).project_id;
      if (owner !== undefined && owner !== null && owner !== root.project_id && !cloudScope.allowed.has(`${table}:${key}`)) fail("闭包引用未被精确云观察授权的辅助行", 422);
      for (const [name, value] of Object.entries(row)) if (typeof value === "string" && (name.endsWith("_json") || ["derived_from", "input_bindings"].includes(name))) {
        try { checkSecrets(parse(value)); } catch (error) { if (error instanceof PlatformError) throw error; fail(`闭包 ${table} JSON损坏`, 422); }
      }
      const primary=this.columns(table).filter(c=>c.pk).sort((a,b)=>a.pk-b.pk);
      const order=this.db.prepare(`SELECT rowid original_order FROM ${table} WHERE ${primary.map(c=>`${c.name}=?`).join(" AND ")}`).get(...primary.map(c=>row[c.name]!));
      records.set(`${table}:${key}`, { table, key, row_sha256: digest(row), original_order:Number(order!.original_order), row });
      if (records.size > 20000) fail("版本闭包超过有界记录数量", 422);
    };
    const walkMaterialRefs = (value: unknown): void => {
      if (typeof value === "string" && /^matv2_[a-f0-9-]+$/i.test(value)) { material(value); return; }
      if (Array.isArray(value)) value.forEach(walkMaterialRefs);
      else if (value && typeof value === "object") Object.values(value).forEach(walkMaterialRefs);
    };
    const asr = (id: string) => { if (asrs.has(id)) return; asrs.add(id); const row = this.one("asr_transcriptions", "transcription_id=?", id);
      if (!["succeeded", "failed", "canceled"].includes(String(row.status))) fail("活动语音识别不能作为历史恢复", 422);
      add("asr_transcriptions", row); material(String(row.source_material_id)); if (row.response_json) walkMaterialRefs(parse(row.response_json)); };
    const native = (id: string) => { if (natives.has(id)) return; natives.add(id); const row = this.one("native_audio_reviews", "review_id=?", id);
      if (!["observed", "needs_review", "failed", "submission_unknown"].includes(String(row.status))) fail("活动原音请求不能作为历史恢复", 422);
      add("native_audio_reviews", row); walkMaterialRefs(parse(row.receipt_json)); };
    const arbitration=(id:string)=>{if(arbitrations.has(id))return;arbitrations.add(id);const row=this.one('lyrics_arbitrations','arbitration_id=?',id);if(!['observed','needs_review','failed','submission_unknown'].includes(String(row.status)))fail('活动仲裁不能作为历史恢复',422);add('lyrics_arbitrations',row);walkMaterialRefs(parse(row.receipt_json));};
    const plan = (id: string) => { if (plans.has(id)) return; plans.add(id); const row = this.one("production_plans", "plan_id=?", id);
      if (!["succeeded", "failed", "canceled"].includes(String(row.status))) fail("活动制作计划不能作为历史恢复", 422);
      add("production_plans", row); if (row.parent_plan_id) plan(String(row.parent_plan_id)); walkMaterialRefs(parse(row.definition_json));
      for (const stage of this.rows("production_plan_stages", "plan_id=?", id)) { add("production_plan_stages", stage); for (const k of ["outputs_json", "review_bundle_json"]) if (stage[k]) walkMaterialRefs(parse(stage[k])); if (stage.job_id) job(String(stage.job_id)); }
      for (const review of this.rows("production_plan_reviews", "plan_id=?", id)) { add("production_plan_reviews", review); walkMaterialRefs(parse(review.review_json)); }
      for (const event of this.rows("production_plan_events", "plan_id=?", id)) { add("production_plan_events", event); walkMaterialRefs(parse(event.payload_json)); }
    };
    const job = (id: string) => { if (jobs.has(id)) return; jobs.add(id); const row = this.one("graph_jobs", "job_id=?", id);
      if (!["succeeded", "failed", "canceled"].includes(String(row.status))) fail("活动音乐任务不能导入为历史", 422);
      add("graph_jobs", row); for (const event of this.rows("graph_job_events", "job_id=?", id)) add("graph_job_events", event);
      (parse(row.run_ids_json) as string[]).forEach(run); for (const stage of this.rows("production_plan_stages", "job_id=?", id)) plan(String(stage.plan_id));
    };
    const run = (id: string) => { if (runs.has(id)) return; runs.add(id); const row = this.one("graph_node_runs", "node_run_id=?", id);
      if (!["succeeded", "failed", "canceled"].includes(String(row.status))) fail("活动run不能导入为历史", 422);
      add("graph_node_runs", row); walkMaterialRefs(parse(row.inputs_json)); walkMaterialRefs(parse(row.outputs_json));
      const receipt = this.db.prepare("SELECT * FROM graph_provider_tasks WHERE node_run_id=?").get(id) as Row | undefined;
      if (receipt) {
        if (!["succeeded", "failed", "canceled"].includes(String(receipt.state))) fail("未决provider不能导入为可恢复任务", 422);
        add("graph_provider_tasks", receipt);
      }
      for (const item of this.rows("graph_jobs", "EXISTS (SELECT 1 FROM json_each(run_ids_json) WHERE value=?)", id)) job(String(item.job_id));
    };
    const material = (id: string) => { if (materials.has(id)) return; materials.add(id); const row = this.one("materials_v2", "material_id=?", id), content = this.runtime.readMaterialV2Bytes(id);
      if (sha(content.bytes) !== row.sha256 || content.bytes.length !== row.size_bytes || row.storage_object_id !== `${String(row.sha256).slice(0,2)}/${row.sha256}`) fail("闭包素材CAS或SHA不一致", 422);
      if(row.mime_type==="application/json")checkMaterialSecrets(row,content.bytes);
      add("materials_v2", row); objects.set(String(row.sha256), { sha256: String(row.sha256), size_bytes: content.bytes.length, bytes_base64: content.bytes.toString("base64") });
      for (const line of this.rows("material_lineages", "material_id=?", id)) { add("material_lineages", line); walkMaterialRefs(parse(line.derived_from)); walkMaterialRefs(parse(line.input_bindings));
        if (line.produced_by && this.db.prepare("SELECT 1 FROM graph_node_runs WHERE node_run_id=?").get(line.produced_by)) run(String(line.produced_by)); }
      const metadata = parse(row.metadata_json);
      if (metadata.native_audio_review_id) native(String(metadata.native_audio_review_id));
      if(metadata.lyrics_arbitration_id)arbitration(String(metadata.lyrics_arbitration_id));
      if (metadata.transcription_id && this.db.prepare("SELECT 1 FROM asr_transcriptions WHERE transcription_id=?").get(metadata.transcription_id)) asr(String(metadata.transcription_id));
      for (const item of this.rows("asr_transcriptions", "source_material_id=?", id)) asr(String(item.transcription_id));
    };
    const version = (id: string) => { if (versions.has(id)) return; versions.add(id); const row = this.one("song_versions", "version_id=? AND song_id=?", id, songId); add("song_versions", row);
      const view = songs.getVersion(songId, id); songs.validateVersionAssets(view);this.assertLiveVersion(view); if (view.parent_version_id) version(view.parent_version_id);
      for (const item of this.rows("song_version_materials", "version_id=?", id)) { add("song_version_materials", item); material(String(item.material_id)); }
      const subject = view.usage.subject;
      if (subject.subject_id) { const row = this.one("subjects", "subject_id=?", subject.subject_id); add("subjects", row); if (subject.subject_version) add("subject_versions", this.one("subject_versions", "subject_id=? AND version=?", subject.subject_id, subject.subject_version)); for (const k of ["cover_material_id", "voice_material_id"]) if (row[k]) material(String(row[k])); walkMaterialRefs(parse(row.material_ids_json)); }
      for (const event of this.rows("song_events", "song_id=? AND version_id=?", songId, id)) { add("song_events", event); walkMaterialRefs(parse(event.detail_json)); }
      for (const item of this.rows("native_audio_reviews", "version_id=?", id)) native(String(item.review_id));
      if(this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='lyrics_arbitrations'").get()){
       for(const item of this.rows('lyrics_arbitrations','version_id=?',id))arbitration(String(item.arbitration_id));
       for(const item of this.rows('lyrics_arbitration_diagnostics','version_id=?',id)){add('lyrics_arbitration_diagnostics',item);material(String(item.material_id));material(String(item.audio_material_id));}
      }
    };
    for(const r of cloudReceipts){add('cloud_r2t2_observations',this.one('cloud_r2t2_observations','observation_id=?',r.observation_id));material(r.observation_material.material_id);material(r.audio.material_id);job(r.job_id);if(r.production_plan_id!==null)plan(r.production_plan_id);}
    for(const item of cloudScope.rows)add(item.table,item.row);
    for(const r of cloudReceipts)for(const p of r.parts){job(p.job_id);run(p.node_run_id);for(const ref of [p.source,p.transcript,p.raw_transcript,p.loader_status,p.provider_prompt_material])material(ref.material_id);}
    add("projects", this.one("projects", "project_id=?", root.project_id)); add("songs", this.one("songs", "song_id=?", songId)); version(versionId);
    // Only immutable referenced library revisions; canvas/project graph data is excluded.
    for (const item of [...records.values()].filter(r => r.table === "production_plan_stages" && r.row.node_snapshot_json)) {
      const node = parse(item.row.node_snapshot_json), config = node.config ?? node.params ?? {};
      if (config.workflow_id && String(config.workflow_id).startsWith("wf_")) {
        const revision = Number(config.workflow_revision); const history = this.rows("workflow_document_revisions", "project_id=? AND workflow_id=? AND revision=?", root.project_id, config.workflow_id, revision);
        history.forEach(row => add("workflow_document_revisions", row)); const current = this.rows("workflow_documents", "project_id=? AND workflow_id=? AND revision=?", root.project_id, config.workflow_id, revision); current.forEach(row => add("workflow_documents", row));
      }
    }
    const archive = SongVersionPackage.parse({ schema_version: 1, format: "acp-song-version-package-v1", source_project_id: root.project_id, song_id: songId, root_version_id: versionId, root_version_sha256: root.content_sha256,
      records: [...records.values()].sort((a,b) => `${a.table}:${a.key}`.localeCompare(`${b.table}:${b.key}`)), objects: [...objects.values()].sort((a,b) => a.sha256.localeCompare(b.sha256)),
      bounds: { same_id_restore_only: true, historical_receipts_only: true, includes_credentials: false, includes_model_weights: false, provider_dispatch_allowed: false } });
    const bytes = Buffer.from(JSON.stringify(archive)); if (bytes.length > SONG_VERSION_PACKAGE_MAX_BYTES) fail("完整版本包超过256MiB，不能截断导出", 413); return bytes;
  }
  private validate(bytes: Buffer) {
    if (bytes.length > SONG_VERSION_PACKAGE_MAX_BYTES) fail("版本包超过256MiB", 413);
    let archive: SongVersionPackage; try { archive = SongVersionPackage.parse(JSON.parse(bytes.toString("utf8"))); } catch { fail("版本包格式不合法", 422); }
    const recordKeys = new Set<string>(), recordOrders=new Set<string>(), materialRows = archive.records.filter(r => r.table === "materials_v2"), objects = new Map<string, Buffer>();
    for (const object of archive.objects) {
      if (objects.has(object.sha256) || object.bytes_base64.length%4 || /[^A-Za-z0-9+/=]/.test(object.bytes_base64)) fail("版本包对象重复或base64不合法", 422);
      const body = Buffer.from(object.bytes_base64, "base64"); if (body.toString("base64")!==object.bytes_base64 || body.length !== object.size_bytes || sha(body) !== object.sha256) fail("版本包对象实际SHA/长度不符", 422); objects.set(object.sha256, body);
    }
    const reachable=new Set<string>(),versionRows=new Map(archive.records.filter(r=>r.table==='song_versions').map(r=>[String(r.row.version_id),r.row]));
    const walkVersions=(id:string)=>{if(reachable.has(id))return;const row=versionRows.get(id);if(!row||row.song_id!==archive.song_id||row.project_id!==archive.source_project_id)fail('云观察根版本/祖先闭包不匹配',422);reachable.add(id);const v=parse(row.payload_json);if(v.parent_version_id)walkVersions(String(v.parent_version_id));};walkVersions(archive.root_version_id);
    const cloudReceipts=archive.records.filter(r=>r.table==='cloud_r2t2_observations').map(({row})=>{
      const r=CloudR2T2ObservationReceipt.parse(parse(row.receipt_json)),version=versionRows.get(String(row.version_id));
      if(!version||!reachable.has(String(row.version_id))||row.project_id!==archive.source_project_id||row.song_id!==archive.song_id||r.project_id!==archive.source_project_id||r.song_id!==archive.song_id||r.version_id!==row.version_id||r.observation_id!==row.observation_id||r.version_sha256!==version.content_sha256||r.audio.material_id!==row.audio_material_id||r.input_sha256!==row.input_sha256||r.created_at!==row.created_at||!parse(version.payload_json).assets.some((a:any)=>a.role==='audio'&&a.material_id===r.audio.material_id&&a.sha256===r.audio.sha256))fail('云观察不属于根版本精确原音',422);
      assertCloudR2T2Partition(r.parts,r.total_samples);return r;
    });
    const cloudScope=this.cloudAuxScope(cloudReceipts,(table,fields)=>archive.records.filter(r=>r.table===table&&Object.entries(fields).every(([k,v])=>r.row[k]===v)).map(r=>r.row));
    for (const record of archive.records) {
      const columns = this.columns(record.table).map(c => c.name).sort();
      if (canonicalSongJson(Object.keys(record.row).sort()) !== canonicalSongJson(columns) || record.key !== this.key(record.table, record.row) || digest(record.row) !== record.row_sha256 || recordKeys.has(`${record.table}:${record.key}`)) fail("版本包行schema、身份、SHA或唯一性不符", 422);
      recordKeys.add(`${record.table}:${record.key}`);
      if(recordOrders.has(`${record.table}:${record.original_order}`))fail("历史表原始顺序重复",422);recordOrders.add(`${record.table}:${record.original_order}`);
      let owner=record.row.project_id;
      if(record.table==='graph_provider_tasks')owner=archive.records.find(r=>r.table==='graph_node_runs'&&r.row.node_run_id===record.row.node_run_id)?.row.project_id;
      if(record.table==='graph_job_events')owner=archive.records.find(r=>r.table==='graph_jobs'&&r.row.job_id===record.row.job_id)?.row.project_id;
      if(record.table==='material_lineages')owner=archive.records.find(r=>r.table==='materials_v2'&&r.row.material_id===record.row.material_id)?.row.project_id;
      if (owner !== undefined && owner !== null && owner !== archive.source_project_id&&!cloudScope.allowed.has(`${record.table}:${record.key}`)) fail("版本包包含非精确云观察关联的其他项目行", 422);
      for (const [key,value] of Object.entries(record.row)) if (typeof value === "string" && (key.endsWith("_json") || ["derived_from", "input_bindings"].includes(key))) { try { checkSecrets(parse(value)); } catch (error) { if (error instanceof PlatformError) throw error; fail("历史JSON损坏", 422); } }
      if (["graph_jobs", "graph_node_runs"].includes(record.table) && !["succeeded", "failed", "canceled"].includes(String(record.row.status))) fail("不能恢复活动任务", 422);
      if (record.table === "graph_provider_tasks" && !["succeeded", "failed", "canceled"].includes(String(record.row.state))) fail("不能恢复未决provider", 422);
      if (record.table === "production_plans" && !["succeeded", "failed", "canceled"].includes(String(record.row.status))) fail("不能恢复活动计划",422);
      if (record.table === "asr_transcriptions" && !["succeeded", "failed", "canceled"].includes(String(record.row.status))) fail("不能恢复活动识别",422);
      if (record.table === "native_audio_reviews" && !["observed", "needs_review", "failed", "submission_unknown"].includes(String(record.row.status))) fail("不能恢复活动原音观察",422);
      if(record.table==='lyrics_arbitrations'&&!['observed','needs_review','failed','submission_unknown'].includes(String(record.row.status)))fail('不能恢复活动歌词仲裁',422);
      if (record.table === "materials_v2") { const row = record.row, body = objects.get(String(row.sha256)); if (!body || body.length !== row.size_bytes || row.storage_object_id !== `${String(row.sha256).slice(0,2)}/${row.sha256}`) fail("素材不在完整CAS闭包或storage key不安全", 422);
      }
    }
    if (!archive.records.some(r => r.table === "projects" && r.row.project_id === archive.source_project_id) || !archive.records.some(r => r.table === "songs" && r.row.song_id === archive.song_id) || !archive.records.some(r => r.table === "song_versions" && r.row.version_id === archive.root_version_id && r.row.content_sha256 === archive.root_version_sha256)) fail("版本包根身份缺失", 422);
    if (new Set(materialRows.map(r => String(r.row.sha256))).size !== objects.size) fail("版本包含不属于素材闭包的对象", 422);
    for(const record of materialRows)if(record.row.mime_type==="application/json"){try{checkMaterialSecrets(record.row,objects.get(String(record.row.sha256))!);}catch(error){if(error instanceof PlatformError)throw error;fail("JSON素材不是完整可解析证据",422);}}
    return { archive, objects };
  }
  get(importId: string): SongVersionImportReceipt { this.ready(); const row = this.db.prepare("SELECT receipt_json FROM song_version_imports WHERE import_id=?").get(importId); if (!row) throw new PlatformError("TASK_NOT_FOUND", "历史导入不存在", "使用实际import_id。", 404); return SongVersionImportReceipt.parse(parse(row.receipt_json)); }
  status(songId: string, versionId: string): SongVersionImportStatus {
    const version=new SongService(this.runtime).getVersion(songId, versionId),hasAudio=version.assets.some(asset=>["audio","original_audio","master"].includes(asset.role)); const receipt = importedHistory(this.runtime, "song_versions", versionId);
    // Versions of the deleted music routes are history only: never selected, finalized or observed again.
    const retired=this.retiredVersion(version);
    // Spec W0 R2: commercial versions are finalized only by the user's confirmation on the song pipeline page.
    const pageOnly=version.usage.purpose==='commercial',pageReason=pageOnly?{finalize_blocked_reason:'在歌曲流水线页面由用户确认定稿'}:{};
    if (!receipt) return SongVersionImportStatus.parse({ historical_import: false, import_id: null, requires_revalidation: false, can_select: !retired, can_finalize: hasAudio&&!retired&&!pageOnly, can_observe:false, archived_selected: false, archived_finalized: false, ...pageReason });
    const row = this.db.prepare("SELECT row_json FROM song_version_import_snapshots WHERE import_id=? AND table_name='songs'").get(receipt.import_id);
    const original = row ? parse(row.row_json) : {}; let ready = false;
    try { assertRestoredSongReady(this.runtime,versionId); ready = true; } catch { /* Persistent history stays quarantined on stale/missing proof. */ }
    return SongVersionImportStatus.parse({ historical_import: true, import_id: receipt.import_id, requires_revalidation: !ready, can_select: ready&&!retired, can_finalize: ready&&hasAudio&&!retired&&!pageOnly, can_observe:false, archived_selected: original.selected_version_id === versionId, archived_finalized: original.finalized_version_id ===versionId, ...pageReason });
  }
  importPackage(raw:SongVersionImportInput):SongVersionImportReceipt{return this.importPackageCore(raw);}
  /** Untrusted archives are reconstructed in an owned empty sandbox and CPU
   * validated before target writes. No collector or full archive derivation
   * runs inside a SQLite transaction. */
  /** Untrusted archives are validated before target writes; archives of the deleted music routes are refused. */
  async importPackageAsync(raw:SongVersionImportInput){return this.importPackageCore(raw);}
  private importPackageCore(raw: SongVersionImportInput): SongVersionImportReceipt {
    this.ready(); const input = SongVersionImportInput.parse(raw), locator = this.runtime.getMaterialV2(input.package_material_id), bytes = this.runtime.readMaterialV2Bytes(input.package_material_id).bytes;
    if (locator.project_id !== null || locator.mime_type !== SONG_VERSION_PACKAGE_MIME || locator.sha256 !== input.package_sha256 || sha(bytes) !== input.package_sha256) fail("导入定位素材需global包及准确实际SHA", 422);
    const old = this.db.prepare("SELECT receipt_json,package_sha256 FROM song_version_imports WHERE idempotency_key=?").get(input.idempotency_key);
    if (old) { if (old.package_sha256 !== input.package_sha256) fail("导入幂等键已绑定其他包"); return SongVersionImportReceipt.parse(parse(old.receipt_json)); }
    const { archive, objects } = this.validate(bytes);
    if(this.retiredArchive(archive))rejectRetiredMusicVersion();
    for(const table of SONG_VERSION_PACKAGE_TABLES.filter(table=>!["materials_v2","material_lineages"].includes(table))) if(this.db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get()) fail("首版同ID恢复仅允许空domain库，不能覆盖现有项目或共享主体");
    for (const record of archive.records) {
      const primary = this.columns(record.table).filter(c => c.pk).sort((a,b)=>a.pk-b.pk);
      if (this.db.prepare(`SELECT 1 FROM ${record.table} WHERE ${primary.map(c=>`${c.name}=?`).join(" AND ")}`).get(...primary.map(c=>record.row[c.name]!))) fail(`目标UUID已存在：${record.table}，拒绝覆盖`);
    }
    const importId = `songimport_${randomUUID()}`, at = now();
    const receipt = SongVersionImportReceipt.parse({ schema_version: 1, import_id: importId, package_sha256: input.package_sha256, package_material_id: input.package_material_id,
      source_project_id: archive.source_project_id, song_id: archive.song_id, version_id: archive.root_version_id, version_sha256: archive.root_version_sha256,
      status: "imported_requires_revalidation", history_only: true, material_count: archive.records.filter(r=>r.table==="materials_v2").length, record_count: archive.records.length,
      revalidation_result: { integrity: "not_checked", lyrics: "not_checked", reasons: ["historical_reports_require_current_environment_revalidation"], report_material_id: null, report_sha256: null }, created_at: at, updated_at: at });
    const root = resolve(this.runtime.getMaterialStorageRoot());
    mkdirSync(root,{recursive:true}); if(lstatSync(root).isSymbolicLink())fail("CAS根不能是链接",422);
    for (const [hash, body] of objects) { const target = resolve(root, hash.slice(0,2), hash); if (!target.startsWith(root+sep)) fail("CAS目标越界",422); mkdirSync(dirname(target),{recursive:true}); if(lstatSync(dirname(target)).isSymbolicLink())fail("CAS分片不能是链接",422); if (existsSync(target)) { if(lstatSync(target).isSymbolicLink()||!lstatSync(target).isFile()||sha(readFileSync(target))!==hash) fail("目标CAS已有不同字节或链接"); } else { const tmp=join(root,"tmp",`upload-${randomUUID()}.part`); mkdirSync(dirname(tmp),{recursive:true}); if(lstatSync(dirname(tmp)).isSymbolicLink())fail("CAS临时目录不能是链接",422); writeFileSync(tmp,body,{flag:"wx"}); renameSync(tmp,target); } }
    return this.runtime.getStore().transaction(() => {
      const concurrent=this.db.prepare("SELECT receipt_json,package_sha256 FROM song_version_imports WHERE idempotency_key=?").get(input.idempotency_key);
      if(concurrent){if(concurrent.package_sha256!==input.package_sha256)fail("导入幂等键已绑定其他包");return SongVersionImportReceipt.parse(parse(concurrent.receipt_json));}
      for(const table of SONG_VERSION_PACKAGE_TABLES.filter(table=>!["materials_v2","material_lineages"].includes(table)))if(this.db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get())fail("目标domain在导入期间已有内容，拒绝覆盖");
      this.db.exec("PRAGMA defer_foreign_keys=ON");
      for (const table of SONG_VERSION_PACKAGE_TABLES) for (const record of archive.records.filter(r=>r.table===table).sort((a,b)=>a.original_order-b.original_order)) {
        const original = record.row, row = table === "songs" ? { ...original, selected_version_id: null, finalized_version_id: null, finalization_json: null } : original;
        const columns = Object.keys(row); this.db.prepare(`INSERT INTO ${table} (${columns.join(",")}) VALUES (${columns.map(()=>"?").join(",")})`).run(...columns.map(c=>row[c]!));
      }
      // Product spec 1.13: the imported version is selected automatically (never finalized). Decided here from the restored rows, written after the closure comparison below.
      const auto=this.autoSelectPlan(archive.song_id,archive.root_version_id,at);
      const stored=auto?SongVersionImportReceipt.parse({...receipt,auto_select:auto.receipt}):receipt;
      this.db.prepare("INSERT INTO song_version_imports VALUES(?,?,?,?,?,?,?,?,?,?)").run(importId,input.idempotency_key,input.package_sha256,input.package_material_id,archive.source_project_id,archive.song_id,archive.root_version_id,JSON.stringify(stored),at,at);
      for (const record of archive.records) { this.db.prepare("INSERT INTO song_version_import_records VALUES(?,?,?,?)").run(importId,record.table,record.key,record.row_sha256); this.db.prepare("INSERT INTO song_version_import_snapshots VALUES(?,?,?,?)").run(importId,record.table,record.key,JSON.stringify(record.row)); }
      this.verify(importId); if (this.db.prepare("PRAGMA foreign_key_check").all().length) fail("历史闭包存在悬空FK",422);
      // Rebuild the exact reachable closure before committing: extra same-project rows are not a backup loophole.
      this.db.prepare("DELETE FROM song_version_import_records WHERE import_id=?").run(importId);
      const rebuilt=SongVersionPackage.parse(parse(this.exportPackage(archive.song_id,archive.root_version_id).toString("utf8")));
      if(canonicalSongJson(rebuilt.records.map(r=>`${r.table}:${r.key}`).sort())!==canonicalSongJson(archive.records.map(r=>`${r.table}:${r.key}`).sort()))fail("版本包不是根版本的精确受限依赖闭包",422);
      for(const record of archive.records)this.db.prepare("INSERT INTO song_version_import_records VALUES(?,?,?,?)").run(importId,record.table,record.key,record.row_sha256);
      if(auto?.write)auto.write();
      return stored;
    });
  }
  /** The automatic selection of an imported version (product spec 1.13): the receipt block and, for a selectable version, the write (songs row + `selected` event, one revision step as SongService.select). */
  private autoSelectPlan(songId:string,versionId:string,at:string):{receipt:NonNullable<SongVersionImportReceipt['auto_select']>;write?:()=>void}{
    const song=this.db.prepare("SELECT revision FROM songs WHERE song_id=?").get(songId) as {revision:number}|undefined;
    if(!song)fail('导入的歌曲行缺失',422);
    const revision=song!.revision+1;
    return {receipt:{state:'selected',reason:'导入已有发行包时平台自动选定该版本（唯一的自动人工决定例外）；未定稿',version_id:versionId,selected_at:at,song_revision:revision},
      write:()=>{
        const before=this.db.prepare("SELECT selected_version_id,finalized_version_id FROM songs WHERE song_id=?").get(songId) as {selected_version_id:string|null;finalized_version_id:string|null};
        this.db.prepare("UPDATE songs SET selected_version_id=?,finalized_version_id=NULL,finalization_json=NULL,revision=?,updated_at=? WHERE song_id=?").run(versionId,revision,at,songId);
        this.db.prepare("INSERT INTO song_events (event_id,song_id,revision,kind,version_id,detail_json,created_at) VALUES (?,?,?,?,?,?,?)")
          .run(`songev_${randomUUID()}`,songId,revision,'selected',versionId,JSON.stringify({previous_version_id:before.selected_version_id,invalidated_finalization:before.finalized_version_id,automatic:'release_package_import'}),at);
      }};
  }
  private verify(importId: string): void {
    const receipt=this.get(importId),songs=new SongService(this.runtime);
    for(const original of this.db.prepare("SELECT table_name,record_key,row_json FROM song_version_import_snapshots WHERE import_id=?").all(importId)){
      const table=String(original.table_name) as SongVersionPackageTable,row=parse(original.row_json) as Row,primary=this.columns(table).filter(c=>c.pk).sort((a,b)=>a.pk-b.pk),current=this.one(table,primary.map(c=>`${c.name}=?`).join(" AND "),...primary.map(c=>row[c.name] as string|number));
      if(!["songs","projects"].includes(table)&&digest(row)!==digest(current))fail(`历史不可变证据已变化：${table}`);
      if(table==="materials_v2"){const bytes=this.runtime.readMaterialV2Bytes(String(row.material_id)).bytes;if(sha(bytes)!==row.sha256||bytes.length!==row.size_bytes)fail("历史闭包素材实际字节损坏");}
      if(table==="graph_provider_tasks"&&row.provider==="comfyui.direct"){const proof=parse(row.receipt_json);if(!proof.context||snapshotHash(proof.context)!==row.request_hash)fail("历史provider请求快照摘要不一致",422);}
    }
    for (const row of this.db.prepare("SELECT record_key FROM song_version_import_records WHERE import_id=? AND table_name='song_versions'").all(importId)) { const id=parse(row.record_key)[0]; const version=songs.getVersion(receipt.song_id,id); songs.validateVersionAssets(version);this.assertLiveVersion(version);new CloudR2T2ObservationService(this.runtime).listHistorical(receipt.song_id,id); }
    for (const row of this.db.prepare("SELECT record_key FROM song_version_import_records WHERE import_id=? AND table_name='production_plans'").all(importId)) new ProductionPlanService(this.runtime).get(parse(row.record_key)[0]);
  }
  assertImportIntegrity(importId:string): SongVersionImportReceipt {this.verify(importId);return this.get(importId);}
  async assertImportIntegrityAsync(importId:string){const receipt=this.get(importId);await this.proofContext(receipt.song_id,receipt.version_id);this.verify(importId);return this.get(importId);}
  async revalidateAsync(importId:string,raw:SongVersionRevalidateInput){return this.revalidate(importId,raw);}
  boundVersion(importId:string,versionId?:string){const receipt=this.get(importId),id=versionId??receipt.version_id,history=importedHistory(this.runtime,"song_versions",id);if(!history||history.import_id!==importId)fail("版本不属于该导入闭包",422);const version=new SongService(this.runtime).getVersion(receipt.song_id,id);if(version.project_id!==receipt.source_project_id)fail("闭包版本项目不匹配",422);return version;}
  validation(importId:string,versionId?:string):SongVersionRevalidation{
    const receipt=this.get(importId),version=this.boundVersion(importId,versionId),row=this.db.prepare("SELECT validation_json FROM song_version_import_validations WHERE import_id=? AND version_id=?").get(importId,version.version_id);
    if(row){const value=SongVersionRevalidation.parse(parse(row.validation_json));if(value.version_sha256!==version.content_sha256||value.version_id!==version.version_id||value.import_id!==importId)fail("每版再验身份不匹配");return value;}
    return SongVersionRevalidation.parse({import_id:importId,version_id:version.version_id,version_sha256:version.content_sha256,status:"imported_requires_revalidation",revalidation_result:{integrity:"not_checked",lyrics:"not_checked",reasons:["current_version_revalidation_required"],report_material_id:null,report_sha256:null},updated_at:receipt.created_at});
  }
  revalidate(importId: string, raw: SongVersionRevalidateInput): SongVersionRevalidation {
    const input=SongVersionRevalidateInput.parse(raw); const receipt=this.get(importId); this.verify(importId); const version=this.boundVersion(importId,input.version_id);
    // Integrity only: a fresh lyrics observation of a restored version needs a current-environment check, so lyrics stay inconclusive.
    const lyrics: SongVersionImportReceipt["revalidation_result"]["lyrics"]=version.lyrics&&version.assets.some(asset=>["audio","original_audio","master"].includes(asset.role))?"inconclusive":"not_applicable";
    const next=SongVersionRevalidation.parse({import_id:importId,version_id:version.version_id,version_sha256:version.content_sha256,status:lyrics==="not_applicable"?"revalidated":"imported_requires_revalidation",updated_at:now(),revalidation_result:{integrity:"passed",lyrics,reasons:lyrics==="not_applicable"?[]:["current_runtime_complete_observation_required"],report_material_id:null,report_sha256:null}});
    this.db.prepare("INSERT INTO song_version_import_validations VALUES(?,?,?,?) ON CONFLICT(import_id,version_id) DO UPDATE SET version_sha256=excluded.version_sha256,validation_json=excluded.validation_json").run(importId,version.version_id,version.content_sha256,JSON.stringify(next));
    if(version.version_id===receipt.version_id){const root={...receipt,status:next.status,updated_at:next.updated_at,revalidation_result:next.revalidation_result};this.db.prepare("UPDATE song_version_imports SET receipt_json=?,updated_at=? WHERE import_id=?").run(JSON.stringify(root),next.updated_at,importId);}return next;
  }
}
