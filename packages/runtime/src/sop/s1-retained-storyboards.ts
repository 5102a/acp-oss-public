import { statSync } from 'node:fs';
import { resolve,relative,isAbsolute } from 'node:path';
import{probeS1ImageDimensions}from'./storyboard-image-dimensions.ts';
import { createHash } from 'node:crypto';

import type { DatabaseSync } from 'node:sqlite';
import { DramaSopRun, DramaSopArtifactRef, SopCloudPlan, SopSegmentsDocument } from '@acp/contract';
import { snapshotHash } from '../execution/json-snapshot.ts';
import { SqliteSopExecutionRepository } from './execution-bridge.ts';
import { verifySopCloudTaskSource, type SopCloudCas } from './cloud-stage-producer.ts';
export type S1RetainedStoryboardBinding = {
    segment_id: string;
    artifact: ReturnType<typeof DramaSopArtifactRef.parse>;
};
const check = (v: unknown, c: string) => { if (!v)
    throw Error('SOP_S1_RETAINED_' + c); };
function bytes(cas: SopCloudCas, project: string, ref: ReturnType<typeof DramaSopArtifactRef.parse>) { const scoped=readS1ScopeVerifiedCasBytes(cas,project,ref);if(scoped)return{descriptor:scoped.descriptor,bytes:scoped.bytes};const d = cas.getMaterialV2(ref.material_id), a = cas.readMaterialV2Bytes(ref.material_id), rev = d.metadata_json.production_artifact_revision ?? d.metadata_json.artifact_revision ?? d.metadata_json.revision ?? 1; check(d.project_id === project && d.material_id === ref.material_id && d.sha256 === ref.sha256 && rev === ref.revision && d.size_bytes === a.bytes.length && d.mime_type === a.mime && createHash('sha256').update(a.bytes).digest('hex') === ref.sha256, 'CAS_IDENTITY'); return { descriptor: d, bytes: a.bytes }; }
export function canonicalS1StoryboardManifest(cas: SopCloudCas, project: string, planning: ReturnType<typeof SopSegmentsDocument.parse>, bindings: S1RetainedStoryboardBinding[]) { check(bindings.length === planning.segments.length && new Set(bindings.map(b => b.segment_id)).size === bindings.length && planning.segments.every(s => bindings.some(b => b.segment_id === s.id)), 'SEGMENT_CLOSURE'); const storyboards = planning.segments.map(segment => { const b = bindings.find(b => b.segment_id === segment.id)!, a = bytes(cas, project, b.artifact); check(['image/png', 'image/jpeg', 'image/webp'].includes(a.descriptor.mime_type), 'IMAGE_MIME'); const facts=probeS1ImageDimensions(a.bytes,a.descriptor.mime_type,b.artifact.sha256);
        return { segment_id: segment.id, image: b.artifact, panels: [{ index: 1, characters: segment.characters, character_states: segment.character_states, speakers: segment.dialogue.filter(d => d.mode === 'dialogue').map(d => d.speaker).filter((id, i, all) => all.indexOf(id) === i), region: [0, 0, facts.width, facts.height], artifact: b.artifact }] }; }); return { schema: 'drama-sop-storyboards-v1', scope: 'single_panel_per_segment_only', storyboards }; }
/** Read-only source closure. Retention does not accept creative quality or skip new S1 review. */
export function verifyS1RetainedStoryboards(input: {
    db: DatabaseSync;
    cas: SopCloudCas;
    run: unknown;
    plan: unknown;
}): S1RetainedStoryboardBinding[] { return chain(input, new Set(), 0); }
function chain(input: {
    db: DatabaseSync;
    cas: SopCloudCas;
    run: unknown;
    plan: unknown;
}, ancestors: Set<string>, depth: number): S1RetainedStoryboardBinding[] { const run = DramaSopRun.parse(input.run), plan = SopCloudPlan.parse(input.plan), retained = plan.retained_storyboards; if (!retained)
    return []; check(run.current_stage === 'S1' && !plan.retained_assets, 'S1_ONLY'); check(depth < 8 && !ancestors.has(retained.source_execution_id), 'CHAIN_CYCLE_OR_DEPTH'); const visited = new Set(ancestors); visited.add(retained.source_execution_id); const parents = run.stages.slice(0, run.stages.findIndex(s => s.stage === 'S1')); check(parents.length === 4 && parents.every(s => s.status === 'accepted' && s.seal_sha256), 'PARENTS_NOT_ACCEPTED'); const p1 = parents.find(s => s.stage === 'P1')?.outputs.find(o => o.slot === 'segments'); check(p1, 'P1_MISSING'); const planning = SopSegmentsDocument.parse(JSON.parse(bytes(input.cas, run.project_id, p1!.artifact).bytes.toString('utf8'))), newIds = plan.tasks.flatMap(t => t.expected_outputs.map(o => o.segment_id)); check(newIds.every(Boolean) && new Set([...newIds, ...retained.storyboard_bindings.map(b => b.segment_id)]).size === planning.segments.length && newIds.length + retained.storyboard_bindings.length === planning.segments.length && planning.segments.every(s => newIds.includes(s.id) || retained.storyboard_bindings.some(b => b.segment_id === s.id)), 'NEW_AND_RETAINED_SCOPE'); const {bindings:closure}=sourceClosure(input,run,parents,planning,retained.source_execution_id,visited,depth);
return retained.storyboard_bindings.map(b => { check(closure.filter(c => snapshotHash(c) === snapshotHash(b)).length === 1, 'NOT_EXACT_MEMBER'); return { segment_id: b.segment_id, artifact: DramaSopArtifactRef.parse(b.artifact) }; }); }

