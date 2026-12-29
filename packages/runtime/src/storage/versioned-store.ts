import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Store, acquireRuntimeHostLeaseInTransaction } from "../db.ts";
import { applySqlMigrations, type SqlMigration } from "./migration-engine.ts";

/**
 * Load the numbered schema used by every Runtime host.
 * (No comment inside the array: scripts/workbench-migration-preflight.ts only parses a plan made of plain entries.)
 */
export function loadStoreMigrations(): readonly SqlMigration[] {
  const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "../../migrations");
  return [
    { version: 1, name: "legacy_baseline", sql: readFileSync(join(migrationsDir, "0001-legacy-baseline.sql"), "utf8") },
    { version: 2, name: "skill_catalog", sql: readFileSync(join(migrationsDir, "0002-skill-catalog.sql"), "utf8") },
    { version: 3, name: "canvas_workflow_documents", sql: readFileSync(join(migrationsDir, "0003-canvas-workflow-documents.sql"), "utf8") },
    { version: 4, name: "runtime_host_lease", sql: readFileSync(join(migrationsDir, "0004-runtime-host-lease.sql"), "utf8") },
    { version: 5, name: "graph_jobs", sql: readFileSync(join(migrationsDir, "0005-graph-jobs.sql"), "utf8") },
    { version: 6, name: "graph_job_priority", sql: readFileSync(join(migrationsDir, "0006-graph-job-priority.sql"), "utf8") },
    { version: 7, name: "builtin_catalog", sql: readFileSync(join(migrationsDir, "0007-builtin-catalog.sql"), "utf8") },
    { version: 8, name: "graph_provider_tasks", sql: readFileSync(join(migrationsDir, "0008-graph-provider-tasks.sql"), "utf8") },
    { version: 9, name: "distribution_run_intents", sql: readFileSync(join(migrationsDir, "0009-distribution-run-intents.sql"), "utf8") },
    { version: 10, name: "distribution_retry_intents", sql: readFileSync(join(migrationsDir, "0010-distribution-retry-intents.sql"), "utf8") },
    { version: 11, name: "image_edit_capabilities", sql: readFileSync(join(migrationsDir, "0011-image-edit-capabilities.sql"), "utf8") },
    { version: 12, name: "skill_capability_routing", sql: readFileSync(join(migrationsDir, "0012-skill-capability-routing.sql"), "utf8") },
    { version: 13, name: "functional_workflow_routing", sql: readFileSync(join(migrationsDir, "0013-functional-workflow-routing.sql"), "utf8") },
    { version: 14, name: "functional_routing_reasons", sql: readFileSync(join(migrationsDir, "0014-functional-routing-reasons.sql"), "utf8") },
    { version: 15, name: "r2t2_asr", sql: readFileSync(join(migrationsDir, "0015-r2t2-asr.sql"), "utf8") },
    { version: 16, name: "r2t2_default_approval", sql: readFileSync(join(migrationsDir, "0016-r2t2-default-approval.sql"), "utf8") },
    { version: 17, name: "yue2_mulacover_music", sql: readFileSync(join(migrationsDir, "0017-yue2-mulacover-music.sql"), "utf8") },
    { version: 18, name: "digital_human_singing", sql: readFileSync(join(migrationsDir, "0018-digital-human-singing.sql"), "utf8") },
    { version: 19, name: "song_versions", sql: readFileSync(join(migrationsDir, "0019-song-versions.sql"), "utf8") },
    { version: 20, name: "production_plans", sql: readFileSync(join(migrationsDir, "0020-production-plans.sql"), "utf8") },
    { version: 21, name: "music_production_catalog", sql: readFileSync(join(migrationsDir, "0021-music-production-catalog.sql"), "utf8") },
    { version: 22, name: "native_audio_reviews", sql: readFileSync(join(migrationsDir, "0022-native-audio-reviews.sql"), "utf8") },
    { version: 23, name: "song_version_imports", sql: readFileSync(join(migrationsDir, "0023-song-version-imports.sql"), "utf8") },
    { version: 24, name: "lyrics_arbitrations", sql: readFileSync(join(migrationsDir, "0024-lyrics-arbitrations.sql"), "utf8") },
    { version: 25, name: "reference_mv_skills", sql: readFileSync(join(migrationsDir, "0025-reference-mv-skills.sql"), "utf8") },
    { version: 26, name: "human_presence_skill", sql: readFileSync(join(migrationsDir, "0026-human-presence-skill.sql"), "utf8") },
    { version: 27, name: "cloud_r2t2_observations", sql: readFileSync(join(migrationsDir, "0027-cloud-r2t2-observations.sql"), "utf8") },
    { version: 28, name: "video_stage_runtime_gates", sql: readFileSync(join(migrationsDir, "0028-video-stage-runtime-gates.sql"), "utf8") },
    { version: 29, name: "lyrics_dispute_review_v2", sql: readFileSync(join(migrationsDir, "0029-lyrics-dispute-review-v2.sql"), "utf8") },
    { version: 30, name: "production_evaluations", sql: readFileSync(join(migrationsDir, "0030-production-evaluations.sql"), "utf8") },
    { version: 31, name: "drama_sop", sql: readFileSync(join(migrationsDir, "0031-drama-sop.sql"), "utf8") },
    { version: 32, name: "h3_motion_sop", sql: readFileSync(join(migrationsDir, "0032-h3-motion-sop.sql"), "utf8") },
    { version: 33, name: "drama_sop_producer", sql: readFileSync(join(migrationsDir, "0033-drama-sop-producer.sql"), "utf8") },
    { version: 34, name: "drama_sop_cloud_producer", sql: readFileSync(join(migrationsDir, "0034-drama-sop-cloud-producer.sql"), "utf8") },
    { version: 35, name: "sop_runninghub_budget", sql: readFileSync(join(migrationsDir, "0035-sop-runninghub-budget.sql"), "utf8") },
    { version: 36, name: "sop_budget_amendments", sql: readFileSync(join(migrationsDir, "0036-sop-budget-amendments.sql"), "utf8") },
    { version: 37, name: "sop_rework_governance", sql: readFileSync(join(migrationsDir, "0037-sop-rework-governance.sql"), "utf8") },
    { version: 38, name: "sop_review_result_reconciliation", sql: readFileSync(join(migrationsDir, "0038-sop-review-result-reconciliation.sql"), "utf8") },
    { version: 39, name: "sop_checkpoints", sql: readFileSync(join(migrationsDir, "0039-sop-checkpoints.sql"), "utf8") },
    { version: 40, name: "sop_review_abandon", sql: readFileSync(join(migrationsDir, "0040-sop-review-abandon.sql"), "utf8") },
    { version: 41, name: "music_library", sql: readFileSync(join(migrationsDir, "0041-music-library.sql"), "utf8") },
    { version: 42, name: "song_human_acceptances", sql: readFileSync(join(migrationsDir, "0042-song-human-acceptances.sql"), "utf8") },
    { version: 43, name: "music_pipeline", sql: readFileSync(join(migrationsDir, "0043-music-pipeline.sql"), "utf8") },
    { version: 44, name: "music_paid_confirmation_withdrawn", sql: readFileSync(join(migrationsDir, "0044-music-paid-confirmation-withdrawn.sql"), "utf8") },
    { version: 45, name: "song_release_choices", sql: readFileSync(join(migrationsDir, "0045-song-release-choices.sql"), "utf8") },
    { version: 46, name: "song_release_authorizations", sql: readFileSync(join(migrationsDir, "0046-song-release-authorizations.sql"), "utf8") },
    { version: 47, name: "paid_submission_ledger", sql: readFileSync(join(migrationsDir, "0047-paid-submission-ledger.sql"), "utf8") },
    { version: 48, name: "song_mv_confirmations", sql: readFileSync(join(migrationsDir, "0048-song-mv-confirmations.sql"), "utf8") },
    { version: 49, name: "music_human_review_events", sql: readFileSync(join(migrationsDir, "0049-music-human-review-events.sql"), "utf8") },
    { version: 50, name: "music_lyrics_resolution_events", sql: readFileSync(join(migrationsDir, "0050-music-lyrics-resolution-events.sql"), "utf8") },
    { version: 51, name: "song_production", sql: readFileSync(join(migrationsDir, "0051-song-production.sql"), "utf8") },
    { version: 52, name: "workbench_media_rules", sql: readFileSync(join(migrationsDir, "0052-workbench-media-rules.sql"), "utf8") },
    { version: 53, name: "music_licenses", sql: readFileSync(join(migrationsDir, "0053-music-licenses.sql"), "utf8") },
    { version: 54, name: "mv_full", sql: readFileSync(join(migrationsDir, "0054-mv-full.sql"), "utf8") },
    { version: 55, name: "project_purges", sql: readFileSync(join(migrationsDir, "0055-project-purges.sql"), "utf8") },
    { version: 56, name: "native_music_skill_labels", sql: readFileSync(join(migrationsDir, "0056-native-music-skill-labels.sql"), "utf8") },
    { version: 57, name: "song_creative_evidence", sql: readFileSync(join(migrationsDir, "0057-song-creative-evidence.sql"), "utf8") },
    { version: 58, name: "project_purge_runs", sql: readFileSync(join(migrationsDir, "0058-project-purge-runs.sql"), "utf8") },
    { version: 59, name: "singer_candidate_generations", sql: readFileSync(join(migrationsDir, "0059-singer-candidate-generations.sql"), "utf8") },
    { version: 60, name: "singer_candidate_count", sql: readFileSync(join(migrationsDir, "0060-singer-candidate-count.sql"), "utf8") },
    { version: 61, name: "singer_candidate_count_ten", sql: readFileSync(join(migrationsDir, "0061-singer-candidate-count-ten.sql"), "utf8") },
    { version: 62, name: "singer_candidate_count_unbounded", sql: readFileSync(join(migrationsDir, "0062-singer-candidate-count-unbounded.sql"), "utf8") },
    { version: 63, name: "material_library", sql: readFileSync(join(migrationsDir, "0063-material-library.sql"), "utf8") },
    { version: 64, name: "asset_categories", sql: readFileSync(join(migrationsDir, "0064-asset-categories.sql"), "utf8") },
    { version: 65, name: "asset_generation", sql: readFileSync(join(migrationsDir, "0065-asset-generation.sql"), "utf8") },
    { version: 66, name: "material_soft_deletes", sql: readFileSync(join(migrationsDir, "0066-material-soft-deletes.sql"), "utf8") },
    { version: 67, name: "generated_output_retention", sql: readFileSync(join(migrationsDir, "0067-generated-output-retention.sql"), "utf8") },
    { version: 68, name: "unified_person_assets", sql: readFileSync(join(migrationsDir, "0068-unified-person-assets.sql"), "utf8") },
    { version: 69, name: "execution_progress", sql: readFileSync(join(migrationsDir, "0069-execution-progress.sql"), "utf8") },
    { version: 70, name: "cloud_execution_queue", sql: readFileSync(join(migrationsDir, "0070-cloud-execution-queue.sql"), "utf8") },
    { version: 71, name: "mv_publication_receipts", sql: readFileSync(join(migrationsDir, "0071-mv-publication-receipts.sql"), "utf8") },
    { version: 72, name: "drive_leases", sql: readFileSync(join(migrationsDir, "0072-drive-leases.sql"), "utf8") },
    { version: 73, name: "operation_runs", sql: readFileSync(join(migrationsDir, "0073-operation-runs.sql"), "utf8") },
    { version: 74, name: "mv_run_closures", sql: readFileSync(join(migrationsDir, "0074-mv-run-closures.sql"), "utf8") },
    { version: 75, name: "sop_budget_no_reserve", sql: readFileSync(join(migrationsDir, "0075-sop-budget-no-reserve.sql"), "utf8") },
    { version: 76, name: "local_h3_video_tiers", sql: readFileSync(join(migrationsDir, "0076-local-h3-video-tiers.sql"), "utf8") },
    { version: 77, name: "local_image_bf16", sql: readFileSync(join(migrationsDir, "0077-local-image-bf16.sql"), "utf8") },
    { version: 78, name: "retire_qwen_t2i", sql: readFileSync(join(migrationsDir, "0078-retire-qwen-t2i.sql"), "utf8") },
    { version: 79, name: "delete_qwen_t2i_rows", sql: readFileSync(join(migrationsDir, "0079-delete-qwen-t2i-rows.sql"), "utf8") },
    { version: 80, name: "debug_outputs_stay_visible", sql: readFileSync(join(migrationsDir, "0080-debug-outputs-stay-visible.sql"), "utf8") },
    { version: 81, name: "style_presets", sql: readFileSync(join(migrationsDir, "0081-style-presets.sql"), "utf8") },
    { version: 82, name: "debug_footprint", sql: readFileSync(join(migrationsDir, "0082-debug-footprint.sql"), "utf8") },
    { version: 83, name: "local_h3_keyframe_routing", sql: readFileSync(join(migrationsDir, "0083-local-h3-keyframe-routing.sql"), "utf8") },
    { version: 84, name: "style_preset_examples", sql: readFileSync(join(migrationsDir, "0084-style-preset-examples.sql"), "utf8") },
    { version: 85, name: "material_media_info", sql: readFileSync(join(migrationsDir, "0085-material-media-info.sql"), "utf8") },
    { version: 86, name: "image_refinements", sql: readFileSync(join(migrationsDir, "0086-image-refinements.sql"), "utf8") },
    { version: 87, name: "voice_auditions", sql: readFileSync(join(migrationsDir, "0087-voice-auditions.sql"), "utf8") },
    { version: 88, name: "release_evaluation_targets", sql: readFileSync(join(migrationsDir, "0088-release-evaluation-targets.sql"), "utf8") },
    { version: 89, name: "mv_storyboard_edits", sql: readFileSync(join(migrationsDir, "0089-mv-storyboard-edits.sql"), "utf8") },
    { version: 90, name: "instrumental_check_kind", sql: readFileSync(join(migrationsDir, "0090-instrumental-check-kind.sql"), "utf8") },
    { version: 91, name: "autopilot", sql: readFileSync(join(migrationsDir, "0091-autopilot.sql"), "utf8") },
    { version: 92, name: "mv_cast_confirmations", sql: readFileSync(join(migrationsDir, "0092-mv-cast-confirmations.sql"), "utf8") },
    { version: 93, name: "mv_preparation", sql: readFileSync(join(migrationsDir, "0093-mv-preparation.sql"), "utf8") },
    { version: 94, name: "mv_outline_versions", sql: readFileSync(join(migrationsDir, "0094-mv-outline-versions.sql"), "utf8") },
    { version: 95, name: "prompt_enhancements", sql: readFileSync(join(migrationsDir, "0095-prompt-enhancements.sql"), "utf8") },
    { version: 96, name: "generation_queue", sql: readFileSync(join(migrationsDir, "0096-generation-queue.sql"), "utf8") },
    { version: 97, name: "screenwriting", sql: readFileSync(join(migrationsDir, "0097-screenwriting.sql"), "utf8") },
    { version: 98, name: "list_query_indexes", sql: readFileSync(join(migrationsDir, "0098-list-query-indexes.sql"), "utf8") },
    { version: 99, name: "execution_progress_current_index", sql: readFileSync(join(migrationsDir, "0099-execution-progress-current-index.sql"), "utf8") },
    { version: 100, name: "project_node_count_index", sql: readFileSync(join(migrationsDir, "0100-project-node-count-index.sql"), "utf8") },
    { version: 101, name: "material_copy_source_index", sql: readFileSync(join(migrationsDir, "0101-material-copy-source-index.sql"), "utf8") },
    { version: 102, name: "material_library_visible_index", sql: readFileSync(join(migrationsDir, "0102-material-library-visible-index.sql"), "utf8") },
    { version: 103, name: "mv_preparation_asset_version_index", sql: readFileSync(join(migrationsDir, "0103-mv-preparation-asset-version-index.sql"), "utf8") },
    { version: 104, name: "material_library_covering_index", sql: readFileSync(join(migrationsDir, "0104-material-library-covering-index.sql"), "utf8") },
    { version: 105, name: "graph_job_observation_order_index", sql: readFileSync(join(migrationsDir, "0105-graph-job-observation-order-index.sql"), "utf8") },
    { version: 106, name: "material_prompt_ids_index", sql: readFileSync(join(migrationsDir, "0106-material-prompt-ids-index.sql"), "utf8") },
    { version: 107, name: "generation_observation_order_indexes", sql: readFileSync(join(migrationsDir, "0107-generation-observation-order-indexes.sql"), "utf8") },
    { version: 108, name: "mv_shot_ledgers", sql: readFileSync(join(migrationsDir, "0108-mv-shot-ledgers.sql"), "utf8") },
    { version: 109, name: "mv_eval", sql: readFileSync(join(migrationsDir, "0109-mv-eval.sql"), "utf8") },
    { version: 110, name: "mv_matrix", sql: readFileSync(join(migrationsDir, "0110-mv-matrix.sql"), "utf8") },
  ];
}

