-- Full MV production (docs/product-spec.md section 3, 2.6, 7.2). Additive only: new tables, indexes and triggers.
-- Nothing in an existing table changes (no column is added to one), so an older Runtime keeps running on this store.
--
-- Human decisions (storyboard, sample MV, short clips, singer image) are append-only; the Runtime writes the fixed page identity, never the request body, and the
-- routes that write them are refused without the web credential (api/human-only.ts). Agent-written records (storyboards, samples, clip sets, draft results) are
-- append-only too; only mv_runs (progress) is updated in place.

-- (1) song_mv_reject_details: a reject on the finished MV names the shots (each gets a fresh budget of 3 successful versions) and the structured reasons. It is a side
--     table written in the same transaction as the song_mv_confirmations row (which stays exactly as migration 0048 made it), append-only like it.
CREATE TABLE song_mv_reject_details (
  confirmation_id TEXT PRIMARY KEY REFERENCES song_mv_confirmations(confirmation_id),
  rejected_shots_json TEXT NOT NULL CHECK(json_valid(rejected_shots_json) AND json_type(rejected_shots_json)='array' AND json_array_length(rejected_shots_json) >= 1),
  reasons_json TEXT NOT NULL CHECK(json_valid(reasons_json) AND json_type(reasons_json)='array')
);
CREATE TRIGGER song_mv_reject_details_no_update BEFORE UPDATE ON song_mv_reject_details BEGIN SELECT RAISE(ABORT, 'song_mv_reject_details is append-only'); END;
CREATE TRIGGER song_mv_reject_details_no_delete BEFORE DELETE ON song_mv_reject_details BEGIN SELECT RAISE(ABORT, 'song_mv_reject_details is append-only'); END;

-- (2) mv_runs: one row per song and aspect. Progress is reported by the agent; the final proposal summary lives here so both aspects can be proposed, confirmed
--     and attached independently (the legacy music_pipeline_runs row mv:<song_id> still shows the newest proposal).
CREATE TABLE mv_runs (
  song_id TEXT NOT NULL REFERENCES songs(song_id),
  aspect TEXT NOT NULL CHECK(aspect IN ('9:16','16:9')),
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  version_id TEXT NOT NULL REFERENCES song_versions(version_id),
  mv_project_id TEXT,
  run_root TEXT,
  singer_subject_id TEXT,
  phase TEXT NOT NULL CHECK(length(phase) BETWEEN 1 AND 80),
  progress_json TEXT NOT NULL CHECK(json_valid(progress_json) AND json_type(progress_json)='object'),
  proposal_json TEXT CHECK(proposal_json IS NULL OR (json_valid(proposal_json) AND json_type(proposal_json)='object')),
  proposal_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (song_id, aspect)
);
CREATE INDEX idx_mv_runs_updated ON mv_runs(updated_at);

-- (3) mv_storyboards: every frozen plan the agent pushed, with the estimate computed when it was pushed (what the user confirms is exactly this row).
CREATE TABLE mv_storyboards (
  storyboard_id TEXT PRIMARY KEY,
  song_id TEXT NOT NULL REFERENCES songs(song_id),
  aspect TEXT NOT NULL CHECK(aspect IN ('9:16','16:9')),
  version_id TEXT NOT NULL,
  plan_digest TEXT NOT NULL CHECK(length(plan_digest)=64 AND plan_digest NOT GLOB '*[^0-9a-f]*'),
  estimate_digest TEXT NOT NULL CHECK(length(estimate_digest)=64 AND estimate_digest NOT GLOB '*[^0-9a-f]*'),
  summary_json TEXT NOT NULL CHECK(json_valid(summary_json) AND json_type(summary_json)='object'),
  estimate_json TEXT NOT NULL CHECK(json_valid(estimate_json) AND json_type(estimate_json)='object'),
  created_at TEXT NOT NULL
);
CREATE INDEX idx_mv_storyboards_song ON mv_storyboards(song_id, aspect, created_at);
CREATE TRIGGER mv_storyboards_no_update BEFORE UPDATE ON mv_storyboards BEGIN SELECT RAISE(ABORT, 'mv_storyboards is append-only'); END;
CREATE TRIGGER mv_storyboards_no_delete BEFORE DELETE ON mv_storyboards BEGIN SELECT RAISE(ABORT, 'mv_storyboards is append-only'); END;

