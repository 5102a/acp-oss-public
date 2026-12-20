-- Only migrate the original built-in profiles; saved run configs and custom profiles stay intact.
UPDATE profiles
SET model_revision = 'krea2_turbo_bf16.safetensors',
    asset_bundle = json_set(asset_bundle, '$[0]', 'krea2_turbo_bf16.safetensors'), version = 2
WHERE profile_id = 'krea.turbo' AND version = 1 AND workflow_revision = 'krea-classic@1'
  AND model_revision = 'krea2_turbo_int8_convrot.safetensors'
  AND json_extract(asset_bundle, '$[0]') = 'krea2_turbo_int8_convrot.safetensors';

UPDATE profiles
SET model_revision = 'qwen-image-2.1@bf16',
    asset_bundle = json_set(asset_bundle, '$[0]', 'qwen_image_2.1_bf16.safetensors'), version = 2
WHERE version = 1 AND model_revision = 'qwen-image-2.1@int8-convrot'
  AND json_extract(asset_bundle, '$[0]') = 'qwen_image_2.1_int8_convrot.safetensors'
  AND ((profile_id = 'qwen.t2i' AND workflow_revision = 'qwen-t2i-classic@1')
    OR (profile_id = 'qwen.edit' AND workflow_revision = 'qwen-i2i-classic@1')
    OR (profile_id = 'image-edit.qwen.standard' AND workflow_revision = 'qwen-edit-classic@1'));
