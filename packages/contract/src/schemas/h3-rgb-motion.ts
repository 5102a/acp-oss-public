import { z } from "zod";
import { MediaRelativePath } from "./production-media.ts";

export const H3MotionAspect = z.enum(["16:9", "9:16"]);
/** Project production policy, not an asserted universal H3 model limit. */
export const H3_RGB_MOTION_MAX_REFERENCE_SECONDS = 10;
export const H3_RGB_MOTION_FPS = 24;
export function assertH3RGBMotionSingleSegment(frames:number,fps=H3_RGB_MOTION_FPS):void {
  if(!Number.isSafeInteger(frames)||frames<5||fps!==H3_RGB_MOTION_FPS)throw new Error("动作迁移需要24fps及至少5个真实参考帧");
  if(frames>fps*H3_RGB_MOTION_MAX_REFERENCE_SECONDS)throw new Error("单段动作迁移参考最长10秒；超过10秒必须分段并使用前段真实Latent续写，禁止冷启动拼接");
}
export function assertH3RGBMotionCloudDuration(duration:unknown):void {
  if(typeof duration!=="number"||!Number.isFinite(duration)||duration<=0||duration>H3_RGB_MOTION_MAX_REFERENCE_SECONDS)throw new Error("动作迁移云端须明确给出不超过10秒的分段时长；0/完整长片不能直接提交，先做时长规划及Latent续写绑定");
}
/** Planning only. An RGB latent exporter/continuation binding is still required. */
export function planH3RGBMotionDuration(frames:number) {
  if(!Number.isSafeInteger(frames)||frames<5)throw new Error("规划需要至少5帧的24fps参考视频");
  if(frames>240*10000)throw new Error("单次时长规划最多10000段，请分页规划，不能分配无界时间窗数组");
  const limit=H3_RGB_MOTION_FPS*H3_RGB_MOTION_MAX_REFERENCE_SECONDS,context=22;
  const segments:Array<{index:number;mode:"first_frame"|"latent_continuation";source_start_frame:number;source_end_frame:number;new_frames:number;context_frames:number;reference_start_frame:number;reference_end_frame:number;requires_previous_generated_latent:boolean}>=[];
  let start=0;
  while(start<frames){const inherited=start===0?0:context,newFrames=Math.min(frames-start,limit-inherited);
    segments.push({index:segments.length+1,mode:start===0?"first_frame":"latent_continuation",source_start_frame:start,source_end_frame:start+newFrames,new_frames:newFrames,context_frames:inherited,reference_start_frame:start-inherited,reference_end_frame:start+newFrames,requires_previous_generated_latent:start!==0});start+=newFrames;}
  return {policy:"project_reference_max10_latent_continuation",fps:H3_RGB_MOTION_FPS,total_frames:frames,total_seconds:frames/H3_RGB_MOTION_FPS,max_reference_seconds:H3_RGB_MOTION_MAX_REFERENCE_SECONDS,route:segments.length===1?"single_segment":"latent_continuation",segments,execution_status:segments.length===1?"single_segment_plan":"requires_rgb_latent_execution_binding",scope:"timeline planning only; no inference or verified latent transfer"};
}
export const H3MotionSize = z.object({width:z.number().int().positive().max(8192),height:z.number().int().positive().max(8192)}).strict();
export const H3MotionCrop = z.object({x:z.number().int().nonnegative(),y:z.number().int().nonnegative(),width:z.number().int().positive(),height:z.number().int().positive()}).strict();
export const H3MotionGeometryInput = H3MotionSize.extend({aspect:H3MotionAspect.optional(),target_megapixels:z.number().positive().max(64).default(0.7)}).strict();
export const H3MotionPreprocessInput = z.object({source:MediaRelativePath,audio_source:MediaRelativePath.optional(),reference_audio_source:z.enum(["separate_original","embedded_video"]).default("separate_original"),output:MediaRelativePath,output_size:H3MotionSize,crop:H3MotionCrop.optional(),crf:z.number().int().min(0).max(30).default(16),diagnostic_nonstandard_aspect:z.boolean().default(false),diagnostic_duration_seconds:z.number().positive().max(H3_RGB_MOTION_MAX_REFERENCE_SECONDS).optional()}).strict();

/** Logical workflow boundary only; parsing does not verify files or submit GPU work. */
export const H3RGBMotionInputs = z.object({
  first_frame:MediaRelativePath,
  character_card:MediaRelativePath,
  reference_video:MediaRelativePath,
  original_audio:MediaRelativePath,
  config:z.object({
    preset:z.enum(["daily","final"]).default("daily"),
    target_megapixels:z.number().positive().max(64).default(0.7),
    aspect:z.enum(["auto","16:9","9:16"]).default("auto"),
    duration:z.literal("full_reference").default("full_reference"),
    seed:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).default(0),
    backend:z.enum(["local","runninghub_cn","runninghub_ai"]).default("local"),
    memory_mode:z.enum(["normal","low"]).default("normal"),
    reference_audio_source:z.enum(["separate_original","embedded_video"]).default("separate_original"),
  }).strict().prefault({}),
}).strict();

/** Explicit diagnostic branch only; runtime must authorize omitted character card. */
export const H3RGBMotionFirstFrameInputs = H3RGBMotionInputs.omit({character_card:true});

