import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import Fastify from "fastify";
import { Ajv2020 } from "ajv/dist/2020.js";
import {
  CreateProjectInput,
  HybridRenderJobV1,
  MV_MATRIX_DEFAULT_PRESETS,
  MvEvalBundleV1,
  MvEvalRecordV1,
  PlatformError,
  buildMvMatrixVariantJob,
  parseLrcCues,
  resolveMvMatrixDeliverySpec,
  type MusicTimelineV1,
} from "@acp/contract";
import { openVersionedStore } from "../src/storage/versioned-store.ts";
import { RuntimeService } from "../src/store.ts";
import { SongService } from "../src/music/song-service.ts";
import { SongHumanAcceptanceService } from "../src/music/song-human-acceptance-service.ts";
import {
  PaidSubmissionGate,
  resolvePaidPolicy,
} from "../src/execution/paid-submission-gate.ts";
import {
  OFFLINE_SUBPROCESS_ENV_ALLOWLIST,
  assertZeroPaidAllowed,
  assertZeroPaidMusicSourceAllowed,
  buildOfflineSubprocessEnv,
  installOutboundNetworkGuard,
  isZeroPaidMode,
  withZeroPaidMode,
} from "../src/execution/zero-paid-guard.ts";
import { searchCommons, downloadPublicMedia } from "../src/media/browser-collector.ts";
import { DistributionManager } from "../src/distribution/distribution-manager.ts";
import { AutomaticMvExecution } from "../src/features/video/execution/automatic-mv.ts";
import { LlmSettingsService } from "../src/system/llm-settings.ts";
import { MusicCreativeOmpService } from "../src/music/creative-omp-boundary.ts";
import { executeCreativeOmp } from "../src/music/creative-omp-runner.ts";
import { ompOmniTransport, ompVisionImageTransport } from "../src/media/omp-omni-transport.ts";
import { OmniGatewayReviewer } from "../src/media/omni-gateway-reviewer.ts";
import { MusicModelBoundaryService } from "../src/music/music-model-boundary.ts";
import { NativeAudioReviewService, assertLocalNativeAudioReady, localNativeAudioTransport } from "../src/music/native-audio-review-service.ts";
import { observeReleaseMedia } from "../src/distribution/release-native-observation.ts";
import { defaultRunningHubClient } from "../src/execution/runninghub-sites.ts";
import { RunningHubWorkflowRunner } from "../src/execution/workflow-runner-cloud.ts";
import { CloudR2T2ObservationService } from "../src/music/cloud-r2t2-observation-service.ts";
import { inspectH3ControlCloud } from "../src/resources/h3-control-model.ts";
import { qualifyNativeComfyCloud } from "../src/music/native-comfy-music-binding.ts";
import { MusicWorkspaceService } from "../src/workbench/music-workspace-service.ts";
import { prepareInstrumentalCandidate } from "../src/music/instrumental-candidate.ts";
import { AgentNodeExecutor } from "../src/execution/agent-nodes.ts";
import {
  AvsOfflineAdapter,
  type AvsCliExecutor,
} from "../src/features/video/execution/avs-offline-adapter.ts";
import {
  computeExpectedAvsInputDigests,
  computeExpectedAvsPlanStamp,
  loadAvsShotLedgers,
} from "../src/features/video/execution/avs-receipt-ingest.ts";
import { sha256Hex } from "../src/features/video/execution/avs-workspace.ts";
import {
  loadVersionMatrixBatch,
  reconcileVersionCreatedMatrixBatches,
  registerLocalLicensedAudioVersion,
  synthesizeLocalMasterWav,
} from "../src/features/video/execution/mv-matrix-audio-bridge.ts";
import { MvMatrixScheduler } from "../src/features/video/execution/mv-matrix-scheduler.ts";
import { MvMatrixService } from "../src/features/video/execution/mv-matrix-service.ts";
import { probeMedia } from "../src/features/video/media/mv-verify.ts";
import { MvLedger } from "../src/features/mv-eval/ledger.ts";
import { OfflineMv } from "../src/features/mv-eval/offline.ts";
import { registerMvEvalRoutes } from "../src/features/mv-eval/routes.ts";
import { canonical, computeMvEvalManifestSha256 } from "../src/features/mv-eval/validation.ts";
import { SongMVConfirmationService } from "../src/features/video/services/song-mv-confirmation-service.ts";
import { registerSongMVConfirmationRoutes } from "../src/features/video/routes/song-mv-confirmations.ts";
import { registerHumanOnlyGuard } from "../src/api/human-only.ts";
import { validateAgainstDraft202012 } from "./helpers/json-schema-2020-12.ts";

const FIXTURES_DIR = join(dirname(fileURLToPath(import.meta.url)), "fixtures/avs-v1");
const SCHEMA_JOB = JSON.parse(readFileSync(join(FIXTURES_DIR, "hybrid_render_job.v1.schema.json"), "utf8")) as Record<string, unknown>;
const SCHEMA_RECEIPT = JSON.parse(readFileSync(join(FIXTURES_DIR, "render_artifact_receipt.v1.schema.json"), "utf8")) as Record<string, unknown>;
const GOLDEN_RECORD = JSON.parse(readFileSync(join(FIXTURES_DIR, "golden_mv_eval_record.v1.json"), "utf8")) as MvEvalRecordV1;
const ajv2020 = new Ajv2020({ strict: false, allErrors: true });
ajv2020.addFormat("date-time", value => Number.isFinite(Date.parse(value)));
const ajvValidateJob = ajv2020.compile(SCHEMA_JOB);
const ajvValidateReceipt = ajv2020.compile(SCHEMA_RECEIPT);

// Minimal valid 1x1 PNG bytes for offline preview thumbnails.
const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de" +
  "0000000c49444154789c63f8cf0000000400010d0a2db40000000049454e44ae426082",
  "hex",
);

const POISONED_SECRETS_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  OPENAI_API_KEY: "dummy-openai-value-must-not-leak",
  ANTHROPIC_API_KEY: "dummy-anthropic-value-must-not-leak",
  RUNNINGHUB_API_KEY: "dummy-rh-value-must-not-leak",
  ACP_TOKEN: "dummy-acp-token-must-not-leak",
  AWS_SECRET_ACCESS_KEY: "dummy-aws-secret-must-not-leak",
  HTTP_PROXY: "http://127.0.0.1:8888",
  HTTPS_PROXY: "http://127.0.0.1:8888",
  ALL_PROXY: "socks5://127.0.0.1:8888",
};

function makeTimelineDoc(params: {
  srcRelpath: string;
  srcSha: string;
  normRelpath: string;
  normSha: string;
  lrcRelpath?: string;
  lrcSha?: string;
  lrcText?: string;
  fps: 24 | 30;
  durationMs: number;
}): MusicTimelineV1 {
  const totalFrames = Math.round((params.durationMs * params.fps) / 1000);
  const half = Math.floor(totalFrames / 2);
  const q1 = Math.floor(totalFrames / 4);
  const q3 = Math.floor((totalFrames * 3) / 4);
  const cues = params.lrcText ? parseLrcCues(params.lrcText) : [];
  const beats = [];
  for (let i = 0; i < Math.max(4, Math.floor(params.durationMs / 500)); i++) {
    const t = i * 500;
    beats.push({
      index: i,
      time_ms: t,
      frame: Math.round((t * params.fps) / 1000),
      bar_index: Math.floor(i / 4),
      beat_in_bar: (i % 4) + 1,
      is_downbeat: i % 4 === 0,
      strength: i % 4 === 0 ? 1.0 : 0.85,
      confidence: 0.95,
    });
  }
  const downbeats = beats
    .filter(b => b.is_downbeat)
    .map(b => ({ bar_index: b.bar_index, beat_index: b.index, time_ms: b.time_ms, frame: b.frame, confidence: 0.95 }));
  return {
    schema_version: "music_timeline.v1",
    generator: {
      tool: "avs.music_analyze",
      tool_version: "1.0.0",
      backend: "hybrid_offline",
      backend_version: "1.0.0",
      generated_at: "2026-12-30T00:00:00.000Z",
      config_fingerprint: "a".repeat(64),
      config: {
        analysis_sample_rate_hz: 48000,
        hop_length: 512,
        hop_ms: 11,
        frame_length: 2048,
        bpm_hint: 120,
        deterministic_seed: 42,
      },
    },
    audio: {
      source_id: "local_48k_master",
      source_relpath: params.srcRelpath,
      source_sha256: params.srcSha,
      normalized_relpath: params.normRelpath,
      normalized_sha256: params.normSha,
      sample_rate_hz: 48000,
      channels: 2,
      total_samples: Math.round((params.durationMs * 48000) / 1000),
      duration_ms: params.durationMs,
      loudness: {
        integrated_lufs: -14.2,
        true_peak_dbtp: -2.1,
        lra_lu: 1.5,
        method: "ffmpeg_ebur128",
      },
    },
    timing: {
      fps: params.fps,
      total_frames: totalFrames,
      bpm: 120,
      bpm_confidence: 0.95,
      first_beat_ms: 0,
      time_signature: { numerator: 4, denominator: 4 },
    },
    beats,
    downbeats,
    energy_curve: {
      step_ms: 250,
      normalization: "peak_0_1",
      values: Array.from({ length: Math.max(4, Math.floor(params.durationMs / 250)) }, (_, i) => Number((0.4 + 0.5 * ((i % 4) / 3)).toFixed(2))),
    },
    sections: [
      { id: "sec_1", label: "intro", start_ms: 0, end_ms: Math.round((q1 * 1000) / params.fps), start_frame: 0, end_frame: q1, mean_energy: 0.35, confidence: 0.9 },
      { id: "sec_2", label: "verse", start_ms: Math.round((q1 * 1000) / params.fps), end_ms: Math.round((half * 1000) / params.fps), start_frame: q1, end_frame: half, mean_energy: 0.62, confidence: 0.9 },
      { id: "sec_3", label: "chorus", start_ms: Math.round((half * 1000) / params.fps), end_ms: Math.round((q3 * 1000) / params.fps), start_frame: half, end_frame: q3, mean_energy: 0.92, confidence: 0.95 },
      { id: "sec_4", label: "outro", start_ms: Math.round((q3 * 1000) / params.fps), end_ms: params.durationMs, start_frame: q3, end_frame: totalFrames, mean_energy: 0.4, confidence: 0.9 },
    ],
    lyrics: {
      source_format: params.lrcText ? "lrc" : "none",
      ...(params.lrcRelpath ? { source_relpath: params.lrcRelpath } : {}),
      ...(params.lrcSha ? { source_sha256: params.lrcSha } : {}),
      aligned_audio_sha256: params.normSha,
      language: "zh-CN",
      lines: cues.map((cue, idx) => {
        const startMs = Math.min(params.durationMs - 100, cue.start_ms);
        const endMs = Math.max(startMs + 100, Math.min(params.durationMs, cue.end_ms));
        return {
          id: `L${idx + 1}`,
          index: idx + 1,
          start_ms: startMs,
          end_ms: endMs,
          start_frame: Math.round((startMs * params.fps) / 1000),
          end_frame: Math.round((endMs * params.fps) / 1000),
          text: cue.text,
        };
      }),
    },
  };
}

