import { INSTRUMENT_ARRANGEMENTS } from './instrument-arrangements.ts';
import { INSTRUMENT_BY_ID } from './instrument-catalog.ts';

// shortcut: 样本延音约3秒, 扩展更慢速度或更长音符时换用可持续音源。
export const INSTRUMENT_MIN_BPM = 72;
export const INSTRUMENT_MAX_BPM = 140;
export const INSTRUMENT_TEMPOS = [{label:'慢',bpm:72},{label:'中等',bpm:108},{label:'快速',bpm:140}] as const;
export type ScoreNote = readonly [pitch: number, beat: number, duration: number, velocity?: number];
export interface InstrumentScore { id: string; name: string; bpm: number; description: string; notes: readonly ScoreNote[]; beatsPerBar: number; meter: string; key: string }
export const INSTRUMENT_ROLES = ['主旋律', '和弦铺底', '低音', '节奏点缀', '对答点缀', '氛围铺底'] as const;
export type InstrumentRole = typeof INSTRUMENT_ROLES[number];
export interface InstrumentPart { instrumentId: string; role: InstrumentRole; part: string; notes?: readonly ScoreNote[]; gain?: number }
export interface InstrumentTrack extends InstrumentPart { muted: boolean; solo: boolean }
export const INSTRUMENT_SCENARIOS = ['歌曲编曲','音乐 MV','短剧与短视频'] as const;
export const INSTRUMENT_MIN_TRACKS = 2, INSTRUMENT_MAX_TRACKS = 8;
export interface InstrumentRecipe { category: typeof INSTRUMENT_SCENARIOS[number]; name: string; description: string; scene: string; rhythm: string; melody: string; idea: string; scoreId: string; bpm: number; meter: string; beatsPerBar: number; key: string; tracks: readonly InstrumentPart[] }
const BASE_RECIPES = [
  {"category":"歌曲编曲","name":"温柔叙事","scene":"抒情流行、人物独白、温暖回忆","scoreId":"ballad"},
  {"category":"歌曲编曲","name":"夜晚律动","scene":"R&B、夜间都市、轻爵士流行","scoreId":"groove"},
  {"category":"短剧与短视频","name":"轻盈幻想","scene":"童话、轻奇幻、自然探索","scoreId":"pentatonic"},
  {"category":"歌曲编曲","name":"嘻哈打碟","scene":"说唱、街头、节奏剪辑","scoreId":"hiphop_pocket"},
  {"category":"歌曲编曲","name":"原声民谣","scene":"旅行、日常叙述、原声流行","scoreId":"folk_travel"},
  {"category":"歌曲编曲","name":"流行摇滚","scene":"青春、运动、情绪释放","scoreId":"rock_hook"},
  {"category":"歌曲编曲","name":"电子舞曲","scene":"舞蹈、活力展示、电子流行","scoreId":"dance_hook"},
  {"category":"短剧与短视频","name":"室内弦乐","scene":"细腻情绪、室内故事、雅致配乐","scoreId":"chamber_dialogue"},
  {"category":"短剧与短视频","name":"史诗叙事","scene":"宏大故事、冒险、高潮揭示","scoreId":"sustained"},
  {"category":"短剧与短视频","name":"东方留白","scene":"山水意境、静谧叙事、东方氛围","scoreId":"eastern_space"},
  {"category":"歌曲编曲","name":"放克现场","scene":"放克流行、舞台律动、活力片段","scoreId":"funk_push"},
  {"category":"歌曲编曲","name":"爵士小馆","scene":"小型爵士、咖啡馆、轻松交谈","scoreId":"lounge_reply"},
  {"category":"歌曲编曲","name":"海边轻舞","scene":"海边旅行、轻拉丁流行、休闲生活","scoreId":"coastal_sway"},
  {"category":"歌曲编曲","name":"蓝草旅途","scene":"乡野旅程、轻快原声、旅行剪辑","scoreId":"bluegrass_step"},
  {"category":"短剧与短视频","name":"街头小调","scene":"街景、轻喜剧、温暖日常故事","scoreId":"street_tune"},
  {"category":"短剧与短视频","name":"像素冒险","scene":"复古游戏、轻冒险、数字趣味片段","scoreId":"pixel_jump"},
  {"category":"短剧与短视频","name":"悬疑潜行","scene":"悬疑、潜行、克制的紧张叙事","scoreId":"suspense_steps"},
  {"category":"短剧与短视频","name":"庄严礼赞","scene":"典礼、仪式、宏大空间的庄严叙事","scoreId":"ceremony_hymn"},
  {"category":"短剧与短视频","name":"异域拨弦","scene":"跨文化幻想、异域探索、风格实验","scoreId":"pluck_weave"},
  {"category":"短剧与短视频","name":"铜管街拍","scene":"城市街拍、庆祝、活泼行进片段","scoreId":"brass_march"},
  {"category":"音乐 MV","name":"片头建立","scene":"音乐MV片头、场景建立、主体初次出现","scoreId":"mv_opening"},
  {"category":"音乐 MV","name":"主歌叙事","scene":"音乐MV主歌、人物关系、日常叙事镜头","scoreId":"mv_verse"},
  {"category":"音乐 MV","name":"预副歌蓄势","scene":"音乐MV预副歌、动作准备、情绪即将展开","scoreId":"mv_buildup"},
  {"category":"音乐 MV","name":"副歌爆发","scene":"音乐MV副歌、舞台大景、情绪全面展开","scoreId":"mv_chorus"},
  {"category":"音乐 MV","name":"间奏蒙太奇","scene":"音乐MV间奏、地点转换、旅行与成长蒙太奇","scoreId":"mv_montage"},
  {"category":"音乐 MV","name":"回忆闪回","scene":"音乐MV回忆、闪回、人物情绪细节","scoreId":"mv_flashback"},
  {"category":"音乐 MV","name":"情绪转折","scene":"音乐MV桥段、关系变化、情绪或剧情转折","scoreId":"mv_turn"},
  {"category":"音乐 MV","name":"舞蹈快切","scene":"音乐MV舞蹈、动作剪辑、节奏密集的短片段","scoreId":"mv_dance_cut"},
  {"category":"音乐 MV","name":"高潮定格","scene":"音乐MV高潮、英雄式画面、延长镜头或情绪定格","scoreId":"mv_climax"},
  {"category":"音乐 MV","name":"片尾余韵","scene":"音乐MV片尾、人物离场、字幕与情绪收束","scoreId":"mv_credits"},
];
export const INSTRUMENT_RECIPES: readonly InstrumentRecipe[] = BASE_RECIPES.map(recipe => {
  const written = INSTRUMENT_ARRANGEMENTS[recipe.scoreId];
  return { ...recipe, ...written, category: recipe.category as InstrumentRecipe['category'], description: written.rhythm,
    idea: `重点听：${written.melody}。后续围绕新作品重新设计，不直接照抄。` };
});
export const INSTRUMENT_SCORES: readonly InstrumentScore[] = [
  {id:'ruler',name:'音色标尺',bpm:80,description:'单音、留白、音阶，用于同谱比较。',beatsPerBar:4,meter:'4/4',key:'C大调',notes:[[60,0,1.2],[60,2,.35],[60,3,.35],[60,4,1.8],[62,7,.7],[64,8,.7],[65,9,.7],[67,10,.7],[69,11,.7],[67,12,1],[60,14,1.5]]},
  ...INSTRUMENT_RECIPES.map(recipe => ({ id:recipe.scoreId,name:recipe.name,bpm:recipe.bpm,description:recipe.description,beatsPerBar:recipe.beatsPerBar,meter:recipe.meter,key:recipe.key,
    notes:(recipe.tracks.find(track=>track.role==='主旋律') ?? recipe.tracks.find(track=>track.role!=='低音') ?? recipe.tracks[0]).notes!.filter((note,_,row)=>!row.some(other=>other[1]===note[1]&&other[0]>note[0])) })),
];
export const recipeTracks = (parts: readonly InstrumentPart[]): InstrumentTrack[] => parts.map(part => ({ ...part, muted: false, solo: false }));

