import {createHash} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import {AgentSession,SopStageProducerConfig,type GraphNode,type DramaSopRun} from '@acp/contract';
import type {SopP1RecoverRequest} from '@acp/contract/sop';
import type {SopStageExecution} from './execution-bridge.ts';
import type {ArtifactReader} from './service.ts';
import type {PortMaterial,NodeOutputs} from '../execution/node-execution.ts';
import {snapshotHash} from '../execution/json-snapshot.ts';
import {canonicalizeP1Reply,P1_CANONICALIZER} from './p1-canonicalizer.ts';
import {verifyNativeOmpAuthorReceipt} from './omp-author.ts';
import {validateSopRefPrompt} from './stage-producer.ts';

export interface P1RecoveryAuthority {recoveryContext(projectId:string,jobId:string,nodeId:string):Promise<{execution:SopStageExecution;run:DramaSopRun}>}
/** Explicit original-response repair. No Agent adapter, session creation or step
 * method is reachable from this component. The original unknown row is immutable. */
export class P1TextRecoveryPreparer{
 constructor(private readonly authority:P1RecoveryAuthority,private readonly artifacts:ArtifactReader,private readonly db:DatabaseSync,private readonly beforeRecovery:(project:string)=>void){}
 async prepare(projectId:string,node:GraphNode,nodeRunId:string,inputs:Record<string,PortMaterial>,request:SopP1RecoverRequest){
  this.beforeRecovery(projectId);
  const context=await this.authority.recoveryContext(projectId,request.graph_job_id,node.id);
  if(context.execution.stage!=='P1'||context.execution.expected_revision!==request.expected_revision||node.kind!=='tool'||node.params.type_id!=='tool.sop.stage_producer'||node.params.stage!=='P1')throw new Error('P1_RECOVERY_SCOPE_INVALID');
  const config=SopStageProducerConfig.parse({stage:'P1',max_input_chars:node.params.max_input_chars,render_config:node.params.render_config,segment_ids:node.params.segment_ids,segment_frames:node.params.segment_frames,episode_duration_sec:node.params.episode_duration_sec,max_output_tokens:node.params.max_output_tokens});
  const intent=this.db.prepare('SELECT * FROM drama_sop_producer_jobs WHERE graph_job_id=?').get(request.graph_job_id);
  if(!intent||intent.project_id!==projectId||intent.execution_id!==context.execution.execution_id||intent.state!=='submission_unknown'||intent.output_json!==null||intent.session_id!==request.session_id||intent.request_sha256!==request.request_sha256)throw new Error('P1_RECOVERY_ORIGINAL_INTENT_MISMATCH');
  const saved=this.db.prepare('SELECT project_id,session_json FROM agent_sessions WHERE session_id=?').get(request.session_id);
  if(!saved||saved.project_id!==projectId)throw new Error('P1_RECOVERY_SESSION_MISSING');
  const session=AgentSession.parse(JSON.parse(String(saved.session_json)));
  const assistants=session.messages.filter(m=>m.role==='assistant'),users=session.messages.filter(m=>m.role==='user');
  if(assistants.length!==1||users.length!==1||session.project_id!==projectId)throw new Error('P1_RECOVERY_MULTITURN_OR_FOREIGN_SESSION');
  const assistant=assistants[0]!,provider=String(assistant.metadata.provider_request_id??''),native=assistant.metadata.local_omp_process_receipt as Record<string,unknown>;
  const expectedProvider=process.env.ACP_P1_RECOVERY_PROVIDER?.trim(),expectedModel=process.env.ACP_P1_RECOVERY_MODEL?.trim(),expectedApi=process.env.ACP_P1_RECOVERY_API?.trim()||'openai-completions';
  if(!expectedProvider||!expectedModel)throw new Error('P1_RECOVERY_ROUTE_NOT_CONFIGURED');
  if(!verifyNativeOmpAuthorReceipt(session,provider)||native.stdout_sha256!==request.stdout_sha256||native.provider!==expectedProvider||native.model!==expectedModel||native.api!==expectedApi)throw new Error('P1_RECOVERY_NATIVE_RESPONSE_NOT_VERIFIED');
  const sources=[];
  for(const stage of context.run.stages.slice(0,context.run.stages.findIndex(s=>s.stage==='P1'))){
   if(stage.status!=='accepted'||!stage.seal_sha256)throw new Error('P1_RECOVERY_PARENT_NOT_ACCEPTED');
   for(const output of stage.outputs){const actual=await this.artifacts.read(projectId,output.artifact);if(!actual.source_verified||actual.project_id!==projectId||snapshotHash(actual.ref)!==snapshotHash(output.artifact))throw new Error('P1_RECOVERY_PARENT_NOT_VERIFIED');sources.push({stage:stage.stage,slot:output.slot,artifact:actual.ref});}
  }
  const metadata:Record<string,unknown>={sop_execution_id:context.execution.execution_id,sop_run_id:context.run.run_id,sop_stage:'P1',graph_job_id:request.graph_job_id,node_run_id:nodeRunId,graph_revision:context.execution.profile.graph_revision,sop_execution_profile_sha256:context.execution.profile_sha256,producer_schema:'drama-sop-producer-v1',accepted_parent_refs:sources,parent_seals:context.execution.parent_seals};
  const {node_run_id:_,...requestMetadata}=metadata;
  const text=users[0]!.content,candidates=[...text.matchAll(/你是分镜规划导演。/g)].map(m=>text.slice(m.index));
  const matching=candidates.filter(prompt=>snapshotHash({prompt,metadata:requestMetadata,max_output_tokens:config.max_output_tokens,seed_sha256:inputs.source?snapshotHash(inputs.source.bytes.toString('base64')):null})===request.request_sha256);
  if(matching.length!==1)throw new Error('P1_RECOVERY_ORIGINAL_REQUEST_HASH_MISMATCH');
  const canonical=canonicalizeP1Reply(assistant.content,config);
  for(const segment of canonical.document.segments)await validateSopRefPrompt(segment.prompt,[{kind:'storyboard',logical_id:segment.id},...segment.characters.map(id=>({kind:'character',logical_id:id,state_id:segment.character_states[id]})),{kind:'scene',logical_id:segment.scene_id}],segment.speakers.map(id=>({logical_id:id})),segment.dialogue);
  const outputText=JSON.stringify(canonical.document),originalIntentSha=snapshotHash(intent),sessionSha=snapshotHash(session);
  const repairId=`sop_p1_repair_${snapshotHash({projectId,executionId:context.execution.execution_id,request})}`;
  const output:NodeOutputs={document:{bytes:Buffer.from(outputText),mime:'application/vnd.acp.sop-segments+json',metadata:{...metadata,agent_session_id:session.session_id,provider_request_id:provider,model:assistant.metadata.model,actual_adapter:'omp_native_cli',local_omp_process_receipt_sha256:snapshotHash(native),p1_canonicalizer:P1_CANONICALIZER,sop_text_repair_id:repairId}}};
  const evidence={schema:'acp-p1-text-recovery-v1',repair_id:repairId,request,execution_id:context.execution.execution_id,node_run_id:nodeRunId,original_intent_sha256:originalIntentSha,original_session_sha256:sessionSha,original_response_sha256:createHash('sha256').update(assistant.content).digest('hex'),original_native_receipt_sha256:snapshotHash(native),canonicalizer:P1_CANONICALIZER,changes:canonical.changes,normalized_sha256:createHash('sha256').update(outputText).digest('hex'),original_intent:intent,output_json:{bytes_base64:Buffer.from(outputText).toString('base64'),mime:output.document!.mime,metadata:output.document!.metadata},model_resubmitted:false};
  const fresh=async()=>{this.beforeRecovery(projectId);const current=await this.authority.recoveryContext(projectId,request.graph_job_id,node.id);if(snapshotHash(current)!==snapshotHash(context))throw new Error('P1_RECOVERY_AUTHORIZATION_CHANGED');};
  const freshSync=()=>{
   this.beforeRecovery(projectId);
   if(snapshotHash(this.db.prepare('SELECT * FROM drama_sop_producer_jobs WHERE graph_job_id=?').get(request.graph_job_id))!==originalIntentSha||snapshotHash(AgentSession.parse(JSON.parse(String(this.db.prepare('SELECT session_json FROM agent_sessions WHERE session_id=?').get(request.session_id)?.session_json))))!==sessionSha)throw new Error('P1_RECOVERY_SOURCE_CHANGED');
   const row=this.db.prepare('SELECT revision,state_json FROM drama_sop_runs WHERE project_id=? AND run_id=?').get(projectId,context.run.run_id);const run=JSON.parse(String(row?.state_json));const stage=run.stages.find((s:any)=>s.stage==='P1');
   if(row?.revision!==request.expected_revision||snapshotHash(run)!==snapshotHash(context.run)||run.current_stage!=='P1'||run.status!=='awaiting_outputs'||!stage?.started||stage.outputs.length||stage.attempt!==context.execution.attempt)throw new Error('P1_RECOVERY_RUN_CHANGED');
  };
  await fresh();return{output,evidence,context,fresh,freshSync};
 }
}