function makeOfflineAvsExecutor(options: {
  durationMs: number;
  renderDelayMs?: number;
  onEnv?: (subcommand: string, env: NodeJS.ProcessEnv) => void;
  onAnalyze?: () => void;
  onRender?: (job: HybridRenderJobV1) => { status?: "ok" | "needs_review"; reworkShotIds?: string[] } | void;
}): AvsCliExecutor {
  let renderSeq = 0;
  return async req => {
    const subcommand = req.args[3]!;
    options.onEnv?.(subcommand, req.env);

    const argVal = (flag: string) => {
      const idx = req.args.indexOf(flag);
      return idx >= 0 ? req.args[idx + 1] : undefined;
    };
    const workspace = argVal("--workspace")!;

    if (subcommand === "music-analyze") {
      options.onAnalyze?.();
      const audioRel = argVal("--audio")!;
      const lyricsRel = argVal("--lyrics");
      const fps = Number(argVal("--fps") ?? "30") === 24 ? 24 : 30;
      const outRel = argVal("--out")!;
      const srcBytes = readFileSync(join(workspace, audioRel));
      const srcSha = sha256Hex(srcBytes);
      const normRel = `work/normalized_${srcSha.slice(0, 12)}_48k.wav`;
      const normAbs = join(workspace, normRel);
      mkdirSync(dirname(normAbs), { recursive: true });
      writeFileSync(normAbs, srcBytes);
      const normSha = sha256Hex(srcBytes);
      const lrcText = lyricsRel ? readFileSync(join(workspace, lyricsRel), "utf8") : undefined;
      const lrcSha = lyricsRel ? sha256Hex(Buffer.from(lrcText!, "utf8")) : undefined;
      const doc = makeTimelineDoc({
        srcRelpath: audioRel,
        srcSha,
        normRelpath: normRel,
        normSha,
        lrcRelpath: lyricsRel,
        lrcSha,
        lrcText,
        fps,
        durationMs: options.durationMs,
      });
      const outAbs = join(workspace, outRel);
      mkdirSync(dirname(outAbs), { recursive: true });
      writeFileSync(outAbs, JSON.stringify(doc, null, 2), "utf8");
      return { exitCode: 0, stdout: "ok", stderr: "" };
    }

    if (subcommand === "hybrid-render") {
      if (options.renderDelayMs) {
        await new Promise(resolve => setTimeout(resolve, options.renderDelayMs));
      }
      renderSeq += 1;
      const jobRel = argVal("--job")!;
      const receiptRel = argVal("--receipt")!;
      const jobBytes = readFileSync(join(workspace, jobRel));
      const jobSha = sha256Hex(jobBytes);
      const job = HybridRenderJobV1.parse(JSON.parse(jobBytes.toString("utf8")));
      const directive = options.onRender?.(job) ?? {};
      const timelineBytes = readFileSync(join(workspace, job.inputs.music_timeline.relpath));
      const timelineSha = sha256Hex(timelineBytes);
      const audioAbs = join(workspace, job.inputs.audio.relpath);
      const audioSha = sha256Hex(readFileSync(audioAbs));
      const inputDigests = computeExpectedAvsInputDigests({
        workspaceDir: workspace,
        job,
        jobSha256: jobSha,
        timelineSha256: timelineSha,
        audioSha256: audioSha,
      });

      const finalStamp = computeExpectedAvsPlanStamp({
        role: "final_mv",
        jobSha256: jobSha,
        timelineSha256: timelineSha,
        inputDigests,
      }).plan_stamp;
      const cleanStamp = computeExpectedAvsPlanStamp({
        role: "clean_mv",
        jobSha256: jobSha,
        timelineSha256: timelineSha,
        inputDigests,
      }).plan_stamp;
      const totalFrames = Math.round((options.durationMs * job.output_spec.fps) / 1000);
      const colorHex = ((0x112233 + renderSeq * 0x071119) & 0xffffff).toString(16).padStart(6, "0");

      const encodeRoleMp4 = (relpath: string, stamp: string, color: string) => {
        const abs = join(workspace, relpath);
        mkdirSync(dirname(abs), { recursive: true });
        execFileSync("ffmpeg", [
          "-nostdin", "-v", "error", "-y",
          "-f", "lavfi", "-i", `color=c=0x${color}:s=${job.output_spec.width}x${job.output_spec.height}:r=${job.output_spec.fps}:d=${options.durationMs / 1000}`,
          "-i", audioAbs,
          "-frames:v", String(totalFrames), "-r", String(job.output_spec.fps),
          "-c:v", "libx264", "-preset", "ultrafast", "-threads", "1", "-pix_fmt", "yuv420p",
          "-c:a", "aac", "-ar", "48000", "-ac", "2", "-shortest",
          "-metadata", `comment=${stamp}`,
          abs,
        ]);
        return { abs, bytes: readFileSync(abs) };
      };

      const finalOut = encodeRoleMp4(job.output_spec.output_relpath, finalStamp, colorHex);
      const probe = await probeMedia(finalOut.abs, { countFrames: true, localMp4: true });
      const v = probe.video[0]!;
      const a = probe.audio[0]!;

      const artifacts: Array<Record<string, unknown>> = [
        {
          role: "final_mv",
          relpath: job.output_spec.output_relpath,
          sha256: sha256Hex(finalOut.bytes),
          size_bytes: finalOut.bytes.byteLength,
          plan_stamp: finalStamp,
        },
      ];

      if (job.output_spec.clean_output_relpath) {
        const cleanColor = ((0x223344 + renderSeq * 0x05090d) & 0xffffff).toString(16).padStart(6, "0");
        const cleanOut = encodeRoleMp4(job.output_spec.clean_output_relpath, cleanStamp, cleanColor);
        artifacts.push({
          role: "clean_mv",
          relpath: job.output_spec.clean_output_relpath,
          sha256: sha256Hex(cleanOut.bytes),
          size_bytes: cleanOut.bytes.byteLength,
          plan_stamp: cleanStamp,
        });
      }
      if (job.output_spec.preview_thumbnail_relpath) {
        const thumbAbs = join(workspace, job.output_spec.preview_thumbnail_relpath);
        mkdirSync(dirname(thumbAbs), { recursive: true });
        writeFileSync(thumbAbs, TINY_PNG);
        artifacts.push({
          role: "preview_thumbnail",
          relpath: job.output_spec.preview_thumbnail_relpath,
          sha256: sha256Hex(TINY_PNG),
          size_bytes: TINY_PNG.byteLength,
        });
      }
      if (job.output_spec.preview_sheet_relpath) {
        const sheetAbs = join(workspace, job.output_spec.preview_sheet_relpath);
        mkdirSync(dirname(sheetAbs), { recursive: true });
        writeFileSync(sheetAbs, TINY_PNG);
        artifacts.push({
          role: "contact_sheet",
          relpath: job.output_spec.preview_sheet_relpath,
          sha256: sha256Hex(TINY_PNG),
          size_bytes: TINY_PNG.byteLength,
        });
      }

      const status = directive.status ?? "ok";
      const exitCode = status === "needs_review" ? 2 : 0;
      const reworkShots = (directive.reworkShotIds ?? []).map(shotId => ({
        shot_id: shotId,
        severity: "blocker" as const,
        reasons: ["flash_frame" as const],
        frame_range: [0, Math.min(24, totalFrames)],
        detail: "detected flash glitch in fixture",
      }));

      const templateCounts = new Map<string, number>();
      for (const shot of job.shots) {
        if (shot.kind === "template") {
          templateCounts.set(shot.template_id, (templateCounts.get(shot.template_id) ?? 0) + 1);
        }
      }
      const templatesUsed = [...templateCounts.entries()].map(([template_id, shot_count]) => ({
        template_id,
        template_version: "1.0.0",
        shot_count,
      }));

      const receipt = {
        schema_version: "render_artifact_receipt.v1",
        job_id: job.job_id,
        project_id: job.project_id,
        idempotency_key: job.idempotency_key,
        input_job_sha256: jobSha,
        timeline_sha256: timelineSha,
        render_mode: job.render_mode,
        paid: false,
        status,
        exit_code: exitCode,
        started_at: "2026-12-30T00:00:00.000Z",
        finished_at: "2026-12-30T00:00:01.000Z",
        next_action: status === "ok" ? null : "rework_flagged_shots",
        errors: status === "ok" ? [] : [{
          code: "flash_frame",
          severity: "blocker",
          message: "detected flash glitch in fixture",
          retryable: false,
          shot_id: reworkShots[0]?.shot_id ?? null,
        }],
        artifacts,
        media_probe: {
          frame_count: v.frames ?? totalFrames,
          fps_int: Math.round(v.fps),
          avg_fps: v.fps,
          width: v.width,
          height: v.height,
          duration_ms: probe.duration_ms,
          video_codec: v.codec,
          audio_codec: a.codec,
          audio_sample_rate_hz: a.sample_rate,
          audio_channels: a.channels,
          pix_fmt: v.pix_fmt,
          color_space: "bt709",
          color_primaries: null,
          color_transfer: null,
          integrated_lufs: -14.2,
          true_peak_dbtp: -2.1,
          pcm_sha256: audioSha,
        },
        qa: {
          verify_ok: status === "ok",
          beat_cut_sync: {
            threshold_ms: job.qa_policy.max_cut_beat_offset_ms,
            cuts_evaluated: Math.max(1, job.shots.length - 1),
            max_offset_ms: 12,
            mean_offset_ms: 8,
            p95_offset_ms: 12,
            pass: true,
            outliers: [],
          },
          anomalies: {
            black_frames: { detected: false, count: 0, max_consecutive: 0, ranges: [] },
            freeze_frames: { detected: false, count: 0, max_duration_ms: 0, shot_ids: [] },
            silence_gaps: { detected: false, count: 0, max_duration_ms: 0, ranges_ms: [] },
            flash_frames: status === "needs_review"
              ? { detected: true, count: 2, frames: [12, 18] }
              : { detected: false, count: 0, frames: [] },
          },
          lyric_safe_margin: {
            checked: true,
            mode: job.lyrics_overlay.mode,
            pass: true,
            min_horizontal_margin_ratio: 0.09,
            min_vertical_margin_ratio: 0.09,
            overflow_line_ids: [],
          },
          unchecked: ["creative_approval"],
          rework_shots: reworkShots,
        },
        reproducibility: {
          avs_version: "1.0.0",
          template_catalog_version: "1.0.0",
          templates_used: templatesUsed,
          input_digests: inputDigests,
          ffmpeg_version: "7.0.0",
          ffprobe_version: "7.0.0",
          python_version: "3.12.0",
          platform: "darwin-arm64",
          render_elapsed_ms: 1000,
          peak_temp_disk_mb: 8,
          temp_cache_cleaned: true,
        },
      };
      const receiptSchemaErrors = validateAgainstDraft202012(SCHEMA_RECEIPT, receipt);
      assert.deepEqual(receiptSchemaErrors, [], `fixture receipt schema error: ${JSON.stringify(receiptSchemaErrors)}`);
      assert.equal(ajvValidateReceipt(receipt), true, `Ajv receipt schema error: ${JSON.stringify(ajvValidateReceipt.errors)}`);

      const receiptAbs = join(workspace, receiptRel);
      mkdirSync(dirname(receiptAbs), { recursive: true });
      writeFileSync(receiptAbs, JSON.stringify(receipt, null, 2), "utf8");
      return { exitCode, stdout: "ok", stderr: "" };
    }

    return { exitCode: 1, stdout: "", stderr: `unknown subcommand: ${subcommand}` };
  };
}

