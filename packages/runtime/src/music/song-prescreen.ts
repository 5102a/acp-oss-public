import { machineConfig } from '../config/machine.ts';
/** Objective per-line attention cues and the line-by-line check they feed into listening review.
 * Cues only rank lines for a closer listen. On 《晚风里的灯》 neither F0 statistics nor score adherence separated
 * the first-line problem the user heard from lines the user accepted, so nothing here scores or gates a song. */
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {songMapCommand} from './song-score-map.ts';

const hash=(bytes:Buffer|string)=>createHash('sha256').update(bytes).digest('hex');
function requireValue(ok:unknown,message:string):asserts ok {if(!ok)throw Error(message);}
const round=(v:number,d=2)=>Math.round(v*10**d)/10**d;
export const LINE_VERDICTS=['natural','minor_issue','major_issue','cannot_judge'];
export type PitchFrames={frame_seconds:number;midi:Array<number|null>;rms_db:number[]};

export function vocalPitchFrames(path:string):PitchFrames{
  const once=()=>spawnSync(machineConfig().python,['-X','utf8',fileURLToPath(new URL('../../../../scripts/music_vocal_pitch.py',import.meta.url))],
    {input:JSON.stringify({path}),encoding:'utf8',windowsHide:true,timeout:600000,maxBuffer:64*1024*1024});
  // A first run can die silently while numba fills its cache; the measurement itself is deterministic, so retry once.
  let run=once();if(run.error||run.status!==0)run=once();
  requireValue(!run.error&&run.status===0,`人声音高提取失败（status ${run.status}${run.signal?` signal ${run.signal}`:''}）：`+String(run.error??run.stderr).slice(-600));
  return JSON.parse(run.stdout);
}

/** Voicing, distance from the semitone grid, pitch steadiness and glide within [start,end) seconds.
 * A frame counts as sung when pyin found a pitch and it is within 30 dB of the stem's loud level. */
export function windowMetrics(frames:PitchFrames,start:number,end:number){
  const f=frames.frame_seconds,first=Math.max(0,Math.floor(start/f)),last=Math.min(frames.midi.length,Math.ceil(end/f));
  const sorted=[...frames.rms_db].sort((a,b)=>a-b),floor=sorted[Math.floor(sorted.length*0.95)]!-30;
  let sung=0,cents=0,steps=0,steady=0,glide=0,prev:number|null=null;
  for(let i=first;i<last;i++){
    const m=frames.midi[i]!,on=m!==null&&frames.rms_db[i]!>floor;
    if(on){sung++;cents+=Math.abs(m-Math.round(m))*100;if(prev!==null){const d=Math.abs(m-prev);if(d<3){steps++;glide+=d;if(d<0.15)steady++;}}}
    prev=on?m:null;
  }
  return {voiced_ratio:last>first?round(sung/(last-first)):0,offgrid_cents:sung?round(cents/sung,1):null,steady_ratio:steps?round(steady/steps):null,glide_st_per_s:end>start?round(glide/(end-start),1):null};
}

type Metrics=ReturnType<typeof windowMetrics>;
const CUES:Array<[ 'opening'|'whole',keyof Metrics,1|-1,string]>=[
  ['opening','offgrid_cents',1,'起唱1.2秒音高偏离半音网格较多'],['opening','voiced_ratio',-1,'起唱1.2秒发声比例偏低'],
  ['opening','steady_ratio',-1,'起唱1.2秒音高不稳'],['opening','glide_st_per_s',1,'起唱1.2秒滑音偏多'],
  ['whole','offgrid_cents',1,'整句音高偏离半音网格较多'],['whole','voiced_ratio',-1,'整句发声比例偏低']];
/** Lines whose measurement is a strong robust outlier (|z|>=2 on median/MAD) in the unfavourable direction;
 * a short list keeps the cue a pointer for listening rather than a tally of every deviation. */
export function attentionCues(lines:Array<{opening:Metrics;whole:Metrics}>){
  const cues=lines.map(()=>[] as Array<{cue:string;value:number;song_median:number;z:number}>);
  for(const [scope,key,direction,label] of CUES){
    const values=lines.map(l=>l[scope][key]),known=values.filter((v):v is number=>v!==null).sort((a,b)=>a-b);if(known.length<4)continue;
    const median=known[Math.floor(known.length/2)]!,deviations=known.map(v=>Math.abs(v-median)).sort((a,b)=>a-b),mad=deviations[Math.floor(deviations.length/2)]!*1.4826;
    if(mad<=0)continue;
    values.forEach((v,i)=>{if(v===null)return;const z=(v-median)/mad*direction;if(z>=2)cues[i]!.push({cue:label,value:v,song_median:median,z:round(z,1)});});
  }
  return cues;
}

