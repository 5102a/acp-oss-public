-- Existing freezes stay unchanged; only new freezes carry independently checked CAS evidence.
ALTER TABLE song_creative_freezes ADD COLUMN evidence_material_id TEXT REFERENCES materials_v2(material_id);
ALTER TABLE song_creative_freezes ADD COLUMN evidence_sha256 TEXT CHECK(evidence_sha256 IS NULL OR length(evidence_sha256)=64);
CREATE TRIGGER song_creative_freezes_evidence_insert BEFORE INSERT ON song_creative_freezes
WHEN NEW.evidence_material_id IS NULL OR NEW.evidence_sha256 IS NULL
BEGIN SELECT RAISE(ABORT, 'new song creative freezes require evidence'); END;

-- Only the Runtime's completed execution path creates authority; public material metadata is not an execution receipt.
CREATE TABLE music_creative_omp_receipts (
  request_material_id TEXT PRIMARY KEY REFERENCES materials_v2(material_id),
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  run_material_id TEXT NOT NULL REFERENCES materials_v2(material_id),
  run_sha256 TEXT NOT NULL CHECK(length(run_sha256)=64),
  events_sha256 TEXT NOT NULL CHECK(length(events_sha256)=64),
  model_proof_sha256 TEXT CHECK(model_proof_sha256 IS NULL OR length(model_proof_sha256)=64),
  generation_sha256 TEXT CHECK(generation_sha256 IS NULL OR length(generation_sha256)=64)
);
CREATE TRIGGER music_creative_omp_receipts_no_update BEFORE UPDATE ON music_creative_omp_receipts
BEGIN SELECT RAISE(ABORT, 'music_creative_omp_receipts is append-only'); END;
CREATE TRIGGER music_creative_omp_receipts_no_delete BEFORE DELETE ON music_creative_omp_receipts
BEGIN SELECT RAISE(ABORT, 'music_creative_omp_receipts is append-only'); END;
