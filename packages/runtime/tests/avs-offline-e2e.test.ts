import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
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
  computeExpectedAvsInputDigests,
  computeExpectedAvsPlanStamp,
  ingestAvsReceipt,
  loadAvsShotLedgers,
} from "../src/features/video/execution/avs-receipt-ingest.ts";
import { probeMedia, verifyRenderedVideo } from "../src/features/video/media/mv-verify.ts";
import { MvPipelineService } from "../src/features/video/services/mv-pipeline-service.ts";
import { buildEditsInput, buildMvWizardModel, isDirty, mvCoins, offlineMode, strategiesForMode } from "../../../apps/web/src/features/sop-wizard/mv/mv-wizard-model.ts";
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

function remuxMp4WithComment(srcPath: string, outPath: string, comment: string | null): Buffer {
  mkdirSync(dirname(outPath), { recursive: true });
  const sameFile = srcPath === outPath;
  const targetPath = sameFile ? `${outPath}.remux.tmp.mp4` : outPath;
  execFileSync("ffmpeg", [
    "-v", "error", "-y", "-i", srcPath,
    "-map", "0", "-c", "copy",
    "-map_metadata", "-1",
    ...(comment !== null ? ["-metadata", `comment=${comment}`] : []),
    targetPath,
  ]);
  const bytes = readFileSync(targetPath);
  if (sameFile) {
    writeFileSync(outPath, bytes);
    rmSync(targetPath, { force: true });
  }
  return bytes;
}

function makeSolidJpeg(outPath: string, colorHex: string): Buffer {
  mkdirSync(dirname(outPath), { recursive: true });
  execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `color=c=${colorHex}:s=64x36`, "-frames:v", "1", outPath]);
  return readFileSync(outPath);
}

function fileEntry(role: string, relpath: string, bytes: Buffer, extra: Record<string, unknown> = {}) {
  return {
    role,
    relpath,
    size_bytes: bytes.byteLength,
    sha256: sha256Hex(bytes),
    ...extra,
  };
}