type SourceClosureProof={bindings:S1RetainedStoryboardBinding[];source_manifest:ReturnType<typeof DramaSopArtifactRef.parse>};
type SourceScope={db:DatabaseSync;cas:SopCloudCas;active:Set<string>;completed:Map<string,SourceClosureProof>;byteFacts:Map<string,{descriptor_hash:string;file_identity:string;bytes:Buffer}>;byteFactSize:number};
let sourceScope:SourceScope|undefined;
/** Synchronous verification stack only: no reuse across reads, databases or CAS readers. */
export function withS1SourceVerificationScope<T>(db:DatabaseSync,cas:SopCloudCas,verify:()=>T):T{
 const previous=sourceScope;
 if(!previous||previous.db!==db||previous.cas!==cas)sourceScope={db,cas,active:new Set(),completed:new Map(),byteFacts:new Map(),byteFactSize:0};
 try{const result=verify();check(!result||typeof (result as any).then!=='function','ASYNC_SCOPE_FORBIDDEN');return result;}
 finally{sourceScope=previous;}
}
/** Pure bytes/SHA facts only, scoped to one synchronous source verification.
 * Real storage identity is required; generic CAS readers retain full validation.
 * The private snapshot is never returned to callers, even on a cache hit. */
export function readS1ScopeVerifiedCasBytes(cas:SopCloudCas,project:string,ref:ReturnType<typeof DramaSopArtifactRef.parse>):{descriptor:ReturnType<SopCloudCas['getMaterialV2']>;bytes:Buffer;mime:string;actual_sha256:string}|undefined{
 const scope=sourceScope,storage=cas as SopCloudCas&{getMaterialStorageRoot?:()=>string};
 if(!scope||scope.cas!==cas||typeof storage.getMaterialStorageRoot!=='function'||!scope.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='materials_v2'").get())return undefined;
 const row=scope.db.prepare('SELECT * FROM materials_v2 WHERE material_id=?').get(ref.material_id);if(!row)return undefined;
 const descriptor=cas.getMaterialV2(ref.material_id),revision=descriptor.metadata_json.production_artifact_revision??descriptor.metadata_json.artifact_revision??descriptor.metadata_json.revision??1;
 check(descriptor.project_id===project&&descriptor.material_id===ref.material_id&&descriptor.sha256===ref.sha256&&revision===ref.revision,'CAS_IDENTITY');
 const root=resolve(storage.getMaterialStorageRoot()),path=resolve(root,String(row.storage_object_id)),within=relative(root,path);check(Boolean(within)&&!within.startsWith('..')&&!isAbsolute(within),'CAS_STORAGE_PATH');
 const identity=()=>{const info=statSync(path,{bigint:true});check(info.isFile(),'CAS_STORAGE_FILE');return[info.dev,info.ino,info.size,info.mtimeNs,info.ctimeNs,info.birthtimeNs].map(String).join(':');};
 const descriptorHash=snapshotHash({descriptor,storage:row}),fileIdentity=identity(),key=snapshotHash({project,ref});
 const old=scope.byteFacts.get(key);
 if(old){check(old.descriptor_hash===descriptorHash&&old.file_identity===fileIdentity,'CAS_SCOPE_MUTATED');return{descriptor,bytes:Buffer.from(old.bytes),mime:descriptor.mime_type,actual_sha256:ref.sha256};}
 const actual=cas.readMaterialV2Bytes(ref.material_id),actualSha=createHash('sha256').update(actual.bytes).digest('hex');check(descriptor.size_bytes===actual.bytes.length&&descriptor.mime_type===actual.mime&&actualSha===ref.sha256&&identity()===fileIdentity,'CAS_IDENTITY');
 check(snapshotHash({descriptor:cas.getMaterialV2(ref.material_id),storage:scope.db.prepare('SELECT * FROM materials_v2 WHERE material_id=?').get(ref.material_id)})===descriptorHash,'CAS_SCOPE_MUTATED');
 if(scope.byteFacts.size<128&&scope.byteFactSize+actual.bytes.length<=128*1024*1024){scope.byteFacts.set(key,{descriptor_hash:descriptorHash,file_identity:fileIdentity,bytes:Buffer.from(actual.bytes)});scope.byteFactSize+=actual.bytes.length;}
 return{descriptor,bytes:Buffer.from(actual.bytes),mime:actual.mime,actual_sha256:actualSha};
}
function sourceClosure(...args:Parameters<typeof sourceClosureInner>):SourceClosureProof{return withS1SourceVerificationScope(args[0].db,args[0].cas,()=>sourceClosureInner(...args));}
function sourceClosureInner(input:{db:DatabaseSync;cas:SopCloudCas;run:unknown;plan:unknown},run:DramaSopRun,parents:DramaSopRun['stages'],planning:ReturnType<typeof SopSegmentsDocument.parse>,sourceExecutionId:string,visited:Set<string>,depth:number):SourceClosureProof{const scope=sourceScope!;const activeSources=scope.active;const key=`${run.project_id}:${run.run_id}:${sourceExecutionId}`;check(depth<8&&activeSources.size<8&&!activeSources.has(key),'REPAIR_CHAIN_CYCLE_OR_DEPTH');activeSources.add(key);try{const repo = new SqliteSopExecutionRepository(input.db), old = repo.get(run.project_id, sourceExecutionId); check(old.project_id === run.project_id && old.sop_run_id === run.run_id && old.stage === 'S1' && old.status === 'validated' && old.validation_state?.status === 'passed', 'SOURCE_EXECUTION'); check(snapshotHash(old.parent_seals) === snapshotHash(parents.map(s => s.seal_sha256)), 'PARENT_SEALS_CHANGED'); const oldOutput = old.outputs.filter(o => o.slot === 'storyboard'), mapping = old.profile.outputs.filter(o => o.slot === 'storyboard'); check(oldOutput.length === 1 && mapping.length === 1, 'STORYBOARD_MAPPING'); const document = bytes(input.cas, run.project_id, oldOutput[0]!.artifact), entry = old.jobs.find(j => j.node_id === mapping[0]!.node_id); check(entry?.job_id, 'OWNED_JOB'); const row = input.db.prepare('SELECT * FROM graph_jobs WHERE job_id=?').get(entry!.job_id!); check(row?.status === 'succeeded', 'JOB_NOT_SUCCEEDED'); const job = { job_id: String(row!.job_id), project_id: String(row!.project_id), node_id: String(row!.node_id), status: String(row!.status), run_ids: JSON.parse(String(row!.run_ids_json)), outputs: JSON.parse(String(row!.outputs_json)) } as Parameters<typeof repo.verifyJob>[2]; repo.verifyJob(old, entry!, job); repo.verifyOutput(old, entry!, job, mapping[0]!.port, document.descriptor);
// Re-read immutable source identity, real document bytes and origin metadata even on a scope hit.
const cacheKey=snapshotHash({key,depth,ancestors:[...visited].sort(),active:[...activeSources].sort(),execution:old,job:row,parents:parents.map(s=>({stage:s.stage,seal:s.seal_sha256,outputs:s.outputs})),planning,manifest_ref:oldOutput[0]!.artifact,manifest_descriptor:document.descriptor,manifest_sha256:createHash('sha256').update(document.bytes).digest('hex')});
const cached=scope.completed.get(cacheKey);if(cached)return structuredClone(cached);
const oldPlan = SopCloudPlan.parse(old.profile.cloud_plan), closure = chain({ ...input, plan: oldPlan }, visited, depth + 1); for (const task of oldPlan.tasks) {
    check(task.expected_outputs.length === 1 && task.expected_outputs[0]?.role === 'storyboard' && task.expected_outputs[0]?.segment_id, 'OLD_TASK_SCOPE');
    const rows = input.db.prepare('SELECT child_run_id FROM drama_sop_cloud_tasks WHERE project_id=? AND execution_id=? AND task_key=?').all(run.project_id, old.execution_id, task.task_key);
    check(rows.length === 1, 'CHILD_AMBIGUOUS');
    const verified = verifySopCloudTaskSource(input.db, input.cas, String(rows[0]!.child_run_id));
    check(verified.row.sop_run_id === run.run_id && verified.row.execution_id === old.execution_id && verified.row.stage === 'S1' && verified.row.graph_job_id === job.job_id && job.run_ids.includes(verified.row.parent_node_run_id), 'CHILD_IDENTITY');
    check(snapshotHash(JSON.parse(verified.row.parent_seals_json)) === snapshotHash(old.parent_seals) && snapshotHash(JSON.parse(verified.row.parent_refs_json)) === snapshotHash(parents.flatMap(s => s.outputs.map(o => ({ stage: s.stage, slot: o.slot, artifact: o.artifact })))), 'CHILD_PARENTS');
    const spec = task.expected_outputs[0]!, id = verified.outputs[spec.port]!;
    check(id, 'CHILD_OUTPUT');
    const d = input.cas.getMaterialV2(id), artifact = { material_id: id, revision: Number(d.metadata_json.production_artifact_revision ?? d.metadata_json.artifact_revision ?? d.metadata_json.revision ?? 1), sha256: d.sha256 };
    bytes(input.cas, run.project_id, artifact);
    check(d.mime_type === spec.mime, 'CHILD_MIME');
    closure.push({ segment_id: spec.segment_id!, artifact });
} const expected = canonicalS1StoryboardManifest(input.cas, run.project_id, planning, closure), actual = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(document.bytes)); check(snapshotHash(actual) === snapshotHash(expected), 'SOURCE_MANIFEST_CLOSURE'); const proof={bindings:closure,source_manifest:oldOutput[0]!.artifact};if(scope.completed.size<256)scope.completed.set(cacheKey,structuredClone(proof));return structuredClone(proof);}finally{activeSources.delete(key);}}