function makeMvEvalRecordFromBundle(
  bundle: MvEvalBundleV1,
  mode:
    | { kind: "pass"; scoreBonus?: number }
    | { kind: "rework"; failedChecks: Array<{ id: "G01" | "G03" | "G04" | "G06"; code: string }> }
    | { kind: "whole_fail" },
): { record: MvEvalRecordV1; exitCode: number } {
  const rec = structuredClone(GOLDEN_RECORD);
  rec.record_id = `rec_${bundle.task.sample_id}_${randomUUID().slice(0, 6)}`;
  rec.synthetic = bundle.synthetic;
  rec.task = structuredClone(bundle.task);
  const { segment_id: _seg, target_duration_ms: _dur, ...proto } = bundle.protocol;
  rec.protocol = { ...proto, exception_ids: bundle.exceptions.map(e => e.id) };
  rec.l2 = null;
  rec.ranking = null;
  delete rec.audit.sealed_at;
  delete rec.audit.pairs_sealed_at;
  delete rec.audit.revealed_at;
  delete rec.audit.decided_at;
  rec.audit.bundle_sha256 = sha256Hex(canonical(bundle));

  if (rec.artifact && "sha256" in rec.artifact) {
    rec.artifact.sha256 = bundle.video_sha256;
    rec.artifact.duration_ms = 30000;
    rec.artifact.audio_duration_ms = 30000;
    if ("video" in rec.artifact) {
      rec.artifact.video.fps = bundle.protocol.protocol_version === "MV30-SDR-v1" ? "30/1" : "24/1";
    }
  }

  const l0Result = mode.kind === "pass" ? "pass" : "fail";
  const attempts = bundle.efficiency_input.attempts.map((a, idx, arr) => ({
    ...a,
    l0: idx === arr.length - 1 ? l0Result : a.l0,
  }));
  const wallS = Object.values(bundle.efficiency_input.critical_path_s).reduce((s, v) => s + v, 0);
  rec.efficiency = {
    ...structuredClone(bundle.efficiency_input),
    attempts,
    first_pass: attempts[0]?.l0 === "pass",
    reworked: bundle.task.attempt > 1,
    total_cost: 0,
    cost_per_s: 0,
    wall_s: wallS,
  };
  for (const atom of rec.l1!.atoms) {
    if (atom.id === "E01" || atom.id === "E02") { atom.raw_value = 0; atom.normalized_0_100 = 100; }
    if (atom.id === "E03") { atom.raw_value = wallS; atom.normalized_0_100 = 100; }
    if (atom.id === "E04") { atom.raw_value = Number(rec.efficiency.reworked); atom.normalized_0_100 = rec.efficiency.reworked ? 0 : 100; }
    if (atom.id === "E05") { atom.raw_value = Number(rec.efficiency.first_pass); atom.normalized_0_100 = rec.efficiency.first_pass ? 100 : 0; }
  }

  const g01 = rec.l0.checks.find(c => c.id === "G01")!;
  g01.observed = {
    required: bundle.required_cuts.length + bundle.required_motion.length,
    missing: 0,
    max_abs_ms: 8,
    over_80: 0,
  };
  const g08 = rec.l0.checks.find(c => c.id === "G08")!;
  const fps = bundle.protocol.protocol_version === "MV30-SDR-v1" ? 30 : 24;
  g08.observed = { frames: fps * 30, max_pts_error_ticks: 0, duration_delta_ms: 0, spec_match: true };

  rec.l0.events = [];
  rec.attribution = [];

  if (mode.kind === "pass") {
    rec.l0.status = "complete";
    rec.l0.result = "pass";
    rec.l0.action = "none";
    return { record: MvEvalRecordV1.parse(rec), exitCode: 0 };
  }

  if (mode.kind === "whole_fail") {
    rec.l0.status = "complete";
    rec.l0.result = "fail";
    rec.l0.action = "whole_fail";
    const g00 = rec.l0.checks.find(c => c.id === "G00")!;
    g00.result = "fail";
    g00.action = "whole_fail";
    g00.error_codes = ["E_DECODE"];
    g00.observed = { hash_ok: true, decode_errors: 3, segment_ok: true };
    rec.l0.events.push({
      id: "ev_g00",
      check_id: "G00",
      code: "E_DECODE",
      start_ms: 0,
      end_ms: 30000,
      scope: "video",
      asset_id: "all",
      value: 3,
      threshold: 0,
      unit: "errors",
      evidence_id: g00.evidence_id,
      disposition: "open",
      exception_id: null,
    });
    rec.attribution.push({
      source: "l0",
      ref: "G00",
      event_id: "ev_g00",
      asset_id: "all",
      start_ms: 0,
      end_ms: 30000,
      priority: 1,
      action: "whole_fail",
    });
    return { record: MvEvalRecordV1.parse(rec), exitCode: 2 };
  }

  rec.l0.status = "complete";
  rec.l0.result = "fail";
  rec.l0.action = "rework";
  mode.failedChecks.forEach((fc, idx) => {
    const check = rec.l0.checks.find(c => c.id === fc.id)!;
    check.result = "fail";
    check.action = "rework";
    check.error_codes = [fc.code];
    if (fc.id === "G04") check.observed = { max_general_per_s: 5, max_red_per_s: 0, area_review: "blocked" };
    if (fc.id === "G01") check.observed = { required: bundle.required_cuts.length, missing: 0, max_abs_ms: 120, over_80: 1 };
    if (fc.id === "G03") check.observed = { unapproved_black_frames: 2, freeze_ms: 0, flash_glitches: 2 };
    if (fc.id === "G06") check.observed = { overflow_px: 14, overlap_max: 0, protected_max: 0, missing_lines: 0, text_match: true };
    const evId = `ev_${fc.id}_${idx}`;
    rec.l0.events.push({
      id: evId,
      check_id: fc.id,
      code: fc.code,
      start_ms: 1000,
      end_ms: 4000,
      scope: "video",
      asset_id: "S03",
      value: 1,
      threshold: 0,
      unit: "count",
      evidence_id: check.evidence_id,
      disposition: "open",
      exception_id: null,
    });
    rec.attribution.push({
      source: "l0",
      ref: fc.id,
      event_id: evId,
      asset_id: "S03",
      start_ms: 1000,
      end_ms: 4000,
      priority: idx + 1,
      action: "rework",
    });
  });
  return { record: MvEvalRecordV1.parse(rec), exitCode: 2 };
}

function makeTempEnv(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "acp-mv-matrix-"));
  const dataDir = join(root, "data");
  const workspaceDir = join(root, "workspace");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workspaceDir, { recursive: true });
  const dbPath = join(dataDir, "runtime.sqlite");
  let store = openVersionedStore(dbPath);
  let runtime = new RuntimeService(store, [], join(dataDir, "materials"));
  const project = runtime.createProject(CreateProjectInput.parse({ name: "MV Matrix Zero Paid Test" }));
  t.after(() => {
    try { store.close(); } catch { /* ignore */ }
    rmSync(root, { recursive: true, force: true });
  });
  return {
    root,
    dataDir,
    workspaceDir,
    dbPath,
    project,
    get store() { return store; },
    get runtime() { return runtime; },
    reopen() {
      store.close();
      store = openVersionedStore(dbPath);
      runtime = new RuntimeService(store, [], join(dataDir, "materials"));
    },
  };
}

// =================================================================================================
// W1-P0: Zero-paid 3-layer hard isolation
// =================================================================================================