/**
 * Open a Store only after verifying/applying numbered migrations. Legacy files
 * without a marker are refused; adopt them explicitly on a verified backup.
 */
type RuntimeHostLease = { ownerId: string; ttlMs: number };
const hostConflict = () => new Error("This Runtime database already has an active host or its startup lease expired; refusing to migrate, initialize or start a second worker.");

export function openVersionedStore(file: string, hostLease?: RuntimeHostLease): Store {
  if (hostLease && (!hostLease.ownerId || !Number.isSafeInteger(hostLease.ttlMs) || hostLease.ttlMs <= 0)) throw new Error("Invalid runtime host lease arguments");
  const db = new DatabaseSync(file);
  let store: Store | undefined, leaseCommitted = false;
  try {
    if (hostLease) {
      db.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runtime_host_leases'").get() &&
          !acquireRuntimeHostLeaseInTransaction(db, hostLease.ownerId, Date.now(), hostLease.ttlMs)) throw hostConflict();
    }
    applySqlMigrations(db, loadStoreMigrations());
    if (hostLease) {
      if (!acquireRuntimeHostLeaseInTransaction(db, hostLease.ownerId, Date.now(), hostLease.ttlMs)) throw hostConflict();
      db.exec("COMMIT"); leaseCommitted = true;
    }
    store = new Store(file, { schemaMode: "versioned" });
    if (hostLease) store.transaction(() => {
      if (!store!.renewRuntimeHostLease(hostLease.ownerId, Date.now(), hostLease.ttlMs)) throw hostConflict();
      store!.initializeVersionedData();
      if (!store!.renewRuntimeHostLease(hostLease.ownerId, Date.now(), hostLease.ttlMs)) throw hostConflict();
    });
    else store.initializeVersionedData();
    return store;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    store?.close();
    if (leaseCommitted) db.prepare("DELETE FROM runtime_host_leases WHERE resource='primary' AND owner_id=?").run(hostLease!.ownerId);
    throw error;
  } finally { db.close(); }
}

/** Runtime hosts always use numbered migrations, including first startup. */
export function openRuntimeStore(file: string, hostLease?: RuntimeHostLease): Store {
  return openVersionedStore(file, hostLease);
}
