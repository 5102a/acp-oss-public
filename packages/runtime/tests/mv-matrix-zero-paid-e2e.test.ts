import assert from "node:assert/strict";
import { ChildProcess, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import dns from "node:dns";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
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
  MV_MATRIX_PRESETS,
  MvEvalBundleV1,
  MvEvalRecordV1,
  PlatformError,
  buildMvMatrixVariantJob,
  parseLrcCues,
  planMvMatrixReworkAdjustment,
  resolveMvMatrixDeliverySpec,
  type MusicTimelineV1,
  type MvMatrixStoryPlate,
} from "@acp/contract";
import { openVersionedStore } from "../src/storage/versioned-store.ts";
import { RuntimeService } from "../src/store.ts";
import { SongService } from "../src/music/song-service.ts";
import { SongHumanAcceptanceService } from "../src/music/song-human-acceptance-service.ts";
import {
  PaidSubmissionGate,
  PAID_POLICY_FILE,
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
  normalizeLocalAudioLoudness,
  reconcileVersionCreatedMatrixBatches,
  registerLocalLicensedAudioVersion,
  synthesizeLocalMasterWav,
} from "../src/features/video/execution/mv-matrix-audio-bridge.ts";
import { MvMatrixScheduler, getSharedMvMatrixScheduler } from "../src/features/video/execution/mv-matrix-scheduler.ts";
import { MvMatrixService, buildMvEvalBundleForVariant, measureDiffInkBoxes } from "../src/features/video/execution/mv-matrix-service.ts";
import { createRgbFrameReader, measureLoudness, probeMedia, runTool } from "../src/features/video/media/mv-verify.ts";
import { MvLedger } from "../src/features/mv-eval/ledger.ts";
import { offlineScore } from "../src/features/mv-eval/math.ts";
import type { Session } from "../src/features/mv-eval/session.ts";
import { OfflineMv, redactAndTruncateDiagnostic } from "../src/features/mv-eval/offline.ts";
import { registerMvEvalRoutes } from "../src/features/mv-eval/routes.ts";
import { canonical, checkBundle, computeMvEvalManifestSha256, validateBundle } from "../src/features/mv-eval/validation.ts";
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
      source_relpath: params.lrcRelpath ?? null,
      source_sha256: params.lrcSha ?? null,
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

function lyricSidecar(job: HybridRenderJobV1, timeline: MusicTimelineV1) {
  const { width, height, fps } = job.output_spec;
  return {
    schema_version: "avs.lyrics_layouts.v1", width, height, fps,
    lines: timeline.lyrics.lines.map(({ id, text, start_ms, end_ms }, i) => ({
      line_id: id, start_ms, end_ms, text,
      plate: [100 + i, 700, 900, 780],
      glyphs: Array.from(text, (_, n) => [120 + 36 * n, 720 + i, 136 + 36 * n, 754 - n]),
    })),
  };
}

function makeOfflineAvsExecutor(options: {
  durationMs: number;
  renderDelayMs?: number;
  onEnv?: (subcommand: string, env: NodeJS.ProcessEnv) => void;
  onAnalyze?: () => void;
  onRender?: (job: HybridRenderJobV1) => {
    status?: "ok" | "needs_review"; reworkShotIds?: string[]; freezeShotIds?: string[]; exportLayouts?: boolean;
  } | void;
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
        errors: status === "ok" || directive.freezeShotIds ? [] : [{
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
            freeze_frames: directive.freezeShotIds
              ? { detected: true, count: 1, max_duration_ms: 1200, shot_ids: directive.freezeShotIds }
              : { detected: false, count: 0, max_duration_ms: 0, shot_ids: [] },
            silence_gaps: { detected: false, count: 0, max_duration_ms: 0, ranges_ms: [] },
            flash_frames: status === "needs_review" && !directive.freezeShotIds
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
      if (directive.exportLayouts) {
        const layouts = lyricSidecar(job, JSON.parse(timelineBytes.toString("utf8")));
        writeFileSync(join(dirname(receiptAbs), "lyrics_layouts.v1.json"), JSON.stringify(layouts));
      }
      writeFileSync(receiptAbs, JSON.stringify(receipt, null, 2), "utf8");
      return { exitCode, stdout: "ok", stderr: "" };
    }

    return { exitCode: 1, stdout: "", stderr: `unknown subcommand: ${subcommand}` };
  };
}

function makeMvEvalRecordFromBundle(
  bundle: MvEvalBundleV1,
  mode:
    | { kind: "pass"; a09?: number }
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
    // The frozen generic record has A09=4. Matrix passes need a measured 4.5 or higher.
    if (atom.id === "A09") {
      const ratio = mode.kind === "pass" ? mode.a09 ?? 4.5 : 4.5;
      atom.raw_value = ratio;
      atom.normalized_0_100 = Math.max(0, Math.min(100, (ratio - 2) * 40));
    }
    if (atom.id === "E01" || atom.id === "E02") { atom.raw_value = 0; atom.normalized_0_100 = 100; }
    if (atom.id === "E03") { atom.raw_value = wallS; atom.normalized_0_100 = 100; }
    if (atom.id === "E04") { atom.raw_value = Number(rec.efficiency.reworked); atom.normalized_0_100 = rec.efficiency.reworked ? 0 : 100; }
    if (atom.id === "E05") { atom.raw_value = Number(rec.efficiency.first_pass); atom.normalized_0_100 = rec.efficiency.first_pass ? 100 : 0; }
  }

  const { groups, Q } = offlineScore(rec.l1!.atoms);
  rec.l1!.groups = groups;
  rec.l1!.offline_score = rec.calibration.calibrated_score = Q;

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
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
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

function assertContrastOverlay(job: HybridRenderJobV1) {
  assert.equal(job.lyrics_overlay.mode, "overlay_layer");
  const colors = job.lyrics_overlay.colors!;
  assert.equal(colors.primary_hex, "#FFFFFF");
  assert.equal(colors.outline_hex, "#000000");
  assert.ok(colors.outline_width_px >= 5 && colors.shadow_opacity! >= 0.9);
}

function storyBoards(workspace: string): MvMatrixStoryPlate[] {
  mkdirSync(join(workspace, "inputs"), { recursive: true });
  return ["0x213548", "0xEFAC68", "0x67A3BC", "0x3B192D"].map((color, i) => {
    const relpath = `inputs/board-${i}.png`;
    const file = join(workspace, relpath);
    execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i", `color=c=${color}:s=1920x1080`,
      "-frames:v", "1", "-threads", "1", file]);
    return { asset_id: `board_${i}`, relpath, sha256: sha256Hex(readFileSync(file)), source: "local_licensed_image" };
  });
}

const visualPresets = ["B1_spectrum_rhythm", "B2_dynamic_lyrics", "B3_geometric_atmos", "B4_illustrated_story"] as const;

function matrixFixture(preset_id: typeof visualPresets[number], delivery_aspect: "16:9" | "9:16", fps: 24 | 30 = 30) {
  const timeline = makeTimelineDoc({
    srcRelpath: "song.wav", srcSha: "a".repeat(64), normRelpath: "norm.wav", normSha: "b".repeat(64),
    lrcRelpath: "song.lrc", lrcSha: "3".repeat(64), lrcText: "[00:01.01]重复\n[00:08.07]重复\n", fps, durationMs: 30000,
  });
  const plan = {
    job_id: "job_01", project_id: "project", idempotency_key: "matrix-visual",
    preset_id, delivery_aspect, timeline, timeline_relpath: "timeline.json", timeline_sha256: "c".repeat(64),
    final_output_relpath: "rev/final.mp4", clean_output_relpath: "rev/clean.mp4", fps,
    story_plates: [{ asset_id: "p1", relpath: "p1.png", sha256: "d".repeat(64), source: "local_licensed_image" as const }],
  };
  const { job, preset } = buildMvMatrixVariantJob(plan);
  const input = {
    batchId: "matrix", blindBatchId: "blind", segmentId: "seg", toolLockId: "avs-offline-cpu.1",
    synthetic: true, taskId: "task", sampleId: "sample", priorSampleId: null, attempt: 1,
    directionId: preset.direction_id, directionLabel: preset.direction_label, evalMode: preset.eval_mode,
    presetId: preset_id, seed: 1, fps, timeline, job, finalVideoSha256: "e".repeat(64),
    cleanVideoRelpath: plan.clean_output_relpath, cleanVideoSha256: "f".repeat(64), priorEfficiencyAttempts: [], renderWallSec: 1,
  };
  return { plan, input, job, timeline };
}

function receiptFixture(t: TestContext, fps: 24 | 30 = 30) {
  const workspaceDir = mkdtempSync(join(tmpdir(), "mv-ink-"));
  t.after(() => rmSync(workspaceDir, { recursive: true, force: true }));
  const { job, input, timeline } = matrixFixture("B2_dynamic_lyrics", "16:9", fps);
  const receipt = { workspaceDir, receiptRelpath: "rev/receipt.json" };
  const file = join(workspaceDir, "rev/lyrics_layouts.v1.json");
  mkdirSync(dirname(file));
  writeFileSync(join(workspaceDir, receipt.receiptRelpath), "{}");
  return { input: { ...input, receipt }, file, doc: lyricSidecar(job, timeline) };
}

test("A09 uses exact AVS glyphs and plates before diff layouts, matching shuffled repeated lines at 24/30 fps", t => {
  for (const fps of [24, 30] as const) {
    const { input, file, doc } = receiptFixture(t, fps);
    const fallback = buildMvEvalBundleForVariant(input).lyrics.layouts!;
    writeFileSync(file, JSON.stringify({ ...doc, lines: [...doc.lines].reverse() }));
    const bundle = buildMvEvalBundleForVariant({ ...input, lyricsLayouts: fallback });
    assert.ok(validateBundle(bundle));
    assert.equal(bundle.protocol.manifest_sha256, computeMvEvalManifestSha256(bundle));
    assert.equal(bundle.lyrics.layouts!.length, 2);
    for (const [i, row] of doc.lines.entries()) {
      const layout = bundle.lyrics.layouts![i]!;
      assert.equal(layout.line_id, bundle.lyrics.lines[i]!.id);
      assert.equal(layout.start_frame, Math.ceil(row.start_ms * fps / 1000));
      assert.equal(layout.end_frame, Math.ceil(row.end_ms * fps / 1000));
      assert.deepEqual(layout.glyphs, row.glyphs);
      assert.deepEqual(layout.plate, row.plate);
      assert.ok(layout.plate_alpha > 0);
    }
  }
});

test("A09 rejects malformed, stale, partial, duplicate and out-of-canvas evidence without falling back", t => {
  const { input, file, doc } = receiptFixture(t);
  const badLine = (edits: object) => ({ ...doc, lines: [{ ...doc.lines[0], ...edits }, doc.lines[1]] });
  for (const invalid of [
    { ...doc, schema_version: "avs.lyrics_layouts.v2" }, { ...doc, extra: true },
    { ...doc, width: 1080 }, { ...doc, height: 1920 }, { ...doc, fps: 24 }, { ...doc, lines: doc.lines.slice(1) },
    badLine({ line_id: "L2" }), badLine({ text: "wrong" }), badLine({ start_ms: 4000 }),
    badLine({ end_ms: 100 }), badLine({ glyphs: [] }), badLine({ plate: [-1, 700, 900, 780] }),
    badLine({ plate: [100, 700, 1921, 780] }), badLine({ plate: [100, 700, 900, 1081] }),
    ...[[125, 720, 125, 735], [120, 735, 130, 734], [120, 720, 130.5, 735], [120, 720, 1921, 735],
      [120, 720, 130, 1081], [10, 720, 130, 735], [120, 720, 130]].map(box => badLine({ glyphs: [box] })),
  ]) {
    writeFileSync(file, JSON.stringify(invalid));
    assert.throws(() => buildMvEvalBundleForVariant(input), /lyrics_layouts/);
  }
  for (const broken of ["{", JSON.stringify(doc).replace('"fps":30', '"fps":24,"fps":30'), Buffer.from([0xff])]) {
    writeFileSync(file, broken);
    assert.throws(() => buildMvEvalBundleForVariant(input), PlatformError);
  }
});

test("A09 rejects traversal, symlinked receipt directories, dangling sidecars and non-files", t => {
  const { input, file } = receiptFixture(t);
  const { workspaceDir } = input.receipt;
  const build = (receiptRelpath: string) => buildMvEvalBundleForVariant({ ...input, receipt: { workspaceDir, receiptRelpath } });
  assert.throws(() => build("rev/../../receipt.json"), PlatformError);
  symlinkSync("rev", join(workspaceDir, "link"), "dir");
  assert.throws(() => build("link/receipt.json"), PlatformError);
  symlinkSync("../absent.json", file);
  assert.throws(() => build(input.receipt.receiptRelpath), PlatformError);
  rmSync(file);
  mkdirSync(file);
  assert.throws(() => build(input.receipt.receiptRelpath), PlatformError);
});

test("A09 legacy frame diff keeps bright glyph cores and excludes dark plate, outline and isolated ringing", t => {
  const { input } = receiptFixture(t);
  const canvas = { width: 80, height: 40 };
  const clean = Buffer.alloc(80 * 40 * 3, 126);
  const final = Buffer.from(clean);
  function fill(l: number, top: number, r: number, bottom: number, value: number) {
    for (let y = top; y < bottom; y++) final.fill(value, (y * 80 + l) * 3, (y * 80 + r) * 3);
  }
  fill(2, 2, 78, 38, 22);
  fill(10, 7, 68, 30, 0);
  assert.equal(measureDiffInkBoxes(final, clean, canvas, 2), null);
  fill(20, 10, 29, 24, 245);
  fill(43, 13, 61, 26, 222);
  fill(77, 14, 78, 15, 255);
  fill(4, 7, 6, 9, 113);
  const glyphs = measureDiffInkBoxes(final, clean, canvas, 2)!;
  assert.deepEqual(glyphs, [[20, 10, 29, 24], [43, 13, 61, 26]]);
  const layouts = buildMvEvalBundleForVariant(input).lyrics.layouts!.map(row => ({ ...row, glyphs }));
  assert.deepEqual(buildMvEvalBundleForVariant({ ...input, lyricsLayouts: layouts }).lyrics.layouts, layouts);
});