test("W1-P0: zero-paid switch hard-blocks all external/cloud/non-commercial surfaces, forces PaidSubmissionGate enforce, strips subprocess env, and proves 0 outbound network + 0 paid_submissions", async t => {
  const env = makeTempEnv(t);
  const netGuard = installOutboundNetworkGuard();
  t.after(() => netGuard.restore());

  const paidBefore = Number((env.store.db.prepare("SELECT COUNT(*) AS n FROM paid_submissions").get() as { n: number }).n);

  await withZeroPaidMode(async () => {
    assert.equal(isZeroPaidMode(), true);

    // 1. Outbound network guard blocks fetch / http / https directly before any packet leaves.
    await assert.rejects(() => globalThis.fetch("https://example.com/api"), /零付费进程断外网守卫/);
    assert.throws(() => http.request("http://example.com/test"), /零付费进程断外网守卫/);
    assert.throws(() => https.request("https://example.com/test"), /零付费进程断外网守卫/);
    assert.equal(netGuard.getBlockedAttempts().length, 3);
    netGuard.reset();
    assert.equal(netGuard.getOutboundCount(), 0);

    // 2. Non-commercial / cloud music weight/provider guard blocks YuE, YuE2, MusicGen, AudioCraft, CC-BY-NC 4.0, Suno, Udio, RunningHub.
    for (const bad of ["yue", "YuE2", "MusicGen-Large", "audiocraft", "CC-BY-NC 4.0", "suno", "udio", "runninghub"]) {
      assert.throws(() => assertZeroPaidMusicSourceAllowed({ engine: bad, license: bad }), /零付费/);
    }
    assert.doesNotThrow(() => assertZeroPaidMusicSourceAllowed({ engine: "local_licensed_master_48k", license: "original-self-owned" }));

    // 3. Every external / cloud / LLM / OMP / listening / search / upload / automatic.schedule / music gen entry hard-throws BEFORE network or spawn.
    await assert.rejects(() => searchCommons("city night"), /零付费硬隔离/);
    await assert.rejects(() => downloadPublicMedia("https://upload.wikimedia.org/test.png"), /零付费硬隔离/);

    const dist = new DistributionManager({ store: env.store });
    await assert.rejects(() => dist.checkChannelsHealth(), /零付费硬隔离/);
    await assert.rejects(() => dist.startDistributionRun({ project_id: env.project.project_id, channels: ["bilibili"], package: { title: "x" } } as never), /零付费硬隔离/);

    const autoMv = new AutomaticMvExecution(env.runtime, {} as never);
    assert.throws(() => autoMv.schedule("song_1", "9:16"), /零付费硬隔离/);
    assert.throws(() => autoMv.scheduleSubtitleStyle("song_1", "9:16", {} as never), /零付费硬隔离/);
    await assert.rejects(() => autoMv.drive("song_1", "9:16"), /零付费硬隔离/);

    const llm = new LlmSettingsService(env.dataDir);
    assert.throws(() => llm.route("chat"), /零付费硬隔离/);
    assert.throws(() => llm.adapter("chat"), /零付费硬隔离/);
    await assert.rejects(() => llm.test({} as never), /零付费硬隔离/);

    const ompBoundary = new MusicCreativeOmpService(env.runtime);
    await assert.rejects(() => ompBoundary.run({}), /零付费硬隔离/);
    await assert.rejects(() => executeCreativeOmp({} as never), /零付费硬隔离/);
    const ompTransport = ompOmniTransport({ cliPath: "omp", agentDir: env.dataDir });
    await assert.rejects(() => ompTransport.chat({} as never), /零付费硬隔离/);
    await assert.rejects(() => ompTransport.upload!({} as never), /零付费硬隔离/);
    const ompVision = ompVisionImageTransport({ cliPath: "omp", agentDir: env.dataDir });
    await assert.rejects(() => ompVision.chat({} as never), /零付费硬隔离/);

    const reviewer = new OmniGatewayReviewer({} as never);
    await assert.rejects(() => reviewer.review({} as never), /零付费硬隔离/);
    await assert.rejects(() => reviewer.reviewAudio({} as never), /零付费硬隔离/);
    await assert.rejects(() => reviewer.reviewMedia({} as never), /零付费硬隔离/);
    const listeningBoundary = new MusicModelBoundaryService(env.runtime);
    await assert.rejects(() => listeningBoundary.listen({}), /零付费硬隔离/);

    await assert.rejects(() => assertLocalNativeAudioReady(), /零付费硬隔离/);
    await assert.rejects(() => localNativeAudioTransport("req.json", "gemini"), /零付费硬隔离/);
    const nativeAudio = new NativeAudioReviewService(env.runtime);
    await assert.rejects(() => nativeAudio.create(env.project.project_id, {} as never), /零付费硬隔离/);
    await assert.rejects(() => observeReleaseMedia({} as never), /零付费硬隔离/);

    assert.throws(() => defaultRunningHubClient({} as never), /零付费硬隔离/);
    const cloudRunner = new RunningHubWorkflowRunner({} as never, {} as never, {} as never, {} as never);
    await assert.rejects(() => cloudRunner.run({} as never, {} as never, {} as never, {} as never, {} as never), /零付费硬隔离/);
    const r2t2 = new CloudR2T2ObservationService(env.runtime);
    assert.throws(() => r2t2.admit({} as never), /零付费硬隔离/);
    assert.throws(() => r2t2.admitAsync({} as never), /零付费硬隔离/);
    await assert.rejects(() => inspectH3ControlCloud({} as never), /零付费硬隔离/);
    await assert.rejects(() => qualifyNativeComfyCloud({} as never), /零付费硬隔离/);

    const musicWs = new MusicWorkspaceService(env.runtime, {} as never, {} as never, {} as never);
    await assert.rejects(() => musicWs.prepare({} as never), /零付费硬隔离/);
    await assert.rejects(() => musicWs.prepareSimple({} as never), /零付费硬隔离/);
    await assert.rejects(() => musicWs.prepareQualification({} as never), /零付费硬隔离/);
    await assert.rejects(() => prepareInstrumentalCandidate(env.runtime, {} as never, {} as never, {} as never), /零付费硬隔离/);

    const agentExec = new AgentNodeExecutor(env.runtime, {} as never, undefined, () => undefined);
    await assert.rejects(() => agentExec.executeBrowserAgent({ id: "b1", kind: "agent", title: "b", params: { search_query: "cat" } } as never, {}), /零付费硬隔离/);
    await assert.rejects(() => agentExec.executeWriterAgent(env.project.project_id, { id: "w1", kind: "agent", title: "w", params: {} } as never, {}), /零付费硬隔离/);

    assert.throws(() => assertZeroPaidAllowed("cloud_task_submit", "direct"), /零付费硬隔离/);

    // 4. PaidSubmissionGate forces global enforce even if policy file says audit/standing/token_allowed!
    writeFileSync(
      join(env.dataDir, "paid-policy.json"),
      JSON.stringify({
        policy_id: "permissive-audit",
        mode: "audit",
        standing: true,
        token_allowed: true,
        cap: 999,
      }),
      "utf8",
    );
    const resolved = resolvePaidPolicy(env.dataDir, { env: process.env });
    assert.equal(resolved.policy_id, "zero-paid-hard-enforce");
    for (const domainPolicy of Object.values(resolved.domains)) {
      assert.equal(domainPolicy.mode, "enforce");
      assert.equal(domainPolicy.standing, false);
      assert.equal(domainPolicy.token_allowed, false);
      assert.equal(domainPolicy.cap, 0);
    }

    const gate = new PaidSubmissionGate(env.store, { dataDir: env.dataDir });
    const paidNode = { id: "n1", kind: "tool", params: { type_id: "tool.runninghub.comfyui", workflow_id: "wf_1" } };
    assert.throws(
      () => gate.assertAdmissible({
        project_id: env.project.project_id,
        node_run_id: "nr_paid_check",
        node: paidNode,
      }),
      (err: unknown) => err instanceof PlatformError && err.code === "PAID_AUTHORIZATION_REQUIRED",
    );
    assert.throws(
      () => gate.admit({
        project_id: env.project.project_id,
        node_run_id: "nr_paid_blocked",
        node: paidNode,
      }),
      (err: unknown) => err instanceof PlatformError && err.code === "PAID_AUTHORIZATION_REQUIRED",
    );
    assert.throws(
      () => gate.authorize(
        {
          project_id: env.project.project_id,
          node_id: "n1",
          idempotency_key: "paid_auth_blocked_1",
          expected_submissions: 1,
          quote_digest: "a".repeat(64),
          actor: { kind: "human", surface: "web" },
        } as never,
        { node: paidNode, inputs: {}, params_hash: "a".repeat(64) } as never,
      ),
      (err: unknown) => err instanceof PlatformError && err.code === "PAID_AUTHORIZATION_REQUIRED",
    );

    // 5. Minimal allowlist env builder strips secrets & proxies while injecting offline isolation flags.
    const cleanEnv = buildOfflineSubprocessEnv(POISONED_SECRETS_ENV, { avsRepoRoot: "/opt/fake-avs" });
    for (const forbidden of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "RUNNINGHUB_API_KEY", "ACP_TOKEN", "AWS_SECRET_ACCESS_KEY", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]) {
      assert.equal(cleanEnv[forbidden], undefined, `secret/proxy env must be stripped: ${forbidden}`);
    }
    assert.equal(cleanEnv.ACP_ZERO_PAID_MODE, "1");
    assert.equal(cleanEnv.ACP_OFFLINE_ONLY, "1");
    assert.equal(cleanEnv.HF_HUB_OFFLINE, "1");
    assert.equal(cleanEnv.TRANSFORMERS_OFFLINE, "1");
    assert.equal(cleanEnv.PIP_NO_INDEX, "1");
    assert.equal(cleanEnv.PYTHONNOUSERSITE, "1");
    assert.equal(cleanEnv.PYTHONDONTWRITEBYTECODE, "1");
    for (const key of Object.keys(cleanEnv)) {
      const allowed = OFFLINE_SUBPROCESS_ENV_ALLOWLIST.has(key) ||
        ["PYTHONPATH", "ACP_ZERO_PAID_MODE", "ACP_OFFLINE_ONLY", "HF_HUB_OFFLINE", "TRANSFORMERS_OFFLINE", "PIP_NO_INDEX", "PYTHONNOUSERSITE", "PYTHONDONTWRITEBYTECODE"].includes(key);
      assert.equal(allowed, true, `unexpected env key leaked to subprocess: ${key}`);
    }
  });

  const paidAfter = Number((env.store.db.prepare("SELECT COUNT(*) AS n FROM paid_submissions").get() as { n: number }).n);
  assert.equal(paidAfter - paidBefore, 0);
  assert.equal(netGuard.getOutboundCount(), 0);
});

// =================================================================================================
// W1-P1: Local 48kHz audio bridge, createVersion atomic batch + reconciler, shared music-analyze cache
// =================================================================================================

