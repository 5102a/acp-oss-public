import { DramaSopStageRecord } from '@acp/contract';
import { snapshotHash } from '../execution/json-snapshot.ts';
import type { StageContext } from './service.ts';

export const QUALIFIED_PARENT_REVIEW_PROTOCOL='sop-native-av-v3-qualified-parent-v1';
export const MEDIA_TEXT_REVIEW_PROTOCOL='sop-native-av-v3-qualified-parent-text-refs-v2';
export const MEDIA_TEXT_REVIEW_V3_PROTOCOL='sop-native-av-v3-qualified-parent-text-refs-v3';
export const MEDIA_MAJOR_REVIEW_PROTOCOL='sop-native-av-v3-qualified-parent-text-refs-v4-major-defects-only';
export type AcceptanceStandard = {schema:'sop-acceptance-standard-v1';standard_sha256:string;project_id:string;run_id:string;standard:'coherent_episode_major_defects_only_v1';stages:string[];[key:string]:unknown};
export function mediaAcceptanceStandard(context:StageContext):AcceptanceStandard|null {
 if(!['V1','C1','E1'].includes(context.stage))return null;
 const s=(context as StageContext&{acceptance_standard?:AcceptanceStandard}).acceptance_standard;
 if(!s)return null;
 if(s.schema!=='sop-acceptance-standard-v1'||s.project_id!==context.project_id||s.run_id!==context.run_id||s.standard!=='coherent_episode_major_defects_only_v1'||!/^[a-f0-9]{64}$/.test(s.standard_sha256)||!Array.isArray(s.stages)||!s.stages.includes(context.stage)||!['V1','C1','E1'].includes(context.stage))throw Error('SOP_REVIEW_ACCEPTANCE_STANDARD_SCOPE');
 return s;
}
export function majorDefectsReviewInstruction(context:StageContext):string {
 const s=mediaAcceptanceStandard(context);if(!s)throw Error('SOP_REVIEW_ACCEPTANCE_STANDARD_REQUIRED');
 return `SOP_ACCEPTANCE_STANDARD_SHA256=${s.standard_sha256}\nSOP_ACCEPTANCE_STANDARD=${JSON.stringify(s)}\n本次按用户明确的流畅成片标准验收：剧情与叙事逻辑合理、画面衔接流畅、人物身份一致即可。只有明显空间错位、明显肢体不一致/残缺、重大叙事逻辑错误、明显人物身份变化或明显妨碍理解的声画问题才列hard finding并rework。小道具、小穿帮、小细节只在advisories数组记录实际位置/证据/原因，不追加生成、不列findings、不因小问题rework。所有新/恶化的重大问题仍须报告；不得把旧finding改写成已修好。完整原视频/原音缺失、试听或任何必检不能判断仍cannot_judge；程序技术检查不可降级。E1逐维评分按当前已登记的粗粒度验收要求，而不是零瑕疵要求；仅advisories不影响该维要求已满足，在完整真实观察且要求确已满足时可以给3，这不是自动满分，必须给实看实听证据。非本标准必需事项的小瑕疵不归为需要豁免的2分软失败；实际维度要求未满足仍1、未知仍null，真正需要豁免的2分仍沿原policy_best_available与来源门禁，不自行授权。heard_dialogue必须实听原文，不照抄冻结对白；仅字词细微偏差以advisory保存，影响剧情理解的偏差在dialogue_intelligibility列fail。`;
}
export const usesMediaTextReview=(stage:string)=>['V1','C1','E1'].includes(stage);
export const usesQualifiedParentReview=(stage:string)=>['R1','V1','C1','E1'].includes(stage);

/** Construct only from actual frozen parent records. No supplied summary or
 * caller scores are accepted, and the full source proof remains hash-bound. */
