import test from 'node:test';
import assert from 'node:assert/strict';
import { buildNativeUpscaleGraph, type NativeUpscaleInputs } from '../src/upscale-native.ts';
import { VOSR2_NATIVE_LOW_MEMORY_PROFILE_ID as profile_id } from '../src/upscale-native-memory-policy.ts';
const source: NativeUpscaleInputs = { algorithm: 'vosr2', media_type: 'video', media: 'complete.mp4', source_width: 640, source_height: 360, width: 1280, height: 720, seed: 17 };

test('explicit profile adds evidence without changing the complete video graph or its source audio/fps', () => {
  const legacy = buildNativeUpscaleGraph(source), bound = buildNativeUpscaleGraph({ ...source, profile_id });
  assert.deepEqual(bound.graph, legacy.graph);
  assert.deepEqual(bound.effective_config.target_dimensions, [1280, 720]);
  assert.deepEqual(bound.graph['6']!.inputs.audio, ['2', 1]);
  assert.deepEqual(bound.graph['6']!.inputs.fps, ['2', 2]);
  assert.equal(bound.graph['1']!.inputs.trim_time, '0');
  assert.equal(bound.graph['1']!.inputs.keep_audio, true);
  assert.equal(bound.effective_config.memory_profile?.preserve_all_frames, true);
  assert.equal(bound.effective_config.memory_profile?.physical_peak_vram_verified, false);
  assert.equal(bound.effective_config.memory_profile?.inference_verified, false);
  assert.equal(Object.hasOwn(legacy.effective_config, 'memory_profile'), false);
});

test('legacy tile zero remains valid; explicit profile rejects disabling, conflicts and unknown runtime parameters', () => {
  assert.equal(buildNativeUpscaleGraph({ ...source, tile_size: 0, vae_tile_size: 0 }).graph['4']!.inputs.tile_size, 0);
  for (const overrides of [{ tile_size: 0 }, { vae_tile_size: 0 }, { tile_size: 1024 }, { tile_overlap: 32 }, { vae_tile_overlap: 64 }, { frame_batch: 1 }, { memory_policy: 'staged' }]) {
    assert.throws(() => buildNativeUpscaleGraph({ ...source, profile_id, ...overrides } as NativeUpscaleInputs), /未注册|固定/);
  }
  assert.throws(() => buildNativeUpscaleGraph({ ...source, profile_id: 'vosr2_native_low_memory_v2' }), /未知/);
  assert.throws(() => buildNativeUpscaleGraph({ ...source, algorithm: 'rtx', profile_id }), /仅支持/);
  assert.throws(() => buildNativeUpscaleGraph({ ...source, profile_id, quality: 'ULTRA' }), /RTX/);
});

test('the policy accepts its exact public tile tuple and applies to images without inventing batch/offload widgets', () => {
  const bound = buildNativeUpscaleGraph({ ...source, media_type: 'image', profile_id, tile_size: 512, tile_overlap: 64, vae_tile_size: 1024, vae_tile_overlap: 128 });
  assert.equal(Object.hasOwn(bound.graph['4']!.inputs, 'frame_batch'), false);
  assert.equal(Object.hasOwn(bound.graph['4']!.inputs, 'memory_policy'), false);
  assert.equal(bound.graph['3']!.inputs.dtype, 'default');
  assert.equal(bound.graph['7']!.class_type, 'SaveImage');
  assert.equal(bound.effective_config.memory_profile?.implementation_basis.sha256, '43c090da49d2d26555b67c3be64147587d784a37e46d042cc96eccbccea0855a');
});
