-- User 2026-11-08: debug and acceptance outputs are no longer moved to the bin when they are committed. They keep the same 7-day retention as
-- every other generated output, show in the normal list and can be saved; they still never replace the user's current candidate set.
DROP TRIGGER IF EXISTS generated_debug_output_trashed;

-- Give back what the trigger put in the bin and has not expired yet. The trigger wrote deleted_at = completed_at for a debug output;
-- a person's trash action and the explicit retroactive debug marking stamp their own time, so those stay in the bin.
DELETE FROM material_soft_deletes
WHERE EXISTS (
  SELECT 1 FROM generated_output_retention r
  JOIN materials_v2 m ON m.material_id = r.material_id
  WHERE r.material_id = material_soft_deletes.material_id
    AND r.expired_at IS NULL
    AND r.completed_at = material_soft_deletes.deleted_at
    AND ((json_valid(m.metadata_json) AND json_extract(m.metadata_json, '$.output_purpose') = 'debug')
      OR EXISTS (SELECT 1 FROM generated_output_project_policies p WHERE p.project_id = m.project_id))
);
