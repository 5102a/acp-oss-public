import test from "node:test";
import assert from "node:assert/strict";
import { buildH3RGBMotionGraph, assertH3RGBMotionReferencePorts } from "../src/h3-rgb-motion.ts";
const input={first_frame:"first2k.png",character_card:"card2k.png",reference_video_path:"D:/ComfyUI/input/only-rgb.mp4",original_audio:"original-only.m4a",width:576,height:1024,frames:240,fps:24,seed:0,prefix:"verified-motion"};
test("paired original soundtrack can anchor target time without a duplicate audio reference or default recipe change",()=>{
  for(const preset of ["daily","final"] as const)for(const source of ["embedded_video","separate_original"] as const){
    const base=buildH3RGBMotionGraph({...input,preset,reference_audio_source:source});
    const result=buildH3RGBMotionGraph({...input,preset,reference_audio_source:source,diagnostic_only:true,diagnostic_paired_audio_target_guide:true});
    const g=result.graph,paired=source==="embedded_video"?["50",2]:["60",0];
    assert.deepEqual(g["5"]!.inputs["ref_video_audios.ref_video_audio_0"],paired);
    assert.ok(!Object.hasOwn(g["5"]!.inputs,"audio_vae"));
    assert.deepEqual(g["57"]!.inputs.audio,paired);
    assert.deepEqual(g["57"]!.inputs.audio_vae,["4",0]);
    assert.equal(g["57"]!.inputs.frame_idx,0);
    assert.deepEqual(g["14"]!.inputs.audio,["60",0]);
    assert.ok(!Object.keys(g["5"]!.inputs).some(k=>k.startsWith("ref_audios")));
    assert.equal(result.config.media_inputs,4);
    assert.equal(result.config.audio_conditioning_placement,"target_timeline_guide");
    assert.equal(g["10"]!.inputs.steps,preset==="daily"?8:30);
    assert.doesNotThrow(()=>assertH3RGBMotionReferencePorts(g,{reference_audio_source:source}));
    const changed=Object.keys(g).filter(k=>JSON.stringify(g[k])!==JSON.stringify(base.graph[k]));
    assert.deepEqual(changed.sort(),["5","57"]);
  }
  assert.throws(()=>buildH3RGBMotionGraph({...input,preset:"daily",diagnostic_paired_audio_target_guide:true}),/显式诊断/);
  assert.throws(()=>buildH3RGBMotionGraph({...input,preset:"daily",diagnostic_only:true,diagnostic_audio_conditioning:"none",diagnostic_paired_audio_target_guide:true}),/配对音频/);
  const normal=buildH3RGBMotionGraph({...input,preset:"daily"});
  assert.deepEqual(buildH3RGBMotionGraph({...input,preset:"daily",diagnostic_paired_audio_target_guide:false}),normal);
});
test("derived pose guides anchor the target timeline without extra reference slots or recipe changes",()=>{
  const guides=[36,168,216,228].map(frame_idx=>({image:`pose-${frame_idx}.png`,frame_idx}));
  for(const preset of ["daily","final"] as const){
    const {graph:g,config:c}=buildH3RGBMotionGraph({...input,preset,diagnostic_only:true,diagnostic_pose_guides:guides});
    assert.deepEqual(c.pose_guide_frame_indices,[36,168,216,228]);
    assert.deepEqual(g["52"]!.inputs.any_input,["703",0]);
    assert.deepEqual(g["700"]!.inputs.positive,["57",0]);
    assert.deepEqual(g["703"]!.inputs.positive,["702",0]);
    assert.deepEqual(g["57"]!.inputs.image,["30",0]);
    assert.equal(g["700"]!.inputs.frame_idx,36);assert.equal(g["703"]!.inputs.frame_idx,228);
    assert.deepEqual(g["11"]!.inputs.latent_image,["5",1]);
    assert.equal(g["10"]!.inputs.steps,preset==="daily"?8:30);
    assert.doesNotThrow(()=>assertH3RGBMotionReferencePorts(g));
    assert.equal(Object.keys(g["5"]!.inputs).filter(k=>k.startsWith("ref_images.")).length,2);
  }
  assert.throws(()=>buildH3RGBMotionGraph({...input,preset:"daily",diagnostic_pose_guides:guides}),/显式诊断/);
  for(const frames of [[0],[338],[36,36],[216,168]])assert.throws(()=>buildH3RGBMotionGraph({...input,preset:"daily",diagnostic_only:true,diagnostic_pose_guides:frames.map(frame_idx=>({image:"pose.png",frame_idx}))}),/姿态锚点/);
});
test("embedded video soundtrack conditions the model while independent original only saves",()=>{
  const g=buildH3RGBMotionGraph({...input,preset:"daily",reference_audio_source:"embedded_video"}).graph;
  assert.deepEqual(g["5"]!.inputs["ref_video_audios.ref_video_audio_0"],["50",2]);
  assert.deepEqual(g["14"]!.inputs.audio,["60",0]);
  assert.ok(!g["5"]!.inputs["ref_audios.ref_audio_0"]);
  assert.doesNotThrow(()=>assertH3RGBMotionReferencePorts(g,{reference_audio_source:"embedded_video"}));
  const dirty=structuredClone(g);dirty["5"]!.inputs["ref_video_audios.ref_video_audio_0"]=["60",0];
  assert.throws(()=>assertH3RGBMotionReferencePorts(dirty,{reference_audio_source:"embedded_video"}));
});
test("daily and final preserve four media roles and duration while accelerator follows preset",()=>{
  for(const preset of ["daily","final"] as const){const {graph:g,config}=buildH3RGBMotionGraph({...input,preset});assert.equal(config.frames,240);assert.equal(config.length,243);assert.equal(config.temporal_padding,3);
    assert.equal(g["10"]!.inputs.steps,preset==="daily"?8:30);assert.equal(g["10"]!.inputs.denoise,1);assert.equal(g["9"]!.inputs.sampler_name,"euler");assert.equal(g["203"]!.inputs.strength_model,.3);assert.equal(g["1"]!.inputs.unet_name,"minimax_h3_hybrid_fl2va_ref2va_b25-49-int8.safetensors");
    if(preset==="daily"){assert.equal(g["200"]!.class_type,"MiniMaxH3TurboLoRA");assert.equal(g["200"]!.inputs.lora_name,"H3/minimax_h3_turbo_v4_step600_ema.safetensors");assert.equal(g["200"]!.inputs.strength,1);assert.deepEqual(g["200"]!.inputs.model,["1",0]);assert.deepEqual(g["203"]!.inputs.model,["200",0]);}
    else {assert.ok(!g["200"]);assert.deepEqual(g["203"]!.inputs.model,["1",0]);assert.equal(Object.values(g).filter(n=>/Turbo|LoRA/i.test(n.class_type)).length,1);}
    assert.deepEqual(g["201"]!.inputs.model,["203",0]);assert.deepEqual(g["202"]!.inputs.model,["201",0]);assert.equal(Object.values(g).filter(n=>n.class_type==="SamplerCustomAdvanced").length,1);assert.ok(Object.values(g).every(n=>!(/Cache|SelfLift|TeaCache|FirstBlock/i.test(n.class_type))));
    assert.equal(Object.values(g).filter(n=>n.class_type==="LoadAudio").length,1);assert.equal(g["60"]!.inputs.audio,input.original_audio);assert.deepEqual(g["5"]!.inputs["ref_video_audios.ref_video_audio_0"],["60",0]);assert.ok(!g["5"]!.inputs["ref_audios.ref_audio_0"]);assert.deepEqual(g["14"]!.inputs.audio,["60",0]);assert.equal(Object.keys(g["5"]!.inputs).filter(k=>k.startsWith("ref_video_audios.")).length,1);
    assert.deepEqual(g["5"]!.inputs["ref_images.ref_image_0"],["30",0]);assert.deepEqual(g["5"]!.inputs["ref_images.ref_image_1"],["31",0]);assert.deepEqual(g["57"]!.inputs.image,["30",0]);assert.equal(g["57"]!.inputs.frame_idx,0);assert.equal(g["50"]!.inputs.frame_load_cap,240);assert.equal(g["50"]!.inputs.select_every_nth,1);
    assert.equal(g["53"]!.inputs.batch_index,239);assert.equal(g["54"]!.inputs.amount,3);assert.deepEqual(g["5"]!.inputs["ref_videos.ref_video_0"],["55",0]);assert.equal(g["58"]!.inputs.length,240);assert.equal(g["14"]!.inputs.fps,24);
    for(const [id,node]of Object.entries(g))for(const [port,value]of Object.entries(node.inputs))if(Array.isArray(value)&&value.length===2&&typeof value[0]==="string"&&typeof value[1]==="number"){assert.ok(g[value[0]],`${id}.${port} missing link target ${value[0]}`);assert.ok(Number.isInteger(value[1])&&value[1]>=0);}
  }
});
test("no unnecessary temporal padding and reject nonstandard geometry",()=>{const {graph,config}=buildH3RGBMotionGraph({...input,preset:"daily",frames:226});assert.equal(config.temporal_padding,0);assert.ok(!graph["55"]);assert.deepEqual(graph["5"]!.inputs["ref_videos.ref_video_0"],["50",0]);assert.throws(()=>buildH3RGBMotionGraph({...input,preset:"daily",width:640,height:1152}),/尺寸/);});
test("explicit diagnostic three inputs omit card encoding and text without repeating first frame",()=>{
  const {character_card,...three}=input;
  assert.throws(()=>buildH3RGBMotionGraph({...three,preset:"daily"}),/缺人物卡/);
  assert.throws(()=>buildH3RGBMotionGraph({...three,preset:"daily",omit_character_card:true}),/显式诊断/);
  assert.throws(()=>buildH3RGBMotionGraph({...input,preset:"daily",diagnostic_only:true,omit_character_card:true}),/同时提供/);
  const {graph:g,config:c}=buildH3RGBMotionGraph({...three,preset:"daily",diagnostic_only:true,omit_character_card:true,width:288,height:512});
  assert.equal(c.media_inputs,3);assert.ok(!g["31"]);assert.ok(!g["5"]!.inputs["ref_images.ref_image_1"]);assert.doesNotMatch(String(c.prompt),/Picture 2|four-view|character sheet|appearance panels/);
  assert.equal(Object.values(g).filter(n=>n.class_type==="LoadImage").length,1);assert.deepEqual(g["57"]!.inputs.image,["30",0]);
  for(const [id,n]of Object.entries(g))for(const [port,v]of Object.entries(n.inputs))if(Array.isArray(v)&&typeof v[0]==="string")assert.ok(g[v[0]],`${id}.${port}`);
  const normal=buildH3RGBMotionGraph({...input,preset:"daily"});const explicitNormal=buildH3RGBMotionGraph({...input,preset:"daily",diagnostic_only:false,omit_character_card:false});assert.deepEqual(explicitNormal,normal);
});