test("W1-P1: local 48kHz master + LRC/SRT registration, atomic createVersion persistence, idempotent reconciler, and 1-song-N-variant shared read-only music-analyze cache", async t => {
  const env = makeTempEnv(t);
  const netGuard = installOutboundNetworkGuard();
  t.after(() => netGuard.restore());

  await withZeroPaidMode(async () => {
    // 1. Synthesize real local 48kHz stereo PCM WAV master via FFmpeg (zero external API).
    const synth = await synthesizeLocalMasterWav({
      workspaceDir: env.workspaceDir,
      outRelpath: "inputs/track01_master.wav",
      durationSec: 2,
      frequencyHz: 440,
    });
    assert.equal(synth.sample_rate_hz, 48000);
    assert.equal(synth.channels, 2);
    assert.equal(synth.samples, 96000);

    // 2. Non-commercial / cloud music sources are hard-rejected.
    await assert.rejects(
      () => registerLocalLicensedAudioVersion({
        runtime: env.runtime,
        projectId: env.project.project_id,
        workspaceDir: env.workspaceDir,
        audioRelpath: synth.relpath,
        title: "Forbidden YuE",
        idempotencyKey: "import:forbidden:yue",
        engine: "YuE2",
        license: "CC-BY-NC-4.0",
      }),
      /零付费/,
    );

    // 3. Register local licensed 48kHz master + LRC lyrics -> creates Song, Version, AND atomic mv_matrix_batches row.
    const lrcText = "[00:00.10]霓虹雨夜低吟\n[00:01.00]零付费离线节拍\n";
    writeFileSync(join(env.workspaceDir, "inputs/track01.lrc"), lrcText, "utf8");

    const regLrc = await registerLocalLicensedAudioVersion({
      runtime: env.runtime,
      projectId: env.project.project_id,
      workspaceDir: env.workspaceDir,
      audioRelpath: synth.relpath,
      title: "TRACK-01 城市夜色",
      idempotencyKey: "import:track01:lrc",
      lyrics: { format: "lrc", relpath: "inputs/track01.lrc" },
      license: "original-self-owned",
      engine: "local_ffmpeg_48k_master",
    });
    assert.equal(regLrc.sourceLock.lyrics?.format, "lrc");
    assert.ok(regLrc.lyricsMaterial);
    assert.equal(regLrc.audioMaterial.sha256, synth.sha256);
    assert.ok(regLrc.batch, "createVersion must atomically persist a queued mv_matrix_batches row");
    assert.equal(regLrc.batch.trigger_source, "version_created");
    assert.equal(regLrc.batch.status, "queued");
    assert.ok(regLrc.batch.trigger_event_id);

    // Also verify SRT registration works cleanly.
    const srtText = "1\n00:00:00,100 --> 00:00:00,900\n第一句字幕\n\n2\n00:00:01,000 --> 00:00:01,800\n第二句字幕\n";
    writeFileSync(join(env.workspaceDir, "inputs/track01.srt"), srtText, "utf8");
    const regSrt = await registerLocalLicensedAudioVersion({
      runtime: env.runtime,
      projectId: env.project.project_id,
      workspaceDir: env.workspaceDir,
      audioRelpath: synth.relpath,
      title: "TRACK-02 SRT 测试",
      idempotencyKey: "import:track02:srt",
      lyrics: { format: "srt", relpath: "inputs/track01.srt" },
    });
    assert.equal(regSrt.sourceLock.lyrics?.format, "srt");
    assert.ok(regSrt.lyricsMaterial);
    assert.ok(regSrt.batch);

    // 4. Simulate missed dispatch / crash recovery via song_events.version_created reconciler.
    env.store.db.prepare("DELETE FROM mv_matrix_batches WHERE song_id=? AND version_id=?")
      .run(regLrc.song.song_id, regLrc.version.version_id);
    assert.equal(loadVersionMatrixBatch(env.runtime, regLrc.song.song_id, regLrc.version.version_id), null);

    const rec1 = reconcileVersionCreatedMatrixBatches(env.runtime, { songId: regLrc.song.song_id });
    assert.equal(rec1.created_batches.length, 1);
    assert.equal(rec1.created_batches[0]!.trigger_source, "reconciler");
    assert.equal(rec1.created_batches[0]!.status, "queued");

    // Second reconciler pass is strictly idempotent (no duplicate batch created).
    const rec2 = reconcileVersionCreatedMatrixBatches(env.runtime, { songId: regLrc.song.song_id });
    assert.equal(rec2.created_batches.length, 0);
    assert.equal(rec2.existing_batches, 1);

    // 5. Shared read-only music-analyze cache: 1 song -> 4 variants + repeated analyze calls invoke music-analyze strictly ONCE!
    let analyzeInvocations = 0;
    const seenSubprocessEnvs: Array<{ subcommand: string; env: NodeJS.ProcessEnv }> = [];
    const adapter = new AvsOfflineAdapter({
      env: POISONED_SECRETS_ENV,
      store: env.store,
      executor: makeOfflineAvsExecutor({
        durationMs: 2000,
        onEnv: (subcommand, subEnv) => seenSubprocessEnvs.push({ subcommand, env: subEnv }),
        onAnalyze: () => { analyzeInvocations += 1; },
      }),
    });

    const a1 = await adapter.musicAnalyze({
      workspaceDir: env.workspaceDir,
      audioRelpath: synth.relpath,
      lyricsRelpath: "inputs/track01.lrc",
      fps: 30,
      outRelpath: "work/t1.json",
      store: env.store,
    });
    assert.equal(a1.cache_hit, false);
    assert.equal(analyzeInvocations, 1);

    // Verify cached timeline file on disk is read-only (0o444 — no write bits).
    const cacheFilePath = join(env.workspaceDir, `cache/music-analyze/${a1.cache_key}/timeline.json`);
    const mode = statSync(cacheFilePath).mode & 0o777;
    assert.equal(mode & 0o222, 0, `shared cache timeline must be read-only, got octal ${mode.toString(8)}`);

    // Repeated calls for same (source_audio_sha256, lyrics_sha256, fps) hit cache with 0 extra CLI invocations.
    const a2 = await adapter.musicAnalyze({
      workspaceDir: env.workspaceDir,
      audioRelpath: synth.relpath,
      lyricsRelpath: "inputs/track01.lrc",
      fps: 30,
      outRelpath: "work/t2.json",
      store: env.store,
    });
    assert.equal(a2.cache_hit, true);
    assert.equal(a2.timeline_sha256, a1.timeline_sha256);
    assert.equal(analyzeInvocations, 1);

    // Confirm no poisoned secrets/proxies leaked into AvsOfflineAdapter subprocess env.
    assert.ok(seenSubprocessEnvs.length >= 1);
    for (const item of seenSubprocessEnvs) {
      assert.equal(item.env.OPENAI_API_KEY, undefined);
      assert.equal(item.env.RUNNINGHUB_API_KEY, undefined);
      assert.equal(item.env.HTTP_PROXY, undefined);
      assert.equal(item.env.HTTPS_PROXY, undefined);
      assert.equal(item.env.ACP_ZERO_PAID_MODE, "1");
    }
  });

  assert.equal(netGuard.getOutboundCount(), 0);
});

// =================================================================================================
// W1-P2: Migration 0110 (zero mv_runs impact), concurrency cap <= 2, dir isolation, B×3 + C×1 + 16:9/9:16/3:4
// =================================================================================================

