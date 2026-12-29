import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  AVS_TEMPLATE_IDS,
  HybridRenderJobV1,
  MVExternalSourceLock,
  MV_OUTLINE_MUSIC,
  MVDirectionPlanV2,
  MusicTimelineV1,
  PutMvStoryboardInput,
  RenderArtifactReceiptV1,
  buildHybridRenderJobFromTimeline,
  compileMvDirectorDraft,
  exportJsonSchema,
  isH3SamplingLength,
  isSafeAvsRelPath,
  type MvDirectorDraft,
  type MvDirectorFacts,
} from "@acp/contract";
import { buildAssemblyVideoFilter } from "../src/features/video/media/mv-assembly.ts";
import { shiftSubtitles } from "../src/features/video/media/mv-subtitles.ts";
import { mvEstimate } from "../src/features/video/services/mv-estimate.ts";
import { isRestartRepeatableLocalNode, prepareNodeExecution } from "../src/execution/node-route.ts";
import { nodeExecutionBackend, nodeProcessingClass } from "../src/execution/processing-placement.ts";
import { validateAgainstDraft202012 } from "./helpers/json-schema-2020-12.ts";

const FIXTURES_DIR = join(dirname(fileURLToPath(import.meta.url)), "fixtures/avs-v1");
const loadJson = (name: string) => JSON.parse(readFileSync(join(FIXTURES_DIR, name), "utf8"));

const SCHEMA_TIMELINE = loadJson("music_timeline.v1.schema.json") as Record<string, unknown>;
const SCHEMA_JOB = loadJson("hybrid_render_job.v1.schema.json") as Record<string, unknown>;
const SCHEMA_RECEIPT = loadJson("render_artifact_receipt.v1.schema.json") as Record<string, unknown>;

const GOLDEN_TIMELINE = loadJson("golden_music_timeline.v1.json") as Record<string, unknown>;
const GOLDEN_JOB = loadJson("golden_hybrid_render_job.v1.json") as Record<string, unknown>;
const GOLDEN_RECEIPT_OK = loadJson("golden_receipt_ok.v1.json") as Record<string, unknown>;
const GOLDEN_RECEIPT_REVIEW = loadJson("golden_receipt_needs_review.v1.json") as Record<string, unknown>;

const SHA_SRC = "1".repeat(64);
const SHA_NORM = "2".repeat(64);
const SHA_LRC = "3".repeat(64);
const SHA_TL = "4".repeat(64);
const SHA_MP4 = "5".repeat(64);
const SHA_IMG = "7".repeat(64);

function sampleTimeline(overrides: Record<string, unknown> = {}) {
  const base = structuredClone(GOLDEN_TIMELINE);
  return { ...base, ...overrides };
}

function sampleJob(overrides: Record<string, unknown> = {}) {
  const base = structuredClone(GOLDEN_JOB);
  return { ...base, ...overrides };
}

function sampleReceiptOk(overrides: Record<string, unknown> = {}) {
  const base = structuredClone(GOLDEN_RECEIPT_OK);
  return { ...base, ...overrides };
}

function sampleReceiptFailed() {
  return {
    schema_version: "render_artifact_receipt.v1" as const,
    job_id: "golden_fail_01",
    project_id: "acp_avs_golden",
    idempotency_key: "acp_avs_golden:golden_fail_01:v1",
    input_job_sha256: null,
    timeline_sha256: null,
    render_mode: "code_motion" as const,
    paid: false,
    status: "failed" as const,
    exit_code: 1 as const,
    started_at: "2026-12-29T13:50:42.000Z",
    finished_at: "2026-12-29T13:50:43.000Z",
    next_action: "inspect_stderr_and_retry",
    errors: [
      {
        code: "ffmpeg_decode_error",
        severity: "blocker" as const,
        message: "ffmpeg exited with status 1",
        retryable: false,
        shot_id: null,
      },
    ],
    artifacts: [],
    media_probe: null,
    qa: {
      verify_ok: false,
      beat_cut_sync: {
        threshold_ms: 80,
        cuts_evaluated: 0,
        max_offset_ms: null,
        mean_offset_ms: null,
        p95_offset_ms: null,
        pass: false,
        outliers: [],
      },
      anomalies: {
        black_frames: { detected: false, count: 0, max_consecutive: 0, ranges: [] },
        freeze_frames: { detected: false, count: 0, max_duration_ms: 0, shot_ids: [] },
        silence_gaps: { detected: false, count: 0, max_duration_ms: 0, ranges_ms: [] },
        flash_frames: { detected: false, count: 0, frames: [] },
      },
      lyric_safe_margin: {
        checked: false,
        mode: "overlay_layer" as const,
        pass: null,
        min_horizontal_margin_ratio: null,
        min_vertical_margin_ratio: null,
        overflow_line_ids: [],
      },
      unchecked: ["media_probe"],
      rework_shots: [],
    },
    reproducibility: {
      avs_version: "0.1.0.dev0",
      template_catalog_version: "1.0.0",
      templates_used: [],
      input_digests: {},
      ffmpeg_version: "9.1",
      ffprobe_version: "9.1",
      python_version: "3.12.16",
      platform: "darwin-arm64",
      render_elapsed_ms: 1000,
      peak_temp_disk_mb: 0,
      temp_cache_cleaned: true,
    },
  };
}

