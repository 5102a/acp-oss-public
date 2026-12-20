import{verifyV1ProducedVideoOutputs}from'./v1-retained-videos.ts';
import{verifyH3CompiledSegment,H3_REF_COMPILER}from'./h3-ref-compiler.ts';
import{SopSegmentsDocument,DramaSopRun,DramaSopArtifactRef}from'@acp/contract';
import{markTrustedF1Export,normalizeSopPanelRegion}from'./f1-export-proof.ts';
import { createHash } from "node:crypto";
import {statSync} from 'node:fs';
import {resolve,relative,isAbsolute} from 'node:path';
import type { DatabaseSync } from "node:sqlite";
import { SqliteSopExecutionRepository } from "./execution-bridge.ts";
import { snapshotHash } from "../execution/json-snapshot.ts";
import type { GraphJobView } from "../graph-job-service.ts";
import { verifySopCloudTaskSource } from "./cloud-stage-producer.ts";
import {verifyA1RetainedAssets} from './a1-retained-assets.ts';
import{verifyS1RetainedStoryboards,canonicalS1StoryboardManifest,withS1SourceVerificationScope,readS1ScopeVerifiedCasBytes}from'./s1-retained-storyboards.ts';
import { PlatformError, type MaterialDescriptor, type AgentSession } from "@acp/contract";
import {verifyNativeOmpAuthorReceipt} from "./omp-author.ts";
export {verifyNativeOmpAuthorReceipt} from "./omp-author.ts";
import {canonicalizeP1Reply,P1_CANONICALIZER} from './p1-canonicalizer.ts';
import {SopStageProducerConfig} from '@acp/contract';
import{issueOwnedEpisodeSpec}from'./episode-spec.ts';

export type SopArtifactReference = { material_id: string; revision: number; sha256: string };
export type LoadedSopArtifact = {
  ref: SopArtifactReference; project_id: string; bytes: Buffer; source_verified: boolean; mime_type: string;
  author_source_ids?: string[]; author_verified?: boolean;
};
export interface SopCasReader {
  getMaterialV2(id: string): MaterialDescriptor;
  readMaterialV2Bytes(id: string): { bytes: Buffer; mime: string };
}
/** Actual CAS identity and persisted Graph/Agent authorship; metadata alone never
 * establishes authorship. Imported/user materials remain author_verified=false. */
