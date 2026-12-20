import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync, readFileSync, statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, basename, sep } from "node:path";
import { ffmpeg, ffprobe } from "../media/ff.ts";
import { measureS16lePcm } from './pcm-signal-metrics.ts';
import type { StageContext, LoadedArtifact } from "./service.ts";

export type AudioMetrics = { schema: "a1-audio-technical-v1"; material_id: string; source_sha256: string; decoded_pcm_sha256: string; full_decode: true; duration_sec: number; sample_rate_hz: number; channels: number; sample_frames: number; all_samples_finite: true; finite_sample_scope: "decoded_s16le"; peak_dbfs: number | null; rms_dbfs: number | null; clipped_sample_fraction: number; silent_window_fraction: number; all_silent: boolean; method: "original_rate_channels_full_int16_pcm" };
export type AudioRequirement = { material_id: string; source_sha256: string; logical_id: string; state_id: string | null; expected_voice: string | null; voice_source: string | null; expected_text: string | null; duration_sec: number | null; decoded_pcm_sha256: string | null; technical_checks: { check_id: string; passed: boolean; evidence: string }[]; required_checks: string[]; technical_report?: AudioMetrics; observation_proof?: AudioObservationProof | null };
type Finding = { kind: "hard" | "soft"; locator: string; evidence: string; reason: string };
type Judgment = { decision: "pass" | "rework" | "cannot_judge"; reason: string; findings: Finding[]; soft_semantic_only: boolean };
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const metricsCache = new Map<string, Promise<AudioMetrics>>();
type ExpectedAudio = { sample_rate_hz?: number; channels?: number; duration_sec?: number; duration_tolerance_sec?: number };
/** Local full decoding only; signal measurements never prove identity, speech content or listening quality. */
export async function probeA1AudioArtifact(artifact: LoadedArtifact, expected: ExpectedAudio = {}): Promise<AudioMetrics> {
  if (!artifact.source_verified || !artifact.mime_type.startsWith("audio/") || digest(artifact.bytes) !== artifact.ref.sha256) throw new Error("A1_AUDIO_SOURCE_INVALID");
  for (const [name, value] of Object.entries(expected)) if (typeof value !== "number" || !Number.isFinite(value) || (name === "duration_tolerance_sec" ? value < 0 : value <= 0)) throw new Error("A1_AUDIO_EXPECTED_SPEC_INVALID");
  const key = `${artifact.project_id}:${artifact.ref.material_id}:${artifact.ref.sha256}:${artifact.mime_type}`;
  let task = metricsCache.get(key);
  if (!task) { task = decodeA1AudioArtifact(artifact); metricsCache.set(key, task); if (metricsCache.size > 128) metricsCache.delete(metricsCache.keys().next().value!); task.catch(() => { if (metricsCache.get(key) === task) metricsCache.delete(key); }); }
  const report = await task;
  if (expected.sample_rate_hz !== undefined && expected.sample_rate_hz !== report.sample_rate_hz || expected.channels !== undefined && expected.channels !== report.channels || expected.duration_sec !== undefined && Math.abs(expected.duration_sec - report.duration_sec) > (expected.duration_tolerance_sec ?? 1 / report.sample_rate_hz)) throw new Error("A1_AUDIO_LOCKED_SPEC_MISMATCH");
  return { ...report };
}
async function decodeA1AudioArtifact(artifact: LoadedArtifact): Promise<AudioMetrics> {
  const dir = mkdtempSync(join(tmpdir(), "acp-sop-audio-audit-"));
  try {
    const source = join(dir, "source.audio"), pcm = join(dir, "full.s16le"); writeFileSync(source, artifact.bytes);
    const info = await ffprobe(source), rate = info.sample_rate_hz, channels = info.channels, duration = info.duration_sec;
    if (info.kind !== "audio" || !rate || !channels || !duration || !Number.isFinite(duration) || duration <= 0 || rate <= 0 || channels <= 0) throw new Error("A1_AUDIO_METADATA_INVALID");
    if (duration > 300 || rate * channels * duration * 4 > 128 * 1024 * 1024) throw new Error("A1_AUDIO_FULL_DECODE_CAPACITY_EXCEEDED_NO_TRUNCATION");
    if (artifact.mime_type === "audio/flac" && info.codec !== "flac") throw new Error("A1_AUDIO_FLAC_CODEC_MISMATCH");
    await ffmpeg(["-v", "error", "-xerror", "-i", source, "-map", "0:a:0", "-c:a", "pcm_s16le", "-f", "s16le", pcm], { timeoutMs: 120000 });
    if (statSync(pcm).size > 128 * 1024 * 1024) throw new Error("A1_AUDIO_PCM_CAPACITY_EXCEEDED");
    const bytes = readFileSync(pcm); if (!bytes.length || bytes.length % (2 * channels)) throw new Error("A1_AUDIO_PCM_INVALID");
    const measured=measureS16lePcm(bytes,rate,channels),frames=measured.sample_frames;
    if (Math.abs(frames / rate - duration) > 0.1) throw new Error("A1_AUDIO_FULL_DECODE_DURATION_MISMATCH");
    return { schema: "a1-audio-technical-v1", material_id: artifact.ref.material_id, source_sha256: artifact.ref.sha256, decoded_pcm_sha256: digest(bytes), full_decode: true, duration_sec: frames / rate, sample_rate_hz: rate, channels, sample_frames: frames, all_samples_finite: true, finite_sample_scope: "decoded_s16le", peak_dbfs: measured.peak_dbfs, rms_dbfs: measured.rms_dbfs, clipped_sample_fraction: measured.clipped_sample_fraction, silent_window_fraction: measured.silent_window_fraction, all_silent: measured.all_silent, method: "original_rate_channels_full_int16_pcm" };
  } finally { const target = resolve(dir); if (target.startsWith(resolve(tmpdir()) + sep) && basename(target).startsWith("acp-sop-audio-audit-")) rmSync(target, { recursive: true, force: true }); }
}
export function audioTechnicalChecks(report: AudioMetrics): AudioRequirement["technical_checks"] {
  return [
    { check_id: "full_decode", passed: report.full_decode === true && report.sample_frames > 0, evidence: `${report.source_sha256}→${report.decoded_pcm_sha256}; ${report.sample_frames} PCM frames` },
    { check_id: "valid_duration_rate_channels", passed: Number.isFinite(report.duration_sec) && report.duration_sec > 0 && report.sample_rate_hz > 0 && report.channels > 0, evidence: `${report.duration_sec}s/${report.sample_rate_hz}Hz/${report.channels}channels` },
    { check_id: "decoded_finite_samples", passed: report.all_samples_finite, evidence: "全量有界s16le PCM样本" },
    { check_id: "audible_signal", passed: !report.all_silent, evidence: `peak_dbfs=${report.peak_dbfs}; silence20ms_fraction=${report.silent_window_fraction}; near_full_scale_fraction=${report.clipped_sample_fraction}; 后两项仅检测信号` },
  ];
}
export function buildA1AudioAuditRequirements(context: StageContext, metrics: AudioMetrics[] = []): AudioRequirement[] {
  const manifest = context.outputs.find(o => o.slot === "assets"); if (!manifest) throw new Error("A1_AUDIO_ASSETS_MISSING");
  const bindings = JSON.parse(manifest.artifact.bytes.toString("utf8")).bindings; if (!Array.isArray(bindings)) throw new Error("A1_AUDIO_BINDINGS_INVALID");
  return bindings.filter(b => b.kind === "voice").map(b => {
    if (!b.logical_id || !b.artifact?.material_id || !/^[a-f0-9]{64}$/.test(b.artifact.sha256)) throw new Error("A1_AUDIO_BINDING_IDENTITY_INVALID");
    let expectedVoice: string | null = null, voiceSource: string | null = null;
    for (const p of context.parent_outputs.filter(p => p.stage === "B0")) {
      const bible = JSON.parse(p.artifact.bytes.toString("utf8")).production_bible;
      const entries = bible?.characters?.filter((c: { name: string }) => c.name === b.logical_id);
      if (entries?.length === 1) { const c = entries[0]; expectedVoice = [c.voice_profile, c.voice_instruct].filter((s: unknown) => typeof s === "string" && s.trim()).join("；") || null; voiceSource = `${p.artifact.ref.material_id}:${p.artifact.ref.sha256}:characters.${b.logical_id}`; }
    }
    // No invented transcript requirement: an explicit frozen manifest field is needed.
    const measured = metrics.find(m => m.material_id === b.artifact.material_id && m.source_sha256 === b.artifact.sha256);
    return { material_id: b.artifact.material_id, source_sha256: b.artifact.sha256, logical_id: b.logical_id, state_id: b.state_id ?? null, expected_voice: expectedVoice, voice_source: voiceSource, expected_text: typeof b.synthesis_text === "string" && b.synthesis_text.trim() ? b.synthesis_text : null, duration_sec: measured?.duration_sec ?? null, decoded_pcm_sha256: measured?.decoded_pcm_sha256 ?? null, technical_checks: measured ? audioTechnicalChecks(measured) : [], ...(measured ? { technical_report: measured } : {}), required_checks: ["intelligibility", "no_artifacts", "locked_voice_match", "complete_listening"] };
  });
}
export type AudioObservationProof = { material_id: string; source_sha256: string; observed_sha256: string; representation: "source_audio" | "derived_audio"; full_duration_sec: number; covered_start_sec: number; covered_end_sec: number; verified: boolean };
export function normalizeNativeAudioObservation(raw: unknown, measured: AudioMetrics, sourceVerified: boolean): AudioObservationProof | null {
  const p = raw as Record<string, unknown> | null;
  if (!sourceVerified || !p || p.schema !== "acp-omp-native-audio-observation-v2" || p.hook_contract !== "synchronous_in_place_payload_v2" || p.representation !== "native_full_audio" || p.material_id !== measured.material_id || p.source_sha256 !== measured.source_sha256 || p.pcm_sha256 !== measured.decoded_pcm_sha256 || p.sample_rate !== measured.sample_rate_hz || p.channels !== measured.channels || p.frames !== measured.sample_frames || typeof p.duration_sec !== "number" || !Number.isFinite(p.duration_sec) || Math.abs(p.duration_sec - measured.duration_sec) > 1 / measured.sample_rate_hz || [p.decoded_wav_sha256, p.wire_payload_sha256, p.wire_audio_data_sha256].some(v => typeof v !== "string" || !/^[a-f0-9]{64}$/.test(v)) || p.wire_audio_data_sha256 !== p.decoded_wav_sha256) return null;
  return { material_id: measured.material_id, source_sha256: measured.source_sha256, observed_sha256: String(p.decoded_wav_sha256), representation: "derived_audio", full_duration_sec: measured.duration_sec, covered_start_sec: 0, covered_end_sec: measured.duration_sec, verified: true };
}
/** Gateway (Qwen) side of the SOP dual protocol: the exact source audio bytes were the gateway payload (acp-gateway-omni-audio-observation-v1), so the observed SHA is the source SHA and the whole measured duration is covered. */
export function normalizeGatewayAudioObservation(raw: unknown, measured: AudioMetrics, sourceVerified: boolean): AudioObservationProof | null {
  const p = raw as Record<string, unknown> | null;
  if (!sourceVerified || !p || p.schema !== "acp-gateway-omni-audio-observation-v1" || p.source !== "local_gateway" || p.material_id !== measured.material_id || p.source_sha256 !== measured.source_sha256 || p.wire_audio_data_sha256 !== measured.source_sha256 || p.full_source_payload !== true || [p.request_sha256, p.response_sha256].some(v => typeof v !== "string" || !/^[a-f0-9]{64}$/.test(v))) return null;
  return { material_id: measured.material_id, source_sha256: measured.source_sha256, observed_sha256: String(p.wire_audio_data_sha256), representation: "source_audio", full_duration_sec: measured.duration_sec, covered_start_sec: 0, covered_end_sec: measured.duration_sec, verified: true };
}
/** Caller must supply trusted native observation proofs, never model-authored or merely ASR transcripts. */
export function enforceA1AudioAudit(raw: unknown, base: Judgment, requirements: AudioRequirement[], metrics: AudioMetrics[], proofs: AudioObservationProof[]): Judgment & { audio_checks: unknown[] } {
  const entries = (raw as { audio_checks?: unknown })?.audio_checks;
  if (!Array.isArray(entries) || entries.length !== requirements.length || !requirements.length) throw new Error("A1_AUDIO_AUDIT_COVERAGE_MISSING");
  const findings = [...base.findings]; let unknown = base.decision === "cannot_judge"; const seen = new Set<string>();
  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || Object.keys(entry).some(k => !["material_id", "source_sha256", "logical_id", "state_id", "decoded_pcm_sha256", "observed_sha256", "heard_text", "voice_description", "observations", "checks"].includes(k))) throw new Error("A1_AUDIO_AUDIT_FIELDS_INVALID");
    const req = requirements.find(r => r.material_id === entry?.material_id && r.source_sha256 === entry.source_sha256 && r.logical_id === entry.logical_id && r.state_id === entry.state_id);
    if (!req || seen.has(req.material_id)) throw new Error("A1_AUDIO_AUDIT_IDENTITY_MISMATCH"); seen.add(req.material_id);
    const measured = metrics.find(m => m.material_id === req.material_id && m.source_sha256 === req.source_sha256);
    const proof = proofs.find(p => p.verified && ["source_audio", "derived_audio"].includes(p.representation) && p.material_id === req.material_id && p.source_sha256 === req.source_sha256 && /^[a-f0-9]{64}$/.test(p.observed_sha256) && p.covered_start_sec === 0 && Number.isFinite(p.full_duration_sec) && Number.isFinite(p.covered_end_sec) && Math.abs(p.covered_end_sec - p.full_duration_sec) <= 0.05);
    if (!measured || !proof || Math.abs(proof.full_duration_sec - measured.duration_sec) > 0.05 || entry.decoded_pcm_sha256 !== measured.decoded_pcm_sha256 || entry.observed_sha256 !== proof.observed_sha256) throw new Error("A1_AUDIO_REAL_LISTENING_PROOF_MISSING");
    if (typeof entry.heard_text !== "string" || !entry.heard_text.trim() || typeof entry.voice_description !== "string" || !entry.voice_description.trim() || !Array.isArray(entry.observations) || !entry.observations.length) throw new Error("A1_AUDIO_LISTENING_DESCRIPTION_MISSING");
    // Evidence windows must cover the union of the entire decoded time axis.
    // Permit at most one original-rate sample of boundary rounding, not 20ms
    // or a sum of overlapping windows that leaves an unheard tail/gap.
    const coverageTolerance = 1 / measured.sample_rate_hz;
    for (const observation of entry.observations) if (!Number.isFinite(observation.start_sec) || !Number.isFinite(observation.end_sec) || observation.start_sec < 0 || observation.end_sec <= observation.start_sec || observation.end_sec > measured.duration_sec + coverageTolerance || typeof observation.evidence !== "string" || !observation.evidence.trim()) throw new Error("A1_AUDIO_POSITIONAL_EVIDENCE_INVALID");
    const windows = [...entry.observations].sort((a, b) => a.start_sec - b.start_sec || a.end_sec - b.end_sec);
    let coveredUntil = 0;
    for (const window of windows) {
      if (window.start_sec > coveredUntil + coverageTolerance) throw new Error("A1_AUDIO_OBSERVATION_COVERAGE_GAP");
      coveredUntil = Math.max(coveredUntil, window.end_sec);
    }
    if (coveredUntil < measured.duration_sec - coverageTolerance) throw new Error("A1_AUDIO_OBSERVATION_COVERAGE_TAIL_MISSING");
    if (!entry.checks || Object.keys(entry.checks).length !== req.required_checks.length) throw new Error("A1_AUDIO_REQUIRED_CHECK_MISSING");
    for (const name of req.required_checks) {
      const check = entry.checks[name]; if (!check || Object.keys(check).some(k => !["result", "evidence"].includes(k)) || !["pass", "fail", "cannot_judge"].includes(check.result) || typeof check.evidence !== "string" || !check.evidence.trim()) throw new Error("A1_AUDIO_REQUIRED_CHECK_MISSING");
      if (check.result === "cannot_judge" || name === "locked_voice_match" && !req.expected_voice) unknown = true;
      if (check.result === "fail") findings.push({ kind: "hard", locator: `${req.logical_id}/${req.material_id}/${name}`, evidence: check.evidence, reason: "逐音频必检失败" });
    }
    if (measured.all_silent) findings.push({ kind: "hard", locator: `${req.logical_id}/${req.material_id}/audible_signal`, evidence: "实际全解码音色参考的全部PCM样本为0", reason: "声音资产缺可用声学内容" });
    if (req.expected_text && entry.heard_text.normalize("NFKC").replace(/[\s\p{P}]/gu, "") !== req.expected_text.normalize("NFKC").replace(/[\s\p{P}]/gu, "")) findings.push({ kind: "hard", locator: `${req.logical_id}/${req.material_id}/locked_text`, evidence: entry.heard_text, reason: "实听文本不符合冻结合成文本" });
  }
  const hard = findings.some(f => f.kind === "hard"); return { decision: hard || base.decision === "rework" ? "rework" : unknown ? "cannot_judge" : "pass", reason: hard ? "逐音频实际证据存在失败" : unknown ? "逐音频必检无法判断" : base.reason, findings, soft_semantic_only: !hard && base.soft_semantic_only, audio_checks: entries };
}
export function enforceAudioAudit(base: Judgment, raw: unknown, requirements: AudioRequirement[]): Judgment & { audio_checks: unknown[] } {
  return enforceA1AudioAudit(raw, base, requirements, requirements.flatMap(r => r.technical_report ? [r.technical_report] : []), requirements.flatMap(r => r.observation_proof ? [r.observation_proof] : []));
}