test("A06 supplies one bounded screen-space sampling crop per shot for horizontal and vertical B1–B4", () => {
  for (const aspect of ["16:9", "9:16"] as const) for (const preset of visualPresets) {
    const { input, job } = matrixFixture(preset, aspect);
    const { width, height } = job.output_spec;
    const bundle = buildMvEvalBundleForVariant(input);
    assert.ok(validateBundle(bundle));
    assert.deepEqual(MvEvalBundleV1.parse(bundle), bundle);
    assert.deepEqual(bundle.active_box, [0, 0, width, height]);
    assert.ok(bundle.framing_targets.length > 0);
    assert.equal(bundle.framing_targets.length, job.shots.length);
    for (const [i, crop] of bundle.framing_targets.entries()) {
      const shot = bundle.shots[i]!;
      assert.deepEqual([crop.start_ms, crop.end_ms], [shot.start_ms, shot.end_ms]);
      assert.equal(crop.confirmed_absent, false);
      assert.ok(crop.actual);
      for (const box of [crop.target, crop.actual, bundle.protected_regions[0]!.box, ...bundle.lyrics.layouts![0]!.glyphs]) {
        const [l, top, r, b] = box;
        assert.ok(box.every(Number.isInteger) && l! >= 0 && l! < r! && r! <= width && top! >= 0 && top! < b! && b! <= height);
      }
      const portrait = aspect === "9:16";
      const [x, y]: [number, number] = preset === "B4_illustrated_story" ? (portrait ? [270, 960] : [557, 486])
        : preset === "B2_dynamic_lyrics" ? (portrait ? [216, 806] : [384, 454])
        : portrait ? [540, 835] : [960, 470];
      const dy = portrait ? 221 : 124;
      assert.deepEqual(crop.target, [x - 216, y - dy, x + 216, y + dy]);
      assert.deepEqual(crop.actual, crop.target);
    }
  }
});

test("A06 follows the B4 plate sequence and returns to the same subject on reuse", () => {
  for (const aspect of ["16:9", "9:16"] as const) {
    const { plan, input } = matrixFixture("B4_illustrated_story", aspect);
    const expected = aspect === "16:9"
      ? [[341, 362, 773, 610], [610, 254, 1042, 502], [744, 459, 1176, 707], [421, 141, 853, 389], [103, 492, 535, 740]]
      : [[54, 739, 486, 1181], [43, 451, 475, 893], [108, 374, 540, 816]];
    const story_plates = expected.map((_, i) => ({ ...plan.story_plates[0]!, asset_id: `plate_${i}`, relpath: `p${i}.png` }));
    const { job } = buildMvMatrixVariantJob({ ...plan, story_plates });
    const { framing_targets } = buildMvEvalBundleForVariant({ ...input, job });
    assert.ok(framing_targets.length >= expected.length);
    framing_targets.forEach(({ target, actual }, i) => {
      assert.deepEqual(target, expected[i % expected.length]);
      assert.deepEqual(actual, target);
    });
  }
});

test("B1–B4 preserve the low-CRF output, energy scales, densities and smoothed reactive defaults", () => {
  const defaults: Record<string, [number, number | undefined, number | undefined]> = {
    "rhythm.spectrum_bars": [0.46, 0.38, 0.86],
    "rhythm.pulse_rings": [0.46 * 0.72, 0.24, 0.92],
    "typo.lyric_focus": [0.25, 0.12, undefined],
    "rhythm.geometric_tunnel": [0.6, 0.42, 0.88],
    "plate.ken_burns_image": [0.38, undefined, undefined],
  };
  for (const preset of visualPresets) {
    const { job, timeline } = matrixFixture(preset, "16:9");
    assert.equal(ajvValidateJob(job), true);
    assert.equal(job.output_spec.crf, 12);
    assert.equal(job.output_spec.audio_bitrate_kbps, 256);
    for (const [i, shot] of job.shots.entries()) {
      assert.equal(shot.kind, "template");
      const [scale, density, smoothing] = defaults[shot.template_id]!;
      const energy = timeline.sections[i]!.mean_energy!;
      assert.equal(shot.params.motion_intensity, Number(Math.max(0.15, (0.35 + energy * 0.95) * scale).toFixed(3)));
      assert.equal(shot.params.density, density);
      assert.equal(shot.params.audio_reactive?.smoothing, smoothing);
      assert.equal(shot.params.audio_reactive?.enabled ?? false, smoothing !== undefined);
    }
  }
});

test("freeze_frame, freeze_frames and G03/E_FREEZE boost continuous motion without increasing beat gain", () => {
  for (const aspect of ["16:9", "9:16"] as const) for (const presetId of visualPresets) {
    const { plan, job, timeline } = matrixFixture(presetId, aspect);
    const settings = { presetId, nextRevision: 2, timeline, shotIds: job.shots.map(s => s.shot_id) };
    for (const adjustment of [
      planMvMatrixReworkAdjustment({ ...settings, failedCheckIds: ["G03"], errorCodes: ["E_FREEZE"] }),
      planMvMatrixReworkAdjustment({ ...settings, errorCodes: ["freeze_frames"] }),
      planMvMatrixReworkAdjustment({ ...settings, qaReworkShots: [{
        shot_id: "S02", severity: "blocker", reasons: ["freeze_frame"], frame_range: [240, 270], detail: "static",
      }] }),
    ]) {
      assert.ok(adjustment.applied_actions.some(a => a.startsWith("boost_smooth_motion:")));
      assert.ok(!adjustment.applied_actions.some(a => a.includes("calm_low_flash_templates")));
      assert.deepEqual(adjustment.force_low_flash_shots, []);
      const revised = buildMvMatrixVariantJob({ ...plan, rework: adjustment }).job;
      assert.equal(ajvValidateJob(revised), true);
      assert.deepEqual(validateAgainstDraft202012(SCHEMA_JOB, revised), []);
      for (const [i, shot] of job.shots.entries()) {
        const next = revised.shots[i]!;
        assert.equal(shot.kind, "template");
        assert.equal(next.kind, "template");
        const before = shot.params, after = next.params;
        assert.equal(next.template_id, shot.template_id);
        assert.equal(after.density, before.density);
        assert.deepEqual(after.audio_reactive, before.audio_reactive);
        if (adjustment.boost_motion_shots.includes(shot.shot_id)) {
          assert.ok(after.motion_intensity! > before.motion_intensity! && after.grain! > before.grain!);
          if (presetId === "B4_illustrated_story") {
            assert.ok(after.camera!.amount > before.camera!.amount && after.camera!.amount <= 0.25);
            assert.equal(after.camera!.motion, before.camera!.motion);
          }
        } else {
          assert.equal(after.motion_intensity, before.motion_intensity);
          assert.equal(after.grain, before.grain);
        }
      }
      assert.ok(adjustment.boost_motion_shots.includes("S02"));
    }
  }
});

test("G04 or E_FLASH_RISK overrides concurrent and previous freeze boosts, including on B4 portrait", () => {
  const { job, plan, timeline } = matrixFixture("B4_illustrated_story", "9:16");
  const base = { presetId: plan.preset_id, timeline, nextRevision: 2 };
  const previous = planMvMatrixReworkAdjustment({ ...base, errorCodes: ["E_FREEZE"] });
  for (const rework of [
    planMvMatrixReworkAdjustment({ ...base, failedCheckIds: ["G04"], errorCodes: ["E_FREEZE"] }),
    planMvMatrixReworkAdjustment({ ...base, errorCodes: ["E_FLASH_RISK", "freeze_frames"] }),
    planMvMatrixReworkAdjustment({ ...base, errorCodes: ["E_FLASH_RISK"], nextRevision: 3, previous }),
  ]) {
    assert.ok(rework.applied_actions.some(a => a.startsWith("calm_low_flash_templates:")));
    assert.deepEqual(rework.boost_motion_shots, []);
    const revised = buildMvMatrixVariantJob({ ...plan, rework }).job;
    assert.equal(ajvValidateJob(revised), true);
    for (const [i, before] of job.shots.entries()) {
      const after = revised.shots[i]!;
      assert.equal(before.kind, "template");
      assert.equal(after.kind, "template");
      assert.ok(after.params.motion_intensity! <= before.params.motion_intensity!);
      assert.ok(after.params.camera!.amount < before.params.camera!.amount);
      assert.equal(after.params.grain, before.params.grain);
    }
  }
});

test("B1–B4 stay disjoint through G04 and A09 rework, with strong-beat B4 cuts and frozen AVS jobs", () => {
  const timeline = makeTimelineDoc({
    srcRelpath: "song.wav", srcSha: "a".repeat(64), normRelpath: "norm.wav", normSha: "b".repeat(64),
    lrcText: "[00:00.10]字幕\n[00:02.00]测试\n", fps: 30, durationMs: 8000,
  });
  // One long musical section must still consume all boards on the three interior downbeats.
  timeline.sections = [{ ...timeline.sections[1]!, start_ms: 0, start_frame: 0, end_ms: 8000, end_frame: 240 }];
  const story_plates = Array.from({ length: 4 }, (_, i) => ({
    asset_id: `p${i}`, relpath: `p${i}.png`, sha256: String(i).repeat(64), source: "local_licensed_image" as const,
  }));
  const used = new Set<string>();
  for (const preset_id of visualPresets) {
    const templates = new Set(Object.values(MV_MATRIX_PRESETS[preset_id].section_templates));
    for (const id of templates) {
      assert.ok(!used.has(id), `shared template ${id}`);
      used.add(id);
    }
    const input = {
      job_id: "job_01", project_id: "project", idempotency_key: "matrix-rework",
      preset_id, delivery_aspect: "16:9" as const, timeline, timeline_relpath: "timeline.json",
      timeline_sha256: "a".repeat(64), final_output_relpath: "final.mp4",
      ...(preset_id === "B4_illustrated_story" ? { story_plates } : {}),
    };
    const first = buildMvMatrixVariantJob(input).job;
    const adjustment = planMvMatrixReworkAdjustment({
      presetId: preset_id, nextRevision: 2, timeline, failedCheckIds: ["G04"], a09Contrast: 4.49,
    });
    assert.equal(adjustment.high_contrast_lyrics, true);
    assert.equal(planMvMatrixReworkAdjustment({ presetId: preset_id, nextRevision: 2, timeline, a09Contrast: 4.5 }).high_contrast_lyrics, false);
    const revised = buildMvMatrixVariantJob({ ...input, rework: adjustment }).job;
    for (const job of [first, revised]) {
      assert.deepEqual(validateAgainstDraft202012(SCHEMA_JOB, job), []);
      assert.equal(ajvValidateJob(job), true);
      assert.ok(job.shots.every(s => s.kind === "template" && templates.has(s.template_id)));
    }
    assertContrastOverlay(revised);
    assert.equal(revised.lyrics_overlay.colors!.shadow_opacity, 1);
    assert.equal(revised.lyrics_overlay.colors!.secondary_hex, "#FFFFFF");
    const before = first.shots[0]!, after = revised.shots[0]!;
    assert.equal(before.kind, "template");
    assert.equal(after.kind, "template");
    assert.ok(after.params.motion_intensity! <= before.params.motion_intensity!);
    if (before.params.density) assert.ok(after.params.density! < before.params.density);
    if (preset_id === "B4_illustrated_story") {
      assert.deepEqual(first.shots.map(s => s.timing.mode === "frames" && s.timing.start_frame), [0, 60, 120, 180]);
      assert.deepEqual(revised.assets, first.assets);
    }
  }
});

