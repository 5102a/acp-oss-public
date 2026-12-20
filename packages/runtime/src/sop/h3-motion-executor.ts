import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { createHash } from "node:crypto";
import { ComfyClient, buildQwenEditGraph } from "@acp/adapter-comfyui";
import { buildH3RGBMotionGraph, assertH3RGBMotionReferencePorts, type MotionGraph } from "../../../adapter-comfyui/src/h3-rgb-motion.ts";
import { H3RGBMotionInputs, H3RGBMotionFirstFrameInputs, buildH3RGBMotionPrompt, planH3RGBMotionDuration, type H3MotionSopRun } from "@acp/contract";
import { productionFile, mediaFileSHA } from "../media/production-media.ts";
import { prepareMotionReference, probeMotionMedia, originalAudioPacketHashes, assertMotionSize } from "../media/h3-motion-reference.ts";
import { ffmpeg } from "../media/ff.ts";
import { runACPTool } from "../media/acp-tools.ts";
import type { RuntimeService } from "../store.ts";
import { H3WorkRootError, h3MotionSopHash, type H3MotionSopDependencies, type H3MotionSopExecution, type H3MotionSopContext } from "./h3-motion-service.ts";

const ok=(outputs:Record<string,unknown>,reason:string,status:H3MotionSopExecution["status"]="passed"):H3MotionSopExecution=>({status,outputs,evidence:Object.values(outputs).filter(x=>typeof x==="string") as string[],reason});
const json=(p:string)=>JSON.parse(readFileSync(p,"utf8"));
/** Supports legacy isolated references and AV reference plus output-only audio. */
export function resolveMotionSourceInputs(inputs:Record<string,unknown>,config:Record<string,unknown>={}):{video:string;audio?:string;mode:"source_video"|"separated"|"embedded_paired";keys:string[]} {
  const path=(key:string)=>typeof inputs[key]==="string"&&(inputs[key] as string).trim()?(inputs[key] as string):undefined;
  const source=path("source_video"),reference=path("reference_video"),audio=path("original_audio");
  const omit=config.diagnostic_only===true&&config.omit_character_card===true;
  if((config.omit_character_card&&!omit)||(!path("character_card")&&!omit)||(omit&&path("character_card")))throw new Error("缺人物卡仅允许显式诊断omit_character_card，且不得同时提供卡");
  const imageKeys=omit?["first_frame"]:["first_frame","character_card"];
  if(config.reference_audio_source==="embedded_video"){
    if(!audio||(!source&&!reference)||(source&&reference))throw new Error("带原声参考模式需要一份视频及独立输出原音，视频来源不得重复");
    return {video:(source??reference)!,audio,mode:"embedded_paired",keys:[...imageKeys,source?"source_video":"reference_video","original_audio"]};
  }
  if(config.reference_audio_source!==undefined&&config.reference_audio_source!=="separate_original")throw new Error("音频参考来源无效");
  if(source){if(reference||audio)throw new Error("source_video带音来源与独立reference_video/original_audio不可重复提供；请选择三素材或四素材模式");return {video:source,mode:"source_video",keys:[...imageKeys,"source_video"]};}
  if(!reference||!audio)throw new Error("需要source_video带音原片，或reference_video无声画面与original_audio原音两项");
  return {video:reference,audio,mode:"separated",keys:[...imageKeys,"reference_video","original_audio"]};
}
export function assertMotionFirstReferenceAspect(first:{width:number;height:number},video:{width:number;height:number}):void {
  if(first.width*video.height!==first.height*video.width)throw new Error("首帧与实际参考视频比例必须严格一致，不允许隐式裁切首帧");
}
export function isMotionJobInterrupted(entry:any):boolean {
  return entry?.status?.status_str==="interrupted"||Array.isArray(entry?.status?.messages)&&entry.status.messages.some((message:unknown)=>Array.isArray(message)&&message[0]==="execution_interrupted");
}
/** Windows ComfyUI combo values use backslashes; resolve only the same resource path. */
export function bindMotionResourceNames(graph:MotionGraph,info:Record<string,any>):void {
  for(const node of Object.values(graph))for(const key of ["unet_name","clip_name","vae_name","lora_name"]){
    const requested=node.inputs[key];if(typeof requested!=="string")continue;
    const choices=info[node.class_type]?.input?.required?.[key]?.[0]??info[node.class_type]?.input?.optional?.[key]?.[0];
    if(!Array.isArray(choices)||choices.includes(requested))continue;
    const matching=choices.filter((x:unknown)=>typeof x==="string"&&x.replaceAll("\\","/")===requested.replaceAll("\\","/"));
    if(matching.length!==1)throw new Error(`节点未提供唯一同路径资源${requested}`);node.inputs[key]=matching[0];
  }
}
/** Production executor called only by registered Runtime stage control. No CLI-side runner. */
type H3RestoreResult={restored:string[];not_restored:Array<{run_id:string;reason:string}>};
export function createH3MotionExecutor(runtime:RuntimeService,options:{comfyUrl:string;comfyRoot:string;repoRoot:string;workRoot?:string;fetchImpl?:typeof fetch}):H3MotionSopDependencies&{restoreActive(runs:H3MotionSopRun[]):Promise<H3RestoreResult>} {
  const client=new ComfyClient(options.comfyUrl,options.fetchImpl),leases=new Map<string,ReturnType<RuntimeService["beginDirectLocalGpuRun"]>>();
  const canonical=(path:string)=>process.platform==='win32'?path.toLowerCase():path;
  const inside=(root:string,path:string)=>canonical(path)===canonical(root)||canonical(path).startsWith(canonical(root)+sep);
  const physical=(path:string):string=>{
    const target=resolve(path);let parent=target;
    while(!existsSync(parent)){
      if(lstatSync(parent,{throwIfNoEntry:false})?.isSymbolicLink())throw new H3WorkRootError('动作工作路径包含失效链接');
      const next=dirname(parent);if(next===parent)throw new H3WorkRootError('动作工作路径无法核验');parent=next;
    }
    return resolve(realpathSync.native(parent),relative(parent,target));
  };
  const workRoot=options.workRoot===undefined?null:resolve(options.workRoot),actualRoot=workRoot?physical(workRoot):null;
  const assertPath=(path:string):string=>{
    if(workRoot&&(!inside(workRoot,resolve(path))||canonical(physical(workRoot))!==canonical(actualRoot!)||!inside(actualRoot!,physical(path))))throw new H3WorkRootError('动作工作路径不属于当前受控目录');
    return path;
  };
  const base=(run:H3MotionSopRun)=>{assertPath(run.job_root);return assertPath(resolve(run.job_root,"09-运行缓存",`${run.run_id}-${run.input_config_sha256.slice(0,12)}`));};
  const ensureBase=(run:H3MotionSopRun)=>{const p=base(run);mkdirSync(p,{recursive:true});return base(run);};
  const assertRunRoot=(run:H3MotionSopRun)=>{base(run);};
  const write=(run:H3MotionSopRun,path:string,bytes:string|Uint8Array)=>{assertRunRoot(run);writeFileSync(assertPath(path),bytes);};
  const rel=(run:H3MotionSopRun,p:string)=>relative(run.job_root,p).replaceAll("\\","/");
  const stage=(run:H3MotionSopRun,id:string)=>run.stages.find(s=>s.stage===id)!.outputs as Record<string,any>;
  const put=(run:H3MotionSopRun,name:string,data:unknown)=>{const p=join(ensureBase(run),name);write(run,p,JSON.stringify(data,null,2));return rel(run,p);};
  const imageSize=(p:string)=>{const b=readFileSync(p);if(b.subarray(0,8).toString("hex")!=="89504e470d0a1a0a")throw new Error("图片必须PNG");return {width:b.readUInt32BE(16),height:b.readUInt32BE(20)};};
  const asset=(run:H3MotionSopRun,p:string)=>({path:rel(run,p),sha256:mediaFileSHA(p),...imageSize(p)});
  const acquire=async(run:H3MotionSopRun,key:string,promptId?:string)=>{
    assertRunRoot(run);
    if(leases.has(key))return;
    await runtime.ensureLocalGpuReady();
    assertRunRoot(run);
    const q=await client.snapshot("queue");
    assertRunRoot(run);
    const items=[...(q.queue_running??[]),...(q.queue_pending??[])];
    if(items.some((x:any)=>!promptId||x[1]!==promptId||x[3]?.client_id!==key))throw new Error("本地ComfyUI已有其它任务，暂不抢占；待原任务完成后再执行当前阶段");
    leases.set(key,runtime.beginExclusiveLocalGpuRun(key,()=>{const prompt=activePrompts.get(key);if(prompt)void client.cancelPrompt(prompt).catch(()=>{});}));
  };
  const activePrompts=new Map<string,string>();
  const jobId=(run:H3MotionSopRun,key:string)=>`${run.run_id}-${run.input_config_sha256.slice(0,12)}-${key}`;
  const finish=(key:string)=>{leases.get(key)?.finish();leases.delete(key);activePrompts.delete(key);};
  async function job(run:H3MotionSopRun,key:string,kind:"image"|"video",build:()=>Promise<MotionGraph>):Promise<{running:boolean;path?:string;receipt:string;prompt_id?:string}> {
    const id=jobId(run,key),dir=assertPath(join(base(run),key));mkdirSync(dir,{recursive:true});const rp=assertPath(join(dir,"job.json"));
    let r=existsSync(rp)?json(rp):null;
    if(r?.status==="succeeded") {finish(id);if(mediaFileSHA(productionFile(run.job_root,r.output))!==r.sha256)throw new Error("已生成产物SHA变化");return {running:false,path:r.output,receipt:rel(run,rp),prompt_id:r.prompt_id};}
    if(r?.status==="failed")throw new Error(`原任务已失败，不自动重提：${r.error}`);
    if(r?.status==="submitting" && !r.prompt_id){
      const q=await client.snapshot("queue"),hist=await client.snapshot("history");
      const candidates=[...(q.queue_running??[]),...(q.queue_pending??[]),...Object.values(hist).map((x:any)=>x.prompt)].filter(x=>Array.isArray(x)&&x[3]?.client_id===id&&h3MotionSopHash(x[2])===r.graph_sha256);
      if(candidates.length!==1)throw new Error("提交结果未知，未找到唯一归属任务；保留提交回执，不重复推理");r.prompt_id=candidates[0][1];r.status="running";write(run,rp,JSON.stringify(r,null,2));
    }
    if(!r){
      await acquire(run,id);
      try {
        const graph=await build();const info=await client.snapshot("object_info");bindMotionResourceNames(graph,info);
        for(const n of Object.values(graph))if(!info[n.class_type])throw new Error(`缺少ComfyUI节点${n.class_type}`);
        if(kind==="video")assertH3RGBMotionReferencePorts(graph,{character_card:!(run.config.diagnostic_only===true&&run.config.omit_character_card===true),audio_mode:run.config.diagnostic_only===true?(run.config.diagnostic_audio_conditioning as "none"|"standalone"|"paired"|undefined)??"paired":"paired",reference_order:run.config.diagnostic_only===true?run.config.diagnostic_reference_order as "first_frame_first"|"character_card_first"|undefined:undefined,reference_audio_source:run.config.reference_audio_source as "separate_original"|"embedded_video"|undefined});
        const gp=join(dir,"workflow-api.json");write(run,gp,JSON.stringify(graph,null,2));
        r={status:"submitting",client_id:id,graph_sha256:h3MotionSopHash(graph),workflow:rel(run,gp),started_at:new Date().toISOString(),input_config_sha256:run.input_config_sha256};write(run,rp,JSON.stringify(r,null,2));
        const submitted=await client.enqueue(graph,id);r.prompt_id=submitted.prompt_id;r.status="running";write(run,rp,JSON.stringify(r,null,2));
      } catch(e){if(!r)finish(id);throw e;}
    }
    activePrompts.set(id,r.prompt_id);
    if(!leases.has(id))await acquire(run,id,r.prompt_id);
    const history=await client.snapshot(`history/${encodeURIComponent(r.prompt_id)}`),entry=history[r.prompt_id];
    if(!entry)return {running:true,receipt:rel(run,rp),prompt_id:r.prompt_id};
    if(entry.status?.status_str==="error"||isMotionJobInterrupted(entry)) {r.status="failed";r.error=entry.status?.messages??entry.status;r.backend_history=entry;r.completed_at=new Date().toISOString();write(run,rp,JSON.stringify(r,null,2));finish(id);throw new Error(`ComfyUI任务失败${JSON.stringify(r.error).slice(-2000)}`);}
    if(!entry.status?.completed)return {running:true,receipt:rel(run,rp),prompt_id:r.prompt_id};
    const files=Object.values(entry.outputs??{}).flatMap((o:any)=>Object.values(o).flat()).filter((f:any)=>f?.filename&& (kind==="image"?/\.png$/i:/\.mp4$/i).test(f.filename)) as Array<{filename:string;subfolder?:string;type?:string}>;
    if(files.length!==1)throw new Error("输出不是唯一预期媒体，不能按文件名猜产物");
    const media=await client.fetchView(files[0]!);const p=join(dir,kind==="image"?"output.png":"output.mp4");write(run,p,media.bytes);
    r.status="succeeded";r.output=rel(run,p);r.sha256=mediaFileSHA(p);r.completed_at=new Date().toISOString();r.elapsed_seconds=(Date.now()-Date.parse(r.started_at))/1000;r.backend_history=entry;
    write(run,rp,JSON.stringify(r,null,2));finish(id);return {running:false,path:r.output,receipt:rel(run,rp),prompt_id:r.prompt_id};
  }
  const upload=async(run:H3MotionSopRun,p:string,name:string,mime="image/png")=>{assertRunRoot(run);const u=await client.uploadWorkflowFile(readFileSync(productionFile(run.job_root,p)),`${run.run_id}-${name}`,mime);return u.subfolder?`${u.subfolder}/${u.name}`:u.name;};
  const dimensions=(run:H3MotionSopRun)=>{const width=Number(run.config.width),height=Number(run.config.height);assertMotionSize(width,height,run.config.diagnostic_only===true);return {width,height};};
  const poseGuideSources=(run:H3MotionSopRun):Array<{image:string;frame_idx:number;sha256:string}>=>{
    const raw=run.config.diagnostic_pose_guides;if(raw===undefined)return [];
    if(run.config.diagnostic_only!==true||run.config.diagnostic_archived_graph)throw new Error("内部姿态锚点仅用于新建显式诊断图，不能静默改旧图或默认配方");
    if(!Array.isArray(raw)||raw.length>8)throw new Error("姿态锚点配置无效");
    return raw.map((g:any)=>{if(typeof g?.image!=="string"||typeof g?.sha256!=="string"||!/^[0-9a-f]{64}$/.test(g.sha256)||!Number.isInteger(g?.frame_idx))throw new Error("姿态锚点须绑定图像路径、真实SHA及帧索引");return {image:g.image,sha256:g.sha256,frame_idx:g.frame_idx};});
  };
  const diagnosticOptions=(run:H3MotionSopRun)=>({...(run.config.diagnostic_only===true?{diagnostic_only:true,omit_character_card:run.config.omit_character_card===true,diagnostic_prompt:run.config.diagnostic_prompt_text as string|undefined,diagnostic_audio_conditioning:run.config.diagnostic_audio_conditioning as "none"|"standalone"|"paired"|undefined,diagnostic_ref_image_size:run.config.diagnostic_ref_image_size as "match"|"max"|undefined,diagnostic_reference_order:run.config.diagnostic_reference_order as "first_frame_first"|"character_card_first"|undefined}:{}),reference_audio_source:run.config.reference_audio_source as "separate_original"|"embedded_video"|undefined,...(run.config.diagnostic_paired_audio_target_guide!==undefined?{diagnostic_paired_audio_target_guide:run.config.diagnostic_paired_audio_target_guide as boolean}:{}),...(run.config.diagnostic_pose_guides!==undefined?{diagnostic_pose_guides:poseGuideSources(run).map(g=>({image:g.image,frame_idx:g.frame_idx}))}:{})});
  const buildBoundGraph=(run:H3MotionSopRun,p:Parameters<typeof buildH3RGBMotionGraph>[0])=>{
    if(p.diagnostic_paired_audio_target_guide&&run.config.diagnostic_archived_graph)throw new Error("音频时间线诊断只允许新建图，不能静默改旧图");
    const built=buildH3RGBMotionGraph(p);
    if(run.config.diagnostic_only!==true||!run.config.diagnostic_archived_graph)return built;
    const path=productionFile(run.job_root,String(run.config.diagnostic_archived_graph));
    if(mediaFileSHA(path)!==run.config.diagnostic_archived_graph_sha256)throw new Error("诊断正常版执行图SHA变化");
    const g=json(path) as MotionGraph;
    for(const id of ["1","2","3","4","200","203","201","202","9","10","57"]){if(!g[id]||g[id]!.class_type!==built.graph[id]!.class_type)throw new Error(`正常版节点身份不符:${id}`);}
    if(g["1"]!.inputs.unet_name!==built.graph["1"]!.inputs.unet_name||g["203"]!.inputs.strength_model!==0.3||g["200"]!.inputs.strength!==1||g["10"]!.inputs.steps!==8)throw new Error("旧图不匹配指定H3混合/Repair .3/EMA1/8步正常版");
    g["30"]!.inputs.image=p.first_frame;if(p.omit_character_card){delete g["31"];delete g["5"]!.inputs["ref_images.ref_image_1"];}else g["31"]!.inputs.image=p.character_card;g["50"]!.inputs.video=p.reference_video_path;
    g["50"]!.inputs.frame_load_cap=p.frames;g["5"]!.inputs.width=p.width;g["5"]!.inputs.height=p.height;g["5"]!.inputs.length=built.config.length;g["5"]!.inputs.prompt=built.config.prompt;
    g["7"]!.inputs.noise_seed=p.seed;g["58"]!.inputs.length=p.frames;g["53"]!.inputs.batch_index=p.frames-1;g["54"]!.inputs.amount=built.config.temporal_padding;
    const ref=stage(run,"S2").video as {width:number;height:number};
    for(const id of ["51","56"]){g[id]!.inputs.width=ref.width;g[id]!.inputs.height=ref.height;}g["56"]!.inputs.x=0;g["56"]!.inputs.y=0;
    if(built.graph["60"])g["60"]=built.graph["60"]!;else delete g["60"];delete g["5"]!.inputs["ref_audios.ref_audio_0"];delete g["5"]!.inputs["ref_video_audios.ref_video_audio_0"];
    for(const key of ["ref_audios.ref_audio_0","ref_video_audios.ref_video_audio_0"])if(built.graph["5"]!.inputs[key])g["5"]!.inputs[key]=built.graph["5"]!.inputs[key];
    for(const key of ["ref_images.ref_image_0","ref_images.ref_image_1"]){delete g["5"]!.inputs[key];if(built.graph["5"]!.inputs[key])g["5"]!.inputs[key]=built.graph["5"]!.inputs[key];}
    delete g["14"]!.inputs.audio;if(built.graph["14"]!.inputs.audio)g["14"]!.inputs.audio=built.graph["14"]!.inputs.audio;
    g["5"]!.inputs.ref_image_size=built.graph["5"]!.inputs.ref_image_size;g["15"]!.inputs.filename_prefix=p.prefix;
    assertH3RGBMotionReferencePorts(g,{character_card:!p.omit_character_card,audio_mode:p.diagnostic_audio_conditioning??"paired",video_source:Number(built.config.temporal_padding)?"55":"50",reference_order:p.diagnostic_reference_order,reference_audio_source:p.reference_audio_source});
    return {graph:g,config:{...built.config,archived_graph:String(run.config.diagnostic_archived_graph),archived_graph_sha256:String(run.config.diagnostic_archived_graph_sha256)}};
  };
  async function checkClosure(run:H3MotionSopRun) {
    assertRunRoot(run);
    const expected=run.inputs.source_sha256 as Record<string,string>;
    for(const guide of poseGuideSources(run)){const file=productionFile(run.job_root,guide.image);if(mediaFileSHA(file)!==guide.sha256)throw new Error("内部姿态锚点SHA变化");const actual=imageSize(file);if(Math.max(actual.width,actual.height)<2048)throw new Error("内部姿态锚点需要已验收2K素材");assertMotionFirstReferenceAspect(actual,dimensions(run));}

    for(const key of resolveMotionSourceInputs(run.inputs,run.config).keys){const p=productionFile(run.job_root,String(run.inputs[key]??""));if(!expected?.[key]||mediaFileSHA(p)!==expected[key])throw new Error(`冻结原素材SHA不匹配：${key}`);}
    if(run.config.prompt_sha256!==undefined){
      const s0=run.stages.find(s=>s.stage==="S0")!,frozenFrames=Number(s0.outputs.frames);
      const frames=Number.isInteger(frozenFrames)&&frozenFrames>=5?frozenFrames:Number((await probeMotionMedia(productionFile(run.job_root,resolveMotionSourceInputs(run.inputs,run.config).video))).streams.find(s=>s.codec_type==="video")?.nb_read_frames);
      const actualPrompt=run.config.diagnostic_only===true&&run.config.diagnostic_prompt_text?String(run.config.diagnostic_prompt_text):buildH3RGBMotionPrompt(frames/24,{character_card:!(run.config.diagnostic_only===true&&run.config.omit_character_card===true),original_audio:!(run.config.diagnostic_only===true&&run.config.diagnostic_audio_conditioning==="none")});
      const digest=createHash("sha256").update(actualPrompt,"utf8").digest("hex");
      if(run.config.prompt_sha256!==digest)throw new Error("提示词模板SHA与冻结配置不一致，须明确返修并更新闭包后执行");
    }
    for(const s of run.stages)if(s.status==="passed"||s.status==="review_pending"){
      const a=s.outputs as any;
      for(const x of [a.first_frame_asset,a.character_card_asset,a.video,a.audio,a.binding_asset,a.generated_video_asset])if(x?.path&&x.sha256&&mediaFileSHA(productionFile(run.job_root,x.path))!==x.sha256)throw new Error("阶段产物SHA变化，须返修失效下游");
    }
  }
  async function execute({run,stage:id}:H3MotionSopContext):Promise<H3MotionSopExecution> {
    assertRunRoot(run);
    const size=dimensions(run);if(run.config.backend!=="local")throw new Error("本次绑定是本地，不自动改成云端");
    const p1=String(run.inputs.first_frame),p2=String(run.inputs.character_card),sources=resolveMotionSourceInputs(run.inputs,run.config),source=sources.video,omit=run.config.diagnostic_only===true&&run.config.omit_character_card===true;
    if(id==="S0"){
      if(!run.config.user_aligned)throw new Error("需要明确四素材来源及实际几何配置");
      if(!["daily","final"].includes(String(run.config.preset)))throw new Error("档位无效");
      const v=await probeMotionMedia(productionFile(run.job_root,source)),video=v.streams.find(x=>x.codec_type==="video");
      const sourceDuration=Number(video?.duration??v.format.duration),sourceFrames=Number(video?.nb_read_frames);
      if(run.config.diagnostic_duration_seconds!==undefined&&run.config.diagnostic_only!==true)throw new Error("短片段仅允许显式诊断分支");
      const frames=run.config.diagnostic_only===true&&run.config.diagnostic_duration_seconds?Math.min(sourceFrames,Math.round(Number(run.config.diagnostic_duration_seconds)*24)):sourceFrames,duration=frames===sourceFrames?sourceDuration:frames/24;
      if(video?.avg_frame_rate!=="24/1"||!Number.isFinite(duration)||duration<=0||!Number.isInteger(frames)||frames<5)throw new Error("当前后端需要有效24fps参考视频，至少5帧；时长按完整参考输出");
      const durationPlan=planH3RGBMotionDuration(frames);
      if(durationPlan.route==="latent_continuation")return ok({duration_plan:durationPlan},"单段参考最多10秒；本RGB SOP尚未绑定真实Latent导出/续写执行器，禁止直接长片或冷启动拼接", "blocked");
      let audioProbe:Awaited<ReturnType<typeof probeMotionMedia>>|undefined;
      if(sources.mode==="separated"||sources.mode==="embedded_paired"){
        const hasAudio=v.streams.some(x=>x.codec_type==="audio");
        if(hasAudio!==(sources.mode==="embedded_paired"))throw new Error("参考视频音轨与选定模式不一致：legacy要求无声，embedded_video要求带原音");
        audioProbe=await probeMotionMedia(productionFile(run.job_root,sources.audio!));
        if(audioProbe.streams.some(x=>x.codec_type==="video")||!audioProbe.streams.some(x=>x.codec_type==="audio"))throw new Error("original_audio必须只有原音，不能包含视频画面");
        if(sources.mode==="embedded_paired"&&JSON.stringify(await originalAudioPacketHashes(productionFile(run.job_root,source)))!==JSON.stringify(await originalAudioPacketHashes(productionFile(run.job_root,sources.audio!))))throw new Error("独立输出原音与参考视频的原声不一致");
      }else if(!v.streams.some(x=>x.codec_type==="audio"))throw new Error("source_video必须包含原音；无声参考请改用reference_video及original_audio四素材模式");
      const sourceAudit=Object.fromEntries(sources.keys.map(key=>[key,{path:run.inputs[key],sha256:mediaFileSHA(productionFile(run.job_root,String(run.inputs[key])))}]));
      return ok({frozen_config:put(run,"S0-config.json",{...run.config,source_mode:sources.mode,source_audit:sourceAudit,source_sha256:run.inputs.source_sha256,probe:v,audio_probe:audioProbe}),source_mode:sources.mode,source_audit:sourceAudit,duration,frames,source_duration:sourceDuration,source_frames:sourceFrames,source_width:video.width,source_height:video.height},"用户已对齐素材来源、实际输出尺寸与参考窗口；需要补资产时由S1检查授权");
    }
    if(id==="S1"){
      if(omit){
        const s1=imageSize(productionFile(run.job_root,p1));if(Math.max(s1.width,s1.height)<2048)throw new Error("诊断三输入首帧必须已达到2K，不自动生成");
        const frame0=assertPath(join(ensureBase(run),"reference-frame0-original.png"));if(!existsSync(frame0))await ffmpeg(["-i",productionFile(run.job_root,source),"-frames:v","1",frame0],{timeoutMs:120000});
        return ok({first_frame:p1,first_frame_asset:asset(run,productionFile(run.job_root,p1)),reference_frame0:rel(run,frame0),diagnostic_asset_exception:{omit_character_card:true,normal_2k_four_view_acceptance:false}},"显式诊断三输入，2K首帧技术通过，无人物卡；身份与首帧姿态待审","review_pending");
      }
      const s1=imageSize(productionFile(run.job_root,p1)),s2=imageSize(productionFile(run.job_root,p2));
      if(run.config.diagnostic_only===true&&run.config.diagnostic_legacy_assets===true){
        const frame0=assertPath(join(ensureBase(run),"reference-frame0-original.png"));if(!existsSync(frame0))await ffmpeg(["-i",productionFile(run.job_root,source),"-frames:v","1",frame0],{timeoutMs:120000});
        return ok({first_frame:p1,character_card:p2,first_frame_asset:asset(run,productionFile(run.job_root,p1)),character_card_asset:asset(run,productionFile(run.job_root,p2)),reference_frame0:rel(run,frame0),diagnostic_asset_exception:{legacy_dimensions:true,character_format:run.config.diagnostic_character_format,normal_2k_four_view_acceptance:false}},"诊断复现既有素材，不重生2K或冒称规范卡合格；实际身份与资产范围待审","review_pending");
      }
      if((Math.max(s1.width,s1.height)<2048||Math.max(s2.width,s2.height)<2048)&&!run.config.asset_upgrade_authorized)throw new Error("人物首帧或规范卡未达到2K，补齐资产需用户明确授权；未提交生成");
      const frame0=assertPath(join(ensureBase(run),"reference-frame0-original.png"));if(!existsSync(frame0))await ffmpeg(["-i",productionFile(run.job_root,source),"-frames:v","1",frame0],{timeoutMs:120000});
      let first=p1,card=p2;
      if(Math.max(s1.width,s1.height)<2048){
        const result=await job(run,"asset-first-frame-2k","image",async()=>{
          const pose=String(run.inputs.first_frame_pose_description??"").trim();
          if(!pose)throw new Error("补齐首帧须先依据实际参考第0帧明确姿态描述；不再将另一个人物照片混入身份参考");
          const sourceSha=mediaFileSHA(productionFile(run.job_root,p1));
          const enhanced=await runtime.enhanceModelPrompt(run.project_id,`rgb-pose:${jobId(run,'asset-first-frame-2k')}`,pose,{
            point:'video.rgb_first_frame_pose',binding_id:'qwen21-rgb-first-frame',model:'Qwen-Image-2.1',identity:'buildQwenEditGraph:pose-v1',max_length:2000,
            context:{source_sha256:sourceSha,input_config_sha256:run.input_config_sha256},
            rules:'仅输出图像编辑中的人物姿态描述。保持原来的动作意图与起始状态，明确重心、朝向、视线和手部位置，不增加动作的后续阶段、人物、服装、外貌或背景细节。不改变原图身份和媒介，不生成视频提示词、参数或图号。',
          });
          if(mediaFileSHA(productionFile(run.job_root,p1))!==sourceSha)throw new Error('增强等待期间首帧来源已变化，未提交图片生成');
          write(run,join(base(run),'asset-first-frame-2k','prompt-enhancement.json'),JSON.stringify({original_prompt:pose,prompt:enhanced?.prompt??pose,enhancement_id:enhanced?.enhancement_id??null,source_sha256:sourceSha}));
          const a=await upload(run,p1,"first-source.png");
          const graph=buildQwenEditGraph({first_frame:a,width:1152,height:2048,resolution:1024,seed:Number(run.config.seed),text:`只修改这张图中人物的姿态：${enhanced?.prompt??pose}。其余严格保持原图同一人物的身份、外貌、服装、配饰及背景，保持原图媒介。全身入画，完整保留头顶与双脚。`}).graph;
          graph["27"]!.inputs.steps=40;graph["29"]!.inputs.filename_prefix=`${run.run_id}/first2k`;return graph;
        });
        if(result.running)return ok({asset_job:result.receipt,task_id:result.prompt_id},"2K姿势首帧参考编辑正在生成","running");first=result.path!;
      }
      if(Math.max(s2.width,s2.height)<2048){
        const result=await job(run,"asset-character-card-2k","image",async()=>{
          const a=await upload(run,p1,"character-identity.png");
          const t=json(join(options.repoRoot,".agents/skills/image-edit-forge/references/character-card-fixed-v1.json"));
          const prompt=t.qwen_prompt.replace("{description}","精确保留参考图甜系少女的同一张脸、长发与发饰、浅色针织开衫、花纹连衣裙、袜子与鞋，完整衣装细节不改款。").replace("{style}","保持参考图原有三维动漫人物渲染风格，不转换真人摄影或另一种媒介");
          const graph=buildQwenEditGraph({first_frame:a,width:2048,height:1152,resolution:1024,seed:Number(run.config.seed),text:prompt}).graph;
          graph["27"]!.inputs.steps=40;graph["29"]!.inputs.filename_prefix=`${run.run_id}/card2k`;return graph;
        });
        if(result.running)return ok({first_frame_asset:asset(run,productionFile(run.job_root,first)),asset_job:result.receipt,task_id:result.prompt_id},"2K四视图人物卡正在生成","running");card=result.path!;
      }
      if(Math.max(...Object.values(imageSize(productionFile(run.job_root,first))))<2048||Math.max(...Object.values(imageSize(productionFile(run.job_root,card))))<2048)throw new Error("新人物资产仍未达到真实2K输出");
      return ok({first_frame:first,character_card:card,first_frame_asset:asset(run,productionFile(run.job_root,first)),character_card_asset:asset(run,productionFile(run.job_root,card)),reference_frame0:rel(run,frame0)},"真实2K资产技术通过；需审看身份、衣着、四视布局及首帧姿势","review_pending");
    }
    if(id==="S2"){
      const output=rel(run,assertPath(join(ensureBase(run),"normalized"))),rp=assertPath(join(run.job_root,output,"preprocessing.json"));
      const refSize=run.config.diagnostic_only===true&&run.config.diagnostic_reference_size?run.config.diagnostic_reference_size:size;
      const prep=existsSync(rp)?json(rp):await prepareMotionReference(run.job_root,{source,...(sources.audio?{audio_source:sources.audio}:{}),reference_audio_source:sources.mode==="embedded_paired"?"embedded_video":"separate_original",output,output_size:refSize,...(run.config.crop?{crop:run.config.crop}:{}),...(run.config.diagnostic_only===true?{diagnostic_nonstandard_aspect:true,...(run.config.diagnostic_duration_seconds?{diagnostic_duration_seconds:run.config.diagnostic_duration_seconds}:{})}:{})});
      if(Number(prep.reference_pixels)>size.width*size.height)throw new Error("参考视频像素超过输出像素");
      if(run.config.diagnostic_only!==true||run.config.enforce_first_reference_aspect===true)assertMotionFirstReferenceAspect(stage(run,"S1").first_frame_asset,prep.video);
      return ok({...prep,manifest:rel(run,rp)},sources.mode==="embedded_paired"?"带原声RGB视频已规范化，独立原音只为输出保留；两份原声全包一致":"纯画面与纯原音已隔离，原音全包一致；需审看全片裁切安全及第0帧姿势","review_pending");
    }
    if(id==="S3"){
      const a=stage(run,"S1"),p=stage(run,"S2"),c=(omit?H3RGBMotionFirstFrameInputs:H3RGBMotionInputs).parse({first_frame:a.first_frame,...(!omit?{character_card:a.character_card}:{}),reference_video:p.video.path,original_audio:p.audio.path,config:{preset:run.config.preset,target_megapixels:run.config.target_megapixels,aspect:run.config.aspect,seed:run.config.seed,backend:"local",memory_mode:run.config.memory_mode,reference_audio_source:run.config.reference_audio_source}});
      if(run.config.diagnostic_only!==true||run.config.enforce_first_reference_aspect===true)assertMotionFirstReferenceAspect(a.first_frame_asset,p.video);
      if(c.config.memory_mode!=="normal")throw new Error("此受管绑定当前只验证normal模式，不冒充low已支持");
      await runtime.ensureLocalGpuReady();const info=await client.snapshot("object_info");
      const g=buildBoundGraph(run,{first_frame:"first.png",...(!omit?{character_card:"card.png"}:{}),reference_video_path:"video.mp4",original_audio:"audio.m4a",...size,frames:Number(stage(run,"S0").frames),fps:24,seed:c.config.seed,preset:c.config.preset,prefix:run.run_id,...diagnosticOptions(run)});
      bindMotionResourceNames(g.graph,info);
      for(const n of Object.values(g.graph)){
        if(!info[n.class_type])throw new Error(`缺少节点${n.class_type}`);
        for(const key of ["unet_name","clip_name","vae_name","lora_name"]){const value=n.inputs[key];if(!value)continue;const choices=info[n.class_type].input?.required?.[key]?.[0]??info[n.class_type].input?.optional?.[key]?.[0];if(Array.isArray(choices)&&!choices.includes(value))throw new Error(`节点未提供资源${value}`);}
      }
      const promptCheck=run.config.diagnostic_only===true?{execution_status:createHash("sha256").update(String(g.config.prompt)).digest("hex")===run.config.prompt_sha256?"succeeded":"failed",scope:"frozen_diagnostic_prompt_not_official_format_acceptance"}:await runACPTool("check-prompt",{text:g.config.prompt,profile:"h3-rgb-four-ref",duration_seconds:Number(stage(run,"S0").frames)/24});
      if(promptCheck.execution_status!=="succeeded")throw new Error("提示词专用校验失败");
      const rp=put(run,"S3-binding.json",{inputs:c,config:g.config,backend:options.comfyUrl,node_types:Object.values(g.graph).map(x=>x.class_type),promptCheck});
      return ok({resolved_config:rp,binding_asset:{path:rp,sha256:mediaFileSHA(productionFile(run.job_root,rp))},binding:"h3-rgb-four-assets-local-v1",config:g.config},"四输入、首帧Guide、8/30档位、混合底模与Repair .3、Sage已回读核验");
    }
    if(id==="S4"){
      const a=stage(run,"S1"),p=stage(run,"S2");
      if(run.config.diagnostic_only!==true||run.config.enforce_first_reference_aspect===true)assertMotionFirstReferenceAspect(a.first_frame_asset,p.video);
      const result=await job(run,"motion-generation","video",async()=>{
        const first=await upload(run,a.first_frame,"first.png"),card=omit?undefined:await upload(run,a.character_card,"card.png"),video=await upload(run,p.video.path,"rgb.mp4","video/mp4"),audio=await upload(run,p.audio.path,"original.m4a","audio/mp4");
        const uploadedGuides=[];for(const [index,guide]of poseGuideSources(run).entries())uploadedGuides.push({image:await upload(run,guide.image,`pose-guide-${index}.png`),frame_idx:guide.frame_idx});
        const health=await client.health(),argv=(health.system_stats as any)?.system?.argv??[],i=argv.indexOf("--input-directory"),inputDir=i>=0?argv[i+1]:join(options.comfyRoot,"input");
        return buildBoundGraph(run,{first_frame:first,character_card:card,reference_video_path:join(inputDir,video),original_audio:audio,...size,frames:Number(stage(run,"S0").frames),fps:24,seed:Number(run.config.seed),preset:run.config.preset as "daily"|"final",prefix:`${run.run_id}/motion`,...diagnosticOptions(run),...(uploadedGuides.length?{diagnostic_pose_guides:uploadedGuides}:{})}).graph;
      });
      return ok({task_id:result.prompt_id,execution_receipt:result.receipt,...(result.path?{generated_video:result.path,generated_video_asset:{path:result.path,sha256:mediaFileSHA(productionFile(run.job_root,result.path))}}:{})},result.running?"H3推理正在运行":"真实生成完成，待原音装配",result.running?"running":"passed");
    }
    if(id==="S5"){
      const raw=productionFile(run.job_root,stage(run,"S4").generated_video),audio=productionFile(run.job_root,stage(run,"S2").audio.path),p=assertPath(join(ensureBase(run),"final-original-audio.mp4"));
      if(!existsSync(p))await ffmpeg(["-i",raw,"-i",audio,"-map","0:v:0","-map","1:a:0","-c:v","copy","-c:a","copy","-movflags","+faststart",p],{timeoutMs:120000});
      const probe=await probeMotionMedia(p),v=probe.streams.find(s=>s.codec_type==="video"),as=probe.streams.filter(s=>s.codec_type==="audio");
      if(v?.width!==size.width||v.height!==size.height||v.avg_frame_rate!=="24/1"||Number(v.nb_read_frames)!==Number(stage(run,"S0").frames)||as.length!==1||Math.abs(Number(v.duration)-Number(stage(run,"S0").duration))>.05)throw new Error("成片尺寸/帧数/时长/音轨数量与冻结配置失配");
      const packets=await originalAudioPacketHashes(audio),final=await originalAudioPacketHashes(p);if(JSON.stringify(packets)!==JSON.stringify(final))throw new Error("最终原音包不完整或被改变");
      const originalProbe=await probeMotionMedia(audio),originalTrack=originalProbe.streams.find(s=>s.codec_type==="audio") as any,finalTrack=as[0] as any;
      if(Math.abs(Number(originalTrack.start_time??0)-Number(finalTrack.start_time??0))>.01||Number((v as any).start_time??0)!==0)throw new Error("音画起点发生变化，不接受仅数据包内容相同");
      await ffmpeg(["-xerror","-i",p,"-f","null","-"],{timeoutMs:120000});
      const record={video:{path:rel(run,p),sha256:mediaFileSHA(p)},probe,original_audio_packets:packets.length,all_original_packets_unchanged:true,elapsed_total_seconds:(Date.now()-Date.parse(run.created_at))/1000};
      return ok({...record,technical_receipt:put(run,"S5-technical.json",record),final_video:rel(run,p)},"全片技术核验完成，完整原音逐包复制且音轨唯一");
    }
    const final=stage(run,"S5").final_video,output=rel(run,assertPath(join(ensureBase(run),"final-review-frames")));
    if(!existsSync(join(run.job_root,output)))await runACPTool("frames",{source:final,output,mode:"uniform",interval:0.5},run.job_root);
    return ok({final_video:final,review_frames:output,reference_video:stage(run,"S2").video.path,first_frame:stage(run,"S1").first_frame,...(!omit?{character_card:stage(run,"S1").character_card}:{})},"真实成片已准备内容审看，技术成功不代替身份/动作/手部与运镜质量判断","review_pending");
  }
  return {assertRunRoot,checkClosure,execute,restoreActive:async(runs)=>{
    const result:H3RestoreResult={restored:[],not_restored:[]};
    for(const run of runs){
      try{
        assertRunRoot(run);
        for(const key of ["asset-first-frame-2k","asset-character-card-2k","motion-generation"]){
          const rp=assertPath(join(base(run),key,"job.json"));if(!existsSync(rp))continue;const r=json(rp),id=jobId(run,key);if(!["running","submitting"].includes(r.status))continue;
          if(r.client_id!==id||r.input_config_sha256!==run.input_config_sha256)throw new Error("恢复任务归属失配，不能放行GPU队列");
          if(r.prompt_id){activePrompts.set(id,r.prompt_id);await acquire(run,id,r.prompt_id);}else await acquire(run,id);
          result.restored.push(id);
        }
      }catch(error){if(!(error instanceof H3WorkRootError))throw error;result.not_restored.push({run_id:run.run_id,reason:error.message});}
    }
    return result;
  },assertNoActiveJobs:(run)=>{
    for(const key of ["asset-first-frame-2k","asset-character-card-2k","motion-generation"]){const p=assertPath(join(base(run),key,"job.json"));if(existsSync(p)&&["running","submitting"].includes(json(p).status))throw new Error("存在已提交或提交未知的原任务，不能修改闭包后重新推理");}
  },cancel:async({run})=>{
    assertRunRoot(run);
    const evidence:string[]=[];let confirmed=true;
    for(const key of ["asset-first-frame-2k","asset-character-card-2k","motion-generation"]){
      const rp=assertPath(join(base(run),key,"job.json"));if(!existsSync(rp))continue;const r=json(rp),id=jobId(run,key);
      if(!["running","submitting"].includes(r.status))continue;
      if(!r.prompt_id){const q=await client.snapshot("queue"),h=await client.snapshot("history");const entries=[...(q.queue_running??[]),...(q.queue_pending??[]),...Object.values(h).map((x:any)=>x.prompt)].filter(x=>Array.isArray(x)&&x[3]?.client_id===id&&h3MotionSopHash(x[2])===r.graph_sha256);if(entries.length!==1){confirmed=false;evidence.push(`${rel(run,rp)}:submission_unknown`);continue;}r.prompt_id=entries[0][1];}
      const q=await client.snapshot("queue"),h=await client.snapshot(`history/${encodeURIComponent(r.prompt_id)}`),entry=[...(q.queue_running??[]),...(q.queue_pending??[])].find((x:any)=>x[1]===r.prompt_id)??h[r.prompt_id]?.prompt;
      if(!entry||entry[3]?.client_id!==id||h3MotionSopHash(entry[2])!==r.graph_sha256){confirmed=false;evidence.push(`${rel(run,rp)}:ownership_not_proven`);continue;}
      assertRunRoot(run);await client.cancelPrompt(r.prompt_id);const after=await client.snapshot("queue");
      if([...(after.queue_running??[]),...(after.queue_pending??[])].some((x:any)=>x[1]===r.prompt_id)){confirmed=false;evidence.push(`${r.prompt_id}:cancel_requested_not_confirmed`);}
      else{r.status="canceled";write(run,rp,JSON.stringify(r,null,2));finish(id);evidence.push(`${r.prompt_id}:cancel_confirmed`);}
    }
    return {confirmed,evidence,reason:confirmed?"只取消本次冻结SOP归属任务，后端对账已无在运行任务":"取消尚未确认或提交未知，保留blocked并继续原任务对账"};
  },review:async({run,stage:id},ref)=>{
    assertRunRoot(run);
    const descriptor=runtime.getMaterialV2(ref.material_id),{bytes}=runtime.readMaterialV2Bytes(ref.material_id);
    if(descriptor.project_id!==run.project_id||descriptor.sha256!==ref.sha256||createHash("sha256").update(bytes).digest("hex")!==ref.sha256||ref.revision!==1)throw new Error("审看证据CAS身份与项目不匹配");
    const d=JSON.parse(bytes.toString("utf8"));
    if(d.schema!=="h3-motion-observation-v1"||d.run_id!==run.run_id||d.stage!==id||d.input_config_sha256!==run.input_config_sha256||!Array.isArray(d.observed_media)||!d.observed_media.length||!Array.isArray(d.checks)||!d.checks.length||!d.observer?.trim())throw new Error("审看缺少冻结来源、实际观察媒体及逐项内容证据");
    for(const m of d.observed_media)if(!m.path||mediaFileSHA(productionFile(run.job_root,m.path))!==m.sha256)throw new Error("审看媒体SHA已经变化");
    const requiredMedia=id==="S1"?[stage(run,"S1").first_frame,...(run.config.diagnostic_only===true&&run.config.omit_character_card===true?[]:[stage(run,"S1").character_card]),stage(run,"S1").reference_frame0]:id==="S2"?[stage(run,"S1").first_frame,stage(run,"S2").video.path,stage(run,"S2").first_frame_evidence]:id==="S6"?[stage(run,"S5").final_video]:[];
    if(requiredMedia.some(p=>!d.observed_media.some((m:any)=>m.path===p)))throw new Error("审看证据未覆盖当前阶段全部必需媒体");
    const requiredChecks=id==="S1"?(run.config.diagnostic_only===true&&run.config.diagnostic_legacy_assets===true?["identity","asset_coverage"]:["identity","wardrobe","views","head_integrity","frame0_pose"]):id==="S2"?(run.config.diagnostic_only===true?["crop_safety","no_black_borders","complete_timeline"]:["crop_safety","frame0_pose","no_black_borders","complete_timeline"]):id==="S6"?["identity","motion","camera","hands","audio_sync"]:[];
    if(!["full_video","sampled_frames","asset_images"].includes(d.coverage)||requiredChecks.some(k=>!d.checks.some((x:any)=>x.check_id===k)))throw new Error("审看范围或必需内容检查不完整");
    if(d.checks.some((x:any)=>typeof x.reason!=="string"||!x.reason.trim()||!Array.isArray(x.evidence)||!x.evidence.length))throw new Error("审看逐项证据不完整");
    const decision=d.checks.some((x:any)=>x.passed===false)?"rework":d.checks.every((x:any)=>x.passed===true)?"pass":"cannot_judge";
    return {decision,evidence:[ref.material_id,...d.observed_media.map((m:any)=>m.path)],reason:d.reason??"实际媒体观察结果"};
  }};
}

