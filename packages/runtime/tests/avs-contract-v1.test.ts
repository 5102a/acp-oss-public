import assert from "node:assert/strict";
import { test } from "node:test";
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

const SHA_SRC = "1".repeat(64);
const SHA_NORM = "2".repeat(64);
const SHA_LRC = "3".repeat(64);
const SHA_TL = "4".repeat(64);
const SHA_MP4 = "5".repeat(64);
const SHA_CLEAN = "6".repeat(64);
const SHA_IMG = "7".repeat(64);

function sampleTimeline(overrides: Record<string, unknown> = {}) {
  return {
    schema_version: "music_timeline.v1" as const,
    audio: {
      source_relpath: "inputs/song.mp3",
      source_sha256: SHA_SRC,
      normalized_relpath: "work/normalized_48k.wav",
      normalized_sha256: SHA_NORM,
      sample_rate_hz: 48000 as const,
      channels: 2,
      duration_ms: 4000,
      total_samples: 192000,
      fps: 24 as const,
      total_frames: 96,
    },
    tempo: {
      bpm: 120,
      beat_times_ms: [0, 500, 1000, 1500, 2000, 2500, 3000, 3500],
      downbeat_times_ms: [0, 2000],
    },
    sections: [
      { index: 0, label: "intro" as const, start_ms: 0, end_ms: 2000, start_frame: 0, end_frame: 48, energy: 0.3 },
      { index: 1, label: "chorus" as const, start_ms: 2000, end_ms: 4000, start_frame: 48, end_frame: 96, energy: 0.88 },
    ],
    lyrics: {
      format: "lrc" as const,
      source_relpath: "inputs/song.lrc",
      source_sha256: SHA_LRC,
      aligned_audio_sha256: SHA_NORM,
      cues: [
        { index: 1, start_ms: 500, end_ms: 1900, start_frame: 12, end_frame: 45, text: "First line" },
        { index: 2, start_ms: 2100, end_ms: 3800, start_frame: 50, end_frame: 91, text: "Chorus line" },
      ],
    },
    ...overrides,
  };
}

function sampleJob(overrides: Record<string, unknown> = {}) {
  return {
    schema_version: "hybrid_render_job.v1" as const,
    job_id: "job_avs_01",
    idempotency_key: "avs:demo:01",
    render_mode: "code_motion" as const,
    paid: false,
    timeline_relpath: "work/timeline.json",
    timeline_sha256: SHA_TL,
    audio: {
      normalized_relpath: "work/normalized_48k.wav",
      normalized_sha256: SHA_NORM,
      sample_rate_hz: 48000 as const,
      start_sample: 0,
      duration_samples: 192000,
    },
    fps: 24 as const,
    aspect_preset: "9:16" as const,
    output_spec: {
      width: 1080,
      height: 1920,
      final_output_relpath: "out/final.mp4",
      clean_output_relpath: "out/clean.mp4",
    },
    shots: [
      {
        shot_id: "S01",
        kind: "template" as const,
        start_ms: 0,
        end_ms: 2000,
        start_frame: 0,
        end_frame: 48,
        template_id: "atmos.horizon_mist" as const,
        template_params: { palette: "dawn_amber", intensity: 0.4 },
        seed: 42,
        section_label: "intro" as const,
      },
      {
        shot_id: "S02",
        kind: "template" as const,
        start_ms: 2000,
        end_ms: 4000,
        start_frame: 48,
        end_frame: 96,
        template_id: "rhythm.spectrum_bars" as const,
        template_params: { palette: "neon_night", bars: 32 },
        seed: 99,
        section_label: "chorus" as const,
      },
    ],
    ...overrides,
  };
}