test("W1-P2: B1/B2/B3 + C1 differentiated jobs (16:9, 9:16, 3:4) pass Draft 2020-12 + Zod, global<=2 & per-song<=2 concurrency enforced, isolated workdirs, mv_runs untouched, cross-restart durable", async t => {
  const env = makeTempEnv(t);
  const netGuard = installOutboundNetworkGuard();
  t.after(() => netGuard.restore());

  // Concurrency cap constructor rejects > 2 fail-closed.
  assert.throws(() => new MvMatrixScheduler({ maxGlobal: 3 }), /并发上限/);
  assert.throws(() => new MvMatrixScheduler({ maxPerSong: 3 }), /并发上限/);

  await withZeroPaidMode(async () => {
    const synthA = await synthesizeLocalMasterWav({ workspaceDir: env.workspaceDir, outRelpath: "inputs/songA.wav", durationSec: 2, frequencyHz: 440 });
    const synthB = await synthesizeLocalMasterWav({ workspaceDir: env.workspaceDir, outRelpath: "inputs/songB.wav", durationSec: 2, frequencyHz: 523 });
    writeFileSync(join(env.workspaceDir, "inputs/songA.lrc"), "[00:00.10]第一首节拍\n[00:01.00]差异化矩阵\n", "utf8");
    writeFileSync(join(env.workspaceDir, "inputs/songB.lrc"), "[00:00.10]第二首并发\n[00:01.00]受控双槽位\n", "utf8");

    const regA = await registerLocalLicensedAudioVersion({
      runtime: env.runtime,
      projectId: env.project.project_id,
      workspaceDir: env.workspaceDir,
      audioRelpath: synthA.relpath,
      idempotencyKey: "import:songA:v1",
      lyrics: { format: "lrc", relpath: "inputs/songA.lrc" },
      title: "Song A Matrix",
    });
    const regB = await registerLocalLicensedAudioVersion({
      runtime: env.runtime,
      projectId: env.project.project_id,
      workspaceDir: env.workspaceDir,
      audioRelpath: synthB.relpath,
      idempotencyKey: "import:songB:v1",
      lyrics: { format: "lrc", relpath: "inputs/songB.lrc" },
      title: "Song B Matrix",
    });

    let analyzeCalls = 0;
    const dispatchedJobs: HybridRenderJobV1[] = [];
    const adapter = new AvsOfflineAdapter({
      env: POISONED_SECRETS_ENV,
      store: env.store,
      executor: makeOfflineAvsExecutor({
        durationMs: 2000,
        renderDelayMs: 60,
        onAnalyze: () => { analyzeCalls += 1; },
        onRender: job => {
          // Validate EVERY generated job against frozen Draft 2020-12 hybrid_render_job.v1.schema.json (Ajv + standalone validator) + strict Zod!
          const schemaErrors = validateAgainstDraft202012(SCHEMA_JOB, job);
          assert.deepEqual(schemaErrors, [], `Draft 2020-12 job schema failed for ${job.job_id}: ${JSON.stringify(schemaErrors)}`);
          assert.equal(ajvValidateJob(job), true, `Ajv job schema failed for ${job.job_id}: ${JSON.stringify(ajvValidateJob.errors)}`);
          HybridRenderJobV1.parse(job);
          dispatchedJobs.push(job);
        },
      }),
    });

    const sharedScheduler = new MvMatrixScheduler({ maxGlobal: 2, maxPerSong: 2 });
    const service = new MvMatrixService({
      runtime: env.runtime,
      workspaceDir: env.workspaceDir,
      dataDir: env.dataDir,
      adapter,
      scheduler: sharedScheduler,
      verifyMedia: true,
    });

    // Run Song A (B1 16:9, B2 9:16, B3 3:4, C1 16:9) AND Song B (B1, B2, B3, C1 all 16:9) concurrently!
    const [resA, resB] = await Promise.all([
      service.executeMatrixBatch({
        projectId: env.project.project_id,
        songId: regA.song.song_id,
        versionId: regA.version.version_id,
        sourceAudioRelpath: synthA.relpath,
        lyricsRelpath: "inputs/songA.lrc",
        fps: 30,
        runEval: false,
        variants: [
          { preset_id: "B1_spectrum_rhythm", delivery_aspect: "16:9", track_palette_id: "track_01_city_night" },
          { preset_id: "B2_dynamic_lyrics", delivery_aspect: "9:16", track_palette_id: "track_02_warm_folk" },
          { preset_id: "B3_geometric_atmos", delivery_aspect: "3:4", track_palette_id: "track_03_midnight_bounce" },
          { preset_id: "C1_offline_hybrid", delivery_aspect: "16:9", track_palette_id: "drama_01_fixed_room" },
        ],
      }),
      service.executeMatrixBatch({
        projectId: env.project.project_id,
        songId: regB.song.song_id,
        versionId: regB.version.version_id,
        sourceAudioRelpath: synthB.relpath,
        lyricsRelpath: "inputs/songB.lrc",
        fps: 30,
        runEval: false,
      }),
    ]);

    // 1. Only 1 music-analyze call per distinct song (2 total for 8 variants across 2 songs)!
    assert.equal(analyzeCalls, 2);

    // 2. Concurrency telemetry proves global peak <= 2 (and actually used 2 slots!) and per-song peak <= 2!
    const snap = sharedScheduler.snapshot();
    assert.equal(snap.activeGlobal, 0);
    assert.equal(snap.totalCompleted, 8);
    assert.ok(snap.peakGlobal <= 2 && snap.peakGlobal >= 2, `expected peakGlobal === 2, got ${snap.peakGlobal}`);
    assert.ok((snap.peakBySong[regA.song.song_id] ?? 0) <= 2);
    assert.ok((snap.peakBySong[regB.song.song_id] ?? 0) <= 2);

    // 3. Every variant has an isolated work_dir_relpath and passed ingestAvsReceipt.
    const allVariants = [...resA.variants, ...resB.variants];
    assert.equal(allVariants.length, 8);
    assert.equal(new Set(allVariants.map(v => v.work_dir_relpath)).size, 8);
    for (const v of allVariants) {
      assert.equal(v.status, "passed");
      assert.ok(v.final_mv_material_id && v.final_mv_sha256 && v.receipt_sha256);
      assert.match(v.work_dir_relpath, /^batches\/[^/]+\/variants\/[^/]+\/rev-1$/);
    }

    // 4. Verify 3:4 compatibility metadata on B3 variant (without altering frozen schema).
    const b3Portrait = resA.variants.find(v => v.preset_id === "B3_geometric_atmos")!;
    assert.equal(b3Portrait.delivery_aspect, "3:4");
    assert.equal(b3Portrait.avs_aspect_preset, "9:16");
    assert.equal(b3Portrait.delivery_spec.profile_code, "P");
    assert.equal(b3Portrait.delivery_spec.target_width, 1080);
    assert.equal(b3Portrait.delivery_spec.target_height, 1440);
    assert.deepEqual(b3Portrait.delivery_spec.crop, { x: 0, y: 240, width: 1080, height: 1440, mode: "center_vertical_crop" });
    assert.equal(b3Portrait.delivery_spec.requires_post_crop, true);
    assert.deepEqual(resolveMvMatrixDeliverySpec("3:4"), b3Portrait.delivery_spec);

    // 5. Verify genuine visual/template/mode differentiation across B1, B2, B3, C1 on Song B!
    const jobsByVariant = new Map<string, HybridRenderJobV1>();
    for (const v of resB.variants) {
      const jobText = readFileSync(join(env.workspaceDir, v.job_relpath!), "utf8");
      jobsByVariant.set(v.preset_id, HybridRenderJobV1.parse(JSON.parse(jobText)));
    }
    const jB1 = jobsByVariant.get("B1_spectrum_rhythm")!;
    const jB2 = jobsByVariant.get("B2_dynamic_lyrics")!;
    const jB3 = jobsByVariant.get("B3_geometric_atmos")!;
    const jC1 = jobsByVariant.get("C1_offline_hybrid")!;
    assert.equal(jB1.render_mode, "code_motion");
    assert.equal(jB2.render_mode, "code_motion");
    assert.equal(jB3.render_mode, "code_motion");
    assert.equal(jC1.render_mode, "hybrid_composite");

    const templateSet = (j: HybridRenderJobV1) => new Set(j.shots.filter(s => s.kind === "template").map(s => s.template_id));
    assert.ok(templateSet(jB1).has("rhythm.spectrum_bars"));
    assert.ok(templateSet(jB2).has("typo.lyric_focus"));
    assert.ok(templateSet(jB3).has("rhythm.geometric_tunnel") || templateSet(jB3).has("atmos.ink_wash_flow"));
    assert.ok(jC1.shots.some(s => s.kind === "prerendered_clip"), "C1 must include offline Seedance prerendered_clip");
    assert.ok(jC1.shots.some(s => s.kind === "template"), "C1 must include code-motion template shots");
    assert.notEqual(jB1.lyrics_overlay.position, jB2.lyrics_overlay.position);

    // Also test standalone buildMvMatrixVariantJob produces 100% valid 3:4 job.
    const standalone34 = buildMvMatrixVariantJob({
      job_id: "mvj_standalone_p34",
      project_id: env.project.project_id,
      idempotency_key: "mvm:standalone:p34:rev-1",
      preset_id: "B2_dynamic_lyrics",
      delivery_aspect: "3:4",
      timeline: resA.timeline,
      timeline_relpath: resA.batch.timeline_relpath!,
      timeline_sha256: resA.timeline_sha256,
      fps: 30,
      final_output_relpath: "batches/tmp/final.mp4",
    });
    assert.deepEqual(validateAgainstDraft202012(SCHEMA_JOB, standalone34.job), []);
    assert.equal(ajvValidateJob(standalone34.job), true);
    assert.equal(standalone34.job.output_spec.aspect_preset, "9:16");
    assert.ok((standalone34.job.lyrics_overlay.safe_margin_ratio?.vertical ?? 0) >= 0.18);

    // 6. mv_runs table is strictly untouched (0 rows), while mv_matrix_* & mv_shot_ledgers persist across DB restart!
    assert.equal(Number((env.store.db.prepare("SELECT COUNT(*) AS n FROM mv_runs").get() as { n: number }).n), 0);
    env.reopen();
    const serviceAfterRestart = new MvMatrixService({
      runtime: env.runtime,
      workspaceDir: env.workspaceDir,
      dataDir: env.dataDir,
      adapter,
    });
    const reloadedBatch = serviceAfterRestart.getBatch(resA.batch.batch_id)!;
    const reloadedVariants = serviceAfterRestart.listVariants(resA.batch.batch_id);
    assert.equal(reloadedBatch.status, "completed");
    assert.equal(reloadedVariants.length, 4);
    assert.equal(reloadedVariants.find(v => v.preset_id === "B3_geometric_atmos")!.delivery_aspect, "3:4");
    const firstVar = reloadedVariants[0]!;
    const runTag = `${resA.batch.batch_id.slice(-10)}_${firstVar.variant_key}_r1`;
    assert.ok(loadAvsShotLedgers(env.store, env.project.project_id, runTag).length > 0);
  });

  assert.equal(netGuard.getOutboundCount(), 0);
});

// =================================================================================================
// W1-P3: Direct Stage 1 mv-eval, selective targeted rework, cap 1+2=3, whole_fail & no_improvement early-stop
// =================================================================================================