export interface InstrumentNote { instrumentId: string; pitch: number; beat: number; duration: number; track: number; velocity?: number; gain?: number; oneShot?: true }
export interface InstrumentPlan { notes: InstrumentNote[]; bpm: number; beats: number; labels: { beat: number; text: string }[]; trackCount: number }
export interface InstrumentPlanInput { kind: 'single' | 'compare' | 'ensemble'; scoreId: string; bpm: number; instrumentIds: readonly string[]; arrangement?: 'roles' | 'unison'; roles?: readonly InstrumentRole[]; parts?: readonly InstrumentPart[] }

export function instrumentPlan(input: InstrumentPlanInput): InstrumentPlan {
  const score = INSTRUMENT_SCORES.find(item => item.id === input.scoreId);
  if (!score || !Number.isFinite(input.bpm) || input.bpm < INSTRUMENT_MIN_BPM || input.bpm > INSTRUMENT_MAX_BPM) throw new Error('请选择有效乐谱及支持的试听速度。');
  const count = input.instrumentIds.length;
  if ((input.kind === 'ensemble' ? count < INSTRUMENT_MIN_TRACKS || count > INSTRUMENT_MAX_TRACKS : input.kind === 'single' ? count !== 1 : count < 1 || count > 2) || input.instrumentIds.some(id => !INSTRUMENT_BY_ID.has(id))) throw new Error('请选择有效乐器；组合试听需要2–8件乐器。');
  if (input.kind === 'ensemble' && (input.roles?.length !== count || input.roles.some(role => !INSTRUMENT_ROLES.includes(role)))) throw new Error('请为每个组合声部选择有效分工。');
  if (input.parts && (input.parts.length !== count || input.parts.some((part,i)=>part.instrumentId!==input.instrumentIds[i] || part.role!==input.roles?.[i]))) throw new Error('声部乐谱与当前乐器分工不一致。');
  const recipe = INSTRUMENT_RECIPES.find(item=>item.scoreId===score.id), beats = score.beatsPerBar*4;
  const labels: InstrumentPlan['labels'] = [], compareStep = beats + (input.instrumentIds.some(id=>INSTRUMENT_BY_ID.get(id)!.pattern) ? 8 : 2);
  const notes = input.instrumentIds.flatMap((instrumentId,track): InstrumentNote[] => {
    const instrument = INSTRUMENT_BY_ID.get(instrumentId)!, role = input.roles?.[track];
    const authored = input.kind==='ensemble' && input.arrangement!=='unison'
      ? (input.parts ? input.parts[track] : recipe?.tracks.find(part=>part.instrumentId===instrumentId && part.role===role)) : undefined;
    const source = authored?.notes ? authored : input.kind==='ensemble' && input.arrangement!=='unison' && !instrument.pattern
      ? recipe?.tracks.find(part=>part.role===role && !INSTRUMENT_BY_ID.get(part.instrumentId)!.pattern) : undefined;
    const gain=source?.instrumentId===instrumentId ? source.gain : undefined;
    if (gain!==undefined && (!Number.isFinite(gain)||gain<=0||gain>8)) throw new Error('声部电平无效。');
    let row = source?.notes ?? score.notes, shift = 0, offset = 0;
    if (input.kind==='single') shift = (instrument.octave ?? (instrument.family==='低音' ? -2 : 0))*12;
    if (input.kind==='ensemble' && !source) shift = role==='低音' ? -24 : 0;
    if (input.kind==='compare') {
      offset = track*compareStep;
      labels.push({beat:offset,text:`${count===2 ? `${track===0?'A':'B'} · ` : ''}${instrument.name}`});
    }
    if (instrument.pattern && !source?.notes) {
      shift=0;
      const hat=[0,.5,1,1.5,2,2.5,3,3.5],kick=[0,2],snare=[1,3];
      const hits: readonly ScoreNote[] = instrument.pattern==='kit'
        ? [...kick.map(beat=>[36,beat,.25] as const),...snare.map(beat=>[38,beat,.25] as const),...hat.map(beat=>[42,beat,.25] as const)]
        : (instrument.pattern==='scratch' ? [0] : instrument.pattern==='hat' ? hat : ['snare','clap'].includes(instrument.pattern) ? snare : kick).map(beat=>[60,beat,.25]);
      row = Array.from({length:4},(_,bar)=>bar*score.beatsPerBar).flatMap(offset=>hits.filter(([,beat])=>beat<score.beatsPerBar).map(([pitch,beat,duration])=>[pitch,beat+offset,duration] as const));
    }
    return row.map(([pitch,beat,duration,velocity])=>{
      let actual=pitch+shift;
      if (!Number.isInteger(actual)) throw new Error('声部音高无效。');
      if (input.kind==='ensemble' && !source && role==='低音') while (actual<36) actual+=12;
      if (input.kind==='ensemble' && ['cello','bassoon','trombone','baritone_sax'].includes(instrumentId) && actual<36) actual+=12;
      if (input.kind==='ensemble' && instrumentId==='viola' && actual<48) actual+=12;
      if (!Number.isInteger(actual) || !Number.isFinite(beat) || beat<0 || !Number.isFinite(duration) || duration<=0 || beat+duration>beats || duration>3.4 || (velocity!==undefined && (!Number.isFinite(velocity)||velocity<=0||velocity>1))) throw new Error('声部音符、时值或力度无效。');
      return {instrumentId,pitch:instrument.pattern && instrument.pattern!=='kit' ? 60 : actual,beat:beat+offset,duration,velocity,gain,track,...(instrument.pattern?{oneShot:true as const}:{})};
    });
  });
  return {notes,bpm:input.bpm,beats:input.kind==='compare'&&count===2 ? compareStep+beats : beats,labels,trackCount:count};
}