-- (4) mv_storyboard_confirmations: the user's 「确认分镜」 (human-only). `mv confirm` (paid authorization) refuses until one exists for the frozen plan digest.
CREATE TABLE mv_storyboard_confirmations (
  confirmation_id TEXT PRIMARY KEY,
  storyboard_id TEXT NOT NULL REFERENCES mv_storyboards(storyboard_id),
  song_id TEXT NOT NULL,
  aspect TEXT NOT NULL CHECK(aspect IN ('9:16','16:9')),
  plan_digest TEXT NOT NULL CHECK(length(plan_digest)=64),
  estimate_digest TEXT NOT NULL CHECK(length(estimate_digest)=64),
  actor_json TEXT NOT NULL CHECK(json_valid(actor_json) AND json_extract(actor_json,'$.kind')='human' AND json_extract(actor_json,'$.surface')='mv_pipeline_page'),
  created_at TEXT NOT NULL,
  UNIQUE(storyboard_id)
);
CREATE INDEX idx_mv_storyboard_confirmations_song ON mv_storyboard_confirmations(song_id, aspect, created_at);
CREATE TRIGGER mv_storyboard_confirmations_no_update BEFORE UPDATE ON mv_storyboard_confirmations BEGIN SELECT RAISE(ABORT, 'mv_storyboard_confirmations is append-only'); END;
CREATE TRIGGER mv_storyboard_confirmations_no_delete BEFORE DELETE ON mv_storyboard_confirmations BEGIN SELECT RAISE(ABORT, 'mv_storyboard_confirmations is append-only'); END;

-- (5) mv_sample_proposals: the assembled sample MV (every shot at sample resolution) the agent registers for the user to watch.
CREATE TABLE mv_sample_proposals (
  sample_id TEXT PRIMARY KEY,
  song_id TEXT NOT NULL REFERENCES songs(song_id),
  aspect TEXT NOT NULL CHECK(aspect IN ('9:16','16:9')),
  version_id TEXT NOT NULL,
  plan_digest TEXT NOT NULL CHECK(length(plan_digest)=64),
  sample_digest TEXT NOT NULL CHECK(length(sample_digest)=64 AND sample_digest NOT GLOB '*[^0-9a-f]*'),
  mv_project_id TEXT NOT NULL,
  mv_material_id TEXT NOT NULL REFERENCES materials_v2(material_id),
  mv_sha256 TEXT NOT NULL CHECK(length(mv_sha256)=64),
  summary_json TEXT NOT NULL CHECK(json_valid(summary_json) AND json_type(summary_json)='object'),
  created_at TEXT NOT NULL,
  UNIQUE(song_id, aspect, sample_digest)
);
CREATE INDEX idx_mv_sample_proposals_song ON mv_sample_proposals(song_id, aspect, created_at);
CREATE TRIGGER mv_sample_proposals_no_update BEFORE UPDATE ON mv_sample_proposals BEGIN SELECT RAISE(ABORT, 'mv_sample_proposals is append-only'); END;
CREATE TRIGGER mv_sample_proposals_no_delete BEFORE DELETE ON mv_sample_proposals BEGIN SELECT RAISE(ABORT, 'mv_sample_proposals is append-only'); END;

-- (6) mv_sample_confirmations: the user's 「确认样片」 (approve: releases the extra paid final stage; reject: names shots like the final MV reject does).
CREATE TABLE mv_sample_confirmations (
  confirmation_id TEXT PRIMARY KEY,
  sample_id TEXT NOT NULL REFERENCES mv_sample_proposals(sample_id),
  song_id TEXT NOT NULL,
  aspect TEXT NOT NULL CHECK(aspect IN ('9:16','16:9')),
  sample_digest TEXT NOT NULL CHECK(length(sample_digest)=64),
  decision TEXT NOT NULL CHECK(decision IN ('approve','reject')),
  rejected_shots_json TEXT NOT NULL CHECK(json_valid(rejected_shots_json) AND json_type(rejected_shots_json)='array'),
  reasons_json TEXT NOT NULL CHECK(json_valid(reasons_json) AND json_type(reasons_json)='array'),
  note TEXT CHECK(note IS NULL OR length(note) BETWEEN 1 AND 2000),
  actor_json TEXT NOT NULL CHECK(json_valid(actor_json) AND json_extract(actor_json,'$.kind')='human' AND json_extract(actor_json,'$.surface')='mv_pipeline_page'),
  created_at TEXT NOT NULL,
  CHECK(decision <> 'reject' OR json_array_length(rejected_shots_json) >= 1)
);
CREATE INDEX idx_mv_sample_confirmations_song ON mv_sample_confirmations(song_id, aspect, created_at);
CREATE TRIGGER mv_sample_confirmations_no_update BEFORE UPDATE ON mv_sample_confirmations BEGIN SELECT RAISE(ABORT, 'mv_sample_confirmations is append-only'); END;
CREATE TRIGGER mv_sample_confirmations_no_delete BEFORE DELETE ON mv_sample_confirmations BEGIN SELECT RAISE(ABORT, 'mv_sample_confirmations is append-only'); END;

