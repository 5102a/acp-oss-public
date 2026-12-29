import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  AVS_TEMPLATE_IDS,
  CreateProjectInput,
  MVExternalSourceLock,
  buildHybridRenderJobFromTimeline,
  parseLrcCues,
  type MusicTimelineV1,
} from "@acp/contract";
import { openVersionedStore } from "../src/storage/versioned-store.ts";
import { RuntimeService } from "../src/store.ts";
import { SongService } from "../src/music/song-service.ts";
import {
  AvsOfflineAdapter,
  assertSafeAvsWorkspaceRoot,
  resolveInsideAvsWorkspace,
  sha256Hex,
} from "../src/features/video/execution/avs-offline-adapter.ts";
import {
  AvsReceiptIngestError,
  ingestAvsReceipt,
  loadAvsShotLedgers,
} from "../src/features/video/execution/avs-receipt-ingest.ts";
import { probeMedia, verifyRenderedVideo } from "../src/features/video/media/mv-verify.ts";
import { MvPipelineService } from "../src/features/video/services/mv-pipeline-service.ts";
import { buildEditsInput, buildMvWizardModel, isDirty, mvCoins } from "../../../apps/web/src/features/sop-wizard/mv/mv-wizard-model.ts";
import { validateAgainstDraft202012 } from "./helpers/json-schema-2020-12.ts";

const FIXTURES_DIR = join(dirname(fileURLToPath(import.meta.url)), "fixtures/avs-v1");
const SCHEMA_JOB = JSON.parse(readFileSync(join(FIXTURES_DIR, "hybrid_render_job.v1.schema.json"), "utf8")) as Record<string, unknown>;
const SCHEMA_RECEIPT = JSON.parse(readFileSync(join(FIXTURES_DIR, "render_artifact_receipt.v1.schema.json"), "utf8")) as Record<string, unknown>;

const TEST_PLAN_STAMP = `avs-hybrid-v1:${"c".repeat(64)}`;
const OTHER_PLAN_STAMP = `avs-hybrid-v1:${"d".repeat(64)}`;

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
  mkdirSync(join(workspace, "outputs"), { recursive: true });

  const sourceWavPath = join(workspace, "inputs/song.wav");
  const normalizedWavPath = join(workspace, "work/normalized_48k.wav");
  const lrcPath = join(workspace, "inputs/song.lrc");
  const finalMp4Path = join(workspace, "outputs/final.mp4");
  const cleanMp4Path = join(workspace, "outputs/clean.mp4");
  const fps30Mp4Path = join(workspace, "outputs/final_30fps.mp4");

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

  execFileSync("ffmpeg", [
    "-v", "error", "-y",
    "-f", "lavfi", "-i", "color=c=0x112233:s=1080x1920:r=24:d=2",
    "-i", normalizedWavPath,
    "-frames:v", "48", "-r", "24",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-ar", "48000", "-ac", "2", "-shortest",
    "-metadata", `comment=${TEST_PLAN_STAMP}`,
    finalMp4Path,
  ]);
  execFileSync("ffmpeg", [
    "-v", "error", "-y",
    "-f", "lavfi", "-i", "color=c=0x223344:s=1080x1920:r=24:d=2",
    "-i", normalizedWavPath,
    "-frames:v", "48", "-r", "24",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-ar", "48000", "-ac", "2", "-shortest",
    "-metadata", `comment=${TEST_PLAN_STAMP}`,
    cleanMp4Path,
  ]);
  execFileSync("ffmpeg", [
    "-v", "error", "-y",
    "-f", "lavfi", "-i", "color=c=0x331122:s=1920x1080:r=30:d=2",
    "-i", normalizedWavPath,
    "-frames:v", "60", "-r", "30",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-ar", "48000", "-ac", "2", "-shortest",
    "-metadata", `comment=${TEST_PLAN_STAMP}`,
    fps30Mp4Path,
  ]);

  return { sourceWavPath, normalizedWavPath, lrcPath, finalMp4Path, cleanMp4Path, fps30Mp4Path };
}

function makeTimelineDoc(params: { srcSha: string; normSha: string; lrcSha: string; lrcCues: ReturnType<typeof parseLrcCues> }): MusicTimelineV1 {
  return {
    schema_version: "music_timeline.v1",
    generator: {
      tool: "avs.music_analyze",
      tool_version: "0.1.0",
      backend: "librosa",
      backend_version: "1.0.1",
      generated_at: "2026-12-29T13:50:42.164Z",
      config_fingerprint: "f".repeat(64),
      config: {
        analysis_sample_rate_hz: 48000,
        hop_length: 512,
        hop_ms: 11,
        frame_length: 2048,
        bpm_hint: null,
        deterministic_seed: 42,
      },
    },
    audio: {
      source_id: "fixture_2s",
      source_relpath: "inputs/song.wav",
      source_sha256: params.srcSha,
      normalized_relpath: "work/normalized_48k.wav",
      normalized_sha256: params.normSha,
      sample_rate_hz: 48000,
      channels: 2,
      total_samples: 96000,
      duration_ms: 2000,
      loudness: {
        integrated_lufs: -18.0,
        true_peak_dbtp: -2.0,
        lra_lu: 1.2,
        method: "ffmpeg_ebur128",
      },
    },
    timing: {
      fps: 24,
      total_frames: 48,
      bpm: 120,
      bpm_confidence: 0.95,
      first_beat_ms: 0,
      time_signature: { numerator: 4, denominator: 4 },
    },
    beats: [
      { index: 0, time_ms: 0, frame: 0, bar_index: 0, beat_in_bar: 1, is_downbeat: true, strength: 1.0, confidence: 0.95 },
      { index: 1, time_ms: 500, frame: 12, bar_index: 0, beat_in_bar: 2, is_downbeat: false, strength: 0.9, confidence: 0.95 },
      { index: 2, time_ms: 1000, frame: 24, bar_index: 0, beat_in_bar: 3, is_downbeat: false, strength: 0.95, confidence: 0.95 },
      { index: 3, time_ms: 1500, frame: 36, bar_index: 0, beat_in_bar: 4, is_downbeat: false, strength: 0.9, confidence: 0.95 },
    ],
    downbeats: [
      { bar_index: 0, beat_index: 0, time_ms: 0, frame: 0, confidence: 0.95 },
    ],
    energy_curve: {
      step_ms: 100,
      normalization: "percentile99_0_1",
      values: Array.from({ length: 20 }, (_, i) => i < 10 ? 0.35 : 0.85),
    },
    sections: [
      { id: "sec_001", label: "intro", start_ms: 0, end_ms: 1000, start_frame: 0, end_frame: 24, mean_energy: 0.35 },
      { id: "sec_002", label: "chorus", start_ms: 1000, end_ms: 2000, start_frame: 24, end_frame: 48, mean_energy: 0.9 },
    ],
    lyrics: {
      aligned_audio_sha256: params.normSha,
      source_format: "lrc",
      source_relpath: "inputs/song.lrc",
      source_sha256: params.lrcSha,
      language: "en",
      lines: params.lrcCues.map((c, idx) => ({
        index: c.index,
        id: `lyr_${String(idx + 1).padStart(3, "0")}`,
        start_ms: c.start_ms,
        end_ms: c.end_ms,
        start_frame: Math.round((c.start_ms * 24) / 1000),
        end_frame: Math.max(Math.round((c.start_ms * 24) / 1000) + 1, Math.round((c.end_ms * 24) / 1000)),
        text: c.text,
      })),
    },
  };
}

