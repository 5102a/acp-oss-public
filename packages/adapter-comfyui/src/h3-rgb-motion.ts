import { buildH3RGBMotionPrompt, resolveH3RGBPreset, PlatformError, assertH3RGBMotionSingleSegment } from "@acp/contract";
export type MotionGraph=Record<string,{class_type:string;inputs:Record<string,unknown>}>;
/** Unused input slots are absent, never null/empty placeholders or stale links. */
export function assertH3RGBMotionReferencePorts(graph:MotionGraph,policy:{character_card?:boolean;audio_mode?:"none"|"standalone"|"paired";video_source?:"50"|"55";reference_order?:"first_frame_first"|"character_card_first";reference_audio_source?:"separate_original"|"embedded_video"}={}):void {
  const node=graph["5"];
  if(node?.class_type!=="MiniMaxH3ReferenceToVideo")throw new Error("动作迁移参考节点身份不正确");
  const cardFirst=policy.reference_order==="character_card_first";
  if(cardFirst&&policy.character_card===false)throw new Error("人物卡优先顺序需要实际人物卡");
  const expected:Record<string,unknown>={"ref_images.ref_image_0":[cardFirst?"31":"30",0],"ref_videos.ref_video_0":[policy.video_source??(graph["55"]?"55":"50"),0]};
  if(policy.character_card!==false)expected["ref_images.ref_image_1"]=[cardFirst?"30":"31",0];
  const audio=policy.audio_mode??"paired";
  const embedded=policy.reference_audio_source==="embedded_video";
  if(embedded&&audio!=="paired")throw new Error("带原声参考视频必须使用配对音频，不能重复或改为独立音频参考");
  if(audio!=="none")expected[audio==="paired"?"ref_video_audios.ref_video_audio_0":"ref_audios.ref_audio_0"]=embedded?["50",2]:["60",0];
  if(embedded&&JSON.stringify(graph["14"]?.inputs.audio)!==JSON.stringify(["60",0]))throw new Error("独立原音输出只能由保存分支使用");
  const fixed=new Set(["clip","vae","audio_vae","width","height","length","prompt","ref_image_size"]);
  for(const key of Object.keys(node.inputs))if(!fixed.has(key)&&!Object.hasOwn(expected,key))throw new Error(`未使用参考端口必须不存在，禁止任何连线或占位值：${key}`);
  for(const [key,value]of Object.entries(expected))if(JSON.stringify(node.inputs[key])!==JSON.stringify(value))throw new Error(`参考端口缺失或接错：${key}`);
}
export function buildH3RGBMotionGraph(p:{first_frame:string;character_card?:string;reference_video_path:string;original_audio:string;reference_audio_source?:"separate_original"|"embedded_video";width:number;height:number;frames:number;fps:number;seed:number;preset:"daily"|"final";prefix:string;diagnostic_only?:boolean;omit_character_card?:boolean;diagnostic_prompt?:string;diagnostic_audio_conditioning?:"none"|"standalone"|"paired";diagnostic_ref_image_size?:"match"|"max";diagnostic_reference_order?:"first_frame_first"|"character_card_first";diagnostic_pose_guides?:Array<{image:string;frame_idx:number}>;diagnostic_paired_audio_target_guide?:boolean}):{graph:MotionGraph;config:Record<string,unknown>} {
  const omit=p.diagnostic_only===true&&p.omit_character_card===true;
  if((p.omit_character_card&&!omit)||(!p.character_card&&!omit)||(omit&&p.character_card))throw new Error("缺人物卡仅允许显式诊断omit_character_card，且不得同时提供卡");
  const standard=p.width*16===p.height*9||p.width*9===p.height*16,near=Math.abs(p.width/p.height/(p.width>p.height?16/9:9/16)-1)<=.02;
  if(p.width%32||p.height%32||(!standard&&!(p.diagnostic_only&&near))||!Number.isInteger(p.frames)||p.frames<5||p.fps!==24)throw new PlatformError("VALIDATION_FAILED","H3 RGB尺寸/帧数/24fps契约不符合","使用冻结的标准比例与完整原帧数。",422);
  assertH3RGBMotionSingleSegment(p.frames,p.fps);
  if(!p.diagnostic_only&&(p.diagnostic_prompt||p.diagnostic_audio_conditioning||p.diagnostic_ref_image_size||p.diagnostic_reference_order))throw new Error("诊断覆写不能进入正常生产配方");
  const referenceOrder=p.diagnostic_reference_order??"first_frame_first";
  if(referenceOrder==="character_card_first"&&omit)throw new Error("人物卡优先顺序需要实际人物卡");
  const audio=p.diagnostic_audio_conditioning??"paired";
  const audioTargetGuide=p.diagnostic_paired_audio_target_guide??false;
  if(typeof audioTargetGuide!=="boolean"||(audioTargetGuide&&(!p.diagnostic_only||audio!=="paired")))throw new Error("原音时间线锚点仅允许配对音频的显式诊断，不改默认配方");
  const referenceAudioSource=p.reference_audio_source??"separate_original",embedded=referenceAudioSource==="embedded_video";
  if(embedded&&audio!=="paired")throw new Error("带原声参考视频必须使用配对音频");
  let prompt=p.diagnostic_prompt??buildH3RGBMotionPrompt(p.frames/p.fps,{original_audio:audio!=="none",character_card:!omit});
  if(!p.diagnostic_prompt&&referenceOrder==="character_card_first")prompt=prompt.replace(/<Picture ([12])>/g,(_,n)=>`<Picture ${n==="1"?"2":"1"}>`);
  const poseGuides=p.diagnostic_pose_guides??[];
  if(p.diagnostic_pose_guides!==undefined&&!p.diagnostic_only)throw new Error("内部姿态锚点仅允许显式诊断，不改默认配方");
  if(!Array.isArray(poseGuides)||poseGuides.length>8)throw new Error("内部姿态锚点最多8个");
  let lastGuideFrame=0;
  for(const guide of poseGuides){if(typeof guide.image!=="string"||!guide.image.trim()||!Number.isInteger(guide.frame_idx)||guide.frame_idx<=lastGuideFrame||guide.frame_idx>=p.frames)throw new Error("姿态锚点需要真实图像，按帧序递增且位于原参考范围内，不重复首帧");lastGuideFrame=guide.frame_idx;}
  const preset=resolveH3RGBPreset(p.preset),length=Math.ceil((p.frames-5)/17)*17+5,pad=length-p.frames;
  if(omit&&(/<Picture 2>|character sheet|four-view|appearance panels/i.test(prompt)))throw new Error("三输入提示词不得残留人物卡内容");
  const g:MotionGraph={
    "1":{class_type:"UNETLoader",inputs:{unet_name:preset.base_model,weight_dtype:"default"}},
    "2":{class_type:"CLIPLoader",inputs:{clip_name:"qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors",type:"minimax",device:"default"}},
    "3":{class_type:"VAELoader",inputs:{vae_name:"minimax_h3_video_vae_fp16.safetensors"}},
    "4":{class_type:"VAELoader",inputs:{vae_name:"minimax_h3_audio_vae_fp32.safetensors"}},
    "30":{class_type:"LoadImage",inputs:{image:p.first_frame}},"31":{class_type:"LoadImage",inputs:{image:p.character_card}},
    "50":{class_type:"VHS_LoadVideoPath",inputs:{video:p.reference_video_path,force_rate:24,custom_width:0,custom_height:0,frame_load_cap:p.frames,skip_first_frames:0,select_every_nth:1,format:"AnimateDiff",force_size:"Disabled"}},
    "60":{class_type:"LoadAudio",inputs:{audio:p.original_audio}},
    "203":{class_type:"LoraLoaderModelOnly",inputs:{model:[p.preset==="daily"?"200":"1",0],lora_name:preset.motion_repair_model,strength_model:0.3}},
    "201":{class_type:"PathchSageAttentionKJ",inputs:{model:["203",0],sage_attention:"auto",allow_compile:false}},
    "202":{class_type:"MiniMaxH3MemoryEfficientSageAttentionPatch",inputs:{model:["201",0]}},
    "5":{class_type:"MiniMaxH3ReferenceToVideo",inputs:{clip:["2",0],vae:["3",0],audio_vae:["4",0],width:p.width,height:p.height,length,prompt,ref_image_size:"match","ref_images.ref_image_0":["30",0],"ref_images.ref_image_1":["31",0],"ref_videos.ref_video_0":[pad?"55":"50",0]}},
    "57":{class_type:"MiniMaxH3AddGuide",inputs:{image:["30",0],latent:["5",1],positive:["5",0],vae:["3",0],frame_idx:0}},
    "52":{class_type:"VRAM_Debug",inputs:{any_input:["57",0],empty_cache:true,unload_all_models:true,gc_collect:true}},
    "7":{class_type:"RandomNoise",inputs:{noise_seed:p.seed}},"8":{class_type:"BasicGuider",inputs:{model:["202",0],conditioning:["52",0]}},
    "9":{class_type:"KSamplerSelect",inputs:{sampler_name:"euler"}},"10":{class_type:"BasicScheduler",inputs:{model:["202",0],scheduler:"simple",steps:preset.steps,denoise:1}},
    "11":{class_type:"SamplerCustomAdvanced",inputs:{noise:["7",0],guider:["8",0],sampler:["9",0],sigmas:["10",0],latent_image:["5",1]}},
    "12":{class_type:"VAEDecode",inputs:{samples:["11",0],vae:["3",0]}},
    "58":{class_type:"ImageFromBatch",inputs:{image:["12",0],batch_index:0,length:p.frames}},
    "14":{class_type:"CreateVideo",inputs:{images:["58",0],fps:p.fps}},"15":{class_type:"SaveVideo",inputs:{video:["14",0],filename_prefix:p.prefix,format:"mp4",codec:"h264"}}
  };
  let guidePositive:[string,number]=["57",0];
  poseGuides.forEach((guide,index)=>{const imageId=String(600+index),guideId=String(700+index);g[imageId]={class_type:"LoadImage",inputs:{image:guide.image}};g[guideId]={class_type:"MiniMaxH3AddGuide",inputs:{image:[imageId,0],latent:["5",1],positive:guidePositive,vae:["3",0],frame_idx:guide.frame_idx}};guidePositive=[guideId,0];});
  if(poseGuides.length)g["52"]!.inputs.any_input=guidePositive;
  if(p.preset==="daily")g["200"]={class_type:"MiniMaxH3TurboLoRA",inputs:{model:["1",0],lora_name:preset.accelerator_model,strength:1,low_vram:false}};
  if(omit){delete g["31"];delete g["5"]!.inputs["ref_images.ref_image_1"];}
  if(audio!=="none")g["5"]!.inputs[audio==="paired"?"ref_video_audios.ref_video_audio_0":"ref_audios.ref_audio_0"]=embedded?["50",2]:["60",0];
  else delete g["60"];
  if(audioTargetGuide){
    // Keep the paired <Audio 1> presentation, but encode that single soundtrack
    // at target time zero instead of packing a joint video_audio reference block.
    delete g["5"]!.inputs.audio_vae;
    g["57"]!.inputs.audio=embedded?["50",2]:["60",0];
    g["57"]!.inputs.audio_vae=["4",0];
  }
  // Paired original audio is both a model reference and the saved soundtrack.
  // Standalone audio remains conditioning only; do not mix model-generated audio.
  if(audio==="paired")g["14"]!.inputs.audio=["60",0];
  if(referenceOrder==="character_card_first"){
    g["5"]!.inputs["ref_images.ref_image_0"]=["31",0];
    g["5"]!.inputs["ref_images.ref_image_1"]=["30",0];
  }
  if(p.diagnostic_ref_image_size)g["5"]!.inputs.ref_image_size=p.diagnostic_ref_image_size;
  if(pad){g["53"]={class_type:"ImageFromBatch",inputs:{image:["50",0],batch_index:p.frames-1,length:1}};g["54"]={class_type:"RepeatImageBatch",inputs:{image:["53",0],amount:pad}};g["55"]={class_type:"ImageBatch",inputs:{image1:["50",0],image2:["54",0]}};}
  assertH3RGBMotionReferencePorts(g,{character_card:!omit,audio_mode:audio,video_source:pad?"55":"50",reference_order:referenceOrder,reference_audio_source:referenceAudioSource});
  return {graph:g,config:{...preset,width:p.width,height:p.height,frames:p.frames,fps:p.fps,length,temporal_padding:pad,seed:p.seed,media_inputs:2+Number(!omit)+Number(audio!=="none"),prompt,audio_conditioning:audio,reference_audio_source:referenceAudioSource,independent_audio_model_reference:!embedded&&audio!=="none",audio_output:audio==="paired"?"paired_original":"none",reference_order:referenceOrder,...(audioTargetGuide?{audio_conditioning_placement:"target_timeline_guide"}:{}),...(poseGuides.length?{pose_guide_frame_indices:poseGuides.map(g=>g.frame_idx),pose_guide_count:poseGuides.length}:{}),diagnostic_only:Boolean(p.diagnostic_only),ref_image_size:p.diagnostic_ref_image_size??"match"}};
}