/** music-eval prescreen: {track_id, plan_bundle|abc, lyrics?, vocal_audio}. Writes prescreen/<track_id>.json. */
export function runLinePrescreen(root:string,input:any){
  root=resolve(root);const manifestBytes=readFileSync(join(root,'manifest.json')),manifest=JSON.parse(manifestBytes.toString('utf8'));
  const track=manifest.tracks.find((t:any)=>t.id===input.track_id);requireValue(track&&input.vocal_audio,'需要评测轨道和其人声分轨');
  const map=songMapCommand({plan_bundle:input.plan_bundle,abc:input.abc,lyrics:input.lyrics,vocal_audio:input.vocal_audio});
  requireValue(map.calibration?.state==='calibrated','人声分轨无法校准到歌词行，不能给出逐句时间窗');
  const frames=vocalPitchFrames(map.calibration.vocal_audio.path),timed=new Map(map.calibration.lines.map((r:any)=>[r.line,r]));
  const lines=map.lines.filter((l:any)=>timed.has(l.line)).map((l:any)=>{const t:any=timed.get(l.line),start=t.audio_start_s,end=t.audio_end_s;
    return {line:l.line,section_label:l.section_label,text:l.text,first_bar:l.first_bar,last_bar:l.last_bar,start,end,
      opening:windowMetrics(frames,Math.max(0,start-0.1),Math.min(end,start+1.2)),whole:windowMetrics(frames,Math.max(0,start-0.1),end)};});
  const cues=attentionCues(lines);
  const result={schema:'music-line-prescreen-v1',manifest_sha256:hash(manifestBytes),track_id:track.id,audio_sha256:track.sha256,vocal_audio_sha256:map.calibration.vocal_audio.sha256,
    score:{abc_sha256:map.abc_sha256,lyrics_sha256:map.lyrics_sha256,alignment:map.alignment},
    calibration:{state:map.calibration.state,scale:map.calibration.scale,offset_s:map.calibration.offset_s,median_residual_s:map.calibration.median_residual_s},
    pitch:{method:'librosa.pyin 16 kHz, 10 ms frames; sung = pitched and within 30 dB of the stem p95 level'},
    lines:lines.map((l:any,i:number)=>({...l,attention:cues[i]})),
    scope:'客观测量只提示需要细听的句子，不是缺陷结论，不计分、不阻断；时间窗由人声分轨校准，可能有零点几秒偏差。'};
  const dir=join(root,'prescreen'),path=join(dir,`${track.id}.json`);mkdirSync(dir,{recursive:true});
  writeFileSync(path,JSON.stringify(result,null,2)+'\n',{flag:'wx'});
  return {...result,path,sha256:hash(readFileSync(path))};
}

export type LineCheckSpec={sha256:string;lines:Array<{line:number;start:number;end:number;text:string;attention:string[]}>};
/** The frozen per-line windows a review must cover for one track. */
export function lineCheckSpec(root:string,manifestSha:string,trackId:string):LineCheckSpec{
  const path=join(resolve(root),'prescreen',`${trackId}.json`);requireValue(existsSync(path),`逐句核查需要先运行prescreen：${trackId}`);
  const bytes=readFileSync(path),saved=JSON.parse(bytes.toString('utf8'));
  requireValue(saved.schema==='music-line-prescreen-v1'&&saved.manifest_sha256===manifestSha&&saved.track_id===trackId&&saved.calibration?.state==='calibrated','prescreen不属于当前评测清单或未校准');
  return {sha256:hash(bytes),lines:saved.lines.map((l:any)=>({line:l.line,start:l.start,end:l.end,text:l.text,attention:l.attention.map((a:any)=>`${a.cue}：${a.value}（全曲中位${a.song_median}）`)}))};
}
export function lineCheckInstructions(specs:Array<{label:string;spec:LineCheckSpec}>,showText:boolean){
  const windows=specs.map(({label,spec})=>({label,lines:spec.lines.map(l=>({line:l.line,start:l.start,end:l.end,...(showText?{text:l.text}:{}),...(l.attention.length?{attention:l.attention}:{})}))}));
  return '\n逐句核查：每个track另加line_checks数组，按下列时间窗逐句回听，每句一条，不得遗漏或合并：'+JSON.stringify(windows)+
    '。每条格式'+JSON.stringify({line:1,start:0,end:1,verdict:LINE_VERDICTS.join('|'),observation:'这一句实际听到的演唱：像唱还是像念、音高或调是否别扭、起音与收尾、咬字'})+
    '。start/end写你实际核查的秒数，须与给定窗口重叠；窗口由人声分轨校准，可能偏差零点几秒。attention只是客观测量提示需要细听，不是缺陷结论：有提示也可以natural，没有提示也要认真听。不要因为整曲好听就把每句写natural；某句开头或局部不像在唱、音高别扭，即使其余部分正常也记minor_issue并写明位置；听不清记cannot_judge。line_checks不改变各维度评分规则，但维度评分不得与逐句发现矛盾。';
}
/** Every frozen line checked once, with a known verdict, a real observation and an overlapping window. */
export function requireLineChecks(observation:any,specs:Map<string,LineCheckSpec>){
  for(const t of observation.tracks){
    const spec=specs.get(t.label);if(!spec)continue;
    const checks=t.line_checks;requireValue(Array.isArray(checks),'逐句核查line_checks缺失');
    requireValue(checks.length===spec.lines.length&&spec.lines.every(l=>checks.filter((c:any)=>c?.line===l.line).length===1),'line_checks须逐句覆盖全部指定歌词行，每句一条');
    for(const c of checks){
      const want=spec.lines.find(l=>l.line===c.line)!;
      requireValue(LINE_VERDICTS.includes(c.verdict)&&typeof c.observation==='string'&&c.observation.trim().length>0,`第${c.line}句核查结论或观察无效`);
      requireValue(Number.isFinite(c.start)&&Number.isFinite(c.end)&&c.start<c.end&&c.start<want.end+2&&c.end>want.start-2,`第${c.line}句核查时间窗与指定窗口不重叠`);
    }
  }
}
/** Specs bound to a review intent; the prescreen files must be the ones the prompt was built from. */
export function intentLineCheckSpecs(root:string,manifestSha:string,intent:any,plan:any){
  const specs=new Map<string,LineCheckSpec>();if(!plan?.line_checks)return specs;
  for(const item of intent.items){const spec=lineCheckSpec(root,manifestSha,item.track_id);requireValue(intent.line_checks?.[item.label]===spec.sha256,'逐句核查prescreen与听审意图不一致');specs.set(item.label,spec);}
  return specs;
}
