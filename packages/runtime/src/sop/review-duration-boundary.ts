import {evaluationHash} from '../evaluation/gate.ts';
import type {VideoRequirement} from './video-audit.ts';
/** CPU diagnostic only. Native/source verification and independent owned E1
 * target verification remain mandatory in the caller; this never grants pass. */
export function proveLegacyOneFrameBoundary(requirements:VideoRequirement[],raw:{video_checks?:unknown}) {
 const entries=raw.video_checks;if(!Array.isArray(entries))throw Error('SOP_REVIEW_DURATION_BOUNDARY_NOT_EXCLUSIVE');
 const failures=requirements.flatMap(req=>{const e=entries.find((x:any)=>x.material_id===req.material_id&&x.source_sha256===req.source_sha256&&x.segment_id===req.segment_id),p=req.observation_proof,t=1/req.source_fps;
  if(!p||!e||!Number.isFinite(req.duration_sec)||!Number.isFinite(p.duration_sec)||!Number.isFinite(e.duration_sec)||!Number.isFinite(t)||t<=0)throw Error('SOP_REVIEW_DURATION_BOUNDARY_NOT_EXCLUSIVE');
  if(Math.abs(e.duration_sec-p.duration_sec)>t)throw Error('SOP_REVIEW_DURATION_BOUNDARY_NOT_EXCLUSIVE');
  const difference=Math.abs(p.duration_sec-req.duration_sec);return difference>t?[{req,proof:p,difference,tolerance:t,slack:2*Number.EPSILON*Math.max(1,Math.abs(p.duration_sec),Math.abs(req.duration_sec))}]:[];
 });
 if(failures.length!==1||failures[0]!.req.segment_id!=='episode'||failures[0]!.difference>failures[0]!.tolerance+failures[0]!.slack)throw Error('SOP_REVIEW_DURATION_BOUNDARY_NOT_EXCLUSIVE');
 const f=failures[0]!;return{schema:'sop-review-duration-boundary-proof-v1',material_id:f.req.material_id,source_sha256:f.req.source_sha256,expected_duration_sec:f.req.duration_sec,actual_duration_sec:f.proof.duration_sec,source_fps:f.req.source_fps,actual_frames:f.proof.frames,legacy_tolerance_sec:f.tolerance,actual_difference_sec:f.difference,roundoff_slack_sec:f.slack,legacy_comparison_failed:true};
}
/** Exact historical adapter assignments only; not a generic missing-key hash.
 * The caller still verifies the complete closed native receipt independently. */
export function recordedNativeReceiptHashMatches(raw:unknown,expected:string):boolean {
 if(!raw||typeof raw!=='object'||Array.isArray(raw)||!/^[a-f0-9]{64}$/.test(expected))return false;
 if(evaluationHash(raw)===expected)return true;const r=raw as Record<string,unknown>;
 return r.schema==='local-omp-process-receipt-v1'&&r.status==='verified'&&r.exit_code===0&&r.native_av_protocol==='native-av-v3'&&Boolean(r.native_media_transport)&&Boolean(r.native_media_wire_receipt)&&!Object.hasOwn(r,'native_audio_transport')&&!Object.hasOwn(r,'native_audio_wire_receipt')&&evaluationHash({...r,native_audio_transport:undefined,native_audio_wire_receipt:undefined})===expected;
}