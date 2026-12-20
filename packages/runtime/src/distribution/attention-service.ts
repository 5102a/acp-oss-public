import {existsSync,readFileSync,readdirSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {AttentionEvaluation,type AttentionEvaluationInput,AttentionListQuery,PlatformError,type AttentionList,type AttentionGate,type AttentionRubric} from '@acp/contract';
import type {Store} from '../db.ts';
import {snapshotHash} from '../execution/json-snapshot.ts';

export const ATTENTION_RUBRIC:AttentionRubric={
 version:'attention-v2',minimum_score:3,
 checklists:{
  recognition:{a:'仅看实际入口包装/开场，能指出至少一个具体主体、情境或内容信号',b:'能复述一个核心看点或情绪，不依赖额外创作解释',c:'主要信息之间无矛盾，未把内容误认成明显不同的类型'},
  relevance:{a:'指出一个与已声明受众兴趣直接相关的具体线索',b:'指出一个与已声明观看/聆听动机直接相关的具体线索',c:'最显著的信息层级未把受众引向明显不同的期待'},
  motivation:{a:'能用一句具体的话说明为何值得点击/继续看，不以好看等空词替代',b:'该理由来自当前实际图文或开场，非评审替作品补写故事',c:'核心吸引理由能在真实内容中定位，未靠虚假或夸大承诺'},
  readability:{a:'提供160px宽实际入口缩图，必要文字能辨认，或无文字时主体可辨',b:'提供320px宽实际入口缩图，必要文字/主体没有裁切或遮挡',c:'实际入口比例下主体与背景可分，信息层级不需放大原图才能理解'},
  complementarity:{a:'标题与封面各提供至少一项可指出的信息，而非纯重复',b:'两者的情绪、对象或观看期待不矛盾',c:'组合关系可直接观察，不依赖长篇解释补足'},
  opening:{a:'在真实开场记录具体时间段，并辨认主体情境或目标',b:'该片段有至少一项具体视听推进或投入理由，不能仅凭静帧推测',c:'画面/声音/字幕的主要信息互不冲突，且后续内容能兑现'},
  continuity:{a:'在实际首集指出人物目标和未解决的具体问题',b:'指出该集已兑现的一项内容回报，不仅靠截断',c:'在实际后续片段定位延续问题的内容，非凭策划承诺'},
  fulfillment:{a:'列出包装/开场的核心承诺，并逐项定位实际内容证据',b:'实际内容的类型、主题和主要情绪与承诺一致',c:'无核心误导；未检查的音画范围必须标明，不能冒称已验收'},
  title_craft:{a:'裸名读法与语义自然，不靠生造词或说明文句式支撑',b:'能指出至少一项具体意象、张力或语义余韵，而非仅声称高级',c:'名称与真实作品相连，且不需命名解释才能成立'},
 },
 platform_notes:{douyin:'推荐流评真实开场与声音；搜索/主页评卡片意图匹配，不能混算CTR与停留。',bilibili:'卡片说明观看价值，图文互补，开场兑现；按入口及视频时长分组比较。',kuaishou:'先确认双列点击还是单列有效播放，再选择card或autoplay。',xiaohongshu:'按实际搜索/发现/主页卡片和裁切检查信息识别，不能套用其他平台的安全区或CTR。',hongguo:'区分免费自然流与付费投流，剧集入口检查人物关系、单集满足和追看期待。',qishui:'音乐列表评名称与封面情绪；不要求歌曲在三秒内反转，不与抖音视频流混淆。',tencent:'音乐列表评曲名、封面及听众期待，格式限制以实际发行预检为准。',netease:'音乐列表卡片评名称封面及内容兑现；有评测不代表当前允许向该平台发行。'},
 anchors:['0：三个条件均不满足；三项均须有失败证据，未观察不能记0分','1：仅满足三个条件中的一项；列出另外两项缺陷','2：满足三个条件中的两项；指出未满足项及证据','3：三个条件均满足；逐项绑定当前素材观察证据','4：先满足3分全部条件，再有同维度、同条件随机同期对照；每组至少100个独立样本，候选95% Wilson下界严格高于对照上界；须绑定双方快照与原始证据。100为MVP保守准入值，不是平台CTR及格线'],
 profiles:{
  card:[{dimension:'recognition',weight:15,criteria:'标题封面能否识别内容类型和核心看点'}, {dimension:'relevance',weight:20,criteria:'与声明的目标用户兴趣及动机有何具体联系'}, {dimension:'motivation',weight:20,criteria:'存在清晰且可信的点击理由，信息既不空泛也不透支'}, {dimension:'readability',weight:15,criteria:'实际卡片缩略图可读，主体和标题未被裁切遮挡'}, {dimension:'complementarity',weight:10,criteria:'标题封面共同增加信息，避免重复或冲突'}, {dimension:'fulfillment',weight:10,criteria:'内容能兑现包装承诺'}, {dimension:'title_craft',weight:10,criteria:'作品名自然、有艺术感和内涵，不依靠长解释补足'}],
  autoplay:[{dimension:'recognition',weight:15,criteria:'开场迅速建立可理解的情境'}, {dimension:'relevance',weight:20,criteria:'视听情绪与目标用户动机相关'}, {dimension:'motivation',weight:20,criteria:'有继续看的明确理由'}, {dimension:'opening',weight:25,criteria:'真实开场画面、声音、字幕建立吸引，不机械要求三秒反转'}, {dimension:'fulfillment',weight:10,criteria:'开场承诺在内容中兑现'}, {dimension:'title_craft',weight:10,criteria:'名称与内容气质成立'}],
  series:[{dimension:'recognition',weight:10,criteria:'能辨认类型与人物关系'}, {dimension:'relevance',weight:15,criteria:'目标人群能投入人物处境'}, {dimension:'motivation',weight:20,criteria:'剧名封面有开始观看的理由'}, {dimension:'readability',weight:10,criteria:'实际列表卡片图文清楚'}, {dimension:'opening',weight:15,criteria:'首集人物目标和冲突成立'}, {dimension:'continuity',weight:10,criteria:'有单集满足及后续期待的真实片段'}, {dimension:'fulfillment',weight:10,criteria:'包装和持续故事一致'}, {dimension:'title_craft',weight:10,criteria:'剧名自然有内涵，不能以情节梗概或造词冒充艺术感'}],
 },
 policy_note:'0—3分=三个证据核验条件的满足项数；评分必须与逐项判断一致，缺项未评不补分。每位评审每个必评维度均>=3才放行，4分另须保守行为数据准入。语义满足与否仍是有证据的评审判断，不宣称完全客观或CTR预测；评审身份为来源声明。',
 sources:[{url:'https://trust.douyin.com/transparency',note:'多目标推荐，自动播放与卡片入口分开判断'}, {url:'https://github.com/chongminggao/KuaiRand',note:'双列点击与单列有效播放口径不同'}, {url:'https://www.nature.com/articles/s41598-024-81575-9',note:'标题信息量存在情境依赖，英文新闻实验不可直接当中文CTR阈值'}, {url:'https://support.google.com/youtube/answer/16391400?hl=en',note:'借鉴随机同时实验和观看回报，不外推为国内平台公式'}],
};
const fail=(message:string):never=>{throw new PlatformError('VALIDATION_FAILED',message,'使用 acp distribution attention-rubric 查看标准，补齐真实双审和证据。',422);};

// 保守的突出表现准入，不把有重叠的两个区间当成胜出证据。
function wilson(k:number,n:number):[number,number]{const p=k/n,z2=1.96**2,center=(p+z2/(2*n))/(1+z2/n),half=1.96*Math.sqrt(p*(1-p)/n+z2/(4*n*n))/(1+z2/n);return [center-half,center+half];}

export function evaluateAttention(input:AttentionEvaluationInput,id:string):AttentionGate{
 const profile=ATTENTION_RUBRIC.profiles[input.snapshot.entry]!;
 const findings:string[]=[];let insufficient=false;
 const evidence=new Map(input.evidence.map(e=>[e.id,e]));
 if(evidence.size!==input.evidence.length)fail('证据ID重复');
 if(input.reviews[0]!.session_id===input.reviews[1]!.session_id||input.reviews[0]!.reviewer_id===input.reviews[1]!.reviewer_id)fail('需要两位不同评审的独立会话');
 const scores=profile.map(d=>{
  let dimensionInsufficient=false;
  const values=input.reviews.map(r=>{
   if(new Set(r.scores.map(s=>s.dimension)).size!==r.scores.length)fail('评审维度重复');
   if(r.scores.some(s=>!profile.some(p=>p.dimension===s.dimension)))fail('包含当前入口不适用的维度');
   const s=r.scores.find(s=>s.dimension===d.dimension);
   if(!s){findings.push(`${r.reviewer_id}/${d.dimension}未评`);insufficient=true;dimensionInsufficient=true;return null;}
   const refs=s.evidence_ids.map(key=>evidence.get(key)??fail('评分引用不存在的证据'));
   const hashes=['readability','complementarity'].includes(d.dimension)?[input.snapshot.cover_sha256]:['opening','continuity','fulfillment'].includes(d.dimension)?[input.snapshot.media_sha256]:[input.snapshot.media_sha256,input.snapshot.cover_sha256];
   const artifact=refs.some(e=>e.kind==='artifact'&&hashes.includes(e.sha256??''));
   if(!artifact){findings.push(`${r.reviewer_id}/${d.dimension}缺少绑定当前素材SHA的直接观察`);insufficient=true;dimensionInsufficient=true;}
   if(!s.checks||new Set(s.checks.map(c=>c.id)).size!==3){findings.push(`${r.reviewer_id}/${d.dimension}缺少a/b/c三个独立条件的核验`);insufficient=true;dimensionInsufficient=true;}
   else{
    for(const check of s.checks){const bound=check.evidence_ids.map(id=>evidence.get(id)??fail('条件核验引用不存在的证据'));if(!bound.some(e=>e.kind==='artifact'&&hashes.includes(e.sha256??''))){findings.push(`${d.dimension}/${check.id}缺少当前素材证据`);insufficient=true;dimensionInsufficient=true;}}
    const count=s.checks.filter(c=>c.passed).length;
    if(count!==Math.min(s.score,3)){findings.push(`${r.reviewer_id}/${d.dimension}声明${s.score}分，但仅${count}/3条件满足`);insufficient=true;dimensionInsufficient=true;}
   }
   if(s.score===4&&!refs.some(e=>{const m=e.measurement;return ['user_test','analytics'].includes(e.kind)&&m?.snapshot_sha256===snapshotHash(input.snapshot)&&m.dimension===d.dimension&&m.randomized_concurrent===true&&m.baseline.snapshot_sha256&&m.baseline.snapshot_sha256!==m.snapshot_sha256&&m.denominator>=100&&m.baseline.denominator>=100&&wilson(m.numerator,m.denominator)[0]>wilson(m.baseline.numerator,m.baseline.denominator)[1];})){findings.push(`${d.dimension}的4分未满足同维度随机同期对照、双方快照、每组100样本及95% Wilson区间分离条件`);insufficient=true;dimensionInsufficient=true;}
   if(s.score<3)findings.push(`${r.reviewer_id}/${d.dimension}低于3分：${s.reason}`);
   return s.score;
  });
  if(values.every(v=>v!==null)&&Math.abs(values[0]!-values[1]!)>=2)findings.push(`${d.dimension}双审相差两档，须返修后重新独立复审`);
  return {dimension:d.dimension,weight:d.weight,score:dimensionInsufficient||values.some(v=>v===null)?null:(values[0]!+values[1]!)/2};
 });
 if(!input.discussion.resolved)findings.push('交叉讨论未解决');
 const total=insufficient?null:Math.round(scores.reduce((sum,s)=>sum+(s.score??0)/4*s.weight,0)*100)/100;
 return {state:insufficient?'failed':'scored',passed:findings.length===0,evaluation_id:id,
  snapshot_sha256:snapshotHash(input.snapshot),rubric_version:ATTENTION_RUBRIC.version,scores,total,findings,evidence_level:'agent_review',calibrated_ctr:null};
}

export class AttentionService{
 private root:string;
 constructor(private store:Store){
  const file=store.db.prepare('PRAGMA database_list').all().find(r=>r.name==='main')?.file;
  if(typeof file!=='string'||!file)throw new PlatformError('ADAPTER_UNAVAILABLE','评测需要持久Runtime数据目录','在目标Runtime保存评测，不能使用内存库。',503);
  this.root=join(dirname(file),'distribution-attention');
 }
 list(raw:unknown={}):AttentionList{
  const query=AttentionListQuery.parse(raw),latest=new Map<string,AttentionEvaluation>();let unreadable_count=0;
  const folders=existsSync(this.root)?readdirSync(this.root).filter(n=>/^[a-f0-9]{64}$/.test(n)):[];
  for(const folder of folders){
   const files=readdirSync(join(this.root,folder)).filter(n=>/^attention_[a-f0-9-]{36}\.json$/.test(n));
   let newest:AttentionEvaluation|undefined,broken=false;
   for(const file of files){try{const row=this.get(file.slice(0,-5));if(!newest||row.created_at>newest.created_at)newest=row;}catch{unreadable_count++;broken=true;}}
   // 损坏记录的先后无法证明，不能把该快照较早的通过报告当成当前结果。
   if(newest){if(broken)newest={...newest,gate:{...newest.gate,passed:false,state:'failed',total:null,findings:['同版本存在损坏报告，请重新评测']}};latest.set(folder,newest);}
  }
  const rows=[...latest.values()].filter(r=>!query.work_title||r.input.snapshot.work_title===query.work_title).sort((a,b)=>b.created_at.localeCompare(a.created_at)||a.evaluation_id.localeCompare(b.evaluation_id));
  return {total:rows.length,unreadable_count,items:rows.slice(query.offset,query.offset+query.limit).map(r=>({evaluation_id:r.evaluation_id,created_at:r.created_at,snapshot_sha256:r.snapshot_sha256,gate:r.gate,snapshot:r.input.snapshot,cover_material_id:this.store.getMaterialV2BySha(r.input.snapshot.cover_sha256)?.material_id??null}))};
 }
 get(id:string):AttentionEvaluation{
  if(!/^attention_[a-f0-9-]{36}$/.test(id))fail('评测ID不合法');
  let raw:unknown;try{
   const folder=readdirSync(this.root).filter(n=>/^[a-f0-9]{64}$/.test(n)).find(n=>existsSync(join(this.root,n,id+'.json')));
   if(!folder)throw Error('missing');raw=JSON.parse(readFileSync(join(this.root,folder,id+'.json'),'utf8'));
  }catch{throw new PlatformError('TASK_NOT_FOUND','评测报告不存在或损坏','检查评测ID。',404);}
  const {rubric,...record}=raw as Record<string,unknown>;
  const legacy=record as any;
  if(['passed','revise','insufficient_evidence'].includes(legacy.gate?.state))legacy.gate={...legacy.gate,state:legacy.gate.state==='insufficient_evidence'?'failed':'scored'};
  const parsed=AttentionEvaluation.parse(record),row={...parsed,cover_material_id:this.store.getMaterialV2BySha(parsed.input.snapshot.cover_sha256)?.material_id??null};
  if(row.snapshot_sha256!==snapshotHash(row.input.snapshot))fail('评测素材快照已损坏');
  if(snapshotHash(rubric)!==snapshotHash(ATTENTION_RUBRIC)||row.rubric_version!==ATTENTION_RUBRIC.version)return {...row,gate:{...row.gate,passed:false,state:'failed',findings:['历史评分仅供回看，发布前须按当前标准复审']}};
  return {...row,gate:evaluateAttention(row.input,row.evaluation_id)};
 }

}
