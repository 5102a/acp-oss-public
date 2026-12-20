/** Lyric line ↔ Vocal bar ↔ seconds map from a native ABC score. Line spans are syllable/rest alignment
 * estimates, not sung note-level alignment; seconds are score-nominal until fitted to a vocal stem. */
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {inspectRevisionParentPlan} from './revision-parent-plan.ts';

const hash=(bytes:Buffer|string)=>createHash('sha256').update(bytes).digest('hex');
function requireValue(ok:unknown,message:string):asserts ok {if(!ok)throw Error(message);}
const round=(v:number,d=3)=>Math.round(v*10**d)/10**d;
const fraction=(s:string|undefined,fallback:number)=>{const m=/^\s*(\d+)\s*\/\s*(\d+)\s*$/.exec(s??'');return m?Number(m[1])/Number(m[2]):fallback;};

export type ScoreNote={onset:number;duration:number;bar:number;midi:number|null};
export type MapLine={line:number;section:number;section_label:string;line_in_section:number;text:string;syllables:number;state:'aligned'|'even_split'|'unmatched';
  notes?:number;first_bar?:number;last_bar?:number;nominal_start_s?:number;nominal_end_s?:number;fit?:string};
export type SongScoreMap=ReturnType<typeof buildSongScoreMap>;

