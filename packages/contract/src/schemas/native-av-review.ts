import {z} from 'zod';
export const NATIVE_AV_CHECKS=['identity','costume','action','hands_props','continuity','framing','audio_quality','audio_content','av_sync'] as const;
// Optional time windows (seconds) the evidence refers to; the Runtime clips and sanitizes them before building a neutral recheck focus.
const checkWindow=z.object({start_sec:z.number().finite().nonnegative(),end_sec:z.number().finite().nonnegative()}).strict();
const check=z.object({result:z.enum(['pass','fail','cannot_judge']),evidence:z.string().trim().min(1),windows:z.array(checkWindow).max(32).optional()}).strict();
export const NativeAVJudgment=z.object({candidate_sha256:z.string().regex(/^[a-f0-9]{64}$/),score:z.number().min(0).max(100),verdict:z.enum(['pass','review','fail','cannot_judge']),summary:z.string().trim().min(1),
  observations:z.array(z.object({start_sec:z.number().nonnegative(),end_sec:z.number().positive(),visual:z.string().trim().min(1),audio:z.string().trim().min(1)}).strict()).min(1),
  heard_dialogue:z.array(z.string()),checks:z.object(Object.fromEntries(NATIVE_AV_CHECKS.map(k=>[k,check])) as Record<typeof NATIVE_AV_CHECKS[number],typeof check>).strict(),
  temporal_precision:z.literal('unknown_temporal_precision'),all_frames_observed:z.literal(false),
}).strict();
export type NativeAVJudgment=z.infer<typeof NativeAVJudgment>;

export const PORTRAIT_RUBRIC_VERSION='portrait-v1' as const;
export const PORTRAIT_DIMENSIONS={
  appeal:{label:'人物吸引力与甜美风格',weight:30,criterion:'按用户指定的韩系甜美审美：脸部可读性、眼神回应、笑容感染力与个体辨识度；不按肤色、族裔或性别类别打分。'},
  identity:{label:'人物身份与造型一致性',weight:20,criterion:'对照固定原选角参考检查脸、发型、衣着；合理表情变化不当作换脸。'},
  performance:{label:'动作与表情自然度',weight:20,criterion:'重心、肩颈、手与杯子接触、降杯和微笑的衔接及节奏；允许自然静止，僵硬摆拍或长时间无意图停留才扣分。'},
  cinematography:{label:'摄影、构图与氛围',weight:15,criterion:'主体突出、光影层次、背景空间、镜头与情绪是否配合；静态和运动镜头均可优秀，不因有运镜机械加分。'},
  sound:{label:'声音与声画表现',weight:10,criterion:'环境声自然、无突兀噪声，饮用和杯中冰块等可感知细节是否契合；不得把没有音乐或对白当缺点。'},
  technical:{label:'技术画质',weight:5,criterion:'实见清晰度、皮肤和发丝细节、闪烁、压缩伪影；按实际可见影响评分，不只按分辨率数字加减分。'},
} as const;
export const PORTRAIT_ANCHORS={0:'该维度失败或与目标严重冲突',1:'严重不足，主观看点被明显破坏',2:'有明确影响观感的不足，需要返修',3:'达到基本要求，但能指出具体可改善之处',4:'表现良好，只有轻微且明确的不足',5:'在该片用途和时长下表现优秀，无有意义的可见/可听不足'} as const;
const rating=z.object({rating:z.number().int().min(0).max(5).nullable(),start_sec:z.number().nonnegative(),end_sec:z.number().positive(),evidence:z.string().trim().min(1),shortfall:z.string(),improvement:z.string()}).strict();
export const PortraitRatings=z.object(Object.fromEntries(Object.keys(PORTRAIT_DIMENSIONS).map(k=>[k,rating])) as Record<keyof typeof PORTRAIT_DIMENSIONS,typeof rating>).strict();
export const NativeAVRubricJudgment=NativeAVJudgment.omit({score:true}).extend({rubric_version:z.literal(PORTRAIT_RUBRIC_VERSION),ratings:PortraitRatings}).strict();
export function scorePortraitRatings(raw:unknown,duration:number){
  const ratings=PortraitRatings.parse(raw);
  const dimensions=Object.entries(PORTRAIT_DIMENSIONS).map(([key,definition])=>{
    const r=ratings[key as keyof typeof ratings];
    if(r.start_sec>=r.end_sec||r.end_sec>duration+0.05)throw Error('PORTRAIT_RATING_TIME_INVALID');
    if(r.rating!==5&&(!r.shortfall.trim()||!r.improvement.trim()))throw Error('PORTRAIT_DEDUCTION_EVIDENCE_REQUIRED');
    const points=r.rating===null?null:definition.weight*r.rating/5;
    return {dimension:key,...definition,...r,points,deduction:points===null?null:definition.weight-points};
  });
  const score=dimensions.some(d=>d.points===null)?null:dimensions.reduce((sum,d)=>sum+d.points!,0);
  return {score,dimension_scores:dimensions,score_origin:'weighted_ratings_computed_by_runtime' as const};
}
