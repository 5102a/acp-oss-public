import{preflightV1VideoScope,verifyV1RetainedVideos}from'./v1-retained-videos.ts';
import{sopOwnedCancelScope,SOP_TERMINAL_GRAPH_JOB_STATUSES}from'./owned-cancellation.ts';
import type{SopReworkGovernance}from'./rework-governance.ts';
import { randomUUID, createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { PlatformError, SopExecutionProfile, SopExecuteRequest, SopStageExecution as SopStageExecutionSchema, type ProjectGraph, type MaterialDescriptor } from "@acp/contract";
import { DramaSopStage, DramaSopArtifactRef, type DramaSopRun, type DramaSopOutput } from "@acp/contract/sop";
import { snapshotHash, jsonSnapshot } from "../execution/json-snapshot.ts";
import type { GraphJobView } from "../graph-job-service.ts";
import type { ArtifactReader } from "./service.ts";
import {SopP1RecoverRequest,SopPreProviderRecoverRequest,SopProviderRecoverRequest} from '@acp/contract/sop';
import {verifyOwnedSopCloudTask,verifySopCloudTaskSource} from './cloud-stage-producer.ts';
import{preflightVisualCloudPlan}from'./character-identity.ts';
import{preflightS1StoryboardPlan}from'./s1-storyboard-preflight.ts';
import{verifyS1RetainedStoryboards,verifyS1RepairBase}from'./s1-retained-storyboards.ts';

/** Sticky mirrors prove that absence of the current provider row is not enough. */
export function assertSopProviderIntentTriggers(db:DatabaseSync):void{
 const expected={drama_sop_cloud_provider_insert:`CREATE TRIGGER drama_sop_cloud_provider_insert AFTER INSERT ON graph_provider_tasks BEGIN UPDATE drama_sop_cloud_tasks SET provider_request_sha256=COALESCE(provider_request_sha256,NEW.request_hash), provider_task_id=COALESCE(provider_task_id,NEW.external_task_id) WHERE child_run_id=NEW.node_run_id; END`,drama_sop_cloud_provider_handle:`CREATE TRIGGER drama_sop_cloud_provider_handle AFTER UPDATE ON graph_provider_tasks BEGIN UPDATE drama_sop_cloud_tasks SET provider_request_sha256=COALESCE(provider_request_sha256,NEW.request_hash), provider_task_id=COALESCE(provider_task_id,NEW.external_task_id) WHERE child_run_id=NEW.node_run_id; END`};
 const normalize=(sql:string)=>sql.trim().replace(/;$/,'').replace(/\s+/g,' ').toLowerCase();
 for(const [name,sql]of Object.entries(expected)){const row=db.prepare("SELECT type,tbl_name,sql FROM sqlite_master WHERE name=?").get(name);if(row?.type!=='trigger'||row.tbl_name!=='graph_provider_tasks'||normalize(String(row.sql))!==normalize(sql))throw Error('SOP_PRE_PROVIDER_REPAIR_STICKY_INTENT_TRIGGER_INVALID');}
}
export { SopExecutionProfile, SopExecuteRequest };
export type ExecutionSnapshot = { graph_revision: number; node_hash: string; input_material_ids: Record<string, string>; expected_run_count: number; [key: string]: unknown };
export interface SopStageExecution {
  schema: "drama-sop-stage-execution-v1"; execution_id: string; project_id: string; sop_run_id: string;
  stage: DramaSopStage; attempt: number; expected_revision: number; profile: SopExecutionProfile;
  profile_sha256: string; command_key: string; request_sha256: string; authorization_sha256: string; parent_seals: string[];
  jobs: { node_id: string; idempotency_key: string; snapshot: ExecutionSnapshot; job_id: string | null; submission_intent: boolean }[];
  status: "prepared" | "submitted" | "submission_unknown" | "awaiting_validation" | "validated" | "failed" | "blocked";
  outputs: DramaSopOutput[]; validation_revision: number | null; error: string | null; created_at: string; updated_at: string;
  validation_state?: { status: "passed" | "failed" | "cannot_judge" | null; sop_status: DramaSopRun["status"]; stage_status: DramaSopRun["stages"][number]["status"] } | null;
  cancellation_receipts?: Array<{ node_id: string; job_id: string | null; status: "queued_canceled" | "canceled" | "already_terminal" | "unknown" | "not_submitted";
    graph_job_status: string | null; backend_confirmation: "no_provider_submitted" | "existing_graph_cancel_path" | "not_observed"; error: string | null; at: string }>;
  provider_recovery?:{child_run_id:string;external_task_id:string;status:'recovered'|'awaiting_provider';command_key:string};
}
export interface SopExecutionAuthority {
  get(projectId:string,runId:string):DramaSopRun;
  authorizeExecution(projectId: string, runId: string, expectedRevision: number, stage: DramaSopStage): Promise<{ run: DramaSopRun; parent_seals: string[]; authorization_sha256: string }>;
  validate(projectId: string, runId: string, input: { expected_revision: number; idempotency_key: string; outputs: DramaSopOutput[] }): Promise<DramaSopRun>;
}
type SopJobAuthorization=Awaited<ReturnType<SopExecutionAuthority['authorizeExecution']>>;
type AuthorizedJobContext={execution:SopStageExecution;authorization:SopJobAuthorization;job:GraphJobView;index:number;policy_sha256:string|null};
export interface SopExecutionDependencies {
  reworkGovernance?:SopReworkGovernance;
  sop: SopExecutionAuthority;
  graph: { getGraph(projectId: string): ProjectGraph };
  executor: { snapshotRunInput(projectId: string, nodeId: string): ExecutionSnapshot; recoverP1Text?(projectId:string,input:SopP1RecoverRequest):Promise<void> };
  jobs: { submit(projectId: string, nodeId: string, key: string): Promise<GraphJobView>; get(id: string): GraphJobView; cancel?(id: string, reason?: string): Promise<GraphJobView> };
  cas: { getMaterialV2(id: string): MaterialDescriptor };
  artifacts: ArtifactReader;
  allowPreProviderRepair?:(projectId:string)=>boolean;
  recoverConfirmedProvider?:(projectId:string,input:SopProviderRecoverRequest,fresh:()=>Promise<void>)=>Promise<void>;
}

/** Uses application migration 0031. Never creates its own schema or overwrites a profile. */
export class SqliteSopExecutionRepository {
  constructor(private readonly db: DatabaseSync) {}
  verifyV1Retained(run:DramaSopRun,plan:SopExecutionProfile['cloud_plan'],cas:SopExecutionDependencies['cas']):void{verifyV1RetainedVideos({db:this.db,cas:cas as any,run,plan});}
  verifyS1Retained(run:DramaSopRun,plan:SopExecutionProfile['cloud_plan'],cas:SopExecutionDependencies['cas']):void{if(plan?.retained_storyboards)verifyS1RetainedStoryboards({db:this.db,cas:cas as any,run,plan});for(const task of plan?.tasks??[])if(task.repair_base)verifyS1RepairBase({db:this.db,cas:cas as any,run,task});}
  private providerOrigin(project:string,id:string,input:SopProviderRecoverRequest,cas:SopExecutionDependencies['cas'],allowRunningParent=false){
    const execution=this.get(project,id),job=this.db.prepare('SELECT * FROM graph_jobs WHERE job_id=?').get(input.graph_job_id),children=this.db.prepare('SELECT * FROM drama_sop_cloud_tasks WHERE graph_job_id=? ORDER BY child_run_id').all(input.graph_job_id),child=children.find(c=>c.child_run_id===input.child_run_id),receipt=this.db.prepare('SELECT * FROM graph_provider_tasks WHERE node_run_id=?').get(input.child_run_id);
    if(!['A1','S1','V1'].includes(execution.stage)||execution.status!=='failed'||execution.cancellation_receipts?.length||execution.expected_revision!==input.expected_revision||execution.jobs.length!==1||execution.jobs[0]?.job_id!==input.graph_job_id||job?.project_id!==project||job.status!=='failed'||!child||child.project_id!==project||child.execution_id!==id||child.sop_run_id!==execution.sop_run_id||child.sop_revision!==input.expected_revision||child.stage!==execution.stage||child.request_sha256!==input.request_sha256||child.provider_request_sha256!==input.provider_request_sha256||child.provider_task_id!==input.external_task_id||!receipt||receipt.provider!=='runninghub'||receipt.external_task_id!==input.external_task_id||receipt.request_hash!==input.provider_request_sha256||!['submitted','unknown','succeeded'].includes(String(receipt.state))||!['submission_unknown','running','succeeded'].includes(String(child.state)))throw Error('SOP_PROVIDER_RECOVERY_ORIGINAL_TASK_NOT_PROVEN');
    const parent=this.db.prepare('SELECT * FROM graph_node_runs WHERE node_run_id=?').get(String(child.parent_node_run_id)),physical=this.db.prepare('SELECT * FROM graph_node_runs WHERE node_run_id=?').get(input.child_run_id),runRow=this.db.prepare('SELECT * FROM drama_sop_runs WHERE project_id=? AND run_id=?').get(project,execution.sop_run_id),run=runRow?JSON.parse(String(runRow.state_json)):null,stage=run?.stages?.find((s:any)=>s.stage===execution.stage);
    if(!parent||!physical||parent.project_id!==project||parent.node_id!==execution.jobs[0]!.node_id||!['failed',...(allowRunningParent?['running']:[])].includes(String(parent.status))||snapshotHash(JSON.parse(String(parent.outputs_json)))!==snapshotHash({})||snapshotHash(JSON.parse(String(job.run_ids_json)))!==snapshotHash([parent.node_run_id])||!runRow||runRow.revision!==input.expected_revision||run.project_id!==project||run.run_id!==execution.sop_run_id||run.revision!==input.expected_revision||run.current_stage!==execution.stage||run.status!=='awaiting_outputs'||stage?.status!=='awaiting_outputs'||!stage.started||stage.attempt!==execution.attempt||stage.outputs.length||snapshotHash(run.stages.slice(0,run.stages.findIndex((s:any)=>s.stage===execution.stage)).map((s:any)=>s.seal_sha256))!==snapshotHash(execution.parent_seals))throw Error('SOP_PROVIDER_RECOVERY_PARENT_OR_RUN_CHANGED');
    const spec=JSON.parse(String(child.node_json));if(physical.project_id!==project||physical.node_id!==spec.id||physical.graph_revision!==parent.graph_revision||physical.node_hash!==snapshotHash(spec)||!['running','failed','succeeded'].includes(String(physical.status))||(child.state!=='succeeded'&&(snapshotHash(JSON.parse(String(physical.outputs_json)))!==snapshotHash({})||snapshotHash(JSON.parse(String(child.outputs_json)))!==snapshotHash({}))))throw Error('SOP_PROVIDER_RECOVERY_PHYSICAL_CHILD_MISMATCH');
    const reservation=this.db.prepare('SELECT * FROM drama_sop_rh_budget_reservations WHERE child_run_id=?').get(input.child_run_id),account=this.db.prepare('SELECT * FROM drama_sop_rh_budget_accounts WHERE project_id=?').get(project);if(!reservation||!account||reservation.project_id!==project||reservation.request_sha256!==input.request_sha256||reservation.profile_sha256!==execution.profile_sha256||reservation.authorization_id!==account.authorization_id||reservation.quote_sha256!==account.quote_sha256)throw Error('SOP_PROVIDER_RECOVERY_RESERVATION_MISMATCH');
    for(const c of children){if(c.project_id!==project||c.execution_id!==id||c.parent_node_run_id!==parent.node_run_id)throw Error('SOP_PROVIDER_RECOVERY_FOREIGN_CHILD');if(c.state==='succeeded')verifySopCloudTaskSource(this.db,cas as any,String(c.child_run_id));else{verifyOwnedSopCloudTask(this.db,cas as any,String(c.child_run_id));if(c.child_run_id!==input.child_run_id)throw Error('SOP_PROVIDER_RECOVERY_OTHER_UNRESOLVED_CHILD');}}
    return{execution,job,children,child,receipt,parent,physical,runRow,reservation,account};
  }
  beginProviderRecovery(project:string,id:string,input:SopProviderRecoverRequest,cas:SopExecutionDependencies['cas'],dryRun=false):boolean{
    const all=this.db.prepare("SELECT payload_json FROM graph_job_events WHERE job_id=? AND type='sop_provider_recovery_started'").all(input.graph_job_id),prior=all.map(r=>JSON.parse(String(r.payload_json))).find(r=>r.request.child_run_id===input.child_run_id);
    if(prior&&(prior.project_id!==project||prior.execution_id!==id||snapshotHash(prior.request)!==snapshotHash(input)))throw Error('SOP_PROVIDER_RECOVERY_IDEMPOTENCY_CONFLICT');
    const original=this.providerOrigin(project,id,input,cas);if(original.child.state==='succeeded')return false;if(dryRun)return false;
    this.db.exec('BEGIN IMMEDIATE');try{const fresh=this.providerOrigin(project,id,input,cas);if(snapshotHash(fresh)!==snapshotHash(original))throw Error('SOP_PROVIDER_RECOVERY_RACE');const now=new Date().toISOString();if(!prior){const seq=Number(this.db.prepare('SELECT COALESCE(MAX(seq),0)+1 AS n FROM graph_job_events WHERE job_id=?').get(input.graph_job_id)?.n);this.db.prepare('INSERT INTO graph_job_events(job_id,seq,type,payload_json,at) VALUES(?,?,?,?,?)').run(input.graph_job_id,seq,'sop_provider_recovery_started',JSON.stringify({schema:'acp-sop-provider-recovery-v1',project_id:project,execution_id:id,request:input,parent_node_run_id:original.parent.node_run_id,original_parent:original.parent,original_child:original.child,original_physical_child:original.physical,original_provider_receipt:original.receipt,original_execution_error:original.execution.error,provider_creates:0}),now);}
      if(this.db.prepare("UPDATE graph_node_runs SET status='running',finished_at=NULL WHERE node_run_id=? AND status='failed'").run(String(original.parent.node_run_id)).changes!==1)throw Error('SOP_PROVIDER_RECOVERY_PARENT_CAS');
      if(original.physical.status==='failed'&&this.db.prepare("UPDATE graph_node_runs SET status='running',finished_at=NULL WHERE node_run_id=? AND status='failed'").run(input.child_run_id).changes!==1)throw Error('SOP_PROVIDER_RECOVERY_CHILD_CAS');this.db.exec('COMMIT');return true;
    }catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  finishProviderRecovery(project:string,id:string,input:SopProviderRecoverRequest,cas:SopExecutionDependencies['cas']):SopStageExecution{
    const event=this.db.prepare("SELECT payload_json FROM graph_job_events WHERE job_id=? AND type='sop_provider_recovery_started' ORDER BY seq").all(input.graph_job_id).map(r=>JSON.parse(String(r.payload_json))).find(r=>r.request.child_run_id===input.child_run_id);if(!event||event.project_id!==project||event.execution_id!==id||snapshotHash(event.request)!==snapshotHash(input))throw Error('SOP_PROVIDER_RECOVERY_EVENT_MISSING');
    this.db.exec('BEGIN IMMEDIATE');try{const parent=this.db.prepare('SELECT * FROM graph_node_runs WHERE node_run_id=?').get(event.parent_node_run_id);if(parent?.status==='running'&&parent.project_id===project&&snapshotHash(JSON.parse(String(parent.outputs_json)))===snapshotHash({}))this.db.prepare("UPDATE graph_node_runs SET status='failed',finished_at=?,error_json=? WHERE node_run_id=? AND status='running'").run(event.original_parent.finished_at,event.original_parent.error_json,event.parent_node_run_id);
      const value=this.get(project,id),child=this.db.prepare('SELECT * FROM drama_sop_cloud_tasks WHERE child_run_id=?').get(input.child_run_id);let recovered=false;if(child?.state==='succeeded'){verifySopCloudTaskSource(this.db,cas as any,input.child_run_id);recovered=true;const prior=this.db.prepare("SELECT payload_json FROM graph_job_events WHERE job_id=? AND type='sop_provider_recovery_finished'").all(input.graph_job_id).map(r=>JSON.parse(String(r.payload_json))).find(r=>r.request.child_run_id===input.child_run_id);if(!prior){const seq=Number(this.db.prepare('SELECT COALESCE(MAX(seq),0)+1 AS n FROM graph_job_events WHERE job_id=?').get(input.graph_job_id)?.n);this.db.prepare('INSERT INTO graph_job_events(job_id,seq,type,payload_json,at) VALUES(?,?,?,?,?)').run(input.graph_job_id,seq,'sop_provider_recovery_finished',JSON.stringify({schema:'acp-sop-provider-recovery-finished-v1',project_id:project,execution_id:id,request:input,parent_node_run_id:event.parent_node_run_id,original_outputs:child.outputs_json,provider_creates:0,stage_accepted:false}),new Date().toISOString());}}
      value.provider_recovery={child_run_id:input.child_run_id,external_task_id:input.external_task_id,status:recovered?'recovered':'awaiting_provider',command_key:input.idempotency_key};this.save(value);this.db.exec('COMMIT');return value;
    }catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  continueProvider(project:string,id:string,input:SopProviderRecoverRequest,cas:SopExecutionDependencies['cas']):boolean{
    const prior=this.db.prepare("SELECT payload_json FROM graph_job_events WHERE job_id=? AND type='sop_provider_continue_rearmed'").all(input.graph_job_id).map(r=>JSON.parse(String(r.payload_json))).find(r=>r.request.child_run_id===input.child_run_id);if(prior){if(prior.project_id!==project||prior.execution_id!==id||snapshotHash(prior.request)!==snapshotHash(input))throw Error('SOP_PROVIDER_CONTINUE_IDEMPOTENCY_CONFLICT');return false;}
    const original=this.providerOrigin(project,id,input,cas);if(original.children.some(c=>c.state!=='succeeded'))throw Error('SOP_PROVIDER_CONTINUE_UNRESOLVED_CHILD');const finished=this.db.prepare("SELECT payload_json FROM graph_job_events WHERE job_id=? AND type='sop_provider_recovery_finished'").all(input.graph_job_id).map(r=>JSON.parse(String(r.payload_json))).find(r=>r.request.child_run_id===input.child_run_id);if(!finished||finished.project_id!==project||finished.execution_id!==id||finished.request.external_task_id!==input.external_task_id||finished.request.request_sha256!==input.request_sha256||finished.request.provider_request_sha256!==input.provider_request_sha256)throw Error('SOP_PROVIDER_CONTINUE_REQUIRES_VERIFIED_RECOVERY');
    this.db.exec('BEGIN IMMEDIATE');try{const fresh=this.providerOrigin(project,id,input,cas);if(snapshotHash(fresh)!==snapshotHash(original))throw Error('SOP_PROVIDER_CONTINUE_RACE');const now=new Date().toISOString(),seq=Number(this.db.prepare('SELECT COALESCE(MAX(seq),0)+1 AS n FROM graph_job_events WHERE job_id=?').get(input.graph_job_id)?.n);this.db.prepare('INSERT INTO graph_job_events(job_id,seq,type,payload_json,at) VALUES(?,?,?,?,?)').run(input.graph_job_id,seq,'sop_provider_continue_rearmed',JSON.stringify({schema:'acp-sop-provider-continue-v1',project_id:project,execution_id:id,request:input,parent_node_run_id:original.parent.node_run_id,original_parent:original.parent,original_job:original.job,existing_children:original.children.map(c=>c.child_run_id)}),now);if(this.db.prepare("UPDATE graph_jobs SET status='queued',finished_at=NULL,updated_at=? WHERE job_id=? AND status='failed'").run(now,input.graph_job_id).changes!==1)throw Error('SOP_PROVIDER_CONTINUE_JOB_CAS');original.execution.status='submitted';original.execution.updated_at=now;this.save(original.execution);this.db.exec('COMMIT');return true;}catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  preProviderRepair(project:string,executionId:string,input:SopPreProviderRecoverRequest,cas:SopExecutionDependencies['cas'],dryRun=false):boolean{
    const prior=this.db.prepare("SELECT payload_json FROM graph_job_events WHERE job_id=? AND type='sop_pre_provider_rearmed'").all(input.graph_job_id);
    if(prior.length){const record=JSON.parse(String(prior[0]!.payload_json));if(prior.length!==1||record.project_id!==project||record.execution_id!==executionId||snapshotHash(record.request)!==snapshotHash(input))throw new Error('SOP_PRE_PROVIDER_REPAIR_IDEMPOTENCY_CONFLICT');return false;}
    const execution=this.get(project,executionId),job=this.db.prepare('SELECT * FROM graph_jobs WHERE job_id=?').get(input.graph_job_id),children=this.db.prepare('SELECT * FROM drama_sop_cloud_tasks WHERE graph_job_id=?').all(input.graph_job_id);
    const child=children[0];assertSopProviderIntentTriggers(this.db);
    let evidence:any=null;try{evidence=JSON.parse(String(child?.error));}catch{/* Historical raw failures remain immutable. */}
    const proof=evidence?.schema==='acp-sop-pre-provider-failure-v1'?evidence.proof:null;
    const knownProof=proof?.schema==='acp-runninghub-pre-provider-v1'&&proof.project_id===project&&proof.node_run_id===input.child_run_id&&proof.node_sha256===snapshotHash(JSON.parse(String(child?.node_json)))&&proof.receipt_begin_attempted===false&&proof.task_create_attempted===false&&['preflight_validation','workflow_readback','input_upload'].includes(proof.phase)&&typeof proof.error_name==='string'&&/^[a-f0-9]{64}$/.test(String(proof.error_sha256));
    const legacyBudget=execution.stage==='A1'&&child?.error==='RH_UNRESOLVED_BILL_BLOCKS_ADMISSION';
    const legacyTimeout=execution.stage==='V1'&&child?.error==='The operation was aborted due to timeout'&&JSON.parse(String(job?.error_json??'null'))?.code==='INTERNAL_ERROR'&&JSON.parse(String(job?.error_json??'null'))?.message==='TimeoutError: The operation was aborted due to timeout';
    if(!['A1','V1'].includes(execution.stage)||execution.status!=='failed'||execution.expected_revision!==input.expected_revision||execution.jobs.length!==1||execution.jobs[0]?.job_id!==input.graph_job_id||execution.cancellation_receipts?.length||job?.status!=='failed'||job.project_id!==project||children.length!==1||!child||child.child_run_id!==input.child_run_id||child.project_id!==project||child.execution_id!==executionId||child.request_sha256!==input.request_sha256||!(['submission_unknown','failed'].includes(String(child.state)))||!(knownProof||legacyBudget&&child.state==='submission_unknown'||legacyTimeout&&child.state==='submission_unknown')||child.provider_request_sha256!==null||child.provider_task_id!==null||this.db.prepare('SELECT node_run_id FROM graph_provider_tasks WHERE node_run_id=?').get(input.child_run_id))throw new Error('SOP_PRE_PROVIDER_REPAIR_NOT_PROVEN');
    const ids=JSON.parse(String(job.run_ids_json));if(ids.length!==1||ids[0]!==child.parent_node_run_id)throw new Error('SOP_PRE_PROVIDER_REPAIR_PARENT_MISMATCH');
    const parent=this.db.prepare('SELECT * FROM graph_node_runs WHERE node_run_id=?').get(String(child.parent_node_run_id));
    const childNode=this.db.prepare('SELECT * FROM graph_node_runs WHERE node_run_id=?').get(input.child_run_id);
    const childSpec=JSON.parse(String(child.node_json));
    if(!childNode||childNode.project_id!==project||childNode.node_id!==childSpec.id||childNode.graph_revision!==parent?.graph_revision||childNode.node_hash!==snapshotHash(childSpec)||!['failed','running'].includes(String(childNode.status))||snapshotHash(JSON.parse(String(childNode.outputs_json)))!==snapshotHash({})||snapshotHash(JSON.parse(String(child.outputs_json)))!==snapshotHash({}))throw new Error('SOP_PRE_PROVIDER_REPAIR_PHYSICAL_CHILD_NOT_EMPTY_OR_OWNED');
    if(legacyTimeout&&JSON.parse(String(parent?.error_json??'null'))?.message!=='TimeoutError: The operation was aborted due to timeout')throw Error('SOP_PRE_PROVIDER_REPAIR_TIMEOUT_BOUNDARY_NOT_PROVEN');
    const reserve=this.db.prepare('SELECT * FROM drama_sop_rh_budget_reservations WHERE child_run_id=?').get(input.child_run_id);
    const account=this.db.prepare('SELECT * FROM drama_sop_rh_budget_accounts WHERE project_id=?').get(project);
    if(!reserve||!account||reserve.issue!=='RH_SUBMISSION_OR_BILL_UNKNOWN'||!['conservative-rh-reserve-v1','rh-actual-spend-v2'].includes(String(reserve.policy_id))||reserve.authorization_id!==account.authorization_id||reserve.quote_sha256!==account.quote_sha256)throw new Error('SOP_PRE_PROVIDER_REPAIR_BUDGET_IDENTITY_MISMATCH');
    if(!parent||parent.status!=='failed'||!reserve||reserve.project_id!==project||reserve.request_sha256!==input.request_sha256||reserve.profile_sha256!==execution.profile_sha256||reserve.actual_micros!==null||reserve.provider_task_key!==null||reserve.receipt_sha256!==null||reserve.reserved_micros!==(reserve.policy_id==='rh-actual-spend-v2'?0:execution.stage==='V1'?750_000_000:200_000_000)||reserve.task_type!==(execution.stage==='V1'?'video':'image')||this.db.prepare('SELECT child_run_id FROM drama_sop_rh_budget_reservations WHERE project_id=? AND child_run_id<>? AND issue IS NOT NULL').get(project,input.child_run_id))throw new Error('SOP_PRE_PROVIDER_REPAIR_RESERVATION_MISMATCH');
    // Pure origin verification uses the real CAS reader; no HTTP provider method.
    verifyOwnedSopCloudTask(this.db,cas as any,input.child_run_id);
    if(execution.stage==='V1'){const live=this.db.prepare('SELECT state_json FROM drama_sop_runs WHERE project_id=? AND run_id=?').get(project,execution.sop_run_id);const state=JSON.parse(String(live?.state_json));preflightV1VideoScope(state,execution.profile.cloud_plan,cas as any);verifyV1RetainedVideos({db:this.db,cas:cas as any,run:state,plan:execution.profile.cloud_plan});}
    if(dryRun){const row=this.db.prepare('SELECT revision,state_json FROM drama_sop_runs WHERE project_id=? AND run_id=?').get(project,execution.sop_run_id),state=JSON.parse(String(row?.state_json)),stage=state.stages.find((s:any)=>s.stage===execution.stage);if(row?.revision!==input.expected_revision||state.current_stage!==execution.stage||state.status!=='awaiting_outputs'||!stage?.started||stage.attempt!==execution.attempt||stage.outputs.length)throw new Error('SOP_PRE_PROVIDER_REPAIR_RUN_CHANGED');return false;}
    this.db.exec('BEGIN IMMEDIATE');try{
      assertSopProviderIntentTriggers(this.db);verifyOwnedSopCloudTask(this.db,cas as any,input.child_run_id);
      if(snapshotHash(this.db.prepare('SELECT * FROM graph_node_runs WHERE node_run_id=?').get(input.child_run_id))!==snapshotHash(childNode))throw new Error('SOP_PRE_PROVIDER_REPAIR_PHYSICAL_CHILD_CHANGED');
      if(snapshotHash(this.db.prepare('SELECT * FROM drama_sop_rh_budget_accounts WHERE project_id=?').get(project))!==snapshotHash(account)||this.db.prepare('SELECT child_run_id FROM drama_sop_rh_budget_reservations WHERE project_id=? AND child_run_id<>? AND issue IS NOT NULL').get(project,input.child_run_id))throw new Error('SOP_PRE_PROVIDER_REPAIR_BUDGET_IDENTITY_MISMATCH');
      if(snapshotHash(this.db.prepare('SELECT * FROM graph_jobs WHERE job_id=?').get(input.graph_job_id))!==snapshotHash(job)||snapshotHash(this.db.prepare('SELECT * FROM graph_node_runs WHERE node_run_id=?').get(String(child.parent_node_run_id)))!==snapshotHash(parent)||snapshotHash(this.db.prepare('SELECT * FROM drama_sop_cloud_tasks WHERE child_run_id=?').get(input.child_run_id))!==snapshotHash(child)||snapshotHash(this.db.prepare('SELECT * FROM drama_sop_rh_budget_reservations WHERE child_run_id=?').get(input.child_run_id))!==snapshotHash(reserve)||snapshotHash(this.get(project,executionId))!==snapshotHash(execution))throw new Error('SOP_PRE_PROVIDER_REPAIR_IDENTITY_CHANGED');
      if(this.db.prepare('SELECT node_run_id FROM graph_provider_tasks WHERE node_run_id=?').get(input.child_run_id)||this.get(project,executionId).status!=='failed'||this.db.prepare("SELECT seq FROM graph_job_events WHERE job_id=? AND type='sop_pre_provider_rearmed'").get(input.graph_job_id))throw new Error('SOP_PRE_PROVIDER_REPAIR_RACE');
      const run=this.db.prepare('SELECT revision,state_json FROM drama_sop_runs WHERE project_id=? AND run_id=?').get(project,execution.sop_run_id),state=JSON.parse(String(run?.state_json));const stage=state.stages.find((s:any)=>s.stage===execution.stage);
      if(run?.revision!==input.expected_revision||state.current_stage!==execution.stage||state.status!=='awaiting_outputs'||!stage?.started||stage.attempt!==execution.attempt||stage.outputs.length)throw new Error('SOP_PRE_PROVIDER_REPAIR_RUN_CHANGED');
      if(execution.stage==='V1'){preflightV1VideoScope(state,execution.profile.cloud_plan,cas as any);verifyV1RetainedVideos({db:this.db,cas:cas as any,run:state,plan:execution.profile.cloud_plan});}
      const now=new Date().toISOString(),seq=Number(this.db.prepare('SELECT COALESCE(MAX(seq),0)+1 AS n FROM graph_job_events WHERE job_id=?').get(input.graph_job_id)?.n);
      this.db.prepare('INSERT INTO graph_job_events(job_id,seq,type,payload_json,at) VALUES(?,?,?,?,?)').run(input.graph_job_id,seq,'sop_pre_provider_rearmed',JSON.stringify({schema:'acp-sop-pre-provider-repair-v1',project_id:project,execution_id:executionId,request:input,parent_node_run_id:child.parent_node_run_id,original_child:child,original_child_node:childNode,original_reservation:reserve,original_parent_error:parent.error_json,original_job_error:job.error_json,original_execution_error:execution.error,provider_intent_absent:true,sticky_intent_triggers_verified:true,classification:knownProof?'runner_private_witness':legacyBudget?'legacy_budget_guard':'legacy_raw_timeout_before_durable_begin',provider_creates:0}),now);
      if(this.db.prepare("UPDATE graph_node_runs SET status='running',error_json=NULL,finished_at=NULL WHERE node_run_id=? AND status=? AND project_id=?").run(input.child_run_id,String(childNode.status),project).changes!==1)throw new Error('SOP_PRE_PROVIDER_REPAIR_PHYSICAL_CHILD_CAS');
      if(this.db.prepare("UPDATE drama_sop_cloud_tasks SET state='prepared',updated_at=? WHERE child_run_id=? AND state=? AND request_sha256=? AND provider_request_sha256 IS NULL AND provider_task_id IS NULL").run(now,input.child_run_id,String(child.state),input.request_sha256).changes!==1)throw new Error('SOP_PRE_PROVIDER_REPAIR_CHILD_CAS');
      this.db.prepare("UPDATE graph_jobs SET status='queued',updated_at=?,finished_at=NULL WHERE job_id=? AND status='failed'").run(now,input.graph_job_id);
      execution.status='submitted';execution.updated_at=now;this.save(execution);this.db.exec('COMMIT');return true;
    }catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  profile(project: string, id: string): SopExecutionProfile {
    const row = this.db.prepare("SELECT profile_sha256,profile_json FROM drama_sop_execution_profiles WHERE project_id=? AND profile_id=?").get(project, id);
    if (!row) throw new PlatformError("ADAPTER_UNAVAILABLE", "阶段执行profile未注册", "由operator注册真实ACP图的冻结执行profile。", 503);
    const profile = SopExecutionProfile.parse(JSON.parse(String(row.profile_json)));
    if (profile.project_id !== project || profile.profile_id !== id || snapshotHash(profile) !== row.profile_sha256) throw new Error("EXECUTION_PROFILE_CORRUPTED");
    return profile;
  }
  register(profile: SopExecutionProfile): void {
    const existing = this.db.prepare("SELECT profile_sha256 FROM drama_sop_execution_profiles WHERE project_id=? AND profile_id=?").get(profile.project_id, profile.profile_id);
    const hash = snapshotHash(profile);
    if (existing) { if (existing.profile_sha256 !== hash) throw new Error("EXECUTION_PROFILE_IMMUTABLE"); return; }
    this.db.prepare("INSERT INTO drama_sop_execution_profiles(project_id,profile_id,profile_sha256,profile_json,created_at) VALUES(?,?,?,?,?)").run(profile.project_id, profile.profile_id, hash, JSON.stringify(profile), new Date().toISOString());
  }
  registerBatch(profiles: SopExecutionProfile[]): void {
    this.db.exec("BEGIN IMMEDIATE");
    try { for (const profile of profiles) this.register(profile); this.db.exec("COMMIT"); }
    catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
  get(project: string, id: string): SopStageExecution {
    const row = this.db.prepare("SELECT * FROM drama_sop_stage_executions WHERE project_id=? AND execution_id=?").get(project, id);
    if (!row) throw new Error("SOP_EXECUTION_NOT_FOUND");
    const value = SopStageExecutionSchema.parse(JSON.parse(String(row.state_json))) as SopStageExecution;
    if (!value || value.schema !== "drama-sop-stage-execution-v1" || value.execution_id !== row.execution_id || value.project_id !== row.project_id || value.sop_run_id !== row.sop_run_id || value.stage !== row.stage || value.attempt !== row.attempt || value.command_key !== row.command_key || value.request_sha256 !== row.request_sha256 || snapshotHash(SopExecutionProfile.parse(value.profile)) !== value.profile_sha256) throw new Error("SOP_EXECUTION_IDENTITY_CORRUPTED");
    if (snapshotHash(this.profile(project, value.profile.profile_id)) !== value.profile_sha256 || value.jobs.length !== value.profile.nodes.length || value.jobs.some((job, i) => job.node_id !== value.profile.nodes[i]!.node_id || job.idempotency_key !== `sop:${value.execution_id}:${i}` || snapshotHash(job.snapshot) !== value.profile.nodes[i]!.snapshot_sha256)) throw new Error("SOP_EXECUTION_FROZEN_REQUEST_CORRUPTED");
    return value;
  }
  byCommand(project: string, key: string): SopStageExecution | null {
    const row = this.db.prepare("SELECT execution_id FROM drama_sop_stage_executions WHERE project_id=? AND command_key=?").get(project, key);
    return row ? this.get(project, String(row.execution_id)) : null;
  }
  reserve(value: SopStageExecution): SopStageExecution {
    this.db.prepare(`INSERT INTO drama_sop_stage_executions(execution_id,project_id,sop_run_id,stage,attempt,command_key,request_sha256,state_json,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?)`).run(value.execution_id, value.project_id, value.sop_run_id, value.stage, value.attempt, value.command_key, value.request_sha256, JSON.stringify(value), value.created_at, value.updated_at);
    return value;
  }
  save(value: SopStageExecution): void {
    const previous = this.db.prepare("SELECT state_json FROM drama_sop_stage_executions WHERE execution_id=? AND project_id=?").get(value.execution_id, value.project_id);
    if (previous) {
      const current = SopStageExecutionSchema.parse(JSON.parse(String(previous.state_json)));
      if (current.cancellation_receipts?.length && !value.cancellation_receipts?.length) {
        value.cancellation_receipts = current.cancellation_receipts;
        value.status = "blocked"; value.error = current.error ?? "SOP execution was canceled";
      }
    }
    const changed = this.db.prepare("UPDATE drama_sop_stage_executions SET state_json=?,updated_at=? WHERE execution_id=? AND project_id=? AND request_sha256=?").run(JSON.stringify(value), value.updated_at, value.execution_id, value.project_id, value.request_sha256).changes;
    if (changed !== 1) throw new Error("SOP_EXECUTION_SAVE_CONFLICT");
  }
  findJob(project: string, key: string): string | null {
    const row = this.db.prepare("SELECT job_id FROM graph_jobs WHERE project_id=? AND idempotency_key=?").get(project, key);
    return row ? String(row.job_id) : null;
  }
  forRun(project: string, run: string): string[] {
    return this.db.prepare("SELECT execution_id FROM drama_sop_stage_executions WHERE project_id=? AND sop_run_id=? ORDER BY created_at,execution_id").all(project, run).map(row => String(row.execution_id));
  }
  forJob(job: GraphJobView): { execution_id: string; index: number } | null {
    const row = this.db.prepare("SELECT project_id,node_id,idempotency_key FROM graph_jobs WHERE job_id=?").get(job.job_id);
    if (!row || row.project_id !== job.project_id || row.node_id !== job.node_id) throw new Error("SOP_GRAPH_JOB_IDENTITY_MISMATCH");
    const key = String(row.idempotency_key);
    if (!key.startsWith("sop:sop_exec_")) return null;
    const match = /^sop:(sop_exec_[a-f0-9-]+):(\d+)$/.exec(key);
    if (!match) throw new Error("SOP_GRAPH_JOB_KEY_INVALID");
    return { execution_id: match[1]!, index: Number(match[2]) };
  }
  verifyJob(value: SopStageExecution, entry: SopStageExecution["jobs"][number], job: GraphJobView): void {
    const row = this.db.prepare("SELECT * FROM graph_jobs WHERE job_id=?").get(job.job_id);
    const request = createHash("sha256").update(JSON.stringify({ projectId: value.project_id, nodeId: entry.node_id, options: {} })).digest("hex");
    if (!row || row.project_id !== value.project_id || row.node_id !== entry.node_id || row.idempotency_key !== entry.idempotency_key || row.request_hash !== request || snapshotHash(JSON.parse(String(row.snapshot_json))) !== snapshotHash(entry.snapshot) || snapshotHash(JSON.parse(String(row.options_json))) !== snapshotHash({}) || job.project_id !== value.project_id || job.node_id !== entry.node_id || row.status !== job.status || snapshotHash(JSON.parse(String(row.run_ids_json))) !== snapshotHash(job.run_ids) || snapshotHash(JSON.parse(String(row.outputs_json))) !== snapshotHash(job.outputs)) throw new Error("SOP_GRAPH_JOB_SOURCE_MISMATCH");
  }
  verifyOutput(value: SopStageExecution, entry: SopStageExecution["jobs"][number], job: GraphJobView, port: string, descriptor: MaterialDescriptor): void {
    const nodeRun = String(descriptor.metadata_json.node_run_id ?? "");
    const row = this.db.prepare("SELECT * FROM graph_node_runs WHERE node_run_id=?").get(nodeRun);
    if (!row || !job.run_ids.includes(nodeRun) || row.project_id !== value.project_id || row.node_id !== entry.node_id || row.graph_revision !== entry.snapshot.graph_revision || row.node_hash !== entry.snapshot.node_hash || row.status !== "succeeded" || snapshotHash(JSON.parse(String(row.inputs_json))) !== snapshotHash(entry.snapshot.input_material_ids) || JSON.parse(String(row.outputs_json))[port] !== descriptor.material_id || descriptor.metadata_json.output_port !== port || job.outputs[port] !== descriptor.material_id) throw new Error("SOP_EXECUTION_OUTPUT_SOURCE_MISMATCH");
  }
}

/** Operator registers a frozen existing graph; callers cannot inject output ids or pass flags. */
export class DramaSopExecutionBridge {
  private readonly active = new Map<string, Promise<SopStageExecution>>();
  private readonly providerRecoveryActive=new Map<string,Promise<SopStageExecution>>();
  constructor(private readonly repo: SqliteSopExecutionRepository, private readonly deps: SopExecutionDependencies) {}
  registerProfile(raw: SopExecutionProfile): SopExecutionProfile {
    const profile = this.validateProfile(raw); this.repo.register(profile); return profile;
  }
  private validateProfile(raw: SopExecutionProfile): SopExecutionProfile {
    const profile = SopExecutionProfile.parse(raw);
    this.assertGraph(profile);
    const graph = this.deps.graph.getGraph(profile.project_id);
    const nodeIds = new Set(profile.nodes.map(node => node.node_id));
    if (graph.edges.some(edge => nodeIds.has(edge.from_node) && nodeIds.has(edge.to_node))) throw new Error("SOP_EXECUTION_PROFILE_REQUIRES_FROZEN_INDEPENDENT_NODES");
    return profile;
  }
  registerProfiles(raw: SopExecutionProfile[]): number {
    const profiles = raw.map(value => this.validateProfile(value));
    if (new Set(profiles.map(p => `${p.project_id}\u0000${p.profile_id}`)).size !== profiles.length) throw new Error("EXECUTION_PROFILE_DUPLICATED");
    this.repo.registerBatch(profiles); return profiles.length;
  }
  get(projectId: string, executionId: string): SopStageExecution { return this.repo.get(projectId, executionId); }
  async recoverProvider(projectId:string,executionId:string,raw:SopProviderRecoverRequest):Promise<SopStageExecution>{
    const input=SopProviderRecoverRequest.parse(raw),key=`${projectId}:${executionId}:${input.child_run_id}`,active=this.providerRecoveryActive.get(key);if(active)throw Error('SOP_PROVIDER_RECOVERY_ALREADY_ACTIVE');
    if(!this.deps.allowPreProviderRepair?.(projectId)||!this.deps.recoverConfirmedProvider)throw Error('SOP_PROVIDER_RECOVERY_NOT_CONFIGURED');
    const task=(async()=>{const value=this.repo.get(projectId,executionId);if(value.expected_revision!==input.expected_revision)throw Error('SOP_PROVIDER_RECOVERY_REVISION_CHANGED');await this.authorize(value);this.assertGraph(value.profile);if(!this.deps.allowPreProviderRepair?.(projectId))throw Error('SOP_PROVIDER_RECOVERY_AUTHORITY_REVOKED');const claimed=this.repo.beginProviderRecovery(projectId,executionId,input,this.deps.cas);if(!claimed)return this.repo.get(projectId,executionId);
      const fresh=async()=>{const current=this.repo.get(projectId,executionId);if(current.status!=='failed'||current.expected_revision!==input.expected_revision||snapshotHash(current.profile)!==snapshotHash(value.profile))throw Error('SOP_PROVIDER_RECOVERY_EXECUTION_CHANGED');await this.authorize(current);this.assertGraph(current.profile);if(!this.deps.allowPreProviderRepair?.(projectId))throw Error('SOP_PROVIDER_RECOVERY_AUTHORITY_REVOKED');};
      try{await this.deps.recoverConfirmedProvider!(projectId,input,fresh);}finally{this.repo.finishProviderRecovery(projectId,executionId,input,this.deps.cas);}return this.repo.get(projectId,executionId);
    })().finally(()=>this.providerRecoveryActive.delete(key));this.providerRecoveryActive.set(key,task);return task;
  }
  async continueProvider(projectId:string,executionId:string,raw:SopProviderRecoverRequest):Promise<SopStageExecution>{const input=SopProviderRecoverRequest.parse(raw),value=this.repo.get(projectId,executionId);if(this.providerRecoveryActive.has(`${projectId}:${executionId}:${input.child_run_id}`))throw Error('SOP_PROVIDER_RECOVERY_ALREADY_ACTIVE');if(!this.deps.allowPreProviderRepair?.(projectId))throw Error('SOP_PROVIDER_CONTINUE_NOT_CONFIGURED');if(value.status==='failed'){await this.authorize(value);this.assertGraph(value.profile);}if(!this.deps.allowPreProviderRepair?.(projectId))throw Error('SOP_PROVIDER_CONTINUE_AUTHORITY_REVOKED');this.repo.continueProvider(projectId,executionId,input,this.deps.cas);return this.reconcile(projectId,executionId);}
  async recoverPreProvider(projectId:string,executionId:string,raw:SopPreProviderRecoverRequest):Promise<SopStageExecution>{
    if(!this.deps.allowPreProviderRepair?.(projectId))throw new Error('SOP_PRE_PROVIDER_REPAIR_NOT_CONFIGURED');
    const input=SopPreProviderRecoverRequest.parse(raw),value=this.repo.get(projectId,executionId);
    if(!['A1','V1'].includes(value.stage)||value.expected_revision!==input.expected_revision||value.jobs[0]?.job_id!==input.graph_job_id)throw new Error('SOP_PRE_PROVIDER_REPAIR_SCOPE');
    if(value.status==='failed'){await this.authorize(value);this.assertGraph(value.profile);}
    if(!this.deps.allowPreProviderRepair?.(projectId))throw new Error('SOP_PRE_PROVIDER_REPAIR_AUTHORITY_REVOKED');
    this.repo.preProviderRepair(projectId,executionId,input,this.deps.cas);
    return this.repo.get(projectId,executionId);
  }
  async recoveryContext(projectId:string,jobId:string,nodeId:string):Promise<{execution:SopStageExecution;run:DramaSopRun}>{
    const job=this.deps.jobs.get(jobId),identity=this.repo.forJob(job);
    if(!identity||job.project_id!==projectId||job.node_id!==nodeId||job.status!=='failed'||job.run_ids.length!==1)throw new Error('P1_RECOVERY_JOB_NOT_ORIGINAL_FAILED');
    const execution=this.repo.get(projectId,identity.execution_id),entry=execution.jobs[identity.index];
    if(execution.stage!=='P1'||execution.status!=='failed'||execution.jobs.length!==1||!entry||execution.cancellation_receipts?.length)throw new Error('P1_RECOVERY_EXECUTION_SCOPE_INVALID');
    this.repo.verifyJob(execution,entry,job);this.assertGraph(execution.profile);await this.authorize(execution);
    const auth=await this.deps.sop.authorizeExecution(projectId,execution.sop_run_id,execution.expected_revision,'P1');
    if(auth.authorization_sha256!==execution.authorization_sha256||snapshotHash(auth.parent_seals)!==snapshotHash(execution.parent_seals))throw new Error('P1_RECOVERY_PARENT_AUTHORIZATION_CHANGED');
    return{execution,run:auth.run};
  }
  async recoverText(projectId:string,executionId:string,raw:SopP1RecoverRequest):Promise<SopStageExecution>{
    const input=SopP1RecoverRequest.parse(raw),value=this.repo.get(projectId,executionId);
    if(value.stage!=='P1'||value.jobs.length!==1||value.jobs[0]?.job_id!==input.graph_job_id||value.expected_revision!==input.expected_revision||!this.deps.executor.recoverP1Text)throw new Error('P1_RECOVERY_LOCATOR_MISMATCH');
    await this.deps.executor.recoverP1Text(projectId,input);
    const repaired=this.repo.get(projectId,executionId);
    if(repaired.status==='failed')throw new Error('P1_RECOVERY_COMMIT_MISSING');
    return this.reconcile(projectId,executionId);
  }
  /** Producer obtains identity only from the actual owned GraphJob, never config run IDs. */
  async producerContext(projectId: string, jobId: string, nodeId: string): Promise<{ execution: SopStageExecution; run: DramaSopRun }> {
    const job = this.deps.jobs.get(jobId);
    if (job.project_id !== projectId || job.node_id !== nodeId || job.status !== "running") throw new Error("SOP_PRODUCER_JOB_NOT_RUNNING");
    const context=await this.authorizeJobContext(job);
    if(!context)throw new Error("SOP_PRODUCER_REQUIRES_MANAGED_JOB");
    const execution=this.assertJobContextFresh(context);
    return { execution, run: context.authorization.run };
  }
  async authorizeJob(job: GraphJobView): Promise<void> {
    const context=await this.authorizeJobContext(job);
    if(context)this.assertJobContextFresh(context);
  }
  private async authorizeJobContext(job:GraphJobView):Promise<AuthorizedJobContext|null>{
    const identity = this.repo.forJob(job);
    if (!identity) return null;
    const value = this.repo.get(job.project_id, identity.execution_id), entry = value.jobs[identity.index];
    if (!entry || entry.node_id !== job.node_id || (entry.job_id && entry.job_id !== job.job_id) || value.cancellation_receipts?.length || ["validated", "failed"].includes(value.status)) throw new Error("SOP_GRAPH_JOB_ADMISSION_DENIED");
    this.repo.verifyJob(value, entry, job);
    this.deps.reworkGovernance?.assertAdmission(value.project_id,value.sop_run_id,value.stage,value.execution_id,{claim:false});
    const policy_sha256=this.deps.reworkGovernance?.getEffectivePolicy(value.project_id,value.sop_run_id,value.stage)?.policy_sha256??null;
    const authorization=await this.authorize(value);
    const context={execution:value,authorization,job,index:identity.index,policy_sha256};
    this.assertJobContextFresh(context);
    return context;
  }
  /** Synchronous final checks after every await boundary, with no cached grant. */
  private assertJobContextFresh(context:AuthorizedJobContext):SopStageExecution{
    const {execution:value,authorization,job,index}=context;
    const latest=this.repo.get(value.project_id,value.execution_id);
    if(latest.cancellation_receipts?.length||['validated','failed','blocked'].includes(latest.status))throw Error('SOP_GRAPH_JOB_CANCELED_DURING_ADMISSION');
    const immutable=(v:SopStageExecution)=>({execution_id:v.execution_id,project_id:v.project_id,sop_run_id:v.sop_run_id,stage:v.stage,attempt:v.attempt,expected_revision:v.expected_revision,profile:v.profile,profile_sha256:v.profile_sha256,command_key:v.command_key,request_sha256:v.request_sha256,authorization_sha256:v.authorization_sha256,parent_seals:v.parent_seals,jobs:v.jobs.map(entry=>({node_id:entry.node_id,idempotency_key:entry.idempotency_key,snapshot:entry.snapshot})),created_at:v.created_at});
    if(snapshotHash(immutable(latest))!==snapshotHash(immutable(value)))throw Error('SOP_GRAPH_JOB_EXECUTION_CHANGED_DURING_ADMISSION');
    if((this.deps.reworkGovernance?.getEffectivePolicy(value.project_id,value.sop_run_id,value.stage)?.policy_sha256??null)!==context.policy_sha256)throw Error('SOP_GRAPH_JOB_POLICY_CHANGED_DURING_ADMISSION');
    this.deps.reworkGovernance?.assertAdmission(value.project_id,value.sop_run_id,value.stage,value.execution_id,{claim:false});
    const run=this.deps.sop.get(value.project_id,value.sop_run_id),stage=run.stages.find(s=>s.stage===value.stage);
    if(snapshotHash(run)!==snapshotHash(authorization.run)||run.revision!==value.expected_revision||run.current_stage!==value.stage||!stage?.started||stage.attempt!==value.attempt||['canceled','completed'].includes(run.status)||authorization.authorization_sha256!==latest.authorization_sha256||snapshotHash(authorization.parent_seals)!==snapshotHash(latest.parent_seals))throw Error('SOP_GRAPH_JOB_RUN_CHANGED_DURING_ADMISSION');
    const freshJob=this.deps.jobs.get(job.job_id),identity=this.repo.forJob(freshJob),entry=latest.jobs[index];
    if(freshJob.status!=='running'||!identity||identity.execution_id!==latest.execution_id||identity.index!==index||!entry||(entry.job_id&&entry.job_id!==freshJob.job_id))throw Error('SOP_GRAPH_JOB_REVOKED_DURING_ADMISSION');
    this.repo.verifyJob(latest,entry,freshJob);this.assertGraph(latest.profile);
    return latest;
  }
  async cancelOwned(projectId: string, sopRunId: string, cutoffRevision?: number): Promise<Array<{ execution_id: string; unknown: boolean; error?: string }>> {
    if (cutoffRevision !== undefined && (!Number.isSafeInteger(cutoffRevision) || cutoffRevision < 0)) throw new Error("SOP_CANCELLATION_INVALID_CUTOFF");
    const results: Array<{ execution_id: string; unknown: boolean; error?: string }> = [];
    for (const id of this.repo.forRun(projectId, sopRunId)) {
      try {
        const value = this.repo.get(projectId, id);
        // Replay the old control command's scope, never cancel a new rework
        // attempt that was admitted after its committed revision.
        // The scope rule is shared with the rollback preview (owned-cancellation.ts): what the page lists is what this cancels.
        const scope = sopOwnedCancelScope(value, cutoffRevision);
        if (scope === "after_cutoff") continue;
        if (scope === "settled") { results.push({ execution_id: id, unknown: false }); continue; }
        // Set a durable stop marker before awaiting the existing cancellation
        // path, so a worker waiting on admission cannot start a provider.
        value.status = "blocked"; value.error = "SOP execution stopped; owned GraphJobs require cancellation reconciliation";
        value.cancellation_receipts = value.jobs.map(entry => ({ node_id: entry.node_id, job_id: entry.job_id, status: "unknown", graph_job_status: null, backend_confirmation: "not_observed", error: "cancellation pending", at: new Date().toISOString() }));
        this.save(value);
        for (let i = 0; i < value.jobs.length; i++) {
          const entry = value.jobs[i]!, receipt = value.cancellation_receipts[i]!;
          try {
            const jobId = entry.job_id ?? this.repo.findJob(projectId, entry.idempotency_key);
            if (!jobId) {
              receipt.status = entry.submission_intent ? "unknown" : "not_submitted";
              receipt.backend_confirmation = entry.submission_intent ? "not_observed" : "no_provider_submitted";
              receipt.error = entry.submission_intent ? "submission intent has no authoritative GraphJob" : null;
            } else {
              const before = this.deps.jobs.get(jobId); this.repo.verifyJob(value, entry, before); entry.job_id = jobId; receipt.job_id = jobId;
              if (SOP_TERMINAL_GRAPH_JOB_STATUSES.includes(before.status)) { receipt.status = "already_terminal"; receipt.graph_job_status = before.status; receipt.error = null; }
              else {
                if (!this.deps.jobs.cancel) throw new Error("GraphJob cancellation adapter unavailable");
                const after = await this.deps.jobs.cancel(jobId, "sop_stage_invalidated"); this.repo.verifyJob(value, entry, after);
                receipt.graph_job_status = after.status;
                receipt.status = after.status === "canceled" ? (before.status === "queued" && !before.run_ids.length ? "queued_canceled" : "canceled") : ["succeeded", "failed"].includes(after.status) ? "already_terminal" : "unknown";
                receipt.backend_confirmation = receipt.status === "queued_canceled" ? "no_provider_submitted" : receipt.status === "canceled" ? "existing_graph_cancel_path" : "not_observed";
                receipt.error = receipt.status === "unknown" ? "existing GraphJob/provider cancellation remains unconfirmed" : null;
              }
            }
          } catch (error) { receipt.status = "unknown"; receipt.error = String(error); }
          receipt.at = new Date().toISOString(); this.save(value);
        }
        results.push({ execution_id: id, unknown: value.cancellation_receipts.some(receipt => receipt.status === "unknown") });
      } catch (error) { results.push({ execution_id: id, unknown: true, error: String(error) }); }
    }
    return results;
  }
  async execute(projectId: string, sopRunId: string, raw: SopExecuteRequest): Promise<SopStageExecution> {
    const input = SopExecuteRequest.parse(raw);
    const requestHash = snapshotHash({ projectId, sopRunId, input });
    const replay = this.repo.byCommand(projectId, input.idempotency_key);
    if (replay) {
      if (replay.request_sha256 !== requestHash) throw new Error("SOP_EXECUTION_IDEMPOTENCY_CONFLICT");
      return this.reconcile(projectId, replay.execution_id);
    }
    const profile = this.repo.profile(projectId, input.profile_id);
    const authorization = await this.deps.sop.authorizeExecution(projectId, sopRunId, input.expected_revision, profile.stage);
    const run = authorization.run, stage = run.stages.find(s => s.stage === profile.stage)!;
    const slots = run.plan.stages.find(s => s.stage === profile.stage)!.required_output_slots;
    if (run.plan.baseline_sha256 !== profile.baseline_sha256 || snapshotHash([...slots].sort()) !== snapshotHash(profile.outputs.map(o => o.slot).sort())) throw new Error("SOP_EXECUTION_PROFILE_PLAN_MISMATCH");
    const snapshots = this.assertGraph(profile);
    const now = new Date().toISOString(), id = `sop_exec_${randomUUID()}`;
    const value: SopStageExecution = { schema: "drama-sop-stage-execution-v1", execution_id: id, project_id: projectId, sop_run_id: sopRunId,
      stage: profile.stage, attempt: stage.attempt, expected_revision: input.expected_revision, profile, profile_sha256: snapshotHash(profile),
      command_key: input.idempotency_key, request_sha256: requestHash, authorization_sha256: authorization.authorization_sha256, parent_seals: authorization.parent_seals,
      jobs: profile.nodes.map((node, i) => ({ node_id: node.node_id, idempotency_key: `sop:${id}:${i}`, snapshot: snapshots[i]!, job_id: null, submission_intent: false })),
      status: "prepared", outputs: [], validation_revision: null, error: null, created_at: now, updated_at: now };
    try { this.repo.reserve(value); }
    catch (error) {
      const concurrent = this.repo.byCommand(projectId, input.idempotency_key);
      if (concurrent?.request_sha256 === requestHash) return this.reconcile(projectId, concurrent.execution_id);
      throw error;
    }
    return this.reconcile(projectId, id);
  }
  reconcile(projectId: string, executionId: string): Promise<SopStageExecution> {
    const key = `${projectId}:${executionId}`, active = this.active.get(key);
    if (active) return active;
    const task = this.resume(this.repo.get(projectId, executionId)).finally(() => { this.active.delete(key); });
    this.active.set(key, task); return task;
  }
  private assertGraph(profile: SopExecutionProfile): ExecutionSnapshot[] {
    const graph = this.deps.graph.getGraph(profile.project_id);
    const { canvas: _canvas, ...canonicalGraph } = graph as typeof graph & { canvas?: unknown };
    if (graph.project_id !== profile.project_id || graph.revision !== profile.graph_revision || (snapshotHash(graph) !== profile.graph_sha256 && snapshotHash(canonicalGraph) !== profile.graph_sha256)) throw new Error("SOP_EXECUTION_GRAPH_CHANGED");
    if(['A1','S1'].includes(profile.stage)&&(!profile.cloud_plan||profile.nodes.some(n=>{const actual=graph.nodes.find(v=>v.id===n.node_id);return actual?.kind!=='tool'||actual.params.type_id!=='tool.sop.stage_producer'||actual.params.stage!==profile.stage;})))throw Error('SOP_VISUAL_GENERATION_REQUIRES_MANAGED_PRODUCER_PROFILE');
    return profile.nodes.map(node => {
      const snapshot = jsonSnapshot(this.deps.executor.snapshotRunInput(profile.project_id, node.node_id));
      if (snapshot.graph_revision !== profile.graph_revision || snapshot.expected_run_count !== 1 || snapshotHash(snapshot) !== node.snapshot_sha256) throw new Error("SOP_EXECUTION_NODE_SNAPSHOT_CHANGED");
      return snapshot;
    });
  }
  private save(value: SopStageExecution): void { value.updated_at = new Date().toISOString(); this.repo.save(value); }
  private async readArtifactBatch(project:string,refs:DramaSopArtifactRef[]){
    const values=this.deps.artifacts.readMany?this.deps.artifacts.readMany(project,refs):await Promise.all(refs.map(ref=>this.deps.artifacts.read(project,ref)));
    if(!Array.isArray(values)||values.length!==refs.length||values.some((a,i)=>!a||snapshotHash(a.ref)!==snapshotHash(refs[i])))throw Error('SOP_EXECUTION_ARTIFACT_BATCH_INVALID');
    return values;
  }
  private async authorize(value: SopStageExecution): Promise<SopJobAuthorization> {
    if (this.repo.get(value.project_id, value.execution_id).cancellation_receipts?.length) throw new Error("SOP_EXECUTION_CANCELED");
    if(['A1','S1'].includes(value.stage)&&!value.profile.cloud_plan)throw Error('SOP_VISUAL_GENERATION_REQUIRES_MANAGED_CLOUD_PLAN');
    let authorization = await this.deps.sop.authorizeExecution(value.project_id, value.sop_run_id, value.expected_revision, value.stage);
    if (authorization.authorization_sha256 !== value.authorization_sha256 || snapshotHash(authorization.parent_seals) !== snapshotHash(value.parent_seals) || authorization.run.stages.find(s => s.stage === value.stage)?.attempt !== value.attempt) throw new Error("SOP_EXECUTION_AUTHORIZATION_CHANGED");
    if(value.profile.cloud_plan&&['A1','S1'].includes(value.stage)){
      const get=async(stage:string,slot:string)=>{const ref=authorization.run.stages.find(s=>s.stage===stage)?.outputs.find(o=>o.slot===slot)?.artifact;if(!ref)throw Error('SOP_VISUAL_ADMISSION_PARENT_MISSING');const loaded=await this.deps.artifacts.read(value.project_id,ref);if(!loaded.source_verified||loaded.project_id!==value.project_id)throw Error('SOP_VISUAL_ADMISSION_PARENT_UNVERIFIED');return{bytes:loaded.bytes,ref};};
      const [baseline,script]=await Promise.all([get('B0','baseline'),get('T1','script')]);preflightVisualCloudPlan(value.stage,value.profile.cloud_plan,{baseline,script});
      if(value.stage==='S1'){const [planning,assets]=await Promise.all([get('P1','segments'),get('A1','assets')]);preflightS1StoryboardPlan(value.project_id,value.profile.cloud_plan,{planning,assets,baseline});this.repo.verifyS1Retained(authorization.run,value.profile.cloud_plan,this.deps.cas);}
      const fresh=await this.deps.sop.authorizeExecution(value.project_id,value.sop_run_id,value.expected_revision,value.stage);if(fresh.authorization_sha256!==value.authorization_sha256||snapshotHash(fresh.parent_seals)!==snapshotHash(value.parent_seals))throw Error('SOP_VISUAL_ADMISSION_AUTHORITY_CHANGED');authorization=fresh;
    }
    if(value.stage==='V1'&&value.profile.cloud_plan){preflightV1VideoScope(authorization.run,value.profile.cloud_plan,this.deps.cas as any);this.repo.verifyV1Retained(authorization.run,value.profile.cloud_plan,this.deps.cas);}
    return authorization;
  }
  private async resume(value: SopStageExecution): Promise<SopStageExecution> {
    if (["validated", "failed"].includes(value.status)) return value;
    try {
      if (value.status !== "awaiting_validation") {
        // Recover durable handles before checking current admission. A canceled
        // SOP may still inspect its old tasks, but can never submit a new one.
        for (const entry of value.jobs) {
          const id = entry.job_id ?? this.repo.findJob(value.project_id, entry.idempotency_key);
          if (id) { const job = this.deps.jobs.get(id); this.repo.verifyJob(value, entry, job); entry.job_id = id; }
        }
        this.save(value);
        await this.authorize(value);
        this.assertGraph(value.profile);
        for (const entry of value.jobs) {
          let id = entry.job_id ?? this.repo.findJob(value.project_id, entry.idempotency_key);
          if (!id) {
            // Unknown submission with no authoritative GraphJob remains unresolved.
            if (entry.submission_intent) throw new Error("SOP_SUBMISSION_UNKNOWN_REQUIRES_RECONCILIATION");
            await this.authorize(value);
            entry.submission_intent = true; value.status = "submission_unknown"; this.save(value);
            this.assertGraph(value.profile);
            id = (await this.deps.jobs.submit(value.project_id, entry.node_id, entry.idempotency_key)).job_id;
          }
          const job = this.deps.jobs.get(id);
          this.repo.verifyJob(value, entry, job);
          entry.job_id = id; value.status = "submitted"; this.save(value);
          if (["failed", "canceled"].includes(job.status)) { value.status = "failed"; value.error = JSON.stringify(job.error); this.save(value); return value; }
          if (job.status !== "succeeded") return value;
          if (job.run_ids.length !== 1) throw new Error("SOP_EXECUTION_UNEXPECTED_JOB_BATCH");
        }
        const outputs: DramaSopOutput[] = [];
        const sourceRefs=value.profile.outputs.map(mapping=>{const entry=value.jobs.find(job=>job.node_id===mapping.node_id)!;const job=this.deps.jobs.get(entry.job_id!);this.repo.verifyJob(value,entry,job);const id=job.outputs[mapping.port];if(!id)throw Error('SOP_EXECUTION_REQUIRED_OUTPUT_MISSING');const d=this.deps.cas.getMaterialV2(id);this.repo.verifyOutput(value,entry,job,mapping.port,d);return DramaSopArtifactRef.parse({material_id:id,revision:d.metadata_json.production_artifact_revision??d.metadata_json.artifact_revision??d.metadata_json.revision??1,sha256:d.sha256});});
        const sourceReads=await this.readArtifactBatch(value.project_id,sourceRefs);
        for (const [index,mapping] of value.profile.outputs.entries()) {
          const entry = value.jobs.find(job => job.node_id === mapping.node_id)!;
          const job = this.deps.jobs.get(entry.job_id!);
          this.repo.verifyJob(value, entry, job);
          const materialId = job.outputs[mapping.port];
          if (!materialId) throw new Error("SOP_EXECUTION_REQUIRED_OUTPUT_MISSING");
          const descriptor = this.deps.cas.getMaterialV2(materialId);
          this.repo.verifyOutput(value, entry, job, mapping.port, descriptor);
          const ref = DramaSopArtifactRef.parse({ material_id: materialId, revision: descriptor.metadata_json.production_artifact_revision ?? descriptor.metadata_json.artifact_revision ?? descriptor.metadata_json.revision ?? 1, sha256: descriptor.sha256 });
          const artifact = sourceReads[index]!;
          if (!artifact.source_verified || artifact.project_id !== value.project_id || snapshotHash(artifact.ref) !== snapshotHash(ref) || createHash("sha256").update(artifact.bytes).digest("hex") !== ref.sha256) throw new Error("SOP_EXECUTION_CAS_BYTES_MISMATCH");
          outputs.push({ slot: mapping.slot, artifact: ref });
        }
        value.outputs = outputs; value.status = "awaiting_validation"; this.save(value);
      }
      // Recheck the frozen producer relationship even after a crash between
      // output persistence and SOP validation; a saved output id is not proof.
      if (value.outputs.length !== value.profile.outputs.length) throw new Error("SOP_EXECUTION_OUTPUT_CLOSURE_INCOMPLETE");
      const outputReads=await this.readArtifactBatch(value.project_id,value.outputs.map(output=>output.artifact));
      for (const mapping of value.profile.outputs) {
        const entry = value.jobs.find(job => job.node_id === mapping.node_id)!;
        if (!entry.job_id) throw new Error("SOP_EXECUTION_JOB_MISSING");
        const job = this.deps.jobs.get(entry.job_id);
        this.repo.verifyJob(value, entry, job);
        if (job.status !== "succeeded") throw new Error("SOP_EXECUTION_JOB_NOT_SUCCEEDED");
        const output = value.outputs.find(output => output.slot === mapping.slot);
        if (!output || output.artifact.material_id !== job.outputs[mapping.port]) throw new Error("SOP_EXECUTION_OUTPUT_CLOSURE_MISMATCH");
        const descriptor = this.deps.cas.getMaterialV2(output.artifact.material_id);
        this.repo.verifyOutput(value, entry, job, mapping.port, descriptor);
        const read = outputReads[value.outputs.indexOf(output)]!;
        if (!read.source_verified || read.project_id !== value.project_id || snapshotHash(read.ref) !== snapshotHash(output.artifact) || createHash("sha256").update(read.bytes).digest("hex") !== output.artifact.sha256) throw new Error("SOP_EXECUTION_CAS_BYTES_MISMATCH");
      }
      const validated = await this.deps.sop.validate(value.project_id, value.sop_run_id, { expected_revision: value.expected_revision, idempotency_key: `sop-execution-validate:${value.execution_id}`, outputs: value.outputs });
      const validatedStage = validated.stages.find(stage => stage.stage === value.stage);
      value.validation_state = { status: validatedStage?.validation?.status ?? null, sop_status: validated.status, stage_status: validatedStage?.status ?? "pending" };
      value.validation_revision = validated.revision; value.status = "validated"; value.error = null; this.save(value);
    } catch (error) {
      if (value.status !== "submission_unknown" && value.status !== "awaiting_validation") value.status = "blocked";
      value.error = error instanceof Error ? error.message : String(error);
      this.save(value);
    }
    return value;
  }
}
