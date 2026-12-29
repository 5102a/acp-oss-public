import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  AVS_TEMPLATE_IDS,
  CreateProjectInput,
  MVExternalSourceLock,
  buildHybridRenderJobFromTimeline,
  parseLrcCues,
} from "@acp/contract";
import { openVersionedStore } from "../src/storage/versioned-store.ts";
import { RuntimeService } from "../src/store.ts";
import { SongService } from "../src/music/song-service.ts";
import { AvsOfflineAdapter, resolveInsideAvsWorkspace, sha256Hex } from "../src/features/video/execution/avs-offline-adapter.ts";
import { AvsReceiptIngestError, ingestAvsReceipt } from "../src/features/video/execution/avs-receipt-ingest.ts";
import { verifyRenderedVideo } from "../src/features/video/media/mv-verify.ts";
import { MvPipelineService } from "../src/features/video/services/mv-pipeline-service.ts";
import { buildEditsInput, buildMvWizardModel, isDirty, mvCoins } from "../../../apps/web/src/features/sop-wizard/mv/mv-wizard-model.ts";

function generateFixtures(workspace: string): {
  sourceWavPath: string;
  normalizedWavPath: string;
  lrcPath: string;
  finalMp4Path: string;
  cleanMp4Path: string;
  fps30Mp4Path: string;
} {
  mkdirSync(join(workspace, "inputs"), { recursive: true });
  mkdirSync(join(workspace, "work"), { recursive: true });
  mkdirSync(join(workspace, "out"), { recursive: true });

  const sourceWavPath = join(workspace, "inputs/song.wav");
  const normalizedWavPath = join(workspace, "work/normalized_48k.wav");
  const lrcPath = join(workspace, "inputs/song.lrc");
  const finalMp4Path = join(workspace, "out/final.mp4");
  const cleanMp4Path = join(workspace, "out/clean.mp4");
  const fps30Mp4Path = join(workspace, "out/final_30fps.mp4");

  // 2-second 48kHz stereo sine WAV fixture (lightweight, real ffmpeg encoding, 0 network).
  execFileSync("ffmpeg", [
    "-v", "error", "-y",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=2",
    "-ac", "2", sourceWavPath,
  ]);
  execFileSync("ffmpeg", [
    "-v", "error", "-y",
    "-i", sourceWavPath,
    "-ar", "48000", "-ac", "2", "-c:a", "pcm_s16le", normalizedWavPath,
  ]);
  writeFileSync(lrcPath, "[00:00.20]Offline neon night\n[00:01.10]Zero paid loop\n", "utf8");

  // Real 1080x1920 24fps 48-frame H.264/AAC 48kHz MP4 (final & clean).
  execFileSync("ffmpeg", [
    "-v", "error", "-y",
    "-f", "lavfi", "-i", "color=c=0x112233:s=1080x1920:r=24:d=2",
    "-i", normalizedWavPath,
    "-frames:v", "48", "-r", "24",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-ar", "48000", "-ac", "2", "-shortest",
    finalMp4Path,
  ]);
  execFileSync("ffmpeg", [
    "-v", "error", "-y",
    "-f", "lavfi", "-i", "color=c=0x223344:s=1080x1920:r=24:d=2",
    "-i", normalizedWavPath,
    "-frames:v", "48", "-r", "24",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-ar", "48000", "-ac", "2", "-shortest",
    cleanMp4Path,
  ]);
  // Real 1920x1080 30fps 60-frame H.264/AAC 48kHz MP4.
  execFileSync("ffmpeg", [
    "-v", "error", "-y",
    "-f", "lavfi", "-i", "color=c=0x331122:s=1920x1080:r=30:d=2",
    "-i", normalizedWavPath,
    "-frames:v", "60", "-r", "30",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-ar", "48000", "-ac", "2", "-shortest",
    fps30Mp4Path,
  ]);

  return { sourceWavPath, normalizedWavPath, lrcPath, finalMp4Path, cleanMp4Path, fps30Mp4Path };
}

