import {writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {ConfigureNativeReviewInput,PlatformError} from '@acp/contract';
import type {HttpCreativePlatformApi} from '@acp/sdk/client';

/** Operator CLI setup only; never copies credentials or approves media. */
export async function configureNativeReview(raw:unknown,api:HttpCreativePlatformApi){
  return api.configureNativeReview(ConfigureNativeReviewInput.parse(raw),process.env.ACP_SOP_OPERATOR_TOKEN??'');
}

/** Dual-model reports carry extra recheck phases (v3 also an align phase); only the two independent full reviews (primary, cross) are comparable. Phases are looked up by name, never by position: v4 runs both reviewers in parallel, so their order is not part of the contract. v3 (sequential, text aligner) and v4 (parallel, neutral program consensus) stay readable side by side. */
const DUAL_REPORT_MODES:Record<string,string>={'acp-native-av-review-v3':'gemini_qwen_blind_v1','acp-native-av-review-v4':'gemini_qwen_parallel_consensus_v1'};
function dualReviewPhases(report:any):any[]|null{
  if(typeof report?.schema!=='string'||!Object.hasOwn(DUAL_REPORT_MODES,report.schema)||report.dual_model?.mode!==DUAL_REPORT_MODES[report.schema]||!Array.isArray(report.phases))return null;
  // v4 verdicts come from the final consensus checks, so those must be present.
  if(report.schema==='acp-native-av-review-v4'&&(!report.dual_model.final_checks||typeof report.dual_model.final_checks!=='object'||!Array.isArray(report.dual_model.unresolved)))return null;
  const pair=['primary','cross'].map(name=>report.phases.filter((p:any)=>p?.phase===name));
  return pair.every(found=>found.length===1)?pair.map(found=>found[0]):null;
}

export async function nativeReviewReport(api:HttpCreativePlatformApi,runId:string,out?:string){
  const run=await api.getNodeRun(runId);
  const outputs=JSON.parse(run.outputs_json) as Record<string,string>;
  if(run.status!=='succeeded'||!outputs.verdict)throw new PlatformError('TASK_NOT_RUNNABLE','音画审查没有完整报告','检查原 node_run_id 与会话回执，未知任务不能重提。',409);
  const output=await api.downloadMaterial(outputs.verdict!),report=JSON.parse(Buffer.from(output.bytes).toString('utf8'));
  const phasesValid=['acp-native-av-review-v1','acp-native-av-review-v2'].includes(report.schema)?report.phases?.length===2:Boolean(dualReviewPhases(report));
  if(!phasesValid||report.execution_status!=='succeeded'||!['pass','review','fail','cannot_judge'].includes(report.verdict))throw new PlatformError('GRAPH_INVALID','输出不是完整的独立双审报告','选择 native_av Judge 节点。',422);
  if(out)writeFileSync(resolve(out),JSON.stringify(report,null,2)+'\n');
  return {node_run_id:runId,report_material_id:outputs.verdict,...report,...(out?{report_file:resolve(out)}:{})};
}

export function compareNativeReviews(baseline:any,candidate:any){
  const reviewPhases=(r:any)=>r.schema==='acp-native-av-review-v2'&&r.phases?.length===2?r.phases as any[]:dualReviewPhases(r);
  if([baseline,candidate].some(r=>r.rubric?.version!=='portrait-v1'||!reviewPhases(r)))throw Error('COMPARE_REQUIRES_CALIBRATED_REVIEWS');
  if(baseline.schema!==candidate.schema||baseline.dual_model?.mode!==candidate.dual_model?.mode)throw Error('COMPARE_CONDITIONS_MISMATCH:schema');
  const basePhases=reviewPhases(baseline)!,candPhases=reviewPhases(candidate)!;
  for(const k of ['project_id','criteria','rubric_sha256','references','subject_id','subject_version'])if(JSON.stringify(baseline[k])!==JSON.stringify(candidate[k]))throw Error('COMPARE_CONDITIONS_MISMATCH:'+k);
  const models=(phases:any[])=>phases.map(p=>p.model);
  if(JSON.stringify(models(basePhases))!==JSON.stringify(models(candPhases)))throw Error('COMPARE_REVIEW_MODELS_MISMATCH');
  if(baseline.measured.duration_seconds!==candidate.measured.duration_seconds)throw Error('COMPARE_DURATION_MISMATCH');
  const dimensions=baseline.dimension_scores.map((a:any)=>{
    const b=candidate.dimension_scores.find((x:any)=>x.dimension===a.dimension);if(!b||a.weight!==b.weight)throw Error('COMPARE_DIMENSIONS_MISMATCH');
    return {dimension:a.dimension,label:a.label,weight:a.weight,baseline_points:a.points,candidate_points:b.points,delta:a.points===null||b.points===null?null:b.points-a.points,baseline_ratings:a.ratings,candidate_ratings:b.ratings,reviewer_disagreement:a.disagreement||b.disagreement,
      baseline_evidence:basePhases.map((p:any)=>({phase:p.phase,...p.judgment.ratings[a.dimension]})),candidate_evidence:candPhases.map((p:any)=>({phase:p.phase,...p.judgment.ratings[a.dimension]}))};
  });
  return {schema:'acp-native-av-comparison-v1',rubric:baseline.rubric,baseline:{node_run_id:baseline.node_run_id,material_id:baseline.candidate_material_id,sha256:baseline.candidate_sha256,score:baseline.score,range:baseline.score_range,verdict:baseline.verdict},candidate:{node_run_id:candidate.node_run_id,material_id:candidate.candidate_material_id,sha256:candidate.candidate_sha256,score:candidate.score,range:candidate.score_range,verdict:candidate.verdict},delta:baseline.score===null||candidate.score===null?null:Math.round((candidate.score-baseline.score)*10)/10,dimensions,comparison_scope:'same rubric, criteria, identity references, review model and duration; independent model ratings are not objective beauty measurements',human_approved:false};
}
