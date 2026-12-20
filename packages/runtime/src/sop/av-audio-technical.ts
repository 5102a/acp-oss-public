import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync,writeFileSync,readFileSync,statSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join,resolve,sep,basename } from 'node:path';
import { ffmpeg } from '../media/ff.ts';
import { measureS16lePcm } from './pcm-signal-metrics.ts';
import type { LoadedSopArtifact } from './source-reader.ts';
type Signal=ReturnType<typeof measureS16lePcm>;
type Decoded={has_audio:boolean;container_duration_sec:number;audio_stream_duration_sec:number|null;sample_rate_hz:number|null;channels:number|null;decoded_pcm_sha256:string|null;signal:Signal|null};
export type SopAvAudioExpected={stage:'V1'|'E1';audio_mode:'h3_native'|'original_audio'|'silent'|'has_audio';duration_sec:number;fps:number;sample_rate_hz?:number;channels?:number};
export type SopAvAudioTechnicalReport={schema:'sop-av-audio-technical-v1';stage:'V1'|'E1';material_id:string;source_sha256:string;decoded_pcm_sha256:string|null;has_audio:boolean;full_decode:boolean;duration_sec:number|null;container_duration_sec:number;audio_stream_duration_sec:number|null;sample_rate_hz:number|null;channels:number|null;sample_frames:number|null;all_samples_finite:true;finite_sample_scope:'decoded_s16le';peak_dbfs:number|null;rms_dbfs:number|null;clipped_sample_fraction:number|null;silent_window_fraction:number|null;all_silent:boolean|null;method:'original_rate_channels_full_int16_pcm';severe_clipping_sample_fraction_limit:0.01;listening_evidence:false;checks:{check_id:string;passed:boolean;evidence:string}[]};
const hash=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
// Only decoded signal facts are cached. Every call independently rechecks source
// bytes and all expected specs; no authorship, admission or listening is cached.
const signalCache=new Map<string,Promise<Decoded>>();
async function decode(source:Buffer):Promise<Decoded>{
 const dir=mkdtempSync(join(tmpdir(),'acp-sop-av-audio-'));
 try{
  const input=join(dir,'source.mp4'),pcm=join(dir,'full.s16le');writeFileSync(input,source);
  const raw=execFileSync('ffprobe',['-v','error','-protocol_whitelist','file,pipe','-f','mov','-show_streams','-show_format','-of','json',input],{encoding:'utf8',windowsHide:true,timeout:120000,maxBuffer:1024*1024}),info=JSON.parse(raw),video=info.streams?.filter((s:any)=>s.codec_type==='video'),audio=info.streams?.filter((s:any)=>s.codec_type==='audio');
  const duration=Number(info.format?.duration);
  if(video?.length!==1||!Array.isArray(audio)||audio.length>1||!Number.isFinite(duration)||duration<=0)throw Error('SOP_AV_AUDIO_METADATA_AMBIGUOUS_OR_INVALID');
  if(duration>300)throw Error('SOP_AV_AUDIO_FULL_DECODE_CAPACITY_EXCEEDED_NO_TRUNCATION');
  if(!audio.length)return{has_audio:false,container_duration_sec:duration,audio_stream_duration_sec:null,sample_rate_hz:null,channels:null,decoded_pcm_sha256:null,signal:null};
  const rate=Number(audio[0].sample_rate),channels=Number(audio[0].channels),streamDuration=audio[0].duration===undefined?null:Number(audio[0].duration);
  if(!Number.isSafeInteger(rate)||rate<=0||!Number.isSafeInteger(channels)||channels<=0||streamDuration!==null&&(!Number.isFinite(streamDuration)||streamDuration<=0))throw Error('SOP_AV_AUDIO_RATE_CHANNELS_INVALID');
  if(rate*channels*duration*4>128*1024*1024)throw Error('SOP_AV_AUDIO_FULL_DECODE_CAPACITY_EXCEEDED_NO_TRUNCATION');
  await ffmpeg(['-v','error','-xerror','-protocol_whitelist','file,pipe','-f','mov','-i',input,'-map','0:a:0','-vn','-c:a','pcm_s16le','-f','s16le',pcm],{timeoutMs:120000});
  if(statSync(pcm).size>128*1024*1024)throw Error('SOP_AV_AUDIO_PCM_CAPACITY_EXCEEDED_NO_TRUNCATION');
  const bytes=readFileSync(pcm),signal=measureS16lePcm(bytes,rate,channels);
  return{has_audio:true,container_duration_sec:duration,audio_stream_duration_sec:streamDuration,sample_rate_hz:rate,channels,decoded_pcm_sha256:hash(bytes),signal};
 }finally{const target=resolve(dir);if(target.startsWith(resolve(tmpdir())+sep)&&basename(target).startsWith('acp-sop-av-audio-'))rmSync(target,{recursive:true,force:true});}
}
/** Full original audio-track signal audit only. Retain the actual MP4 for OMP;
 * this report cannot substitute listening, voice, dialogue or lip-sync review. */
