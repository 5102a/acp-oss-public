/** Objective supporting measurements, never a substitute for listening. */
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {readFileSync,writeFileSync,existsSync,readdirSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {musicRubricReviewsLyrics} from '@acp/contract';
const hash=(b:Buffer|string)=>createHash('sha256').update(b).digest('hex');
const json=(p:string)=>JSON.parse(readFileSync(p,'utf8'));
function check(v:unknown,m:string):asserts v{if(!v)throw Error(m);}
export function measureEnergyWindows(pcm:Buffer,rate:number,channels:number,seconds=5){
 check(Number.isInteger(rate)&&rate>0&&Number.isInteger(channels)&&channels>0&&Number.isFinite(seconds)&&seconds>0,'Invalid PCM layout');
 check(pcm.length>0&&pcm.length%(4*channels)===0,'Incomplete PCM frames');
 const frames=pcm.length/(4*channels),step=Math.max(1,Math.round(rate*seconds)),windows=[];
 for(let start=0;start<frames;start+=step){const end=Math.min(frames,start+step);let sum=0,peak=0;
  for(let i=start*channels;i<end*channels;i++){const v=pcm.readFloatLE(i*4);check(Number.isFinite(v),'Nonfinite PCM');sum+=v*v;peak=Math.max(peak,Math.abs(v));}
  const rms=Math.sqrt(sum/((end-start)*channels));windows.push({start:start/rate,end:end/rate,rms_dbfs:rms>0?20*Math.log10(rms):null,peak_dbfs:peak>0?20*Math.log10(peak):null});
 }return windows;
}
export function repeatedLyricLines(text:string){
 const lines=text.split(/\r?\n/).map(s=>s.normalize('NFKC').replace(/\[[^\]]*\]/g,'').replace(/[\p{P}\p{Z}\s]/gu,'')).filter(Boolean);
 const counts=new Map<string,{count:number;positions:number[];longest_run:number}>();let previous='',run=0;
 lines.forEach((line,i)=>{run=line===previous?run+1:1;previous=line;const item=counts.get(line)??{count:0,positions:[],longest_run:0};item.count++;item.positions.push(i+1);item.longest_run=Math.max(item.longest_run,run);counts.set(line,item);});
 return {nonempty_lines:lines.length,repeated_line_instances:[...counts.values()].reduce((n,v)=>n+Math.max(0,v.count-1),0),groups:[...counts].filter(([,v])=>v.count>1).map(([line,v])=>({line,...v})),scope:'逐行文本计数；不确定转录不证明实际唱词；不推算演唱秒数或无意义重复'};
}
/** Physical channel statistics, not perceived width, masking or emotion. */
export function measureMusicChannelRelations(pcm:Buffer,rate:number,channels:number){
 check([1,2].includes(channels)&&Number.isInteger(rate)&&rate>0&&pcm.length>0&&pcm.length%(4*channels)===0,'Invalid channel PCM');
 const frames=pcm.length/(4*channels),sums=Array(channels).fill(0),powers=Array(channels).fill(0),peaks=Array(channels).fill(0);
 let cross=0,midPower=0,sidePower=0,foldPeak=0;
 for(let i=0;i<frames;i++){
  const left=pcm.readFloatLE(i*channels*4),right=channels===2?pcm.readFloatLE((i*channels+1)*4):0;
  check(Number.isFinite(left)&&Number.isFinite(right),'Nonfinite PCM');
  for(let c=0;c<channels;c++){const x=c===0?left:right;sums[c]+=x;powers[c]+=x*x;peaks[c]=Math.max(peaks[c],Math.abs(x));}
  if(channels===2){const mid=(left+right)/2,side=(left-right)/2;cross+=left*right;midPower+=mid*mid;sidePower+=side*side;foldPeak=Math.max(foldPeak,Math.abs(mid));}
 }
 const db=(x:number)=>x>0?20*Math.log10(x):null;
 const per_channel=powers.map((power,c)=>{const rms=Math.sqrt(power/frames);return {channel:c+1,rms_dbfs:db(rms),sample_peak_dbfs:db(peaks[c]),crest_factor_db:rms>0?db(peaks[c]/rms):null,dc_mean:sums[c]/frames};});
 const vars=powers.map((p,c)=>p-sums[c]*sums[c]/frames),den=channels===2?Math.sqrt(Math.max(0,vars[0]!)*Math.max(0,vars[1]!)):0;
 const correlation=den>0?Math.max(-1,Math.min(1,(cross-sums[0]*sums[1]/frames)/den)):null;
 return {scope:'full_decoded_pcm',duration_sec:frames/rate,per_channel,stereo_correlation:channels===2?correlation:null,
  mid_rms_dbfs:channels===2?db(Math.sqrt(midPower/frames)):null,side_rms_dbfs:channels===2?db(Math.sqrt(sidePower/frames)):null,
  mono_fold_sample_peak_dbfs:channels===2?db(foldPeak):null,
  flags:correlation!==null&&correlation<0?['negative_correlation_listen_to_mono_fold']:[],
  limitation:'相关性、峰均比和Mid/Side是物理统计，不判定声像好坏、混响远近、遮蔽或演唱情绪；负相关只提示单声道试听。'};
}
export const MUSIC_GENERATION_QUALITY_POLICY={
 default_creation_workflow:{schema:'yue2-review-before-local-edit-v1',initial_cot:'full',initial_score_source:'native_yue2_plan',
   initial_stage:'generate_complete_draft',review_before_revision:true,revision_requires:'verified_whole_audio_review_with_localized_issue',
   revision_scope:'declared_voice_and_bar_ranges',preserve_accepted_material:true,stop_when_acceptable:true,
   retain:['original_score','version_scores','version_audio','version_vocals','version_instrumentals','final_mix','final_master','native_artifacts','review_and_revision_evidence'],
   commands:{revision:'music-eval revision-preflight',archive:'music-eval production-archive',master:'music-eval mix-master'}},
 schema:'music-generation-quality-policy-v1',default:'highest_supported_verified',
 policy:'正式音乐优先品质，禁止为省时默认降低生成质量。使用当前模型已接通并验证的最高品质方案；更大的数值或更贵GPU不自动等于更好。',
 yue2_native_baseline:{cot:'full',quantization:'none',model_dtype:'bfloat16',vae_dtype:'float32',decoder_release:'standard',ode_steps:32,ode_method:'midpoint',context:24576,cfg_scale:1},
 output:{native_sample_rate:48000,channels:2,lossless_master_min_bits:24,mp3:'仅供试听；不能作为无损母带或音质提升证明'},
 forbidden_automatic_downgrades:['reduced ODE steps','INT8/FP8 quantization without validated exception','legacy decoder for final listening','short token cap to force duration','lossy intermediate master','post-upsample described as generated quality'],
 tuning:'CFG/temperature/top-p/repetition penalty调节服从性、多样性和重复风险，不是递增质量档。没有该版本官方高质量上限与同条件实听证据，不盲拉到最大值。',
 resources:'优先可容纳完整配置的已验证云端实例。CPU offload影响驻留和速度，不自动代表音质降低。显存不足应调整资源，不静默降质量。',
 evidence:'保存请求参数与实际config/models/result回执；供应商未暴露或未证明生效的参数记unknown，不写最高品质已实现。',
 sources:['https://github.com/T8mars/Comfyui-YuE2-T8','https://github.com/pytraveler/YuE2-ComfyUI']
} as const;
export function auditGenerationQuality(config:any){
 const expected=MUSIC_GENERATION_QUALITY_POLICY.yue2_native_baseline;
 const actual={...config,...config.generation};
 const checks=Object.entries(expected).map(([field,want])=>({field,expected:want,actual:actual[field]??null,state:actual[field]===undefined?'unknown':actual[field]===want?'matches_baseline':'needs_review'}));
 return {policy:MUSIC_GENERATION_QUALITY_POLICY,checks,state:checks.every(c=>c.state==='matches_baseline')?'baseline_parameters_match':'needs_review',audio_quality_verified:false,highest_possible_quality_proven:false};
}
export function auditSongDevelopment(root:string,input:{track_id?:string}={}){
 root=resolve(root);const manifestPath=join(root,'manifest.json'),manifest=json(manifestPath),qc=json(join(root,'qc.json'));
 check(qc.manifest_sha256===hash(readFileSync(manifestPath)),'QC manifest changed');
 const tracks=manifest.tracks.filter((t:any)=>!input.track_id||t.id===input.track_id);check(tracks.length>0,'Unknown track');
 const results=tracks.map((t:any)=>{
  check(hash(readFileSync(t.path))===t.sha256,'Audio source changed');const q=qc.tracks.find((x:any)=>x.id===t.id);check(q?.status==='measured'&&q.source_sha256===t.sha256,'Need full bound QC');
  const pcm=execFileSync(process.env.FFMPEG_PATH??'ffmpeg',['-v','error','-nostdin','-xerror','-i',t.path,'-map','0:a:0','-f','f32le','-c:a','pcm_f32le','pipe:1'],{windowsHide:true,timeout:120000,maxBuffer:256*1024*1024});
  check(pcm.length===q.frames*q.channels*4,'Full audio sample count changed');
  const windows=measureEnergyWindows(pcm,q.sample_rate,q.channels),reviews=[];
  const channel_relations=measureMusicChannelRelations(pcm,q.sample_rate,q.channels);
  for(const name of existsSync(join(root,'reviews'))?readdirSync(join(root,'reviews')):[]){const p=join(root,'reviews',name,'result.json'),i=join(root,'reviews',name,'intent.json');if(!existsSync(p)||!existsSync(i))continue;
   const r=json(p),intent=json(i),item=intent.items.find((v:any)=>v.track_id===t.id);if(!item)continue;
   check(r.manifest_sha256===hash(readFileSync(manifestPath))&&item.original_sha256===t.sha256,'Review source mismatch');
   const reply=join(root,'reviews',name,'reply.txt'),session=join(root,'reviews',name,'session.json');check(hash(readFileSync(reply))===r.reply_sha256&&hash(readFileSync(session))===r.session_sha256,'Review bytes changed');
   const observed=r.observation.tracks.find((v:any)=>v.label===item.label);check(observed,'Missing observation');
   // v7 listening does not transcribe lyrics (no heard_lyrics): nothing to count, stated instead of inferred.
   if(r.observation.schema==='song-listening-review-v2'&&!musicRubricReviewsLyrics(r.observation.rubric_version)){reviews.push({review_id:name,source:{path:p,sha256:hash(readFileSync(p))},text_metrics:null,evidence_level:'该听审按不审歌词的评分标准进行，没有模型歌词转录，不做文本重复统计'});continue;}
   reviews.push({review_id:name,source:{path:p,sha256:hash(readFileSync(p))},text_metrics:repeatedLyricLines(observed.heard_lyrics),evidence_level:'已存模型转录文本统计；完整传输验证须同时查看music-eval report'});
  }
  return {track_id:t.id,audio_sha256:t.sha256,duration_sec:q.duration_sec,energy_windows_seconds:5,energy_windows:windows,channel_relations,authored_text:repeatedLyricLines(t.lyrics),observed_text:reviews,vocal_occupancy:null,instrumental_windows:null,climax_times:null,reason_unmeasured:'没有绑定的逐段人声/结构标注，不能由RMS或数字静音推算BGM、人声比例或高潮。',score:null};
 });
 const report={schema:'song-development-measurements-v1',manifest_sha256:hash(readFileSync(manifestPath)),tracks:results,approval_authority:false,limitations:['RMS是物理能量，不是情绪/高潮或感知响度。','文本重复不等于音乐无效重复；必须听到时间窗内的发展或停滞。','无声检测不能识别只有伴奏的空档；缺少有效观察时不给人声密度分数。']};
 writeFileSync(join(root,'development-measurements.json'),JSON.stringify(report,null,2));return report;
}
