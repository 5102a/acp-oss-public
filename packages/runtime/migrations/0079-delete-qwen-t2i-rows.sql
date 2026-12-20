-- The user allowed deleting the history kept for retired routes (2026-11-07): the disabled qwen_t2i catalogue row and the qwen.t2i profile that
-- 0007 seeded go. Nothing references them by key (no foreign keys); old graph revisions that name them stay as plain history.
DELETE FROM workflow_entries WHERE workflow_id = 'qwen_t2i';
DELETE FROM profiles WHERE profile_id = 'qwen.t2i';