test("v1.0 AVS schemas export strict draft-07 JSON Schema with additionalProperties:false", () => {
  for (const [name, schema] of [
    ["MusicTimelineV1", MusicTimelineV1],
    ["HybridRenderJobV1", HybridRenderJobV1],
    ["RenderArtifactReceiptV1", RenderArtifactReceiptV1],
  ] as const) {
    const doc = exportJsonSchema(schema, { name }) as { $schema: string; $ref: string; definitions: Record<string, any> };
    assert.equal(doc.$schema, "http://json-schema.org/draft-07/schema#");
    assert.equal(doc.$ref, `#/definitions/${name}`);
    assert.equal(doc.definitions[name].additionalProperties, false, `${name} must export additionalProperties: false`);
  }
});

test("bidirectional contract check: all 4 frozen AVS golden JSONs pass Draft 2020-12 and ACP Zod with zero projection", () => {
  assert.deepEqual(validateAgainstDraft202012(SCHEMA_TIMELINE, GOLDEN_TIMELINE), []);
  assert.deepEqual(validateAgainstDraft202012(SCHEMA_JOB, GOLDEN_JOB), []);
  assert.deepEqual(validateAgainstDraft202012(SCHEMA_RECEIPT, GOLDEN_RECEIPT_OK), []);
  assert.deepEqual(validateAgainstDraft202012(SCHEMA_RECEIPT, GOLDEN_RECEIPT_REVIEW), []);

  const tl = MusicTimelineV1.parse(GOLDEN_TIMELINE);
  assert.equal(tl.lyrics.lines.length, 2);
  assert.equal(tl.timing.fps, 24);
  assert.equal(tl.audio.sample_rate_hz, 48000);

  const job = HybridRenderJobV1.parse(GOLDEN_JOB);
  assert.equal(job.paid, false);
  assert.equal(job.project_id, "acp_avs_golden");
  assert.equal(job.shots.length, 2);

  const recOk = RenderArtifactReceiptV1.parse(GOLDEN_RECEIPT_OK);
  assert.equal(recOk.status, "ok");
  assert.equal(recOk.exit_code, 0);
  assert.equal(recOk.qa.beat_cut_sync.cuts_evaluated, 1);
  assert.equal(recOk.reproducibility.temp_cache_cleaned, true);

  const recReview = RenderArtifactReceiptV1.parse(GOLDEN_RECEIPT_REVIEW);
  assert.equal(recReview.status, "needs_review");
  assert.equal(recReview.exit_code, 2);
  assert.equal(recReview.qa.rework_shots.length, 1);
  assert.equal(recReview.qa.rework_shots[0]!.shot_id, "shot_02_chorus");

  const recFail = sampleReceiptFailed();
  assert.deepEqual(validateAgainstDraft202012(SCHEMA_RECEIPT, recFail), []);
  assert.equal(RenderArtifactReceiptV1.parse(recFail).exit_code, 1);
});