test("unused reference inputs must be absent even when their value is null or empty",()=>{
  const base=buildH3RGBMotionGraph({...input,preset:"daily"}).graph;
  assert.doesNotThrow(()=>assertH3RGBMotionReferencePorts(base));
  for(const key of ["ref_images.ref_image_2","ref_videos.ref_video_1","ref_video_audios.ref_video_audio_1","ref_audios.ref_audio_0","ref_audios","ref_images","unused_reference"]){
    for(const value of [null,"",{},["31",0],undefined]){
      const dirty=structuredClone(base);dirty["5"]!.inputs[key]=value;
      assert.throws(()=>assertH3RGBMotionReferencePorts(dirty),/未使用参考端口必须不存在/);
    }
  }
  const wrong=structuredClone(base);wrong["5"]!.inputs["ref_images.ref_image_0"]=["31",0];assert.throws(()=>assertH3RGBMotionReferencePorts(wrong),/接错/);
  const missing=structuredClone(base);delete missing["5"]!.inputs["ref_video_audios.ref_video_audio_0"];assert.throws(()=>assertH3RGBMotionReferencePorts(missing),/缺失/);
});

test("two-input diagnostic removes both card and audio file nodes and prompt roles",()=>{
  const {character_card,...two}=input;
  const {graph:g,config:c}=buildH3RGBMotionGraph({...two,preset:"daily",width:288,height:512,diagnostic_only:true,omit_character_card:true,diagnostic_audio_conditioning:"none"});
  assert.equal(c.media_inputs,2);assert.ok(!g["31"]);assert.ok(!g["60"]);
  assert.ok(!g["14"]!.inputs.audio);
  assert.ok(Object.values(g).every(n=>n.class_type!=="LoadAudio"));
  assert.deepEqual(Object.keys(g["5"]!.inputs).filter(k=>k.startsWith("ref_")&&k!=="ref_image_size"),["ref_images.ref_image_0","ref_videos.ref_video_0"]);
  assert.doesNotMatch(String(c.prompt),/<Audio|Picture 2|four-view|soundtrack|paired audio/);
  assert.doesNotThrow(()=>assertH3RGBMotionReferencePorts(g,{character_card:false,audio_mode:"none"}));
});

test("paired soundtrack is saved while standalone conditioning does not become the soundtrack",()=>{
  const g=buildH3RGBMotionGraph({...input,preset:"daily",diagnostic_only:true,diagnostic_audio_conditioning:"standalone"}).graph;
  assert.deepEqual(g["5"]!.inputs["ref_audios.ref_audio_0"],["60",0]);assert.ok(!g["14"]!.inputs.audio);
});

test("card-first diagnostic renumbers references without replacing the actual opening guide",()=>{
  const {graph:g,config:c}=buildH3RGBMotionGraph({...input,preset:"daily",diagnostic_only:true,diagnostic_reference_order:"character_card_first"});
  assert.deepEqual(g["5"]!.inputs["ref_images.ref_image_0"],["31",0]);assert.deepEqual(g["5"]!.inputs["ref_images.ref_image_1"],["30",0]);
  assert.deepEqual(g["57"]!.inputs.image,["30",0]);assert.match(String(c.prompt),/<Picture 2> is the opening frame/);assert.match(String(c.prompt),/<Picture 1> supplies her four-view/);
  assert.doesNotThrow(()=>assertH3RGBMotionReferencePorts(g,{reference_order:"character_card_first"}));
});

