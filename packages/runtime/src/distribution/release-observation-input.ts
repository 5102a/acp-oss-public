import {readFileSync,writeFileSync,mkdirSync,existsSync,statSync,readdirSync,unlinkSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import type {ReleaseTimeAnchor} from '@acp/contract';
import type {Store} from '../db.ts';
import {runTool,measureLoudness} from '../features/video/media/mv-verify.ts';
import {saveReleaseRecord,loadReleaseRecord} from './release-record.ts';
const hash=(bytes:Buffer|string)=>createHash('sha256').update(bytes).digest('hex');
const tool=(args:string[])=>runTool('ffmpeg',['-y','-hide_banner','-nostdin','-v','error',...args],{lowPriority:true});
export type ObservationWindow={index:number;start_seconds:number;end_seconds:number;audio_path:string|null;audio_sha256:string|null;audio_samples:[number,number]|null;video_path:string|null;video_sha256:string|null;video_frames:[number,number]|null;anchors:Array<ReleaseTimeAnchor&{path:string}>};
export type ObservationInput={source_sha256:string;duration_seconds:number;sample_rate:number;channels:number;decoded_samples:number;pcm_sha256:string|null;frame_count:number;video_frames_sha256:string|null;loudness:Awaited<ReturnType<typeof measureLoudness>>|null;windows:ObservationWindow[];audio_controls:ObservationWindow[]};
const active=new Map<string,Promise<ObservationInput>>();
async function frameHashes(path:string){return (await tool(['-i',path,'-map','0:v:0','-an','-f','framemd5','-'])).stdout.split(/\r?\n/).filter(s=>s&&!s.startsWith('#')).map(s=>s.split(',').at(-1)!.trim());}
/** All source samples and decoded video frames are accounted for; originals are never rewritten. */
export async function prepareObservationInput(store:Store,folder:string,path:string,sourceSha:string,duration:number):Promise<ObservationInput>{
 const root=join(folder,'observation-inputs','windows-v4',sourceSha),cache=join(root,'manifest.json'),key=cache;
 const previous=active.get(key);if(previous)return previous;
 const work=(async()=>{
  if(hash(readFileSync(path))!==sourceSha)throw Error('SOURCE_INTEGRITY');
  if(existsSync(cache)){const input=loadReleaseRecord(store,cache) as ObservationInput;for(const w of [...input.windows,...input.audio_controls])for(const f of [...w.anchors,...(w.audio_path?[{path:w.audio_path,sha256:w.audio_sha256}]:[]),...(w.video_path?[{path:w.video_path,sha256:w.video_sha256}]:[])])if(!f.path||!existsSync(f.path)||hash(readFileSync(f.path))!==f.sha256)throw Error('WINDOW_INPUT_INTEGRITY');return input;}
  mkdirSync(root,{recursive:true});
  const info=JSON.parse((await runTool('ffprobe',['-v','error','-show_streams','-show_format','-of','json',path])).stdout),audio=info.streams.find((s:any)=>s.codec_type==='audio'),video=info.streams.find((s:any)=>s.codec_type==='video');
  const sample_rate=audio?Number(audio.sample_rate):0,channels=audio?Number(audio.channels):0;
  // shortcut: offset audio requires timeline-aware padding; reject rather than invent synchronization.
  if(audio&&Math.abs(Number(audio.start_time??info.format.start_time??0)-Number(info.format.start_time??0))>1/sample_rate)throw Error('AUDIO_TIMELINE_OFFSET_UNSUPPORTED');
  const pcmPath=join(root,'source.s32');let pcm:Buffer=Buffer.alloc(0);
  if(audio){await tool(['-i',path,'-map','0:a:0','-c:a','pcm_s32le','-f','s32le','-fs','536870913',pcmPath]);if(statSync(pcmPath).size>536870912)throw Error('DECODED_AUDIO_LIMIT');pcm=readFileSync(pcmPath);if(!sample_rate||!channels||pcm.length%(channels*4))throw Error('PCM_LAYOUT');}
  const decoded_samples=audio?pcm.length/(channels*4):0,windows:ObservationWindow[]=[],frameTimes:number[]=[],allFrameHashes:string[]=[];
  if(video){
   const frames=JSON.parse((await runTool('ffprobe',['-v','error','-select_streams','v:0','-show_entries','frame=best_effort_timestamp_time','-of','json',path])).stdout).frames;
   const origin=Number(info.format.start_time??0);for(const f of frames){const time=Number(f.best_effort_timestamp_time)-origin;if(!Number.isFinite(time)||time<0||time>duration)throw Error('FRAME_TIMESTAMP_RANGE');frameTimes.push(time);}
   allFrameHashes.push(...await frameHashes(path));if(!frameTimes.length||frameTimes.length!==allFrameHashes.length)throw Error('SOURCE_FRAME_COUNT');
   await tool(['-i',path,'-map','0:v:0','-an','-c:v','copy','-avoid_negative_ts','disabled','-f','segment','-segment_time','6','-reset_timestamps','1',join(root,'video-%04d.mp4')]);
   let offset=0;for(const name of readdirSync(root).filter(n=>/^video-\d+\.mp4$/.test(n)).sort()){
    const video_path=join(root,name),hashes=await frameHashes(video_path),end=offset+hashes.length;if(!hashes.length||hashes.some((h,i)=>h!==allFrameHashes[offset+i]))throw Error('VIDEO_FRAME_INTEGRITY');
    const times=JSON.parse((await runTool('ffprobe',['-v','error','-select_streams','v:0','-show_entries','frame=best_effort_timestamp_time','-of','json',video_path])).stdout).frames.map((f:any)=>Number(f.best_effort_timestamp_time)),start=offset===0?0:frameTimes[offset]!;if(times.length!==hashes.length||times.some((t:number,i:number)=>Math.abs(t-(frameTimes[offset+i]!-start))>0.00001))throw Error('VIDEO_TIMELINE_INTEGRITY');
    windows.push({index:windows.length,start_seconds:offset===0?0:frameTimes[offset]!,end_seconds:end===frameTimes.length?duration:frameTimes[end]!,audio_path:null,audio_sha256:null,audio_samples:null,video_path,video_sha256:hash(readFileSync(video_path)),video_frames:[offset,end],anchors:[]});offset=end;
   }if(offset!==frameTimes.length)throw Error('VIDEO_COVERAGE_GAP');
  }else{for(let start=0;start<duration;start+=30)windows.push({index:windows.length,start_seconds:start,end_seconds:Math.min(duration,start+30),audio_path:null,audio_sha256:null,audio_samples:null,video_path:null,video_sha256:null,video_frames:null,anchors:[]});}
  const writeAudio=async(w:ObservationWindow,from:number,to:number,label:string)=>{
   const part=pcm.subarray(from*channels*4,to*channels*4),raw=join(root,label+'.s32'),out=join(root,label+'.wav');writeFileSync(raw,part);await tool(['-f','s32le','-ar',String(sample_rate),'-ac',String(channels),'-i',raw,'-c:a','pcm_s32le',out]);
   const back=join(root,label+'-verify.s32');await tool(['-i',out,'-c:a','pcm_s32le','-f','s32le',back]);if(hash(readFileSync(back))!==hash(part))throw Error('WINDOW_PCM_INTEGRITY');unlinkSync(raw);unlinkSync(back);w.audio_path=out;w.audio_sha256=hash(readFileSync(out));w.audio_samples=[from,to];return part;
  };
  const joined=createHash('sha256');let sampleOffset=0;
  for(const w of windows){
   if(audio){const end=w.index===windows.length-1?decoded_samples:Math.min(decoded_samples,Math.round(w.end_seconds*sample_rate));joined.update(await writeAudio(w,sampleOffset,end,'audio-'+w.index));sampleOffset=end;}
   if(w.video_frames){const [start,end]=w.video_frames,indices=[...new Set([start,Math.floor((start+end-1)/2),end-1])];await tool(['-i',path,'-vf','select='+indices.map(i=>'eq(n\\,'+i+')').join('+')+',scale=min(512\\,iw):-2','-fps_mode','passthrough','-frames:v',String(indices.length),join(root,'anchor-'+w.index+'-%d.png')]);for(let i=0;i<indices.length;i++){const path=join(root,'anchor-'+w.index+'-'+(i+1)+'.png'),frame_index=indices[i]!;w.anchors.push({id:'frame_'+frame_index,frame_index,time_seconds:frameTimes[frame_index]!,sha256:hash(readFileSync(path)),path});}}
  }
  const pcm_sha256=audio?hash(pcm):null;if(audio&&(sampleOffset!==decoded_samples||joined.digest('hex')!==pcm_sha256))throw Error('AUDIO_COVERAGE_GAP');
  const audio_controls:ObservationWindow[]=[];
  if(video&&audio){let from=0;for(let start=0;start<duration;start+=30){const end_seconds=Math.min(duration,start+30),to=end_seconds===duration?decoded_samples:Math.min(decoded_samples,Math.round(end_seconds*sample_rate));const w:ObservationWindow={index:audio_controls.length,start_seconds:start,end_seconds,audio_path:null,audio_sha256:null,audio_samples:null,video_path:null,video_sha256:null,video_frames:null,anchors:[]};await writeAudio(w,from,to,'audio-control-'+w.index);audio_controls.push(w);from=to;}}
  if(audio)unlinkSync(pcmPath);
  const input:ObservationInput={source_sha256:sourceSha,duration_seconds:duration,sample_rate,channels,decoded_samples,pcm_sha256,frame_count:allFrameHashes.length,video_frames_sha256:video?hash(allFrameHashes.join('\n')):null,loudness:audio?await measureLoudness(path):null,windows,audio_controls};saveReleaseRecord(store,cache,input);return input;
 })();active.set(key,work);try{return await work;}finally{active.delete(key);}
}