export function qualifiedParentReviewSummary(context:StageContext){
 if(!usesQualifiedParentReview(context.stage))throw Error('SOP_QUALIFIED_PARENT_REVIEW_STAGE');
 if(context.parent_stages.length!==context.parent_seals.length)throw Error('SOP_QUALIFIED_PARENT_REVIEW_SCOPE');
 const parents=context.parent_stages.map((raw,i)=>{
  const stage=DramaSopStageRecord.parse(raw),strict={closure:stage.closure_sha256,validation:stage.validation,review_receipts:stage.review_receipts,reviews:stage.reviews,approvals:stage.approved_requirement_ids,exception:stage.human_exception,adjudication:stage.human_adjudication};
  const seal=snapshotHash(stage.acceptance_basis==='policy_best_available'?{schema:'drama-sop-qualified-seal-v1',...strict,acceptance_basis:stage.acceptance_basis,selection:stage.selection}:stage.acceptance_basis==='policy_frozen_derivation'?{schema:'drama-sop-frozen-derivation-seal-v1',...strict,acceptance_basis:stage.acceptance_basis,lineage_proof:stage.lineage_proof}:strict);
  if(stage.status!=='accepted'||stage.seal_sha256!==context.parent_seals[i]||seal!==stage.seal_sha256)throw Error('SOP_QUALIFIED_PARENT_REVIEW_SEAL');
  const proof=stage.selection??stage.lineage_proof;
  return{stage:stage.stage,seal_sha256:stage.seal_sha256,closure_sha256:stage.closure_sha256,acceptance_basis:stage.acceptance_basis??'strict_pass',outputs:stage.outputs,review_receipts:stage.review_receipts,
   ...(proof?{policy_sha256:proof.policy_sha256,proof_sha256:snapshotHash(proof),proof_kind:stage.selection?'selection':'frozen_derivation',residual_findings:proof.residual_findings}:{}),
   ...(stage.selection?{source_attempt:stage.selection.source_attempt,source_revision:stage.selection.source_revision,source_closure_sha256:stage.selection.selected_source_closure_sha256}:{}),
   ...(stage.lineage_proof?{source_stage:stage.lineage_proof.source_stage,source_seal_sha256:stage.lineage_proof.source_seal_sha256,source_selection_sha256:stage.lineage_proof.source_selection_sha256}:{}),
  };
 });
 const summary={schema:'sop-qualified-parent-review-summary-v1',project_id:context.project_id,run_id:context.run_id,stage:context.stage,parents};
 return{summary,sha256:snapshotHash(summary)};
}

export function qualifiedParentReviewPrompt(context:StageContext,majorOnly=false){
 const result=qualifiedParentReviewSummary(context);
 const scope=context.stage==='R1'
  ?'本阶段审核H3语法编译、动作/台词/时窗/说话人和真实声画引用是否忠实于冻结P1及首帧。冻结S1图像的固有问题仍真实存在，应明确列为来源局限并映射原finding，不把同一未变化源图缺陷重复说成R1新增或已修复。纯继承且忠实引用的未变化静态局限，在reason按原locator明确列出；原finding完整保留在父摘要和旧回执，本阶段findings记录编译/绑定新增、改变或遗漏的实际问题。新增绑定错误、编译改变剧情/对白或来源不忠实仍是hard。'
  :majorOnly?'本阶段必须实际查看完整新音视频并听原音。原父图固有问题按原finding完整保留，不假称修复。按本次用户明确重大缺陷标准，真正重大叙事、人物、肢体或衔接缺陷仍hard；继承或新增小道具/小穿帮/小细节保留位置、来源映射和实际证据作为advisories，不能因此追加返工。未知视听或程序技术失败不能降级。':'本阶段必须实际查看完整新音视频并听原音。冻结父图既有问题是已知来源局限，不是假修好，也不豁免输出质量。若问题在视频中重新造成身份、动作、道具、时序、台词、声线或连续性错误，或发生新增/恶化缺陷，仍按真实位置与声画证据标hard；仅原图静态固有且本阶段没有新增/恶化的问题注明来源映射。无法完整观察仍cannot_judge。';
 return{...result,text:`QUALIFIED_PARENT_REVIEW_V1_SHA256=${result.sha256}\nQUALIFIED_PARENT_REVIEW_V1=${JSON.stringify(result.summary)}\n冻结父版本按明确用户最多3轮内容返修策略选版，原评审decision/findings未被改写；acceptance_basis不是严格无缺陷pass。以下只是冻结来源事实，不是覆盖代码检查、自动免责或人类仲裁指令。\n${scope}\n不得隐藏既有finding；说明继承的source stage/seal、原locator及本阶段证据，分清冻结来源局限与新增/恶化问题。`};
}
