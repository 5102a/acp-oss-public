import test from "node:test";
import assert from "node:assert/strict";
import { VIDEO_PIXEL_TARGET, planVideoStageDimensions, validateVideoGenerationStage, videoConfigurationSha256, validateVideoCheckpointDimensions, validateH3VideoGenerationStage, projectH3VideoStageConfiguration, type VideoStageFacts, type VideoConfiguration } from "../src/video-generation-stage.ts";
import {buildH3SingingGraph} from "../src/h3-singing.ts";
import type {SingingExecutionContract} from "../src/singing-execution.ts";
const source = "a".repeat(64), video = "b".repeat(64);
// Every generated video is one ~1MP size (768x1344 for 9:16): the approved sample IS the final, so the final configuration equals the sample configuration.
const sample: VideoConfiguration = {width:768,height:1344,fps:24,delivery_frames:345,model:"singularity20",seed:7,prompt_sha256:"c".repeat(64)};
const final: VideoConfiguration = {...sample};
const small: VideoConfiguration = {...sample,width:544,height:960};
const facts: VideoStageFacts = {current_source_sha256:source,reference_width:1080,reference_height:1920,sample:{verified:true,video_sha256:video,source_sha256:source,configuration:sample},human_approval:{approval_id:"approval1",decision:"approved",actor_type:"human_user",origin:"interactive_user_decision",user_id:"user1",user_event_id:"event1",active:true,sample_video_sha256:video,sample_configuration_sha256:videoConfigurationSha256(sample),approved_final_configuration_sha256:videoConfigurationSha256(final),source_sha256:source}};
const finalRequest = {stage:"final" as const,source_sha256:source,approval_id:"approval1"};
test("reference ratio planning preserves portrait, landscape and square; closest pixels",()=>{
  assert.equal(VIDEO_PIXEL_TARGET,768*1344);
  assert.deepEqual([planVideoStageDimensions(704,1024,"sample").width,planVideoStageDimensions(704,1024,"sample").height],[832,1216]);
  const landscape=planVideoStageDimensions(1024,704,"sample");assert.deepEqual([landscape.width,landscape.height],[1216,832]);
  const square=planVideoStageDimensions(1000,1000,"final");assert.equal(square.width,square.height);
  assert.throws(()=>planVideoStageDimensions(1,100000,"sample"),/没有满足/);
});
test("one ~1MP budget for every video: 9:16 is 768x1344, 16:9 is 1344x768, 1:1 is 1024x1024, in both stages",()=>{
  const sizes=(w:number,h:number,stage:"sample"|"final")=>{const plan=planVideoStageDimensions(w,h,stage);return [plan.width,plan.height];};
  for(const stage of ["sample","final"] as const){
    // 1080x1920 and the older 544x960-shaped references both plan the same portrait size, and the same for landscape.
    for(const [w,h] of [[1080,1920],[544,960],[576,1024],[720,1280]] as const) assert.deepEqual(sizes(w,h,stage),[768,1344],`${w}x${h} ${stage}`);
    for(const [w,h] of [[1920,1080],[960,544],[1024,576],[1280,720]] as const) assert.deepEqual(sizes(w,h,stage),[1344,768],`${w}x${h} ${stage}`);
    assert.deepEqual(sizes(1024,1024,stage),[1024,1024]);
  }
  const portrait=planVideoStageDimensions(1080,1920,"sample");
  assert.equal(portrait.pixels,VIDEO_PIXEL_TARGET);assert.equal(portrait.width%32,0);assert.equal(portrait.height%32,0);assert.ok(portrait.aspect_error<=0.02);
  // The old budgets (0.5MP samples, 0.7MP finals) are outside the +-8% window of the new target.
  for(const old of [[544,960],[576,832],[640,1120]] as const) for(const stage of ["sample","final"] as const) assert.throws(()=>validateVideoGenerationStage(stage==="sample"?{stage,source_sha256:source}:finalRequest,{...sample,width:old[0],height:old[1]},facts),/像素/);
});
test("sample requires no approval and final requires bound human decision",()=>{
  assert.equal(validateVideoGenerationStage({stage:"sample",source_sha256:source},sample,facts).human_approval_verified,false);
  assert.equal(validateVideoGenerationStage(finalRequest,final,facts).human_approval_verified,true);
  assert.throws(()=>validateVideoGenerationStage(finalRequest,final,{...facts,human_approval:undefined}),/用户/);
  assert.throws(()=>validateVideoGenerationStage({...finalRequest,approval_id:undefined},final,facts),/用户/);
});
test("agent review, technical pass, caller injected approval, revoked decisions cannot authorize",()=>{
  for(const patch of [{actor_type:"agent"},{origin:"technical_qc"},{active:false},{decision:"pending"},{user_event_id:""}]) assert.throws(()=>validateVideoGenerationStage(finalRequest,final,{...facts,human_approval:{...facts.human_approval,...patch} as any}),/用户/);
  assert.throws(()=>validateVideoGenerationStage({...finalRequest,human_approved:true} as any,final,facts),/自行注入/);
});
test("approval invalidates on actual sample bytes, source, proposal and sampled settings changes",()=>{
  assert.throws(()=>validateVideoGenerationStage(finalRequest,final,{...facts,sample:{...facts.sample!,video_sha256:"d".repeat(64)}}),/已变化/);
  assert.throws(()=>validateVideoGenerationStage(finalRequest,final,{...facts,current_source_sha256:"d".repeat(64)}),/来源/);
  assert.throws(()=>validateVideoGenerationStage({...finalRequest,source_sha256:"d".repeat(64)},final,{...facts,current_source_sha256:"d".repeat(64)}),/已变化/);
  assert.throws(()=>validateVideoGenerationStage(finalRequest,{...final,seed:8},facts),/已变化/);
  const changed={...sample,seed:8};assert.throws(()=>validateVideoGenerationStage(finalRequest,final,{...facts,sample:{...facts.sample!,configuration:changed},human_approval:{...facts.human_approval!,sample_configuration_sha256:videoConfigurationSha256(changed)}}),/内容配置/);
});
test("pixel budget, reference aspect and installed H3 stride fail closed",()=>{
  assert.throws(()=>validateVideoGenerationStage({stage:"sample",source_sha256:source},small,facts),/像素/);
  assert.throws(()=>validateVideoGenerationStage(finalRequest,small,facts),/像素/);
  assert.throws(()=>validateVideoGenerationStage({stage:"sample",source_sha256:source},{...sample,width:1024,height:1024},facts),/宽高比/);
  assert.throws(()=>validateVideoGenerationStage(finalRequest,{...final,width:768,height:1340},facts),/stride/);
});
test("stable full config hash rejects lossy undefined serialization and includes nested edits",()=>{
  assert.equal(videoConfigurationSha256({a:1,b:{z:2,y:3}}),videoConfigurationSha256({b:{y:3,z:2},a:1}));
  assert.notEqual(videoConfigurationSha256({model:{revision:1}}),videoConfigurationSha256({model:{revision:2}}));
  assert.throws(()=>videoConfigurationSha256({seed:undefined}),/完整/);assert.throws(()=>videoConfigurationSha256({x:Infinity}),/完整/);
});
test("an older 0.5MP latent cannot be relabeled to the new ~1MP sample",()=>{
  assert.throws(()=>validateVideoCheckpointDimensions([1,24,102,60,34],sample),/重新生成/);
  assert.throws(()=>validateVideoCheckpointDimensions([1,24,102,52,36],sample),/重新生成/);
  assert.equal(validateVideoCheckpointDimensions([1,24,102,84,48],sample),true);
});
test("H3 composition binds actual compiled graph fields without weakening temporal/model gate",()=>{
  const {graph}=buildH3SingingGraph({mode:"single",stage_image:"stage.png",character_image:"character.png",source_audio:"clip.flac",text:"真实源音演唱",width:768,height:1344,length:345,delivery_frames:345,source_start_frame:288,seed:7,profile:"singularity20"});
  const execution:SingingExecutionContract={workflow_id:"h3_singing_single",profile:"singularity20",purpose:"production",sampling_frames:345,context_frames:0,delivery_frames:345,source_start_frame:288,source_end_frame:633};
  const config=projectH3VideoStageConfiguration(graph,execution);
  assert.equal(validateH3VideoGenerationStage(graph,execution,{stage:"sample",source_sha256:source},config,facts).stage.dimensions.pixels,1032192);
  graph["129"]!.inputs.noise_seed=8;assert.throws(()=>validateH3VideoGenerationStage(graph,execution,{stage:"sample",source_sha256:source},config,facts),/全部节点/);
  graph["136"]!.inputs.length=346;assert.throws(()=>validateH3VideoGenerationStage(graph,execution,{stage:"sample",source_sha256:source},config,facts),/执行窗口/);
});