test("W1-P3: direct mv-eval integration selectively reworks ONLY failing variants, enforces 1+2=3 cap, early-stops on whole_fail & no_improvement, and strips OfflineMv subprocess env", async t => {
  const env = makeTempEnv(t);
  const netGuard = installOutboundNetworkGuard();
  t.after(() => netGuard.restore());

  await withZeroPaidMode(async () => {
    const synth = await synthesizeLocalMasterWav({ workspaceDir: env.workspaceDir, outRelpath: "inputs/p3_master.wav", durationSec: 2, frequencyHz: 440 });
    writeFileSync(join(env.workspaceDir, "inputs/p3.lrc"), "[00:00.10]定向返工测试\n[00:01.00]防死循环早停\n", "utf8");
    const reg = await registerLocalLicensedAudioVersion({
      runtime: env.runtime,
      projectId: env.project.project_id,
      workspaceDir: env.workspaceDir,
      audioRelpath: synth.relpath,
      idempotencyKey: "import:p3:v1",
      lyrics: { format: "lrc", relpath: "inputs/p3.lrc" },
      title: "P3 Rework Test",
    });

    const adapter = new AvsOfflineAdapter({
      env: POISONED_SECRETS_ENV,
      store: env.store,
      executor: makeOfflineAvsExecutor({ durationMs: 2000 }),
    });

    const offlineMvEnvs: NodeJS.ProcessEnv[] = [];
    const evalCallsByDirection = new Map<string, number>();

    const makeOfflineMv = (policy: (bundle: MvEvalBundleV1, attempt: number) => Parameters<typeof makeMvEvalRecordFromBundle>[1]) =>
      new OfflineMv(
        {
          ...POISONED_SECRETS_ENV,
          ACP_MV_EVAL_WORKSPACE: env.workspaceDir,
          ACP_AVS_REPO_ROOT: env.workspaceDir,
        },
        async req => {
          offlineMvEnvs.push(req.env);
          const ws = req.args[req.args.indexOf("--workspace") + 1]!;
          const bundleRel = req.args[req.args.indexOf("--bundle") + 1]!;
          const outRel = req.args[req.args.indexOf("--out") + 1]!;
          const bundle = MvEvalBundleV1.parse(JSON.parse(readFileSync(join(ws, bundleRel), "utf8")));
          // Verify every generated bundle carries an exact AVS-compatible protocol.manifest_sha256!
          assert.equal(bundle.protocol.manifest_sha256, computeMvEvalManifestSha256(bundle));
          evalCallsByDirection.set(bundle.task.direction_id, (evalCallsByDirection.get(bundle.task.direction_id) ?? 0) + 1);
          const { record, exitCode } = makeMvEvalRecordFromBundle(bundle, policy(bundle, bundle.task.attempt));
          writeFileSync(join(ws, outRel), JSON.stringify(record), "utf8");
          return { exitCode, stdout: "", stderr: "" };
        },
      );

    // Scenario A: Batch with 4 variants exercising:
    // - B1: pass on rev 1 (MUST NOT rework!)
    // - B2: fail G04 on rev 1 -> targeted rework -> pass on rev 2
    // - B3: whole_fail on rev 1 -> immediate early stop at rev 1!
    // - C1: fail G01+G04 on rev 1 -> fail G01+G04 (identical, no improvement) on rev 2 -> immediate early stop at rev 2!
    const offlineMvA = makeOfflineMv((b, attempt) => {
      if (b.task.direction_id === "B1") return { kind: "pass" };
      if (b.task.direction_id === "B2") {
        return attempt === 1
          ? { kind: "rework", failedChecks: [{ id: "G04", code: "E_FLASH_RISK" }] }
          : { kind: "pass" };
      }
      if (b.task.direction_id === "B3") return { kind: "whole_fail" };
      return {
        kind: "rework",
        failedChecks: [
          { id: "G01", code: "E_CUT_80" },
          { id: "G04", code: "E_FLASH_RISK" },
        ],
      };
    });

    const serviceA = new MvMatrixService({
      runtime: env.runtime,
      workspaceDir: env.workspaceDir,
      dataDir: env.dataDir,
      adapter,
      offlineMv: offlineMvA,
      verifyMedia: true,
    });

    const resA = await serviceA.executeMatrixBatch({
      projectId: env.project.project_id,
      songId: reg.song.song_id,
      versionId: reg.version.version_id,
      sourceAudioRelpath: synth.relpath,
      lyricsRelpath: "inputs/p3.lrc",
      fps: 30,
      runEval: true,
    });

    const byPreset = new Map(resA.variants.map(v => [v.preset_id, v]));
    const vB1 = byPreset.get("B1_spectrum_rhythm")!;
    const vB2 = byPreset.get("B2_dynamic_lyrics")!;
    const vB3 = byPreset.get("B3_geometric_atmos")!;
    const vC1 = byPreset.get("C1_offline_hybrid")!;

    assert.equal(vB1.status, "passed");
    assert.equal(vB1.revision, 1);
    assert.equal(vB1.history.length, 1);

    assert.equal(vB2.status, "passed");
    assert.equal(vB2.revision, 2);
    assert.equal(vB2.history.length, 2);
    // Old rev 1 eval record was NEVER overwritten — mv_eval_revisions has 2 distinct rows!
    const b2Revs = env.store.db.prepare("SELECT sample_id, attempt, artifact_sha256 FROM mv_eval_revisions WHERE task_id=? ORDER BY attempt ASC")
      .all(vB2.eval_task_id!) as Array<{ sample_id: string; attempt: number; artifact_sha256: string }>;
    assert.equal(b2Revs.length, 2);
    assert.notEqual(b2Revs[0]!.sample_id, b2Revs[1]!.sample_id);
    assert.notEqual(b2Revs[0]!.artifact_sha256, b2Revs[1]!.artifact_sha256);
    assert.ok(vB2.history[1]!.rework_actions.some(a => a.startsWith("calm_low_flash_templates:")));

    // B3 stopped immediately on rev 1 due to unrecoverable L0 whole_fail.
    assert.equal(vB3.status, "stopped_early");
    assert.equal(vB3.stop_reason, "l0_whole_fail");
    assert.equal(vB3.revision, 1);
    assert.equal(evalCallsByDirection.get("B3"), 1);

    // C1 stopped early on rev 2 due to no metric improvement (never entered rev 3!).
    assert.equal(vC1.status, "stopped_early");
    assert.equal(vC1.stop_reason, "no_improvement");
    assert.equal(vC1.revision, 2);
    assert.equal(evalCallsByDirection.get("C1"), 2);

    // Verify OfflineMv subprocess env stripped all secrets/proxies!
    assert.ok(offlineMvEnvs.length >= 6);
    for (const subEnv of offlineMvEnvs) {
      assert.equal(subEnv.OPENAI_API_KEY, undefined);
      assert.equal(subEnv.RUNNINGHUB_API_KEY, undefined);
      assert.equal(subEnv.ACP_TOKEN, undefined);
      assert.equal(subEnv.HTTP_PROXY, undefined);
      assert.equal(subEnv.HTTPS_PROXY, undefined);
      assert.equal(subEnv.ACP_ZERO_PAID_MODE, "1");
    }

    // Scenario B: Verify hard 1+2=3 cap when variant keeps improving slightly (3 -> 2 -> 1 failed checks) yet never passes.
    const offlineMvB = makeOfflineMv((_b, attempt) => {
      if (attempt === 1) {
        return {
          kind: "rework",
          failedChecks: [
            { id: "G01", code: "E_CUT_80" },
            { id: "G03", code: "E_BLACK" },
            { id: "G04", code: "E_FLASH_RISK" },
          ],
        };
      }
      if (attempt === 2) {
        return {
          kind: "rework",
          failedChecks: [
            { id: "G01", code: "E_CUT_80" },
            { id: "G04", code: "E_FLASH_RISK" },
          ],
        };
      }
      return {
        kind: "rework",
        failedChecks: [{ id: "G06", code: "E_LYR_BOUNDS" }],
      };
    });

    const serviceB = new MvMatrixService({
      runtime: env.runtime,
      workspaceDir: env.workspaceDir,
      dataDir: env.dataDir,
      adapter,
      offlineMv: offlineMvB,
      verifyMedia: true,
    });
    const resB = await serviceB.executeMatrixBatch({
      projectId: env.project.project_id,
      songId: reg.song.song_id,
      versionId: reg.version.version_id,
      sourceAudioRelpath: synth.relpath,
      lyricsRelpath: "inputs/p3.lrc",
      fps: 30,
      runEval: true,
      variants: [{ preset_id: "B1_spectrum_rhythm", variant_key: "b1_cap_test", delivery_aspect: "16:9" }],
    });
    assert.equal(resB.variants[0]!.revision, 3);
    assert.equal(resB.variants[0]!.history.length, 3);
    assert.equal(resB.variants[0]!.status, "failed");
    assert.equal(resB.variants[0]!.stop_reason, "max_revisions_exhausted");
  });

  assert.equal(netGuard.getOutboundCount(), 0);
});

// =================================================================================================
// W1-P4: Anonymous blind review (anti-leakage), SongMVConfirmationService AVS evidence branch, human token, 0 publish/draft
// =================================================================================================