function sampleReceipt(overrides: Record<string, unknown> = {}) {
  return {
    schema_version: "render_artifact_receipt.v1" as const,
    job_id: "job_avs_01",
    idempotency_key: "avs:demo:01",
    status: "ok" as const,
    exit_code: 0 as const,
    render_mode: "code_motion" as const,
    paid: false,
    timeline_sha256: SHA_TL,
    normalized_audio_sha256: SHA_NORM,
    artifacts: [
      { role: "final_mv" as const, relpath: "out/final.mp4", sha256: SHA_MP4, size_bytes: 12345 },
      { role: "clean_mv" as const, relpath: "out/clean.mp4", sha256: SHA_CLEAN, size_bytes: 12000 },
    ],
    media_probe: {
      width: 1080,
      height: 1920,
      fps: 24 as const,
      duration_ms: 4000,
      total_frames: 96,
      video_codec: "h264",
      audio_codec: "aac",
      audio_sample_rate_hz: 48000,
      audio_channels: 2,
      integrated_lufs: -14.2,
      true_peak_dbtp: -1.1,
    },
    qa: {
      beat_cut_sync: {
        threshold_ms: 80,
        max_offset_ms: 20,
        mean_offset_ms: 10,
        cuts_checked: 2,
        cuts_within_threshold: 2,
        passed: true,
        outliers: [],
      },
      anomalies: [],
      lyric_safe_margin: { passed: true, min_margin_ratio: 0.12, required_margin_ratio: 0.08, overflow_cues: 0 },
      rework_shots: [],
      lyrics_overlay_mode: "overlay_layer" as const,
    },
    reproducibility: {
      engine_version: "avs-offline-1.0.0",
      ffmpeg_version: "9.1",
      deterministic_seed: 42,
    },
    ...overrides,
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

test("music_timeline.v1 validates exact 7 section labels, 48kHz normalized hash anchor, and rejects unknowns", () => {
  assert.deepEqual(MV_OUTLINE_MUSIC, ["intro", "verse", "pre_chorus", "chorus", "bridge", "interlude", "outro"]);
  const valid = MusicTimelineV1.parse(sampleTimeline());
  assert.equal(valid.audio.sample_rate_hz, 48000);
  assert.equal(valid.lyrics.aligned_audio_sha256, valid.audio.normalized_sha256);

  // Unknown field rejected
  assert.throws(() => MusicTimelineV1.parse(sampleTimeline({ extra_field: 1 })));
  // Mismatched aligned_audio_sha256 (points to source instead of normalized) rejected
  assert.throws(() => MusicTimelineV1.parse(sampleTimeline({
    lyrics: { ...sampleTimeline().lyrics, aligned_audio_sha256: SHA_SRC },
  })));
  // Unknown section label rejected
  assert.throws(() => MusicTimelineV1.parse(sampleTimeline({
    sections: [{ index: 0, label: "drop", start_ms: 0, end_ms: 4000, start_frame: 0, end_frame: 96 }],
  })));
  // MVExternalSourceLock anchors normalized_sha256 when provided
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

test("hybrid_render_job.v1 enforces 14-template whitelist, safe POSIX paths, no executable keys, overlay_layer default, and resolution/fps", () => {
  assert.equal(AVS_TEMPLATE_IDS.length, 14);
  for (const templateId of AVS_TEMPLATE_IDS) {
    const job = sampleJob({
      shots: [{
        shot_id: "S01",
        kind: "template",
        start_ms: 0,
        end_ms: 4000,
        start_frame: 0,
        end_frame: 96,
        template_id: templateId,
        template_params: {},
        seed: 7,
        ...(templateId === "plate.ken_burns_image" ? { asset_relpath: "assets/cover.png", asset_sha256: SHA_IMG } : {}),
      }],
    });
    const parsed = HybridRenderJobV1.parse(job);
    assert.equal(parsed.lyrics_overlay.mode, "overlay_layer");
  }

  // Non-whitelisted template rejected
  assert.throws(() => HybridRenderJobV1.parse(sampleJob({
    shots: [{ ...sampleJob().shots[0], template_id: "custom.exec_shader", end_ms: 4000, end_frame: 96 }],
  })));

  // Unsafe paths rejected
  for (const badPath of ["/abs/file.mp4", "../escape.mp4", "a/../b.mp4", "C:/win/a.mp4", "a\\b.mp4", "http://example.invalid/a.mp4", "https://example.invalid/a.mp4", "file:///tmp/a.mp4", "./a.mp4", "dir/"]) {
    assert.equal(isSafeAvsRelPath(badPath), false, `expected unsafe path rejected: ${badPath}`);
    assert.throws(() => HybridRenderJobV1.parse(sampleJob({ timeline_relpath: badPath })));
  }

  // Executable keys in template_params rejected
  for (const badKey of ["code", "script", "eval", "command", "ffmpeg_filter", "filter_complex", "python"]) {
    assert.throws(() => HybridRenderJobV1.parse(sampleJob({
      shots: [{ ...sampleJob().shots[0], template_params: { [badKey]: "rm -rf /" }, end_ms: 4000, end_frame: 96 }],
    })), `expected forbidden key rejected: ${badKey}`);
  }

  // Resolution mismatch, invalid fps, clean === final, paid code_motion rejected
  assert.throws(() => HybridRenderJobV1.parse(sampleJob({ aspect_preset: "16:9" })));
  assert.throws(() => HybridRenderJobV1.parse(sampleJob({ fps: 60 })));
  assert.throws(() => HybridRenderJobV1.parse(sampleJob({ paid: true })));
  assert.throws(() => HybridRenderJobV1.parse(sampleJob({
    output_spec: { width: 1080, height: 1920, final_output_relpath: "out/same.mp4", clean_output_relpath: "out/same.mp4" },
  })));
  assert.equal(HybridRenderJobV1.parse(sampleJob({ fps: 30, aspect_preset: "16:9", output_spec: { width: 1920, height: 1080, final_output_relpath: "out/final.mp4" } })).fps, 30);
});

test("render_artifact_receipt.v1 binds exit codes 0/1/2 strictly and blocks silent ok with rework_shots", () => {
  assert.equal(RenderArtifactReceiptV1.parse(sampleReceipt()).exit_code, 0);
  assert.equal(RenderArtifactReceiptV1.parse(sampleReceipt({ status: "needs_review", exit_code: 2, qa: { ...sampleReceipt().qa, rework_shots: ["S02"] } })).exit_code, 2);
  assert.equal(RenderArtifactReceiptV1.parse(sampleReceipt({ status: "failed", exit_code: 1, artifacts: [], media_probe: null, error_message: "ffmpeg exited 1" })).exit_code, 1);

  assert.throws(() => RenderArtifactReceiptV1.parse(sampleReceipt({ status: "ok", exit_code: 2 })));
  assert.throws(() => RenderArtifactReceiptV1.parse(sampleReceipt({ status: "ok", exit_code: 0, qa: { ...sampleReceipt().qa, rework_shots: ["S02"] } })));
  assert.throws(() => RenderArtifactReceiptV1.parse(sampleReceipt({ paid: true })));
  assert.throws(() => RenderArtifactReceiptV1.parse(sampleReceipt({ extra: true })));
});

test("W2 unlocks avs_code_motion grid, director compiler, storyboard optional RH fields, local routing, and 24/30 fps helpers", () => {
  // H3 17k+5 still enforced for h3_singing_single; arbitrary positive frames + 0 handles allowed for avs_code_motion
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
      master: { material_id: "m", sha256: SHA_NORM, samples: 192000 },
      vocal: { material_id: "v", sha256: SHA_NORM, samples: 192000 },
      instrumental: { material_id: "i", sha256: SHA_NORM, samples: 192000 },
      srt: { sha256: SHA_LRC, aligned_master_sha256: SHA_NORM },
    },
    window: { start_frame: 0, end_frame: 96, scope: "full" as const },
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
      deliver: { start_frame: 0, end_frame: 96 },
      handles: { head_frames: 0, tail_frames: 0 },
      lip_drive: { track: "none" as const, start_sample: 0, duration_samples: 192000 },
      route: "avs_code_motion" as const,
      template_id: "atmos.starfield_drift" as const,
      template_params: { density: 0.6 },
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

  // compileMvDirectorDraft in code_motion mode + buildHybridRenderJobFromTimeline
  const tl = MusicTimelineV1.parse(sampleTimeline());
  const facts: MvDirectorFacts = {
    schema: "mv-director-facts-v1",
    song: { song_id: "s1", version_id: "v1", title: "Demo", bpm: 120, duration_sec: 4 },
    source: basePlan.source,
    window: { start_frame: 0, end_frame: 96, start_sec: 0, end_sec: 4, scope: "full", lyric_lines: [] },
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
      { id: "S01", start_sec: 0, end_sec: 1.2, kind: "act", lyric: null, keyframe: { route: "t2i", prompt: "x".repeat(25) }, motion_prompt: "y".repeat(25), camera: "slow push", goal: "Intro mist" },
      { id: "S02", start_sec: 1.2, end_sec: 2.5, kind: "act", lyric: null, keyframe: { route: "t2i", prompt: "x".repeat(25) }, motion_prompt: "y".repeat(25), camera: "orbit", goal: "Pulse rings" },
      { id: "S03", start_sec: 2.5, end_sec: 4, kind: "act", lyric: null, keyframe: { route: "t2i", prompt: "x".repeat(25) }, motion_prompt: "y".repeat(25), camera: "static", goal: "Outro drift" },
    ],
  };
  const compiled = compileMvDirectorDraft(draft, facts, { render_mode: "code_motion", music_timeline: tl });
  assert.ok(compiled.skeleton);
  assert.equal(compiled.code_motion_shots?.length, 3);
  assert.ok(compiled.code_motion_shots!.every(s => (AVS_TEMPLATE_IDS as readonly string[]).includes(s.template_id)));
  const builtJob = buildHybridRenderJobFromTimeline({
    job_id: "job_built",
    idempotency_key: "avs:built:1",
    timeline: tl,
    timeline_relpath: "work/timeline.json",
    timeline_sha256: SHA_TL,
    aspect_preset: "16:9",
    final_output_relpath: "out/final.mp4",
    clean_output_relpath: "out/clean.mp4",
  });
  assert.equal(builtJob.paid, false);
  assert.equal(builtJob.lyrics_overlay.mode, "overlay_layer");

  // PutMvStoryboardInput allows missing site / runninghub_workflow_id ONLY for code_motion/avs_local
  const sbBase = {
    version_id: "v1",
    plan_digest: SHA_TL,
    plan_version: 1,
    scope: "full" as const,
    duration_seconds: 4,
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
      end_frame: 96,
      deliver_frames: 96,
      sampling_frames: 96,
      lyrics: [],
      goal_text: "Ambient",
      has_person: false,
      route: "avs_code_motion" as const,
      template_id: "atmos.horizon_mist" as const,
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
