-- Update only the original built-in local profile; historical run configs and custom profiles remain intact.
UPDATE profiles
SET locked_fields = json_set(locked_fields, '$.steps', 25, '$.resolution', '1344x768'),
    tunable_fields = json_set(tunable_fields, '$.local_video_tier', 'quick_preview|preview|production'),
    workflow_revision = 'h3-ref2va-local-tiers@2', version = 2
WHERE profile_id = 'video.h3.standard' AND version = 1 AND workflow_revision = 'h3-ref2va-classic@1';