/** Required deliverable ports; runtime binding/media acceptance is a separate gate. */
export const H3RGBMotionOutputs = z.object({
  final_video:MediaRelativePath,
  processed_reference_video:MediaRelativePath,
  processed_reference_audio:MediaRelativePath,
  preprocessing_manifest:MediaRelativePath,
  resolved_config:MediaRelativePath,
  execution_receipt:MediaRelativePath,
  technical_receipt:MediaRelativePath,
  stage_receipts:MediaRelativePath,
  review:MediaRelativePath,
}).strict();

export function resolveH3RGBPreset(preset:"daily"|"final") {
  return {preset,steps:preset==="daily"?8:30,accelerator_enabled:preset==="daily",
    accelerator_model:preset==="daily"?"H3/minimax_h3_turbo_v4_step600_ema.safetensors":null,
    accelerator_strength:preset==="daily"?1:0,
    base_model:"minimax_h3_hybrid_fl2va_ref2va_b25-49-int8.safetensors",
    motion_repair_model:"H3/Motion_Repair_V2.safetensors",motion_repair_strength:0.3,
    attention:"sage",sampler:"euler",fb_cache_enabled:false,my_enabled:false,self_lift_enabled:false,
    load_order:preset==="daily"?["base_model","accelerator","motion_repair","sage"]:["base_model","motion_repair","sage"]};
}

export const H3MotionPromptResources=z.object({first_frame:z.boolean().default(true),character_card:z.boolean().default(true),reference_video:z.boolean().default(true),original_audio:z.boolean().default(true),continuous_shot:z.boolean().default(true)}).strict();
/** Fixed legacy-simple six-section template v9; video soundtrack is paired audio. */
export function buildH3RGBMotionPrompt(durationSeconds=10,resources:Partial<z.infer<typeof H3MotionPromptResources>>={}):string {
  if(!Number.isFinite(durationSeconds)||durationSeconds<=0)throw new Error("提示词时长必须来自真实参考帧数");
  if(durationSeconds>H3_RGB_MOTION_MAX_REFERENCE_SECONDS)throw new Error("单段动作迁移提示词最长10秒，长片须使用分段Latent续写模板");
  const r=H3MotionPromptResources.parse(resources),duration=Number(durationSeconds.toFixed(6));
  if(!r.reference_video||!(r.first_frame||r.character_card))throw new Error("动作迁移需要参考视频及至少一个目标人物来源");
  if(!r.continuous_shot)throw new Error("当前固定模板仅支持连续单镜头；切镜参考须使用独立多镜头分支");
  const first="<Picture 1>",card=r.first_frame?"<Picture 2>":"<Picture 1>";
  const definitions=[`<Subject 1> is the target woman in ${r.first_frame?first:card}.${r.character_card?` ${card} supplies her four-view character sheet: front, side, back and a complete head close-up, for face, hair and clothing details.`:""}`,
    ...(r.first_frame?[`${first} is the opening frame, showing the target woman and background with the pose matching the first frame of <Video 1>.`]:[]),
    `<Video 1> is the silent reference video for movement timing, poses, expressions, framing and camera movement.`,
    ...(r.original_audio?[`<Audio 1> is the synchronized original soundtrack of <Video 1>, used as its paired audio reference and the target video's final soundtrack.`]:[])];
  const retention=[`<Subject 1> (appears in [Shot 1]): fully_preserved - maintain her identity, face, hair and outfit throughout.${r.character_card?` Use the matching view in ${card} for appearance details, rendering one woman.`:""}`,
    ...(r.first_frame?[`${first} ([Shot 1] opening frame): fully_preserved - retain the opening composition, pose, visual style and background.`]:[]),
    `<Video 1> (motion and camera reference): attribute_transfer - apply its movements, timing, poses, expressions and camera movement to <Subject 1>${r.first_frame?` in the scene from ${first}`:""}. The reference dancer's appearance and location are not transferred.`,
    ...(r.original_audio?[`<Audio 1>: fully_copy - reuse the complete original signal 1:1 as the sole final audio track, preserving its original timing and all sound layers.`]:[])];
  const body=`[Shot 1] ${r.first_frame?`Begin from ${first}. `:""}<Subject 1> performs the arm movements, turns, weight shifts and steps from <Video 1> in the same order and at the original pace. ${r.first_frame?`Keep her in the scene shown in ${first}. `:""}Follow the reference framing and camera movement throughout the continuous full-body shot, with natural transitions and coherent body and hand motion.${r.original_audio?" <Audio 1> accompanies the entire shot on its original timeline, including the source's pauses or silence.":""}`;
  const types=[...(r.first_frame?["keyframe completion"]:[]),"reference generation",...(r.original_audio?["audio reuse"]:[])];
  return ["subject_definitions:",definitions.join("\n"),"summary:",`[${types.join(" + ")}] A continuous ${duration}-second full-body dance featuring <Subject 1>${r.first_frame?` in the scene shown in ${first}`:""}, following <Video 1>${r.original_audio?", with its original soundtrack <Audio 1>":""}.`,"retention_analysis:",retention.join("\n"),"detailed_description:",body,"overall_soundscape:",r.original_audio?"The original voices, ambience and sound effects already present in <Audio 1>.":"N/A","non_diegetic_music:",r.original_audio?"The original music already present in <Audio 1>.":"N/A"].join("\n");
}

export const H3RGBMotionPrompt = buildH3RGBMotionPrompt();
