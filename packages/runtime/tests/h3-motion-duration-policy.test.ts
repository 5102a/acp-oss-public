import test from 'node:test';
import assert from 'node:assert/strict';
import { assertH3RGBMotionSingleSegment, assertH3RGBMotionCloudDuration, planH3RGBMotionDuration } from '@acp/contract';
import {buildH3RGBMotionGraph} from '../../adapter-comfyui/src/h3-rgb-motion.ts';

test('single reference accepts 10 seconds and rejects even one extra frame in diagnostic mode',()=>{
  assert.doesNotThrow(()=>assertH3RGBMotionSingleSegment(240));
  for(const frames of [241,336,338])assert.throws(()=>assertH3RGBMotionSingleSegment(frames),/10秒.*Latent/);
  const input={first_frame:'first.png',character_card:'card.png',reference_video_path:'ref.mp4',original_audio:'audio.m4a',width:576,height:1024,fps:24,seed:1,preset:'daily' as const,prefix:'sample',diagnostic_only:true,diagnostic_prompt:'custom'};
  assert.throws(()=>buildH3RGBMotionGraph({...input,frames:241}),/10秒.*Latent/);
});
test('cloud full-reference sentinel cannot silently bypass a resolved segment duration',()=>{
  assert.doesNotThrow(()=>assertH3RGBMotionCloudDuration(10));
  for(const duration of [0,10.01,14,NaN,'10',undefined])assert.throws(()=>assertH3RGBMotionCloudDuration(duration),/10秒/);
});
test('14 second plan delivers 10 plus 4 seconds; context is inherited and not counted twice',()=>{
  const plan=planH3RGBMotionDuration(336);
  assert.equal(plan.route,'latent_continuation');
  assert.deepEqual(plan.segments.map(s=>s.new_frames),[240,96]);
  assert.equal(plan.segments[1]!.requires_previous_generated_latent,true);
  assert.deepEqual([plan.segments[1]!.reference_start_frame,plan.segments[1]!.reference_end_frame],[218,336]);
  assert.equal(plan.execution_status,'requires_rgb_latent_execution_binding');
});
test('long references have gapless delivery coverage and reference windows no longer than 10 seconds',()=>{
  for(const frames of [5,240,241,338,480,721,2400]){
    const plan=planH3RGBMotionDuration(frames);let end=0;
    for(const s of plan.segments){assert.equal(s.source_start_frame,end);assert.ok(s.reference_end_frame-s.reference_start_frame<=240);assert.equal(s.new_frames,s.source_end_frame-s.source_start_frame);end=s.source_end_frame;}
    assert.equal(end,frames);assert.equal(plan.segments.reduce((n,s)=>n+s.new_frames,0),frames);
  }
  for(const frames of [0,4,336.5,Infinity,Number.MAX_SAFE_INTEGER])assert.throws(()=>planH3RGBMotionDuration(frames));
});
