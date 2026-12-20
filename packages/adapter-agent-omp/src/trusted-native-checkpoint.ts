import{createHash}from'node:crypto';
type Scope={project_id:string;session_id:string;stage:'A1';closure_sha256:string};
const admissions=new WeakMap<object,Scope>(),failures=new WeakMap<object,Record<string,unknown>>();
export async function issueTrustedOmpCheckpointAdmission(scope:Scope,guard:()=>Promise<void>|void){
 if(typeof guard!=='function'||scope.stage!=='A1'||!scope.project_id||!scope.session_id||!/^[a-f0-9]{64}$/.test(scope.closure_sha256))throw Error('OMP_CHECKPOINT_TRUSTED_ADMISSION_REQUIRED');
 await guard();const proof=Object.freeze({});admissions.set(proof,Object.freeze({...scope}));return proof;
}
export function hasTrustedOmpCheckpointAdmission(proof:unknown,scope:Scope){const actual=proof&&typeof proof==='object'?admissions.get(proof):undefined;return !!actual&&Object.keys(scope).every(k=>actual[k as keyof Scope]===scope[k as keyof Scope]);}
export function assertOmpNativeMediaStage(input:{project_id:string;session_id:string;stage:string;closure_sha256:string;v3:boolean;v2:boolean;route_kind?:string;admission?:unknown}){
 if(!input.v3&&!input.v2)return;
 if(input.route_kind==='explicit_env_route'&&(['S1','F1','R1','V1','C1','E1'].includes(input.stage)||input.stage==='A1'&&input.v3&&!input.v2&&hasTrustedOmpCheckpointAdmission(input.admission,{project_id:input.project_id,session_id:input.session_id,stage:'A1',closure_sha256:input.closure_sha256})))return;
 const error=Error('OMP_NATIVE_AV_V2_TRUSTED_STAGE_REQUIRED');failures.set(error,Object.freeze({schema:'omp-preexecution-failure-v1',project_id:input.project_id,session_id:input.session_id,stage:input.stage,closure_sha256:input.closure_sha256,error_code:'OMP_NATIVE_AV_V2_TRUSTED_STAGE_REQUIRED',process_started:false,intent_created:false,boundary:'native_media_stage_admission'}));throw error;
}
export function getOmpPreExecutionFailureWitness(error:unknown){return error&&typeof error==='object'?failures.get(error):undefined;}
export const LEGACY_A1_CHECKPOINT_GUARD_SOURCE_SHA256='272238d06a44ea2755c3c617556833a5c83b40f248191c0899768aafaace91d5';
/** Static retrospective boundary only. Runtime must separately bind real DB,
 * original request/session/policy and process evidence; this is no old receipt. */
export function proveLegacyA1CheckpointGuardBoundary(bytes:Buffer){
 if(createHash('sha256').update(bytes).digest('hex')!==LEGACY_A1_CHECKPOINT_GUARD_SOURCE_SHA256)throw Error('OMP_LEGACY_CHECKPOINT_SOURCE_UNKNOWN');
 const source=bytes.toString('utf8'),guard=source.indexOf("if(imageWireEnabled&&(!['S1','F1','R1','V1','C1','E1'].includes"),intent=source.indexOf("writeFileSync(intent,JSON.stringify({...base,status:'submission_unknown'"),spawn=source.indexOf('const result=await this.execute');
 if(!(guard>=0&&intent>guard&&spawn>intent))throw Error('OMP_LEGACY_CHECKPOINT_BOUNDARY_UNKNOWN');
 return Object.freeze({schema:'omp-legacy-a1-checkpoint-static-boundary-v1',source_sha256:LEGACY_A1_CHECKPOINT_GUARD_SOURCE_SHA256,error_code:'OMP_NATIVE_AV_V2_TRUSTED_STAGE_REQUIRED',stage:'A1',native_av_protocol:'native-av-v3',guard_before_intent:true,guard_before_native_execute:true,retrospective_static_analysis:true,original_runtime_receipt:false});
}