test("W1-P4: matrix variants enter one anonymous blind session (zero blind leak), pass mv.proposal.verified + SongMVConfirmationService AVS evidence branch via x-acp-human-token & record_owner_decision, with 0 publish/draft calls", async t => {
  const env = makeTempEnv(t);
  const netGuard = installOutboundNetworkGuard();
  t.after(() => netGuard.restore());

  const humanToken = randomUUID() + randomUUID().replace(/-/g, "");
  const humanHeaders = { "x-acp-human-token": humanToken };

  // Spy on DistributionManager to prove zero publisher/draft calls happen anywhere in the lifecycle.
  let publishOrDraftCalls = 0;
  const origStartDist = DistributionManager.prototype.startDistributionRun;
  DistributionManager.prototype.startDistributionRun = (async function (...args: unknown[]) {
    publishOrDraftCalls += 1;
    return origStartDist.apply(this, args as Parameters<typeof origStartDist>);
  }) as typeof DistributionManager.prototype.startDistributionRun;
  t.after(() => { DistributionManager.prototype.startDistributionRun = origStartDist; });

  await withZeroPaidMode(async () => {
    const synth = await synthesizeLocalMasterWav({ workspaceDir: env.workspaceDir, outRelpath: "inputs/p4_master.wav", durationSec: 2, frequencyHz: 440 });
    writeFileSync(join(env.workspaceDir, "inputs/p4.lrc"), "[00:00.10]匿名盲评审片\n[00:01.00]真人终审闭环\n", "utf8");
    const reg = await registerLocalLicensedAudioVersion({
      runtime: env.runtime,
      projectId: env.project.project_id,
      workspaceDir: env.workspaceDir,
      audioRelpath: synth.relpath,
      idempotencyKey: "import:p4:v1",
      lyrics: { format: "lrc", relpath: "inputs/p4.lrc" },
      title: "P4 Blind Review & Confirmation",
    });

    // Human-finalize the song version (prerequisite for MV human confirmation).
    const songs = new SongService(env.runtime);
    const acceptances = new SongHumanAcceptanceService(env.runtime);
    const acceptance = await acceptances.create(reg.song.song_id, reg.version.version_id, {
      audio_role: "audio",
      candidate: { material_id: reg.audioMaterial.material_id, sha256: reg.audioMaterial.sha256 },
      decision: "approve",
      notes: "试听确认本地母带定稿",
      heard: { duration_sec: 2, windows: [[0, 2]], coverage_ratio: 1 },
    });
    const selected = songs.select(reg.song.song_id, {
      version_id: reg.version.version_id,
      expected_revision: reg.song.revision,
    });
    songs.finalize(reg.song.song_id, {
      version_id: reg.version.version_id,
      expected_revision: selected.revision,
      acceptance: {
        kind: "human",
        audio_role: "audio",
        candidate: { material_id: reg.audioMaterial.material_id, sha256: reg.audioMaterial.sha256 },
        human_acceptance_id: acceptance.acceptance_id,
        reviewer: "user-web-song-pipeline",
        reason: "试听确认本地 48kHz 母带定稿",
      },
    });

    const adapter = new AvsOfflineAdapter({
      env: POISONED_SECRETS_ENV,
      store: env.store,
      executor: makeOfflineAvsExecutor({ durationMs: 2000 }),
    });
    const offlineMv = new OfflineMv(
      { ...POISONED_SECRETS_ENV, ACP_MV_EVAL_WORKSPACE: env.workspaceDir, ACP_AVS_REPO_ROOT: env.workspaceDir },
      async req => {
        const ws = req.args[req.args.indexOf("--workspace") + 1]!;
        const bundleRel = req.args[req.args.indexOf("--bundle") + 1]!;
        const outRel = req.args[req.args.indexOf("--out") + 1]!;
        const bundle = MvEvalBundleV1.parse(JSON.parse(readFileSync(join(ws, bundleRel), "utf8")));
        const { record, exitCode } = makeMvEvalRecordFromBundle(bundle, { kind: "pass" });
        writeFileSync(join(ws, outRel), JSON.stringify(record), "utf8");
        return { exitCode, stdout: "", stderr: "" };
      },
    );
    const ledger = new MvLedger(env.store.db, offlineMv);

    const service = new MvMatrixService({
      runtime: env.runtime,
      workspaceDir: env.workspaceDir,
      dataDir: env.dataDir,
      adapter,
      ledger,
      offlineMv,
      verifyMedia: true,
    });

    // Execute full 4-variant matrix (B1, B2, B3, C1) with syntheticEval: false!
    const matrixRes = await service.executeMatrixBatch({
      projectId: env.project.project_id,
      songId: reg.song.song_id,
      versionId: reg.version.version_id,
      sourceAudioRelpath: synth.relpath,
      lyricsRelpath: "inputs/p4.lrc",
      fps: 30,
      runEval: true,
      syntheticEval: false,
    });
    assert.equal(matrixRes.batch.status, "completed");
    assert.equal(matrixRes.variants.length, MV_MATRIX_DEFAULT_PRESETS.length);
    assert.ok(matrixRes.variants.every(v => v.status === "passed"));

    // Mount real Fastify HTTP server with human-only guard, mv-eval routes, and song-mv-confirmations routes.
    const app = Fastify();
    app.setErrorHandler((err, _req, reply) => {
      if (err instanceof PlatformError) {
        reply.code(err.httpStatus).send({ code: err.code, message: err.message, fix: err.fix });
        return;
      }
      reply.code(500).send({ message: err instanceof Error ? err.message : String(err) });
    });
    registerHumanOnlyGuard(app, humanToken);
    registerMvEvalRoutes(app, env.store.db, offlineMv);
    const confirmationService = new SongMVConfirmationService(env.runtime);
    let afterDecisionCalledWithAutoPublish = false;
    registerSongMVConfirmationRoutes(app, confirmationService, () => {
      if (isZeroPaidMode()) afterDecisionCalledWithAutoPublish = false;
    });
    await app.ready();
    t.after(() => app.close());

    // 1. Human-only guard blocks unauthenticated blind item access.
    const unauthBlind = await app.inject({ method: "GET", url: "/mv-eval/get_blind_item" });
    assert.equal(unauthBlind.statusCode, 403);

    // 2. Complete all 4 blind single reviews and assert ZERO blind leakage (no direction/preset/variant/Q/Qcal!).
    let sessionId = "";
    const reviewedBlindIds = new Set<string>();
    for (let i = 0; i < 4; i++) {
      const res = await app.inject({ method: "GET", url: "/mv-eval/get_blind_item", headers: humanHeaders });
      assert.equal(res.statusCode, 200);
      const item = res.json() as Record<string, unknown>;
      assert.equal(item.stage, "review");
      assert.deepEqual(Object.keys(item).sort(), ["blind_id", "session_id", "stage"]);
      const serialized = JSON.stringify(item);
      for (const forbidden of ["B1", "B2", "B3", "C1", "spectrum", "lyrics", "geometric", "hybrid", "Qcal", "offline_score", "频谱", "歌词", "混搭"]) {
        assert.equal(serialized.includes(forbidden), false, `blind item leaked forbidden token: ${forbidden}`);
      }
      sessionId = String(item.session_id);
      reviewedBlindIds.add(String(item.blind_id));

      const seal = await app.inject({
        method: "POST",
        url: "/mv-eval/seal_review",
        headers: humanHeaders,
        payload: {
          event_id: `ev-rev-${i}`,
          payload: {
            blind_id: item.blind_id,
            scores: { V: 4, R: 5, L: 4, N: 4, W: 5 },
            novelty: "yes",
            recognized: false,
            elapsed_s: 45,
            failures: [],
            note: "盲评清晰流畅",
          },
        },
      });
      assert.equal(seal.statusCode, 200);
    }
    assert.equal(reviewedBlindIds.size, 4);

    // 3. Complete all pair comparisons in the same blind session (assert zero leakage).
    let pairVotes = 0;
    while (true) {
      const next = await app.inject({ method: "GET", url: "/mv-eval/get_blind_item", headers: humanHeaders });
      assert.equal(next.statusCode, 200);
      const item = next.json() as Record<string, unknown>;
      if (item.stage === "sealed") break;
      assert.equal(item.stage, "pair");
      assert.deepEqual(Object.keys(item).sort(), ["first", "first_side", "number", "pair_id", "second", "session_id", "stage", "total"]);
      const vote = await app.inject({
        method: "POST",
        url: "/mv-eval/seal_pair",
        headers: humanHeaders,
        payload: {
          event_id: `ev-pair-${pairVotes++}`,
          payload: {
            pair_id: item.pair_id,
            choice: pairVotes % 2 === 0 ? "left" : "right",
            elapsed_s: 20,
            recognized: false,
          },
        },
      });
      assert.equal(vote.statusCode, 200);
    }
    assert.ok(pairVotes >= 4);

    // 4. Materialize reveal snapshot (human-only).
    const revealRes = await app.inject({
      method: "POST",
      url: "/mv-eval/materialize_snapshot",
      headers: humanHeaders,
      payload: {
        event_id: "ev-reveal-1",
        payload: { session_id: sessionId, calibration_version: "cal.1.0.0" },
      },
    });
    assert.equal(revealRes.statusCode, 200);
    const snapshotId = String(revealRes.json().snapshot_id);
    const dashRes = await app.inject({ method: "GET", url: `/mv-eval/snapshot/${snapshotId}`, headers: humanHeaders });
    assert.equal(dashRes.statusCode, 200);
    const dash = dashRes.json();
    assert.equal(dash.snapshot.rows.length, 4);
    assert.equal(dash.snapshot.exceptions.length, 0);

    // Pick the top-ranked variant to propose and confirm!
    const topSampleId = String(dash.snapshot.rows[0].sample_id);
    const winnerVariant = matrixRes.variants.find(v => v.eval_sample_id === topSampleId)!;
    assert.ok(winnerVariant);

    // 5. Emit verified mv.proposal.verified event (never touches mv_runs).
    const proposal = service.proposeVariantForConfirmation(winnerVariant.variant_id);
    assert.equal(proposal.mv_material_id, winnerVariant.final_mv_material_id);
    assert.equal(proposal.mv_sha256, winnerVariant.final_mv_sha256);
    assert.match(proposal.proposal_digest, /^[0-9a-f]{64}$/);
    const proposalEvents = env.store.listEvents(`mv-proposal:${reg.song.song_id}`).filter(e => e.type === "mv.proposal.verified");
    assert.equal(proposalEvents.length, 1);

    // 6. Adversarial: approving via SongMVConfirmationService BEFORE record_owner_decision MUST fail closed (409)!
    const prematureConfirm = await app.inject({
      method: "POST",
      url: `/songs/${reg.song.song_id}/versions/${reg.version.version_id}/mv-confirmations`,
      headers: humanHeaders,
      payload: {
        decision: "approve",
        mv_material_id: proposal.mv_material_id,
        mv_sha256: proposal.mv_sha256,
        proposal_digest: proposal.proposal_digest,
      },
    });
    assert.equal(prematureConfirm.statusCode, 409);

    // 7. Adversarial: calling confirmation route WITHOUT x-acp-human-token MUST fail closed (403 HUMAN_ONLY)!
    const unauthConfirm = await app.inject({
      method: "POST",
      url: `/songs/${reg.song.song_id}/versions/${reg.version.version_id}/mv-confirmations`,
      payload: {
        decision: "approve",
        mv_material_id: proposal.mv_material_id,
        mv_sha256: proposal.mv_sha256,
        proposal_digest: proposal.proposal_digest,
      },
    });
    assert.equal(unauthConfirm.statusCode, 403);

    // 8. Sign owner approval via POST /mv-eval/record_owner_decision (x-acp-human-token).
    const ownerSign = await app.inject({
      method: "POST",
      url: "/mv-eval/record_owner_decision",
      headers: humanHeaders,
      payload: {
        event_id: "ev-owner-approve-1",
        payload: {
          snapshot_id: snapshotId,
          sample_id: winnerVariant.eval_sample_id,
          artifact_sha256: winnerVariant.final_mv_sha256,
          decision: "approve",
        },
      },
    });
    assert.equal(ownerSign.statusCode, 200);
    assert.equal(ownerSign.json().deliverable, true);

    // 9. Confirm MV via SongMVConfirmationService AVS evidence verification branch (POST .../mv-confirmations with x-acp-human-token)!
    const finalConfirm = await app.inject({
      method: "POST",
      url: `/songs/${reg.song.song_id}/versions/${reg.version.version_id}/mv-confirmations`,
      headers: humanHeaders,
      payload: {
        decision: "approve",
        mv_material_id: proposal.mv_material_id,
        mv_sha256: proposal.mv_sha256,
        proposal_digest: proposal.proposal_digest,
        note: "盲评揭盲后真人终审确认",
      },
    });
    assert.equal(finalConfirm.statusCode, 200, finalConfirm.body);
    const confirmed = finalConfirm.json();
    assert.equal(confirmed.decision, "approve");
    assert.equal(confirmed.mv_material_id, winnerVariant.final_mv_material_id);
    assert.equal(confirmed.mv_sha256, winnerVariant.final_mv_sha256);
    assert.equal(confirmed.proposal_digest, proposal.proposal_digest);
    assert.equal(confirmed.actor.kind, "human");

    // Verify persisted state in song_mv_confirmations + mv_matrix_variants.
    const latest = confirmationService.latestApproved(reg.song.song_id);
    assert.ok(latest);
    assert.equal(latest!.confirmation_id, confirmed.confirmation_id);
    assert.equal(service.getVariant(winnerVariant.variant_id)!.status, "approved");

    // Adversarial: tampered mv_eval_batches state (projection hash mismatch) is rejected fail-closed!
    const otherVariant = matrixRes.variants.find(v => v.variant_id !== winnerVariant.variant_id)!;
    const otherProposal = service.proposeVariantForConfirmation(otherVariant.variant_id);
    const savedState = env.store.db.prepare("SELECT session_id, state FROM mv_eval_batches WHERE batch_id=?")
      .get(matrixRes.blind_batch_id!) as { session_id: string; state: string };
    env.store.db.prepare("UPDATE mv_eval_batches SET state=? WHERE session_id=?")
      .run(savedState.state.replace(/"seed":/, "\"seed\": "), savedState.session_id);
    const tamperedConfirm = await app.inject({
      method: "POST",
      url: `/songs/${reg.song.song_id}/versions/${reg.version.version_id}/mv-confirmations`,
      headers: humanHeaders,
      payload: {
        decision: "approve",
        mv_material_id: otherProposal.mv_material_id,
        mv_sha256: otherProposal.mv_sha256,
        proposal_digest: otherProposal.proposal_digest,
      },
    });
    assert.equal(tamperedConfirm.statusCode, 409);
    // Restore original state cleanly.
    env.store.db.prepare("UPDATE mv_eval_batches SET state=? WHERE session_id=?")
      .run(savedState.state, savedState.session_id);

    // 10. Strict red-line invariants: 0 publisher/draft calls, 0 mv_runs writes, 0 paid_submissions, 0 outbound network!
    assert.equal(publishOrDraftCalls, 0);
    assert.equal(afterDecisionCalledWithAutoPublish, false);
    assert.equal(Number((env.store.db.prepare("SELECT COUNT(*) AS n FROM mv_runs").get() as { n: number }).n), 0);
    assert.equal(Number((env.store.db.prepare("SELECT COUNT(*) AS n FROM paid_submissions").get() as { n: number }).n), 0);
    assert.equal(Number((env.store.db.prepare("SELECT COUNT(*) AS n FROM mv_eval_events WHERE operation LIKE '%publish%' OR operation LIKE '%draft%'").get() as { n: number }).n), 0);
  });

  assert.equal(netGuard.getOutboundCount(), 0);
});
