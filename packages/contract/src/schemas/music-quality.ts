import { z } from 'zod';

// v7 (user 2026-10-18): model listening judges the whole-song feel, rhythm and melody only, never lyrics. The only post-render
// lyric check is the separate pronunciation-match rule (sung pronunciation vs lyrics >= 90%), outside this rubric. Plans and
// reviews frozen under v2-v6 keep their own version and are read and validated exactly as before.
export const MUSIC_RUBRIC_VERSION = 'music-quality-rubric-v7' as const;
export const MUSIC_V6_RUBRIC_VERSION = 'music-quality-rubric-v6' as const;
export const MUSIC_V5_RUBRIC_VERSION = 'music-quality-rubric-v5' as const;
export const MUSIC_V4_RUBRIC_VERSION = 'music-quality-rubric-v4' as const;
export const MUSIC_PREVIOUS_RUBRIC_VERSION = 'music-quality-rubric-v3' as const;
export const MUSIC_LEGACY_RUBRIC_VERSION = 'music-quality-rubric-v2' as const;
export const MUSIC_SCORE_MEANING = {1:'必需项失败：存在影响交付或音乐表达的明确缺陷，需要返修。',2:'局部待改：主体可用，存在明确且可定位的软缺陷，需要修正或人工明确接受。',3:'满足要求：所需观察覆盖完整，有正向证据，无该维度待解决缺陷。'} as const;
export const MUSIC_CRITERIA_V2 = {
  source_integrity:{layer:'rule',name:'来源与版本完整性',one:'音频未登记/不属于该版本，或必需工件哈希、归属、字节校验失败。',two:'不设2分；身份与完整性不能降为软缺陷。',three:'当前音频在冻结版本中，素材登记和全部列出的版本工件字节核验通过。'},
  decode_format:{layer:'rule',name:'解码与交付规格',one:'解码失败、全静音、非有限采样或缺必要声道，无法形成有效音频。',two:'可解码，但采样率/声道/位深不符合冻结交付配置，需转码后重检。',three:'完整解码、非零音频、无异常数值，采样率/声道/位深满足冻结配置。'},
  loudness_peak:{layer:'rule',name:'响度与峰值',one:'测得真峰超过0 dBTP或存在非有限测量，交付有越界风险。',two:'真峰不超过0 dBTP，但超过配置上限，或整体LUFS超出目标容差，需后期修正。',three:'测量有效，整体LUFS处于目标容差内且真峰不超过配置上限。'},
  signal_risks:{layer:'rule',name:'信号风险筛查',one:'确认非有限采样、全静音或规定的必需声道为空。',two:'检测到近满幅、明显DC、内部静音或活跃尾端，需要真实听审排除问题。',three:'本轮配置的信号筛查未触发；只代表检测范围内无提示，不代表听感无瑕疵。'},
  lyrics_fidelity:{layer:'rule',name:'歌词一致性证据',one:'当前音频绑定的正式歌词报告为failed，存在已记录未解决差异。',two:'不设2分；识别不确定或报告未绑定当前音频时不给分。',three:'正式歌词报告明确pass，绑定当前版本和音频SHA，观察证据字节核验完整。'},
  derivation:{layer:'rule',name:'派生音频保留约束',one:'要求保持原音时间轴而采样时长发生改变，或派生来源错误。',two:'恒定增益处理约束下残差超过配置阈值，需查明新增处理。',three:'父子时长保留，全PCM恒定增益拟合残差在阈值内；不据此推断审美提升。'},
  melody:{layer:'agent',name:'旋律与和声',one:'关键乐句出现非意图性的旋律断裂或和声冲突，明显破坏表达。',two:'旋律基本成立，但有可定位的单调、衔接僵硬或和声支撑不足。',three:'完整乐句连贯，旋律与和声相容，重复和变化服务冻结曲风；指出具体乐句依据。'},
  rhythm:{layer:'agent',name:'节奏与律动',one:'持续失拍、非意图性的节奏错位或突变，影响演唱或段落连贯。',two:'主体节奏稳定，但局部重音、律动或转场有明确生硬之处。',three:'节奏、重音和演唱进入点协调，速度变化有表达依据；弹性节奏不自动扣分。'},
  vocal_naturalness:{layer:'agent',name:'演唱自然度',one:'声线严重跳变、持续合成伪影、明显非意图跑调或断裂影响主唱。',two:'整体可听，但局部拖音、换气、颤音或字头有可定位的不自然。',three:'声线连续，音高与乐句协调，换气、力度和延音自然；修音/气声等风格选择不自动扣分。'},
  diction:{layer:'agent',name:'歌词可懂度与咬字',one:'关键句持续无法辨认、明显吞漏/替换字，使语义缺失。',two:'局部咬字含混或辅音被遮盖；须列出听到的词及时间窗，不能把猜测当错词。',three:'完整演唱中歌词可辨、字音与乐句衔接自然，有逐段观察；这是听感判断，不替代正式字符门禁。'},
  arrangement:{layer:'agent',name:'编曲与混音听感',one:'明显人声遮蔽、破音、刺耳或低频混浊持续妨碍聆听。',two:'主体平衡可用，但局部频段、层次、空间或器乐配置需要调整。',three:'人声与乐器层次清楚，频段和空间符合曲风，起伏有功能；必须描述实际听到的配器关系。'},
  structure:{layer:'agent',name:'结构与收尾',one:'必需段落缺失、明显截断或无意义重复破坏完整性。',two:'段落齐全，但局部比例、过渡、发展或结尾存在明确不足。',three:'按冻结短歌/整曲意图，开头、主副歌、转场、结尾形成完整发展；必须听完整首。'},
  emotion:{layer:'agent',name:'情绪与表现',one:'实际演唱与音乐表达明显冲突于目标情绪，或关键情绪段落失效。',two:'情绪方向成立但局部力度、语气或动态层次不足。',three:'旋律、演唱、配器形成一致且有发展的情绪表达，指出具体片段而非泛称好听。'},
  brief_fit:{layer:'agent',name:'创作要求符合度',one:'违背冻结的关键语言、人声、风格、结构或必需乐器要求。',two:'关键方向符合，但次要要求有局部偏差，逐项列明。',three:'所声明适用要求均有对应听证；不确定的乐器身份不给肯定结论。'},
  reference_similarity:{layer:'agent',name:'指定参考相似度',one:'在明确要求保留的旋律/声线/节奏方面存在关键偏离。',two:'主要目标相似但有局部偏离，说明允许改变与实际改变。',three:'以真实参考音频/曲谱逐项对照，所要求保留项一致；未提供参考则不适用，不能自行找替代参照。'},
} as const;
export const MUSIC_AGENT_DIMENSIONS_V2=['melody','rhythm','vocal_naturalness','diction','arrangement','structure','emotion','brief_fit','reference_similarity'] as const;
export const MUSIC_CRITERIA_V3 = {...MUSIC_CRITERIA_V2,
  timbre_artifacts:{layer:'agent',name:'音色质感与合成伪影',one:'持续或关键句反复出现非意图的金属蜂鸣、电流闪烁、颗粒断续、相位游动或声线跳变，妨碍主唱表达。',two:'主体可听，但具体字头、尾音或换区有局部气泡颗粒、电子颤动或不自然共鸣；列时间窗及影响。',three:'完整听审中声线质感连续，关键字头、延音、强弱段无待解决合成伪影；气声/气泡音可为风格但须说明是否可控且符合要求，不凭风格标签豁免缺陷。'},
  development_arc:{layer:'agent',name:'阶段起伏与高潮',one:'目标要求起伏却长期同一强度/织体，核心高潮缺失或失效，铺垫与释放断裂。',two:'能辨段落但蓄势、高潮落点、回落或段间对比不足；列出前后对比时间窗。',three:'完整听过并定位开场、发展、低谷/留白、高潮与回落，指出旋律音区、演唱力度、节奏/和声、配器变化如何形成对比；不以增大音量或必须飙高音代替高潮。'},
  content_density:{layer:'agent',name:'有效内容密度与重复控制',one:'反复同句/同段或无发展器乐空档占据关键篇幅，拖延叙事与音乐推进，明显靠填充维持时长。',two:'主体成立但有可删减的重复/前间尾奏或过长停留，列具体区间、是否有新歌词/旋律/和声/配器信息及压缩建议。',three:'全曲各段有作用，歌词重复伴随可听的发展或明确钩子功能，器乐段有动机/张力/转场作用，长度与表达匹配；低人声占比不自动扣分，高歌词密度不自动加分。'},
  whole_song_listening:{layer:'agent',name:'整曲听感与连贯吸引力',one:'从头到尾的聆听被持续松散、疲劳、重复或突兀断裂破坏，难形成完整表达。',two:'局部悦耳但全曲注意力/情绪连接在明确区间下降，前后段落衔接、整体比例或收束需调整。',three:'必须连续完整听过，能用开头/中段/高潮/结尾的实际证据说明节奏、情绪与结构如何持续推进并收束；不能以单段好听、技术合格或无爆音推断全曲好听。'},
} as const;
export const MUSIC_CRITERIA_V4 = {...MUSIC_CRITERIA_V3,
  vocal_phrasing:{layer:'agent',name:'人声乐句与情绪表达',one:'主唱持续逐字等重、等间隔地弹出，缺少语义重音、连断和句内张弛，听感接近念词；即使音准节拍正确、编曲有高潮，也未形成要求的情绪表达。',two:'部分乐句有表达，但具体句子仍机械均分、重音失当或收放僵硬；需给出歌词片段、时间窗及局部返修方向。',three:'在主歌、副歌及桥段/转折的代表句中，实际可听到符合语义情绪的重音、轻重、疏密、连断、呼吸与收放；可以克制和平稳，不要求每句变速、拖拍或装饰音。须用句内证据说明，不能以鼓点稳定、配器渐强或歌词清楚代替。'},
} as const;
export const MUSIC_AGENT_DIMENSIONS_V3=[...MUSIC_AGENT_DIMENSIONS_V2,'timbre_artifacts','development_arc','content_density','whole_song_listening'] as const;
export const MUSIC_CRITERIA_V5 = {...MUSIC_CRITERIA_V4,
  lyric_continuity:{layer:'agent',name:'词句与时间轴连贯性',one:'多个关键乐句在词内或紧密语义组内反复碎断、相似间隔扎堆起唱或无功能重新起音，使不看原词的听者难以连成整句意思；或关键句因此持续无法理解。不是普通偏音的小瑕疵，整曲悦耳、节拍稳定或其他高分不能覆盖。',two:'主体能按词组连贯理解，但个别断点位置、连续唱段分配或重新起音打断语义；列具体前后词、秒数、断点性质和局部影响。正常辅音短闭塞、艺术停顿或连续唱数秒本身不扣分。',three:'主歌、副歌及桥段/转折各有完整代表句听证：连续词组、句内快慢/持音与适量表达性停顿能形成可懂的完整意思，断点有语义或音乐功能。区分可辨吸气、无吸气证据的休止、辅音闭塞和不明碎断；听不到吸气记未知，不能编造生理换气。无须每句换速或限制每句停顿次数。'},
} as const;
export const MUSIC_AGENT_DIMENSIONS_V4=[...MUSIC_AGENT_DIMENSIONS_V3,'vocal_phrasing'] as const;
export const MUSIC_AGENT_DIMENSIONS_V5=[...MUSIC_AGENT_DIMENSIONS_V4,'lyric_continuity'] as const;
export const MUSIC_CRITERIA_V6 = {...MUSIC_CRITERIA_V5,
  word_music_fit:{layer:'agent',name:'词、旋律、和声与演唱配合',one:'多个关键乐句的语义重心、旋律落点、和声张力与主唱处理持续相互抵消，使主体意思或情绪表达失效。押韵不同、正常偏音或非和弦音本身不构成失败。',two:'主体配合成立，但个别词的重音/持音、句尾元音与落音、和声承接或演唱力度有可定位的不合拍；给歌词、时间窗、四者关系与最小修正方向。',three:'完整听审后至少三处不同区间的乐句证据说明词义重心、旋律落点、伴奏张力/释放及实际演唱如何共同服务表达；包含主歌、副歌与桥段/转折。和声可简单，风格性悬置或冲突有作用即可；不凭押韵、复杂和弦、音准或响度单项推断配合成立。'},
  phrase_emotion_link:{layer:'agent',name:'前后乐句情绪衔接',one:'多个关键句接续出现无表达作用的音区突跳、重音/和声断裂或演唱态度突然切换，使全曲情绪发展持续中断。',two:'整体情绪线成立，但少数相邻句的收尾落音、下一句起音、节奏/和声连接或声线力度让人感到突兀；指出前后两句和局部影响，不把所有高低变化压平。',three:'完整听审后至少三处不同区间的相邻句或段落边界证据，分别说明前句怎样收、后句怎样接，旋律/节奏/和声及演唱如何延续、推进或有意反转情绪；覆盖主歌、副歌与桥段/转折。高低变化、转调、换韵和留白有作用即可，不强求同韵、同音区、固定间隔或每次平滑。'},
} as const;
export const MUSIC_AGENT_DIMENSIONS_V6=[...MUSIC_AGENT_DIMENSIONS_V5,'word_music_fit','phrase_emotion_link'] as const;
/** The v6 agent dimensions that judged lyrics (intelligibility/diction, phrase-to-timeline continuity, word-melody fit); v7 drops them. */
export const MUSIC_V7_REMOVED_LYRIC_DIMENSIONS=['diction','lyric_continuity','word_music_fit'] as const;
const {diction:_v6Diction,lyric_continuity:_v6LyricContinuity,word_music_fit:_v6WordMusicFit,...MUSIC_CRITERIA_V7_KEPT}=MUSIC_CRITERIA_V6;
/** v7 criteria: v6 without the three lyric dimensions. vocal_phrasing stays a performance dimension; its 2-tier locator is a phrase time window, not a lyric quote. */
export const MUSIC_CRITERIA = {...MUSIC_CRITERIA_V7_KEPT,
  vocal_phrasing:{...MUSIC_CRITERIA_V6.vocal_phrasing,two:'部分乐句有表达，但具体句子仍机械均分、重音失当或收放僵硬；需给出乐句时间窗、听到的问题及局部返修方向，用时间窗定位，不要求转录歌词。'},
} as const;
export const MUSIC_AGENT_DIMENSIONS=['melody','rhythm','vocal_naturalness','arrangement','structure','emotion','brief_fit','reference_similarity','timbre_artifacts','development_arc','content_density','whole_song_listening','vocal_phrasing','phrase_emotion_link'] as const;
/** Versions whose model listening still covered lyrics: a heard_lyrics transcription is required and lyric dimensions are scored. v7 does neither. */
export const MUSIC_LYRIC_REVIEW_RUBRIC_VERSIONS=[MUSIC_LEGACY_RUBRIC_VERSION,MUSIC_PREVIOUS_RUBRIC_VERSION,MUSIC_V4_RUBRIC_VERSION,MUSIC_V5_RUBRIC_VERSION,MUSIC_V6_RUBRIC_VERSION] as const;
export function musicRubricReviewsLyrics(version:unknown):boolean{return (MUSIC_LYRIC_REVIEW_RUBRIC_VERSIONS as readonly unknown[]).includes(version);}
/** Dimensions whose 3 needs three separate phrase windows (v6 interaction/connection; v7 keeps only the connection). */
export function musicThreeWindowDimensions(version:unknown):readonly string[]{return version===MUSIC_V6_RUBRIC_VERSION?['word_music_fit','phrase_emotion_link']:version===MUSIC_RUBRIC_VERSION?['phrase_emotion_link']:[];}
export type MusicCriterionText={readonly layer:'rule'|'agent';readonly name:string;readonly one:string;readonly two:string;readonly three:string};
export function musicCriteriaForVersion(version:string):Readonly<Record<string,MusicCriterionText>>{if(version===MUSIC_RUBRIC_VERSION)return MUSIC_CRITERIA;if(version===MUSIC_V6_RUBRIC_VERSION)return MUSIC_CRITERIA_V6;if(version===MUSIC_V5_RUBRIC_VERSION)return MUSIC_CRITERIA_V5;if(version===MUSIC_V4_RUBRIC_VERSION)return MUSIC_CRITERIA_V4;if(version===MUSIC_PREVIOUS_RUBRIC_VERSION)return MUSIC_CRITERIA_V3;if(version===MUSIC_LEGACY_RUBRIC_VERSION)return MUSIC_CRITERIA_V2;throw Error('Unsupported music rubric version');}
export function musicDimensionsForVersion(version:string):readonly string[]{if(version===MUSIC_RUBRIC_VERSION)return MUSIC_AGENT_DIMENSIONS;if(version===MUSIC_V6_RUBRIC_VERSION)return MUSIC_AGENT_DIMENSIONS_V6;if(version===MUSIC_V5_RUBRIC_VERSION)return MUSIC_AGENT_DIMENSIONS_V5;if(version===MUSIC_V4_RUBRIC_VERSION)return MUSIC_AGENT_DIMENSIONS_V4;if(version===MUSIC_PREVIOUS_RUBRIC_VERSION)return MUSIC_AGENT_DIMENSIONS_V3;if(version===MUSIC_LEGACY_RUBRIC_VERSION)return MUSIC_AGENT_DIMENSIONS_V2;throw Error('Unsupported music rubric version');}
const text=z.string().trim().min(1).max(12000),sha=z.string().regex(/^[a-f0-9]{64}$/);
export const MusicScoreCell=z.object({
  state:z.enum(['judged','cannot_judge','not_applicable','pending_review']),
  score:z.union([z.literal(1),z.literal(2),z.literal(3)]).nullable(),
  criterion_id:text,reason:text,residual:z.string().max(12000),
  evidence:z.array(z.object({start:z.number().finite().nonnegative(),end:z.number().finite().positive(),observation:text}).strict()).max(80),
}).strict().superRefine((v,c)=>{
  if((v.state==='judged')!==(v.score!==null))c.addIssue({code:'custom',message:'只有judged可评分；未测不等于低分或通过'});
  if(v.score!==null&&!v.evidence.length)c.addIssue({code:'custom',message:'任何档位都必须有实际观察证据'});
  if(v.score===1||v.score===2){if(!v.residual.trim())c.addIssue({code:'custom',message:'1/2分必须明确缺陷和需要处理的内容'});}
  else if(v.residual!=='')c.addIssue({code:'custom',message:'3分或未判定不能隐藏残余问题'});
  if(v.evidence.some(e=>e.end<=e.start))c.addIssue({code:'custom',message:'证据时间窗无效'});
});
export type MusicScoreCell=z.infer<typeof MusicScoreCell>;
export const MusicPhraseAudit=z.object({section:z.enum(['verse','chorus','bridge_or_turn']),start:z.number().nonnegative(),end:z.number().positive(),heard_text:text,
  continuous_groups:z.array(z.object({start:z.number().nonnegative(),end:z.number().positive(),text}).strict()).min(1).max(40),
  breaks:z.array(z.object({start:z.number().nonnegative(),end:z.number().positive(),kind:z.enum(['audible_inhale','expressive_rest','consonant_closure','unexplained_break','uncertain']),observation:text}).strict()).max(40),
  breath_evidence:z.enum(['audible_inhale','not_identified','uncertain']),understood_meaning:text,
  effect:z.enum(['coherent','local_disruption','meaning_disrupted','uncertain']),timing_precision:z.literal('coarse_audio_observation'),
}).strict();
export const MusicCreationDimensionCheck=z.object({state:z.enum(['met','local_issue','major_issue','cannot_judge','not_applicable']),reason:text,residual:z.string().max(12000),evidence:z.array(z.object({start:z.number().finite().nonnegative(),end:z.number().finite().positive(),observation:text}).strict()).max(80)}).strict();
/** One lyric line checked in its calibrated window (line-check reviews only; see song-prescreen). */
export const MusicLineCheck=z.object({line:z.number().int().positive(),start:z.number().finite().nonnegative(),end:z.number().finite().positive(),verdict:z.enum(['natural','minor_issue','major_issue','cannot_judge']),observation:text}).strict();
export const MusicAgentReview=z.object({schema:z.literal('song-listening-review-v2'),rubric_version:z.enum([MUSIC_LEGACY_RUBRIC_VERSION,MUSIC_PREVIOUS_RUBRIC_VERSION,MUSIC_V4_RUBRIC_VERSION,MUSIC_V5_RUBRIC_VERSION,MUSIC_V6_RUBRIC_VERSION,MUSIC_RUBRIC_VERSION]),rubric_sha256:sha,
  tracks:z.array(z.object({label:text,state:z.enum(['observed','cannot_judge']),coverage:z.array(z.tuple([z.number().nonnegative(),z.number().positive()])),summary:text,heard_lyrics:z.string().max(20000).optional(),dimensions:z.record(z.string(), MusicScoreCell),phrase_audit:z.array(MusicPhraseAudit).max(24).optional(),dimension_checks:z.record(z.string(), MusicCreationDimensionCheck).optional(),line_checks:z.array(MusicLineCheck).max(400).optional()}).strict()).min(1).max(2),
  preference:z.string().nullable(),
}).strict().superRefine((v,c)=>{
  // v2-v6 listening transcribed the sung lyrics, so heard_lyrics stays required there (same "Required" issue as before);
  // v7 does not review lyrics: heard_lyrics and phrase_audit are optional and never requested.
  if(musicRubricReviewsLyrics(v.rubric_version))v.tracks.forEach((t,i)=>{if(t.heard_lyrics===undefined)c.addIssue({code:z.ZodIssueCode.invalid_type,expected:'string',received:'undefined',path:['tracks',i,'heard_lyrics'],message:'Required'});});
});
export function validateMusicPhraseAudit(track:z.infer<typeof MusicAgentReview>['tracks'][number],duration:number,version:string){
 if(![MUSIC_V5_RUBRIC_VERSION,MUSIC_V6_RUBRIC_VERSION].includes(version as any))return;
 const cell=track.dimensions.lyric_continuity,rows=track.phrase_audit??[];
 if(cell?.state==='judged'&&!['verse','chorus','bridge_or_turn'].every(s=>rows.some(r=>r.section===s)))throw Error('Lyric continuity requires verse, chorus and bridge/turn phrase audit');
 for(const r of rows){
  const inside=(a:number,b:number)=>Number.isFinite(a)&&Number.isFinite(b)&&a>=r.start&&b>a&&b<=r.end;
  if(r.end<=r.start||r.end>duration+0.1||!track.coverage.some(w=>r.start>=w[0]&&r.end<=w[1]+0.1))throw Error('Phrase outside observed audio');
  if([...r.continuous_groups,...r.breaks].some(g=>!inside(g.start,g.end)))throw Error('Phrase event outside phrase window');
  if(r.continuous_groups.some((g,i)=>i>0&&g.start<r.continuous_groups[i-1]!.end))throw Error('Lead-vocal phrase groups must be ordered and nonoverlapping');
  if(r.breath_evidence==='audible_inhale'&&!r.breaks.some(b=>b.kind==='audible_inhale'))throw Error('Audible breath claim needs located observation');
  if(cell?.score===3&&r.effect!=='coherent')throw Error('Continuity three cannot conceal disrupted or uncertain phrase');
 }
}
export function validateMusicDimensions(dimensions:Record<string,MusicScoreCell>,duration:number,mode:'blind'|'brief'|'pair'|'human',coverage:Array<[number,number]>,version:string=MUSIC_RUBRIC_VERSION) {
  const required=musicDimensionsForVersion(version);
  const ids=Object.keys(dimensions);if(ids.length!==required.length||required.some(d=>!ids.includes(d)))throw Error('Music dimensions must be complete and unique');
  for(const name of required){const c=MusicScoreCell.parse(dimensions[name]);
    if(c.criterion_id!==`${version}/${name}/${c.score??c.state}`)throw Error('Score criterion does not match rubric dimension/tier');
    if(c.evidence.some(e=>e.end>duration+0.1||!coverage.some(w=>e.start>=w[0]-0.1&&e.end<=w[1]+0.1)))throw Error('Evidence outside observed audio');
    if(musicThreeWindowDimensions(version).includes(name)&&c.score===3){
      const windows=[...c.evidence].sort((a,b)=>a.start-b.start);
      if(windows.length<3||new Set(windows.map(e=>`${e.start}/${e.end}`)).size<3)throw Error('Interaction/connection three needs three distinct phrase evidence windows');
      if(windows.some((w,i)=>i>0&&w.start<windows[i-1]!.end))throw Error('Interaction/connection three requires separate observed phrase windows');
    }
    if(name==='brief_fit'&&['blind','pair'].includes(mode)&&c.state!=='not_applicable')throw Error('Blind review cannot score brief fit');
    if(name==='brief_fit'&&mode==='brief'&&c.state==='not_applicable')throw Error('Brief review cannot skip frozen requirements');
    if(name==='reference_similarity'&&c.state!=='not_applicable')throw Error('No reference audio wired: reference similarity is not applicable');
    if(!['brief_fit','reference_similarity'].includes(name)&&c.state==='not_applicable')throw Error('Required musical dimension cannot be skipped');
    if(c.state==='pending_review'&&mode!=='human')throw Error('Agent response must state judged or cannot_judge');
  }
}