-- mv_sample_approvals: what an approving sample confirmation releases, one row per shot: the exact sample the user watched (its node run, bytes and frozen
-- configuration) and the final the shot may be re-generated as (larger size, otherwise the same content). The Runtime derives every field from the sample's own
-- stored gate receipt (video_stage_runtime_gates), never from the request. Append-only. The final-stage gate below reads these rows.
CREATE TABLE mv_sample_approvals (
  approval_id TEXT PRIMARY KEY,
  confirmation_id TEXT NOT NULL REFERENCES mv_sample_confirmations(confirmation_id),
  song_id TEXT NOT NULL,
  aspect TEXT NOT NULL CHECK(aspect IN ('9:16','16:9')),
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  shot_id TEXT NOT NULL CHECK(length(shot_id) BETWEEN 1 AND 160),
  paid_shot_id TEXT NOT NULL CHECK(length(paid_shot_id) BETWEEN 1 AND 200),
  job_id TEXT NOT NULL CHECK(length(job_id) BETWEEN 1 AND 200),
  node_run_id TEXT NOT NULL REFERENCES graph_node_runs(node_run_id),
  sample_material_id TEXT NOT NULL REFERENCES materials_v2(material_id),
  sample_video_sha256 TEXT NOT NULL CHECK(length(sample_video_sha256)=64 AND sample_video_sha256 NOT GLOB '*[^0-9a-f]*'),
  source_sha256 TEXT NOT NULL CHECK(length(source_sha256)=64 AND source_sha256 NOT GLOB '*[^0-9a-f]*'),
  sample_configuration_sha256 TEXT NOT NULL CHECK(length(sample_configuration_sha256)=64 AND sample_configuration_sha256 NOT GLOB '*[^0-9a-f]*'),
  approved_final_configuration_sha256 TEXT NOT NULL CHECK(length(approved_final_configuration_sha256)=64 AND approved_final_configuration_sha256 NOT GLOB '*[^0-9a-f]*'),
  final_width INTEGER NOT NULL CHECK(final_width > 0),
  final_height INTEGER NOT NULL CHECK(final_height > 0),
  created_at TEXT NOT NULL,
  UNIQUE(project_id, node_run_id)
);
CREATE INDEX idx_mv_sample_approvals_shot ON mv_sample_approvals(project_id, paid_shot_id, created_at);
CREATE TRIGGER mv_sample_approvals_no_update BEFORE UPDATE ON mv_sample_approvals BEGIN SELECT RAISE(ABORT, 'mv_sample_approvals is append-only'); END;
CREATE TRIGGER mv_sample_approvals_no_delete BEFORE DELETE ON mv_sample_approvals BEGIN SELECT RAISE(ABORT, 'mv_sample_approvals is append-only'); END;

-- mv_final_stage_gates: the receipt of an MV final-stage submission gate, one per run (video_final_stage_gates belongs to the standalone video workspace).
CREATE TABLE mv_final_stage_gates (
  gate_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  run_id TEXT NOT NULL,
  approval_id TEXT NOT NULL REFERENCES mv_sample_approvals(approval_id),
  source_sha256 TEXT NOT NULL CHECK(length(source_sha256)=64 AND source_sha256 NOT GLOB '*[^0-9a-f]*'),
  configuration_sha256 TEXT NOT NULL CHECK(length(configuration_sha256)=64 AND configuration_sha256 NOT GLOB '*[^0-9a-f]*'),
  receipt_json TEXT NOT NULL CHECK(json_valid(receipt_json) AND json_type(receipt_json)='object'),
  created_at TEXT NOT NULL,
  UNIQUE(project_id, run_id)
);
CREATE TRIGGER mv_final_stage_gates_no_update BEFORE UPDATE ON mv_final_stage_gates BEGIN SELECT RAISE(ABORT, 'mv_final_stage_gates is append-only'); END;
CREATE TRIGGER mv_final_stage_gates_no_delete BEFORE DELETE ON mv_final_stage_gates BEGIN SELECT RAISE(ABORT, 'mv_final_stage_gates is append-only'); END;

