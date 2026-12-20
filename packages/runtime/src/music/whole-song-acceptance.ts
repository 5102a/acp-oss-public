// Delivery policy is separate from dimension scores: a local 2 stays a 2.
// Under dual_model_consensus_v1 the agent cells are the CONSENSUS cells (common + rechecked items, the Brief pair's brief-only dimension),
// not the raw reviews: a one-sided 1 both rechecks withdrew is a 3 here, a disputed cell has no score (pending, for the user), a common 1 blocks.
// The consensus line checks count too: a common / consensus major_issue line is a major finding (needs_revision), a minor_issue line a residual,
// and a disputed line keeps the acceptance pending for the user like a disputed cell.
export function deriveWholeSongAcceptance(track:any,policy?:string){
 if(policy!=='whole_song_first_v1')return undefined;
 if(track.agent.required===false)return {policy,state:track.rule.state==='failed'?'needs_revision':track.rule.state==='pending'?'pending_evidence':track.rule.state==='needs_revision'?'needs_technical_resolution':'awaiting_human',overall_observations:[],major_findings:track.rule.dimensions.filter((c:any)=>c.score===1),minor_residuals:[],model_review_required:false,optional_model_observations:track.agent.reviews,reason:'模型听审为可选项；保留实际测量与已有模型意见，最终决定由真实用户试听后给出。',human_acceptance_claimed:false,platform_finalization:false};
 const rules=track.rule.dimensions.filter((c:any)=>c.state!=='not_applicable');
 const consensus=track.agent.consensus?.cells;
 const reviews=consensus?[{review_id:'dual-model-consensus',mode:'consensus',dimensions:Object.entries(consensus.dimensions).map(([dimension_id,c])=>({dimension_id,...c as object})),dimension_checks:consensus.dimension_checks??{}}]:track.agent.reviews;
 const cells=reviews.flatMap((r:any)=>r.dimensions.map((c:any)=>({...c,review_id:r.review_id})));
 const detailed=reviews.flatMap((r:any)=>Object.entries(r.dimension_checks??{}).map(([dimension_id,c])=>({dimension_id,...c as object,review_id:r.review_id})));
 const lines=consensus?(Array.isArray(consensus.line_checks)?consensus.line_checks:[]).map((c:any)=>({dimension_id:`line_checks/${c.line}`,...c,review_id:'dual-model-consensus'})):[];
 const major=[...rules.filter((c:any)=>c.score===1).map((c:any)=>({...c,layer:'rule'})),...cells.filter((c:any)=>c.score===1).map((c:any)=>({...c,layer:'agent'})),...detailed.filter((c:any)=>c.state==='major_issue').map((c:any)=>({...c,layer:'agent_detail'})),
  ...lines.filter((c:any)=>c.verdict==='major_issue'&&c.consensus_status!=='disputed').map((c:any)=>({...c,layer:'agent_line'}))];
 const residuals=[...cells.filter((c:any)=>c.score===2),...detailed.filter((c:any)=>c.state==='local_issue'),...lines.filter((c:any)=>c.verdict==='minor_issue'&&c.consensus_status!=='disputed')];
 const overall=reviews.map((r:any)=>({review_id:r.review_id,mode:r.mode,...r.dimensions.find((c:any)=>c.dimension_id==='whole_song_listening')}));
 const missing=track.agent.missing_protocol.length>0||!reviews.length||cells.some((c:any)=>c.state!=='not_applicable'&&c.score==null)||rules.some((c:any)=>c.score==null)||lines.some((c:any)=>c.consensus_status==='disputed');
 const technicalOpen=rules.some((c:any)=>c.score===2);
 const wholePass=overall.length>0&&overall.every((c:any)=>c.score===3);
 const state=major.length?'needs_revision':missing?'pending_evidence':technicalOpen?'needs_technical_resolution':!wholePass?'needs_revision':residuals.length?'accepted_with_minor_residuals':'accepted';
 const out={policy,state,overall_observations:overall,major_findings:major,minor_residuals:residuals,reason:major.length?'存在1分重大缺陷，整曲高分不能覆盖。':missing?'完整独立听审或必需证据不足。':technicalOpen?'规则层局部异常需核验或修正，不由听感高分直接豁免。':!wholePass?'整曲听感未达到3分；不能由局部高分抵消。':residuals.length?'完整独立听审支持整曲听感3分；局部2分原样保留，按已授权口径不阻止交付。':'规则核验与完整整曲听感均满足要求。',human_acceptance_claimed:false,platform_finalization:false};
 if(!consensus)return out;
 const disputed=[...cells,...detailed,...lines].filter((c:any)=>c.consensus_status==='disputed').map((c:any)=>({dimension_id:c.dimension_id,gemini_tier:c.gemini_tier,qwen_tier:c.qwen_tier,gemini_recheck_tier:c.gemini_recheck_tier??null,qwen_recheck_tier:c.qwen_recheck_tier??null,dispute_reason:c.dispute_reason??null}));
 const disputedOnly=state==='pending_evidence'&&track.agent.missing_protocol.length===0&&disputed.length>0&&!rules.some((c:any)=>c.score==null);
 return {...out,basis:'dual_model_consensus_v1',disputed,...(disputedOnly?{reason:'两模型未达成共识，待用户听审判断；共识项之外不作最终结论。',needs_human:true}:{})};
}