test("offline E2E: external song -> music_timeline.v1 -> hybrid_render_job.v1 -> adapter (0/1/2) -> tamper check -> replay idempotency -> mv-verify -> pipeline & wizard model", async () => {
  const root = mkdtempSync(join(tmpdir(), "acp-avs-e2e-"));
  const workspace = join(root, "ws");
  const dataDir = join(root, "data");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  const store = openVersionedStore(join(dataDir, "runtime.sqlite"));
  const runtime = new RuntimeService(store, [], join(dataDir, "materials"), { mode: "mock", materialsV2Dir: join(dataDir, "materials-v2") });
  try {
    const project = runtime.createProject(CreateProjectInput.parse({ name: "avs-offline-e2e" }));
    const fx = generateFixtures(workspace);

    // Confirm 30fps 16:9 verification helper on real ffmpeg output.
    const verify30 = await verifyRenderedVideo(fx.fps30Mp4Path, {
      width: 1920,
      height: 1080,
      fps: 30,
      expectedFrames: 60,
      expectedDurationMs: 2000,
      sampleRateHz: 48000,
      channels: 2,
    });
    assert.equal(verify30.ok, true, verify30.issues.join("; "));
    assert.equal(verify30.full_decode, true);

    const srcBytes = readFileSync(fx.sourceWavPath);
    const normBytes = readFileSync(fx.normalizedWavPath);
    const lrcText = readFileSync(fx.lrcPath, "utf8");
    const finalBytes = readFileSync(fx.finalMp4Path);
    const cleanBytes = readFileSync(fx.cleanMp4Path);

    const srcSha = sha256Hex(srcBytes);
    const normSha = sha256Hex(normBytes);
    const lrcSha = sha256Hex(lrcText);
    const finalSha = sha256Hex(finalBytes);
    const cleanSha = sha256Hex(cleanBytes);

    // Verify path traversal rejection
    assert.throws(() => resolveInsideAvsWorkspace(workspace, "../escape.mp4"));
    assert.throws(() => resolveInsideAvsWorkspace(workspace, "https://example.invalid/song.mp4"));

    const lrcCues = parseLrcCues(lrcText, { duration_ms: 2000 });
    const recordedCalls: Array<{ args: string[]; pythonPath?: string | undefined }> = [];

    // ---- 1. music-analyze via offline injected executor (verifies exact CLI args + PYTHONPATH) ----
    const adapterAnalyze = new AvsOfflineAdapter({
      pythonBin: "python-fixture",
      avsRepoRoot: "fixture-avs-repo",
      executor: async req => {
        recordedCalls.push({ args: req.args, pythonPath: req.env.PYTHONPATH });
        const timelineDoc = {
          schema_version: "music_timeline.v1",
          audio: {
            source_relpath: "inputs/song.wav",
            source_sha256: srcSha,
            normalized_relpath: "work/normalized_48k.wav",
            normalized_sha256: normSha,
            sample_rate_hz: 48000,
            channels: 2,
            duration_ms: 2000,
            total_samples: 96000,
            fps: 24,
            total_frames: 48,
          },
          tempo: {
            bpm: 120,
            beat_times_ms: [0, 500, 1000, 1500],
            downbeat_times_ms: [0, 1000],
          },
          sections: [
            { index: 0, label: "intro", start_ms: 0, end_ms: 1000, start_frame: 0, end_frame: 24, energy: 0.35 },
            { index: 1, label: "chorus", start_ms: 1000, end_ms: 2000, start_frame: 24, end_frame: 48, energy: 0.9 },
          ],
          lyrics: {
            format: "lrc",
            source_relpath: "inputs/song.lrc",
            source_sha256: lrcSha,
            aligned_audio_sha256: normSha,
            cues: lrcCues.map(c => ({ index: c.index, start_ms: c.start_ms, end_ms: c.end_ms, text: c.text })),
          },
        };
        writeFileSync(join(workspace, "work/timeline.json"), JSON.stringify(timelineDoc, null, 2));
        return { exitCode: 0, stdout: "{\"ok\":true}\n", stderr: "" };
      },
    });

    const analyzed = await adapterAnalyze.musicAnalyze({
      workspaceDir: workspace,
      audioRelpath: "inputs/song.wav",
      lyricsRelpath: "inputs/song.lrc",
      fps: 24,
      outRelpath: "work/timeline.json",
    });
    assert.equal(analyzed.exit_code, 0);
    assert.equal(analyzed.timeline.lyrics.aligned_audio_sha256, normSha);
    assert.ok(recordedCalls[0]!.args.includes("music-analyze"));
    assert.ok(recordedCalls[0]!.args.includes("-B") && recordedCalls[0]!.args.includes("-m") && recordedCalls[0]!.args.includes("avs"));
    assert.ok(recordedCalls[0]!.pythonPath?.includes("fixture-avs-repo"));

    // ---- 2. MVExternalSourceLock anchored to normalized_sha256 ----
    const externalLock = MVExternalSourceLock.parse({
      schema: "mv-external-source-lock-v1",
      source_kind: "external_finished_song",
      locked_at: "2026-12-29T12:00:00Z",
      song_id: "song_ext_e2e",
      title: "Offline Fixture Song",
      human_finalized: false,
      lip_sync_mode: "ambient",
      master: {
        local_path: "inputs/song.wav",
        sha256: srcSha,
        format: "wav",
        sample_rate_hz: 44100,
        channels: 2,
        duration_ms: 2000,
      },
      normalized_relpath: "work/normalized_48k.wav",
      normalized_sha256: normSha,
      normalized_sample_rate_hz: 48000,
      lyrics: { format: "lrc", sha256: lrcSha, aligned_master_sha256: normSha, cue_count: lrcCues.length },
      external_timeline_sha256: analyzed.timeline_sha256,
    });

    // ---- 3. Build hybrid_render_job.v1 ----
    const job = buildHybridRenderJobFromTimeline({
      job_id: "job_e2e_ok",
      idempotency_key: "avs:e2e:ok:v1",
      timeline: analyzed.timeline,
      timeline_relpath: "work/timeline.json",
      timeline_sha256: analyzed.timeline_sha256,
      aspect_preset: "9:16",
      fps: 24,
      final_output_relpath: "out/final.mp4",
      clean_output_relpath: "out/clean.mp4",
    });
    writeFileSync(join(workspace, "work/job.json"), JSON.stringify(job, null, 2));

    const makeReceipt = (exitCode: 0 | 1 | 2, jobObj = job) => ({
      schema_version: "render_artifact_receipt.v1",
      job_id: jobObj.job_id,
      idempotency_key: jobObj.idempotency_key,
      status: exitCode === 0 ? "ok" : exitCode === 2 ? "needs_review" : "failed",
      exit_code: exitCode,
      render_mode: "code_motion",
      paid: false,
      timeline_sha256: analyzed.timeline_sha256,
      normalized_audio_sha256: normSha,
      artifacts: exitCode === 1 ? [] : [
        { role: "final_mv", relpath: "out/final.mp4", sha256: finalSha, size_bytes: finalBytes.byteLength },
        { role: "clean_mv", relpath: "out/clean.mp4", sha256: cleanSha, size_bytes: cleanBytes.byteLength },
      ],
      media_probe: exitCode === 1 ? null : {
        width: 1080,
        height: 1920,
        fps: 24,
        duration_ms: 2000,
        total_frames: 48,
        video_codec: "h264",
        audio_codec: "aac",
        audio_sample_rate_hz: 48000,
        audio_channels: 2,
        integrated_lufs: -14.0,
        true_peak_dbtp: -1.5,
      },
      qa: {
        beat_cut_sync: exitCode === 2
          ? { threshold_ms: 80, max_offset_ms: 120, mean_offset_ms: 60, cuts_checked: 2, cuts_within_threshold: 1, passed: false, outliers: [{ shot_id: "S02", cut_ms: 1000, nearest_beat_ms: 1120, offset_ms: 120 }] }
          : { threshold_ms: 80, max_offset_ms: 16, mean_offset_ms: 8, cuts_checked: 2, cuts_within_threshold: 2, passed: true, outliers: [] },
        anomalies: exitCode === 2 ? [{ code: "beat_drift", severity: "warn", message: "切点 S02 偏差超过 80ms", shot_id: "S02", at_ms: 1000 }] : [],
        lyric_safe_margin: { passed: true, min_margin_ratio: 0.14, required_margin_ratio: 0.08, overflow_cues: 0 },
        rework_shots: exitCode === 2 ? ["S02"] : [],
        lyrics_overlay_mode: "overlay_layer",
      },
      reproducibility: { engine_version: "avs-fixture-1.0.0", ffmpeg_version: "9.1", deterministic_seed: 7 },
      ...(exitCode === 1 ? { error_message: "simulated render failure" } : {}),
    });

    // ---- 4A. Exit 0 (ok) + real mv-verify.ts full decode ----
    const renderOk = await new AvsOfflineAdapter({
      executor: async req => {
        recordedCalls.push({ args: req.args, pythonPath: req.env.PYTHONPATH });
        writeFileSync(join(workspace, "work/receipt.json"), JSON.stringify(makeReceipt(0), null, 2));
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    }).hybridRender({ workspaceDir: workspace, jobRelpath: "work/job.json", receiptRelpath: "work/receipt.json" });

    assert.equal(renderOk.status, "ok");
    assert.equal(renderOk.exit_code, 0);
    assert.ok(recordedCalls[1]!.args.includes("hybrid-render"));

    const ingested = await ingestAvsReceipt({
      runtime,
      projectId: project.project_id,
      workspaceDir: workspace,
      runTag: "e2e_ok",
      job,
      timeline: analyzed.timeline,
      timelineSha256: analyzed.timeline_sha256,
      receiptRaw: renderOk.receipt_raw,
      cliExitCode: 0,
      verifyMedia: true,
    });
    assert.equal(ingested.status, "ok");
    assert.equal(ingested.needs_review, false);
    assert.equal(ingested.replayed, false);
    assert.equal(ingested.verification?.final_mv?.full_decode, true);
    assert.equal(ingested.verification?.clean_mv?.full_decode, true);
    assert.equal(ingested.registered_materials.length, 2);
    assert.ok(ingested.ledgers.every(l => l.versions[0]!.syncnet === "not_applicable" && l.selected !== null));

    const db = runtime.getStore().db;
    const matCountAfterOk = Number((db.prepare("SELECT COUNT(*) n FROM materials_v2 WHERE project_id=?").get(project.project_id) as { n: number }).n);
    const linCountAfterOk = Number((db.prepare("SELECT COUNT(*) n FROM material_lineages").get() as { n: number }).n);
    assert.equal(matCountAfterOk, 2);
    assert.equal(linCountAfterOk, 2);

    // ---- 4B. Replay idempotency with same idempotency_key ----
    const replayed = await ingestAvsReceipt({
      runtime,
      projectId: project.project_id,
      workspaceDir: workspace,
      runTag: "e2e_ok",
      job,
      timeline: analyzed.timeline,
      timelineSha256: analyzed.timeline_sha256,
      receiptRaw: renderOk.receipt_raw,
      cliExitCode: 0,
      ledgers: ingested.ledgers,
      verifyMedia: true,
    });
    assert.equal(replayed.replayed, true);
    assert.equal(replayed.registered_materials[0]!.material.material_id, ingested.registered_materials[0]!.material.material_id);
    assert.equal(replayed.ledgers[0]!.attempts.length, 1);
    assert.equal(Number((db.prepare("SELECT COUNT(*) n FROM materials_v2 WHERE project_id=?").get(project.project_id) as { n: number }).n), 2);
    assert.equal(Number((db.prepare("SELECT COUNT(*) n FROM material_lineages").get() as { n: number }).n), 2);

    // ---- 4C. Exit 2 (needs_review) preserves rework_shots & never silently selects ----
    const jobReview = { ...job, job_id: "job_e2e_review", idempotency_key: "avs:e2e:review:v1" };
    writeFileSync(join(workspace, "work/job_review.json"), JSON.stringify(jobReview, null, 2));
    const renderReview = await new AvsOfflineAdapter({
      executor: async () => {
        writeFileSync(join(workspace, "work/receipt_review.json"), JSON.stringify(makeReceipt(2, jobReview), null, 2));
        return { exitCode: 2, stdout: "", stderr: "" };
      },
    }).hybridRender({ workspaceDir: workspace, jobRelpath: "work/job_review.json", receiptRelpath: "work/receipt_review.json" });
    assert.equal(renderReview.exit_code, 2);
    assert.equal(renderReview.status, "needs_review");

    const reviewIngest = await ingestAvsReceipt({
      runtime,
      projectId: project.project_id,
      workspaceDir: workspace,
      runTag: "e2e_review",
      job: jobReview,
      timeline: analyzed.timeline,
      timelineSha256: analyzed.timeline_sha256,
      receiptRaw: renderReview.receipt_raw,
      cliExitCode: 2,
      verifyMedia: true,
    });
    assert.equal(reviewIngest.needs_review, true);
    assert.deepEqual(reviewIngest.rework_shots, ["S02"]);
    const s02Ledger = reviewIngest.ledgers.find(l => l.shot_id === "S02")!;
    assert.equal(s02Ledger.state, "rework_needed");
    assert.equal(s02Ledger.selected, null);
    assert.equal(s02Ledger.versions[0]!.syncnet, "not_applicable");
    assert.equal(s02Ledger.versions[0]!.review.verdict, "review");

    // ---- 4D. Exit 1 (failed) writes zero materials/lineages/ledgers ----
    const jobFailed = { ...job, job_id: "job_e2e_fail", idempotency_key: "avs:e2e:fail:v1" };
    const matsBeforeFail = Number((db.prepare("SELECT COUNT(*) n FROM materials_v2 WHERE project_id=?").get(project.project_id) as { n: number }).n);
    const linsBeforeFail = Number((db.prepare("SELECT COUNT(*) n FROM material_lineages").get() as { n: number }).n);
    const failIngest = await ingestAvsReceipt({
      runtime,
      projectId: project.project_id,
      workspaceDir: workspace,
      runTag: "e2e_fail",
      job: jobFailed,
      timeline: analyzed.timeline,
      timelineSha256: analyzed.timeline_sha256,
      receiptRaw: makeReceipt(1, jobFailed),
      cliExitCode: 1,
    });
    assert.equal(failIngest.status, "failed");
    assert.equal(failIngest.exit_code, 1);
    assert.equal(failIngest.registered_materials.length, 0);
    assert.equal(Number((db.prepare("SELECT COUNT(*) n FROM materials_v2 WHERE project_id=?").get(project.project_id) as { n: number }).n), matsBeforeFail);
    assert.equal(Number((db.prepare("SELECT COUNT(*) n FROM material_lineages").get() as { n: number }).n), linsBeforeFail);

    // ---- 4E. Tampered artifact SHA-256 rejected atomically (ZERO DB pollution) ----
    const jobTamper = { ...job, job_id: "job_e2e_tamper", idempotency_key: "avs:e2e:tamper:v1" };
    const tamperedReceipt = makeReceipt(0, jobTamper);
    const tamperedFinal = Buffer.from(finalBytes);
    tamperedFinal[tamperedFinal.length - 1] = (tamperedFinal[tamperedFinal.length - 1]! ^ 0xff) & 0xff;
    writeFileSync(fx.finalMp4Path, tamperedFinal);

    await assert.rejects(
      () => ingestAvsReceipt({
        runtime,
        projectId: project.project_id,
        workspaceDir: workspace,
        runTag: "e2e_tamper",
        job: jobTamper,
        timeline: analyzed.timeline,
        timelineSha256: analyzed.timeline_sha256,
        receiptRaw: tamperedReceipt,
        cliExitCode: 0,
      }),
      (error: unknown) => error instanceof AvsReceiptIngestError && error.reason === "ARTIFACT_HASH_MISMATCH",
    );
    assert.equal(Number((db.prepare("SELECT COUNT(*) n FROM materials_v2 WHERE project_id=?").get(project.project_id) as { n: number }).n), matsBeforeFail);
    assert.equal(Number((db.prepare("SELECT COUNT(*) n FROM material_lineages").get() as { n: number }).n), linsBeforeFail);

    // ---- 5. MvPipelineService + MvRunPage wizard model closure ----
    const songs = new SongService(runtime);
    const brief = {
      title: "Offline Fixture Song",
      theme: "Neon rain atmosphere",
      language: "en",
      kind: "sung" as const,
      style: "ambient synth",
    };
    const songRow = songs.create(project.project_id, { idempotency_key: "song_ext_e2e_1", brief });
    const normAudioMat = runtime.registerMaterial({
      type_id: "audio",
      mime_type: "audio/wav",
      project_id: project.project_id,
      retention_class: "durable",
      metadata_json: { source: "external_finished_song", sample_rate_hz: 48000 },
      bytes_base64: normBytes.toString("base64"),
    });
    // Create a song_versions record WITHOUT human finalization to prove external songs run with human_finalized: false.
    const extVersion = songs.createVersion(songRow.song_id, {
      idempotency_key: "song_ext_ver_1",
      brief,
      assets: [{
        material_id: normAudioMat.material_id,
        sha256: normSha,
        role: "original_audio",
        label: "normalized_48k_master",
        source: "original",
      }],
      usage: {
        subject: { kind: "creator", identity: "offline-fixture" },
        purpose: "personal",
        description: "Offline fixture end-to-end verification (zero-paid)",
      },
    });
    assert.equal(songs.get(songRow.song_id).finalization, null);

    const extSongLock = MVExternalSourceLock.parse({ ...externalLock, song_id: songRow.song_id });
    const mvService = new MvPipelineService(runtime);

    const storyboardInput = {
      version_id: extVersion.version_id,
      plan_digest: "a".repeat(64),
      plan_version: 1,
      scope: "full" as const,
      duration_seconds: 2,
      run_root: "runs/ext_e2e",
      mv_project_id: project.project_id,
      singer: null,
      execution_backend: "avs_local" as const,
      render_mode: "code_motion" as const,
      lip_sync_mode: "ambient" as const,
      external_source_lock: extSongLock,
      sample: { width: 1080, height: 1920 },
      shots: job.shots.map(s => ({
        id: s.shot_id,
        picture: "insert_shot" as const,
        performance: "act" as const,
        lip_sync: false,
        start_frame: s.start_frame,
        end_frame: s.end_frame,
        deliver_frames: s.end_frame - s.start_frame,
        sampling_frames: s.end_frame - s.start_frame,
        lyrics: [],
        goal_text: `Template ${s.kind === "template" ? s.template_id : ""}`,
        has_person: false,
        route: "avs_code_motion" as const,
        ...(s.kind === "template" ? { template_id: s.template_id, template_params: s.template_params, seed: s.seed, section_label: s.section_label } : {}),
      })),
      lip_sync: { shots: 2, lip_sync_shots: 0, share: 0, warnings: [], shot_warnings: [] },
      qa_summary: (renderReview.receipt!.qa),
    };

    const sb = mvService.putStoryboard(songRow.song_id, "9x16", storyboardInput);
    assert.equal(sb.render_mode, "code_motion");
    assert.equal(sb.execution_backend, "avs_local");
    assert.equal(sb.lip_sync_mode, "ambient");
    assert.equal(sb.external_source, true);
    assert.equal(sb.estimate.total.expected_coins, 0);

    // Wizard model verifies 0 coins, dirty detection, safe template params editing, and rejects executable JSON
    const aspectBefore = mvService.pipeline(songRow.song_id).aspects.find(a => a.aspect === "9:16")!;
    assert.deepEqual(mvCoins(aspectBefore, sb), { spent: 0, estimate: 0, estimateMax: 0 });
    assert.equal(isDirty(sb, null, {}, {}, undefined, { S02: { template_id: "rhythm.pulse_rings" } }), true);

    const badDraftModel = buildMvWizardModel({
      aspect: aspectBefore,
      storyboard: sb,
      edits: null,
      draft: {},
      draft_templates: { S02: { template_params_text: '{"script":"alert(1)"}' } },
    });
    assert.equal(badDraftModel.can_save, false);
    assert.ok(badDraftModel.save_blockers.some(msg => msg.includes("禁止包含可执行代码")));

    const goodEditBody = buildEditsInput({
      storyboard: sb,
      edits: null,
      draft: {},
      draft_templates: { S02: { template_id: AVS_TEMPLATE_IDS[6], seed: 2026, template_params_text: '{"intensity":0.95}' } },
    });
    const savedEdits = mvService.putStoryboardEdits(songRow.song_id, "9x16", goodEditBody);
    assert.equal(savedEdits.status, "pending");

    // Re-pushing without applying template edit is refused; applying marks edits done
    assert.throws(() => mvService.putStoryboard(songRow.song_id, "9x16", { ...storyboardInput, plan_digest: "b".repeat(64), plan_version: 2 }));
    const sb2 = mvService.putStoryboard(songRow.song_id, "9x16", {
      ...storyboardInput,
      plan_digest: "c".repeat(64),
      plan_version: 2,
      shots: storyboardInput.shots.map(s => s.id === "S02" ? { ...s, template_id: AVS_TEMPLATE_IDS[6], seed: 2026, template_params: { intensity: 0.95 } } : s),
    });
    mvService.confirmStoryboard(songRow.song_id, "9x16", { plan_digest: sb2.plan_digest, estimate_digest: sb2.estimate_digest });

    const finalMat = ingested.registered_materials.find(m => m.role === "final_mv")!;
    const registeredSample = mvService.registerSample(songRow.song_id, "9x16", {
      version_id: extVersion.version_id,
      plan_digest: sb2.plan_digest,
      mv_project_id: project.project_id,
      assembly: 1,
      mv_material_id: finalMat.material.material_id,
      mv_sha256: finalMat.sha256,
      duration_seconds: 2,
      qc_notes: ["offline zero-paid ok"],
      render_mode: "code_motion",
      paid: false,
      qa: renderReview.receipt!.qa,
      avs_receipt_sha256: ingested.receipt_sha256,
      shots: sb2.shots.map((s, idx) => ({
        shot_id: s.id,
        version: 1,
        attempt: 1,
        job_id: job.job_id,
        node_run_id: `avs_run_${idx + 1}`,
        sample_material_id: finalMat.material.material_id,
        sample_sha256: finalMat.sha256,
      })),
    });
    assert.equal(registeredSample.paid, false);
    assert.equal(registeredSample.render_mode, "code_motion");
    assert.deepEqual(registeredSample.qa?.rework_shots, ["S02"]);

    const aspectAfter = mvService.pipeline(songRow.song_id).aspects.find(a => a.aspect === "9:16")!;
    assert.equal(aspectAfter.paid, false);
    assert.equal(aspectAfter.usage?.coins_total, 0);
    assert.equal(aspectAfter.render_mode, "code_motion");
    assert.equal(aspectAfter.execution_backend, "avs_local");
    assert.equal(aspectAfter.lip_sync_mode, "ambient");
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