-- (7) mv_clip_sets + mv_clip_selections: the 2-3 short clips cut locally from the confirmed MV, and the user's ticks (human-only 「勾选短视频」).
CREATE TABLE mv_clip_sets (
  clip_set_id TEXT PRIMARY KEY,
  song_id TEXT NOT NULL REFERENCES songs(song_id),
  aspect TEXT NOT NULL CHECK(aspect IN ('9:16','16:9')),
  mv_sha256 TEXT NOT NULL CHECK(length(mv_sha256)=64),
  mv_project_id TEXT NOT NULL,
  clips_digest TEXT NOT NULL CHECK(length(clips_digest)=64),
  clips_json TEXT NOT NULL CHECK(json_valid(clips_json) AND json_type(clips_json)='array' AND json_array_length(clips_json) BETWEEN 2 AND 3),
  created_at TEXT NOT NULL,
  UNIQUE(song_id, aspect, clips_digest)
);
CREATE INDEX idx_mv_clip_sets_song ON mv_clip_sets(song_id, aspect, created_at);
CREATE TRIGGER mv_clip_sets_no_update BEFORE UPDATE ON mv_clip_sets BEGIN SELECT RAISE(ABORT, 'mv_clip_sets is append-only'); END;
CREATE TRIGGER mv_clip_sets_no_delete BEFORE DELETE ON mv_clip_sets BEGIN SELECT RAISE(ABORT, 'mv_clip_sets is append-only'); END;
CREATE TABLE mv_clip_selections (
  selection_id TEXT PRIMARY KEY,
  clip_set_id TEXT NOT NULL REFERENCES mv_clip_sets(clip_set_id),
  song_id TEXT NOT NULL,
  aspect TEXT NOT NULL CHECK(aspect IN ('9:16','16:9')),
  selected_json TEXT NOT NULL CHECK(json_valid(selected_json) AND json_type(selected_json)='array' AND json_array_length(selected_json) <= 3),
  actor_json TEXT NOT NULL CHECK(json_valid(actor_json) AND json_extract(actor_json,'$.kind')='human' AND json_extract(actor_json,'$.surface')='mv_pipeline_page'),
  created_at TEXT NOT NULL
);
CREATE INDEX idx_mv_clip_selections_set ON mv_clip_selections(clip_set_id, created_at);
CREATE TRIGGER mv_clip_selections_no_update BEFORE UPDATE ON mv_clip_selections BEGIN SELECT RAISE(ABORT, 'mv_clip_selections is append-only'); END;
CREATE TRIGGER mv_clip_selections_no_delete BEFORE DELETE ON mv_clip_selections BEGIN SELECT RAISE(ABORT, 'mv_clip_selections is append-only'); END;