test("P1-7: relative path workspace root symlink bypasses and subpath symlinks are strictly rejected", async () => {
  const root = mkdtempSync(join(tmpdir(), "acp-avs-sym-"));
  const realWs = join(root, "real-ws");
  const subDir = join(root, "sub");
  const symWs = join(root, "sym-ws");
  const outsideFile = join(root, "secret.txt");
  mkdirSync(join(realWs, "work"), { recursive: true });
  mkdirSync(subDir, { recursive: true });
  writeFileSync(outsideFile, "secret", "utf8");
  symlinkSync(realWs, symWs);
  symlinkSync(outsideFile, join(realWs, "work/escape.json"));
  const symParent = join(root, "sym-parent");
  symlinkSync(subDir, symParent);

  const origCwd = process.cwd();
  try {
    process.chdir(root);
    // Relative symlink root: ./sym-ws
    assert.throws(() => assertSafeAvsWorkspaceRoot("./sym-ws"));
    assert.throws(() => resolveInsideAvsWorkspace("./sym-ws", "work/job.json"));
    // Traversal relative symlink root: sub/../sym-ws
    assert.throws(() => assertSafeAvsWorkspaceRoot("sub/../sym-ws"));
    assert.throws(() => resolveInsideAvsWorkspace("sub/../sym-ws", "work/job.json"));
    // Symlink ancestor collapsed before target: sym-parent/../real-ws
    assert.throws(() => assertSafeAvsWorkspaceRoot("sym-parent/../real-ws"));
    // Absolute symlink root
    assert.throws(() => assertSafeAvsWorkspaceRoot(symWs));
    // Subpath symlink inside real workspace
    assert.throws(() => resolveInsideAvsWorkspace(realWs, "work/escape.json"));
    // Relative real workspace (non-symlink) succeeds
    assert.ok(assertSafeAvsWorkspaceRoot("./real-ws").endsWith("real-ws"));
    // Relative symlink rejected at adapter entrypoints before spawning CLI
    const adapter = new AvsOfflineAdapter({ executor: async () => { throw new Error("should not run"); } });
    await assert.rejects(() => adapter.musicAnalyze({
      workspaceDir: "./sym-ws",
      audioRelpath: "inputs/song.wav",
      outRelpath: "work/timeline.json",
    }));
    await assert.rejects(() => adapter.hybridRender({
      workspaceDir: "sub/../sym-ws",
      jobRelpath: "work/job.json",
      receiptRelpath: "work/receipt.json",
    }));
    // Relative path with ../ escaping root via relative()
    const relFromSub = relative(subDir, symWs);
    process.chdir(subDir);
    assert.throws(() => assertSafeAvsWorkspaceRoot(relFromSub));
  } finally {
    process.chdir(origCwd);
    rmSync(root, { recursive: true, force: true });
  }
});