function headers(abc:string){
  const get=(k:string)=>new RegExp(`^${k}:[ \\t]*(.*)$`,'m').exec(abc)?.[1]?.trim();
  const m=get('M'),meter=m==='C'?1:m==='C|'?1:fraction(m,1),unit=fraction(get('L'),meter<0.75?1/16:1/8);
  const q=/^(?:(\d+\/\d+)\s*=\s*)?(\d+(?:\.\d+)?)$/.exec(get('Q')??''),beat=q?.[1]?fraction(q[1],1/4):q?unit:1/4,bpm=q?Number(q[2]):120;
  return {meter,unit,bar_units:meter/unit,beat_units:(1/4)/unit,unit_seconds:unit/beat*60/bpm,tempo:{bpm,beat,source:q?'Q':'default_120'},key:get('K')??'C'};
}
const LETTER:Record<string,number>={C:0,D:2,E:4,F:5,G:7,A:9,B:11};
function keyAccidentals(key:string){
  const m=/^([A-G])([#b]?)(m|min|minor)?(?![a-z])/.exec(key.trim()),acc:Record<string,number>={};if(!m)return acc;
  const fifths:Record<string,number>={C:0,G:1,D:2,A:3,E:4,B:5,'F#':6,'C#':7,F:-1,Bb:-2,Eb:-3,Ab:-4,Db:-5,Gb:-6,Cb:-7};
  const n=(fifths[m[1]!+m[2]!]??0)-(m[3]?3:0);
  for(const l of (n>0?'FCGDAEB':'BEADGCF').slice(0,Math.abs(n)))acc[l]=n>0?1:-1;return acc;
}

/** Vocal note events and `% section` bar spans. Bars count exactly like scoreBars (Z<n> spans n bars). */
export function scoreEvents(abc:string,voiceId='Vocal'){
  const h=headers(abc),key=keyAccidentals(h.key),notes:ScoreNote[]=[],sections:Array<{label:string;first_bar:number;last_bar:number}>=[],warnings:string[]=[];
  let voice='',marker='',markerSeq=0,lastSeq=-1,bar=0;const tie={open:false};
  const enter=()=>{bar++;if(markerSeq!==lastSeq){sections.push({label:marker,first_bar:bar,last_bar:bar});lastSeq=markerSeq;}else sections.at(-1)!.last_bar=bar;};
  const parse=(text:string)=>{
    const start=(bar-1)*h.bar_units,local:Record<string,number>={};let i=0,pos=0,broken=1,tuplet:{left:number;ratio:number}|null=null,last:ScoreNote|null=null,lastLen=0;
    while(i<text.length){
      const c=text[i]!,rest=text.slice(i);
      if('"!+{'.includes(c)){const j=text.indexOf(c==='{'?'}':c,i+1);i=j<0?text.length:j+1;continue;}
      if(c==='['&&/^\[[A-Za-z]:/.test(rest)){const j=text.indexOf(']',i);i=j<0?text.length:j+1;continue;}
      if(c==='('&&/^\(\d/.test(rest)){const t=/^\((\d)(?::(\d)?)?(?::(\d))?/.exec(rest)!,p=Number(t[1]),q=t[2]?Number(t[2]):[3,6].includes(p)?2:[2,4,8].includes(p)?3:2;tuplet={left:t[3]?Number(t[3]):p,ratio:q/p};i+=t[0].length;continue;}
      if(c==='-'){tie.open=true;i++;continue;}
      if(c==='>'||c==='<'){const delta=lastLen*(c==='>'?0.5:-0.5);pos+=delta;if(last)last.duration+=delta;broken=c==='>'?0.5:1.5;i++;continue;}
      const n=/^(\[)?((?:\^\^|\^|__|_|=)?)([A-Ga-gzx])([',]*)(\d*)(\/*)(\d*)/.exec(rest);
      if(!n){if(!/[\s().~\\`HIJKLMNOPQRSTUVWYuv]/.test(c))warnings.push(`第${bar}小节无法解析符号${c}`);i++;continue;}
      let length=(n[5]?Number(n[5]):1)/(n[6]?(n[7]?Number(n[7]):2**n[6].length):1),consumed=n[0].length;
      if(n[1]){const close=text.indexOf(']',i);const after=/^(\d*)(\/*)(\d*)/.exec(text.slice(close+1))!;length*=(after[1]?Number(after[1]):1)/(after[2]?(after[3]?Number(after[3]):2**after[2].length):1);consumed=close+1+after[0].length-i;}
      length*=broken*(tuplet?tuplet.ratio:1);broken=1;if(tuplet&&--tuplet.left<=0)tuplet=null;
      const letter=n[3]!;
      if(letter==='z'||letter==='x'){pos+=length;last=null;lastLen=length;tie.open=false;i+=consumed;continue;}
      const upper=letter.toUpperCase(),octave=(letter===upper?0:12)+[...n[4]!].reduce((s,m)=>s+(m==="'"?12:-12),0),name=upper+octave;
      if(n[2])local[name]=n[2]==='='?0:n[2]==='^'?1:n[2]==='^^'?2:n[2]==='_'?-1:-2;
      const midi=60+LETTER[upper]!+octave+(local[name]??key[upper]??0),onset=start+pos,prev=notes.at(-1);
      if(tie.open&&prev&&prev.midi===midi&&Math.abs(prev.onset+prev.duration-onset)<1e-6){prev.duration+=length;last=prev;}
      else{last={onset,duration:length,bar,midi};notes.push(last);}
      tie.open=false;pos+=length;lastLen=length;i+=consumed;
    }
    if(Math.abs(pos-h.bar_units)>1e-6)warnings.push(`第${bar}小节时值${round(pos)}个单位，拍号要求${round(h.bar_units)}`);
  };
  for(const line of abc.replace(/\r\n/g,'\n').split('\n')){
    const s=line.trim();if(!s)continue;
    if(s.startsWith('%')){const m=/^%\s*([A-Za-z][A-Za-z0-9 _-]*)$/.exec(s);if(m){marker=m[1]!.trim();markerSeq++;}continue;}
    if(/^[A-Za-z]:/.test(s)){const v=/^V:\s*(\S+)/.exec(s);if(v)voice=v[1]!;continue;}
    if(voice!==voiceId)continue;
    let quoted=false,current='';
    for(const c of s){
      if(c==='"')quoted=!quoted;
      if(c!=='|'||quoted){current+=c;continue;}
      const multi=/^Z(\d*)$/.exec(current.trim());
      if(multi){for(let k=0;k<(multi[1]?Number(multi[1]):1);k++)enter();tie.open=false;}else{enter();parse(current);}
      current='';
    }
  }
  return {...h,notes,sections,total_bars:bar,warnings};
}

export function lyricSections(lyrics:string){
  const sections:Array<{label:string;lines:Array<{text:string;syllables:number}>}>=[];
  for(const raw of lyrics.replace(/\r\n/g,'\n').split('\n')){
    const text=raw.trim();if(!text)continue;const tag=/^\[([^\]]+)\]$/.exec(text);
    if(tag){sections.push({label:tag[1]!.trim(),lines:[]});continue;}
    if(!sections.length)sections.push({label:'',lines:[]});
    sections.at(-1)!.lines.push({text,syllables:(text.match(/\p{Script=Han}/gu)?.length??0)+(text.replace(/\p{Script=Han}/gu,' ').match(/[A-Za-z0-9']+/g)?.length??0)});
  }
  return sections;
}
const kind=(label:string)=>{const t=label.toLowerCase().replace(/[^a-z]/g,'');return t.startsWith('pre')?'prechorus':/^(hook|refrain)$/.test(t)?'chorus':t;};
const UNSUNG=new Set(['intro','outro','interlude','instrumental','solo','inst','break']);

/** Contiguous note groups per line: syllable-count mismatch costs, rests inside a line cost, rests at its edges
 * are rewarded. Lines of one section are adjacent; notes between sections may stay unassigned, free in unsung
 * sections (intro hums) and at `skip` cost each inside sung ones, so pickups join the following line. */
function alignLines(notes:ScoreNote[],skip:number[],lines:Array<{syllables:number;section:number;span:[number,number]}>,barUnits:number,beatUnits:number){
  const K=notes.length,L=lines.length,INF=Number.POSITIVE_INFINITY,skipped=[0];for(const w of skip)skipped.push(skipped.at(-1)!+w);
  const gap=(i:number)=>i<=0||i>=K?2:Math.min(2,Math.max(0,(notes[i]!.onset-notes[i-1]!.onset-notes[i-1]!.duration)/beatUnits));
  const dp=lines.map(()=>new Float64Array(K).fill(INF)),from=lines.map(()=>new Int32Array(K).fill(-1));
  // best[l][j]/bestAt[l][j]: cheapest end p<=j of line l, net of skipping notes p+1.. (added back per start).
  const best=lines.map(()=>new Float64Array(K)),bestAt=lines.map(()=>new Int32Array(K));
  for(let l=0;l<L;l++){
    const {syllables,section,span:[S,E]}=lines[l]!,same=l>0&&lines[l-1]!.section===section,s=Math.max(1,syllables);
    for(let j=0;j<K&&notes[j]!.onset<E;j++){
      let inside=0;
      for(let i=j;i>=0&&notes[i]!.onset>=S-barUnits;i--){
        if(i<j)inside+=0.75*gap(i+1);
        const prev=l===0?skipped[i]!:i===0?INF:same?dp[l-1]![i-1]!:best[l-1]![i-1]!+skipped[i]!;if(prev===INF)continue;
        const m=j-i+1,cost=prev+(m<s?s-m:0.35*(m-s))+inside-0.375*gap(i)-0.375*gap(j+1);
        if(cost<dp[l]![j]!){dp[l]![j]=cost;from[l]![j]=i;}
      }
    }
    for(let j=0;j<K;j++){const net=dp[l]![j]!-skipped[j+1]!,take=j===0||net<best[l]![j-1]!;best[l]![j]=take?net:best[l]![j-1]!;bestAt[l]![j]=take?j:bestAt[l]![j-1]!;}
  }
  if(!L||!K||best[L-1]![K-1]===INF)return null;
  const groups:Array<[number,number]>=[];let j=bestAt[L-1]![K-1]!;
  for(let l=L-1;l>=0;l--){const i=from[l]![j]!;groups.unshift([i,j]);if(l>0)j=lines[l-1]!.section===lines[l]!.section?i-1:bestAt[l-1]![i-1]!;}
  return {groups,cost:round(best[L-1]![K-1]!+skipped[K]!)};
}

export function buildSongScoreMap(abc:string,lyrics:string,voiceId='Vocal'){
  const score=scoreEvents(abc,voiceId),lyric=lyricSections(lyrics),secs=(units:number)=>round(units*score.unit_seconds);
  const sections=score.sections.map((s,index)=>({index,label:s.label,first_bar:s.first_bar,last_bar:s.last_bar,
    nominal_start_s:secs((s.first_bar-1)*score.bar_units),nominal_end_s:secs(s.last_bar*score.bar_units),lyric_section:null as number|null,match:null as string|null}));
  const sung=(s:typeof sections[number])=>score.notes.some(n=>n.bar>=s.first_bar&&n.bar<=s.last_bar);
  // Without `% section` markers every lyric section may use the whole score.
  const whole=sections.length===1&&!sections[0]!.label?sections[0]!:null;if(whole)whole.match='whole_score';
  let cursor=0;const matched:Array<typeof sections[number]|null>=lyric.map((ls,li)=>{
    if(!ls.lines.length)return null;if(whole)return whole;
    const rest=sections.slice(cursor),hit=rest.find(s=>kind(s.label)===kind(ls.label)&&sung(s))??rest.find(s=>sung(s)&&!UNSUNG.has(kind(s.label)));
    if(!hit)return null;hit.lyric_section=li;hit.match=kind(hit.label)===kind(ls.label)?'label':'order';cursor=hit.index+1;return hit;
  });
  const lines:MapLine[]=[];let n=0;
  lyric.forEach((ls,si)=>ls.lines.forEach((l,k)=>lines.push({line:++n,section:si,section_label:ls.label,line_in_section:k+1,text:l.text,syllables:l.syllables,state:matched[si]?'aligned':'unmatched'})));
  const sung_lines=lines.filter(l=>l.state==='aligned'),bars=(units:number)=>Math.floor(units/score.bar_units)+1;
  const lyricBars=(bar:number)=>sections.some(s=>s.lyric_section!==null&&s.first_bar<=bar&&bar<=s.last_bar)||whole!==null;
  const aligned=alignLines(score.notes,score.notes.map(n=>lyricBars(n.bar)?0.5:0),sung_lines.map(l=>{const s=matched[l.section]!;return {syllables:l.syllables,section:l.section,span:[(s.first_bar-1)*score.bar_units,s.last_bar*score.bar_units] as [number,number]};}),score.bar_units,score.beat_units);
  if(aligned)aligned.groups.forEach(([i,j],k)=>{const l=sung_lines[k]!,a=score.notes[i]!,b=score.notes[j]!,end=b.onset+b.duration,m=j-i+1;
    Object.assign(l,{notes:m,first_bar:a.bar,last_bar:bars(end-1e-6),nominal_start_s:secs(a.onset),nominal_end_s:secs(end),fit:m===l.syllables?'one_note_per_syllable':m>l.syllables?'more_notes_than_syllables':'fewer_notes_than_syllables'});});
  else for(const l of sung_lines){
    const s=matched[l.section]!,count=lyric[l.section]!.lines.length,width=(s.last_bar-s.first_bar+1)/count,first=s.first_bar+Math.floor((l.line_in_section-1)*width),last=Math.max(first,s.first_bar+Math.ceil(l.line_in_section*width)-1);
    Object.assign(l,{state:'even_split',first_bar:first,last_bar:last,nominal_start_s:secs((first-1)*score.bar_units),nominal_end_s:secs(last*score.bar_units)});
  }
  return {schema:'music-song-score-map-v1',abc_sha256:hash(abc),lyrics_sha256:hash(lyrics),voice:voiceId,meter:score.meter,unit:score.unit,bar_units:score.bar_units,
    tempo:score.tempo,bar_seconds:secs(score.bar_units),total_bars:score.total_bars,sections,lines,
    alignment:aligned?{method:'syllable_rest_alignment',cost:aligned.cost}:{method:sung_lines.length?'even_split_fallback':'none'},warnings:score.warnings,
    scope:'行到小节为音节数与休止的对齐估计，不是逐字或逐音符的演唱对齐；秒数为谱面名义时间，生成音频的实际起点需用人声分轨校准。'};
}

/** Fit audio = scale·nominal + offset by matching line starts to detected vocal phrase onsets. */
export function calibrateSongMap(map:SongScoreMap,phrases:Array<{start:number;end:number}>){
  const onsets=phrases.map(p=>p.start).sort((a,b)=>a-b),lines=map.lines.filter(l=>l.state==='aligned');
  requireValue(onsets.length>=2&&lines.length>=2,'校准需要至少两句已对齐歌词和两个人声乐句');
  const nearest=(t:number)=>{let lo=0,hi=onsets.length-1;while(lo<hi){const mid=(lo+hi)>>1;if(onsets[mid]!<t)lo=mid+1;else hi=mid;}return Math.min(Math.abs(onsets[lo]!-t),lo>0?Math.abs(onsets[lo-1]!-t):Infinity);};
  let fit={cost:Infinity,scale:1,offset:0};
  for(let a=-30;a<=30;a++)for(let b=-500;b<=500;b++){
    const scale=1+a*0.002,offset=b*0.02;let cost=0;
    for(const l of lines){cost+=Math.min(nearest(scale*l.nominal_start_s!+offset),1.5);if(cost>=fit.cost)break;}
    if(cost<fit.cost)fit={cost,scale,offset};
  }
  const rows=lines.map(l=>{const start=fit.scale*l.nominal_start_s!+fit.offset,residual=round(nearest(start));
    // Legato lines often merge into one detected phrase: the start then sits inside it, not on an onset.
    return {line:l.line,audio_start_s:round(start),audio_end_s:round(fit.scale*l.nominal_end_s!+fit.offset),residual_s:residual,
      match:residual<=0.5?'phrase_onset':phrases.some(p=>p.start<start&&start<p.end)?'inside_merged_phrase':'unmatched'};});
  const sorted=rows.map(r=>r.residual_s).sort((a,b)=>a-b),median=sorted[Math.floor(sorted.length/2)]!,within=rows.filter(r=>r.match==='phrase_onset').length/rows.length;
  // Legato choruses leave many lines without an onset of their own, so the grid is also judged by the onsets
  // it explains. Onsets well before the first line (count-in, breath noise) are not vocal phrases.
  const starts=rows.map(r=>r.audio_start_s),heard=onsets.filter(t=>t>=starts[0]!-2).map(t=>Math.min(...starts.map(s=>Math.abs(s-t))));
  const explained=heard.length?heard.filter(r=>r<=0.5).length/heard.length:0,covered=rows.filter(r=>r.match!=='unmatched').length/rows.length;
  const byLines=median<=0.35&&within>=0.6,byOnsets=heard.length>=Math.max(4,Math.ceil(rows.length/4))&&explained>=0.8&&covered>=0.9;
  return {state:byLines||byOnsets?'calibrated':'unreliable',scale:round(fit.scale),offset_s:round(fit.offset),median_residual_s:median,lines_within_0_5s:round(within),
    onsets_explained:round(explained),lines_covered:round(covered),criterion:byLines?'line_starts_on_onsets':byOnsets?'phrase_onsets_on_line_starts':null,lines:rows,
    method:'grid_fit_line_starts_to_vocal_phrase_onsets',scope:'只校准歌词行起点到人声乐句起点；不证明逐字对齐或演唱正确。'};
}

/** Energy-based phrase segments of a separated vocal stem (20 ms frames). */
export function detectVocalPhrases(path:string){
  const pcm=execFileSync(process.env.FFMPEG_PATH??'ffmpeg',['-v','error','-nostdin','-xerror','-i',path,'-map','0:a:0','-ac','1','-ar','16000','-f','f32le','-c:a','pcm_f32le','pipe:1'],{windowsHide:true,timeout:120000,maxBuffer:256*1024*1024});
  const hop=320,frames=Math.floor(pcm.length/4/hop),db=new Float64Array(frames);
  for(let f=0;f<frames;f++){let sum=0;for(let k=0;k<hop;k++){const v=pcm.readFloatLE((f*hop+k)*4);sum+=v*v;}db[f]=10*Math.log10(sum/hop+1e-12);}
  const threshold=Math.max([...db].sort((a,b)=>a-b)[Math.floor(frames*0.95)]!-25,-60),phrases:Array<{start:number;end:number}>=[];
  for(let f=0;f<frames;f++){if(db[f]!<threshold)continue;const t=f*0.02,last=phrases.at(-1);if(last&&t-last.end<0.25)last.end=t+0.02;else phrases.push({start:t,end:t+0.02});}
  return {phrases:phrases.filter(p=>p.end-p.start>=0.3).map(p=>({start:round(p.start,2),end:round(p.end,2)})),threshold_dbfs:round(threshold,1),frame_seconds:0.02,sample_rate:16000};
}

/** Re-verify a saved song-map against the parent score, lyrics and its vocal stem; returns its calibration. */
export function verifySavedSongMap(saved:any,map:SongScoreMap){
  requireValue(saved?.schema==='music-song-score-map-v1'&&saved.abc_sha256===map.abc_sha256&&saved.lyrics_sha256===map.lyrics_sha256,'song-map不属于父版原谱和歌词');
  requireValue(JSON.stringify(saved.lines)===JSON.stringify(map.lines),'song-map歌词行与重新计算结果不一致');
  const audio=source(saved.calibration?.vocal_audio),detected=detectVocalPhrases(audio.path);
  requireValue(JSON.stringify(detected.phrases)===JSON.stringify(saved.calibration.detection?.phrases),'song-map人声乐句与分轨重新检测结果不一致');
  const calibration=calibrateSongMap(map,detected.phrases);
  requireValue(JSON.stringify(calibration.lines)===JSON.stringify(saved.calibration.lines),'song-map校准结果被改动');
  return {...calibration,vocal_audio_sha256:saved.calibration.vocal_audio.sha256,source:'declared_vocal_stem'};
}

function source(ref:any){
  requireValue(ref&&typeof ref.path==='string'&&/^[a-f0-9]{64}$/.test(ref.sha256),'需要实际文件路径和SHA256');
  const path=resolve(ref.path),bytes=readFileSync(path);requireValue(hash(bytes)===ref.sha256,'源文件SHA改变：'+path);return {path,bytes};
}
const SONG_MAP_KEYS=new Set(['plan_bundle','abc','lyrics','vocal_audio']);
/** CLI: {plan_bundle|abc, lyrics?, vocal_audio?}. Lyrics default to the plan's own request. A read: it writes nothing and refuses any other key
 * (output_path, which wrote the map to a new file, was removed on 2026-11-07; the map is the stdout). */
export function songMapCommand(input:any){
  requireValue(input&&typeof input==='object'&&!Array.isArray(input),'输入必须是 JSON 对象');
  const unknown=Object.keys(input).filter(key=>!SONG_MAP_KEYS.has(key));
  requireValue(!unknown.length,`不认识的字段：${unknown.join('、')}。song-map 只读，只接受 plan_bundle、abc、lyrics、vocal_audio；不写文件（output_path 已去掉），映射就是 stdout`);
  let abc:string,lyrics=input.lyrics;
  if(input.plan_bundle){const members=inspectRevisionParentPlan(source(input.plan_bundle).bytes).members;abc=members.get('score.abc')!.toString('utf8');lyrics??=JSON.parse(members.get('plan.json')!.toString('utf8')).request.lyrics;}
  else abc=source(input.abc).bytes.toString('utf8');
  requireValue(typeof lyrics==='string'&&lyrics.trim(),'需要实际提交的完整歌词');
  const map:any=buildSongScoreMap(abc,lyrics);
  if(input.vocal_audio){const audio=source(input.vocal_audio),detected=detectVocalPhrases(audio.path);map.calibration={...calibrateSongMap(map,detected.phrases),vocal_audio:{path:audio.path,sha256:input.vocal_audio.sha256},detection:detected};}
  return map;
}