test("B4 rejects missing, spoofed, non-local and symlinked story_plates with 422 before side effects", async t => {
  const env = makeTempEnv(t);
  const board = storyBoards(env.workspaceDir)[0]!;
  const audio = await synthesizeLocalMasterWav({ workspaceDir: env.workspaceDir, outRelpath: "inputs/song.wav", durationSec: 2, frequencyHz: 330 });
  const reg = await registerLocalLicensedAudioVersion({ runtime: env.runtime, projectId: env.project.project_id,
    workspaceDir: env.workspaceDir, audioRelpath: audio.relpath, idempotencyKey: "story:negative:v1", title: "B4 validation" });
  const fake = Buffer.from("not an image");
  writeFileSync(join(env.workspaceDir, "inputs/fake.png"), fake);
  const external = join(env.root, "external");
  mkdirSync(external);
  writeFileSync(join(external, "board.png"), readFileSync(join(env.workspaceDir, board.relpath)));
  symlinkSync(external, join(env.workspaceDir, "escape"), "junction");
  const adapter = new AvsOfflineAdapter({ store: env.store, executor: async () => assert.fail("unexpected AVS call") });
  const service = new MvMatrixService({ runtime: env.runtime, workspaceDir: env.workspaceDir, dataDir: env.dataDir, adapter });
  const before = env.store.db.prepare("SELECT count(*) AS n FROM materials_v2").get()!.n;
  const invalid = [
    undefined, [], [{ ...board, sha256: undefined }], [{ ...board, sha256: "a".repeat(64) }],
    [{ ...board, source: "https://example.invalid" }], [{ ...board, source: undefined }],
    [{ ...board, relpath: "https://example.invalid/file.png" }], [{ ...board, relpath: "/absolute.png" }],
    [{ ...board, relpath: "../external/board.png" }], [{ ...board, relpath: "escape/board.png" }],
    [{ ...board, relpath: "inputs/fake.png", sha256: sha256Hex(fake) }],
    [board, { ...board, asset_id: "missing", relpath: "inputs/missing.png" }], [board, board],
  ];
  for (const story_plates of invalid) {
    await assert.rejects(service.executeMatrixBatch({
      projectId: env.project.project_id, songId: reg.song.song_id, versionId: reg.version.version_id, sourceAudioRelpath: audio.relpath,
      variants: [{ preset_id: "B1_spectrum_rhythm" },
        { preset_id: "B4_illustrated_story", story_plates: story_plates as MvMatrixStoryPlate[] }],
    }), (error: unknown) => error instanceof PlatformError && error.httpStatus === 422 &&
      error.code === "VALIDATION_FAILED" && error.message.includes("story_plates"));
  }
  assert.equal(env.store.db.prepare("SELECT count(*) AS n FROM materials_v2").get()!.n, before);
  assert.equal(service.getBatch(reg.batch!.batch_id)!.status, "queued");
  assert.equal(service.listVariants(reg.batch!.batch_id).length, 0);
});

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

    // 4. PaidSubmissionGate forces global enforce even if paid-submission-policy.json says audit/standing/token_allowed!
    assert.equal(PAID_POLICY_FILE, "paid-submission-policy.json");
    writeFileSync(
      join(env.dataDir, PAID_POLICY_FILE),
      JSON.stringify({
        schema: "paid-submission-policy-v1",
        failure_safety_stop: 3,
        domains: {
          music_render: { mode: "audit", standing: true, token_allowed: true, cap: 99 },
          mv_generation: { mode: "audit", standing: true, token_allowed: true, cap: 99 },
          image_generation: { mode: "audit", standing: true, token_allowed: true, cap: 99 },
          generic: { mode: "audit", standing: true, token_allowed: true, cap: 99 },
        },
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
        allowSyntheticMockClips: true,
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
        allowSyntheticMockClips: true,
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
      assert.equal(v.status, "passed", `expected passed, got ${v.status}, stop_reason=${v.stop_reason}`);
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
    assert.deepEqual(templateSet(jB1), new Set(["rhythm.spectrum_bars", "rhythm.pulse_rings"]));
    assert.deepEqual(templateSet(jB2), new Set(["typo.lyric_focus"]));
    assert.deepEqual(templateSet(jB3), new Set(["rhythm.geometric_tunnel"]));
    for (const shot of jB1.shots) {
      assert.equal(shot.kind, "template");
      assert.equal(shot.params.audio_reactive?.enabled, true);
      assert.equal(shot.params.audio_reactive?.source, shot.template_id === "rhythm.pulse_rings" ? "beat_pulse" : "rms");
      assert.ok(shot.params.audio_reactive.smoothing! >= 0.85);
      assert.ok(shot.params.density! > 0 && shot.params.density! <= 0.4);
      assert.ok(shot.params.motion_intensity! > 0 && shot.params.motion_intensity! <= 0.6);
    }
    assert.equal(jB2.lyrics_overlay.animation, "karaoke_fill");
    assert.ok(jB2.lyrics_overlay.font_size_px! >= 64);
    assertContrastOverlay(jB2);
    for (const shot of jB3.shots) {
      assert.equal(shot.kind, "template");
      assert.equal(shot.params.camera?.motion, "push_in");
      assert.equal(shot.params.audio_reactive?.source, "beat_pulse");
      assert.ok(shot.params.audio_reactive.smoothing! >= 0.85);
      assert.ok(shot.params.motion_intensity! <= 0.8);
    }
    assert.ok(jC1.shots.some(s => s.kind === "prerendered_clip"), "C1 must include offline Seedance prerendered_clip");
    assert.ok(jC1.shots.some(s => s.kind === "template"), "C1 must include code-motion template shots");
    assert.notEqual(jB1.lyrics_overlay.position, jB2.lyrics_overlay.position);
    assert.notEqual(jB2.lyrics_overlay.position, jB3.lyrics_overlay.position);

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
      allowSyntheticMockClips: true,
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

    // Provide a verified local licensed plate for C1 so all 4 variants are genuinely non-synthetic
    // and can legitimately share one 4-way real blind review session (mock C1 is isolated as synthetic: true).
    const p4ClipRel = "inputs/p4_licensed_plate.mp4";
    const p4ClipAbs = join(env.workspaceDir, p4ClipRel);
    execFileSync("ffmpeg", [
      "-nostdin", "-v", "error", "-y",
      "-f", "lavfi", "-i", "color=c=0x2a4b8d:s=1920x1080:r=30:d=1",
      "-frames:v", "30", "-an",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
      p4ClipAbs,
    ]);
    const p4ClipSha = sha256Hex(readFileSync(p4ClipAbs));

    // Execute full 4-variant matrix (B1, B2, B3, C1 with licensed plate) with syntheticEval: false!
    const matrixRes = await service.executeMatrixBatch({
      projectId: env.project.project_id,
      songId: reg.song.song_id,
      versionId: reg.version.version_id,
      sourceAudioRelpath: synth.relpath,
      lyricsRelpath: "inputs/p4.lrc",
      fps: 30,
      runEval: true,
      syntheticEval: false,
      variants: [
        { preset_id: "B1_spectrum_rhythm", delivery_aspect: "16:9" },
        { preset_id: "B2_dynamic_lyrics", delivery_aspect: "16:9" },
        { preset_id: "B3_geometric_atmos", delivery_aspect: "16:9" },
        {
          preset_id: "C1_offline_hybrid",
          delivery_aspect: "16:9",
          licensed_clips: [{
            shot_id: "S03",
            asset_id: "p4_licensed_plate_s03",
            relpath: p4ClipRel,
            sha256: p4ClipSha,
            width: 1920,
            height: 1080,
            fps: 30,
            frames: 30,
            duration_ms: 1000,
          }],
        },
      ],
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

// =================================================================================================
// Item 166 Final Rework Regressions: P0-1..4, P1-1..5, P2-1..2, P3-1
// =================================================================================================

test("P0-1: DNS outbound guard intercepts lookup, lookupService, resolve*, dns.promises.*, Resolver.prototype.*, and dns.promises.Resolver.prototype.*, increments count, and restores on uninstall()", async () => {
  const origLookup = dns.lookup;
  const origResolve4 = dns.resolve4;
  const origPromisesResolve4 = dns.promises.resolve4;
  const origResolverResolve4 = dns.Resolver.prototype.resolve4;
  const origPromiseResolverResolve4 = dns.promises.Resolver.prototype.resolve4;

  const guard = installOutboundNetworkGuard();
  const is403Paid = (err: unknown) =>
    err instanceof PlatformError && err.code === "PAID_AUTHORIZATION_REQUIRED" && err.httpStatus === 403;

  try {
    let expected = 0;
    const assertBlockedSync = (fn: () => unknown, label: string) => {
      assert.throws(fn, is403Paid, `expected 403 PAID_AUTHORIZATION_REQUIRED for ${label}`);
      expected += 1;
      assert.equal(guard.getOutboundCount(), expected, `outboundCount mismatch after ${label}`);
    };
    const assertBlockedAsync = async (fn: () => Promise<unknown>, label: string) => {
      await assert.rejects(fn, is403Paid, `expected async 403 PAID_AUTHORIZATION_REQUIRED for ${label}`);
      expected += 1;
      assert.equal(guard.getOutboundCount(), expected, `outboundCount mismatch after ${label}`);
    };

    const resolver = new dns.Resolver();
    const promiseResolver = new dns.promises.Resolver();
    const noop = () => {};

    assertBlockedSync(() => dns.lookup("example.com", noop), "dns.lookup");
    assertBlockedSync(() => dns.lookupService("8.8.8.8", 53, noop), "dns.lookupService");
    assertBlockedSync(() => dns.resolve("example.com", noop), "dns.resolve");
    assertBlockedSync(() => dns.resolve4("example.com", noop), "dns.resolve4");
    assertBlockedSync(() => dns.resolve6("example.com", noop), "dns.resolve6");
    assertBlockedSync(() => dns.resolveAny("example.com", noop), "dns.resolveAny");
    assertBlockedSync(() => dns.resolveCname("example.com", noop), "dns.resolveCname");
    assertBlockedSync(() => dns.resolveCaa("example.com", noop), "dns.resolveCaa");
    assertBlockedSync(() => dns.resolveMx("example.com", noop), "dns.resolveMx");
    assertBlockedSync(() => dns.resolveNaptr("example.com", noop), "dns.resolveNaptr");
    assertBlockedSync(() => dns.resolveNs("example.com", noop), "dns.resolveNs");
    assertBlockedSync(() => dns.resolvePtr("example.com", noop), "dns.resolvePtr");
    assertBlockedSync(() => dns.resolveSoa("example.com", noop), "dns.resolveSoa");
    assertBlockedSync(() => dns.resolveSrv("example.com", noop), "dns.resolveSrv");
    assertBlockedSync(() => dns.resolveTlsa("example.com", noop), "dns.resolveTlsa");
    assertBlockedSync(() => dns.resolveTxt("example.com", noop), "dns.resolveTxt");
    assertBlockedSync(() => dns.reverse("8.8.8.8", noop), "dns.reverse");

    assertBlockedSync(() => resolver.resolve4("example.com", noop), "new dns.Resolver().resolve4");
    assertBlockedSync(() => resolver.resolveTxt("example.com", noop), "new dns.Resolver().resolveTxt");
    assertBlockedSync(() => resolver.reverse("8.8.8.8", noop), "new dns.Resolver().reverse");

    await assertBlockedAsync(() => dns.promises.lookup("example.com"), "dns.promises.lookup");
    await assertBlockedAsync(() => dns.promises.lookupService("8.8.8.8", 53), "dns.promises.lookupService");
    await assertBlockedAsync(() => dns.promises.resolve4("example.com"), "dns.promises.resolve4");
    await assertBlockedAsync(() => dns.promises.resolve6("example.com"), "dns.promises.resolve6");
    await assertBlockedAsync(() => dns.promises.resolveTxt("example.com"), "dns.promises.resolveTxt");
    await assertBlockedAsync(() => dns.promises.reverse("8.8.8.8"), "dns.promises.reverse");
    await assertBlockedAsync(() => promiseResolver.resolve4("example.com"), "new dns.promises.Resolver().resolve4");
    await assertBlockedAsync(() => promiseResolver.resolveMx("example.com"), "new dns.promises.Resolver().resolveMx");
    await assertBlockedAsync(() => promiseResolver.reverse("8.8.8.8"), "new dns.promises.Resolver().reverse");
  } finally {
    guard.uninstall();
  }

  assert.equal(dns.lookup, origLookup);
  assert.equal(dns.resolve4, origResolve4);
  assert.equal(dns.promises.resolve4, origPromisesResolve4);
  assert.equal(dns.Resolver.prototype.resolve4, origResolverResolve4);
  assert.equal(dns.promises.Resolver.prototype.resolve4, origPromiseResolverResolve4);
});

test("P0-2: PaidSubmissionGate takes stricter intersection with process ACP_ZERO_PAID_MODE=1 and withZeroPaidMode even when caller passes env={} or ACP_ZERO_PAID_MODE=0", async t => {
  const env = makeTempEnv(t);
  writeFileSync(
    join(env.dataDir, PAID_POLICY_FILE),
    JSON.stringify({
      schema: "paid-submission-policy-v1",
      failure_safety_stop: 3,
      domains: {
        music_render: { mode: "audit", standing: true, token_allowed: true, cap: 99 },
        mv_generation: { mode: "audit", standing: true, token_allowed: true, cap: 99 },
        image_generation: { mode: "audit", standing: true, token_allowed: true, cap: 99 },
        generic: { mode: "audit", standing: true, token_allowed: true, cap: 99 },
      },
    }),
    "utf8",
  );

  // Baseline non-zero-paid mode still honors paid-submission-policy.json (no regression).
  const prevEnv = process.env.ACP_ZERO_PAID_MODE;
  delete process.env.ACP_ZERO_PAID_MODE;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.ACP_ZERO_PAID_MODE;
    else process.env.ACP_ZERO_PAID_MODE = prevEnv;
  });
  assert.equal(isZeroPaidMode({}), false);
  const normalPolicy = resolvePaidPolicy(env.dataDir, { env: {} });
  assert.equal(normalPolicy.domains.generic.mode, "audit");

  const paidBefore = Number((env.store.db.prepare("SELECT COUNT(*) AS n FROM paid_submissions").get() as { n: number }).n);
  const paidNode = { id: "n1", kind: "tool", params: { type_id: "tool.runninghub.comfyui", workflow_id: "wf_1" } };

  const assertGateHardEnforced = (label: string, gateEnv: NodeJS.ProcessEnv, zeroPaidMode?: boolean) => {
    if (!zeroPaidMode) {
      assert.equal(isZeroPaidMode(gateEnv), true, `${label}: isZeroPaidMode must stay true`);
    }
    const policy = resolvePaidPolicy(env.dataDir, { env: gateEnv, zeroPaidMode });
    assert.equal(policy.policy_id, "zero-paid-hard-enforce", `${label}: policy must not downgrade`);
    for (const dp of Object.values(policy.domains)) {
      assert.equal(dp.mode, "enforce");
      assert.equal(dp.standing, false);
      assert.equal(dp.token_allowed, false);
      assert.equal(dp.cap, 0);
    }
    const gate = new PaidSubmissionGate(env.store, { dataDir: env.dataDir, env: gateEnv, zeroPaidMode });
    const is403 = (err: unknown) =>
      err instanceof PlatformError && err.code === "PAID_AUTHORIZATION_REQUIRED" && err.httpStatus === 403;
    assert.throws(() => gate.admitLegacy({ project_id: env.project.project_id, submission_id: `legacy_${randomUUID()}`, pipeline: "text-to-image" }), is403);
    assert.throws(() => gate.admit({ project_id: env.project.project_id, node_run_id: `nr_${randomUUID()}`, node: paidNode }), is403);
    assert.throws(() => gate.assertAdmissible({ project_id: env.project.project_id, node_run_id: `nr_${randomUUID()}`, node: paidNode }), is403);
    assert.throws(() => gate.assertLegacySubmitAllowed({ preferred_backend: "runninghub" }, "key_1", "text-to-image", env.project.project_id), is403);
    assert.throws(() => gate.grantOverride({ project_id: env.project.project_id, target_key: "node:n1", extra_submissions: 1, reason: "test", actor: { kind: "human", surface: "cli" } }), is403);
  };

  process.env.ACP_ZERO_PAID_MODE = "1";
  assertGateHardEnforced("processEnv=1,caller={}", {});
  assertGateHardEnforced("processEnv=1,caller=0", { ACP_ZERO_PAID_MODE: "0" });
  delete process.env.ACP_ZERO_PAID_MODE;

  await withZeroPaidMode(() => {
    assertGateHardEnforced("withZeroPaidMode,caller={}", {});
    assertGateHardEnforced("withZeroPaidMode,caller=0", { ACP_ZERO_PAID_MODE: "0" });
  });

  assertGateHardEnforced("zeroPaidMode=true,caller={}", {}, true);

  const paidAfter = Number((env.store.db.prepare("SELECT COUNT(*) AS n FROM paid_submissions").get() as { n: number }).n);
  assert.equal(paidAfter - paidBefore, 0);
});

test("P0-3: separator-normalized forbidden source guard rejects underscore/hyphen/dot/camel variants while allowing ACE-Step 1.5 MIT and licensed local masters", async t => {
  const blockedVariants: Array<{
    engine?: string;
    license?: string;
    license_note?: string;
    licenseNote?: string;
    provider?: string;
    source?: string;
    model?: string;
    modelId?: string;
    model_id?: string;
    origin?: string;
  }> = [
    { engine: "yue2_local" },
    { engine: "local_licensed_YuE2_local" },
    { provider: "local_licensed_YuE" },
    { engine: "local_licensed_master", license: "MIT", licenseNote: "Generated by YuE-2" },
    { engine: "local_licensed_master", license: "MIT", license_note: "Generated by YuE-2" },
    { engine: "local_licensed_master", license: "MIT", model: "YuE-2" },
    { engine: "local_licensed_master", license: "MIT", modelId: "musicgen-large" },
    { engine: "local_licensed_master", license: "MIT", model_id: "audiocraft-melody" },
    { engine: "local_licensed_master", license: "MIT", source: "runninghub" },
    { engine: "local_licensed_master", license: "MIT", origin: "suno.com" },
    { engine: "local_musicgen" },
    { engine: "local_licensed_music_gen" },
    { engine: "local_licensed_audio_craft" },
    { engine: "Suno_v4" },
    { engine: "local_licensed_suno_v4" },
    { engine: "udio_v2" },
    { engine: "local_licensed_UdIo_local" },
    { engine: "MuLaCover_v1" },
    { engine: "local_licensed_mula_cover" },
    { engine: "RunningHub_API" },
    { provider: "running_hub/api" },
    { engine: "mula_cover.v1" },
    { engine: "local_licensed_master", license: "CC_BY_NC_4.0" },
    { engine: "local_licensed_master", license: "non-commercial" },
    { engine: "unknown_cloud_vendor", license: "MIT" },
    { engine: "local_licensed_master", license: "unknown-license" },
  ];
  for (const item of blockedVariants) {
    assert.throws(
      () => assertZeroPaidMusicSourceAllowed(item),
      (err: unknown) => err instanceof PlatformError && err.code === "PAID_AUTHORIZATION_REQUIRED" && err.httpStatus === 403,
      `expected block for ${JSON.stringify(item)}`,
    );
  }

  const allowedVariants: Array<{ engine?: string; provider?: string; license?: string; license_note?: string }> = [
    { engine: "ACE-Step 1.5 MIT", license: "MIT" },
    { engine: "local_licensed_master", license: "MIT" },
    { engine: "local_licensed_master", license: "CC0" },
    { engine: "local_licensed_master", license: "Apache-2.0" },
    { engine: "local_synthesized_master", license: "original-self-owned" },
    { engine: "local_ffmpeg_48k_master", license: "licensed_local", license_note: "agent-video-studio offline master" },
    { engine: "local_original_master", provider: "local_licensed_audio", license: "self-owned", license_note: "audio studio master check" },
  ];
  for (const item of allowedVariants) {
    assert.doesNotThrow(() => assertZeroPaidMusicSourceAllowed(item), `expected allow for ${JSON.stringify(item)}`);
  }

  // End-to-end DB check: all 3 required bypass samples are rejected with 403 and zero DB rows inserted.
  const env = makeTempEnv(t);
  const synth = await synthesizeLocalMasterWav({ workspaceDir: env.workspaceDir, outRelpath: "inputs/p03_bypass.wav", durationSec: 2, frequencyHz: 440 });
  const countRows = () => ({
    songs: Number((env.store.db.prepare("SELECT COUNT(*) AS n FROM songs").get() as { n: number }).n),
    versions: Number((env.store.db.prepare("SELECT COUNT(*) AS n FROM song_versions").get() as { n: number }).n),
    materials: Number((env.store.db.prepare("SELECT COUNT(*) AS n FROM materials_v2").get() as { n: number }).n),
    batches: Number((env.store.db.prepare("SELECT COUNT(*) AS n FROM mv_matrix_batches").get() as { n: number }).n),
  });
  const before = countRows();
  const bypassRegistrations = [
    { engine: "local_licensed_YuE2_local" },
    { provider: "local_licensed_YuE" },
    { engine: "local_licensed_master", license: "MIT", licenseNote: "Generated by YuE-2" },
  ];
  for (let i = 0; i < bypassRegistrations.length; i++) {
    await assert.rejects(
      () => registerLocalLicensedAudioVersion({
        runtime: env.runtime,
        projectId: env.project.project_id,
        workspaceDir: env.workspaceDir,
        audioRelpath: synth.relpath,
        idempotencyKey: `import:p03-bypass-${i}`,
        title: `Bypass ${i}`,
        ...bypassRegistrations[i]!,
      }),
      (err: unknown) => err instanceof PlatformError && err.code === "PAID_AUTHORIZATION_REQUIRED" && err.httpStatus === 403,
      `expected 403 for bypass registration ${JSON.stringify(bypassRegistrations[i])}`,
    );
  }
  assert.deepEqual(countRows(), before, "forbidden sources must leave zero DB entries");
});

test("P0-4: buildMvEvalBundleForVariant filters accents strictly inside [200ms, 29800ms] and exports non-null rendered_events, sync_anchors, protected_regions, lyrics.layouts, and crf=12", () => {
  const tl = makeTimelineDoc({
    srcRelpath: "inputs/song30.wav",
    srcSha: "1".repeat(64),
    normRelpath: "work/song30_48k.wav",
    normSha: "2".repeat(64),
    lrcRelpath: "inputs/song30.lrc",
    lrcSha: "3".repeat(64),
    lrcText: "[00:01.00]第一句测试歌词\n[00:10.00]第二句测试歌词\n[00:20.00]第三句测试歌词\n",
    fps: 30,
    durationMs: 30000,
  });
  const built = buildMvMatrixVariantJob({
    job_id: "mvj_p04_check",
    project_id: "proj_p04",
    idempotency_key: "mvm:p04:b1:rev-1",
    preset_id: "B1_spectrum_rhythm",
    delivery_aspect: "16:9",
    timeline: tl,
    timeline_relpath: "work/tl.json",
    timeline_sha256: "4".repeat(64),
    fps: 30,
    final_output_relpath: "batches/b1/final.mp4",
    clean_output_relpath: "batches/b1/clean.mp4",
    preview_thumbnail_relpath: "batches/b1/thumb.png",
    preview_sheet_relpath: "batches/b1/sheet.png",
  });
  assert.equal(built.job.output_spec.crf, 12);
  assert.equal(built.job.output_spec.audio_bitrate_kbps, 256);

  // Non-synthetic 30s bundle without real extracted sync_anchors must refuse fake gray fallback boxes.
  assert.throws(
    () => buildMvEvalBundleForVariant({
      batchId: "b_p04",
      blindBatchId: "blind_p04",
      segmentId: "seg@0-30",
      toolLockId: "avs-offline-cpu.1",
      synthetic: false,
      taskId: "task_p04",
      sampleId: "sample_p04",
      priorSampleId: null,
      attempt: 1,
      directionId: "B1",
      directionLabel: "频谱律动",
      evalMode: "B",
      presetId: "B1_spectrum_rhythm",
      seed: 42,
      fps: 30,
      timeline: tl,
      job: built.job,
      finalVideoSha256: "5".repeat(64),
      cleanVideoRelpath: "batches/b1/clean.mp4",
      cleanVideoSha256: "6".repeat(64),
      priorEfficiencyAttempts: [],
      renderWallSec: 1.5,
    }),
    (err: unknown) => err instanceof PlatformError && err.httpStatus === 422 && /sync_anchors/.test(err.message),
  );

  const bundle = buildMvEvalBundleForVariant({
    batchId: "b_p04",
    blindBatchId: "blind_p04",
    segmentId: "seg@0-30",
    toolLockId: "avs-offline-cpu.1",
    synthetic: true,
    taskId: "task_p04",
    sampleId: "sample_p04",
    priorSampleId: null,
    attempt: 1,
    directionId: "B1",
    directionLabel: "频谱律动",
    evalMode: "B",
    presetId: "B1_spectrum_rhythm",
    seed: 42,
    fps: 30,
    timeline: tl,
    job: built.job,
    finalVideoSha256: "5".repeat(64),
    cleanVideoRelpath: "batches/b1/clean.mp4",
    cleanVideoSha256: "6".repeat(64),
    priorEfficiencyAttempts: [],
    renderWallSec: 1.5,
  });
  assert.ok(bundle.music_accents.length >= 1);
  for (const acc of bundle.music_accents) {
    const [n, d] = acc.beat_time.split("/").map(Number);
    const ms = (n! * 1000) / d!;
    assert.ok(ms >= 200 && ms <= 29800, `accent out of safe window: ${acc.beat_time} (${ms}ms)`);
  }
  assert.ok(Array.isArray(bundle.rendered_events) && bundle.rendered_events.length >= 1);
  assert.ok(bundle.sync_anchors.length >= 3);
  const anchorTimes = bundle.sync_anchors.map(a => {
    const [n, d] = a.video_time.split("/").map(Number);
    return n! / d!;
  });
  assert.ok(anchorTimes.at(-1)! - anchorTimes[0]! >= 24);
  for (let i = 1; i < anchorTimes.length; i++) {
    assert.ok(anchorTimes[i]! > anchorTimes[i - 1]! && anchorTimes[i]! - anchorTimes[i - 1]! <= 5);
  }
  assert.ok(bundle.protected_regions.length >= 1);
  assert.ok(Array.isArray(bundle.lyrics.layouts) && bundle.lyrics.layouts.length >= 3);
});

test("RGB24 reader preserves frame boundaries and the previous frame across fragmented pipe reads", () => {
  const size = 1920 * 1080 * 3;
  const bytes = Buffer.alloc(size * 3 + 7);
  for (let i = 0; i < 3; i++) bytes.fill(i + 1, i * size, (i + 1) * size);
  let count = 0;
  const read = createRgbFrameReader((index, current, previous) => {
    assert.equal(index, count++);
    assert.ok(current.equals(bytes.subarray(index * size, (index + 1) * size)));
    if (index === 0) assert.equal(previous, null);
    else assert.ok(previous?.equals(bytes.subarray((index - 1) * size, index * size)));
  });
  for (let offset = 0; offset < size - 1; offset += 4096) {
    read(bytes.subarray(offset, Math.min(offset + 4096, size - 1)));
  }
  read(bytes.subarray(size - 1)); // Finishes frame 0, contains two more frames and a partial tail.
  assert.equal(count, 3);
});

// Both spawn and execFile reach this boundary after Node has prepared the child environment.
// Replace only the selected executable and argv, keeping the real pipes, lifecycle and envPairs.
function mockMediaChild(t: TestContext, scriptFor: (file: string, args: string[], child: ChildProcess) => string | undefined) {
  type SpawnRequest = { file: string; args: string[] };
  const prototype = ChildProcess.prototype as ChildProcess & { spawn(request: SpawnRequest): number };
  const spawn = prototype.spawn;
  t.mock.method(prototype, "spawn", function (this: ChildProcess, request: SpawnRequest) {
    const script = scriptFor(request.file, request.args, this);
    if (script === undefined) return spawn.call(this, request);
    return spawn.call(this, { ...request, file: process.execPath, args: [process.execPath, "-e", script] });
  });
}

test("P1-1: two independent MvMatrixService instances sharing the same SQLite DB share one scheduler and cap combined render+scan+eval concurrency at <=2", async t => {
  const env = makeTempEnv(t);
  const events: string[] = [];
  mockMediaChild(t, (file, args, child) => {
    if (file !== "ffmpeg" || !args.includes("rawvideo")) return;
    events.push("ENTER scan");
    child.once("close", () => events.push("EXIT scan"));
    return "setTimeout(() => {}, 60)";
  });

  // Windows cannot remove the SQLite files while the second connection is open.
  // Close it before makeTempEnv's earlier after-hook removes the fixture.
  let store2: ReturnType<typeof openVersionedStore> | undefined;
  await withZeroPaidMode(async () => {
    const synth = await synthesizeLocalMasterWav({ workspaceDir: env.workspaceDir, outRelpath: "inputs/p11.wav", durationSec: 30, frequencyHz: 440 });
    writeFileSync(join(env.workspaceDir, "inputs/p11.lrc"), "[00:01.00]跨实例并发压测\n[00:10.00]统一双槽位\n[00:20.00]全片扫描入槽\n", "utf8");
    const reg = await registerLocalLicensedAudioVersion({
      runtime: env.runtime,
      projectId: env.project.project_id,
      workspaceDir: env.workspaceDir,
      audioRelpath: synth.relpath,
      idempotencyKey: "import:p11:v1",
      lyrics: { format: "lrc", relpath: "inputs/p11.lrc" },
      title: "P1-1 Concurrency Stress",
    });

    const baseExecutor = makeOfflineAvsExecutor({ durationMs: 30000, renderDelayMs: 50 });
    const adapter = new AvsOfflineAdapter({
      store: env.store,
      executor: async req => {
        const subcommand = req.args[3];
        if (subcommand === "hybrid-render") {
          events.push("ENTER render");
          try {
            return await baseExecutor(req);
          } finally {
            events.push("EXIT render");
          }
        }
        return baseExecutor(req);
      },
    });
    const offlineMv = new OfflineMv(
      { ACP_MV_EVAL_WORKSPACE: env.workspaceDir, ACP_AVS_REPO_ROOT: env.workspaceDir },
      async req => {
        events.push("ENTER eval");
        try {
          await new Promise(r => setTimeout(r, 60));
          const ws = req.args[req.args.indexOf("--workspace") + 1]!;
          const bundleRel = req.args[req.args.indexOf("--bundle") + 1]!;
          const outRel = req.args[req.args.indexOf("--out") + 1]!;
          const bundle = MvEvalBundleV1.parse(JSON.parse(readFileSync(join(ws, bundleRel), "utf8")));
          const { record, exitCode } = makeMvEvalRecordFromBundle(bundle, { kind: "pass" });
          writeFileSync(join(ws, outRel), JSON.stringify(record), "utf8");
          return { exitCode, stdout: "", stderr: "" };
        } finally {
          events.push("EXIT eval");
        }
      },
    );

    store2 = openVersionedStore(env.dbPath);
    const runtime2 = new RuntimeService(store2, [], join(env.dataDir, "materials"));

    const service1 = new MvMatrixService({ runtime: env.runtime, workspaceDir: env.workspaceDir, dataDir: env.dataDir, adapter, offlineMv, verifyMedia: true });
    const service2 = new MvMatrixService({ runtime: runtime2, workspaceDir: env.workspaceDir, dataDir: env.dataDir, adapter, offlineMv, verifyMedia: true });

    assert.equal(service1.scheduler, service2.scheduler, "services sharing same SQLite DB must share scheduler instance");
    assert.equal(service1.scheduler, getSharedMvMatrixScheduler(env.store.db));

    const [r1, r2] = await Promise.all([
      service1.executeMatrixBatch({
        projectId: env.project.project_id,
        songId: reg.song.song_id,
        versionId: reg.version.version_id,
        sourceAudioRelpath: synth.relpath,
        lyricsRelpath: "inputs/p11.lrc",
        fps: 30,
        runEval: true,
        syntheticEval: true,
        variants: [
          { preset_id: "B1_spectrum_rhythm", variant_key: "inst1_b1", delivery_aspect: "16:9" },
          { preset_id: "B2_dynamic_lyrics", variant_key: "inst1_b2", delivery_aspect: "16:9" },
        ],
      }),
      service2.executeMatrixBatch({
        projectId: env.project.project_id,
        songId: reg.song.song_id,
        versionId: reg.version.version_id,
        sourceAudioRelpath: synth.relpath,
        lyricsRelpath: "inputs/p11.lrc",
        fps: 30,
        runEval: true,
        syntheticEval: true,
        variants: [
          { preset_id: "B1_spectrum_rhythm", variant_key: "inst2_b1", delivery_aspect: "16:9" },
          { preset_id: "B3_geometric_atmos", variant_key: "inst2_b3", delivery_aspect: "16:9" },
        ],
      }),
    ]);

    assert.equal(r1.batch.status, "completed", r1.variants.map(v => v.stop_reason).join(", "));
    assert.equal(r2.batch.status, "completed", r2.variants.map(v => v.stop_reason).join(", "));
    assert.ok(service1.scheduler.snapshot().peakGlobal <= 2, `scheduler peakGlobal exceeded 2: ${service1.scheduler.snapshot().peakGlobal}`);
    assert.ok((service1.scheduler.snapshot().peakBySong[reg.song.song_id] ?? 0) <= 2);

    let activeCombined = 0;
    let peakCombined = 0;
    const counts = { render: 0, scan: 0, eval: 0 };
    for (const line of events) {
      const [op, kind] = line.split(" ") as ["ENTER" | "EXIT", "render" | "scan" | "eval"];
      if (op === "ENTER") {
        activeCombined += 1;
        counts[kind] += 1;
        if (activeCombined > peakCombined) peakCombined = activeCombined;
      } else {
        activeCombined -= 1;
      }
    }
    assert.equal(activeCombined, 0, "all render/scan/eval slots must release cleanly");
    assert.equal(counts.render, 4, "expected 4 hybrid-render invocations");
    assert.ok(counts.scan >= 4, `expected >=4 full-video decode scans, got ${counts.scan}`);
    assert.equal(counts.eval, 4, "expected 4 mv-eval invocations");
    assert.ok(peakCombined <= 2, `combined render+scan+eval peak exceeded 2: ${peakCombined}`);
  }).finally(() => store2?.close());
});

test("P1-2: mv-eval CLI exit 1 closes variant and batch cleanly, preserves rendered artifact lineage, and persists redacted truncated stderr diagnostic (incl. Basic/Digest/Token)", async t => {
  const redactedDirect = redactAndTruncateDiagnostic(
    "Authorization: Basic dXNlcjpzZWNyZXQ= | Basic c2VjcmV0X3Rva2Vu | authorization: digest dig_secret_123 | Authorization: Token tok_secret_456 | Authorization: Bearer jwt.part.sig | bearer standalone_bearer_999",
  );
  for (const secret of ["dXNlcjpzZWNyZXQ=", "c2VjcmV0X3Rva2Vu", "dig_secret_123", "tok_secret_456", "jwt.part.sig", "standalone_bearer_999"]) {
    assert.equal(redactedDirect.includes(secret), false, `secret leaked in redactAndTruncateDiagnostic: ${secret}`);
  }
  assert.ok(redactedDirect.includes("Authorization: [REDACTED]"));
  assert.ok(redactedDirect.includes("Basic [REDACTED]"));

  const combinedSecrets = ["dXNlcjpwYXNz", "b3R0ZXJfdG9rZW4", "ZGlnZXN0X3NlY3JldA", "dG9rZW5fc2VjcmV0"];
  const combinedLine = "Authorization: Basic dXNlcjpwYXNz Bearer b3R0ZXJfdG9rZW4 Digest ZGlnZXN0X3NlY3JldA Token dG9rZW5fc2VjcmV0";
  const redactedCombined = redactAndTruncateDiagnostic(combinedLine);
  for (const secret of combinedSecrets) {
    assert.equal(redactedCombined.includes(secret), false, `combined payload leaked in redactAndTruncateDiagnostic: ${secret}: ${redactedCombined}`);
  }
  assert.equal(redactedCombined, "Authorization: [REDACTED] Bearer [REDACTED] Digest [REDACTED] Token [REDACTED]", redactedCombined);

  const env = makeTempEnv(t);
  await withZeroPaidMode(async () => {
    const synth = await synthesizeLocalMasterWav({ workspaceDir: env.workspaceDir, outRelpath: "inputs/p12.wav", durationSec: 2, frequencyHz: 440 });
    writeFileSync(join(env.workspaceDir, "inputs/p12.lrc"), "[00:00.10]异常收口测试\n[00:01.00]血缘不断链\n", "utf8");
    const reg = await registerLocalLicensedAudioVersion({
      runtime: env.runtime,
      projectId: env.project.project_id,
      workspaceDir: env.workspaceDir,
      audioRelpath: synth.relpath,
      idempotencyKey: "import:p12:v1",
      lyrics: { format: "lrc", relpath: "inputs/p12.lrc" },
      title: "P1-2 Exit 1 Closure",
    });

    const leakedStderr =
      "ContractError: accent near endpoint " + combinedLine + " "
      + "Authorization: Basic dXNlcjpzZWNyZXQ= Basic c2VjcmV0X3Rva2Vu Authorization: Bearer topsecretvalue api_key=sk-1234567890abcdef "
      + "x".repeat(600);
    const adapter = new AvsOfflineAdapter({ store: env.store, executor: makeOfflineAvsExecutor({ durationMs: 2000 }) });
    const failingOfflineMv = new OfflineMv(
      { ACP_MV_EVAL_WORKSPACE: env.workspaceDir, ACP_AVS_REPO_ROOT: env.workspaceDir },
      async () => ({ exitCode: 1, stdout: "", stderr: leakedStderr }),
    );

    const service = new MvMatrixService({ runtime: env.runtime, workspaceDir: env.workspaceDir, dataDir: env.dataDir, adapter, offlineMv: failingOfflineMv, verifyMedia: true });
    const res = await service.executeMatrixBatch({
      projectId: env.project.project_id,
      songId: reg.song.song_id,
      versionId: reg.version.version_id,
      sourceAudioRelpath: synth.relpath,
      lyricsRelpath: "inputs/p12.lrc",
      fps: 30,
      runEval: true,
      variants: [{ preset_id: "B1_spectrum_rhythm", variant_key: "p12_exit1", delivery_aspect: "16:9" }],
    });

    assert.equal(res.batch.status, "failed");
    const v = res.variants[0]!;
    assert.equal(v.status, "failed");
    assert.ok(v.final_mv_material_id, "rendered artifact material ID must stay persisted after mv-eval exit 1");
    assert.ok(v.final_mv_sha256, "rendered artifact sha256 must stay persisted after mv-eval exit 1");
    assert.ok(v.receipt_sha256, "render receipt sha256 must stay persisted after mv-eval exit 1");
    assert.ok(v.stop_reason?.startsWith("eval_error:"));

    const persistedRow = env.store.db.prepare("SELECT history_json, stop_reason FROM mv_matrix_variants WHERE variant_id=?")
      .get(v.variant_id) as { history_json: string; stop_reason: string };
    const diag = v.history.at(-1)?.eval_error ?? "";
    assert.ok(diag.includes("accent near endpoint"));
    for (const secret of ["dXNlcjpzZWNyZXQ=", "c2VjcmV0X3Rva2Vu", "topsecretvalue", "sk-1234567890abcdef", ...combinedSecrets]) {
      assert.equal(diag.includes(secret), false, `secret leaked in error.message/diag: ${secret}`);
      assert.equal(persistedRow.history_json.includes(secret), false, `secret leaked in history_json: ${secret}`);
      assert.equal(persistedRow.stop_reason.includes(secret), false, `secret leaked in stop_reason: ${secret}`);
    }
    assert.ok(diag.length <= 420, "stderr diagnostic must be truncated");
    assert.ok(diag.includes("Digest [REDACTED] Token [REDACTED]"), `combined scheme payloads must be redacted in diag: ${diag}`);
    assert.ok(persistedRow.stop_reason.includes("Bearer [REDACTED] Digest [REDACTED] Token [REDACTED]"), `combined scheme payloads must be redacted in stop_reason: ${persistedRow.stop_reason}`);
    assert.ok(JSON.stringify(res).includes("Bearer [REDACTED] Digest [REDACTED] Token [REDACTED]"), "in-memory variant result must carry redacted combined payloads");
  });
});

test("P1-3: mv-verify runTool strips host secrets and proxy env variables from ffprobe/ffmpeg child processes", async t => {
  mockMediaChild(t, (file, args) => {
    if ((file !== "ffprobe" && file !== "ffmpeg") || !args.includes("-version")) return;
    return `console.log(JSON.stringify({
      keys: Object.keys(process.env),
      zeroPaid: process.env.ACP_ZERO_PAID_MODE,
      offline: process.env.ACP_OFFLINE_ONLY
    }))`;
  });
  for (const file of ["ffprobe", "ffmpeg"] as const) {
    const res = await runTool(file, ["-version"], {
      env: { ...POISONED_SECRETS_ENV, NO_PROXY: "internal.local" },
    });
    const child = JSON.parse(res.stdout) as { keys: string[]; zeroPaid: string; offline: string };
    const keys = new Set(child.keys.map(key => key.toUpperCase()));
    for (const secretKey of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "RUNNINGHUB_API_KEY", "ACP_TOKEN", "AWS_SECRET_ACCESS_KEY", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"]) {
      assert.equal(keys.has(secretKey), false, `child ${file} must not inherit ${secretKey}`);
    }
    assert.equal(child.zeroPaid, "1");
    assert.equal(child.offline, "1");
  }
});

test("P1-4: portrait variants (9:16, 3:4) are blocked from MV30-SDR-v1 and routed to portrait_receipt_qc while landscape >=2 complete blind eval cohort", async t => {
  const env = makeTempEnv(t);
  await withZeroPaidMode(async () => {
    const synth = await synthesizeLocalMasterWav({ workspaceDir: env.workspaceDir, outRelpath: "inputs/p14.wav", durationSec: 2, frequencyHz: 440 });
    writeFileSync(join(env.workspaceDir, "inputs/p14.lrc"), "[00:00.10]画幅分流测试\n[00:01.00]竖版不入横版协议\n", "utf8");
    const reg = await registerLocalLicensedAudioVersion({
      runtime: env.runtime,
      projectId: env.project.project_id,
      workspaceDir: env.workspaceDir,
      audioRelpath: synth.relpath,
      idempotencyKey: "import:p14:v1",
      lyrics: { format: "lrc", relpath: "inputs/p14.lrc" },
      title: "P1-4 Aspect Routing",
    });

    const adapter = new AvsOfflineAdapter({ store: env.store, executor: makeOfflineAvsExecutor({ durationMs: 2000 }) });
    const evalDirections: string[] = [];
    const offlineMv = new OfflineMv(
      { ACP_MV_EVAL_WORKSPACE: env.workspaceDir, ACP_AVS_REPO_ROOT: env.workspaceDir },
      async req => {
        const ws = req.args[req.args.indexOf("--workspace") + 1]!;
        const bundleRel = req.args[req.args.indexOf("--bundle") + 1]!;
        const outRel = req.args[req.args.indexOf("--out") + 1]!;
        const bundle = MvEvalBundleV1.parse(JSON.parse(readFileSync(join(ws, bundleRel), "utf8")));
        evalDirections.push(bundle.task.direction_id);
        assert.equal(bundle.protocol.protocol_version, "MV30-SDR-v1");
        const { record, exitCode } = makeMvEvalRecordFromBundle(bundle, { kind: "pass" });
        writeFileSync(join(ws, outRel), JSON.stringify(record), "utf8");
        return { exitCode, stdout: "", stderr: "" };
      },
    );

    const service = new MvMatrixService({ runtime: env.runtime, workspaceDir: env.workspaceDir, dataDir: env.dataDir, adapter, offlineMv, verifyMedia: true });
    const res = await service.executeMatrixBatch({
      projectId: env.project.project_id,
      songId: reg.song.song_id,
      versionId: reg.version.version_id,
      sourceAudioRelpath: synth.relpath,
      lyricsRelpath: "inputs/p14.lrc",
      fps: 30,
      runEval: true,
      variants: [
        { preset_id: "B1_spectrum_rhythm", variant_key: "h_b1", delivery_aspect: "16:9" },
        { preset_id: "B2_dynamic_lyrics", variant_key: "h_b2", delivery_aspect: "16:9" },
        { preset_id: "B3_geometric_atmos", variant_key: "v_b3", delivery_aspect: "9:16" },
        { preset_id: "B2_dynamic_lyrics", variant_key: "p_b2", delivery_aspect: "3:4" },
      ],
    });

    assert.equal(res.batch.status, "completed");
    assert.deepEqual(evalDirections.sort(), ["B1", "B2"], "only landscape 16:9 variants may enter MV30-SDR-v1");

    const vPortrait916 = res.variants.find(v => v.variant_key === "v_b3")!;
    const vPortrait34 = res.variants.find(v => v.variant_key === "p_b2")!;
    assert.equal(vPortrait916.eval_channel, "portrait_receipt_qc");
    assert.equal(vPortrait916.eval_sample_id, null);
    assert.equal(vPortrait34.eval_channel, "portrait_receipt_qc");
    assert.equal(vPortrait34.eval_sample_id, null);

    assert.throws(() => service.proposeVariantForConfirmation(vPortrait916.variant_id), /portrait_receipt_qc/);

    const portraitJob = HybridRenderJobV1.parse(JSON.parse(readFileSync(join(env.workspaceDir, vPortrait916.job_relpath!), "utf8")));
    const portraitBundle = buildMvEvalBundleForVariant({
      batchId: "b",
      blindBatchId: "bb",
      segmentId: "seg",
      toolLockId: "avs-offline-cpu.1",
      synthetic: true,
      taskId: "t",
      sampleId: "s",
      priorSampleId: null,
      attempt: 1,
      directionId: "B3",
      directionLabel: "x",
      evalMode: "B",
      presetId: "B3_geometric_atmos",
      seed: 1,
      fps: 30,
      timeline: res.timeline,
      job: portraitJob,
      finalVideoSha256: "a".repeat(64),
      cleanVideoRelpath: "batches/x/clean.mp4",
      cleanVideoSha256: "b".repeat(64),
      priorEfficiencyAttempts: [],
      renderWallSec: 1,
    });
    assert.equal(validateBundle(portraitBundle), true);
    assert.deepEqual(portraitBundle.active_box, [0, 0, 1080, 1920]);
    assert.throws(() => checkBundle(portraitBundle), /box/, "ledger must reject portrait geometry");
  });
});

test("P1-5: C1_offline_hybrid requires licensed_clips or explicit allowSyntheticMockClips and tags clip_source_kind unambiguously", async t => {
  const env = makeTempEnv(t);
  await withZeroPaidMode(async () => {
    const synth = await synthesizeLocalMasterWav({ workspaceDir: env.workspaceDir, outRelpath: "inputs/p15.wav", durationSec: 2, frequencyHz: 440 });
    writeFileSync(join(env.workspaceDir, "inputs/p15.lrc"), "[00:00.10]C1脱Mock测试\n[00:01.00]片段血缘区分\n", "utf8");
    const reg = await registerLocalLicensedAudioVersion({
      runtime: env.runtime,
      projectId: env.project.project_id,
      workspaceDir: env.workspaceDir,
      audioRelpath: synth.relpath,
      idempotencyKey: "import:p15:v1",
      lyrics: { format: "lrc", relpath: "inputs/p15.lrc" },
      title: "P1-5 C1 Clip Source",
    });

    const adapter = new AvsOfflineAdapter({ store: env.store, executor: makeOfflineAvsExecutor({ durationMs: 2000 }) });
    const service = new MvMatrixService({ runtime: env.runtime, workspaceDir: env.workspaceDir, dataDir: env.dataDir, adapter, verifyMedia: true });

    // Pre-flight fail-fast: unlicensed C1 throws PlatformError(422) directly without swallowing or mutating DB state.
    const batchCountBefore = Number((env.store.db.prepare("SELECT COUNT(*) AS n FROM mv_matrix_batches").get() as { n: number }).n);
    const variantCountBefore = Number((env.store.db.prepare("SELECT COUNT(*) AS n FROM mv_matrix_variants").get() as { n: number }).n);
    await assert.rejects(
      () => service.executeMatrixBatch({
        projectId: env.project.project_id,
        songId: reg.song.song_id,
        versionId: reg.version.version_id,
        sourceAudioRelpath: synth.relpath,
        lyricsRelpath: "inputs/p15.lrc",
        fps: 30,
        runEval: false,
        variants: [
          { preset_id: "B1_spectrum_rhythm", variant_key: "b1_blocked_with_c1", delivery_aspect: "16:9" },
          { preset_id: "C1_offline_hybrid", variant_key: "c1_denied", delivery_aspect: "16:9" },
        ],
      }),
      (err: unknown) => err instanceof PlatformError && err.httpStatus === 422 && /allowSyntheticMockClips/.test(err.message),
    );
    assert.equal(Number((env.store.db.prepare("SELECT COUNT(*) AS n FROM mv_matrix_batches").get() as { n: number }).n), batchCountBefore, "pre-flight 422 must leave queued batches untouched and create no new batch");
    assert.equal(Number((env.store.db.prepare("SELECT COUNT(*) AS n FROM mv_matrix_variants").get() as { n: number }).n), variantCountBefore, "pre-flight 422 must create zero variant rows");
    assert.equal(service.getBatch(reg.batch.batch_id)?.status, "queued", "pre-existing queued batch must remain queued");

    // Pre-flight shot coverage failure with licensed_clips also throws 422 directly without mislabeling synthetic_mock_clip.
    await assert.rejects(
      () => service.executeMatrixBatch({
        projectId: env.project.project_id,
        songId: reg.song.song_id,
        versionId: reg.version.version_id,
        sourceAudioRelpath: synth.relpath,
        lyricsRelpath: "inputs/p15.lrc",
        fps: 30,
        runEval: false,
        variants: [{
          preset_id: "C1_offline_hybrid",
          variant_key: "c1_missing_shot",
          delivery_aspect: "16:9",
          hybrid_clip_shot_ids: ["S02", "S03"],
          licensed_clips: [{
            shot_id: "S03",
            asset_id: "only_s03",
            relpath: "inputs/licensed_plate.mp4",
            sha256: "0".repeat(64),
            width: 1920,
            height: 1080,
            fps: 30,
            frames: 30,
            duration_ms: 1000,
          }],
        }],
      }),
      (err: unknown) => err instanceof PlatformError && err.httpStatus === 422 && /S02/.test(err.message),
    );
    assert.equal(Number((env.store.db.prepare("SELECT COUNT(*) AS n FROM mv_matrix_variants").get() as { n: number }).n), variantCountBefore);

    const clipRel = "inputs/licensed_plate.mp4";
    const clipAbs = join(env.workspaceDir, clipRel);
    execFileSync("ffmpeg", [
      "-nostdin", "-v", "error", "-y",
      "-f", "lavfi", "-i", "color=c=0x2a4b8d:s=1920x1080:r=30:d=1",
      "-frames:v", "30", "-an",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
      clipAbs,
    ]);
    const clipSha = sha256Hex(readFileSync(clipAbs));
    const licensedRes = await service.executeMatrixBatch({
      projectId: env.project.project_id,
      songId: reg.song.song_id,
      versionId: reg.version.version_id,
      sourceAudioRelpath: synth.relpath,
      lyricsRelpath: "inputs/p15.lrc",
      fps: 30,
      runEval: false,
      variants: [{
        preset_id: "C1_offline_hybrid",
        variant_key: "c1_licensed",
        delivery_aspect: "16:9",
        licensed_clips: [{
          shot_id: "S03",
          asset_id: "licensed_plate_s03",
          relpath: clipRel,
          sha256: clipSha,
          width: 1920,
          height: 1080,
          fps: 30,
          frames: 30,
          duration_ms: 1000,
        }],
      }],
    });
    const licensedVar = licensedRes.variants[0]!;
    assert.equal(licensedVar.status, "passed");
    assert.equal(licensedVar.clip_source_kind, "local_licensed_clip");
    const licensedJob = HybridRenderJobV1.parse(JSON.parse(readFileSync(join(env.workspaceDir, licensedVar.job_relpath!), "utf8")));
    assert.equal(licensedJob.assets.find(a => a.kind === "video")?.source_tag, "local_licensed_clip");

    const mockRes = await service.executeMatrixBatch({
      projectId: env.project.project_id,
      songId: reg.song.song_id,
      versionId: reg.version.version_id,
      sourceAudioRelpath: synth.relpath,
      lyricsRelpath: "inputs/p15.lrc",
      fps: 30,
      runEval: false,
      allowSyntheticMockClips: true,
      variants: [{ preset_id: "C1_offline_hybrid", variant_key: "c1_mock", delivery_aspect: "16:9" }],
    });
    const mockVar = mockRes.variants[0]!;
    assert.equal(mockVar.status, "passed");
    assert.equal(mockVar.clip_source_kind, "synthetic_mock_clip");
    const mockJob = HybridRenderJobV1.parse(JSON.parse(readFileSync(join(env.workspaceDir, mockVar.job_relpath!), "utf8")));
    assert.equal(mockJob.assets.find(a => a.kind === "video")?.source_tag, "synthetic_mock_clip");
    const seedanceTaskRow = env.store.db.prepare("SELECT receipt_json FROM graph_provider_tasks WHERE provider='seedance_mock' ORDER BY rowid DESC LIMIT 1").get() as { receipt_json: string };
    assert.equal(JSON.parse(seedanceTaskRow.receipt_json).clip_source_kind, "synthetic_mock_clip");

    // R2 observation: when explicit mock C1 enters mv-eval alongside real B1, C1 MUST carry synthetic: true
    // in its own separate cohort and never mix into the real synthetic: false cohort or pass proposal.
    const seenBundles: MvEvalBundleV1[] = [];
    const evalOfflineMv = new OfflineMv(
      { ACP_MV_EVAL_WORKSPACE: env.workspaceDir, ACP_AVS_REPO_ROOT: env.workspaceDir },
      async req => {
        const ws = req.args[req.args.indexOf("--workspace") + 1]!;
        const bundleRel = req.args[req.args.indexOf("--bundle") + 1]!;
        const outRel = req.args[req.args.indexOf("--out") + 1]!;
        const bundle = MvEvalBundleV1.parse(JSON.parse(readFileSync(join(ws, bundleRel), "utf8")));
        seenBundles.push(bundle);
        const { record, exitCode } = makeMvEvalRecordFromBundle(bundle, { kind: "pass" });
        writeFileSync(join(ws, outRel), JSON.stringify(record), "utf8");
        return { exitCode, stdout: "", stderr: "" };
      },
    );
    const evalService = new MvMatrixService({ runtime: env.runtime, workspaceDir: env.workspaceDir, dataDir: env.dataDir, adapter, offlineMv: evalOfflineMv, verifyMedia: true });
    const mixedRes = await evalService.executeMatrixBatch({
      projectId: env.project.project_id,
      songId: reg.song.song_id,
      versionId: reg.version.version_id,
      sourceAudioRelpath: synth.relpath,
      lyricsRelpath: "inputs/p15.lrc",
      fps: 30,
      runEval: true,
      syntheticEval: false,
      allowSyntheticMockClips: true,
      variants: [
        { preset_id: "B1_spectrum_rhythm", variant_key: "mix_real_b1", delivery_aspect: "16:9" },
        { preset_id: "C1_offline_hybrid", variant_key: "mix_mock_c1", delivery_aspect: "16:9" },
      ],
    });
    assert.equal(mixedRes.batch.status, "completed");
    const b1Bundle = seenBundles.find(b => b.task.direction_id === "B1")!;
    const c1Bundle = seenBundles.find(b => b.task.direction_id === "C1")!;
    assert.equal(b1Bundle.synthetic, false);
    assert.equal(c1Bundle.synthetic, true);
    assert.notEqual(b1Bundle.task.batch_id, c1Bundle.task.batch_id, "mock C1 must not mix into real synthetic:false cohort");
    const c1MixedVar = mixedRes.variants.find(v => v.variant_key === "mix_mock_c1")!;
    assert.throws(() => evalService.proposeVariantForConfirmation(c1MixedVar.variant_id), (err: unknown) => err instanceof PlatformError);

    // R2 observation: non-synthetic 30s variant whose real frames yield insufficient sync_anchors holds honestly
    // without backfilling fake gray [128,128,128] anchors or invoking mv-eval.
    const synth30 = await synthesizeLocalMasterWav({ workspaceDir: env.workspaceDir, outRelpath: "inputs/p15_hold_30s.wav", durationSec: 30, frequencyHz: 440 });
    writeFileSync(join(env.workspaceDir, "inputs/p15_hold_30s.lrc"), "[00:01.00]缺证挂起测试\n[00:15.00]禁止伪造灰框\n", "utf8");
    const reg30 = await registerLocalLicensedAudioVersion({
      runtime: env.runtime,
      projectId: env.project.project_id,
      workspaceDir: env.workspaceDir,
      audioRelpath: synth30.relpath,
      idempotencyKey: "import:p15:30s-hold",
      lyrics: { format: "lrc", relpath: "inputs/p15_hold_30s.lrc" },
      title: "P1-5 30s Hold Test",
    });
    const adapter30 = new AvsOfflineAdapter({ store: env.store, executor: makeOfflineAvsExecutor({ durationMs: 30000 }) });
    let mvEvalCalledOnHold = 0;
    const holdOfflineMv = new OfflineMv(
      { ACP_MV_EVAL_WORKSPACE: env.workspaceDir, ACP_AVS_REPO_ROOT: env.workspaceDir },
      async () => {
        mvEvalCalledOnHold += 1;
        return { exitCode: 1, stdout: "", stderr: "should not be called" };
      },
    );
    const holdService = new MvMatrixService({ runtime: env.runtime, workspaceDir: env.workspaceDir, dataDir: env.dataDir, adapter: adapter30, offlineMv: holdOfflineMv, verifyMedia: true });
    const holdRes = await holdService.executeMatrixBatch({
      projectId: env.project.project_id,
      songId: reg30.song.song_id,
      versionId: reg30.version.version_id,
      sourceAudioRelpath: synth30.relpath,
      lyricsRelpath: "inputs/p15_hold_30s.lrc",
      fps: 30,
      runEval: true,
      syntheticEval: false,
      variants: [{ preset_id: "B1_spectrum_rhythm", variant_key: "hold_no_anchors", delivery_aspect: "16:9" }],
    });
    const holdVar = holdRes.variants[0]!;
    assert.equal(mvEvalCalledOnHold, 0, "must not submit forged gray anchors to mv-eval when real frames lack sync_anchors");
    assert.equal(holdVar.status, "stopped_early", holdVar.stop_reason ?? undefined);
    assert.equal(holdVar.eval_l0_result, "pending");
    assert.equal(holdVar.eval_l0_action, "hold");
    assert.equal(holdVar.stop_reason, "missing_sync_anchors_hold");
    assert.equal(holdVar.eval_sample_id, null);
    assert.ok(holdVar.final_mv_material_id && holdVar.receipt_sha256, "hold must preserve rendered artifact lineage");
  });
});

test("P2-1: canonical() and computeMvEvalManifestSha256() match Python json.dumps byte-for-byte on tiny/huge floats", () => {
  const vectors: Array<[number, string]> = [
    [0.00001, "1e-05"],
    [0.00009999, "9.999e-05"],
    [0.0001, "0.0001"],
    [1e-7, "1e-07"],
    [-0.0000123, "-1.23e-05"],
    [1e16, "10000000000000000"],
    [1e21, "1000000000000000000000"],
    [-0.0, "0"],
    [1.0, "1"],
  ];
  for (const [val, expected] of vectors) {
    assert.equal(canonical(val), expected, `canonical(${val}) mismatch`);
  }
  const sampleBundle = {
    protocol: { manifest_sha256: "0".repeat(64) },
    a: 0.00001,
    b: 1e-7,
    c: 1e16,
    d: 0.0001,
    e: -0.0000123,
  };
  const expectedJson = '{"a":1e-05,"b":1e-07,"c":10000000000000000,"d":0.0001,"e":-1.23e-05,"protocol":{}}';
  assert.equal(computeMvEvalManifestSha256(sampleBundle), sha256Hex(expectedJson));
});

test("B4 portrait_receipt_qc reads freeze_frames even without rework_shots and boosts only the frozen shot", async t => {
  const env = makeTempEnv(t);
  const audio = await synthesizeLocalMasterWav({
    workspaceDir: env.workspaceDir, outRelpath: "inputs/freeze.wav", durationSec: 4, frequencyHz: 330,
  });
  const reg = await registerLocalLicensedAudioVersion({
    runtime: env.runtime, projectId: env.project.project_id, workspaceDir: env.workspaceDir, audioRelpath: audio.relpath,
    idempotencyKey: "story:freeze:v1", title: "Freeze",
  });
  const jobs: HybridRenderJobV1[] = [];
  const adapter = new AvsOfflineAdapter({ store: env.store, executor: makeOfflineAvsExecutor({
    durationMs: 4000, onRender: job => {
      jobs.push(job);
      if (jobs.length === 1) return { status: "needs_review", freezeShotIds: ["S02"] };
    },
  }) });
  const service = new MvMatrixService({ runtime: env.runtime, workspaceDir: env.workspaceDir, dataDir: env.dataDir, adapter });
  const result = await service.executeMatrixBatch({
    projectId: env.project.project_id, songId: reg.song.song_id, versionId: reg.version.version_id,
    sourceAudioRelpath: audio.relpath,
    variants: [{ preset_id: "B4_illustrated_story", story_plates: storyBoards(env.workspaceDir), delivery_aspect: "9:16" }],
  });
  const variant = result.variants[0]!;
  assert.equal(variant.status, "passed", variant.stop_reason ?? "");
  assert.equal(variant.eval_channel, "portrait_receipt_qc");
  assert.equal(variant.eval_sample_id, null);
  assert.equal(jobs.length, 2);
  assert.deepEqual(variant.history[1]!.rework_actions, ["boost_smooth_motion:S02"]);
  for (const [i, before] of jobs[0]!.shots.entries()) {
    const after = jobs[1]!.shots[i]!;
    assert.equal(before.kind, "template");
    assert.equal(after.kind, "template");
    for (const key of ["motion_intensity", "grain"] as const) {
      if (before.shot_id === "S02") assert.ok(after.params[key]! > before.params[key]!);
      else assert.equal(after.params[key], before.params[key]);
    }
  }
});

test("B4 horizontal + vertical material binding, L0-pass A09 repair and all six blind pairs across B1–B4", async t => {
  const env = makeTempEnv(t);
  const plates = storyBoards(env.workspaceDir);
  const audio = await synthesizeLocalMasterWav({
    workspaceDir: env.workspaceDir, outRelpath: "inputs/song.wav", durationSec: 4, frequencyHz: 330,
  });
  const lyricsRelpath = "inputs/song.lrc";
  writeFileSync(join(env.workspaceDir, lyricsRelpath), "[00:00.20]同曲审片\n[00:02.00]插画故事\n");
  const reg = await registerLocalLicensedAudioVersion({
    runtime: env.runtime, projectId: env.project.project_id, workspaceDir: env.workspaceDir, audioRelpath: audio.relpath,
    lyrics: { format: "lrc", relpath: lyricsRelpath }, idempotencyKey: "story:blind:v1", title: "Same song",
  });
  const adapter = new AvsOfflineAdapter({ store: env.store, executor: makeOfflineAvsExecutor({
    durationMs: 4000, onRender: () => ({ exportLayouts: true }),
  }) });
  const offlineMv = new OfflineMv(
    { ACP_MV_EVAL_WORKSPACE: env.workspaceDir, ACP_AVS_REPO_ROOT: env.workspaceDir }, async req => {
      const file = (flag: string) => join(env.workspaceDir, req.args[req.args.indexOf(flag) + 1]!);
      const bundle = MvEvalBundleV1.parse(JSON.parse(readFileSync(file("--bundle"), "utf8")));
      assert.deepEqual(bundle.lyrics.layouts![0]!.plate, [100, 700, 900, 780]);
      assert.deepEqual(bundle.lyrics.layouts![1]!.glyphs[0], [120, 721, 136, 754]);
      assert.equal(bundle.framing_targets.length, bundle.shots.length);
      const a09 = bundle.task.direction_id === "B2" && bundle.task.attempt === 1 ? 3.5 : 4.5;
      const { record, exitCode } = makeMvEvalRecordFromBundle(bundle, { kind: "pass", a09 });
      writeFileSync(file("--out"), JSON.stringify(record));
      return { exitCode, stdout: "", stderr: "" };
    },
  );
  const service = new MvMatrixService({ runtime: env.runtime, workspaceDir: env.workspaceDir, dataDir: env.dataDir, adapter, offlineMv });
  const result = await service.executeMatrixBatch({
    projectId: env.project.project_id, songId: reg.song.song_id, versionId: reg.version.version_id,
    sourceAudioRelpath: audio.relpath, lyricsRelpath,
    variants: [
      ...visualPresets.map(preset_id => ({ preset_id, ...(preset_id === "B4_illustrated_story" ? { story_plates: plates } : {}) })),
      { preset_id: "B4_illustrated_story", story_plates: plates, delivery_aspect: "9:16" },
    ],
  });
  assert.equal(result.batch.status, "completed", result.variants.map(v => v.stop_reason).join(", "));
  const jobs = (relpath: string) => HybridRenderJobV1.parse(JSON.parse(readFileSync(join(env.workspaceDir, relpath), "utf8")));
  const b4 = result.variants.filter(v => v.preset_id === "B4_illustrated_story");
  assert.deepEqual(b4.map(v => v.delivery_aspect), ["16:9", "9:16"]);
  for (const variant of b4) {
    const job = jobs(variant.job_relpath!);
    assert.equal(job.output_spec.aspect_preset, variant.delivery_aspect);
    assert.deepEqual(validateAgainstDraft202012(SCHEMA_JOB, job), []);
    assert.equal(ajvValidateJob(job), true);
    assertContrastOverlay(job);
    assert.deepEqual(job.assets, plates.map(({ asset_id, relpath, sha256 }) =>
      ({ kind: "image", asset_id, relpath, sha256, license: "licensed_local" })));
    assert.deepEqual(job.shots.map((s, i) => {
      assert.equal(s.kind, "template");
      assert.equal(s.template_id, "plate.ken_burns_image");
      assert.equal(s.params.plate_asset_id, plates[i]!.asset_id);
      assert.ok(s.params.vignette! > 0 && s.params.grain! > 0);
      return s.params.camera?.motion;
    }), ["push_in", "pan_right", "pull_out", "pan_left"]);
  }
  assert.equal(b4[1]!.eval_sample_id, null);
  const materials = env.store.db.prepare(`SELECT material_id, sha256 FROM materials_v2 WHERE type_id='image'
    AND project_id=? AND json_extract(metadata_json,'$.source_kind')='local_licensed_image'`).all(env.project.project_id);
  assert.equal(materials.length, plates.length);
  assert.deepEqual(new Set(materials.map(m => m.sha256)), new Set(plates.map(p => p.sha256)));
  for (const m of materials) assert.equal(sha256Hex(env.runtime.readMaterialV2Bytes(String(m.material_id)).bytes), m.sha256);

  const b2 = result.variants.find(v => v.direction_id === "B2")!;
  assert.deepEqual(b2.history.map(h => [h.eval_l0_result, h.a09_contrast]), [["pass", 3.5], ["pass", 4.5]]);
  assert.ok(b2.history[1]!.rework_actions.some(a => a.includes("A09<4.5")));
  const revised = jobs(b2.job_relpath!);
  assertContrastOverlay(revised);
  assert.equal(revised.lyrics_overlay.colors!.secondary_hex, "#FFFFFF");
  assert.equal(revised.lyrics_overlay.colors!.shadow_opacity, 1);
  assert.notEqual(b2.history[0]!.final_mv_sha256, b2.final_mv_sha256);
  assert.equal(env.store.db.prepare("SELECT count(*) AS n FROM mv_eval_revisions WHERE task_id=?").get(b2.eval_task_id!)!.n, 2);
  const batches = env.store.db.prepare("SELECT batch_id,state FROM mv_eval_batches").all();
  assert.equal(batches.length, 1);
  assert.equal(result.blind_batch_id, batches[0]!.batch_id);
  const session = JSON.parse(String(batches[0]!.state)) as Session;
  const directions = new Map(session.samples.map(s => [s.blind_id, s.bundle.task.direction_id]));
  assert.ok(session.samples.every(s => s.batch_size === 4 && !s.bundle.synthetic));
  for (let i = 0; i < 4; i++) {
    const item = service.ledger.getItem();
    assert.equal(item.stage, "review");
    assert.equal(item.session_id, session.session_id);
    await service.ledger.write("seal_review", { event_id: randomUUID(), payload: {
      blind_id: item.blind_id, scores: { V: 4, R: 4, L: 4, N: 4, W: 4 }, novelty: "yes",
      recognized: false, elapsed_s: 30, failures: [], note: "blind",
    } });
  }
  const pairs = new Set<string>();
  for (let i = 0; i < 6; i++) {
    const item = service.ledger.getItem();
    assert.equal(item.stage, "pair");
    assert.equal(item.session_id, session.session_id);
    pairs.add([directions.get(item.first), directions.get(item.second)].sort().join("-"));
    await service.ledger.write("seal_pair", { event_id: randomUUID(), payload: {
      pair_id: item.pair_id, choice: "tie", elapsed_s: 30, recognized: false,
    } });
  }
  assert.deepEqual([...pairs].sort(), ["B1-B2", "B1-B3", "B1-B4", "B2-B3", "B2-B4", "B3-B4"]);
  assert.equal(service.ledger.getItem().stage, "sealed");
  await service.ledger.write("materialize_snapshot", { event_id: randomUUID(),
    payload: { session_id: session.session_id, calibration_version: "cal.1.0.0" } });

  // Even an L0 pass cannot enter blind review if the revision budget ends below 4.5.
  const exhausted = await service.executeMatrixBatch({
    projectId: env.project.project_id, songId: reg.song.song_id, versionId: reg.version.version_id,
    sourceAudioRelpath: audio.relpath, lyricsRelpath, maxRevisions: 1, variants: [{ preset_id: "B2_dynamic_lyrics" }],
  });
  assert.equal(exhausted.variants[0]!.status, "failed");
  assert.match(exhausted.variants[0]!.stop_reason!, /A09<4.5:3.5/);
  assert.equal(service.ledger.getItem().stage, "sealed");
});

test("P2-2: shared G07 normalization (-14.0 LUFS / <= -2.5 dBTP) counts all and only participating directions", async t => {
  const env = makeTempEnv(t);
  await withZeroPaidMode(async () => {
    const baseSynth = await synthesizeLocalMasterWav({
      workspaceDir: env.workspaceDir,
      outRelpath: "inputs/p22_loud.wav",
      durationSec: 4,
      frequencyHz: 330,
      normalizeLoudness: false,
    });
    const quietRel = "inputs/p22_quiet.wav";
    const quietAbs = join(env.workspaceDir, quietRel);
    execFileSync("ffmpeg", [
      "-nostdin", "-v", "error", "-y",
      "-i", baseSynth.absPath,
      "-af", "volume=-16dB",
      "-ar", "48000", "-ac", "2", "-c:a", "pcm_s16le",
      quietAbs,
    ]);
    const quietBefore = await measureLoudness(quietAbs);
    assert.ok((quietBefore.integrated_lufs ?? 0) < -18, `expected quiet source < -18 LUFS, got ${quietBefore.integrated_lufs}`);

    writeFileSync(join(env.workspaceDir, "inputs/p22.lrc"), "[00:00.20]响度返工测试\n[00:02.00]自动归一化\n", "utf8");
    const reg = await registerLocalLicensedAudioVersion({
      runtime: env.runtime,
      projectId: env.project.project_id,
      workspaceDir: env.workspaceDir,
      audioRelpath: quietRel,
      idempotencyKey: "import:p22:v1",
      lyrics: { format: "lrc", relpath: "inputs/p22.lrc" },
      title: "P2-2 Loudness Rework",
    });

    const tmpTl = makeTimelineDoc({ srcRelpath: quietRel, srcSha: reg.audioMaterial.sha256, normRelpath: quietRel, normSha: reg.audioMaterial.sha256, fps: 30, durationMs: 4000 });
    const planned = planMvMatrixReworkAdjustment({
      presetId: "B1_spectrum_rhythm",
      nextRevision: 2,
      failedCheckIds: ["G07"],
      errorCodes: ["E_LUFS_I", "E_TRUE_PEAK"],
      timeline: tmpTl,
    });
    assert.equal(planned.renormalize_audio, true);
    assert.equal(planned.target_lufs, -14.0);
    assert.equal(planned.target_true_peak_dbtp, -2.5);
    assert.ok(planned.applied_actions.some(a => a.startsWith("normalize_audio_loudness:")));

    const directNorm = await normalizeLocalAudioLoudness({
      workspaceDir: env.workspaceDir,
      inputRelpath: quietRel,
      outRelpath: "work/p22_direct_norm.wav",
    });
    assert.ok(directNorm.integrated_lufs !== null && directNorm.integrated_lufs >= -15 && directNorm.integrated_lufs <= -13);
    assert.ok(directNorm.true_peak_dbtp !== null && directNorm.true_peak_dbtp <= -2.0);

    const adapter = new AvsOfflineAdapter({ store: env.store, executor: makeOfflineAvsExecutor({ durationMs: 4000 }) });
    const seenAudioShas: string[] = [];
    let normalizeB1 = true;
    const offlineMv = new OfflineMv(
      { ACP_MV_EVAL_WORKSPACE: env.workspaceDir, ACP_AVS_REPO_ROOT: env.workspaceDir },
      async req => {
        const ws = req.args[req.args.indexOf("--workspace") + 1]!;
        const bundleRel = req.args[req.args.indexOf("--bundle") + 1]!;
        const outRel = req.args[req.args.indexOf("--out") + 1]!;
        const bundle = MvEvalBundleV1.parse(JSON.parse(readFileSync(join(ws, bundleRel), "utf8")));
        seenAudioShas.push(bundle.reference_audio.sha256);
        if (bundle.reference_audio.sha256 === reg.audioMaterial.sha256 && (normalizeB1 || bundle.task.direction_id !== "B1")) {
          const { record } = makeMvEvalRecordFromBundle(bundle, { kind: "pass" });
          const g07 = record.l0.checks.find(c => c.id === "G07")!;
          g07.result = "fail";
          g07.action = "rework";
          g07.error_codes = ["E_LUFS_I"];
          record.l0.result = "fail";
          record.l0.action = "rework";
          record.l0.events.push({
            id: "ev_g07_1",
            check_id: "G07",
            code: "E_LUFS_I",
            start_ms: 0,
            end_ms: 4000,
            scope: "audio",
            asset_id: "master",
            value: quietBefore.integrated_lufs ?? -28,
            threshold: -15,
            unit: "LUFS",
            evidence_id: g07.evidence_id,
            disposition: "open",
            exception_id: null,
          });
          record.efficiency.attempts.at(-1)!.l0 = "fail";
          record.efficiency.first_pass = false;
          for (const atom of record.l1!.atoms) {
            if (atom.id === "E05") { atom.raw_value = 0; atom.normalized_0_100 = 0; }
          }
          writeFileSync(join(ws, outRel), JSON.stringify(record), "utf8");
          return { exitCode: 2, stdout: "", stderr: "" };
        }
        const { record, exitCode } = makeMvEvalRecordFromBundle(bundle, { kind: "pass" });
        writeFileSync(join(ws, outRel), JSON.stringify(record), "utf8");
        return { exitCode, stdout: "", stderr: "" };
      },
    );

    const service = new MvMatrixService({ runtime: env.runtime, workspaceDir: env.workspaceDir, dataDir: env.dataDir, adapter, offlineMv, verifyMedia: true });
    const res = await service.executeMatrixBatch({
      projectId: env.project.project_id,
      songId: reg.song.song_id,
      versionId: reg.version.version_id,
      sourceAudioRelpath: quietRel,
      lyricsRelpath: "inputs/p22.lrc",
      fps: 30,
      runEval: true,
      variants: visualPresets.slice(0, 3).map(preset_id => ({ preset_id })),
    });

    const v = res.variants[0]!;
    assert.equal(v.status, "passed", `expected passed, got ${v.status}, stop_reason=${v.stop_reason}`);
    assert.equal(v.revision, 2);
    assert.equal(seenAudioShas.length, 6);
    assert.equal(new Set(seenAudioShas).size, 2);
    assert.ok(res.variants.every(v => v.status === "passed" && v.revision === 2), res.variants.map(v => v.stop_reason).join(", "));
    assert.ok(res.variants.every(v => v.eval_task_id?.endsWith("_norm_r2")));
    assert.match(res.blind_batch_id!, /_norm_r2$/);
    const loadSession = (id: string) => JSON.parse(String(env.store.db.prepare(
      "SELECT state FROM mv_eval_batches WHERE batch_id=?").get(id)!.state)) as Session;
    const all = loadSession(res.blind_batch_id!);
    assert.equal(all.samples.length, 3);
    assert.ok(all.samples.every(s => s.batch_size === 3 && s.bundle.reference_audio.sha256 !== reg.audioMaterial.sha256));
    assert.deepEqual(all.samples.map(s => s.bundle.task.direction_id).sort(), ["B1", "B2", "B3"]);
    const item = service.ledger.getItem();
    assert.equal(item.stage, "review");
    assert.equal(item.session_id, all.session_id);
    const normMeta = v.history[1]?.loudness_normalized;
    assert.ok(normMeta && normMeta.measured_lufs !== null && normMeta.measured_lufs >= -15 && normMeta.measured_lufs <= -13);
    assert.ok(normMeta && normMeta.measured_true_peak_dbtp !== null && normMeta.measured_true_peak_dbtp <= -2.0);
    normalizeB1 = false;
    const partial = await service.executeMatrixBatch({
      projectId: env.project.project_id, songId: reg.song.song_id, versionId: reg.version.version_id,
      sourceAudioRelpath: quietRel, lyricsRelpath: "inputs/p22.lrc",
      variants: visualPresets.slice(0, 3).map(preset_id => ({ preset_id })),
    });
    assert.equal(partial.batch.status, "completed", partial.variants.map(v => v.stop_reason).join(", "));
    const subset = loadSession(`${partial.blind_batch_id}_norm_r2`);
    assert.deepEqual(subset.samples.map(s => s.bundle.task.direction_id).sort(), ["B2", "B3"]);
    assert.ok(subset.samples.every(s => s.batch_size === 2));
  });
});

function assertStageSharpness(record: MvEvalRecordV1) {
  const a06 = record.l1?.atoms.find(atom => atom.id === "A06");
  assert.ok(typeof a06?.raw_value === "number" && a06.raw_value >= 0.068, `A06 raw: ${a06?.raw_value}`);
  assert.ok(a06.normalized_0_100 != null && a06.normalized_0_100 >= 60, `A06 score: ${a06.normalized_0_100}`);
}

test("A06 requires both the raw sharpness floor and a normalized score of at least 60", () => {
  const record = structuredClone(GOLDEN_RECORD);
  const atom = record.l1!.atoms.find(a => a.id === "A06")!;
  atom.raw_value = 0.068;
  atom.normalized_0_100 = 60;
  assertStageSharpness(record);
  atom.raw_value = 0.06799;
  assert.throws(() => assertStageSharpness(record), /A06 raw/);
  atom.raw_value = 0.31;
  atom.normalized_0_100 = 26.67;
  assert.throws(() => assertStageSharpness(record), /A06 score/);
});

// Optional real AVS CLI integration test. ACP_MV_MATRIX_FIXTURES adds a licensed
// 30s master.wav and five ordered boards (01.png ... 05.png) for the full B1–B4 run.
test(
  "P3-1 optional real AVS CLI zero-mock dual-repo e2e (requires ACP_AVS_REPO_ROOT and ACP_AVS_PYTHON)",
  {
    skip: !(process.env.ACP_AVS_REPO_ROOT && process.env.ACP_AVS_PYTHON)
      ? "set ACP_AVS_REPO_ROOT and ACP_AVS_PYTHON to run real AVS CLI integration"
      : false,
    timeout: 1_200_000,
  },
  async t => {
    const env = makeTempEnv(t);
    const netGuard = installOutboundNetworkGuard();
    t.after(() => netGuard.restore());

    const avsRepoRoot = process.env.ACP_AVS_REPO_ROOT!;
    const avsPython = process.env.ACP_AVS_PYTHON!;
    const humanToken = randomUUID() + randomUUID().replace(/-/g, "");
    const humanHeaders = { "x-acp-human-token": humanToken };

    await withZeroPaidMode(async () => {
      const fixtures = process.env.ACP_MV_MATRIX_FIXTURES;
      const audioRelpath = "inputs/real_avs_30s.wav";
      let plates: MvMatrixStoryPlate[] | undefined;
      if (fixtures) {
        mkdirSync(join(env.workspaceDir, "inputs"), { recursive: true });
        writeFileSync(join(env.workspaceDir, audioRelpath), readFileSync(join(fixtures, "master.wav")));
        plates = ["01", "02", "03", "04", "05"].map(id => {
          const bytes = readFileSync(join(fixtures, `${id}.png`));
          const relpath = `inputs/board-${id}.png`;
          writeFileSync(join(env.workspaceDir, relpath), bytes);
          return { asset_id: `board_${id}`, relpath, sha256: sha256Hex(bytes), source: "local_licensed_image" };
        });
      } else {
        await synthesizeLocalMasterWav({
          workspaceDir: env.workspaceDir, outRelpath: audioRelpath, durationSec: 30,
          frequencyHz: 220, secondaryFrequencyHz: 330, normalizeLoudness: true,
        });
      }
      // Three-second cues give slow pans visible transitions throughout the
      // 30s sync window. G02 still has to verify markers in the encoded video.
      const lrc = [
        "[00:01.00]零付费离线夜色渐明",
        "[00:04.00]列车穿过雨中的长桥",
        "[00:07.00]真实双仓逐帧核验节拍",
        "[00:10.00]车窗映出街边的灯",
        "[00:13.00]无字干净画面对比参考",
        "[00:16.00]隧道出口渐渐明亮",
        "[00:19.00]响度对齐十四分贝标准",
        "[00:22.00]站台倒影落在水面",
        "[00:25.00]盲评审片揭盲终审闭环",
        "[00:28.00]窗边的灯还亮着",
      ].join("\n") + "\n";
      writeFileSync(join(env.workspaceDir, "inputs/real_avs_30s.lrc"), lrc, "utf8");

      const reg = await registerLocalLicensedAudioVersion({
        runtime: env.runtime,
        projectId: env.project.project_id,
        workspaceDir: env.workspaceDir,
        audioRelpath,
        idempotencyKey: "import:real-avs:30s",
        lyrics: { format: "lrc", relpath: "inputs/real_avs_30s.lrc" },
        title: "Real AVS Zero-Mock 30s",
        license: fixtures ? "licensed_local" : "original-self-owned",
        engine: fixtures ? "local_licensed_master" : "local_synthesized_master",
      });

      const songs = new SongService(env.runtime);
      const acceptances = new SongHumanAcceptanceService(env.runtime);
      const acceptance = await acceptances.create(reg.song.song_id, reg.version.version_id, {
        audio_role: "audio",
        candidate: { material_id: reg.audioMaterial.material_id, sha256: reg.audioMaterial.sha256 },
        decision: "approve",
        notes: "真实双仓测试本地母带定稿",
        heard: { duration_sec: 30, windows: [[0, 30]], coverage_ratio: 1 },
      });
      const selected = songs.select(reg.song.song_id, { version_id: reg.version.version_id, expected_revision: reg.song.revision });
      songs.finalize(reg.song.song_id, {
        version_id: reg.version.version_id,
        expected_revision: selected.revision,
        acceptance: {
          kind: "human",
          audio_role: "audio",
          candidate: { material_id: reg.audioMaterial.material_id, sha256: reg.audioMaterial.sha256 },
          human_acceptance_id: acceptance.acceptance_id,
          reviewer: "user-web-song-pipeline",
          reason: "真实双仓测试定稿",
        },
      });

      const adapter = new AvsOfflineAdapter({ avsRepoRoot, pythonBin: avsPython, store: env.store });
      const offlineMv = new OfflineMv({
        ...process.env,
        ACP_MV_EVAL_WORKSPACE: env.workspaceDir,
        ACP_AVS_REPO_ROOT: avsRepoRoot,
        ACP_AVS_PYTHON: avsPython,
      });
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

      const matrixRes = await service.executeMatrixBatch({
        projectId: env.project.project_id,
        songId: reg.song.song_id,
        versionId: reg.version.version_id,
        sourceAudioRelpath: audioRelpath,
        lyricsRelpath: "inputs/real_avs_30s.lrc",
        fps: 30,
        runEval: true,
        syntheticEval: false,
        variants: plates ? [
          { preset_id: "B1_spectrum_rhythm" },
          { preset_id: "B2_dynamic_lyrics" },
          { preset_id: "B3_geometric_atmos" },
          { preset_id: "B4_illustrated_story", story_plates: plates },
        ] : [
          { preset_id: "B1_spectrum_rhythm", delivery_aspect: "16:9", track_palette_id: "track_01_city_night" },
          { preset_id: "B2_dynamic_lyrics", delivery_aspect: "16:9", track_palette_id: "track_02_warm_folk" },
          { preset_id: "B3_geometric_atmos", delivery_aspect: "16:9", track_palette_id: "track_03_midnight_bounce" },
        ],
      });

      const passed = matrixRes.variants.filter(v => v.status === "passed");
      assert.equal(passed.length, plates ? 4 : 3, JSON.stringify(matrixRes.variants.map(v => ({
        key: v.variant_key, status: v.status, l0: v.eval_l0_result, stop: v.stop_reason,
      }))));
      const row = env.store.db.prepare("SELECT state FROM mv_eval_batches WHERE batch_id=?").get(matrixRes.blind_batch_id);
      const { samples } = JSON.parse(String(row!.state)) as Session;
      for (const variant of passed) {
        const sample = samples.find(s => s.bundle.task.sample_id === variant.eval_sample_id);
        assert.ok(sample?.record && !sample.bundle.synthetic, variant.variant_key);
        const { record, bundle } = sample;
        assert.equal(record.record_id, variant.eval_record_id);
        const gates = record.l0.checks.map(c => `${c.id}=${c.result}`).sort();
        const a09 = record.l1?.atoms.find(a => a.id === "A09");
        t.diagnostic(JSON.stringify({ direction: variant.direction_id, batch: bundle.task.batch_id,
          record: record.record_id, attempt: bundle.task.attempt, video: bundle.video_sha256,
          boxes: bundle.framing_targets.map(c => c.target), gates,
          metrics: record.l1?.atoms.filter(a => a.id === "A06" || a.id === "A09") }));
        assert.deepEqual(gates, Array.from({ length: 9 }, (_, i) => `G0${i}=pass`));
        assertStageSharpness(record);
        assert.ok(typeof a09?.raw_value === "number" && a09.raw_value >= 4.5, `A09 raw: ${a09?.raw_value}`);
      }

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
      registerSongMVConfirmationRoutes(app, new SongMVConfirmationService(env.runtime), () => {});
      await app.ready();
      t.after(() => app.close());

      if (passed.length === matrixRes.variants.length) {
        let sessionId = "";
        for (let i = 0; i < passed.length; i++) {
          const item = (await app.inject({ method: "GET", url: "/mv-eval/get_blind_item", headers: humanHeaders })).json() as Record<string, unknown>;
          assert.equal(item.stage, "review");
          sessionId = String(item.session_id);
          const seal = await app.inject({
            method: "POST",
            url: "/mv-eval/seal_review",
            headers: humanHeaders,
            payload: {
              event_id: `real-rev-${i}`,
              payload: { blind_id: item.blind_id, scores: { V: 4, R: 5, L: 4, N: 4, W: 5 }, novelty: "yes", recognized: false, elapsed_s: 40, failures: [], note: "真实 AVS 盲评" },
            },
          });
          assert.equal(seal.statusCode, 200);
        }
        let pairCount = 0;
        while (true) {
          const item = (await app.inject({ method: "GET", url: "/mv-eval/get_blind_item", headers: humanHeaders })).json() as Record<string, unknown>;
          if (item.stage === "sealed") break;
          const vote = await app.inject({
            method: "POST",
            url: "/mv-eval/seal_pair",
            headers: humanHeaders,
            payload: { event_id: `real-pair-${pairCount++}`, payload: { pair_id: item.pair_id, choice: pairCount % 2 === 0 ? "left" : "right", elapsed_s: 15, recognized: false } },
          });
          assert.equal(vote.statusCode, 200);
        }
        const reveal = await app.inject({
          method: "POST",
          url: "/mv-eval/materialize_snapshot",
          headers: humanHeaders,
          payload: { event_id: "real-reveal-1", payload: { session_id: sessionId, calibration_version: "cal.1.0.0" } },
        });
        assert.equal(reveal.statusCode, 200);
        const snapshotId = String(reveal.json().snapshot_id);
        const dash = (await app.inject({ method: "GET", url: `/mv-eval/snapshot/${snapshotId}`, headers: humanHeaders })).json();
        const winner = passed.find(v => v.eval_sample_id === String(dash.snapshot.rows[0].sample_id))!;
        const proposal = service.proposeVariantForConfirmation(winner.variant_id);
        const sign = await app.inject({
          method: "POST",
          url: "/mv-eval/record_owner_decision",
          headers: humanHeaders,
          payload: { event_id: "real-approve-1", payload: { snapshot_id: snapshotId, sample_id: winner.eval_sample_id, artifact_sha256: winner.final_mv_sha256, decision: "approve" } },
        });
        assert.equal(sign.statusCode, 200);
        const confirm = await app.inject({
          method: "POST",
          url: `/songs/${reg.song.song_id}/versions/${reg.version.version_id}/mv-confirmations`,
          headers: humanHeaders,
          payload: { decision: "approve", mv_material_id: proposal.mv_material_id, mv_sha256: proposal.mv_sha256, proposal_digest: proposal.proposal_digest, note: "真实 AVS 终审确认" },
        });
        assert.equal(confirm.statusCode, 200);
      }
    });

    assert.equal(netGuard.getOutboundCount(), 0);
  },
);