-- (8) mv_drafts: what the platform draft uploads did (draft ids / urls / screenshots). Drafts only: nothing here is ever a publish.
CREATE TABLE mv_drafts (
  draft_record_id TEXT PRIMARY KEY,
  song_id TEXT NOT NULL REFERENCES songs(song_id),
  aspect TEXT NOT NULL CHECK(aspect IN ('9:16','16:9')),
  platform TEXT NOT NULL CHECK(platform IN ('douyin','bilibili')),
  item TEXT NOT NULL CHECK(item = 'mv' OR item LIKE 'clip:%'),
  mv_sha256 TEXT NOT NULL CHECK(length(mv_sha256)=64),
  material_sha256 TEXT NOT NULL CHECK(length(material_sha256)=64),
  state TEXT NOT NULL CHECK(state IN ('draft_saved','not_logged_in','blocked','failed','skipped')),
  platform_draft_id TEXT,
  draft_url TEXT,
  screenshot_material_id TEXT,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_mv_drafts_song ON mv_drafts(song_id, aspect, created_at);
CREATE TRIGGER mv_drafts_no_update BEFORE UPDATE ON mv_drafts BEGIN SELECT RAISE(ABORT, 'mv_drafts is append-only'); END;
CREATE TRIGGER mv_drafts_no_delete BEFORE DELETE ON mv_drafts BEGIN SELECT RAISE(ABORT, 'mv_drafts is append-only'); END;

-- (9) Singer library: roles beside the subject, soft delete, candidate sets, the user's image pick (human-only) and the character card versions.
CREATE TABLE subject_roles (
  subject_id TEXT NOT NULL REFERENCES subjects(subject_id),
  role TEXT NOT NULL CHECK(role IN ('singer')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (subject_id, role)
);
-- A deleted subject has a row with restored_at NULL; restoring stamps restored_at and a later delete replaces the row. No subject row is ever removed from the page.
CREATE TABLE subject_soft_deletes (
  subject_id TEXT PRIMARY KEY REFERENCES subjects(subject_id),
  deleted_at TEXT NOT NULL,
  restored_at TEXT
);
CREATE TABLE singer_profiles (
  subject_id TEXT PRIMARY KEY REFERENCES subjects(subject_id),
  voice_json TEXT NOT NULL CHECK(json_valid(voice_json) AND json_type(voice_json)='object'),
  appearance_brief TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TRIGGER singer_profiles_no_update BEFORE UPDATE ON singer_profiles BEGIN SELECT RAISE(ABORT, 'singer_profiles is append-only'); END;
CREATE TABLE singer_candidate_sets (
  set_id TEXT PRIMARY KEY,
  subject_id TEXT NOT NULL REFERENCES subjects(subject_id),
  aspect TEXT NOT NULL,
  prompt_note TEXT NOT NULL,
  candidates_json TEXT NOT NULL CHECK(json_valid(candidates_json) AND json_type(candidates_json)='array' AND json_array_length(candidates_json) >= 2),
  created_at TEXT NOT NULL
);
CREATE INDEX idx_singer_candidate_sets_subject ON singer_candidate_sets(subject_id, created_at);
CREATE TRIGGER singer_candidate_sets_no_update BEFORE UPDATE ON singer_candidate_sets BEGIN SELECT RAISE(ABORT, 'singer_candidate_sets is append-only'); END;
CREATE TRIGGER singer_candidate_sets_no_delete BEFORE DELETE ON singer_candidate_sets BEGIN SELECT RAISE(ABORT, 'singer_candidate_sets is append-only'); END;
CREATE TABLE singer_image_confirmations (
  confirmation_id TEXT PRIMARY KEY,
  subject_id TEXT NOT NULL REFERENCES subjects(subject_id),
  set_id TEXT NOT NULL REFERENCES singer_candidate_sets(set_id),
  candidate_material_id TEXT NOT NULL,
  candidate_sha256 TEXT NOT NULL CHECK(length(candidate_sha256)=64),
  actor_json TEXT NOT NULL CHECK(json_valid(actor_json) AND json_extract(actor_json,'$.kind')='human' AND json_extract(actor_json,'$.surface')='singer_library_page'),
  created_at TEXT NOT NULL
);
CREATE INDEX idx_singer_image_confirmations_subject ON singer_image_confirmations(subject_id, created_at);
CREATE TRIGGER singer_image_confirmations_no_update BEFORE UPDATE ON singer_image_confirmations BEGIN SELECT RAISE(ABORT, 'singer_image_confirmations is append-only'); END;
CREATE TRIGGER singer_image_confirmations_no_delete BEFORE DELETE ON singer_image_confirmations BEGIN SELECT RAISE(ABORT, 'singer_image_confirmations is append-only'); END;
CREATE TABLE singer_cards (
  subject_id TEXT NOT NULL REFERENCES subjects(subject_id),
  version INTEGER NOT NULL CHECK(version > 0),
  card_json TEXT NOT NULL CHECK(json_valid(card_json) AND json_type(card_json)='object'),
  created_at TEXT NOT NULL,
  PRIMARY KEY (subject_id, version)
);
CREATE TRIGGER singer_cards_no_update BEFORE UPDATE ON singer_cards BEGIN SELECT RAISE(ABORT, 'singer_cards is append-only'); END;
CREATE TRIGGER singer_cards_no_delete BEFORE DELETE ON singer_cards BEGIN SELECT RAISE(ABORT, 'singer_cards is append-only'); END;
