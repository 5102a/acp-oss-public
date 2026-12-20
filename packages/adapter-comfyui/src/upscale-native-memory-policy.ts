import { PlatformError } from '@acp/contract';

export const VOSR2_NATIVE_LOW_MEMORY_PROFILE_ID = 'vosr2_native_low_memory_v1' as const;
const parameters = Object.freeze({ tile_size: 512, tile_overlap: 64, vae_tile_size: 1024, vae_tile_overlap: 128 });
const registeredInputKeys = new Set(['algorithm', 'media_type', 'media', 'source_width', 'source_height', 'short_edge', 'long_edge', 'width', 'height', 'quality', 'seed', 'color_alignment', 'tile_size', 'tile_overlap', 'vae_tile_size', 'vae_tile_overlap', 'filename_prefix', 'profile_id']);
function fail(message: string): never {
  throw new PlatformError('VALIDATION_FAILED', message, '使用明确的 native VOSR2 内存 profile；保留完整媒体，不自动关分块、裁帧或升级资源。', 422);
}

/** An explicit opt-in policy. Absence leaves legacy requests and their hashes alone. */
export function nativeUpscaleMemoryPolicy(input: object) {
  const values = input as Record<string, unknown>;
  if (values.profile_id === undefined) return undefined;
  if (values.profile_id !== VOSR2_NATIVE_LOW_MEMORY_PROFILE_ID) fail('未知 native 超分内存 profile');
  if (values.algorithm !== 'vosr2') fail('该内存 profile 仅支持 native VOSR2');
  for (const key of Object.keys(values)) if (!registeredInputKeys.has(key)) fail(`内存 profile 含未注册参数：${key}`);
  if (values.quality !== undefined) fail('native VOSR2 内存 profile 不接受 RTX quality 参数');
  for (const [key, expected] of Object.entries(parameters)) {
    if (values[key] !== undefined && values[key] !== expected) fail(`内存 profile 固定 ${key}=${expected}，禁止关闭或冲突覆盖`);
  }
  return {
    parameters: { ...parameters },
    evidence: {
      profile_id: VOSR2_NATIVE_LOW_MEMORY_PROFILE_ID,
      revision: 1,
      registered_parameters: { ...parameters },
      frame_processing: 'one_frame_at_a_time_on_gpu',
      output_assembly: 'cpu_concat_all_frames',
      implementation_basis: {
        source: 'ComfyUI-VOSR2/inference.py',
        sha256: '43c090da49d2d26555b67c3be64147587d784a37e46d042cc96eccbccea0855a',
        source_lines: [188, 200],
        scope: 'reviewed tiled branch; not a live inference receipt',
      },
      preserve_all_frames: true,
      inference_verified: false,
      physical_peak_vram_verified: false,
      quality_verified: false,
    },
  };
}