export async function probeSopAvAudioArtifact(artifact:LoadedSopArtifact,expected:SopAvAudioExpected):Promise<SopAvAudioTechnicalReport>{
 if(!artifact.source_verified||artifact.mime_type!=='video/mp4'||hash(artifact.bytes)!==artifact.ref.sha256||artifact.bytes.length<12||artifact.bytes.toString('ascii',4,8)!=='ftyp')throw Error('SOP_AV_AUDIO_SOURCE_INVALID');
 if(!['V1','E1'].includes(expected.stage)||!['h3_native','original_audio','silent','has_audio'].includes(expected.audio_mode)||!Number.isFinite(expected.duration_sec)||expected.duration_sec<=0||!Number.isFinite(expected.fps)||expected.fps<=0||[expected.sample_rate_hz,expected.channels].some(n=>n!==undefined&&(!Number.isSafeInteger(n)||n<=0)))throw Error('SOP_AV_AUDIO_EXPECTED_SPEC_INVALID');
 const key=artifact.ref.sha256;let task=signalCache.get(key);
 if(!task){task=decode(artifact.bytes);signalCache.set(key,task);if(signalCache.size>128)signalCache.delete(signalCache.keys().next().value!);task.catch(()=>{if(signalCache.get(key)===task)signalCache.delete(key);});}
 const facts=await task,signal=facts.signal,rate=facts.sample_rate_hz,decodedDuration=signal&&rate?signal.sample_frames/rate:null,tolerance=1/expected.fps+0.01;
 const checks:SopAvAudioTechnicalReport['checks']=[];
 const add=(check_id:string,passed:boolean,evidence:string)=>checks.push({check_id,passed,evidence});
 add('locked_container_duration',Math.abs(facts.container_duration_sec-expected.duration_sec)<=tolerance,`${facts.container_duration_sec}s vs ${expected.duration_sec}s; tolerance=${tolerance}`);
 add('required_audio_present',expected.audio_mode==='silent'||facts.has_audio,`audio_mode=${expected.audio_mode}; actual_audio_streams=${facts.has_audio?1:0}`);
 if(signal&&rate&&decodedDuration!==null){
  add('full_original_rate_channels_decode',signal.sample_frames>0,`${artifact.ref.sha256}→${facts.decoded_pcm_sha256}; ${signal.sample_frames} frames/${rate}Hz/${facts.channels}channels; no resampling/channel conversion`);
  add('locked_rate_channels',(expected.sample_rate_hz===undefined||expected.sample_rate_hz===rate)&&(expected.channels===undefined||expected.channels===facts.channels),`actual=${rate}Hz/${facts.channels}channels; locked=${expected.sample_rate_hz??'original'}/${expected.channels??'original'}`);
  // AAC may expose one codec frame of end padding after full decoding. This
  // allowance is explicit; use the larger of it and the video-frame bound.
  const audioTolerance=Math.max(tolerance,1024/rate+1/rate);
  add('full_audio_duration',Math.abs(decodedDuration-expected.duration_sec)<=audioTolerance&&Math.abs(decodedDuration-facts.container_duration_sec)<=audioTolerance&&(facts.audio_stream_duration_sec===null||Math.abs(decodedDuration-facts.audio_stream_duration_sec)<=audioTolerance),`PCM=${decodedDuration}s; stream=${facts.audio_stream_duration_sec}; container=${facts.container_duration_sec}s; frozen=${expected.duration_sec}s; tolerance=${audioTolerance}s`);
  add('nonzero_signal',expected.audio_mode==='silent'||!signal.all_silent,`all_pcm_samples_zero=${signal.all_silent}; signal metrics are not listening evidence`);
  add('no_severe_clipping',signal.clipped_sample_fraction<=0.01,`fraction(|s16le/32768|>=0.999)=${signal.clipped_sample_fraction}; hard limit=0.01`);
 }
 return{schema:'sop-av-audio-technical-v1',stage:expected.stage,material_id:artifact.ref.material_id,source_sha256:artifact.ref.sha256,decoded_pcm_sha256:facts.decoded_pcm_sha256,has_audio:facts.has_audio,full_decode:facts.has_audio,duration_sec:decodedDuration,container_duration_sec:facts.container_duration_sec,audio_stream_duration_sec:facts.audio_stream_duration_sec,sample_rate_hz:rate,channels:facts.channels,sample_frames:signal?.sample_frames??null,all_samples_finite:true,finite_sample_scope:'decoded_s16le',peak_dbfs:signal?.peak_dbfs??null,rms_dbfs:signal?.rms_dbfs??null,clipped_sample_fraction:signal?.clipped_sample_fraction??null,silent_window_fraction:signal?.silent_window_fraction??null,all_silent:signal?.all_silent??null,method:'original_rate_channels_full_int16_pcm',severe_clipping_sample_fraction_limit:0.01,listening_evidence:false,checks};
}
