import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { copyFileSync, existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { PlatformError, H3MotionGeometryInput, H3MotionPreprocessInput, assertH3RGBMotionSingleSegment } from "@acp/contract";
import { ffmpeg } from "./ff.ts";
import { mediaFileSHA, productionFile } from "./production-media.ts";

const run = promisify(execFile);
function fail(message:string):never { throw new PlatformError("VALIDATION_FAILED",message,"修正冻结配置或素材；本工具不提交推理，不修改原文件。",422); }
export function assertMotionSize(width:number,height:number,diagnostic=false) {
  const standard=width*9===height*16||width*16===height*9,near=Math.abs(width/height/(width>height?16/9:9/16)-1)<=.02;
  if(width%32||height%32||(!standard&&!(diagnostic&&near)))fail("输出须严格16:9或9:16，宽高均为32像素倍数；已授权诊断可用偏差2%内比例");
}
function defaultCrop(width:number,height:number,ratio:"16:9"|"9:16") {
  const [rw,rh]=ratio==="16:9"?[16,9] as const:[9,16] as const;
  let k=Math.min(Math.floor(width/rw),Math.floor(height/rh));k-=k%2;
  if(k<2)fail("源视频太小，无法生成偶数尺寸的标准比例裁切框");
  const w=rw*k,h=rh*k;
  return {x:Math.floor((width-w)/4)*2,y:Math.floor((height-h)/4)*2,width:w,height:h};
}
export function resolveMotionGeometry(raw:unknown) {
  const input=H3MotionGeometryInput.parse(raw);
  if(input.width===input.height && !input.aspect)fail("方形视频须明确选择16:9或9:16");
  const ratio=input.aspect??(input.width>input.height?"16:9":"9:16");
  const estimate=Math.sqrt(input.target_megapixels*1e6/(512*288));
  const candidates=[Math.max(1,Math.floor(estimate)),Math.max(1,Math.ceil(estimate))];
  const k=candidates.sort((a,b)=>Math.abs(a*a*512*288-input.target_megapixels*1e6)-Math.abs(b*b*512*288-input.target_megapixels*1e6))[0]!;
  const width=(ratio==="16:9"?512:288)*k,height=(ratio==="16:9"?288:512)*k;
  if(Math.max(width,height)>8192)fail("该像素目标超出规划尺寸上限");
  const actual=width*height/1e6;
  return {aspect:ratio,target_megapixels:input.target_megapixels,output_size:{width,height},actual_megapixels:actual,
    reference_size:{width,height},crop:defaultCrop(input.width,input.height,ratio),
    pixel_difference_fraction:(actual-input.target_megapixels)/input.target_megapixels,
    requires_user_alignment:true,pose_and_crop_safety_reviewed:false,scope:"geometry_proposal_only_no_generation"};
}
async function probe(path:string) {
  const {stdout}=await run("ffprobe",["-v","error","-count_frames","-show_streams","-show_format","-of","json",path],{windowsHide:true,timeout:120000,maxBuffer:32*1024*1024});
  return JSON.parse(stdout) as {streams:Array<{codec_type:string;codec_name:string;width?:number;height?:number;nb_read_frames?:string;avg_frame_rate?:string;duration?:string;sample_aspect_ratio?:string;tags?:{rotate?:string};side_data_list?:Array<{rotation?:number}>}>;format:{duration?:string}};
}
async function audioPackets(path:string):Promise<string[]> {
  const {stdout}=await run("ffprobe",["-v","error","-select_streams","a:0","-show_packets","-show_data_hash","sha256","-show_entries","packet=data_hash","-of","json",path],{windowsHide:true,timeout:120000,maxBuffer:32*1024*1024});
  return JSON.parse(stdout).packets.map((p:{data_hash:string})=>p.data_hash);
}
export {probe as probeMotionMedia,audioPackets as originalAudioPacketHashes};
/** Assemble a verified cloud candidate with the original compressed audio.
 * Video/audio packets are copied; this performs no synthesis or quality edit. */
export async function finalizeMotionOriginalAudio(root:string,raw:unknown) {
  type Request={source:string;source_sha256:string;audio:string;audio_sha256:string;output:string;width:number;height:number;frames:number;fps:24;diagnostic_nonstandard_aspect?:boolean;preserve_source_aspect?:boolean};
  const input=raw as Request;
  if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).filter(k=>!['diagnostic_nonstandard_aspect','preserve_source_aspect'].includes(k)).sort().join(',')!=='audio,audio_sha256,fps,frames,height,output,source,source_sha256,width'||['diagnostic_nonstandard_aspect','preserve_source_aspect'].some(k=>(input as any)[k]!==undefined&&typeof (input as any)[k]!=='boolean')||['source','audio','output'].some(k=>typeof (input as any)[k]!=='string'||!(input as any)[k].trim())||['source_sha256','audio_sha256'].some(k=>!/^[a-f0-9]{64}$/.test((input as any)[k]??''))||['width','height','frames'].some(k=>!Number.isSafeInteger((input as any)[k])||(input as any)[k]<=0)||input.fps!==24)fail('原音装配请求必须包含固定素材哈希、输出目录、合法尺寸、帧数和24fps');
  const source=productionFile(root,input.source,input.source_sha256),audio=productionFile(root,input.audio,input.audio_sha256);
  if(input.preserve_source_aspect){if(input.width%32||input.height%32)fail('原画幅装配仍须32像素网格；不缩放或裁切源视频');}
  else assertMotionSize(input.width,input.height,input.diagnostic_nonstandard_aspect??false);
  const before=await probe(source),v=before.streams.find(s=>s.codec_type==='video');
  if(!v||v.width!==input.width||v.height!==input.height||Number(v.nb_read_frames)!==input.frames||v.avg_frame_rate!==`${input.fps}/1`)fail('云端画面与冻结尺寸/帧数/帧率不同');
  const original=await probe(audio);if(original.streams.some(s=>s.codec_type==='video')||original.streams.filter(s=>s.codec_type==='audio').length!==1)fail('原音必须为独立单音轨文件');
  const out=claim(root,input.output),final=join(out,'final-original-audio.mp4');
  try{
    await ffmpeg(['-i',source,'-i',audio,'-map','0:v:0','-map','1:a:0','-c:v','copy','-c:a','copy','-movflags','+faststart',final],{timeoutMs:120000});
    const packets=await audioPackets(audio),copied=await audioPackets(final);if(JSON.stringify(packets)!==JSON.stringify(copied))fail('原音数据包改变或不完整');
    const after=await probe(final),as=after.streams.filter(s=>s.codec_type==='audio'),fv=after.streams.find(s=>s.codec_type==='video');
    if(as.length!==1||Number(fv?.nb_read_frames)!==input.frames||Math.abs(Number(fv?.duration??after.format.duration)-input.frames/input.fps)>0.05)fail('成片音轨或时长不同');
    await ffmpeg(['-xerror','-i',final,'-f','null','-'],{timeoutMs:120000});
    const record={status:'technical_pass_visual_review_pending',video:{path:relative(realpathSync(root),final).replaceAll('\\','/'),sha256:mediaFileSHA(final),width:input.width,height:input.height,frames:input.frames,fps:input.fps},original_audio_packets:packets.length,all_original_packets_unchanged:true,video_stream_copied:true,source:{path:input.source,sha256:input.source_sha256},original_audio:{path:input.audio,sha256:input.audio_sha256},scope:'CPU lossless stream assembly; no inference or semantic acceptance'};
    writeFileSync(join(out,'technical-receipt.json'),JSON.stringify(record,null,2));return record;
  }catch(error){writeFileSync(join(out,'failed.json'),JSON.stringify({status:'failed',error:String(error)}));throw error;}
}
function claim(root:string,path:string) {
  const base=realpathSync(root),out=resolve(base,path),parent=dirname(out);
  if(!out.startsWith(base+sep)||existsSync(out)||!existsSync(parent))fail("输出须为job-root内的新目录，父目录须存在，不覆盖旧版本");
  const actual=realpathSync(parent);
  if(actual!==base&&!actual.startsWith(base+sep))fail("输出父目录链接越界");
  mkdirSync(out);return out;
}
/** CPU-only fixed preprocessing: standard crop/scale, silent picture track and copied original audio. */
export async function prepareMotionReference(root:string,raw:unknown) {
  const input=H3MotionPreprocessInput.parse(raw),source=productionFile(root,input.source);
  const embedded=input.reference_audio_source==="embedded_video";
  if(embedded&&(!input.audio_source||input.diagnostic_duration_seconds!==undefined))fail("带原声视频模式需要独立原音输出文件，并保留完整参考时长");
  assertMotionSize(input.output_size.width,input.output_size.height,input.diagnostic_nonstandard_aspect);
  const before=await probe(source),v=before.streams.find(s=>s.codec_type==="video");
  if(embedded&&!before.streams.some(s=>s.codec_type==="audio"))fail("embedded_video参考文件必须含原始音轨");
  if(!v?.width||!v.height||!Number(v.nb_read_frames))fail("源视频须有可完整解码的视频流");
  if(v.sample_aspect_ratio && !["1:1","0:1"].includes(v.sample_aspect_ratio))fail("非方形像素视频须先明确显示比例规范化方案");
  if(Number(v.tags?.rotate??0)||v.side_data_list?.some(s=>Number(s.rotation??0)))fail("带旋转元数据的视频须先规范化方向，不能猜裁切坐标");
  const audioSource=input.audio_source?productionFile(root,input.audio_source):source;
  const audProbe=audioSource===source?before:await probe(audioSource),a=audProbe.streams.find(s=>s.codec_type==="audio");
  if(embedded&&audProbe.streams.some(s=>s.codec_type==="video"))fail("独立原音输出输入必须是纯音频文件");
  if(!a)fail("缺少原音：无声参考视频必须提供独立audio_source");
  const sourceDuration=Number(v.duration??before.format.duration),audioDuration=Number(a.duration??audProbe.format.duration);
  if(!Number.isFinite(sourceDuration)||!Number.isFinite(audioDuration)||Math.abs(sourceDuration-audioDuration)>0.1)fail("音画时长不匹配，须确认同一原片及完整时间区间，不能自动裁音或补音");
  if(!["aac","alac","mp3"].includes(a.codec_name))fail("当前原样M4A适配仅支持AAC/ALAC/MP3，不静默转码");
  const packets=await audioPackets(audioSource);if(!packets.length)fail("原音没有数据包");
  const fps=Number(v.avg_frame_rate?.split('/')[0])/Number(v.avg_frame_rate?.split('/')[1]);
  const expectedFrames=input.diagnostic_duration_seconds===undefined?Number(v.nb_read_frames):Math.min(Number(v.nb_read_frames),Math.round(input.diagnostic_duration_seconds*fps));
  if(!Number.isInteger(expectedFrames)||expectedFrames<5)fail("诊断片段至少5帧");
  const expectedDuration=input.diagnostic_duration_seconds===undefined?sourceDuration:expectedFrames/fps;
  assertH3RGBMotionSingleSegment(expectedFrames,fps);
  if(input.audio_source&&before.streams.some(s=>s.codec_type==="audio")){
    if(JSON.stringify(await audioPackets(source))!==JSON.stringify(packets))fail("独立音频与原片音轨不是同一份原音");
  }
  const ratio=input.output_size.width>input.output_size.height?"16:9":"9:16";
  const crop=input.crop??defaultCrop(v.width,v.height,ratio);
  if(Object.values(crop).some(n=>n%2)||crop.x+crop.width>v.width||crop.y+crop.height>v.height||crop.width*input.output_size.height!==crop.height*input.output_size.width)fail("裁切须在原幅内，偶数坐标/尺寸，比例与输出严格一致");
  const out=claim(root,input.output),videoPath=join(out,"reference-video.mp4"),audioPath=join(out,"reference-audio.m4a");
  const same=input.diagnostic_duration_seconds===undefined&&crop.x===0&&crop.y===0&&crop.width===v.width&&crop.height===v.height&&v.width===input.output_size.width&&v.height===input.output_size.height;
  const visual=same?["-c:v","copy"]:["-vf",`crop=${crop.width}:${crop.height}:${crop.x}:${crop.y}:exact=1,scale=${input.output_size.width}:${input.output_size.height}:flags=lanczos,setsar=1`,"-c:v","libx264","-preset","medium","-crf",String(input.crf),"-pix_fmt","yuv420p","-fps_mode","passthrough"];
  const start=Date.now();
  try {
    await ffmpeg(["-i",source,"-map","0:v:0",...(embedded?["-map","0:a:0","-c:a","copy"]:["-an"]),"-sn","-dn",...visual,...(input.diagnostic_duration_seconds===undefined?[]:["-frames:v",String(expectedFrames)]),"-movflags","+faststart",videoPath],{timeoutMs:600000});
    if(embedded)copyFileSync(audioSource,audioPath);
    else await ffmpeg(["-i",audioSource,...(input.diagnostic_duration_seconds===undefined?[]:["-t",String(expectedDuration)]),"-map","0:a:0","-vn","-sn","-dn","-c:a","copy","-movflags","+faststart",audioPath],{timeoutMs:120000});
    const after=await probe(videoPath),av=after.streams.find(s=>s.codec_type==="video"),aa=await probe(audioPath);
    const videoHasAudio=after.streams.some(s=>s.codec_type==="audio");
    if(videoHasAudio!==embedded||aa.streams.some(s=>s.codec_type==="video"))fail("参考视频音轨与所选模式不一致，或独立输出原音混入画面");
    if(embedded&&JSON.stringify(await audioPackets(videoPath))!==JSON.stringify(packets))fail("参考视频中的原音数据包发生变化");
    if(!av||av.width!==input.output_size.width||av.height!==input.output_size.height||av.avg_frame_rate!==v.avg_frame_rate||Number(av.nb_read_frames)!==expectedFrames)fail("规范化后的尺寸、帧率或总帧数改变");
    const duration=expectedDuration,afterDuration=Number(av.duration??after.format.duration);
    if(!Number.isFinite(duration)||Math.abs(afterDuration-duration)>0.05)fail("规范化后时长与原参考不一致");
    const outputPackets=await audioPackets(audioPath),selectedPackets=input.diagnostic_duration_seconds===undefined?packets:packets.slice(0,outputPackets.length);
    if(JSON.stringify(outputPackets)!==JSON.stringify(selectedPackets))fail("原音数据包发生变化");
    await ffmpeg(["-xerror","-i",videoPath,"-f","null","-"],{timeoutMs:120000});
    await ffmpeg(["-xerror","-i",audioPath,"-f","null","-"],{timeoutMs:120000});
    await ffmpeg(["-i",videoPath,"-frames:v","1",join(out,"reference-frame0.png")],{timeoutMs:120000});
    const rel=(p:string)=>relative(realpathSync(root),p).replaceAll("\\","/");
    const receipt={status:"technical_pass_visual_review_pending",source:{path:input.source,sha256:mediaFileSHA(source)},
      audio_source:{path:input.audio_source??input.source,sha256:mediaFileSHA(audioSource)},
      reference_audio_source:input.reference_audio_source,audio_extracted:!embedded,independent_audio_copied:embedded,
      video:{path:rel(videoPath),sha256:mediaFileSHA(videoPath),width:av.width,height:av.height,has_audio:videoHasAudio,embedded_audio_packets_unchanged:embedded?true:undefined,frame_count:Number(av.nb_read_frames),fps:av.avg_frame_rate,duration_seconds:afterDuration},
      audio:{path:rel(audioPath),sha256:mediaFileSHA(audioPath),has_video:false,original_packet_count:outputPackets.length,source_packet_count:packets.length,packet_payloads_unchanged:true,complete_source_copied:input.diagnostic_duration_seconds===undefined},
      output_size:input.output_size,reference_pixels:av.width!*av.height!,output_pixels:input.output_size.width*input.output_size.height,
      reference_pixels_within_output:true,aspect:input.diagnostic_nonstandard_aspect?`${input.output_size.width}:${input.output_size.height}`:ratio,crop,padding_used:false,stretching_used:false,video_reencoded:!same,
      diagnostic_only:input.diagnostic_nonstandard_aspect||input.diagnostic_duration_seconds!==undefined,reference_window:{start_seconds:0,end_seconds:expectedDuration},
      encoding:same?"stream_copy":{codec:"h264",crf:input.crf,resize:"lanczos"},
      first_frame_evidence:rel(join(out,"reference-frame0.png")),elapsed_seconds:(Date.now()-start)/1000,
      pose_and_full_motion_crop_safety_reviewed:false,scope:"cpu_preprocessing_no_inference_no_quality_acceptance"};
    writeFileSync(join(out,"preprocessing.json"),JSON.stringify(receipt,null,2));return receipt;
  } catch(error) {
    writeFileSync(join(out,"preprocessing-failed.json"),JSON.stringify({status:"failed",source:input.source,error:error instanceof Error?error.message:String(error)}));throw error;
  }
}