test("bidirectional compiler check: buildHybridRenderJobFromTimeline output passes authoritative hybrid_render_job.v1.schema.json", () => {
  const goldenTl = MusicTimelineV1.parse(GOLDEN_TIMELINE);
  const compiledGoldenJob = buildHybridRenderJobFromTimeline({
    job_id: "compiled_golden_01",
    project_id: "acp_avs_golden",
    idempotency_key: "acp_avs_golden:compiled_golden_01:v1",
    timeline: goldenTl,
    timeline_relpath: "work/music_timeline.json",
    timeline_sha256: "30a0224df0b5a0f0c9d3677c9c86d66cb655bff94d07a4c0e10290e0c0b20eac",
    aspect_preset: "16:9",
    final_output_relpath: "outputs/compiled_final.mp4",
    clean_output_relpath: "outputs/compiled_clean.mp4",
  });
  const schemaErrors = validateAgainstDraft202012(SCHEMA_JOB, compiledGoldenJob);
  assert.deepEqual(schemaErrors, [], `compiled job failed authoritative schema: ${JSON.stringify(schemaErrors)}`);
  assert.equal(compiledGoldenJob.paid, false);
  assert.equal(compiledGoldenJob.shots.length, 2);
  for (const shot of compiledGoldenJob.shots) {
    assert.equal(shot.kind, "template");
    if (shot.kind === "template") {
      assert.equal(shot.template_version, "1.0.0");
      assert.equal(shot.params.grain, 0.0);
      assert.ok(shot.params.palette.every(hex => /^#[0-9a-fA-F]{6}$/.test(hex)));
    }
  }

  // Custom no-lyrics 9:16 30fps timeline also passes authoritative schema
  const noLyricsTl = MusicTimelineV1.parse(sampleTimeline({
    timing: { ...(GOLDEN_TIMELINE.timing as Record<string, unknown>), fps: 30, total_frames: 180 },
    sections: [
      { id: "sec_a", label: "verse", start_ms: 0, end_ms: 3000, start_frame: 0, end_frame: 90, mean_energy: 0.4 },
      { id: "sec_b", label: "outro", start_ms: 3000, end_ms: 6000, start_frame: 90, end_frame: 180, mean_energy: 0.2 },
    ],
    lyrics: {
      aligned_audio_sha256: (GOLDEN_TIMELINE.audio as { normalized_sha256: string }).normalized_sha256,
      source_format: "none",
      source_relpath: null,
      source_sha256: null,
      lines: [],
    },
  }));
  const compiledNoLyrics = buildHybridRenderJobFromTimeline({
    job_id: "compiled_9x16_01",
    project_id: "acp_avs_custom",
    idempotency_key: "acp_avs_custom:compiled_9x16_01:v1",
    timeline: noLyricsTl,
    timeline_relpath: "work/custom_timeline.json",
    timeline_sha256: SHA_TL,
    aspect_preset: "9:16",
    fps: 30,
    final_output_relpath: "outputs/custom_final.mp4",
  });
  assert.deepEqual(validateAgainstDraft202012(SCHEMA_JOB, compiledNoLyrics), []);
  assert.equal(compiledNoLyrics.lyrics_overlay?.mode, "none");
  assert.equal(compiledNoLyrics.output_spec.width, 1080);
  assert.equal(compiledNoLyrics.output_spec.height, 1920);
  assert.equal(compiledNoLyrics.output_spec.fps, 30);
});

test("music_timeline.v1 validates exact 7 section labels, if/then lyrics rules, 48kHz normalized hash anchor, and rejects unknowns", () => {
  assert.deepEqual(MV_OUTLINE_MUSIC, ["intro", "verse", "pre_chorus", "chorus", "bridge", "interlude", "outro"]);
  assert.throws(() => MusicTimelineV1.parse(sampleTimeline({ extra_field: 1 })));
  assert.throws(() => MusicTimelineV1.parse(sampleTimeline({
    lyrics: { ...(GOLDEN_TIMELINE.lyrics as Record<string, unknown>), aligned_audio_sha256: SHA_SRC },
  })));
  assert.throws(() => MusicTimelineV1.parse(sampleTimeline({
    lyrics: {
      aligned_audio_sha256: (GOLDEN_TIMELINE.audio as { normalized_sha256: string }).normalized_sha256,
      source_format: "none",
      source_relpath: "inputs/forbidden.lrc",
      source_sha256: null,
      lines: [],
    },
  })));
  assert.throws(() => MusicTimelineV1.parse(sampleTimeline({
    lyrics: {
      aligned_audio_sha256: (GOLDEN_TIMELINE.audio as { normalized_sha256: string }).normalized_sha256,
      source_format: "lrc",
      source_relpath: null,
      source_sha256: null,
      lines: [],
    },
  })));
  assert.throws(() => MusicTimelineV1.parse(sampleTimeline({
    sections: [{ id: "bad", label: "drop", start_ms: 0, end_ms: 6000, start_frame: 0, end_frame: 144, mean_energy: 0.5 }],
  })));

  const extLock = MVExternalSourceLock.parse({
    schema: "mv-external-source-lock-v1",
    source_kind: "external_finished_song",
    locked_at: "2026-12-29T12:00:00Z",
    song_id: "ext_norm",
    title: "Normalized Track",
    human_finalized: false,
    lip_sync_mode: "ambient",
    master: { material_id: "mat_1", sha256: SHA_SRC, format: "mp3", sample_rate_hz: 44100, channels: 2, duration_ms: 4000 },
    normalized_relpath: "work/normalized_48k.wav",
    normalized_sha256: SHA_NORM,
    normalized_sample_rate_hz: 48000,
    lyrics: { format: "lrc", sha256: SHA_LRC, aligned_master_sha256: SHA_NORM, cue_count: 2 },
  });
  assert.equal(extLock.normalized_sha256, SHA_NORM);
  assert.throws(() => MVExternalSourceLock.parse({
    ...extLock,
    lyrics: { format: "lrc", sha256: SHA_LRC, aligned_master_sha256: SHA_SRC, cue_count: 2 },
  }));
});

test("hybrid_render_job.v1 enforces 14-template whitelist, ASCII<=260 POSIX paths, strict params, hex colors, and explicit paid boolean", () => {
  assert.equal(AVS_TEMPLATE_IDS.length, 14);
  for (const templateId of AVS_TEMPLATE_IDS) {
    const job = sampleJob({
      shots: [{
        shot_id: "shot_01",
        kind: "template",
        timing: { mode: "frames", start_frame: 0, end_frame: 144 },
        template_id: templateId,
        template_version: "1.0.0",
        params: { palette: ["#101830", "#7BDFF2"], seed: 7, grain: 0.0 },
      }],
    });
    assert.deepEqual(validateAgainstDraft202012(SCHEMA_JOB, job), []);
    assert.equal(HybridRenderJobV1.parse(job).shots[0]!.kind, "template");
  }

  // Non-whitelisted template rejected
  assert.throws(() => HybridRenderJobV1.parse(sampleJob({
    shots: [{ ...(GOLDEN_JOB.shots as any[])[0], template_id: "custom.exec_shader", timing: { mode: "frames", start_frame: 0, end_frame: 144 } }],
  })));

  // Unsafe paths rejected (including non-ASCII, colon, trailing dot, >260 chars)
  for (const badPath of [
    "/abs/file.mp4",
    "../escape.mp4",
    "a/../b.mp4",
    "C:/win/a.mp4",
    "a:b.mp4",
    "a\\b.mp4",
    "http://example.invalid/a.mp4",
    "https://example.invalid/a.mp4",
    "file:///tmp/a.mp4",
    "./a.mp4",
    "dir/",
    "dir/file.",
    "outputs/中文.mp4",
    `a/${"x".repeat(260)}`,
  ]) {
    assert.equal(isSafeAvsRelPath(badPath), false, `expected unsafe path rejected: ${badPath}`);
  }

  // Executable or unknown keys in params rejected by .strict()
  for (const badKey of ["code", "script", "eval", "command", "ffmpeg_filter", "filter_complex", "python", "extra"]) {
    assert.throws(() => HybridRenderJobV1.parse(sampleJob({
      shots: [{
        ...(GOLDEN_JOB.shots as any[])[0],
        timing: { mode: "frames", start_frame: 0, end_frame: 144 },
        params: { palette: ["#101830"], seed: 1, [badKey]: "bad" },
      }],
    })), `expected forbidden key rejected: ${badKey}`);
  }

  // Non-hex palette color rejected
  assert.throws(() => HybridRenderJobV1.parse(sampleJob({
    shots: [{
      ...(GOLDEN_JOB.shots as any[])[0],
      timing: { mode: "frames", start_frame: 0, end_frame: 144 },
      params: { palette: ["neon_night"], seed: 1 },
    }],
  })));

  // Missing paid, non-boolean paid, paid:true on all 3 render modes rejected
  const noPaid = sampleJob();
  delete (noPaid as Record<string, unknown>).paid;
  assert.throws(() => HybridRenderJobV1.parse(noPaid));
  assert.throws(() => HybridRenderJobV1.parse(sampleJob({ paid: "false" })));
  assert.throws(() => HybridRenderJobV1.parse(sampleJob({ paid: 0 })));
  assert.throws(() => HybridRenderJobV1.parse(sampleJob({ paid: true })));
  for (const mode of ["code_motion", "ai_video", "hybrid_composite"] as const) {
    const badPaidJob = sampleJob({ render_mode: mode, paid: true });
    assert.throws(() => HybridRenderJobV1.parse(badPaidJob), `Zod must reject paid:true for render_mode=${mode}`);
    assert.ok(
      validateAgainstDraft202012(SCHEMA_JOB, badPaidJob).length > 0,
      `Draft 2020-12 must reject paid:true for render_mode=${mode}`,
    );
  }

  // Resolution mismatch, invalid fps, clean === output rejected
  assert.throws(() => HybridRenderJobV1.parse(sampleJob({
    output_spec: { ...(GOLDEN_JOB.output_spec as Record<string, unknown>), aspect_preset: "9:16" },
  })));
  assert.throws(() => HybridRenderJobV1.parse(sampleJob({
    output_spec: { ...(GOLDEN_JOB.output_spec as Record<string, unknown>), fps: 60 },
  })));
  assert.throws(() => HybridRenderJobV1.parse(sampleJob({
    output_spec: {
      ...(GOLDEN_JOB.output_spec as Record<string, unknown>),
      output_relpath: "outputs/same.mp4",
      clean_output_relpath: "outputs/same.mp4",
    },
  })));

  // CustomAssetFont requires non-null font_asset_id
  assert.throws(() => HybridRenderJobV1.parse(sampleJob({
    lyrics_overlay: {
      ...(GOLDEN_JOB.lyrics_overlay as Record<string, unknown>),
      font_family: "CustomAssetFont",
      font_asset_id: null,
    },
  })));
});

test("P1-3: render_artifact_receipt.v1 rejects every internal contradiction when status === ok", () => {
  const baseQa = (GOLDEN_RECEIPT_OK as { qa: Record<string, unknown> }).qa;
  const baseSync = baseQa.beat_cut_sync as Record<string, unknown>;
  const contradictionCases: Array<{ name: string; mutate: (r: Record<string, any>) => void }> = [
    { name: "1. exit_code !== 0", mutate: r => { r.exit_code = 2; } },
    { name: "2. qa.verify_ok === false", mutate: r => { r.qa.verify_ok = false; } },
    { name: "3. qa.beat_cut_sync.pass === false", mutate: r => { r.qa.beat_cut_sync.pass = false; } },
    {
      name: "4. qa.rework_shots non-empty",
      mutate: r => {
        r.qa.rework_shots = [{
          shot_id: "shot_02_chorus",
          severity: "blocker",
          reasons: ["beat_sync_exceeded"],
          frame_range: [72, 144],
          detail: "offbeat",
        }];
      },
    },
    {
      name: "5. errors contains severity=blocker",
      mutate: r => {
        r.errors = [{
          code: "beat_sync_exceeded",
          severity: "blocker",
          message: "blocker present",
          retryable: false,
        }];
      },
    },
    {
      name: "6. artifacts missing role=final_mv",
      mutate: r => {
        r.artifacts = r.artifacts.filter((a: { role: string }) => a.role !== "final_mv");
      },
    },
    {
      name: "7. qa.beat_cut_sync.outliers non-empty with pass=true",
      mutate: r => {
        r.qa.beat_cut_sync.outliers = [{
          shot_id: "shot_02_chorus",
          cut_frame: 75,
          nearest_beat_frame: 72,
          offset_ms: 106,
        }];
      },
    },
    {
      name: "8. qa.beat_cut_sync.max_offset_ms exceeds threshold_ms with pass=true",
      mutate: r => {
        r.qa.beat_cut_sync.max_offset_ms = 81;
      },
    },
    {
      name: "9. qa.beat_cut_sync.max_offset_ms null when cuts_evaluated > 0",
      mutate: r => {
        r.qa.beat_cut_sync.max_offset_ms = null;
      },
    },
    {
      name: "10. qa.lyric_safe_margin.pass false when checked=true",
      mutate: r => {
        r.qa.lyric_safe_margin.pass = false;
      },
    },
    {
      name: "11. qa.lyric_safe_margin.pass null when checked=true",
      mutate: r => {
        r.qa.lyric_safe_margin.pass = null;
      },
    },
    {
      name: "12. qa.lyric_safe_margin.overflow_line_ids non-empty when checked=true",
      mutate: r => {
        r.qa.lyric_safe_margin.overflow_line_ids = ["lyr_001"];
      },
    },
    {
      name: "13. qa.anomalies.black_frames.detected true",
      mutate: r => {
        r.qa.anomalies.black_frames = { detected: true, count: 1, max_consecutive: 1, ranges: [[0, 1]] };
      },
    },
    {
      name: "14. qa.anomalies.freeze_frames.detected true",
      mutate: r => {
        r.qa.anomalies.freeze_frames = { detected: true, count: 1, max_duration_ms: 500, shot_ids: ["shot_01_intro"] };
      },
    },
    {
      name: "15. qa.anomalies.silence_gaps.detected true",
      mutate: r => {
        r.qa.anomalies.silence_gaps = { detected: true, count: 1, max_duration_ms: 500, ranges_ms: [[0, 500]] };
      },
    },
    {
      name: "16. qa.anomalies.flash_frames.detected true",
      mutate: r => {
        r.qa.anomalies.flash_frames = { detected: true, count: 1, frames: [12] };
      },
    },
  ];

  assert.ok(baseSync.pass === true);
  for (const c of contradictionCases) {
    const mutated = sampleReceiptOk() as Record<string, any>;
    c.mutate(mutated);
    assert.throws(() => RenderArtifactReceiptV1.parse(mutated), `expected ok contradiction rejected: ${c.name}`);
  }

  // Zero evaluated cuts with null max_offset_ms and unchecked lyric margin remain valid on status=ok
  const okMinimalQa = sampleReceiptOk() as Record<string, any>;
  okMinimalQa.qa.beat_cut_sync = {
    threshold_ms: 80,
    cuts_evaluated: 0,
    max_offset_ms: null,
    mean_offset_ms: null,
    p95_offset_ms: null,
    pass: true,
    outliers: [],
  };
  okMinimalQa.qa.lyric_safe_margin = {
    checked: false,
    mode: "none",
    pass: null,
    min_horizontal_margin_ratio: null,
    min_vertical_margin_ratio: null,
    overflow_line_ids: [],
  };
  assert.equal(RenderArtifactReceiptV1.parse(okMinimalQa).status, "ok");

  // Warning-only error on ok receipt remains allowed by both Zod and Draft 2020-12
  const withWarning = sampleReceiptOk({
    errors: [{ code: "minor_note", severity: "warning", message: "non-blocking note", retryable: false }],
  });
  assert.equal(RenderArtifactReceiptV1.parse(withWarning).status, "ok");
  assert.deepEqual(validateAgainstDraft202012(SCHEMA_RECEIPT, withWarning), []);
});

test("P2-3: all 4 synced-schema negative cases are rejected by both ACP Zod and Draft 2020-12", () => {
  const cases: Array<{ name: string; schema: Record<string, unknown>; parse: (v: unknown) => unknown; doc: Record<string, unknown> }> = [
    {
      name: "job render_mode=ai_video with paid=true",
      schema: SCHEMA_JOB,
      parse: v => HybridRenderJobV1.parse(v),
      doc: sampleJob({ render_mode: "ai_video", paid: true }),
    },
    {
      name: "job render_mode=hybrid_composite with paid=true",
      schema: SCHEMA_JOB,
      parse: v => HybridRenderJobV1.parse(v),
      doc: sampleJob({ render_mode: "hybrid_composite", paid: true }),
    },
    {
      name: "receipt render_mode=code_motion with paid=true",
      schema: SCHEMA_RECEIPT,
      parse: v => RenderArtifactReceiptV1.parse(v),
      doc: sampleReceiptOk({ render_mode: "code_motion", paid: true }),
    },
    {
      name: "receipt status=ok with errors[].severity=blocker",
      schema: SCHEMA_RECEIPT,
      parse: v => RenderArtifactReceiptV1.parse(v),
      doc: sampleReceiptOk({
        errors: [{ code: "hidden_blocker", severity: "blocker", message: "must fail", retryable: false }],
      }),
    },
  ];
  for (const tc of cases) {
    assert.throws(() => tc.parse(tc.doc), `ACP Zod must reject P2-3 case: ${tc.name}`);
    const schemaErrors = validateAgainstDraft202012(tc.schema, tc.doc);
    assert.ok(schemaErrors.length > 0, `Draft 2020-12 schema must reject P2-3 case: ${tc.name}`);
  }

  // Positive controls: ok + warning passes both, all 4 golden JSONs stay valid
  const okWithWarning = sampleReceiptOk({
    errors: [{ code: "minor_warning", severity: "warning", message: "non-blocking advisory", retryable: false }],
  });
  assert.equal(RenderArtifactReceiptV1.parse(okWithWarning).status, "ok");
  assert.deepEqual(validateAgainstDraft202012(SCHEMA_RECEIPT, okWithWarning), []);
  assert.deepEqual(validateAgainstDraft202012(SCHEMA_TIMELINE, GOLDEN_TIMELINE), []);
  assert.deepEqual(validateAgainstDraft202012(SCHEMA_JOB, GOLDEN_JOB), []);
  assert.deepEqual(validateAgainstDraft202012(SCHEMA_RECEIPT, GOLDEN_RECEIPT_OK), []);
  assert.deepEqual(validateAgainstDraft202012(SCHEMA_RECEIPT, GOLDEN_RECEIPT_REVIEW), []);
});

test("P2-1: all *_ms fields across all three v1 schemas strictly reject floating-point numbers", () => {
  // Receipt *_ms fields
  const receiptFloatMutators: Array<[string, (r: Record<string, any>) => void]> = [
    ["media_probe.duration_ms", r => { r.media_probe.duration_ms = 6000.5; }],
    ["qa.beat_cut_sync.threshold_ms", r => { r.qa.beat_cut_sync.threshold_ms = 80.5; }],
    ["qa.beat_cut_sync.max_offset_ms", r => { r.qa.beat_cut_sync.max_offset_ms = 19.2; }],
    ["qa.beat_cut_sync.mean_offset_ms", r => { r.qa.beat_cut_sync.mean_offset_ms = 19.5; }],
    ["qa.beat_cut_sync.p95_offset_ms", r => { r.qa.beat_cut_sync.p95_offset_ms = 19.8; }],
    ["qa.beat_cut_sync.outliers[].offset_ms", r => {
      r.status = "needs_review";
      r.exit_code = 2;
      r.next_action = "review";
      r.qa.beat_cut_sync.outliers = [{ shot_id: "shot_02_chorus", cut_frame: 75, nearest_beat_frame: 72, offset_ms: 106.4 }];
    }],
    ["qa.anomalies.freeze_frames.max_duration_ms", r => { r.qa.anomalies.freeze_frames.max_duration_ms = 100.1; }],
    ["qa.anomalies.silence_gaps.max_duration_ms", r => { r.qa.anomalies.silence_gaps.max_duration_ms = 50.5; }],
    ["qa.anomalies.silence_gaps.ranges_ms[][0]", r => { r.qa.anomalies.silence_gaps.ranges_ms = [[10.5, 200]]; }],
    ["qa.anomalies.silence_gaps.ranges_ms[][1]", r => { r.qa.anomalies.silence_gaps.ranges_ms = [[10, 200.5]]; }],
    ["reproducibility.render_elapsed_ms", r => { r.reproducibility.render_elapsed_ms = 4532.7; }],
  ];
  for (const [label, mutate] of receiptFloatMutators) {
    const r = sampleReceiptOk() as Record<string, any>;
    mutate(r);
    assert.throws(() => RenderArtifactReceiptV1.parse(r), `expected float rejected for receipt.${label}`);
  }

  // Timeline *_ms fields
  const timelineFloatMutators: Array<[string, (t: Record<string, any>) => void]> = [
    ["generator.config.hop_ms", t => { t.generator.config.hop_ms = 10.5; }],
    ["audio.duration_ms", t => { t.audio.duration_ms = 6000.1; }],
    ["timing.first_beat_ms", t => { t.timing.first_beat_ms = 512.5; }],
    ["beats[].time_ms", t => { t.beats[0].time_ms = 512.3; }],
    ["energy_curve.step_ms", t => { t.energy_curve.step_ms = 10.2; }],
    ["sections[].start_ms", t => { t.sections[0].start_ms = 0.5; }],
    ["lyrics.lines[].end_ms", t => { t.lyrics.lines[0].end_ms = 3000.5; }],
  ];
  for (const [label, mutate] of timelineFloatMutators) {
    const t = sampleTimeline() as Record<string, any>;
    mutate(t);
    assert.throws(() => MusicTimelineV1.parse(t), `expected float rejected for timeline.${label}`);
  }

  // Job *_ms fields
  const jobFloatMutators: Array<[string, (j: Record<string, any>) => void]> = [
    ["qa_policy.max_cut_beat_offset_ms", j => { j.qa_policy.max_cut_beat_offset_ms = 80.5; }],
    ["qa_policy.max_freeze_ms", j => { j.qa_policy.max_freeze_ms = 2500.5; }],
    ["qa_policy.max_silence_ms", j => { j.qa_policy.max_silence_ms = 3000.5; }],
  ];
  for (const [label, mutate] of jobFloatMutators) {
    const j = sampleJob() as Record<string, any>;
    mutate(j);
    assert.throws(() => HybridRenderJobV1.parse(j), `expected float rejected for job.${label}`);
  }
});

test("W2 unlocks avs_code_motion grid, director compiler, storyboard optional RH fields, local routing, and 24/30 fps helpers", () => {
  assert.equal(isH3SamplingLength(30), false);
  assert.equal(isH3SamplingLength(39), true);
  const basePlan = {
    schema_version: 2 as const,
    aspect_ratio: "9:16" as const,
    output_fps: 24 as const,
    audio_sample_rate: 48000 as const,
    time_base: "song_frame_24" as const,
    source: {
      song_id: "s1",
      version_id: "v1",
      master: { material_id: "m", sha256: SHA_NORM, samples: 288000 },
      vocal: { material_id: "v", sha256: SHA_NORM, samples: 288000 },
      instrumental: { material_id: "i", sha256: SHA_NORM, samples: 288000 },
      srt: { sha256: SHA_LRC, aligned_master_sha256: SHA_NORM },
    },
    window: { start_frame: 0, end_frame: 144, scope: "full" as const },
    identity_pack: [],
    brief: "code motion demo",
    premise: "ambient visual",
    engine: "atmosphere" as const,
    motifs: [],
    continuity: [],
    unknowns: [],
    shots: [{
      id: "S01",
      picture: "insert_shot" as const,
      performance: "act" as const,
      audio_mode: "act" as const,
      on_screen: [],
      lyrics: [],
      deliver: { start_frame: 0, end_frame: 144 },
      handles: { head_frames: 0, tail_frames: 0 },
      lip_drive: { track: "none" as const, start_sample: 0, duration_samples: 288000 },
      route: "avs_code_motion" as const,
      template_id: "atmos.starfield_drift" as const,
      template_params: { palette: ["#101830", "#7BDFF2"], seed: 12, density: 0.6 },
      seed: 12,
      keyframe: { route: "supplied" as const, ref: { material_id: "kf1", sha256: SHA_IMG } },
      references: [],
      h3_prompt: { path: "avs/S01.json", sha256: SHA_TL },
      cut_in: { edit_intent: "plain" as const, render: "cut" as const, duration_frames: 0 },
      goal_text: "Ambient drift",
      choice_rationale: "Intro mood",
      creative_freedom: "Palette",
      prohibited_misreadings: [],
    }],
    audio_events: [],
    subtitles: null,
  };
  assert.equal(MVDirectionPlanV2.parse(basePlan).shots[0]!.route, "avs_code_motion");
  assert.throws(() => MVDirectionPlanV2.parse({ ...basePlan, shots: [{ ...basePlan.shots[0], route: "h3_singing_single" }] }));

  const tl = MusicTimelineV1.parse(GOLDEN_TIMELINE);
  const facts: MvDirectorFacts = {
    schema: "mv-director-facts-v1",
    song: { song_id: "s1", version_id: "v1", title: "Demo", bpm: 120, duration_sec: 6 },
    source: basePlan.source,
    window: { start_frame: 0, end_frame: 144, start_sec: 0, end_sec: 6, scope: "full", lyric_lines: [] },
    vocal_envelope: [],
    aspect: "9:16",
    type: "story",
    singer_mode: "scene_only",
    singers: [],
    styles: [],
    notes: "offline",
    limits: { max_shots: 12, min_shot_sec: 1.5, max_shot_sec: 14 },
  };
  const draft: MvDirectorDraft = {
    schema: "mv-director-draft-v1",
    concept: "Rain atmosphere",
    singer_choice: { subject_id: null, reason: "" },
    shots: [
      { id: "S01", start_sec: 0, end_sec: 2, kind: "act", lyric: null, keyframe: { route: "t2i", prompt: "x".repeat(25) }, motion_prompt: "y".repeat(25), camera: "slow push", goal: "Intro mist" },
      { id: "S02", start_sec: 2, end_sec: 4, kind: "act", lyric: null, keyframe: { route: "t2i", prompt: "x".repeat(25) }, motion_prompt: "y".repeat(25), camera: "orbit", goal: "Pulse rings" },
      { id: "S03", start_sec: 4, end_sec: 6, kind: "act", lyric: null, keyframe: { route: "t2i", prompt: "x".repeat(25) }, motion_prompt: "y".repeat(25), camera: "static", goal: "Outro drift" },
    ],
  };
  const compiled = compileMvDirectorDraft(draft, facts, { render_mode: "code_motion", music_timeline: tl });
  assert.ok(compiled.skeleton);
  assert.equal(compiled.code_motion_shots?.length, 3);
  assert.ok(compiled.code_motion_shots!.every(s => (AVS_TEMPLATE_IDS as readonly string[]).includes(s.template_id)));

  // PutMvStoryboardInput allows missing site / runninghub_workflow_id ONLY for code_motion/avs_local
  const sbBase = {
    version_id: "v1",
    plan_digest: SHA_TL,
    plan_version: 1,
    scope: "full" as const,
    duration_seconds: 6,
    run_root: "runs/demo",
    mv_project_id: "proj_1",
    singer: null,
    sample: { width: 1080, height: 1920 },
    shots: [{
      id: "S01",
      picture: "insert_shot" as const,
      performance: "act" as const,
      lip_sync: false,
      start_frame: 0,
      end_frame: 144,
      deliver_frames: 144,
      sampling_frames: 144,
      lyrics: [],
      goal_text: "Ambient",
      has_person: false,
      route: "avs_code_motion" as const,
      template_id: "atmos.horizon_mist" as const,
      template_params: { palette: ["#101830"], seed: 1, grain: 0.0 },
    }],
    lip_sync: { shots: 1, lip_sync_shots: 0, share: 0, warnings: [], shot_warnings: [] },
  };
  assert.equal(PutMvStoryboardInput.parse({ ...sbBase, render_mode: "code_motion", execution_backend: "avs_local" }).execution_backend, "avs_local");
  assert.throws(() => PutMvStoryboardInput.parse(sbBase));
  const est = mvEstimate({ ...sbBase, render_mode: "code_motion", execution_backend: "avs_local", final: { width: 1080, height: 1920 } }, []);
  assert.equal(est.total.expected_coins, 0);
  assert.equal(est.total.max_coins, 0);
  assert.equal(est.unavailable_reason, null);

  // AVS local routing
  const avsNode = {
    id: "n_avs",
    kind: "tool" as const,
    title: "AVS render",
    ports: [],
    params: { type_id: "tool.avs.hybrid_render", render_mode: "code_motion", paid: false },
  };
  assert.equal(nodeProcessingClass(avsNode as any), "local_processing");
  assert.equal(nodeExecutionBackend(avsNode as any), "avs_local");
  assert.equal(prepareNodeExecution(avsNode as any).execution_backend, "avs_local");
  assert.equal(isRestartRepeatableLocalNode(avsNode as any), true);

  // shiftSubtitles and buildAssemblyVideoFilter at 24fps and 30fps
  const srt = "1\n00:00:00,500 --> 00:00:02,000\nHello world\n";
  const sub24 = shiftSubtitles({ srt_text: srt, srt_sha256: SHA_LRC, aligned_master_sha256: SHA_NORM, window: { start_frame: 0, end_frame: 96 }, aspect_ratio: "9:16" });
  const sub30 = shiftSubtitles({ srt_text: srt, srt_sha256: SHA_LRC, aligned_master_sha256: SHA_NORM, window: { start_frame: 0, end_frame: 120 }, aspect_ratio: "9:16", fps: 30 });
  assert.equal(sub24.map.fps, 24);
  assert.equal(sub30.map.fps, 30);
  assert.equal(sub24.map.cues[0]!.clip_start_frame, 12);
  assert.equal(sub30.map.cues[0]!.clip_start_frame, 15);
  const filter30 = buildAssemblyVideoFilter({
    request: {
      schema: "music-mv-assembly-v2",
      purpose: "technical_rehearsal",
      scope: "full",
      aspect_ratio: "9:16",
      fps: 30,
      audio: { path: "audio.wav", sha256: SHA_NORM, start_sample: 0, samples: 192000 },
      segments: [{ id: "S01", source: { path: "s1.mp4", sha256: SHA_MP4 }, head_frames: 0, deliver_frames: 120, tail_frames: 0, crop: { mode: "center" }, transition_in: { render: "cut", duration_frames: 0 } }],
      audio_events: [],
    },
    crops: [{ x: 0, y: 0, width: 1080, height: 1920 }],
  });
  assert.match(filter30, /fps=30/);
});