export class SopRuntimeArtifactReader {
  private v1ReadScope:Map<string,{fingerprint:string;children:ReturnType<typeof verifySopCloudTaskSource>[]}>|null=null;
  constructor(private readonly runtime: SopCasReader, private readonly store: { db: DatabaseSync }) {}
  private scopedRead<T>(read:()=>T):T{const previous=this.v1ReadScope;if(!previous)this.v1ReadScope=new Map();try{return withS1SourceVerificationScope(this.store.db,this.runtime,read);}finally{this.v1ReadScope=previous;}}
  read(projectId: string, ref: SopArtifactReference): LoadedSopArtifact {
    return this.scopedRead(()=>this.readScoped(projectId,ref));
  }
  readMany(projectId:string,refs:readonly SopArtifactReference[]):LoadedSopArtifact[]{
    return this.scopedRead(()=>refs.map(ref=>this.readScoped(projectId,ref)));
  }
  /** Short commit freshness check only: no author/plan/media verification or pass cache. */
  prepareSourceCommitCheck(projectId:string,sessionIds:readonly string[]=[]):(()=>boolean)|null {
    const db=this.store.db,cas=this.runtime as SopCasReader&{getMaterialStorageRoot?:()=>string};
    if(typeof cas.getMaterialStorageRoot!=='function'||db.isTransaction)return null;
    try{
      const tables=['materials_v2','agent_sessions','drama_sop_producer_jobs','drama_sop_producer_receipts','drama_sop_stage_executions','drama_sop_execution_profiles','drama_sop_cloud_tasks','drama_sop_runs','graph_jobs','graph_node_runs','graph_provider_tasks','graph_job_events','graph_revisions','material_lineages','drama_sop_rh_budget_accounts','drama_sop_rh_budget_reservations','drama_sop_checkpoint_policies','drama_sop_checkpoint_jobs','drama_sop_checkpoint_commands'];
      let rowCount=0,inputBytes=0;
      const materialRows=db.prepare('SELECT material_id FROM materials_v2 WHERE project_id=?').all(projectId),sourceSessions=new Set(sessionIds);
      if(!materialRows.length||materialRows.length>512)return null;
      for(const row of materialRows){const descriptor=cas.getMaterialV2(String(row.material_id)),id=descriptor.metadata_json.agent_session_id;if(typeof id==='string'&&id)sourceSessions.add(id);}
      if(sourceSessions.size>512)return null;
      const checks=tables.map(table=>{
        if(!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table))return()=>!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table);
        const columns=db.prepare(`PRAGMA table_info(${table})`).all().map(c=>String(c.name)),scoped=columns.includes('project_id');
        let where=scoped?' WHERE project_id=?':'',args:string[]=scoped?[projectId]:[];
        if(!scoped){
          if(table==='graph_provider_tasks'&&columns.includes('node_run_id')){where=' WHERE node_run_id IN (SELECT node_run_id FROM graph_node_runs WHERE project_id=?)';args=[projectId];}
          else if(table==='graph_job_events'&&columns.includes('job_id')){where=' WHERE job_id IN (SELECT job_id FROM graph_jobs WHERE project_id=?)';args=[projectId];}
          else if(table==='material_lineages'&&columns.includes('material_id')){where=' WHERE material_id IN (SELECT material_id FROM materials_v2 WHERE project_id=?)';args=[projectId];}
        }
        if(table==='agent_sessions'){where+=sourceSessions.size?` AND session_id IN (${[...sourceSessions].map(()=>'?').join(',')})`:' AND 0';args.push(...sourceSessions);}
        const rows=db.prepare(`SELECT rowid AS __source_rowid,* FROM ${table}${where} ORDER BY rowid`).all(...args);rowCount+=rows.length;
        const count=db.prepare(`SELECT count(*) AS n FROM ${table}${where}`),rowCheck=db.prepare(`SELECT 1 AS ok FROM ${table} WHERE rowid=? AND ${columns.map(c=>'"'+c.replaceAll('"','""')+'" IS ?').join(' AND ')}`);
        const frozen=rows.map(row=>{const values=[row.__source_rowid!,...columns.map(c=>row[c]??null)];for(const v of values)inputBytes+=typeof v==='string'?Buffer.byteLength(v):v instanceof Uint8Array?v.byteLength:8;return values;});
        if(rowCount>4096||inputBytes>256*1024*1024)throw Error('SOP_COMMIT_SOURCE_INPUT_BOUND');
        // Under the lock SQLite compares the frozen row values internally. Never
        // return native JSONL/graph payloads, parse/stringify or hash them here.
        return()=>Number(count.get(...args)?.n)===frozen.length&&frozen.every(values=>Boolean(rowCheck.get(...values)));
      });
      const root=resolve(cas.getMaterialStorageRoot()),materials=db.prepare('SELECT storage_object_id FROM materials_v2 WHERE project_id=?').all(projectId);
      if(!materials.length||materials.length>512)return null;
      const files=materials.map(row=>{const path=resolve(root,String(row.storage_object_id)),rel=relative(root,path);if(!rel||isAbsolute(rel)||rel==='..'||rel.startsWith('..\\')||rel.startsWith('../'))throw Error('SOP_COMMIT_SOURCE_STORAGE');const fact=()=>{const st=statSync(path,{bigint:true});if(!st.isFile())throw Error('SOP_COMMIT_SOURCE_STORAGE');return[st.dev,st.ino,st.size,st.mtimeNs,st.ctimeNs,st.birthtimeNs].map(String).join(':');};return{fact,expected:fact()};});
      const schemaVersion=Number(db.prepare('PRAGMA schema_version').get()?.schema_version);
      return()=>{try{return Number(db.prepare('PRAGMA schema_version').get()?.schema_version)===schemaVersion&&checks.every(check=>check())&&files.every(file=>file.fact()===file.expected);}catch{return false;}};
    }catch{return null;}
  }
  /** A synchronous-only deterministic source computation. Every hit rechecks
   * the DB change counters, actual descriptors and physical file identities.
   * Generic CAS/mocks or an oversized dependency set always do full work. */
  private v1PhysicalFingerprint(project:string):string|null{
    const cas=this.runtime as SopCasReader&{getMaterialStorageRoot?:()=>string};
    if(!this.v1ReadScope||typeof cas.getMaterialStorageRoot!=='function')return null;
    try{
      const db=this.store.db,rows=db.prepare('SELECT * FROM materials_v2 WHERE project_id=? ORDER BY material_id LIMIT 513').all(project);if(!rows.length||rows.length>512)return null;
      const root=resolve(cas.getMaterialStorageRoot()),facts=rows.map(row=>{const d=cas.getMaterialV2(String(row.material_id)),path=resolve(root,String(row.storage_object_id)),rel=relative(root,path);if(!rel||isAbsolute(rel)||rel==='..'||rel.startsWith('..\\')||rel.startsWith('../'))throw Error('SOP_V1_SCOPE_STORAGE');const st=statSync(path,{bigint:true});if(!st.isFile())throw Error('SOP_V1_SCOPE_STORAGE');return{row,descriptor:d,file:[st.dev,st.ino,st.size,st.mtimeNs,st.ctimeNs,st.birthtimeNs].map(String)};});
      const text=JSON.stringify({data_version:db.prepare('PRAGMA data_version').get(),schema_version:db.prepare('PRAGMA schema_version').get(),changes:db.prepare('SELECT total_changes() AS count').get(),facts});if(text.length>8*1024*1024)return null;return createHash('sha256').update(text).digest('hex');
    }catch{return null;}
  }
  private v1Children(value:ReturnType<SqliteSopExecutionRepository['get']>,ids:string[]):ReturnType<typeof verifySopCloudTaskSource>[] {
    const key=snapshotHash({execution:value,ids}),before=this.v1PhysicalFingerprint(value.project_id),cached=this.v1ReadScope?.get(key);
    if(before&&cached?.fingerprint===before)return structuredClone(cached.children);
    const children=ids.map(id=>verifySopCloudTaskSource(this.store.db,this.runtime,id));
    const run=JSON.parse(children[0]!.row.parent_state_json);verifyV1ProducedVideoOutputs({db:this.store.db,cas:this.runtime,run,plan:value.profile.cloud_plan,source_execution_id:value.execution_id});
    const after=this.v1PhysicalFingerprint(value.project_id);
    if(before&&after===before&&this.v1ReadScope&&this.v1ReadScope.size<32)this.v1ReadScope.set(key,{fingerprint:before,children:structuredClone(children)});
    return children;
  }
  private readScoped(projectId: string, ref: SopArtifactReference): LoadedSopArtifact {
    const scoped = readS1ScopeVerifiedCasBytes(this.runtime,projectId,ref);
    const descriptor = scoped?.descriptor ?? this.runtime.getMaterialV2(ref.material_id);
    const { bytes, mime } = scoped ?? this.runtime.readMaterialV2Bytes(ref.material_id);
    const actual = scoped?.actual_sha256 ?? createHash("sha256").update(bytes).digest("hex");
    const revision = descriptor.metadata_json.production_artifact_revision ?? descriptor.metadata_json.artifact_revision ?? descriptor.metadata_json.revision ?? 1;
    if (descriptor.material_id !== ref.material_id || descriptor.project_id !== projectId || revision !== ref.revision || ref.sha256 !== actual || descriptor.sha256 !== actual || descriptor.size_bytes !== bytes.length || descriptor.mime_type !== mime) throw new PlatformError("VALIDATION_FAILED", "SOP实际素材bytes/项目/版本不匹配", "使用本项目真实CAS素材及确切SHA。", 422);
    const author = this.author(descriptor);
    const loaded:LoadedSopArtifact={ ref: { ...ref }, project_id: projectId, bytes, source_verified: true, mime_type: mime, ...author };
    if(author.author_verified&&descriptor.metadata_json.sop_stage==='F1'){
      try{this.markF1Export(loaded,descriptor);}catch{loaded.author_verified=false;loaded.author_source_ids=[];}
    }
    if(author.author_verified&&descriptor.metadata_json.sop_stage==='E1')issueOwnedEpisodeSpec(loaded,this.store.db,this.runtime);
    return loaded;
  }
  /** The brand is issued only for an owned byte-for-byte first-panel export.
   * Caller metadata and equal image hashes alone never grant this authority. */
  private markF1Export(loaded:LoadedSopArtifact,descriptor:MaterialDescriptor):void{
    const fail=()=>{throw Error('SOP_F1_OWNED_EXPORT_BINDING_INVALID');};
    const metadata=descriptor.metadata_json,nodeRunId=String(metadata.node_run_id??'');
    const receipt=this.store.db.prepare('SELECT * FROM drama_sop_producer_receipts WHERE node_run_id=?').get(nodeRunId);
    if(!receipt||receipt.stage!=='F1'||receipt.project_id!==loaded.project_id||receipt.code_id!=='acp:sop-stage-producer:v1')return fail();
    const repo=new SqliteSopExecutionRepository(this.store.db),execution=repo.get(loaded.project_id,String(receipt.execution_id));
    if(execution.stage!=='F1'||metadata.sop_execution_id!==execution.execution_id||metadata.graph_job_id!==receipt.graph_job_id)return fail();
    const persisted=this.store.db.prepare('SELECT project_id,revision,state_json FROM drama_sop_runs WHERE run_id=? AND project_id=?').get(execution.sop_run_id,loaded.project_id);
    if(!persisted)return fail();
    const run=DramaSopRun.parse(JSON.parse(String(persisted.state_json))),parents=run.stages.slice(0,run.stages.findIndex(s=>s.stage==='F1'));
    if(run.project_id!==loaded.project_id||run.run_id!==execution.sop_run_id||run.revision!==persisted.revision||parents.length!==5||parents.some(s=>s.status!=='accepted'||!s.seal_sha256)||snapshotHash(execution.parent_seals)!==snapshotHash(parents.map(s=>s.seal_sha256)))return fail();
    const sources=parents.flatMap(s=>s.outputs.map(o=>({stage:s.stage,slot:o.slot,artifact:o.artifact})));
    if(snapshotHash(JSON.parse(String(receipt.parents_json)))!==snapshotHash(sources))return fail();
    const one=(stage:string,slot:string)=>{const matches=sources.filter(p=>p.stage===stage&&p.slot===slot);if(matches.length!==1)throw Error('SOP_F1_PARENT_SCOPE');return matches[0]!.artifact;};
    const planningRef=one('P1','segments'),storyboardRef=one('S1','storyboard');
    const planning=this.readScoped(loaded.project_id,planningRef),storyboard=this.readScoped(loaded.project_id,storyboardRef);
    if(!planning.author_verified||!storyboard.author_verified)return fail();
    const segments=SopSegmentsDocument.parse(JSON.parse(planning.bytes.toString('utf8'))).segments;
    const segmentId=String(metadata.segment_id??''),index=segments.findIndex(s=>s.id===segmentId);
    if(index<0||segments.filter(s=>s.id===segmentId).length!==1)return fail();
    const suffix=index===0?'':`:${segmentId}`,port=String(metadata.output_port);
    if(!['first_frame'+suffix,'first_panel'+suffix].includes(port)||execution.profile.outputs.filter(o=>o.port===port&&o.slot===port).length!==1)return fail();
    const document=JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(storyboard.bytes));
    const boards=Array.isArray(document.storyboards)?document.storyboards:[{...document,segment_id:segments[0]!.id}];
    if(boards.length!==segments.length||new Set(boards.map((b:any)=>b.segment_id)).size!==segments.length||segments.some(s=>!boards.some((b:any)=>b.segment_id===s.id)))return fail();
    const panel=boards.find((b:any)=>b.segment_id===segmentId)?.panels?.[0],region=panel?normalizeSopPanelRegion(panel):undefined;
    if(!panel||!region)return fail();
    const panelRef=DramaSopArtifactRef.parse(panel.artifact),declared=DramaSopArtifactRef.parse(metadata.accepted_panel_ref);
    if(snapshotHash(panelRef)!==snapshotHash(declared))return fail();
    const source=this.readScoped(loaded.project_id,panelRef);
    if(!source.author_verified||source.mime_type!==loaded.mime_type||source.ref.sha256!==loaded.ref.sha256||!source.bytes.equals(loaded.bytes))return fail();
    markTrustedF1Export(loaded,{project_id:loaded.project_id,sop_run_id:run.run_id,segment_id:segmentId,accepted_panel_ref:panelRef,storyboard_ref:storyboardRef,planning_ref:planningRef,region});
  }
  private author(descriptor: MaterialDescriptor): { author_source_ids: string[]; author_verified: boolean } {
    const metadata = descriptor.metadata_json;
    const nodeRunId = String(metadata.node_run_id ?? "");
    const sessionId = String(metadata.agent_session_id ?? "");
    const providerId = String(metadata.provider_request_id ?? "");
    if (!nodeRunId) return { author_source_ids: [], author_verified: false };
    const run = this.store.db.prepare("SELECT node_id,project_id,status,outputs_json FROM graph_node_runs WHERE node_run_id=?").get(nodeRunId) as { node_id: string; project_id: string; status: string; outputs_json: string } | undefined;
    if (!run || run.project_id !== descriptor.project_id || run.status !== "succeeded") return { author_source_ids: [], author_verified: false };
    try {
      const outputs = JSON.parse(run.outputs_json) as Record<string, unknown>;
      if (!Object.values(outputs).includes(descriptor.material_id)) return { author_source_ids: [], author_verified: false };
      const cloudChild = this.cloudChildAuthor(descriptor, nodeRunId);
      if (cloudChild) return cloudChild;
      if (!sessionId || !providerId) {
        const code = this.codeAuthor(descriptor, run.node_id, nodeRunId);
        if (code) return code;
        if (!this.store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='graph_provider_tasks'").get()) return { author_source_ids: [], author_verified: false };
        const provider = this.store.db.prepare("SELECT provider,external_task_id,state FROM graph_provider_tasks WHERE node_run_id=?").get(nodeRunId) as { provider: string; external_task_id: string | null; state: string } | undefined;
        if (provider?.state === "succeeded" && provider.external_task_id && /^(image|video|audio)\//.test(descriptor.mime_type)) return { author_source_ids: [run.node_id, `${provider.provider}:${provider.external_task_id}`], author_verified: true };
        return { author_source_ids: [], author_verified: false };
      }
      const saved = this.store.db.prepare("SELECT project_id,session_json FROM agent_sessions WHERE session_id=?").get(sessionId) as { project_id: string; session_json: string } | undefined;
      if (!saved || saved.project_id !== descriptor.project_id) return { author_source_ids: [], author_verified: false };
      const session = JSON.parse(saved.session_json) as AgentSession;
      if (!Object.values(outputs).includes(descriptor.material_id) || session.project_id !== descriptor.project_id || session.execution_mode !== "real_model" || !session.messages.some(m => m.role === "assistant" && m.metadata.provider_request_id === providerId)) return { author_source_ids: [], author_verified: false };
      const assistant=session.messages.find(m=>m.role==='assistant'&&m.metadata.provider_request_id===providerId)!;
      const producerReceipt=this.store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='drama_sop_producer_receipts'").get()?this.store.db.prepare('SELECT stage FROM drama_sop_producer_receipts WHERE node_run_id=?').get(nodeRunId):undefined;
      const textJob=this.store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='drama_sop_producer_jobs'").get()?this.store.db.prepare('SELECT graph_job_id,output_json FROM drama_sop_producer_jobs WHERE session_id=? AND project_id=?').get(sessionId,descriptor.project_id!):undefined;
      const nativeOmp=assistant.metadata.adapter==='omp_native_cli'||Boolean(assistant.metadata.local_omp_process_receipt)||(textJob?.output_json&&JSON.parse(String(textJob.output_json)).metadata?.actual_adapter==='omp_native_cli');
      if(nativeOmp && !verifyNativeOmpAuthorReceipt(session,providerId)) return {author_source_ids:[],author_verified:false};
      if(nativeOmp && (['T1','P1'].includes(String(producerReceipt?.stage)) || textJob || metadata.producer_schema==='drama-sop-producer-v1')){
        if(!this.codeAuthor(descriptor,run.node_id,nodeRunId,true))return {author_source_ids:[],author_verified:false};
        const job=this.store.db.prepare('SELECT * FROM drama_sop_producer_jobs WHERE graph_job_id=?').get(String(metadata.graph_job_id)) as Record<string,any>|undefined;
        if(!job||job.project_id!==descriptor.project_id||job.execution_id!==metadata.sop_execution_id||job.session_id!==sessionId)return {author_source_ids:[],author_verified:false};
        let cached:any;
        if(metadata.sop_text_repair_id){
          if(metadata.p1_canonicalizer!==P1_CANONICALIZER||metadata.sop_stage!=='P1')return {author_source_ids:[],author_verified:false};
          const rows=this.store.db.prepare("SELECT payload_json FROM graph_job_events WHERE job_id=? AND type='sop_text_recovery_committed'").all(job.graph_job_id);
          if(rows.length!==1||job.state!=='submission_unknown'||job.output_json!==null)return {author_source_ids:[],author_verified:false};
          const repair=JSON.parse(String(rows[0]!.payload_json));
          const native=assistant.metadata.local_omp_process_receipt as Record<string,unknown>;
          if(repair.schema!=='acp-p1-text-recovery-v1'||repair.repair_id!==metadata.sop_text_repair_id||repair.project_id!==descriptor.project_id||repair.execution_id!==metadata.sop_execution_id||repair.node_run_id!==nodeRunId||repair.original_intent_sha256!==snapshotHash(job)||repair.original_session_sha256!==snapshotHash(session)||repair.original_native_receipt_sha256!==snapshotHash(native)||repair.original_response_sha256!==createHash('sha256').update(assistant.content).digest('hex')||repair.request?.session_id!==sessionId||repair.request?.request_sha256!==job.request_sha256||repair.request?.stdout_sha256!==native.stdout_sha256||repair.materials?.[String(metadata.output_port)]!==descriptor.material_id||repair.model_resubmitted!==false||repair.canonicalizer!==P1_CANONICALIZER)return {author_source_ids:[],author_verified:false};
          cached=repair.output_json;
          if(cached?.metadata?.p1_canonicalizer!==P1_CANONICALIZER||cached?.metadata?.sop_text_repair_id!==metadata.sop_text_repair_id)return {author_source_ids:[],author_verified:false};
        }else{
          if(job.state!=='succeeded'||!job.output_json)return {author_source_ids:[],author_verified:false};cached=JSON.parse(job.output_json);
        }
        const bytes=Buffer.from(cached.bytes_base64,'base64');
        if(cached.mime!==descriptor.mime_type||bytes.length!==descriptor.size_bytes||createHash('sha256').update(bytes).digest('hex')!==descriptor.sha256||cached.metadata?.agent_session_id!==sessionId||cached.metadata.provider_request_id!==providerId||cached.metadata.actual_adapter!=='omp_native_cli'||cached.metadata.sop_stage!==metadata.sop_stage||cached.metadata.graph_job_id!==metadata.graph_job_id||cached.metadata.sop_execution_id!==metadata.sop_execution_id||cached.metadata.local_omp_process_receipt_sha256!==snapshotHash(assistant.metadata.local_omp_process_receipt))return {author_source_ids:[],author_verified:false};
        if(metadata.sop_stage==='P1'&&metadata.p1_canonicalizer===P1_CANONICALIZER){
          const graph=this.store.db.prepare('SELECT graph_json FROM graph_revisions WHERE project_id=? AND revision=?').get(descriptor.project_id!,Number(metadata.graph_revision));
          const node=graph?JSON.parse(String(graph.graph_json)).nodes.find((n:any)=>n.id===run.node_id):undefined;if(!node)return {author_source_ids:[],author_verified:false};
          const config=SopStageProducerConfig.parse({stage:'P1',max_input_chars:node.params.max_input_chars,render_config:node.params.render_config,segment_ids:node.params.segment_ids,segment_frames:node.params.segment_frames,episode_duration_sec:node.params.episode_duration_sec,max_output_tokens:node.params.max_output_tokens});
          if(createHash('sha256').update(JSON.stringify(canonicalizeP1Reply(assistant.content,config).document)).digest('hex')!==descriptor.sha256)return {author_source_ids:[],author_verified:false};
          if(metadata.sop_text_repair_id){
            const {node_run_id:_r,agent_session_id:_s,provider_request_id:_p,model:_m,actual_adapter:_a,local_omp_process_receipt_sha256:_h,p1_canonicalizer:_c,sop_text_repair_id:_t,...requestMetadata}=cached.metadata;
            const j=this.store.db.prepare('SELECT snapshot_json FROM graph_jobs WHERE job_id=?').get(job.graph_job_id),inputs=JSON.parse(String(j?.snapshot_json)).input_material_ids;
            const seed=inputs.source?this.runtime.readMaterialV2Bytes(inputs.source).bytes:null;
            const user=session.messages.find(m=>m.role==='user')!.content;
            const matches=[...user.matchAll(/你是分镜规划导演。/g)].map(m=>user.slice(m.index)).filter(prompt=>snapshotHash({prompt,metadata:requestMetadata,max_output_tokens:config.max_output_tokens,seed_sha256:seed?snapshotHash(seed.toString('base64')):null})===job.request_sha256);
            if(matches.length!==1)return {author_source_ids:[],author_verified:false};
          }
        }
      }
      return { author_source_ids: [run.node_id, sessionId], author_verified: true };
    } catch { return { author_source_ids: [], author_verified: false }; }
  }
  private cloudChildAuthor(descriptor: MaterialDescriptor, nodeRunId: string): { author_source_ids: string[]; author_verified: boolean } | null {
    if (!this.store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='drama_sop_cloud_tasks'").get()) return null;
    const owned = this.store.db.prepare("SELECT child_run_id FROM drama_sop_cloud_tasks WHERE child_run_id=?").get(nodeRunId);
    if (!owned) return null;
    try {
      const proof = verifySopCloudTaskSource(this.store.db, this.runtime, nodeRunId);
      const port = String(descriptor.metadata_json.output_port);
      if (proof.row.project_id !== descriptor.project_id || proof.outputs[port] !== descriptor.material_id) throw new Error("SOP_CLOUD_CHILD_OUTPUT_NOT_MEMBER");
      const actual = this.runtime.getMaterialV2(proof.outputs[port]!);
      if (actual.sha256 !== descriptor.sha256) throw new Error("SOP_CLOUD_CHILD_OUTPUT_SHA_CHANGED");
      return { author_source_ids: [`runninghub:${proof.row.provider_task_id}`, nodeRunId, proof.row.parent_node_run_id, proof.row.graph_job_id, proof.row.execution_id], author_verified: true };
    } catch {
      // An owned child with invalid frozen provenance must not fall through to
      // the less-specific ordinary media provider path.
      return { author_source_ids: [], author_verified: false };
    }
  }
  private codeAuthor(descriptor: MaterialDescriptor, nodeId: string, nodeRunId: string,allowText=false): { author_source_ids: string[]; author_verified: boolean } | null {
    if (!this.store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='drama_sop_producer_receipts'").get()) return null;
    try {
      const receipt = this.store.db.prepare("SELECT * FROM drama_sop_producer_receipts WHERE node_run_id=?").get(nodeRunId);
      if (!receipt || receipt.project_id !== descriptor.project_id || receipt.code_id !== "acp:sop-stage-producer:v1" || !(allowText?["T1","P1","R1","D1","F1","C1","E1","A1","S1","V1"]:["R1", "D1", "F1", "C1", "E1", "A1", "S1", "V1"]).includes(String(receipt.stage)) || !receipt.materials_json) return null;
      if(allowText&&(receipt.stage!==descriptor.metadata_json.sop_stage||receipt.graph_job_id!==descriptor.metadata_json.graph_job_id||receipt.execution_id!==descriptor.metadata_json.sop_execution_id))return null;
      const port = String(descriptor.metadata_json.output_port), hashes = JSON.parse(String(receipt.output_sha256_json)), materials = JSON.parse(String(receipt.materials_json));
      if (hashes[port] !== descriptor.sha256 || materials[port] !== descriptor.material_id) return null;
      const row = this.store.db.prepare("SELECT * FROM graph_jobs WHERE job_id=?").get(String(receipt.graph_job_id));
      if (!row || row.status !== "succeeded") return null;
      const job: GraphJobView = { job_id: String(row.job_id), project_id: String(row.project_id), node_id: String(row.node_id), status: "succeeded", run_ids: JSON.parse(String(row.run_ids_json)), outputs: JSON.parse(String(row.outputs_json)), error: null, created_at: String(row.created_at), updated_at: String(row.updated_at), finished_at: row.finished_at ? String(row.finished_at) : null };
      const repo = new SqliteSopExecutionRepository(this.store.db), value = repo.get(descriptor.project_id!, String(receipt.execution_id));
      const identity = repo.forJob(job), entry = identity ? value.jobs[identity.index] : undefined;
      if (!identity || identity.execution_id !== value.execution_id || value.stage !== receipt.stage || !entry || entry.node_id !== nodeId || !job.run_ids.includes(nodeRunId) || job.outputs[port] !== descriptor.material_id || snapshotHash(JSON.parse(String(receipt.parent_seals_json))) !== snapshotHash(value.parent_seals)) return null;
      repo.verifyJob(value, entry, job); repo.verifyOutput(value, entry, job, port, descriptor);
      const parents = JSON.parse(String(receipt.parents_json));
      if (!Array.isArray(parents) || !parents.length) return null;
      for (const p of parents) {
        if(!this.parentCasMatches(descriptor.project_id!,p.artifact))return null;
      }
      if(receipt.stage==='R1'){
        const document=JSON.parse(this.runtime.readMaterialV2Bytes(descriptor.material_id).bytes.toString('utf8'));
        const hasCompilation=document.schema==='drama-sop-render-v2'||document.segments?.some((s:Record<string,unknown>)=>s.prompt_compilation||s.compiled_prompt)||descriptor.metadata_json.prompt_compiler_version;
        if(hasCompilation){
          if(document.schema!=='drama-sop-render-v2'||descriptor.metadata_json.prompt_compiler_version!==H3_REF_COMPILER||!Array.isArray(document.segments))return null;
          const matches=parents.filter((p:any)=>p.stage==='P1'&&p.slot==='segments');if(matches.length!==1)return null;
          const source=matches[0].artifact,planning=SopSegmentsDocument.parse(JSON.parse(this.runtime.readMaterialV2Bytes(source.material_id).bytes.toString('utf8')));
          if(document.segments.length!==planning.segments.length)return null;
          for(const [i,segment]of planning.segments.entries()){const compiled=document.segments[i];if(compiled.segment_id!==segment.id)return null;verifyH3CompiledSegment(compiled,segment,source);}
        }
      }
      const childIds = JSON.parse(String(receipt.cloud_receipts_json ?? "[]"));
      const retainedAuthorIds:string[]=[];
      if (!Array.isArray(childIds) || childIds.some(id => typeof id !== "string" || !id) || new Set(childIds).size !== childIds.length) return null;
      if (["A1", "S1", "V1"].includes(String(receipt.stage))) {
        if (!value.profile.cloud_plan || descriptor.metadata_json.cloud_plan_sha256 !== snapshotHash(value.profile.cloud_plan) || descriptor.metadata_json.sop_execution_profile_sha256 !== value.profile_sha256) return null;
        if (!childIds.length || snapshotHash(childIds) !== snapshotHash(descriptor.metadata_json.cloud_child_run_ids)) return null;
        const verifiedChildren=value.stage==='V1'?this.v1Children(value,childIds):childIds.map((id:string)=>verifySopCloudTaskSource(this.store.db,this.runtime,id));
        for (const {row:child} of verifiedChildren) {
          if (child.parent_node_run_id !== nodeRunId || child.graph_job_id !== job.job_id || child.project_id !== descriptor.project_id || child.execution_id !== value.execution_id || child.sop_run_id !== value.sop_run_id || child.sop_revision !== value.expected_revision || child.stage !== value.stage || snapshotHash(JSON.parse(child.parent_seals_json)) !== snapshotHash(value.parent_seals)) return null;
        }
        if(value.stage==='V1'){if(value.profile.cloud_plan.retained_videos)retainedAuthorIds.push(`retained-video-execution:${value.profile.cloud_plan.retained_videos.source_execution_id}`);}
        if(value.stage==='A1'){
          const plan=value.profile.cloud_plan;
          if(verifiedChildren.length!==plan.tasks.length||new Set(verifiedChildren.map(c=>c.row.task_key)).size!==plan.tasks.length||plan.tasks.some(t=>!verifiedChildren.some(c=>c.row.task_key===t.task_key)))return null;
          const expected=plan.tasks.flatMap(task=>{const child=verifiedChildren.find(c=>c.row.task_key===task.task_key)!;return task.expected_outputs.map(spec=>{
            const id=child.outputs[spec.port];if(!id)throw Error('SOP_A1_DOCUMENT_OUTPUT_MISSING');const d=this.runtime.getMaterialV2(id);
            return{kind:spec.role,logical_id:spec.logical_id,...(spec.state_id?{state_id:spec.state_id}:{}),artifact:{material_id:id,revision:Number(d.metadata_json.production_artifact_revision??d.metadata_json.artifact_revision??d.metadata_json.revision??1),sha256:d.sha256}};
          });});
          const retained=verifyA1RetainedAssets({db:this.store.db,cas:this.runtime,run:JSON.parse(verifiedChildren[0]!.row.parent_state_json),plan});
          expected.push(...retained);
          const document=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(this.runtime.readMaterialV2Bytes(descriptor.material_id).bytes));
          if(document?.schema!=='drama-sop-assets-v1'||!Array.isArray(document.bindings)||snapshotHash(document.bindings.map((b:unknown)=>snapshotHash(b)).sort())!==snapshotHash(expected.map(b=>snapshotHash(b)).sort()))return null;
          if(plan.retained_assets)retainedAuthorIds.push(`retained-execution:${plan.retained_assets.source_execution_id}`,...retained.map(b=>`retained-artifact:${b.artifact.material_id}:${b.artifact.revision}:${b.artifact.sha256}`));
        }
        if(value.stage==='S1'){const plan=value.profile.cloud_plan;if(verifiedChildren.length!==plan.tasks.length||new Set(verifiedChildren.map(c=>c.row.task_key)).size!==plan.tasks.length||plan.tasks.some(t=>!verifiedChildren.some(c=>c.row.task_key===t.task_key)))return null;const run=JSON.parse(verifiedChildren[0]!.row.parent_state_json),expected=plan.tasks.flatMap(task=>{const child=verifiedChildren.find(c=>c.row.task_key===task.task_key)!;return task.expected_outputs.map(spec=>{if(spec.role!=='storyboard'||!spec.segment_id)throw Error('SOP_S1_DOCUMENT_SCOPE');const id=child.outputs[spec.port];if(!id)throw Error('SOP_S1_DOCUMENT_OUTPUT_MISSING');const d=this.runtime.getMaterialV2(id);return{segment_id:spec.segment_id,artifact:{material_id:id,revision:Number(d.metadata_json.production_artifact_revision??d.metadata_json.artifact_revision??d.metadata_json.revision??1),sha256:d.sha256}};});});const retained=verifyS1RetainedStoryboards({db:this.store.db,cas:this.runtime,run,plan});expected.push(...retained);const p1=run.stages.find((s:any)=>s.stage==='P1')?.outputs.find((o:any)=>o.slot==='segments')?.artifact;if(!p1)return null;const planning=SopSegmentsDocument.parse(JSON.parse(this.runtime.readMaterialV2Bytes(p1.material_id).bytes.toString('utf8'))),document=JSON.parse(this.runtime.readMaterialV2Bytes(descriptor.material_id).bytes.toString('utf8'));if(snapshotHash(document)!==snapshotHash(canonicalS1StoryboardManifest(this.runtime,value.project_id,planning,expected)))return null;if(plan.retained_storyboards)retainedAuthorIds.push(`retained-storyboard-execution:${plan.retained_storyboards.source_execution_id}`,...retained.map(b=>`retained-storyboard:${b.segment_id}:${b.artifact.material_id}:${b.artifact.revision}:${b.artifact.sha256}`));for(const task of plan.tasks)if(task.repair_base){const base=task.repair_base;retainedAuthorIds.push(`repair-base-execution:${base.source_execution_id}`,`repair-base:${base.source_segment_id}:${base.artifact.material_id}:${base.artifact.revision}:${base.artifact.sha256}`);}}
      } else if (childIds.length) return null;
      return { author_source_ids: [String(receipt.code_id), job.job_id, value.execution_id, ...childIds,...retainedAuthorIds], author_verified: true };
    } catch { return null; }
  }
  /** Pure byte identity only. This never caches or grants an author verdict. */
  private parentCasMatches(projectId:string,ref:SopArtifactReference):boolean{
    const scoped=readS1ScopeVerifiedCasBytes(this.runtime,projectId,ref);
    const d=scoped?.descriptor??this.runtime.getMaterialV2(ref.material_id);
    const actual=scoped??this.runtime.readMaterialV2Bytes(d.material_id);
    const revision=d.metadata_json.production_artifact_revision??d.metadata_json.artifact_revision??d.metadata_json.revision??1;
    // A scoped fact has already hashed actual bytes and rechecked descriptor,
    // storage identity, size and timestamps; generic readers still hash here.
    return d.project_id===projectId&&revision===ref.revision&&d.sha256===ref.sha256&&(Boolean(scoped)||createHash('sha256').update(actual.bytes).digest('hex')===ref.sha256);
  }
}
/** A native OMP author must have a persisted closed CLI turn, not a renamed
 * Codex session or a model label. Proxy upstream routing remains delegated. */