/** Selection from a fully verified old manifest, never from an isolated CAS id. */
export function verifyS1RepairBase(input:{db:DatabaseSync;cas:SopCloudCas;run:unknown;task:SopCloudPlan['tasks'][number]}){const run=DramaSopRun.parse(input.run),base=input.task.repair_base;check(base?.port==='repair_base'&&run.current_stage==='S1'&&input.task.storyboard_contract&&['generic-targeted-edit-v1','generic-targeted-mask-edit-v1'].includes(input.task.storyboard_contract.projection)&&input.task.expected_outputs.length===1&&input.task.expected_outputs[0]?.role==='storyboard'&&input.task.expected_outputs[0]?.segment_id===input.task.storyboard_contract.segment_id&&!input.task.input_bindings.some(b=>b.port==='repair_base')&&input.task.workflow_node.ports.some(p=>p.name==='repair_base'&&p.kind==='material.image'&&p.direction==='in'),'REPAIR_SCOPE');const parents=run.stages.slice(0,run.stages.findIndex(s=>s.stage==='S1'));check(parents.length===4&&parents.every(s=>s.status==='accepted'&&s.seal_sha256),'PARENTS_NOT_ACCEPTED');const p1=parents.find(s=>s.stage==='P1')?.outputs.find(o=>o.slot==='segments');check(p1,'P1_MISSING');const planning=SopSegmentsDocument.parse(JSON.parse(bytes(input.cas,run.project_id,p1!.artifact).bytes.toString('utf8')));check(planning.segments.some(s=>s.id===base!.source_segment_id)&&planning.segments.some(s=>s.id===input.task.expected_outputs[0]!.segment_id),'REPAIR_SEGMENTS');const result=sourceClosure({...input,plan:{}} ,run,parents,planning,base!.source_execution_id,new Set([base!.source_execution_id]),0);const member={segment_id:base!.source_segment_id,artifact:base!.artifact};check(result.bindings.filter(b=>snapshotHash(b)===snapshotHash(member)).length===1,'REPAIR_NOT_EXACT_MEMBER');bytes(input.cas,run.project_id,base!.artifact);return{contract:base!,source_manifest:result.source_manifest,artifact:base!.artifact};}

export function buildS1RepairBaseInput(input:Parameters<typeof verifyS1RepairBase>[0]){const verified=verifyS1RepairBase(input),run=DramaSopRun.parse(input.run),a=bytes(input.cas,run.project_id,verified.artifact);return{material:{material_id:verified.artifact.material_id,mime_type:a.descriptor.mime_type,bytes:a.bytes},frozen:{source_ref:verified.source_manifest,pointer:'',ref:verified.artifact,projected_sha256:verified.artifact.sha256,repair_base:verified}};}
export function assertS1RepairFrozenInput(input:Parameters<typeof verifyS1RepairBase>[0],frozen:unknown){const expected=buildS1RepairBaseInput(input).frozen;check(snapshotHash(frozen)===snapshotHash(expected),'REPAIR_FROZEN_CHANGED');}