test("offline E2E: authoritative schemas, P1-3/P1-4 tamper checks, P1-5 cross-restart SQLite ledger persistence, replay, and wizard closure", async () => {
  const root = mkdtempSync(join(tmpdir(), "acp-avs-e2e-"));
  const workspace = join(root, "ws");
  const dataDir = join(root, "data");
  const dbFile = join(dataDir, "runtime.sqlite");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  let store = openVersionedStore(dbFile);
  let runtime = new RuntimeService(store, [], join(dataDir, "materials"), { mode: "mock", materialsV2Dir: join(dataDir, "materials-v2") });
  try {
    const project = runtime.createProject(CreateProjectInput.parse({ name: "avs-offline-e2e" }));
    const fx = generateFixtures(workspace);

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

    assert.throws(() => resolveInsideAvsWorkspace(workspace, "../escape.mp4"));
    assert.throws(() => resolveInsideAvsWorkspace(workspace, "https://example.invalid/song.mp4"));

    const lrcCues = parseLrcCues(lrcText, { duration_ms: 2000 });
    const recordedCalls: Array<{ args: string[]; pythonPath?: string | undefined }> = [];

    // ---- 1. music-analyze ----
    const adapterAnalyze = new AvsOfflineAdapter({
      pythonBin: "python-fixture",
      avsRepoRoot: "fixture-avs-repo",
      executor: async req => {
        recordedCalls.push({ args: req.args, pythonPath: req.env.PYTHONPATH });
        writeFileSync(join(workspace, "work/timeline.json"), JSON.stringify(makeTimelineDoc({ srcSha, normSha, lrcSha, lrcCues }), null, 2));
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

    // ---- 2. Build hybrid_render_job.v1 and validate against authoritative Draft 2020-12 Schema ----
    const job = buildHybridRenderJobFromTimeline({
      job_id: "job_e2e_ok",
      project_id: "acp_avs_e2e",
      idempotency_key: "acp_avs_e2e:job_e2e_ok:v1",
      timeline: analyzed.timeline,
      timeline_relpath: "work/timeline.json",
      timeline_sha256: analyzed.timeline_sha256,
      aspect_preset: "9:16",
      fps: 24,
      final_output_relpath: "outputs/final.mp4",
      clean_output_relpath: "outputs/clean.mp4",
    });
    assert.deepEqual(validateAgainstDraft202012(SCHEMA_JOB, job), []);
    const jobJsonText = JSON.stringify(job, null, 2);
    const jobSha = sha256Hex(jobJsonText);
    writeFileSync(join(workspace, "work/job.json"), jobJsonText);

    const makeReceipt = (exitCode: 0 | 1 | 2, jobObj = job, jobBytesSha = jobSha) => ({
      schema_version: "render_artifact_receipt.v1",
      job_id: jobObj.job_id,
      project_id: jobObj.project_id,
      idempotency_key: jobObj.idempotency_key,
      input_job_sha256: exitCode === 1 ? null : jobBytesSha,
      timeline_sha256: exitCode === 1 ? null : analyzed.timeline_sha256,
      render_mode: "code_motion",
      paid: false,
      status: exitCode === 0 ? "ok" : exitCode === 2 ? "needs_review" : "failed",
      exit_code: exitCode,
      started_at: "2026-12-29T13:50:42.000Z",
      finished_at: "2026-12-29T13:50:45.000Z",
      next_action: exitCode === 0 ? null : exitCode === 2 ? "rework_offbeat_shots" : "inspect_stderr",
      errors: exitCode === 0 ? [] : [{
        code: exitCode === 2 ? "beat_sync_exceeded" : "render_failed",
        severity: "blocker",
        message: exitCode === 2 ? "Cut at frame 24 is 120 ms from beat frame 24" : "simulated render failure",
        retryable: false,
        shot_id: exitCode === 2 ? "S02" : null,
      }],
      artifacts: exitCode === 1 ? [] : [
        {
          role: "final_mv",
          relpath: "outputs/final.mp4",
          size_bytes: finalBytes.byteLength,
          sha256: finalSha,
          plan_stamp: `avs-hybrid-v1:${"c".repeat(64)}`,
        },
        {
          role: "clean_mv",
          relpath: "outputs/clean.mp4",
          size_bytes: cleanBytes.byteLength,
          sha256: cleanSha,
          plan_stamp: `avs-hybrid-v1:${"c".repeat(64)}`,
        },
      ],
      media_probe: exitCode === 1 ? null : {
        frame_count: 48,
        fps_int: 24,
        avg_fps: 24.0,
        width: 1080,
        height: 1920,
        duration_ms: 2000,
        video_codec: "h264",
        audio_codec: "aac",
        audio_sample_rate_hz: 48000,
        audio_channels: 2,
        pix_fmt: "yuv420p",
        color_space: "bt709",
        color_primaries: null,
        color_transfer: null,
        integrated_lufs: -18.0,
        true_peak_dbtp: -2.0,
        pcm_sha256: "a".repeat(64),
      },
      qa: {
        verify_ok: exitCode === 0,
        beat_cut_sync: exitCode === 2
          ? {
              threshold_ms: 80,
              cuts_evaluated: 1,
              max_offset_ms: 120,
              mean_offset_ms: 120,
              p95_offset_ms: 120,
              pass: false,
              outliers: [{ shot_id: "S02", cut_frame: 27, nearest_beat_frame: 24, offset_ms: 120 }],
            }
          : {
              threshold_ms: 80,
              cuts_evaluated: 1,
              max_offset_ms: 16,
              mean_offset_ms: 16,
              p95_offset_ms: 16,
              pass: exitCode === 0,
              outliers: [],
            },
        anomalies: {
          black_frames: { detected: false, count: 0, max_consecutive: 0, ranges: [] },
          freeze_frames: { detected: false, count: 0, max_duration_ms: 0, shot_ids: [] },
          silence_gaps: { detected: false, count: 0, max_duration_ms: 0, ranges_ms: [] },
          flash_frames: { detected: false, count: 0, frames: [] },
        },
        lyric_safe_margin: {
          checked: true,
          mode: "overlay_layer",
          pass: true,
          min_horizontal_margin_ratio: 0.14,
          min_vertical_margin_ratio: 0.085,
          overflow_line_ids: [],
        },
        unchecked: ["creative_approval"],
        rework_shots: exitCode === 2 ? [{
          shot_id: "S02",
          severity: "blocker",
          reasons: ["beat_sync_exceeded"],
          frame_range: [27, 48],
          detail: "Cut at frame 27 is 120 ms from beat frame 24 (> 80 ms)",
        }] : [],
      },
      reproducibility: {
        avs_version: "0.1.0.dev0",
        template_catalog_version: "1.0.0",
        templates_used: [{ template_id: "atmos.horizon_mist", template_version: "1.0.0", shot_count: 1 }],
        input_digests: {
          job: jobBytesSha,
          audio: normSha,
          music_timeline: analyzed.timeline_sha256,
        },
        ffmpeg_version: "9.1",
        ffprobe_version: "9.1",
        python_version: "3.12.16",
        platform: "darwin-arm64",
        render_elapsed_ms: 1200,
        peak_temp_disk_mb: 1.5,
        temp_cache_cleaned: true,
      },
    });

    // ---- 3A. Exit 0 (ok) + zero-projection ingest + real mv-verify cross-check ----
    const okReceipt = makeReceipt(0);
    assert.deepEqual(validateAgainstDraft202012(SCHEMA_RECEIPT, okReceipt), []);
    const renderOk = await new AvsOfflineAdapter({
      executor: async req => {
        recordedCalls.push({ args: req.args, pythonPath: req.env.PYTHONPATH });
        writeFileSync(join(workspace, "work/receipt.json"), JSON.stringify(okReceipt, null, 2));
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    }).hybridRender({ workspaceDir: workspace, jobRelpath: "work/job.json", receiptRelpath: "work/receipt.json" });

    assert.equal(renderOk.status, "ok");
    assert.equal(renderOk.exit_code, 0);
    assert.equal(renderOk.job_sha256, jobSha);
    assert.equal(renderOk.audio_sha256, normSha);

    const ingested = await ingestAvsReceipt({
      runtime,
      projectId: project.project_id,
      workspaceDir: workspace,
      runTag: "e2e_ok",
      job,
      jobSha256: renderOk.job_sha256,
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

    const countRows = () => ({
      mats: Number((store.db.prepare("SELECT COUNT(*) n FROM materials_v2 WHERE project_id=?").get(project.project_id) as { n: number }).n),
      lins: Number((store.db.prepare("SELECT COUNT(*) n FROM material_lineages").get() as { n: number }).n),
      ledgers: Number((store.db.prepare("SELECT COUNT(*) n FROM mv_shot_ledgers WHERE project_id=?").get(project.project_id) as { n: number }).n),
    });
    assert.deepEqual(countRows(), { mats: 2, lins: 2, ledgers: 2 });

    // ---- 3B. P1-4 tamper checks (digest + all 6 ffprobe media_probe fields) — ZERO DB writes ----
    const tamperCases: Array<{ name: string; reason: string; mutate: (r: any) => void }> = [
      { name: "input_job_sha256 mismatch", reason: "JOB_SHA_MISMATCH", mutate: r => { r.input_job_sha256 = "0".repeat(64); } },
      { name: "timeline_sha256 mismatch", reason: "TIMELINE_SHA_MISMATCH", mutate: r => { r.timeline_sha256 = "0".repeat(64); } },
      { name: "input_digests.audio mismatch", reason: "AUDIO_SHA_MISMATCH", mutate: r => { r.reproducibility.input_digests.audio = "0".repeat(64); } },
      { name: "input_digests.audio missing", reason: "AUDIO_SHA_MISMATCH", mutate: r => { delete r.reproducibility.input_digests.audio; } },
      { name: "media_probe.width mismatch", reason: "MEDIA_PROBE_MISMATCH", mutate: r => { r.media_probe.width = 1920; } },
      { name: "media_probe.height mismatch", reason: "MEDIA_PROBE_MISMATCH", mutate: r => { r.media_probe.height = 1080; } },
      { name: "media_probe.fps_int mismatch", reason: "MEDIA_PROBE_MISMATCH", mutate: r => { r.media_probe.fps_int = 30; } },
      { name: "media_probe.frame_count mismatch", reason: "MEDIA_PROBE_MISMATCH", mutate: r => { r.media_probe.frame_count = 47; } },
      { name: "media_probe.audio_sample_rate_hz mismatch", reason: "MEDIA_PROBE_MISMATCH", mutate: r => { r.media_probe.audio_sample_rate_hz = 44100; } },
      { name: "media_probe.audio_channels mismatch", reason: "MEDIA_PROBE_MISMATCH", mutate: r => { r.media_probe.audio_channels = 1; } },
      { name: "media_probe.duration_ms mismatch", reason: "MEDIA_PROBE_MISMATCH", mutate: r => { r.media_probe.duration_ms = 999; } },
      { name: "media_probe.video_codec mismatch", reason: "MEDIA_PROBE_MISMATCH", mutate: r => { r.media_probe.video_codec = "hevc"; } },
      { name: "media_probe.audio_codec mismatch", reason: "MEDIA_PROBE_MISMATCH", mutate: r => { r.media_probe.audio_codec = "opus"; } },
      { name: "media_probe.pix_fmt mismatch", reason: "MEDIA_PROBE_MISMATCH", mutate: r => { r.media_probe.pix_fmt = "yuv444p"; } },
      { name: "media_probe.avg_fps mismatch", reason: "MEDIA_PROBE_MISMATCH", mutate: r => { r.media_probe.avg_fps = 30; } },
    ];
    for (const tc of tamperCases) {
      const tampered = structuredClone(okReceipt) as any;
      tc.mutate(tampered);
      await assert.rejects(
        () => ingestAvsReceipt({
          runtime,
          projectId: project.project_id,
          workspaceDir: workspace,
          runTag: "e2e_tamper_probe",
          job,
          jobSha256: renderOk.job_sha256,
          timeline: analyzed.timeline,
          timelineSha256: analyzed.timeline_sha256,
          receiptRaw: tampered,
          cliExitCode: 0,
          verifyMedia: true,
        }),
        (err: unknown) => err instanceof AvsReceiptIngestError && err.reason === tc.reason,
        `expected ${tc.reason} for ${tc.name}`,
      );
      assert.deepEqual(countRows(), { mats: 2, lins: 2, ledgers: 2 }, `DB must be untouched after ${tc.name}`);
    }

    // Adapter-level P1-4 digest check rejects bad input_job_sha256 before returning
    await assert.rejects(() => new AvsOfflineAdapter({
      executor: async () => {
        const bad = structuredClone(okReceipt);
        bad.input_job_sha256 = "9".repeat(64);
        writeFileSync(join(workspace, "work/receipt_bad_sha.json"), JSON.stringify(bad));
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    }).hybridRender({ workspaceDir: workspace, jobRelpath: "work/job.json", receiptRelpath: "work/receipt_bad_sha.json" }));

    // ---- 3C. P1-3 contradiction rejected inside ingestAvsReceipt with ZERO DB writes ----
    const okBadBlocker = structuredClone(okReceipt) as any;
    okBadBlocker.errors = [{ code: "hidden_blocker", severity: "blocker", message: "boom", retryable: false }];
    await assert.rejects(
      () => ingestAvsReceipt({
        runtime,
        projectId: project.project_id,
        workspaceDir: workspace,
        runTag: "e2e_contradiction",
        job,
        jobSha256: renderOk.job_sha256,
        timeline: analyzed.timeline,
        timelineSha256: analyzed.timeline_sha256,
        receiptRaw: okBadBlocker,
        cliExitCode: 0,
      }),
      (err: unknown) => err instanceof AvsReceiptIngestError && err.reason === "RECEIPT_INVALID",
    );
    assert.deepEqual(countRows(), { mats: 2, lins: 2, ledgers: 2 });

    // ---- 3D. Exit 2 (needs_review) + P1-5 REAL SQLite close & reopen persistence test ----
    const jobReview = { ...job, job_id: "job_e2e_review", idempotency_key: "acp_avs_e2e:job_e2e_review:v1" };
    const jobReviewText = JSON.stringify(jobReview, null, 2);
    const jobReviewSha = sha256Hex(jobReviewText);
    writeFileSync(join(workspace, "work/job_review.json"), jobReviewText);
    const reviewReceipt = makeReceipt(2, jobReview, jobReviewSha);
    assert.deepEqual(validateAgainstDraft202012(SCHEMA_RECEIPT, reviewReceipt), []);

    const renderReview = await new AvsOfflineAdapter({
      executor: async () => {
        writeFileSync(join(workspace, "work/receipt_review.json"), JSON.stringify(reviewReceipt, null, 2));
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
      jobRelpath: "work/job_review.json",
      timeline: analyzed.timeline,
      timelineSha256: analyzed.timeline_sha256,
      receiptRaw: renderReview.receipt_raw,
      cliExitCode: 2,
      verifyMedia: true,
    });
    assert.equal(reviewIngest.needs_review, true);
    assert.equal(reviewIngest.rework_shots.length, 1);
    assert.equal(reviewIngest.rework_shots[0]!.shot_id, "S02");

    // Close DatabaseSync and reopen the EXACT same SQLite file to verify P1-5 durability.
    store.close();
    store = openVersionedStore(dbFile);
    runtime = new RuntimeService(store, [], join(dataDir, "materials"), { mode: "mock", materialsV2Dir: join(dataDir, "materials-v2") });

    const persistedReview = loadAvsShotLedgers(store, project.project_id, "e2e_review");
    assert.equal(persistedReview.length, 2);
    const persistedS02 = persistedReview.find(item => item.shot_id === "S02")!;
    assert.equal(persistedS02.state, "rework_needed");
    assert.equal(persistedS02.latest_idempotency_key, jobReview.idempotency_key);
    assert.equal(persistedS02.ledger.state, "rework_needed");
    assert.equal(persistedS02.ledger.selected, null);
    assert.equal(persistedS02.ledger.versions[0]!.syncnet, "not_applicable");
    assert.equal(persistedS02.ledger.versions[0]!.review.verdict, "review");
    assert.deepEqual(persistedS02.rework_shots, [{
      shot_id: "S02",
      severity: "blocker",
      reasons: ["beat_sync_exceeded"],
      frame_range: [27, 48],
      detail: "Cut at frame 27 is 120 ms from beat frame 24 (> 80 ms)",
    }]);

    // Replay idempotency AFTER restart (without passing input.ledgers)
    const replayedAfterRestart = await ingestAvsReceipt({
      runtime,
      projectId: project.project_id,
      workspaceDir: workspace,
      runTag: "e2e_review",
      job: jobReview,
      jobSha256: jobReviewSha,
      timeline: analyzed.timeline,
      timelineSha256: analyzed.timeline_sha256,
      receiptRaw: renderReview.receipt_raw,
      cliExitCode: 2,
      verifyMedia: true,
    });
    assert.equal(replayedAfterRestart.replayed, true);
    assert.equal(replayedAfterRestart.ledgers.find(l => l.shot_id === "S02")!.attempts.length, 1);

    // ---- 3E. Exit 1 (failed) writes zero rows ----
    const beforeFail = countRows();
    const jobFailed = { ...job, job_id: "job_e2e_fail", idempotency_key: "acp_avs_e2e:job_e2e_fail:v1" };
    const failIngest = await ingestAvsReceipt({
      runtime,
      projectId: project.project_id,
      workspaceDir: workspace,
      runTag: "e2e_fail",
      job: jobFailed,
      timeline: analyzed.timeline,
      timelineSha256: analyzed.timeline_sha256,
      receiptRaw: makeReceipt(1, jobFailed, sha256Hex(JSON.stringify(jobFailed))),
      cliExitCode: 1,
    });
    assert.equal(failIngest.status, "failed");
    assert.equal(failIngest.exit_code, 1);
    assert.equal(failIngest.registered_materials.length, 0);
    assert.deepEqual(countRows(), beforeFail);

    // ---- 3F. Artifact bytes tampered on disk -> rejected with ZERO DB writes ----
    const jobTamper = { ...job, job_id: "job_e2e_tamper", idempotency_key: "acp_avs_e2e:job_e2e_tamper:v1" };
    const jobTamperSha = sha256Hex(JSON.stringify(jobTamper));
    const tamperedReceipt = makeReceipt(0, jobTamper, jobTamperSha);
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
        jobSha256: jobTamperSha,
        timeline: analyzed.timeline,
        timelineSha256: analyzed.timeline_sha256,
        receiptRaw: tamperedReceipt,
        cliExitCode: 0,
      }),
      (error: unknown) => error instanceof AvsReceiptIngestError && error.reason === "ARTIFACT_HASH_MISMATCH",
    );
    assert.deepEqual(countRows(), beforeFail);

    // ---- 4. MvPipelineService + wizard model closure ----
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
        start_frame: s.timing.mode === "frames" ? s.timing.start_frame : 0,
        end_frame: s.timing.mode === "frames" ? s.timing.end_frame : 24,
        deliver_frames: s.timing.mode === "frames" ? s.timing.end_frame - s.timing.start_frame : 24,
        sampling_frames: s.timing.mode === "frames" ? s.timing.end_frame - s.timing.start_frame : 24,
        lyrics: [],
        goal_text: `Template ${s.kind === "template" ? s.template_id : ""}`,
        has_person: false,
        route: "avs_code_motion" as const,
        ...(s.kind === "template" ? { template_id: s.template_id, template_params: s.params, seed: s.params.seed } : {}),
      })),
      lip_sync: { shots: 2, lip_sync_shots: 0, share: 0, warnings: [], shot_warnings: [] },
      qa_summary: renderReview.receipt!.qa,
    };

    const sb = mvService.putStoryboard(songRow.song_id, "9x16", storyboardInput);
    assert.equal(sb.render_mode, "code_motion");
    assert.equal(sb.execution_backend, "avs_local");
    assert.equal(sb.lip_sync_mode, "ambient");
    assert.equal(sb.external_source, true);
    assert.equal(sb.estimate.total.expected_coins, 0);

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
    assert.ok(badDraftModel.save_blockers.length > 0);

    const nextParams = { palette: ["#141A33", "#3D5AFE"], seed: 2026, grain: 0.0, motion_intensity: 0.95 };
    const goodEditBody = buildEditsInput({
      storyboard: sb,
      edits: null,
      draft: {},
      draft_templates: { S02: { template_id: AVS_TEMPLATE_IDS[6], seed: 2026, template_params_text: JSON.stringify(nextParams) } },
    });
    const savedEdits = mvService.putStoryboardEdits(songRow.song_id, "9x16", goodEditBody);
    assert.equal(savedEdits.status, "pending");

    assert.throws(() => mvService.putStoryboard(songRow.song_id, "9x16", { ...storyboardInput, plan_digest: "b".repeat(64), plan_version: 2 }));
    const sb2 = mvService.putStoryboard(songRow.song_id, "9x16", {
      ...storyboardInput,
      plan_digest: "c".repeat(64),
      plan_version: 2,
      shots: storyboardInput.shots.map(s => s.id === "S02" ? { ...s, template_id: AVS_TEMPLATE_IDS[6], seed: 2026, template_params: nextParams } : s),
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
    assert.equal(registeredSample.qa?.rework_shots[0]?.shot_id, "S02");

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

test("adversarial ingest closure: output_spec binding, embedded plan_stamp, P1-3 QA invariants, 11-field media_probe, and image magic MIME reject with zero DB writes", async () => {
  const root = mkdtempSync(join(tmpdir(), "acp-avs-adv-"));
  const workspace = join(root, "ws");
  const dataDir = join(root, "data");
  const dbFile = join(dataDir, "runtime.sqlite");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  const store = openVersionedStore(dbFile);
  const runtime = new RuntimeService(store, [], join(dataDir, "materials"), { mode: "mock", materialsV2Dir: join(dataDir, "materials-v2") });
  try {
    const project = runtime.createProject(CreateProjectInput.parse({ name: "avs-adversarial" }));
    const fx = generateFixtures(workspace);

    const remuxWithComment = (src: string, outRel: string, comment: string | null) => {
      const outPath = join(workspace, outRel);
      execFileSync("ffmpeg", [
        "-v", "error", "-y", "-i", src,
        "-map", "0", "-c", "copy",
        "-map_metadata", "-1",
        ...(comment !== null ? ["-metadata", `comment=${comment}`] : []),
        outPath,
      ]);
      const bytes = readFileSync(outPath);
      return { relpath: outRel, path: outPath, bytes, size: bytes.byteLength, sha: sha256Hex(bytes) };
    };

    const finalNoComment = remuxWithComment(fx.finalMp4Path, "outputs/final_no_comment.mp4", null);
    const finalWrongComment = remuxWithComment(fx.finalMp4Path, "outputs/final_wrong_comment.mp4", OTHER_PLAN_STAMP);
    const cleanWrongComment = remuxWithComment(fx.cleanMp4Path, "outputs/clean_wrong_comment.mp4", OTHER_PLAN_STAMP);
    const clipWrongComment = remuxWithComment(fx.finalMp4Path, "outputs/clip_wrong_comment.mp4", OTHER_PLAN_STAMP);

    const sheetPngPath = join(workspace, "outputs/sheet.png");
    const thumbJpgPath = join(workspace, "outputs/thumb.jpg");
    execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=0x114477:s=64x36", "-frames:v", "1", sheetPngPath]);
    execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=0x772211:s=64x36", "-frames:v", "1", thumbJpgPath]);
    const sheetPngBytes = readFileSync(sheetPngPath);
    const thumbJpgBytes = readFileSync(thumbJpgPath);
    // Minimal RIFF....WEBP header bytes for WebP magic/extension positive check (synthetic header, not decoded here).
    const webpBytes = Buffer.concat([
      Buffer.from("RIFF", "ascii"),
      Buffer.from([0x18, 0x00, 0x00, 0x00]),
      Buffer.from("WEBP", "ascii"),
      Buffer.from("VP8 ", "ascii"),
      Buffer.from([0x0c, 0x00, 0x00, 0x00]),
      Buffer.alloc(12, 0),
    ]);
    const fakePngPath = join(workspace, "outputs/fake_png.png");
    const corruptPngPath = join(workspace, "outputs/corrupt.png");
    const corruptJpgPath = join(workspace, "outputs/corrupt.jpg");
    const wrongExtTxtPath = join(workspace, "outputs/wrong_ext.txt");
    const wrongExtWebpPath = join(workspace, "outputs/wrong_ext.webp");
    const realWebpPath = join(workspace, "outputs/real_sheet.webp");
    writeFileSync(fakePngPath, thumbJpgBytes);
    writeFileSync(corruptPngPath, Buffer.from("NOT_AN_IMAGE_PAYLOAD_123456"));
    writeFileSync(corruptJpgPath, Buffer.from([0x00, 0x11, 0x22, 0x33, 0x44, 0x55]));
    writeFileSync(wrongExtTxtPath, sheetPngBytes);
    writeFileSync(wrongExtWebpPath, sheetPngBytes);
    writeFileSync(realWebpPath, webpBytes);

    const fileEntry = (role: string, relpath: string, bytes: Buffer, extra: Record<string, unknown> = {}) => ({
      role,
      relpath,
      size_bytes: bytes.byteLength,
      sha256: sha256Hex(bytes),
      ...extra,
    });

    // Verify mv-verify.ts probeMedia extracts all 6 extended fields accurately
    const probedFinal = await probeMedia(fx.finalMp4Path, { countFrames: true });
    assert.equal(probedFinal.video_codec, "h264");
    assert.equal(probedFinal.audio_codec, "aac");
    assert.equal(probedFinal.pix_fmt, "yuv420p");
    assert.ok(probedFinal.avg_fps !== null && Math.abs(probedFinal.avg_fps - 24) < 0.001);
    assert.ok(Math.abs(probedFinal.duration_ms - 2000) <= 50, `unexpected duration_ms=${probedFinal.duration_ms}`);
    assert.equal(probedFinal.format_comment, TEST_PLAN_STAMP);
    assert.equal((await probeMedia(finalNoComment.path)).format_comment, null);
    assert.equal((await probeMedia(finalWrongComment.path)).format_comment, OTHER_PLAN_STAMP);

    const srcBytes = readFileSync(fx.sourceWavPath);
    const normBytes = readFileSync(fx.normalizedWavPath);
    const lrcText = readFileSync(fx.lrcPath, "utf8");
    const finalBytes = readFileSync(fx.finalMp4Path);
    const cleanBytes = readFileSync(fx.cleanMp4Path);
    const srcSha = sha256Hex(srcBytes);
    const normSha = sha256Hex(normBytes);
    const lrcSha = sha256Hex(lrcText);
    const lrcCues = parseLrcCues(lrcText, { duration_ms: 2000 });
    const timeline = makeTimelineDoc({ srcSha, normSha, lrcSha, lrcCues });
    const timelineText = JSON.stringify(timeline, null, 2);
    const timelineSha = sha256Hex(timelineText);
    writeFileSync(join(workspace, "work/timeline.json"), timelineText);

    const baseJob = buildHybridRenderJobFromTimeline({
      job_id: "job_adv_base",
      project_id: "acp_avs_adv",
      idempotency_key: "acp_avs_adv:job_adv_base:v1",
      timeline,
      timeline_relpath: "work/timeline.json",
      timeline_sha256: timelineSha,
      aspect_preset: "9:16",
      fps: 24,
      final_output_relpath: "outputs/final.mp4",
      clean_output_relpath: "outputs/clean.mp4",
    });
    const fullJob = {
      ...baseJob,
      output_spec: {
        ...baseJob.output_spec,
        preview_sheet_relpath: "outputs/sheet.png",
      },
    };
    const fullJobText = JSON.stringify(fullJob, null, 2);
    const fullJobSha = sha256Hex(fullJobText);
    writeFileSync(join(workspace, "work/full_job.json"), fullJobText);

    const noCleanNoSheetJob = {
      ...baseJob,
      job_id: "job_adv_minimal",
      idempotency_key: "acp_avs_adv:job_adv_minimal:v1",
      output_spec: {
        ...baseJob.output_spec,
        clean_output_relpath: null,
        preview_sheet_relpath: null,
      },
    };
    const noCleanNoSheetText = JSON.stringify(noCleanNoSheetJob, null, 2);
    const noCleanNoSheetSha = sha256Hex(noCleanNoSheetText);
    writeFileSync(join(workspace, "work/minimal_job.json"), noCleanNoSheetText);

    const makeOkReceipt = (jobObj: typeof fullJob | typeof noCleanNoSheetJob, jobSha: string, artifacts: any[]) => ({
      schema_version: "render_artifact_receipt.v1",
      job_id: jobObj.job_id,
      project_id: jobObj.project_id,
      idempotency_key: jobObj.idempotency_key,
      input_job_sha256: jobSha,
      timeline_sha256: timelineSha,
      render_mode: "code_motion",
      paid: false,
      status: "ok",
      exit_code: 0,
      started_at: "2026-12-29T13:50:42.000Z",
      finished_at: "2026-12-29T13:50:45.000Z",
      next_action: null,
      errors: [],
      artifacts,
      media_probe: {
        frame_count: 48,
        fps_int: 24,
        avg_fps: 24.0,
        width: 1080,
        height: 1920,
        duration_ms: probedFinal.duration_ms,
        video_codec: "h264",
        audio_codec: "aac",
        audio_sample_rate_hz: 48000,
        audio_channels: 2,
        pix_fmt: "yuv420p",
        color_space: "bt709",
        color_primaries: null,
        color_transfer: null,
        integrated_lufs: -18.0,
        true_peak_dbtp: -2.0,
        pcm_sha256: "a".repeat(64),
      },
      qa: {
        verify_ok: true,
        beat_cut_sync: {
          threshold_ms: 80,
          cuts_evaluated: 1,
          max_offset_ms: 16,
          mean_offset_ms: 16,
          p95_offset_ms: 16,
          pass: true,
          outliers: [],
        },
        anomalies: {
          black_frames: { detected: false, count: 0, max_consecutive: 0, ranges: [] },
          freeze_frames: { detected: false, count: 0, max_duration_ms: 0, shot_ids: [] },
          silence_gaps: { detected: false, count: 0, max_duration_ms: 0, ranges_ms: [] },
          flash_frames: { detected: false, count: 0, frames: [] },
        },
        lyric_safe_margin: {
          checked: true,
          mode: "overlay_layer",
          pass: true,
          min_horizontal_margin_ratio: 0.14,
          min_vertical_margin_ratio: 0.085,
          overflow_line_ids: [],
        },
        unchecked: ["creative_approval"],
        rework_shots: [],
      },
      reproducibility: {
        avs_version: "0.1.0.dev0",
        template_catalog_version: "1.0.0",
        templates_used: [{ template_id: "atmos.horizon_mist", template_version: "1.0.0", shot_count: 1 }],
        input_digests: { job: jobSha, audio: normSha, music_timeline: timelineSha },
        ffmpeg_version: "9.1",
        ffprobe_version: "9.1",
        python_version: "3.12.16",
        platform: "darwin-arm64",
        render_elapsed_ms: 1200,
        peak_temp_disk_mb: 1.5,
        temp_cache_cleaned: true,
      },
    });

    const fullArtifacts = [
      fileEntry("final_mv", "outputs/final.mp4", finalBytes, { plan_stamp: TEST_PLAN_STAMP }),
      fileEntry("clean_mv", "outputs/clean.mp4", cleanBytes, { plan_stamp: TEST_PLAN_STAMP }),
      fileEntry("contact_sheet", "outputs/sheet.png", sheetPngBytes),
      fileEntry("preview_thumbnail", "outputs/thumb.jpg", thumbJpgBytes),
    ];

    const countRows = () => ({
      mats: Number((store.db.prepare("SELECT COUNT(*) n FROM materials_v2 WHERE project_id=?").get(project.project_id) as { n: number }).n),
      lins: Number((store.db.prepare("SELECT COUNT(*) n FROM material_lineages").get() as { n: number }).n),
      ledgers: Number((store.db.prepare("SELECT COUNT(*) n FROM mv_shot_ledgers WHERE project_id=?").get(project.project_id) as { n: number }).n),
    });
    assert.deepEqual(countRows(), { mats: 0, lins: 0, ledgers: 0 });

    const advCases: Array<{
      name: string;
      reason: string;
      jobRelpath?: string;
      job?: typeof fullJob;
      jobSha256?: string;
      receipt: any;
    }> = [
      // 1. output_spec role/count/path binding
      {
        name: "missing clean_mv when output_spec.clean_output_relpath is configured",
        reason: "ARTIFACT_SPEC_MISMATCH",
        jobRelpath: "work/full_job.json",
        receipt: makeOkReceipt(fullJob, fullJobSha, fullArtifacts.filter(a => a.role !== "clean_mv")),
      },
      {
        name: "duplicate final_mv entries",
        reason: "ARTIFACT_SPEC_MISMATCH",
        jobRelpath: "work/full_job.json",
        receipt: makeOkReceipt(fullJob, fullJobSha, [
          ...fullArtifacts,
          fileEntry("final_mv", "outputs/final.mp4", finalBytes, { plan_stamp: TEST_PLAN_STAMP }),
        ]),
      },
      {
        name: "duplicate clean_mv entries",
        reason: "ARTIFACT_SPEC_MISMATCH",
        jobRelpath: "work/full_job.json",
        receipt: makeOkReceipt(fullJob, fullJobSha, [
          ...fullArtifacts,
          fileEntry("clean_mv", "outputs/clean.mp4", cleanBytes, { plan_stamp: TEST_PLAN_STAMP }),
        ]),
      },
      {
        name: "duplicate contact_sheet entries",
        reason: "ARTIFACT_SPEC_MISMATCH",
        jobRelpath: "work/full_job.json",
        receipt: makeOkReceipt(fullJob, fullJobSha, [
          ...fullArtifacts,
          fileEntry("contact_sheet", "outputs/sheet.png", sheetPngBytes),
        ]),
      },
      {
        name: "final_mv relpath does not match output_spec.output_relpath",
        reason: "ARTIFACT_SPEC_MISMATCH",
        jobRelpath: "work/full_job.json",
        receipt: makeOkReceipt(fullJob, fullJobSha, [
          fileEntry("final_mv", "outputs/clean.mp4", cleanBytes, { plan_stamp: TEST_PLAN_STAMP }),
          ...fullArtifacts.slice(1),
        ]),
      },
      {
        name: "clean_mv relpath does not match output_spec.clean_output_relpath",
        reason: "ARTIFACT_SPEC_MISMATCH",
        jobRelpath: "work/full_job.json",
        receipt: makeOkReceipt(fullJob, fullJobSha, [
          fullArtifacts[0],
          fileEntry("clean_mv", "outputs/final.mp4", finalBytes, { plan_stamp: TEST_PLAN_STAMP }),
          ...fullArtifacts.slice(2),
        ]),
      },
      {
        name: "missing contact_sheet when output_spec.preview_sheet_relpath is configured",
        reason: "ARTIFACT_SPEC_MISMATCH",
        jobRelpath: "work/full_job.json",
        receipt: makeOkReceipt(fullJob, fullJobSha, fullArtifacts.filter(a => a.role !== "contact_sheet")),
      },
      {
        name: "contact_sheet relpath does not match output_spec.preview_sheet_relpath",
        reason: "ARTIFACT_SPEC_MISMATCH",
        jobRelpath: "work/full_job.json",
        receipt: makeOkReceipt(fullJob, fullJobSha, [
          fullArtifacts[0],
          fullArtifacts[1],
          fileEntry("contact_sheet", "outputs/thumb.jpg", thumbJpgBytes),
          fullArtifacts[3],
        ]),
      },
      {
        name: "unexpected clean_mv when output_spec.clean_output_relpath is null",
        reason: "ARTIFACT_SPEC_MISMATCH",
        jobRelpath: "work/minimal_job.json",
        receipt: makeOkReceipt(noCleanNoSheetJob, noCleanNoSheetSha, [
          fileEntry("final_mv", "outputs/final.mp4", finalBytes, { plan_stamp: TEST_PLAN_STAMP }),
          fileEntry("clean_mv", "outputs/clean.mp4", cleanBytes, { plan_stamp: TEST_PLAN_STAMP }),
        ]),
      },
      {
        name: "unexpected contact_sheet when output_spec.preview_sheet_relpath is null",
        reason: "ARTIFACT_SPEC_MISMATCH",
        jobRelpath: "work/minimal_job.json",
        receipt: makeOkReceipt(noCleanNoSheetJob, noCleanNoSheetSha, [
          fileEntry("final_mv", "outputs/final.mp4", finalBytes, { plan_stamp: TEST_PLAN_STAMP }),
          fileEntry("contact_sheet", "outputs/sheet.png", sheetPngBytes),
        ]),
      },
      {
        name: "supplied job object conflicts with disk jobRelpath",
        reason: "JOB_MISMATCH",
        jobRelpath: "work/full_job.json",
        job: { ...fullJob, job_id: "job_spoofed" },
        receipt: makeOkReceipt(fullJob, fullJobSha, fullArtifacts),
      },
      {
        name: "neither job nor jobRelpath supplied",
        reason: "JOB_MISMATCH",
        receipt: makeOkReceipt(fullJob, fullJobSha, fullArtifacts),
      },

      // 2. MP4 embedded format.tags.comment plan_stamp verification
      {
        name: "final_mv missing format.tags.comment",
        reason: "PLAN_STAMP_MISMATCH",
        job: { ...fullJob, output_spec: { ...fullJob.output_spec, output_relpath: finalNoComment.relpath } },
        jobSha256: fullJobSha,
        receipt: makeOkReceipt(fullJob, fullJobSha, [
          fileEntry("final_mv", finalNoComment.relpath, finalNoComment.bytes, { plan_stamp: TEST_PLAN_STAMP }),
          ...fullArtifacts.slice(1),
        ]),
      },
      {
        name: "final_mv format.tags.comment mismatched plan_stamp (impostor offbeat film)",
        reason: "PLAN_STAMP_MISMATCH",
        job: { ...fullJob, output_spec: { ...fullJob.output_spec, output_relpath: finalWrongComment.relpath } },
        jobSha256: fullJobSha,
        receipt: makeOkReceipt(fullJob, fullJobSha, [
          fileEntry("final_mv", finalWrongComment.relpath, finalWrongComment.bytes, { plan_stamp: TEST_PLAN_STAMP }),
          ...fullArtifacts.slice(1),
        ]),
      },
      {
        name: "final_mv receipt missing plan_stamp",
        reason: "PLAN_STAMP_MISMATCH",
        jobRelpath: "work/full_job.json",
        receipt: makeOkReceipt(fullJob, fullJobSha, [
          fileEntry("final_mv", "outputs/final.mp4", finalBytes),
          ...fullArtifacts.slice(1),
        ]),
      },
      {
        name: "clean_mv format.tags.comment mismatched plan_stamp",
        reason: "PLAN_STAMP_MISMATCH",
        job: { ...fullJob, output_spec: { ...fullJob.output_spec, clean_output_relpath: cleanWrongComment.relpath } },
        jobSha256: fullJobSha,
        receipt: makeOkReceipt(fullJob, fullJobSha, [
          fullArtifacts[0],
          fileEntry("clean_mv", cleanWrongComment.relpath, cleanWrongComment.bytes, { plan_stamp: TEST_PLAN_STAMP }),
          ...fullArtifacts.slice(2),
        ]),
      },
      {
        name: "shot_clip carrying plan_stamp with mismatched MP4 comment",
        reason: "PLAN_STAMP_MISMATCH",
        jobRelpath: "work/full_job.json",
        receipt: makeOkReceipt(fullJob, fullJobSha, [
          ...fullArtifacts,
          fileEntry("shot_clip", clipWrongComment.relpath, clipWrongComment.bytes, { shot_id: "S01", plan_stamp: TEST_PLAN_STAMP }),
        ]),
      },

      // 3. P1-3 status=ok QA self-consistency invariants
      ...([
        ["qa.beat_cut_sync.outliers non-empty", (r: any) => {
          r.qa.beat_cut_sync.outliers = [{ shot_id: "S02", cut_frame: 27, nearest_beat_frame: 24, offset_ms: 120 }];
        }],
        ["qa.beat_cut_sync.max_offset_ms > threshold_ms", (r: any) => {
          r.qa.beat_cut_sync.max_offset_ms = 81;
        }],
        ["qa.beat_cut_sync.max_offset_ms null when cuts_evaluated > 0", (r: any) => {
          r.qa.beat_cut_sync.max_offset_ms = null;
        }],
        ["qa.lyric_safe_margin.pass false when checked=true", (r: any) => {
          r.qa.lyric_safe_margin.pass = false;
        }],
        ["qa.lyric_safe_margin.overflow_line_ids non-empty", (r: any) => {
          r.qa.lyric_safe_margin.overflow_line_ids = ["lyr_001"];
        }],
        ["qa.anomalies.black_frames.detected true", (r: any) => {
          r.qa.anomalies.black_frames = { detected: true, count: 1, max_consecutive: 1, ranges: [[0, 1]] };
        }],
        ["qa.anomalies.freeze_frames.detected true", (r: any) => {
          r.qa.anomalies.freeze_frames = { detected: true, count: 1, max_duration_ms: 500, shot_ids: ["S01"] };
        }],
        ["qa.anomalies.silence_gaps.detected true", (r: any) => {
          r.qa.anomalies.silence_gaps = { detected: true, count: 1, max_duration_ms: 500, ranges_ms: [[0, 500]] };
        }],
        ["qa.anomalies.flash_frames.detected true", (r: any) => {
          r.qa.anomalies.flash_frames = { detected: true, count: 1, frames: [12] };
        }],
        ["qa.anomalies.black_frames exceeds job.qa_policy despite detected=false", (r: any) => {
          r.qa.anomalies.black_frames = { detected: false, count: 99, max_consecutive: fullJob.qa_policy.max_consecutive_black_frames + 1, ranges: [[0, 13]] };
        }],
        ["qa.anomalies.freeze_frames exceeds job.qa_policy despite detected=false", (r: any) => {
          r.qa.anomalies.freeze_frames = { detected: false, count: 1, max_duration_ms: fullJob.qa_policy.max_freeze_ms + 1, shot_ids: ["S01"] };
        }],
        ["qa.anomalies.silence_gaps exceeds job.qa_policy despite detected=false", (r: any) => {
          r.qa.anomalies.silence_gaps = { detected: false, count: 1, max_duration_ms: fullJob.qa_policy.max_silence_ms + 1, ranges_ms: [[0, fullJob.qa_policy.max_silence_ms + 1]] };
        }],
      ] as Array<[string, (r: any) => void]>).map(([label, mutate]) => {
        const receipt = makeOkReceipt(fullJob, fullJobSha, fullArtifacts);
        mutate(receipt);
        return { name: label, reason: "RECEIPT_INVALID", jobRelpath: "work/full_job.json", receipt };
      }),

      // 4. P1-4 media_probe 5 new tampered fields + boundary tolerance rejections
      ...([
        ["media_probe.duration_ms=999", (r: any) => { r.media_probe.duration_ms = 999; }],
        ["media_probe.duration_ms beyond +50ms tolerance", (r: any) => { r.media_probe.duration_ms = probedFinal.duration_ms + 51; }],
        ["media_probe.video_codec=hevc", (r: any) => { r.media_probe.video_codec = "hevc"; }],
        ["media_probe.audio_codec=opus", (r: any) => { r.media_probe.audio_codec = "opus"; }],
        ["media_probe.audio_codec=null", (r: any) => { r.media_probe.audio_codec = null; }],
        ["media_probe.pix_fmt=yuv444p", (r: any) => { r.media_probe.pix_fmt = "yuv444p"; }],
        ["media_probe.avg_fps=30", (r: any) => { r.media_probe.avg_fps = 30; }],
        ["media_probe.avg_fps beyond +0.05 tolerance", (r: any) => { r.media_probe.avg_fps = 24.06; }],
      ] as Array<[string, (r: any) => void]>).map(([label, mutate]) => {
        const receipt = makeOkReceipt(fullJob, fullJobSha, fullArtifacts);
        mutate(receipt);
        return { name: label, reason: "MEDIA_PROBE_MISMATCH", jobRelpath: "work/full_job.json", receipt };
      }),

      // 5. Image magic bytes & MIME consistency checks
      {
        name: "preview_thumbnail JPEG bytes disguised as .png",
        reason: "MEDIA_MIME_MISMATCH",
        jobRelpath: "work/full_job.json",
        receipt: makeOkReceipt(fullJob, fullJobSha, [
          ...fullArtifacts.slice(0, 3),
          fileEntry("preview_thumbnail", "outputs/fake_png.png", thumbJpgBytes),
        ]),
      },
      {
        name: "contact_sheet JPEG bytes disguised as .png",
        reason: "MEDIA_MIME_MISMATCH",
        job: { ...fullJob, output_spec: { ...fullJob.output_spec, preview_sheet_relpath: "outputs/fake_png.png" } },
        jobSha256: fullJobSha,
        receipt: makeOkReceipt(fullJob, fullJobSha, [
          fullArtifacts[0],
          fullArtifacts[1],
          fileEntry("contact_sheet", "outputs/fake_png.png", thumbJpgBytes),
          fullArtifacts[3],
        ]),
      },
      {
        name: "preview_thumbnail corrupt bytes as .png",
        reason: "MEDIA_MIME_MISMATCH",
        jobRelpath: "work/full_job.json",
        receipt: makeOkReceipt(fullJob, fullJobSha, [
          ...fullArtifacts.slice(0, 3),
          fileEntry("preview_thumbnail", "outputs/corrupt.png", Buffer.from("NOT_AN_IMAGE_PAYLOAD_123456")),
        ]),
      },
      {
        name: "contact_sheet corrupt bytes as .jpg",
        reason: "MEDIA_MIME_MISMATCH",
        job: { ...fullJob, output_spec: { ...fullJob.output_spec, preview_sheet_relpath: "outputs/corrupt.jpg" } },
        jobSha256: fullJobSha,
        receipt: makeOkReceipt(fullJob, fullJobSha, [
          fullArtifacts[0],
          fullArtifacts[1],
          fileEntry("contact_sheet", "outputs/corrupt.jpg", Buffer.from([0x00, 0x11, 0x22, 0x33, 0x44, 0x55])),
          fullArtifacts[3],
        ]),
      },
      {
        name: "preview_thumbnail PNG bytes saved with .txt extension",
        reason: "MEDIA_MIME_MISMATCH",
        jobRelpath: "work/full_job.json",
        receipt: makeOkReceipt(fullJob, fullJobSha, [
          ...fullArtifacts.slice(0, 3),
          fileEntry("preview_thumbnail", "outputs/wrong_ext.txt", sheetPngBytes),
        ]),
      },
      {
        name: "contact_sheet PNG bytes disguised as .webp",
        reason: "MEDIA_MIME_MISMATCH",
        job: { ...fullJob, output_spec: { ...fullJob.output_spec, preview_sheet_relpath: "outputs/wrong_ext.webp" } },
        jobSha256: fullJobSha,
        receipt: makeOkReceipt(fullJob, fullJobSha, [
          fullArtifacts[0],
          fullArtifacts[1],
          fileEntry("contact_sheet", "outputs/wrong_ext.webp", sheetPngBytes),
          fullArtifacts[3],
        ]),
      },
    ];

    for (const tc of advCases) {
      await assert.rejects(
        () => ingestAvsReceipt({
          runtime,
          projectId: project.project_id,
          workspaceDir: workspace,
          runTag: "adv_reject",
          ...(tc.job !== undefined ? { job: tc.job } : {}),
          ...(tc.jobRelpath !== undefined ? { jobRelpath: tc.jobRelpath } : {}),
          ...(tc.jobSha256 !== undefined ? { jobSha256: tc.jobSha256 } : {}),
          timeline,
          timelineSha256: timelineSha,
          receiptRaw: tc.receipt,
          cliExitCode: 0,
          verifyMedia: true,
        }),
        (err: unknown) => err instanceof AvsReceiptIngestError && err.reason === tc.reason,
        `expected ${tc.reason} for adversarial case: ${tc.name}`,
      );
      assert.deepEqual(countRows(), { mats: 0, lins: 0, ledgers: 0 }, `DB must have ZERO writes after ${tc.name}`);
    }

    // Positive control: jobRelpath-only (no job object), full output_spec with PNG contact_sheet + JPEG preview_thumbnail + tolerance edges
    const positiveReceipt = makeOkReceipt(fullJob, fullJobSha, fullArtifacts);
    positiveReceipt.media_probe.duration_ms = probedFinal.duration_ms + 45;
    positiveReceipt.media_probe.avg_fps = 24.04;
    const positiveRes = await ingestAvsReceipt({
      runtime,
      projectId: project.project_id,
      workspaceDir: workspace,
      runTag: "adv_positive",
      jobRelpath: "work/full_job.json",
      timeline,
      timelineSha256: timelineSha,
      receiptRaw: positiveReceipt,
      cliExitCode: 0,
      verifyMedia: true,
    });
    assert.equal(positiveRes.status, "ok");
    assert.equal(positiveRes.registered_materials.length, 4);
    assert.equal(positiveRes.registered_materials.find(m => m.role === "contact_sheet")?.material.mime_type, "image/png");
    assert.equal(positiveRes.registered_materials.find(m => m.role === "preview_thumbnail")?.material.mime_type, "image/jpeg");

    // Positive control: valid WebP magic + .webp extension registers image/webp
    const webpJob = {
      ...baseJob,
      job_id: "job_adv_webp",
      idempotency_key: "acp_avs_adv:job_adv_webp:v1",
      output_spec: { ...baseJob.output_spec, preview_sheet_relpath: "outputs/real_sheet.webp" },
    };
    const webpJobText = JSON.stringify(webpJob, null, 2);
    const webpJobSha = sha256Hex(webpJobText);
    writeFileSync(join(workspace, "work/webp_job.json"), webpJobText);
    const webpRes = await ingestAvsReceipt({
      runtime,
      projectId: project.project_id,
      workspaceDir: workspace,
      runTag: "adv_webp",
      jobRelpath: "work/webp_job.json",
      timeline,
      timelineSha256: timelineSha,
      receiptRaw: makeOkReceipt(webpJob, webpJobSha, [
        fileEntry("final_mv", "outputs/final.mp4", finalBytes, { plan_stamp: TEST_PLAN_STAMP }),
        fileEntry("clean_mv", "outputs/clean.mp4", cleanBytes, { plan_stamp: TEST_PLAN_STAMP }),
        fileEntry("contact_sheet", "outputs/real_sheet.webp", webpBytes),
      ]),
      cliExitCode: 0,
      verifyMedia: true,
    });
    assert.equal(webpRes.registered_materials.find(m => m.role === "contact_sheet")?.material.mime_type, "image/webp");
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
