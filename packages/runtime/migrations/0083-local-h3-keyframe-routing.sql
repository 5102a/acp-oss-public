-- Refresh only the original built-in profile; stored run configs and custom profiles keep their identity.
UPDATE profiles
SET model_revision = 'minimax-h3-fl2va-hybrid@pruned-int8',
    asset_bundle = '["minimax_h3_fl2va_pruned_int8_convrot.safetensors","minimax_h3_hybrid_fl2va_ref2va_b25-49-int8.safetensors","minimax_h3_audio_vae_fp32.safetensors","qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors","minimax_h3_video_vae_fp16.safetensors"]',
    workflow_revision = 'h3-keyframe-local-tiers@3', version = 3
WHERE profile_id = 'video.h3.standard' AND version = 2 AND workflow_revision = 'h3-ref2va-local-tiers@2';