test("computeExpectedAvsPlanStamp matches AVS golden vector, assets[], and non-ASCII unicode canonicalization", () => {
  const goldenJobSha = "0b01dfb0e9ded7fcdd1a4e66908123970d860857b1f2c2a08adeb9389b72164d";
  const goldenTimelineSha = "30a0224df0b5a0f0c9d3677c9c86d66cb655bff94d07a4c0e10290e0c0b20eac";
  const goldenAudioSha = "05045248105521fdf69ef14b62791b7a9f3b862e5e1a35daa46eae142b16fde7";
  const expectedGoldenCanon =
    '{"digests":{"audio":"05045248105521fdf69ef14b62791b7a9f3b862e5e1a35daa46eae142b16fde7","job":"0b01dfb0e9ded7fcdd1a4e66908123970d860857b1f2c2a08adeb9389b72164d","music_timeline":"30a0224df0b5a0f0c9d3677c9c86d66cb655bff94d07a4c0e10290e0c0b20eac"},"job":"0b01dfb0e9ded7fcdd1a4e66908123970d860857b1f2c2a08adeb9389b72164d","role":"final_mv","timeline":"30a0224df0b5a0f0c9d3677c9c86d66cb655bff94d07a4c0e10290e0c0b20eac"}';
  const expectedGoldenStamp = "avs-hybrid-v1:8b930830e4c45e19dbb547f70550d42251aae78a8c76748179890ecfd7992651";

  const golden = computeExpectedAvsPlanStamp({
    role: "final_mv",
    jobSha256: goldenJobSha,
    timelineSha256: goldenTimelineSha,
    inputDigests: {
      music_timeline: goldenTimelineSha,
      job: goldenJobSha,
      audio: goldenAudioSha,
    },
  });
  assert.equal(golden.canonical_json, expectedGoldenCanon);
  assert.equal(golden.canonical_json.endsWith("\n"), false);
  assert.equal(golden.plan_stamp, expectedGoldenStamp);
  const clean = computeExpectedAvsPlanStamp({
    role: "clean_mv", jobSha256: goldenJobSha, timelineSha256: goldenTimelineSha,
    inputDigests: { music_timeline: goldenTimelineSha, job: goldenJobSha, audio: goldenAudioSha },
  });
  assert.equal(clean.plan_stamp, "avs-hybrid-v1:833eba44bd7a082ed769a60e57065c84fe4498eec5c5cb6f78cce7583bab9f17");

  // Non-ASCII keys/values (\uxxxx lowercase escaping + Unicode code point sort: U+1F3B5 > U+FF5A)
  const nonAscii = computeExpectedAvsPlanStamp({
    role: "final_mv",
    jobSha256: goldenJobSha,
    timelineSha256: goldenTimelineSha,
    inputDigests: {
      "asset:🎵": "c".repeat(64),
      "asset:ｚ": "b".repeat(64),
      "asset:封面🎵": "a".repeat(64),
      audio: goldenAudioSha,
      job: goldenJobSha,
      music_timeline: goldenTimelineSha,
    },
  });
  const expectedNonAsciiCanon =
    '{"digests":{"asset:\\u5c01\\u9762\\ud83c\\udfb5":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","asset:\\uff5a":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","asset:\\ud83c\\udfb5":"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc","audio":"05045248105521fdf69ef14b62791b7a9f3b862e5e1a35daa46eae142b16fde7","job":"0b01dfb0e9ded7fcdd1a4e66908123970d860857b1f2c2a08adeb9389b72164d","music_timeline":"30a0224df0b5a0f0c9d3677c9c86d66cb655bff94d07a4c0e10290e0c0b20eac"},"job":"0b01dfb0e9ded7fcdd1a4e66908123970d860857b1f2c2a08adeb9389b72164d","role":"final_mv","timeline":"30a0224df0b5a0f0c9d3677c9c86d66cb655bff94d07a4c0e10290e0c0b20eac"}';
  assert.equal(nonAscii.canonical_json, expectedNonAsciiCanon);
  assert.equal(nonAscii.plan_stamp, "avs-hybrid-v1:8459eba091bb58b6f79910df602ab430f99c4d9f988e407a951a8d83abf0866a");

  const nonAsciiVal = computeExpectedAvsPlanStamp({
    role: "final_mv",
    jobSha256: goldenJobSha,
    timelineSha256: goldenTimelineSha,
    inputDigests: {
      "asset:é封面": "é封面🎵",
      audio: goldenAudioSha,
      job: goldenJobSha,
      music_timeline: goldenTimelineSha,
    },
  });
  assert.ok(nonAsciiVal.canonical_json.includes('"asset:\\u00e9\\u5c01\\u9762":"\\u00e9\\u5c01\\u9762\\ud83c\\udfb5"'));
  assert.equal(/[^\x00-\x7f]/.test(nonAsciiVal.canonical_json), false);

  // golden_receipt_needs_review.v1.json cross-check
  const goldenReviewReceipt = JSON.parse(readFileSync(join(FIXTURES_DIR, "golden_receipt_needs_review.v1.json"), "utf8")) as any;
  const reviewComputed = computeExpectedAvsPlanStamp({
    role: "final_mv",
    jobSha256: goldenReviewReceipt.input_job_sha256,
    timelineSha256: goldenReviewReceipt.timeline_sha256,
    inputDigests: goldenReviewReceipt.reproducibility.input_digests,
  });
  assert.equal(reviewComputed.plan_stamp, goldenReviewReceipt.artifacts[0].plan_stamp);
});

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
    // Nested directory symlink inside real workspace
    const nestedDir = join(realWs, "work/nested");
    mkdirSync(nestedDir, { recursive: true });
    symlinkSync(subDir, join(nestedDir, "link-out"));
    assert.throws(() => resolveInsideAvsWorkspace(realWs, "work/nested/link-out/file.json"));
    // Sibling prefix directory traversal is rejected
    const siblingWs = join(root, "real-ws2");
    mkdirSync(siblingWs, { recursive: true });
    assert.throws(() => resolveInsideAvsWorkspace(realWs, "../real-ws2/secret.txt"));
    // Valid nested subpath inside real workspace resolves strictly inside root
    assert.ok(resolveInsideAvsWorkspace(realWs, "work/nested/new.json").startsWith(`${assertSafeAvsWorkspaceRoot(realWs)}${sep}`));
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
    const okDigests = computeExpectedAvsInputDigests({
      workspaceDir: workspace,
      job,
      jobSha256: jobSha,
      timelineSha256: analyzed.timeline_sha256,
      audioSha256: normSha,
    });
    const okPlanStampInput = {
      jobSha256: jobSha,
      timelineSha256: analyzed.timeline_sha256,
      inputDigests: okDigests,
    };
    const okPlanStamp = computeExpectedAvsPlanStamp({ ...okPlanStampInput, role: "final_mv" }).plan_stamp;
    const okCleanStamp = computeExpectedAvsPlanStamp({ ...okPlanStampInput, role: "clean_mv" }).plan_stamp;
    const jobFinalBytes = remuxMp4WithComment(fx.finalMp4Path, join(workspace, "outputs/final_stamped.mp4"), okPlanStamp);
    const jobCleanBytes = remuxMp4WithComment(fx.cleanMp4Path, join(workspace, "outputs/clean_stamped.mp4"), okCleanStamp);
    writeFileSync(fx.finalMp4Path, jobFinalBytes);
    writeFileSync(fx.cleanMp4Path, jobCleanBytes);
    const jobFinalSha = sha256Hex(jobFinalBytes);
    const jobCleanSha = sha256Hex(jobCleanBytes);
    const thumbBytes = makeSolidJpeg(join(workspace, "outputs/final_thumb.jpg"), "0x772211");
    const sheetBytes = makeSolidJpeg(join(workspace, "outputs/final_contact_sheet.jpg"), "0x114477");

    const makeReceipt = (
      exitCode: 0 | 1 | 2,
      jobObj = job,
      jobBytesSha = jobSha,
      opts?: {
        planStamp?: string;
        cleanStamp?: string;
        finalBuf?: Buffer;
        cleanBuf?: Buffer;
        thumbRel?: string;
        sheetRel?: string;
        thumbBuf?: Buffer;
        sheetBuf?: Buffer;
      },
    ) => {
      const stamp = opts?.planStamp ?? okPlanStamp;
      const fBuf = opts?.finalBuf ?? jobFinalBytes;
      const cBuf = opts?.cleanBuf ?? jobCleanBytes;
      const tRel = opts?.thumbRel ?? "outputs/final_thumb.jpg";
      const sRel = opts?.sheetRel ?? "outputs/final_contact_sheet.jpg";
      const tBuf = opts?.thumbBuf ?? thumbBytes;
      const sBuf = opts?.sheetBuf ?? sheetBytes;
      return {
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
            relpath: jobObj.output_spec.output_relpath,
            size_bytes: fBuf.byteLength,
            sha256: sha256Hex(fBuf),
            plan_stamp: stamp,
          },
          {
            role: "clean_mv",
            relpath: jobObj.output_spec.clean_output_relpath ?? "outputs/clean.mp4",
            size_bytes: cBuf.byteLength,
            sha256: sha256Hex(cBuf),
            plan_stamp: opts?.cleanStamp ?? okCleanStamp,
          },
          fileEntry("preview_thumbnail", tRel, tBuf),
          fileEntry("contact_sheet", sRel, sBuf),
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
      };
    };
    assert.ok(jobFinalSha.length === 64 && jobCleanSha.length === 64 && finalSha !== cleanSha);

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
      jobRelpath: "work/job.json",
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
    assert.equal(ingested.registered_materials.length, 4);
    assert.ok(ingested.ledgers.every(l => l.versions[0]!.syncnet === "not_applicable" && l.selected !== null));

    const countRows = () => ({
      mats: Number((store.db.prepare("SELECT COUNT(*) n FROM materials_v2 WHERE project_id=?").get(project.project_id) as { n: number }).n),
      lins: Number((store.db.prepare("SELECT COUNT(*) n FROM material_lineages").get() as { n: number }).n),
      ledgers: Number((store.db.prepare("SELECT COUNT(*) n FROM mv_shot_ledgers WHERE project_id=?").get(project.project_id) as { n: number }).n),
    });
    assert.deepEqual(countRows(), { mats: 4, lins: 4, ledgers: 2 });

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
          jobRelpath: "work/job.json",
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
      assert.deepEqual(countRows(), { mats: 4, lins: 4, ledgers: 2 }, `DB must be untouched after ${tc.name}`);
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
        jobRelpath: "work/job.json",
        jobSha256: renderOk.job_sha256,
        timeline: analyzed.timeline,
        timelineSha256: analyzed.timeline_sha256,
        receiptRaw: okBadBlocker,
        cliExitCode: 0,
      }),
      (err: unknown) => err instanceof AvsReceiptIngestError && err.reason === "RECEIPT_INVALID",
    );
    assert.deepEqual(countRows(), { mats: 4, lins: 4, ledgers: 2 });

    // ---- 3D. Exit 2 (needs_review) + P1-5 REAL SQLite close & reopen persistence test ----
    const jobReview = {
      ...job,
      job_id: "job_e2e_review",
      idempotency_key: "acp_avs_e2e:job_e2e_review:v1",
      output_spec: {
        ...job.output_spec,
        output_relpath: "outputs/review_final.mp4",
        clean_output_relpath: "outputs/review_clean.mp4",
      },
    };
    const jobReviewText = JSON.stringify(jobReview, null, 2);
    const jobReviewSha = sha256Hex(jobReviewText);
    writeFileSync(join(workspace, "work/job_review.json"), jobReviewText);
    const reviewPlanStampInput = {
      jobSha256: jobReviewSha,
      timelineSha256: analyzed.timeline_sha256,
      inputDigests: computeExpectedAvsInputDigests({
        workspaceDir: workspace,
        job: jobReview,
        jobSha256: jobReviewSha,
        timelineSha256: analyzed.timeline_sha256,
        audioSha256: normSha,
      }),
    };
    const reviewPlanStamp = computeExpectedAvsPlanStamp({ ...reviewPlanStampInput, role: "final_mv" }).plan_stamp;
    const reviewCleanStamp = computeExpectedAvsPlanStamp({ ...reviewPlanStampInput, role: "clean_mv" }).plan_stamp;
    const reviewFinalBytes = remuxMp4WithComment(fx.finalMp4Path, join(workspace, "outputs/review_final.mp4"), reviewPlanStamp);
    const reviewCleanBytes = remuxMp4WithComment(fx.cleanMp4Path, join(workspace, "outputs/review_clean.mp4"), reviewCleanStamp);
    const reviewThumbBytes = makeSolidJpeg(join(workspace, "outputs/review_final_thumb.jpg"), "0x553311");
    const reviewSheetBytes = makeSolidJpeg(join(workspace, "outputs/review_final_contact_sheet.jpg"), "0x113355");
    const reviewReceipt = makeReceipt(2, jobReview, jobReviewSha, {
      planStamp: reviewPlanStamp,
      cleanStamp: reviewCleanStamp,
      finalBuf: reviewFinalBytes,
      cleanBuf: reviewCleanBytes,
      thumbRel: "outputs/review_final_thumb.jpg",
      sheetRel: "outputs/review_final_contact_sheet.jpg",
      thumbBuf: reviewThumbBytes,
      sheetBuf: reviewSheetBytes,
    });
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
      jobRelpath: "work/job_review.json",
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
    const jobTamperText = JSON.stringify(jobTamper, null, 2);
    const jobTamperSha = sha256Hex(jobTamperText);
    writeFileSync(join(workspace, "work/job_tamper.json"), jobTamperText);
    const tamperedReceipt = makeReceipt(0, jobTamper, jobTamperSha);
    const tamperedFinal = Buffer.from(jobFinalBytes);
    tamperedFinal[tamperedFinal.length - 1] = (tamperedFinal[tamperedFinal.length - 1]! ^ 0xff) & 0xff;
    writeFileSync(fx.finalMp4Path, tamperedFinal);

    await assert.rejects(
      () => ingestAvsReceipt({
        runtime,
        projectId: project.project_id,
        workspaceDir: workspace,
        runTag: "e2e_tamper",
        job: jobTamper,
        jobRelpath: "work/job_tamper.json",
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

    // The wizard uses the existing human edit/replan boundary. A changed selector
    // cannot silently authorize a different source or apply an unchanged plan.
    const modeDraft = (board: typeof sb, mode: "ai_video" | "hybrid_composite" | "code_motion") =>
      Object.fromEntries(Object.entries(strategiesForMode(board.shots, mode)).map(([id, render_strategy]) => [id, { render_strategy }]));
    const fresh = mvService.putStoryboard(songRow.song_id, "9x16", {
      ...storyboardInput, plan_digest: "d".repeat(64), plan_version: 3,
    });
    const mixed = modeDraft(fresh, "hybrid_composite");
    const edit = buildEditsInput({ storyboard: fresh, edits: null, draft: {}, draft_templates: mixed });
    assert.deepEqual(edit.shots, [{ shot_id: "S02", render_strategy: "ai_video" }]);
    const saved = mvService.putStoryboardEdits(songRow.song_id, "9x16", edit);
    assert.equal(saved.shots[0]?.render_strategy, "ai_video");
    const pending = buildMvWizardModel({ aspect: aspectAfter, storyboard: fresh, edits: saved, draft: {} });
    assert.equal(pending.can_confirm_storyboard, false);
    assert.throws(() => mvService.confirmStoryboard(songRow.song_id, "9x16", { plan_digest: fresh.plan_digest, estimate_digest: fresh.estimate_digest }));
    assert.throws(() => mvService.putStoryboard(songRow.song_id, "9x16", { ...storyboardInput, plan_digest: "e".repeat(64), plan_version: 4 }));
    const asClip = (s: typeof storyboardInput.shots[number]) => ({
      ...s, kind: "prerendered_clip", asset_id: "clip_" + s.id, render_strategy: "ai_video",
      route: undefined, template_id: undefined, template_params: undefined, seed: undefined,
    });
    const hybrid = mvService.putStoryboard(songRow.song_id, "9x16", {
      ...storyboardInput, render_mode: "hybrid_composite", plan_digest: "e".repeat(64), plan_version: 4,
      shots: [storyboardInput.shots[0], asClip(storyboardInput.shots[1]!)],
    });
    assert.equal(offlineMode(hybrid), "hybrid_composite");
    assert.equal(hybrid.shots[1]!.asset_id, "clip_S02");
    const allAi = buildEditsInput({ storyboard: hybrid, edits: null, draft: {}, draft_templates: modeDraft(hybrid, "ai_video") });
    assert.deepEqual(allAi.shots, [{ shot_id: "S01", render_strategy: "ai_video" }]);
    mvService.putStoryboardEdits(songRow.song_id, "9x16", allAi);
    const ai = mvService.putStoryboard(songRow.song_id, "9x16", {
      ...storyboardInput, render_mode: "ai_video", plan_digest: "f".repeat(64), plan_version: 5,
      shots: storyboardInput.shots.map(asClip),
    });
    assert.equal(offlineMode(ai), "ai_video");
    assert.equal(ai.estimate.total.expected_coins, 0);
    assert.deepEqual(buildEditsInput({ storyboard: ai, edits: null, draft: {}, draft_templates: modeDraft(ai, "code_motion") }).shots,
      ai.shots.map(s => ({ shot_id: s.id, render_strategy: "code_motion" })));
    mvService.confirmStoryboard(songRow.song_id, "9x16", { plan_digest: ai.plan_digest, estimate_digest: ai.estimate_digest });
    assert.equal(mvService.pipeline(songRow.song_id).aspects.find(a => a.aspect === "9:16")!.paid, false);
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

    const writeJobWithStamp = (relpath: string, jobObj: any) => {
      const text = JSON.stringify(jobObj, null, 2);
      const sha = sha256Hex(text);
      writeFileSync(join(workspace, relpath), text);
      const digests = computeExpectedAvsInputDigests({
        workspaceDir: workspace,
        job: jobObj,
        jobSha256: sha,
        timelineSha256: timelineSha,
        audioSha256: normSha,
      });
      const planStampInput = {
        jobSha256: sha,
        timelineSha256: timelineSha,
        inputDigests: digests,
      };
      const planStamp = computeExpectedAvsPlanStamp({ ...planStampInput, role: "final_mv" }).plan_stamp;
      const cleanStamp = computeExpectedAvsPlanStamp({ ...planStampInput, role: "clean_mv" }).plan_stamp;
      const clipStamp = computeExpectedAvsPlanStamp({ ...planStampInput, role: "shot_clip" }).plan_stamp;
      return { relpath, sha, digests, planStamp, cleanStamp, clipStamp };
    };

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
    const fullMeta = writeJobWithStamp("work/full_job.json", fullJob);
    const fullJobSha = fullMeta.sha;
    const fullPlanStamp = fullMeta.planStamp;
    const fullFinalBytes = remuxMp4WithComment(fx.finalMp4Path, join(workspace, "outputs/final.mp4"), fullPlanStamp);
    const fullCleanBytes = remuxMp4WithComment(fx.cleanMp4Path, join(workspace, "outputs/clean.mp4"), fullMeta.cleanStamp);
    const derivedThumbBytes = makeSolidJpeg(join(workspace, "outputs/final_thumb.jpg"), "0x772211");
    const derivedSheetBytes = makeSolidJpeg(join(workspace, "outputs/final_contact_sheet.jpg"), "0x114477");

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
    const minMeta = writeJobWithStamp("work/minimal_job.json", noCleanNoSheetJob);
    const noCleanNoSheetSha = minMeta.sha;

    const jobNoComment = {
      ...fullJob,
      job_id: "job_adv_no_comment",
      idempotency_key: "acp_avs_adv:job_adv_no_comment:v1",
      output_spec: {
        ...fullJob.output_spec,
        output_relpath: finalNoComment.relpath,
        preview_thumbnail_relpath: "outputs/final_thumb.jpg",
      },
    };
    const noCommentMeta = writeJobWithStamp("work/no_comment_job.json", jobNoComment);

    const jobWrongComment = {
      ...fullJob,
      job_id: "job_adv_wrong_comment",
      idempotency_key: "acp_avs_adv:job_adv_wrong_comment:v1",
      output_spec: {
        ...fullJob.output_spec,
        output_relpath: finalWrongComment.relpath,
        preview_thumbnail_relpath: "outputs/final_thumb.jpg",
      },
    };
    const wrongCommentMeta = writeJobWithStamp("work/wrong_comment_job.json", jobWrongComment);

    const jobCleanWrongComment = {
      ...fullJob,
      job_id: "job_adv_clean_wrong_comment",
      idempotency_key: "acp_avs_adv:job_adv_clean_wrong_comment:v1",
      output_spec: { ...fullJob.output_spec, clean_output_relpath: cleanWrongComment.relpath },
    };
    const cleanWrongCommentMeta = writeJobWithStamp("work/clean_wrong_comment_job.json", jobCleanWrongComment);

    const jobFakePngSheet = {
      ...fullJob,
      job_id: "job_adv_fake_png_sheet",
      idempotency_key: "acp_avs_adv:job_adv_fake_png_sheet:v1",
      output_spec: { ...fullJob.output_spec, preview_sheet_relpath: "outputs/fake_png.png" },
    };
    const fakePngSheetMeta = writeJobWithStamp("work/fake_png_sheet_job.json", jobFakePngSheet);

    const jobCorruptJpgSheet = {
      ...fullJob,
      job_id: "job_adv_corrupt_jpg_sheet",
      idempotency_key: "acp_avs_adv:job_adv_corrupt_jpg_sheet:v1",
      output_spec: { ...fullJob.output_spec, preview_sheet_relpath: "outputs/corrupt.jpg" },
    };
    const corruptJpgSheetMeta = writeJobWithStamp("work/corrupt_jpg_sheet_job.json", jobCorruptJpgSheet);

    const jobWrongExtWebpSheet = {
      ...fullJob,
      job_id: "job_adv_wrong_ext_webp_sheet",
      idempotency_key: "acp_avs_adv:job_adv_wrong_ext_webp_sheet:v1",
      output_spec: { ...fullJob.output_spec, preview_sheet_relpath: "outputs/wrong_ext.webp" },
    };
    const wrongExtWebpSheetMeta = writeJobWithStamp("work/wrong_ext_webp_sheet_job.json", jobWrongExtWebpSheet);

    // Same-path overwrite attack fixture: Film C carries C's OWN native valid plan_stamp in MP4 comment!
    const jobFilmC = {
      ...fullJob,
      job_id: "job_film_c_native",
      idempotency_key: "acp_avs_adv:job_film_c_native:v1",
    };
    const filmCMeta = writeJobWithStamp("work/job_film_c.json", jobFilmC);
    const filmCBytes = remuxMp4WithComment(fx.finalMp4Path, join(workspace, "outputs/film_c_samepath.mp4"), filmCMeta.planStamp);
    const filmCCleanBytes = remuxMp4WithComment(fx.cleanMp4Path, join(workspace, "outputs/clean_c_samepath.mp4"), filmCMeta.cleanStamp);
    assert.notEqual(filmCMeta.planStamp, fullPlanStamp);

    const makeOkReceipt = (jobObj: typeof fullJob | typeof noCleanNoSheetJob, jobSha: string, artifacts: any[], inputDigests?: Record<string, string>) => ({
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
      artifacts: artifacts.map(item => structuredClone(item)),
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
        input_digests: inputDigests ?? { job: jobSha, audio: normSha, music_timeline: timelineSha },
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
      fileEntry("final_mv", "outputs/final.mp4", fullFinalBytes, { plan_stamp: fullPlanStamp }),
      fileEntry("clean_mv", "outputs/clean.mp4", fullCleanBytes, { plan_stamp: fullMeta.cleanStamp }),
      fileEntry("contact_sheet", "outputs/sheet.png", sheetPngBytes),
      fileEntry("preview_thumbnail", "outputs/final_thumb.jpg", derivedThumbBytes),
    ];

    const countRows = () => ({
      mats: Number((store.db.prepare("SELECT COUNT(*) n FROM materials_v2 WHERE project_id=?").get(project.project_id) as { n: number }).n),
      lins: Number((store.db.prepare("SELECT COUNT(*) n FROM material_lineages").get() as { n: number }).n),
      ledgers: Number((store.db.prepare("SELECT COUNT(*) n FROM mv_shot_ledgers WHERE project_id=?").get(project.project_id) as { n: number }).n),
    });
    assert.deepEqual(countRows(), { mats: 0, lins: 0, ledgers: 0 });

    for (const swap of [false, true]) {
      for (const syncStamp of [false, true]) {
        const attack = (swap ? "X2" : "X1") + (syncStamp ? " synchronized" : " original");
        writeFileSync(join(workspace, "outputs/final.mp4"), fullCleanBytes);
        if (swap) writeFileSync(join(workspace, "outputs/clean.mp4"), fullFinalBytes);
        const artifacts = [
          fileEntry("final_mv", "outputs/final.mp4", fullCleanBytes, { plan_stamp: syncStamp ? fullMeta.cleanStamp : fullPlanStamp }),
          fileEntry("clean_mv", "outputs/clean.mp4", swap ? fullFinalBytes : fullCleanBytes, { plan_stamp: swap && syncStamp ? fullPlanStamp : fullMeta.cleanStamp }),
          ...fullArtifacts.slice(2),
        ];
        for (const verifyMedia of [true, false]) {
          await assert.rejects(ingestAvsReceipt({
            runtime, projectId: project.project_id, workspaceDir: workspace, runTag: "adv_roles",
            jobRelpath: fullMeta.relpath, timeline, timelineSha256: timelineSha, cliExitCode: 0, verifyMedia,
            receiptRaw: makeOkReceipt(fullJob, fullJobSha, artifacts),
          }), (err: unknown) => err instanceof AvsReceiptIngestError && err.reason === "PLAN_STAMP_MISMATCH", attack);
          assert.deepEqual(countRows(), { mats: 0, lins: 0, ledgers: 0 }, attack);
        }
        writeFileSync(join(workspace, "outputs/final.mp4"), fullFinalBytes);
        writeFileSync(join(workspace, "outputs/clean.mp4"), fullCleanBytes);
      }
    }

    const advCases: Array<{
      name: string;
      reason: string;
      jobRelpath?: string;
      job?: typeof fullJob;
      jobSha256?: string;
      cliExitCode?: 0 | 1 | 2;
      verifyMedia?: boolean;
      receipt: any;
    }> = [
      // 1. output_spec role/count/path binding (including preview_thumbnail & derived defaults)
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
          fileEntry("final_mv", "outputs/final.mp4", fullFinalBytes, { plan_stamp: fullPlanStamp }),
        ]),
      },
      {
        name: "duplicate clean_mv entries",
        reason: "ARTIFACT_SPEC_MISMATCH",
        jobRelpath: "work/full_job.json",
        receipt: makeOkReceipt(fullJob, fullJobSha, [
          ...fullArtifacts,
          fileEntry("clean_mv", "outputs/clean.mp4", fullCleanBytes, { plan_stamp: fullMeta.cleanStamp }),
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
          fileEntry("final_mv", "outputs/clean.mp4", fullCleanBytes, { plan_stamp: fullPlanStamp }),
          ...fullArtifacts.slice(1),
        ]),
      },
      {
        name: "clean_mv relpath does not match output_spec.clean_output_relpath",
        reason: "ARTIFACT_SPEC_MISMATCH",
        jobRelpath: "work/full_job.json",
        receipt: makeOkReceipt(fullJob, fullJobSha, [
          fullArtifacts[0],
          fileEntry("clean_mv", "outputs/final.mp4", fullFinalBytes, { plan_stamp: fullMeta.cleanStamp }),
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
        name: "missing preview_thumbnail on status=ok",
        reason: "ARTIFACT_SPEC_MISMATCH",
        jobRelpath: "work/full_job.json",
        receipt: makeOkReceipt(fullJob, fullJobSha, fullArtifacts.filter(a => a.role !== "preview_thumbnail")),
      },
      {
        name: "duplicate preview_thumbnail entries",
        reason: "ARTIFACT_SPEC_MISMATCH",
        jobRelpath: "work/full_job.json",
        receipt: makeOkReceipt(fullJob, fullJobSha, [
          ...fullArtifacts,
          fileEntry("preview_thumbnail", "outputs/final_thumb.jpg", derivedThumbBytes),
        ]),
      },
      {
        name: "wrong path preview_thumbnail (mistakenly derived from preview_sheet_relpath)",
        reason: "ARTIFACT_SPEC_MISMATCH",
        jobRelpath: "work/full_job.json",
        receipt: makeOkReceipt(fullJob, fullJobSha, [
          ...fullArtifacts.slice(0, 3),
          fileEntry("preview_thumbnail", "outputs/sheet_thumb.jpg", derivedThumbBytes),
        ]),
      },
      {
        name: "unexpected clean_mv when output_spec.clean_output_relpath is null",
        reason: "ARTIFACT_SPEC_MISMATCH",
        jobRelpath: "work/minimal_job.json",
        receipt: makeOkReceipt(noCleanNoSheetJob, noCleanNoSheetSha, [
          fileEntry("final_mv", "outputs/final.mp4", fullFinalBytes, { plan_stamp: minMeta.planStamp }),
          fileEntry("clean_mv", "outputs/clean.mp4", fullCleanBytes, { plan_stamp: minMeta.cleanStamp }),
          fileEntry("preview_thumbnail", "outputs/final_thumb.jpg", derivedThumbBytes),
          fileEntry("contact_sheet", "outputs/final_contact_sheet.jpg", derivedSheetBytes),
        ]),
      },
      {
        name: "missing contact_sheet when output_spec.preview_sheet_relpath is null (derived default required)",
        reason: "ARTIFACT_SPEC_MISMATCH",
        jobRelpath: "work/minimal_job.json",
        receipt: makeOkReceipt(noCleanNoSheetJob, noCleanNoSheetSha, [
          fileEntry("final_mv", "outputs/final.mp4", fullFinalBytes, { plan_stamp: minMeta.planStamp }),
          fileEntry("preview_thumbnail", "outputs/final_thumb.jpg", derivedThumbBytes),
        ]),
      },
      {
        name: "wrong path contact_sheet when output_spec.preview_sheet_relpath is null",
        reason: "ARTIFACT_SPEC_MISMATCH",
        jobRelpath: "work/minimal_job.json",
        receipt: makeOkReceipt(noCleanNoSheetJob, noCleanNoSheetSha, [
          fileEntry("final_mv", "outputs/final.mp4", fullFinalBytes, { plan_stamp: minMeta.planStamp }),
          fileEntry("preview_thumbnail", "outputs/final_thumb.jpg", derivedThumbBytes),
          fileEntry("contact_sheet", "outputs/sheet.png", sheetPngBytes),
        ]),
      },
      {
        name: "failed receipt with duplicate final_mv rejected",
        reason: "ARTIFACT_SPEC_MISMATCH",
        jobRelpath: "work/full_job.json",
        cliExitCode: 1,
        receipt: {
          ...makeOkReceipt(fullJob, fullJobSha, [
            fileEntry("final_mv", "outputs/final.mp4", fullFinalBytes, { plan_stamp: fullPlanStamp }),
            fileEntry("final_mv", "outputs/final.mp4", fullFinalBytes, { plan_stamp: fullPlanStamp }),
          ]),
          status: "failed",
          exit_code: 1,
          next_action: "inspect_stderr",
          errors: [{ code: "render_failed", severity: "blocker", message: "boom", retryable: false }],
          media_probe: null,
        },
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
      {
        name: "status=ok with memory job + jobSha256 only (missing jobRelpath) fails closed",
        reason: "JOB_MISMATCH",
        job: fullJob,
        jobSha256: fullJobSha,
        receipt: makeOkReceipt(fullJob, fullJobSha, fullArtifacts),
      },
      {
        name: "status=needs_review with memory job + jobSha256 only (missing jobRelpath) fails closed",
        reason: "JOB_MISMATCH",
        job: fullJob,
        jobSha256: fullJobSha,
        cliExitCode: 2,
        receipt: {
          ...makeOkReceipt(fullJob, fullJobSha, fullArtifacts),
          status: "needs_review",
          exit_code: 2,
          next_action: "review_shots",
        },
      },

      // 2. Independently computed plan_stamp & MP4 embedded format.tags.comment verification
      {
        name: "same-path overwrite of film C carrying C native valid plan_stamp (keeping B clean_mv/QA)",
        reason: "PLAN_STAMP_MISMATCH",
        jobRelpath: "work/full_job.json",
        receipt: makeOkReceipt(fullJob, fullJobSha, [
          fileEntry("final_mv", "outputs/final.mp4", filmCBytes, { plan_stamp: filmCMeta.planStamp }),
          ...fullArtifacts.slice(1),
        ]),
      },
      {
        name: "same-path overwrite of BOTH final_mv and clean_mv carrying C native valid plan_stamp",
        reason: "PLAN_STAMP_MISMATCH",
        jobRelpath: "work/full_job.json",
        receipt: makeOkReceipt(fullJob, fullJobSha, [
          fileEntry("final_mv", "outputs/final.mp4", filmCBytes, { plan_stamp: filmCMeta.planStamp }),
          fileEntry("clean_mv", "outputs/clean.mp4", filmCCleanBytes, { plan_stamp: filmCMeta.cleanStamp }),
          ...fullArtifacts.slice(2),
        ]),
      },
      {
        name: "only clean_mv plan_stamp tampered to C native stamp (receipt + MP4)",
        reason: "PLAN_STAMP_MISMATCH",
        jobRelpath: "work/full_job.json",
        receipt: makeOkReceipt(fullJob, fullJobSha, [
          fullArtifacts[0],
          fileEntry("clean_mv", "outputs/clean.mp4", filmCCleanBytes, { plan_stamp: filmCMeta.cleanStamp }),
          ...fullArtifacts.slice(2),
        ]),
      },
      {
        name: "verifyMedia=false still rejects tampered artifact plan_stamp",
        reason: "PLAN_STAMP_MISMATCH",
        jobRelpath: "work/full_job.json",
        verifyMedia: false,
        receipt: makeOkReceipt(fullJob, fullJobSha, [
          fileEntry("final_mv", "outputs/final.mp4", fullFinalBytes, { plan_stamp: filmCMeta.planStamp }),
          ...fullArtifacts.slice(1),
        ]),
      },
      {
        name: "input_digests contains unexpected extra key",
        reason: "PLAN_STAMP_MISMATCH",
        jobRelpath: "work/full_job.json",
        receipt: makeOkReceipt(fullJob, fullJobSha, fullArtifacts, {
          job: fullJobSha,
          audio: normSha,
          music_timeline: timelineSha,
          "asset:phantom": "f".repeat(64),
        }),
      },
      {
        name: "input_digests missing job key",
        reason: "PLAN_STAMP_MISMATCH",
        jobRelpath: "work/full_job.json",
        receipt: makeOkReceipt(fullJob, fullJobSha, fullArtifacts, {
          audio: normSha,
          music_timeline: timelineSha,
        }),
      },
      {
        name: "input_digests missing music_timeline key",
        reason: "PLAN_STAMP_MISMATCH",
        jobRelpath: "work/full_job.json",
        receipt: makeOkReceipt(fullJob, fullJobSha, fullArtifacts, {
          job: fullJobSha,
          audio: normSha,
        }),
      },
      {
        name: "final_mv missing format.tags.comment",
        reason: "PLAN_STAMP_MISMATCH",
        jobRelpath: "work/no_comment_job.json",
        receipt: makeOkReceipt(jobNoComment, noCommentMeta.sha, [
          fileEntry("final_mv", finalNoComment.relpath, finalNoComment.bytes, { plan_stamp: noCommentMeta.planStamp }),
          fileEntry("clean_mv", "outputs/clean.mp4", fullCleanBytes, { plan_stamp: noCommentMeta.cleanStamp }),
          ...fullArtifacts.slice(2),
        ]),
      },
      {
        name: "final_mv format.tags.comment mismatched plan_stamp (impostor offbeat film)",
        reason: "PLAN_STAMP_MISMATCH",
        jobRelpath: "work/wrong_comment_job.json",
        receipt: makeOkReceipt(jobWrongComment, wrongCommentMeta.sha, [
          fileEntry("final_mv", finalWrongComment.relpath, finalWrongComment.bytes, { plan_stamp: wrongCommentMeta.planStamp }),
          fileEntry("clean_mv", "outputs/clean.mp4", fullCleanBytes, { plan_stamp: wrongCommentMeta.cleanStamp }),
          ...fullArtifacts.slice(2),
        ]),
      },
      {
        name: "final_mv receipt missing plan_stamp",
        reason: "PLAN_STAMP_MISMATCH",
        jobRelpath: "work/full_job.json",
        receipt: makeOkReceipt(fullJob, fullJobSha, [
          fileEntry("final_mv", "outputs/final.mp4", fullFinalBytes),
          ...fullArtifacts.slice(1),
        ]),
      },
      {
        name: "clean_mv format.tags.comment mismatched plan_stamp",
        reason: "PLAN_STAMP_MISMATCH",
        jobRelpath: "work/clean_wrong_comment_job.json",
        receipt: makeOkReceipt(jobCleanWrongComment, cleanWrongCommentMeta.sha, [
          fileEntry("final_mv", "outputs/final.mp4", fullFinalBytes, { plan_stamp: cleanWrongCommentMeta.planStamp }),
          fileEntry("clean_mv", cleanWrongComment.relpath, cleanWrongComment.bytes, { plan_stamp: cleanWrongCommentMeta.cleanStamp }),
          ...fullArtifacts.slice(2),
        ]),
      },
      {
        name: "shot_clip carrying plan_stamp with mismatched MP4 comment",
        reason: "PLAN_STAMP_MISMATCH",
        jobRelpath: "work/full_job.json",
        receipt: makeOkReceipt(fullJob, fullJobSha, [
          ...fullArtifacts,
          fileEntry("shot_clip", clipWrongComment.relpath, clipWrongComment.bytes, { shot_id: "S01", plan_stamp: fullMeta.clipStamp }),
        ]),
      },

      // 3. P1-3 status=ok QA self-consistency invariants + threshold_ms binding
      ...([
        ["qa.beat_cut_sync.threshold_ms relaxed to 250 with max=238 pass=true outliers=[] on 80ms job", (r: any) => {
          r.qa.beat_cut_sync.threshold_ms = 250;
          r.qa.beat_cut_sync.max_offset_ms = 238;
          r.qa.beat_cut_sync.mean_offset_ms = 238;
          r.qa.beat_cut_sync.p95_offset_ms = 238;
          r.qa.beat_cut_sync.pass = true;
          r.qa.beat_cut_sync.outliers = [];
        }],
        ["qa.beat_cut_sync.threshold_ms narrowed to 60 deviating from 80ms job", (r: any) => {
          r.qa.beat_cut_sync.threshold_ms = 60;
        }],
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
      {
        name: "needs_review receipt with relaxed threshold_ms=250 on 80ms job rejected",
        reason: "RECEIPT_INVALID",
        jobRelpath: "work/full_job.json",
        cliExitCode: 2,
        receipt: (() => {
          const r = makeOkReceipt(fullJob, fullJobSha, fullArtifacts);
          r.status = "needs_review";
          r.exit_code = 2;
          r.next_action = "review_shots";
          r.qa.beat_cut_sync.threshold_ms = 250;
          return r;
        })(),
      },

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
        jobRelpath: "work/fake_png_sheet_job.json",
        receipt: makeOkReceipt(jobFakePngSheet, fakePngSheetMeta.sha, [
          fileEntry("final_mv", "outputs/final.mp4", fullFinalBytes, { plan_stamp: fakePngSheetMeta.planStamp }),
          fileEntry("clean_mv", "outputs/clean.mp4", fullCleanBytes, { plan_stamp: fakePngSheetMeta.cleanStamp }),
          fileEntry("contact_sheet", "outputs/fake_png.png", thumbJpgBytes),
          fileEntry("preview_thumbnail", "outputs/final_thumb.jpg", derivedThumbBytes),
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
        jobRelpath: "work/corrupt_jpg_sheet_job.json",
        receipt: makeOkReceipt(jobCorruptJpgSheet, corruptJpgSheetMeta.sha, [
          fileEntry("final_mv", "outputs/final.mp4", fullFinalBytes, { plan_stamp: corruptJpgSheetMeta.planStamp }),
          fileEntry("clean_mv", "outputs/clean.mp4", fullCleanBytes, { plan_stamp: corruptJpgSheetMeta.cleanStamp }),
          fileEntry("contact_sheet", "outputs/corrupt.jpg", Buffer.from([0x00, 0x11, 0x22, 0x33, 0x44, 0x55])),
          fileEntry("preview_thumbnail", "outputs/final_thumb.jpg", derivedThumbBytes),
        ]),
      },
      {
        name: "preview_thumbnail PNG bytes saved with .txt extension rejected by output_spec path binding",
        reason: "ARTIFACT_SPEC_MISMATCH",
        jobRelpath: "work/full_job.json",
        receipt: makeOkReceipt(fullJob, fullJobSha, [
          ...fullArtifacts.slice(0, 3),
          fileEntry("preview_thumbnail", "outputs/wrong_ext.txt", sheetPngBytes),
        ]),
      },
      {
        name: "contact_sheet PNG bytes disguised as .webp",
        reason: "MEDIA_MIME_MISMATCH",
        jobRelpath: "work/wrong_ext_webp_sheet_job.json",
        receipt: makeOkReceipt(jobWrongExtWebpSheet, wrongExtWebpSheetMeta.sha, [
          fileEntry("final_mv", "outputs/final.mp4", fullFinalBytes, { plan_stamp: wrongExtWebpSheetMeta.planStamp }),
          fileEntry("clean_mv", "outputs/clean.mp4", fullCleanBytes, { plan_stamp: wrongExtWebpSheetMeta.cleanStamp }),
          fileEntry("contact_sheet", "outputs/wrong_ext.webp", sheetPngBytes),
          fileEntry("preview_thumbnail", "outputs/final_thumb.jpg", derivedThumbBytes),
        ]),
      },
    ];

    // NOTE: In the image MIME cases above, override preview_thumbnail_relpath on disk job so ARTIFACT_SPEC_MISMATCH does not mask MEDIA_MIME_MISMATCH.
    for (const tc of advCases) {
      if (tc.reason === "MEDIA_MIME_MISMATCH" && tc.name.startsWith("preview_thumbnail ")) {
        const thumbEntry = tc.receipt.artifacts.find((a: any) => a.role === "preview_thumbnail");
        const j = {
          ...fullJob,
          job_id: `job_mime_${thumbEntry.relpath.replace(/[^A-Za-z0-9]/g, "_")}`,
          idempotency_key: `acp_avs_adv:mime_${thumbEntry.relpath.replace(/[^A-Za-z0-9]/g, "_")}:v1`,
          output_spec: { ...fullJob.output_spec, preview_thumbnail_relpath: thumbEntry.relpath },
        };
        const rel = `work/${j.job_id}.json`;
        const meta = writeJobWithStamp(rel, j);
        tc.jobRelpath = rel;
        tc.receipt.job_id = j.job_id;
        tc.receipt.idempotency_key = j.idempotency_key;
        tc.receipt.input_job_sha256 = meta.sha;
        tc.receipt.reproducibility.input_digests.job = meta.sha;
        tc.receipt.artifacts[0].plan_stamp = meta.planStamp;
        tc.receipt.artifacts[1].plan_stamp = meta.cleanStamp;
      }
    }

    // For same-path overwrite attacks, temporarily swap disk files to film C, run ingest, then restore B!
    for (const tc of advCases) {
      const isSamePathFinal = tc.name.startsWith("same-path overwrite of film C");
      const isSamePathBoth = tc.name.startsWith("same-path overwrite of BOTH");
      const isCleanTamper = tc.name.startsWith("only clean_mv plan_stamp tampered");
      if (isSamePathFinal || isSamePathBoth) writeFileSync(join(workspace, "outputs/final.mp4"), filmCBytes);
      if (isSamePathBoth || isCleanTamper) writeFileSync(join(workspace, "outputs/clean.mp4"), filmCCleanBytes);
      try {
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
            cliExitCode: tc.cliExitCode ?? 0,
            verifyMedia: tc.verifyMedia ?? true,
          }),
          (err: unknown) => err instanceof AvsReceiptIngestError && err.reason === tc.reason,
          `expected ${tc.reason} for adversarial case: ${tc.name}`,
        );
        assert.deepEqual(countRows(), { mats: 0, lins: 0, ledgers: 0 }, `DB must have ZERO writes after ${tc.name}`);
      } finally {
        if (isSamePathFinal || isSamePathBoth) writeFileSync(join(workspace, "outputs/final.mp4"), fullFinalBytes);
        if (isSamePathBoth || isCleanTamper) writeFileSync(join(workspace, "outputs/clean.mp4"), fullCleanBytes);
      }
    }

    // Positive control 1 (preview combo: sheet explicit, thumb derived from output_relpath)
    const positiveReceipt = makeOkReceipt(fullJob, fullJobSha, fullArtifacts);
    positiveReceipt.media_probe.duration_ms = probedFinal.duration_ms + 45;
    positiveReceipt.media_probe.avg_fps = 24.04;
    const positiveRes = await ingestAvsReceipt({
      runtime,
      projectId: project.project_id,
      workspaceDir: workspace,
      runTag: "adv_positive_sheet_only",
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
    assert.equal(positiveRes.registered_materials.find(m => m.role === "preview_thumbnail")?.relpath, "outputs/final_thumb.jpg");
    assert.equal(positiveRes.registered_materials.find(m => m.role === "preview_thumbnail")?.material.mime_type, "image/jpeg");

    // Positive control 2 (preview combo: all explicit) + job.assets[] real-bytes asset:<id> digest & plan_stamp
    mkdirSync(join(workspace, "assets"), { recursive: true });
    const bgAssetBytes = makeSolidJpeg(join(workspace, "assets/bg_plate.jpg"), "0x224466");
    const bgAssetSha = sha256Hex(bgAssetBytes);
    const allExplicitJob = {
      ...baseJob,
      job_id: "job_adv_all_explicit",
      idempotency_key: "acp_avs_adv:job_adv_all_explicit:v1",
      assets: [{ asset_id: "bg_01", kind: "image" as const, relpath: "assets/bg_plate.jpg", sha256: bgAssetSha }],
      output_spec: {
        ...baseJob.output_spec,
        output_relpath: "outputs/explicit_final.mp4",
        clean_output_relpath: "outputs/explicit_clean.mp4",
        preview_thumbnail_relpath: "outputs/custom_thumb.jpg",
        preview_sheet_relpath: "outputs/sheet.png",
      },
    };
    const allExplicitMeta = writeJobWithStamp("work/all_explicit_job.json", allExplicitJob);
    assert.equal(allExplicitMeta.digests["asset:bg_01"], bgAssetSha);
    const explicitFinalBytes = remuxMp4WithComment(fx.finalMp4Path, join(workspace, "outputs/explicit_final.mp4"), allExplicitMeta.planStamp);
    const explicitCleanBytes = remuxMp4WithComment(fx.cleanMp4Path, join(workspace, "outputs/explicit_clean.mp4"), allExplicitMeta.cleanStamp);
    const customThumbBytes = makeSolidJpeg(join(workspace, "outputs/custom_thumb.jpg"), "0x993322");
    const allExplicitArtifacts = [
      fileEntry("final_mv", "outputs/explicit_final.mp4", explicitFinalBytes, { plan_stamp: allExplicitMeta.planStamp }),
      fileEntry("clean_mv", "outputs/explicit_clean.mp4", explicitCleanBytes, { plan_stamp: allExplicitMeta.cleanStamp }),
      fileEntry("preview_thumbnail", "outputs/custom_thumb.jpg", customThumbBytes),
      fileEntry("contact_sheet", "outputs/sheet.png", sheetPngBytes),
    ];

    // Adversarial: missing asset:<id> and tampered asset:<id> in input_digests rejected with zero extra writes
    const rowsBeforeAssetsAdv = countRows();
    for (const [label, digests] of [
      ["missing asset:bg_01", { job: allExplicitMeta.sha, audio: normSha, music_timeline: timelineSha }],
      ["tampered asset:bg_01", { job: allExplicitMeta.sha, audio: normSha, music_timeline: timelineSha, "asset:bg_01": "0".repeat(64) }],
    ] as const) {
      await assert.rejects(
        () => ingestAvsReceipt({
          runtime,
          projectId: project.project_id,
          workspaceDir: workspace,
          runTag: "adv_asset_reject",
          jobRelpath: "work/all_explicit_job.json",
          timeline,
          timelineSha256: timelineSha,
          receiptRaw: makeOkReceipt(allExplicitJob, allExplicitMeta.sha, allExplicitArtifacts, { ...digests }),
          cliExitCode: 0,
          verifyMedia: true,
        }),
        (err: unknown) => err instanceof AvsReceiptIngestError && err.reason === "PLAN_STAMP_MISMATCH",
        `expected PLAN_STAMP_MISMATCH for ${label}`,
      );
      assert.deepEqual(countRows(), rowsBeforeAssetsAdv);
    }

    // Positive ingest WITH job.assets[] and all explicit preview paths
    const allExplicitRes = await ingestAvsReceipt({
      runtime,
      projectId: project.project_id,
      workspaceDir: workspace,
      runTag: "adv_all_explicit",
      jobRelpath: "work/all_explicit_job.json",
      timeline,
      timelineSha256: timelineSha,
      receiptRaw: makeOkReceipt(allExplicitJob, allExplicitMeta.sha, allExplicitArtifacts, allExplicitMeta.digests),
      cliExitCode: 0,
      verifyMedia: true,
    });
    assert.equal(allExplicitRes.status, "ok");
    assert.equal(allExplicitRes.registered_materials.find(m => m.role === "preview_thumbnail")?.relpath, "outputs/custom_thumb.jpg");
    assert.equal(allExplicitRes.registered_materials.find(m => m.role === "contact_sheet")?.relpath, "outputs/sheet.png");

    // Adversarial: on-disk asset file tampered -> ARTIFACT_HASH_MISMATCH with zero extra writes
    const rowsAfterExplicit = countRows();
    writeFileSync(join(workspace, "assets/bg_plate.jpg"), Buffer.concat([bgAssetBytes, Buffer.from([0x00])]));
    try {
      await assert.rejects(
        () => ingestAvsReceipt({
          runtime,
          projectId: project.project_id,
          workspaceDir: workspace,
          runTag: "adv_asset_disk_tamper",
          jobRelpath: "work/all_explicit_job.json",
          timeline,
          timelineSha256: timelineSha,
          receiptRaw: makeOkReceipt(allExplicitJob, allExplicitMeta.sha, allExplicitArtifacts, allExplicitMeta.digests),
          cliExitCode: 0,
          verifyMedia: true,
        }),
        (err: unknown) => err instanceof AvsReceiptIngestError && err.reason === "ARTIFACT_HASH_MISMATCH",
      );
      assert.deepEqual(countRows(), rowsAfterExplicit);
    } finally {
      writeFileSync(join(workspace, "assets/bg_plate.jpg"), bgAssetBytes);
    }

    // Positive control 3 (preview combo: thumb explicit only, contact_sheet derived from output_relpath)
    const thumbOnlyJob = {
      ...baseJob,
      job_id: "job_adv_thumb_only",
      idempotency_key: "acp_avs_adv:job_adv_thumb_only:v1",
      output_spec: {
        ...baseJob.output_spec,
        output_relpath: "outputs/thumb_only_final.mp4",
        clean_output_relpath: null,
        preview_thumbnail_relpath: "outputs/only_thumb.jpg",
      },
    };
    const thumbOnlyMeta = writeJobWithStamp("work/thumb_only_job.json", thumbOnlyJob);
    const thumbOnlyFinal = remuxMp4WithComment(fx.finalMp4Path, join(workspace, "outputs/thumb_only_final.mp4"), thumbOnlyMeta.planStamp);
    const onlyThumbBytes = makeSolidJpeg(join(workspace, "outputs/only_thumb.jpg"), "0x448822");
    const thumbOnlySheet = makeSolidJpeg(join(workspace, "outputs/thumb_only_final_contact_sheet.jpg"), "0x228844");
    const thumbOnlyRes = await ingestAvsReceipt({
      runtime,
      projectId: project.project_id,
      workspaceDir: workspace,
      runTag: "adv_thumb_only",
      jobRelpath: "work/thumb_only_job.json",
      timeline,
      timelineSha256: timelineSha,
      receiptRaw: makeOkReceipt(thumbOnlyJob, thumbOnlyMeta.sha, [
        fileEntry("final_mv", "outputs/thumb_only_final.mp4", thumbOnlyFinal, { plan_stamp: thumbOnlyMeta.planStamp }),
        fileEntry("preview_thumbnail", "outputs/only_thumb.jpg", onlyThumbBytes),
        fileEntry("contact_sheet", "outputs/thumb_only_final_contact_sheet.jpg", thumbOnlySheet),
      ]),
      cliExitCode: 0,
      verifyMedia: true,
    });
    assert.equal(thumbOnlyRes.status, "ok");
    assert.equal(thumbOnlyRes.registered_materials.find(m => m.role === "preview_thumbnail")?.relpath, "outputs/only_thumb.jpg");
    assert.equal(thumbOnlyRes.registered_materials.find(m => m.role === "contact_sheet")?.relpath, "outputs/thumb_only_final_contact_sheet.jpg");

    // Positive control 4 (preview combo: buildHybridRenderJobFromTimeline with ONLY final_output_relpath="default/final.mp4")
    const defaultCompiledJob = buildHybridRenderJobFromTimeline({
      job_id: "job_adv_default_paths",
      project_id: "acp_avs_adv",
      idempotency_key: "acp_avs_adv:job_adv_default_paths:v1",
      timeline,
      timeline_relpath: "work/timeline.json",
      timeline_sha256: timelineSha,
      aspect_preset: "9:16",
      fps: 24,
      final_output_relpath: "default/final.mp4",
    });
    assert.equal(defaultCompiledJob.output_spec.clean_output_relpath, undefined);
    assert.equal(defaultCompiledJob.output_spec.preview_thumbnail_relpath, undefined);
    assert.equal(defaultCompiledJob.output_spec.preview_sheet_relpath, undefined);
    assert.deepEqual(validateAgainstDraft202012(SCHEMA_JOB, defaultCompiledJob), []);
    const defaultMeta = writeJobWithStamp("work/default_job.json", defaultCompiledJob);
    const defaultFinal = remuxMp4WithComment(fx.finalMp4Path, join(workspace, "default/final.mp4"), defaultMeta.planStamp);
    const defaultThumb = makeSolidJpeg(join(workspace, "default/final_thumb.jpg"), "0xaa5522");
    const defaultSheet = makeSolidJpeg(join(workspace, "default/final_contact_sheet.jpg"), "0x2255aa");
    const defaultRes = await ingestAvsReceipt({
      runtime,
      projectId: project.project_id,
      workspaceDir: workspace,
      runTag: "adv_default_paths",
      jobRelpath: "work/default_job.json",
      timeline,
      timelineSha256: timelineSha,
      receiptRaw: makeOkReceipt(defaultCompiledJob, defaultMeta.sha, [
        fileEntry("final_mv", "default/final.mp4", defaultFinal, { plan_stamp: defaultMeta.planStamp }),
        fileEntry("preview_thumbnail", "default/final_thumb.jpg", defaultThumb),
        fileEntry("contact_sheet", "default/final_contact_sheet.jpg", defaultSheet),
      ]),
      cliExitCode: 0,
      verifyMedia: true,
    });
    assert.equal(defaultRes.status, "ok");
    assert.equal(defaultRes.registered_materials.find(m => m.role === "preview_thumbnail")?.relpath, "default/final_thumb.jpg");
    assert.equal(defaultRes.registered_materials.find(m => m.role === "contact_sheet")?.relpath, "default/final_contact_sheet.jpg");

    // Positive control 5: valid WebP magic + .webp extension registers image/webp
    const webpJob = {
      ...baseJob,
      job_id: "job_adv_webp",
      idempotency_key: "acp_avs_adv:job_adv_webp:v1",
      output_spec: {
        ...baseJob.output_spec,
        output_relpath: "outputs/webp_final.mp4",
        clean_output_relpath: "outputs/webp_clean.mp4",
        preview_sheet_relpath: "outputs/real_sheet.webp",
      },
    };
    const webpMeta = writeJobWithStamp("work/webp_job.json", webpJob);
    const webpFinal = remuxMp4WithComment(fx.finalMp4Path, join(workspace, "outputs/webp_final.mp4"), webpMeta.planStamp);
    const webpClean = remuxMp4WithComment(fx.cleanMp4Path, join(workspace, "outputs/webp_clean.mp4"), webpMeta.cleanStamp);
    const webpThumb = makeSolidJpeg(join(workspace, "outputs/webp_final_thumb.jpg"), "0x554422");
    const webpRes = await ingestAvsReceipt({
      runtime,
      projectId: project.project_id,
      workspaceDir: workspace,
      runTag: "adv_webp",
      jobRelpath: "work/webp_job.json",
      timeline,
      timelineSha256: timelineSha,
      receiptRaw: makeOkReceipt(webpJob, webpMeta.sha, [
        fileEntry("final_mv", "outputs/webp_final.mp4", webpFinal, { plan_stamp: webpMeta.planStamp }),
        fileEntry("clean_mv", "outputs/webp_clean.mp4", webpClean, { plan_stamp: webpMeta.cleanStamp }),
        fileEntry("preview_thumbnail", "outputs/webp_final_thumb.jpg", webpThumb),
        fileEntry("contact_sheet", "outputs/real_sheet.webp", webpBytes),
      ]),
      cliExitCode: 0,
      verifyMedia: true,
    });
    assert.equal(webpRes.registered_materials.find(m => m.role === "contact_sheet")?.material.mime_type, "image/webp");
    assert.ok(finalBytes.byteLength > 0 && cleanBytes.byteLength > 0 && derivedSheetBytes.byteLength > 0);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