export function instrumentMix(tracks: readonly InstrumentTrack[]): number[] {
  const solo = tracks.some(track => track.solo);
  return tracks.map(track => track.muted || (solo && !track.solo) ? 0 : 1);
}

export function instrumentReference(tracks: readonly InstrumentTrack[], scoreId: string, bpm: number, arrangement: 'roles' | 'unison', recipe?: InstrumentRecipe): string {
  const mix = instrumentMix(tracks), score = INSTRUMENT_SCORES.find(item=>item.id===scoreId);
  return `配器参考（仅供创作参考）\n${recipe ? `使用场景：${recipe.category}；${recipe.scene}。\n节奏方向：${recipe.rhythm}。\n旋律方向：${recipe.melody}。\n借鉴思路：${recipe.idea}\n` : ''}${arrangement === 'unison' ? '同旋律叠奏' : '独立声部编配'}；${score?.name ?? ''}；${score?.key ?? ''}；${score?.meter ?? ''}；${bpm} BPM（仅本次试听速度，创作节奏另行设计）。\n` +
    (tracks.flatMap((track, index) => mix[index] > 0 ? [`${track.role}：${INSTRUMENT_BY_ID.get(track.instrumentId)?.name ?? track.instrumentId}${track.part ? `（${track.part}）` : ''}`] : []).join('；') || '当前没有发声声部') +
    '。\n声音特征：' + tracks.flatMap((track, index) => mix[index] > 0 ? [INSTRUMENT_BY_ID.get(track.instrumentId)?.character] : []).filter(Boolean).join('；') +
    '。\n仅借鉴音色关系与声部分工；须围绕新主题、歌词和旋律重新设计和弦、节奏、段落与乐器进出，不直接照抄预设或四小节试听谱。试听为简化草案，不是成曲编曲，也不承诺生成模型逐件复现。';
}
