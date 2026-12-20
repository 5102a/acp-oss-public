import { createHash } from "node:crypto";
import type { StageContext, LoadedArtifact } from "./service.ts";
type Ref = LoadedArtifact["ref"];
type Reader = { read(projectId: string, ref: Ref): LoadedArtifact | Promise<LoadedArtifact> };
export type FrozenDialogue = { speaker: string; text: string; start_sec: number; end_sec: number; mode?: string };
export type VideoProof = { verified: boolean; material_id: string; source_sha256: string; observed_sha256: string; duration_sec: number; source_fps: number; frames: number; has_audio: boolean; full_source_payload: true; temporal_precision: "unknown_temporal_precision"; all_frames_observed: false; full_cpu_decode: true; wire_payload_sha256: string; wire_video_data_sha256: string; hook_contract: "synchronous_in_place_payload_v2" | "gateway_full_payload_v1" };
export type VideoRequirement = { material_id: string; source_sha256: string; segment_id: string; duration_sec: number; source_fps: number; expected_dialogue: FrozenDialogue[]; expected_audio_mode: string; expected_characters: string[]; expected_character_states: Record<string, string>; expected_scene_id: string | null; expected_segments: { segment_id: string; start_sec: number; end_sec: number; characters: string[]; character_states: Record<string, string>; scene_id: string }[]; required_checks: string[]; precision_limits: { temporal_precision: "unknown_temporal_precision"; all_frames_observed: false; timing_certified: false }; observation_proof: VideoProof | null };
type Base = { decision: "pass" | "rework" | "cannot_judge"; reason: string; findings: { kind: "hard" | "soft"; locator: string; evidence: string; reason: string }[]; soft_semantic_only: boolean };
export const MAJOR_VIDEO_CHECKS=['narrative_coherence','character_identity_consistency','anatomy_integrity','spatial_action_continuity','viewing_flow','dialogue_intelligibility','audio_visual_coherence'];
export type VideoAdvisory={locator:string;evidence:string;reason:string};
const hash = (b: Buffer) => createHash("sha256").update(b).digest("hex");
// Two floating-point rounding steps (duration subtraction and 1/fps) can put
// an exact one-frame boundary a few ULPs above its mathematical value. This is
// representation slack only; owned delivery frame-count checks are unchanged.
const durationWithinOneFrame = (actual: number, expected: number, fps: number): boolean =>
  Number.isFinite(actual) && actual > 0 && Number.isFinite(expected) && expected > 0 && Number.isFinite(fps) && fps > 0 &&
  Math.abs(actual - expected) <= 1 / fps + 2 * Number.EPSILON * Math.max(1, Math.abs(actual), Math.abs(expected));
const equalRef = (a: Ref, b: Ref) => a.material_id === b.material_id && a.revision === b.revision && a.sha256 === b.sha256;
export const normalizeFrozenDialogueText = (text: string) => text.normalize("NFKC").replace(/[\s\p{P}]/gu, "");
export function normalizeNativeVideoObservation(raw: unknown, source: LoadedArtifact, sourceVerified: boolean): VideoProof | null {
  const p = raw as Record<string, unknown> | null;
  if (!sourceVerified || !source.source_verified || source.mime_type !== "video/mp4" || !p || p.schema !== "acp-omp-native-video-observation-v1" || p.representation !== "whole_video" || p.hook_contract !== "synchronous_in_place_payload_v2" || p.material_id !== source.ref.material_id || p.source_sha256 !== source.ref.sha256 || hash(source.bytes) !== source.ref.sha256 || p.full_source_payload !== true || p.full_cpu_decode !== true || p.all_frames_observed !== false || p.temporal_precision !== "unknown_temporal_precision" || [p.observed_sha256, p.wire_video_data_sha256, p.source_file_before_sha256, p.source_file_after_sha256].some(v => v !== source.ref.sha256) || typeof p.wire_payload_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(p.wire_payload_sha256) || typeof p.duration_sec !== "number" || !Number.isFinite(p.duration_sec) || p.duration_sec <= 0 || typeof p.source_fps !== "number" || !Number.isFinite(p.source_fps) || p.source_fps <= 0 || !Number.isSafeInteger(p.frames) || Number(p.frames) < 1 || typeof p.has_audio !== "boolean" || p.has_audio && (!(Number(p.audio_channels) > 0) || !(Number(p.audio_sample_rate) > 0))) return null;
  return { verified: true, material_id: source.ref.material_id, source_sha256: source.ref.sha256, observed_sha256: source.ref.sha256, duration_sec: p.duration_sec, source_fps: p.source_fps, frames: Number(p.frames), has_audio: p.has_audio, full_source_payload: true, temporal_precision: "unknown_temporal_precision", all_frames_observed: false, full_cpu_decode: true, wire_payload_sha256: p.wire_payload_sha256, wire_video_data_sha256: source.ref.sha256, hook_contract: "synchronous_in_place_payload_v2" };
}
const isSha = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
/** Gateway (Qwen) side of the SOP dual protocol: the gateway proof (acp-gateway-omni-video-observation-v1, built from the Runtime-measured facts of these exact bytes) as the trusted
 * observation of the complete original MP4. Same fields as the OMP proof; `hook_contract` records that the payload went through the gateway instead of the OMP extension and
 * `wire_payload_sha256` is the gateway request hash. The facts were measured by the Runtime's full ffprobe + decode, not reported by the model. */
export function normalizeGatewayVideoObservation(raw: unknown, source: LoadedArtifact, sourceVerified: boolean): VideoProof | null {
  const p = raw as Record<string, unknown> | null;
  if (!sourceVerified || !source.source_verified || source.mime_type !== "video/mp4" || !p || p.schema !== "acp-gateway-omni-video-observation-v1" || p.source !== "local_gateway" || p.mime !== "video/mp4" || p.material_id !== source.ref.material_id || p.source_sha256 !== source.ref.sha256 || p.wire_video_data_sha256 !== source.ref.sha256 || hash(source.bytes) !== source.ref.sha256 || p.full_source_payload !== true || p.all_frames_observed !== false || p.temporal_precision !== "unknown_temporal_precision" || !isSha(p.request_sha256) || !isSha(p.response_sha256) || typeof p.duration_sec !== "number" || !Number.isFinite(p.duration_sec) || p.duration_sec <= 0 || typeof p.source_fps !== "number" || !Number.isFinite(p.source_fps) || p.source_fps <= 0 || !Number.isSafeInteger(p.frames) || Number(p.frames) < 1 || p.has_audio !== true || !(Number(p.audio_channels) > 0) || !(Number(p.audio_sample_rate) > 0)) return null;
  return { verified: true, material_id: source.ref.material_id, source_sha256: source.ref.sha256, observed_sha256: source.ref.sha256, duration_sec: p.duration_sec, source_fps: p.source_fps, frames: Number(p.frames), has_audio: true, full_source_payload: true, temporal_precision: "unknown_temporal_precision", all_frames_observed: false, full_cpu_decode: true, wire_payload_sha256: p.request_sha256 as string, wire_video_data_sha256: source.ref.sha256, hook_contract: "gateway_full_payload_v1" };
}
/** Frozen semantic expectations are read from P1 and R1, never from generated pixels or caller transcript. */
export async function buildSopVideoAuditRequirements(context: StageContext, reader: Reader, proofs: VideoProof[] = [], policy: { required_precision_checks?: ("lip_sync_frame_exact" | "frame_level_identity" | "dialogue_timing_frame_exact")[] } = {}): Promise<VideoRequirement[]> {
  if (!["V1", "C1", "E1"].includes(context.stage)) throw new Error("VIDEO_AUDIT_STAGE_UNSUPPORTED");
  const p1 = context.parent_outputs.find(p => p.stage === "P1" && p.slot === "segments"); if (!p1) throw new Error("VIDEO_AUDIT_FROZEN_P1_MISSING");
  const readFrozen = async (source: LoadedArtifact) => { const actual = await reader.read(context.project_id, source.ref); if (!actual.source_verified || actual.project_id !== context.project_id || !equalRef(actual.ref, source.ref) || hash(actual.bytes) !== source.ref.sha256 || !actual.bytes.equals(source.bytes)) throw new Error("VIDEO_AUDIT_FROZEN_PARENT_SOURCE_MISMATCH"); return actual; };
  const p1doc = JSON.parse((await readFrozen(p1.artifact)).bytes.toString("utf8")), segments = p1doc.segments;
  if (!Array.isArray(segments) || !segments.length || new Set(segments.map(s => s.id)).size !== segments.length) throw new Error("VIDEO_AUDIT_P1_SCOPE_INVALID");
  const renderDocs = await Promise.all(context.parent_outputs.filter(p => p.stage === "R1" && (p.slot === "render_contract" || p.slot.startsWith("render_contract:"))).map(p => readFrozen(p.artifact)));
  const renders = renderDocs.flatMap(p => { const d = JSON.parse(p.bytes.toString("utf8")); return d.segments ?? [d]; });
  for (const s of segments) {
    const render = renders.find(r => (r.segment_id ?? r.id) === s.id);
    const exactDialogue = render && Array.isArray(render.dialogue) && Array.isArray(s.dialogue) && render.dialogue.length === s.dialogue.length && s.dialogue.every((e: FrozenDialogue, i: number) => { const r = render.dialogue[i]; return r.speaker === e.speaker && r.text === e.text && r.mode === e.mode && r.start_sec === e.start_sec && r.end_sec === e.end_sec; });
    if (!render || !exactDialogue || render.duration_sec !== s.duration_sec || render.audio_mode !== s.audio_mode) throw new Error("VIDEO_AUDIT_P1_R1_SEMANTICS_MISMATCH");
    if (s.dialogue.some((e: FrozenDialogue, i: number) => !e.speaker || typeof e.text !== "string" || !Number.isFinite(e.start_sec) || !Number.isFinite(e.end_sec) || e.start_sec < 0 || e.end_sec <= e.start_sec || e.end_sec > s.duration_sec || i > 0 && s.dialogue[i - 1].start_sec > e.start_sec)) throw new Error("VIDEO_AUDIT_FROZEN_DIALOGUE_WINDOW_INVALID");
  }
  const targets: { ref: Ref; segment: typeof segments[number]; id: string }[] = [];
  if (context.stage === "V1") {
    for (const output of context.outputs.filter(o => o.slot === "video" || o.slot.startsWith("video:"))) {
      const suffix = output.slot === "video" ? "" : output.slot.slice(6);
      const contract = context.outputs.find(o => o.slot === (suffix ? `segment_contract:${suffix}` : "segment_contract")); if (!contract) throw new Error("VIDEO_AUDIT_SEGMENT_CONTRACT_MISSING");
      const d = JSON.parse(contract.artifact.bytes.toString("utf8")), s = segments.find(s => s.id === (d.segment_id ?? d.id));
      if (!s || d.video_sha256 !== output.artifact.ref.sha256) throw new Error("VIDEO_AUDIT_CURRENT_SEGMENT_IDENTITY_INVALID");
      targets.push({ ref: output.artifact.ref, segment: s, id: s.id });
    }
    if (targets.length !== segments.length || new Set(targets.map(t => t.id)).size !== segments.length) throw new Error("VIDEO_AUDIT_CURRENT_SCOPE_INCOMPLETE");
  } else if (context.stage === "C1") {
    const contract = context.outputs.find(o => o.slot === "boundary_contract"); if (!contract) throw new Error("VIDEO_AUDIT_BOUNDARIES_MISSING");
    const d = JSON.parse(contract.artifact.bytes.toString("utf8"));
    for (const boundary of d.boundaries ?? [d]) for (const ref of [boundary.left, boundary.right]) {
      if (!ref) throw new Error("VIDEO_AUDIT_BOUNDARY_REFERENCE_MISSING");
      const video = context.parent_outputs.find(p => p.stage === "V1" && (p.slot === "video" || p.slot.startsWith("video:")) && equalRef(p.artifact.ref, ref));
      const matched = video ? context.parent_outputs.find(p => p.stage === "V1" && p.slot === video.slot.replace(/^video/, "segment_contract")) : undefined;
      const contract = matched ? JSON.parse((await readFrozen(matched.artifact)).bytes.toString("utf8")) : null;
      const id = contract?.video_sha256 === ref.sha256 ? contract.segment_id ?? contract.id : null, s = segments.find(s => s.id === id);
      if (!video || !s) throw new Error("VIDEO_AUDIT_BOUNDARY_NOT_ACCEPTED_CURRENT_V1");
      if (!targets.some(t => equalRef(t.ref, ref))) targets.push({ ref, segment: s, id: s.id });
    }
  } else {
    const episode = context.outputs.find(o => o.slot === "episode"), contract = context.outputs.find(o => o.slot === "episode_contract"); if (!episode || !contract) throw new Error("VIDEO_AUDIT_EPISODE_MISSING");
    const d = JSON.parse(contract.artifact.bytes.toString("utf8")); if (d.episode_sha256 !== episode.artifact.ref.sha256) throw new Error("VIDEO_AUDIT_CURRENT_EPISODE_IDENTITY_INVALID");
    let offset = 0; const dialogue: FrozenDialogue[] = [];
    for (const s of segments) { for (const event of s.dialogue) dialogue.push({ ...event, start_sec: event.start_sec + offset, end_sec: event.end_sec + offset }); offset += s.duration_sec; }
    targets.push({ ref: episode.artifact.ref, id: "episode", segment: { duration_sec: offset, dialogue, audio_mode: segments.some(s => s.audio_mode !== "silent") ? "has_audio" : "silent", characters: [...new Set(segments.flatMap(s => s.characters))], character_states: {}, scene_id: null, delivery: segments[0].delivery } });
  }
  const result: VideoRequirement[] = [];
  for (const t of targets) {
    const source = await reader.read(context.project_id, t.ref); if (!source.source_verified || source.project_id !== context.project_id || !equalRef(source.ref, t.ref) || source.mime_type !== "video/mp4" || hash(source.bytes) !== t.ref.sha256) throw new Error("VIDEO_AUDIT_CURRENT_MP4_SOURCE_INVALID");
    const proof = proofs.find(p => p.verified && p.material_id === t.ref.material_id && p.source_sha256 === t.ref.sha256) ?? null;
    const fps = proof?.source_fps ?? t.segment.delivery?.fps; if (!Number.isFinite(fps) || fps <= 0 || !Number.isFinite(t.segment.duration_sec) || t.segment.duration_sec <= 0) throw new Error("VIDEO_AUDIT_DURATION_FPS_MISSING");
    let offset = 0;
    const expectedSegments = (t.id === "episode" ? segments : [t.segment]).map(s => { const window = { segment_id: s.id, start_sec: offset, end_sec: offset + s.duration_sec, characters: s.characters, character_states: s.character_states, scene_id: s.scene_id }; offset += s.duration_sec; return window; });
    result.push({ material_id: t.ref.material_id, source_sha256: t.ref.sha256, segment_id: t.id, duration_sec: t.segment.duration_sec, source_fps: fps, expected_dialogue: t.segment.dialogue, expected_audio_mode: t.segment.audio_mode, expected_characters: t.segment.characters, expected_character_states: t.segment.character_states, expected_scene_id: t.segment.scene_id, expected_segments: expectedSegments, required_checks: ["identity", "costume", "scene", "action_continuity", "naturalness", "visual_artifacts", "voice", "dialogue", "dialogue_timing_perceptual", "cut_listening", "lip_sync_perceptual", ...new Set(policy.required_precision_checks ?? [])], precision_limits: { temporal_precision: "unknown_temporal_precision", all_frames_observed: false, timing_certified: false }, observation_proof: proof });
  }
  return result;
}
export function enforceVideoAudit(base: Base, raw: unknown, requirements: VideoRequirement[],policy?:{major_defects_only:true;advisories:VideoAdvisory[]}): Base & { video_checks: unknown[]; timing_certified: false;advisories?:VideoAdvisory[] } {
  const entries = (raw as { video_checks?: unknown })?.video_checks; if (!Array.isArray(entries) || !requirements.length || entries.length !== requirements.length) throw new Error("VIDEO_AUDIT_EXACT_COVERAGE_MISSING");
  const findings = [...base.findings], advisories=policy?[...policy.advisories]:[], seen = new Set<string>(); let unknown = base.decision === "cannot_judge";
  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || Object.keys(entry).some(k => !["material_id", "source_sha256", "observed_sha256", "segment_id", "duration_sec", "observations", "heard_dialogue", "checks", "temporal_precision", "all_frames_observed"].includes(k))) throw new Error("VIDEO_AUDIT_FIELDS_INVALID");
    const req = requirements.find(r => r.material_id === entry?.material_id && r.source_sha256 === entry.source_sha256 && r.segment_id === entry.segment_id); if (!req || seen.has(req.material_id)) throw new Error("VIDEO_AUDIT_SOURCE_IDENTITY_MISMATCH"); seen.add(req.material_id);
    const proof = req.observation_proof, tolerance = 1 / req.source_fps;
    if (entry.temporal_precision !== undefined && entry.temporal_precision !== "unknown_temporal_precision" || entry.all_frames_observed !== undefined && entry.all_frames_observed !== false) throw new Error("VIDEO_AUDIT_FALSE_FRAME_PRECISION_CLAIM");
    if (!proof?.verified || (proof.hook_contract !== "synchronous_in_place_payload_v2" && proof.hook_contract !== "gateway_full_payload_v1") || proof.full_source_payload !== true || proof.full_cpu_decode !== true || proof.source_sha256 !== req.source_sha256 || proof.material_id !== req.material_id || proof.observed_sha256 !== req.source_sha256 || proof.wire_video_data_sha256 !== req.source_sha256 || !/^[a-f0-9]{64}$/.test(proof.wire_payload_sha256) || entry.observed_sha256 !== proof.observed_sha256 || !Number.isFinite(entry.duration_sec) || !durationWithinOneFrame(entry.duration_sec, proof.duration_sec, req.source_fps) || !durationWithinOneFrame(proof.duration_sec, req.duration_sec, req.source_fps)) throw new Error("VIDEO_AUDIT_FULL_NATIVE_INPUT_MISSING");
    if (req.expected_audio_mode !== "silent" && !proof.has_audio) findings.push({ kind: "hard", locator: `${req.segment_id}/audio`, evidence: "实际完整原MP4无音轨", reason: "冻结音画要求未满足" });
    if (!Array.isArray(entry.observations) || !entry.observations.length) throw new Error("VIDEO_AUDIT_TIME_OBSERVATIONS_MISSING");
    const windows = [...entry.observations].sort((a, b) => a.start_sec - b.start_sec); let covered = 0;
    for (const w of windows) { if (!Number.isFinite(w.start_sec) || !Number.isFinite(w.end_sec) || w.start_sec < 0 || w.end_sec <= w.start_sec || w.end_sec > proof.duration_sec + tolerance || typeof w.evidence !== "string" || !w.evidence.trim() || w.start_sec > covered + tolerance) throw new Error("VIDEO_AUDIT_TIME_COVERAGE_GAP"); covered = Math.max(covered, w.end_sec); }
    if (covered < proof.duration_sec - tolerance) throw new Error("VIDEO_AUDIT_TIME_COVERAGE_TAIL");
    if (!Array.isArray(entry.heard_dialogue) || entry.heard_dialogue.length !== req.expected_dialogue.length) throw new Error("VIDEO_AUDIT_DIALOGUE_COVERAGE_MISSING");
    for (const [i, expected] of req.expected_dialogue.entries()) {
      const heard = entry.heard_dialogue[i]; if (!heard || typeof heard.text !== "string" || typeof heard.speaker !== "string" || !Number.isFinite(heard.start_sec) || !Number.isFinite(heard.end_sec) || heard.start_sec < 0 || heard.end_sec <= heard.start_sec || heard.end_sec > proof.duration_sec + tolerance || typeof heard.evidence !== "string" || !heard.evidence.trim()) throw new Error("VIDEO_AUDIT_HEARD_DIALOGUE_INVALID");
      if (heard.speaker !== expected.speaker || !policy&&normalizeFrozenDialogueText(heard.text) !== normalizeFrozenDialogueText(expected.text)) findings.push({ kind: "hard", locator: `${req.segment_id}/dialogue/${i}`, evidence: heard.evidence, reason: "实听说话人或台词不符合原P1冻结事件" });
      else if(policy&&normalizeFrozenDialogueText(heard.text)!==normalizeFrozenDialogueText(expected.text))advisories.push({locator:`${req.segment_id}/dialogue/${i}`,evidence:heard.evidence,reason:'实际对白字词与冻结文本不同；重大理解影响由dialogue_intelligibility真实必检独立判断'});
      if (i > 0 && entry.heard_dialogue[i - 1].start_sec > heard.start_sec) throw new Error("VIDEO_AUDIT_HEARD_DIALOGUE_NOT_ORDERED");
      if (req.required_checks.includes("dialogue_timing_frame_exact") && (Math.abs(heard.start_sec - expected.start_sec) > tolerance || Math.abs(heard.end_sec - expected.end_sec) > tolerance)) unknown = true;
    }
    if (!entry.checks || Object.keys(entry.checks).length !== req.required_checks.length) throw new Error("VIDEO_AUDIT_REQUIRED_CHECK_MISSING");
    for (const name of req.required_checks) {
      const check = entry.checks[name]; if (!check || !["pass", "fail", "cannot_judge"].includes(check.result) || typeof check.evidence !== "string" || !check.evidence.trim()) throw new Error("VIDEO_AUDIT_REQUIRED_CHECK_MISSING");
      if (["lip_sync_frame_exact", "frame_level_identity", "dialogue_timing_frame_exact"].includes(name) && (proof.temporal_precision === "unknown_temporal_precision" || !proof.all_frames_observed)) { if (check.result === "pass") throw new Error("VIDEO_AUDIT_FALSE_FRAME_PRECISION_CLAIM"); unknown = true; }
      if (check.result === "cannot_judge") unknown = true;
      if (check.result === "fail") findings.push({ kind: "hard", locator: `${req.segment_id}/${name}`, evidence: check.evidence, reason: "逐完整原视频必检失败" });
    }
  }
  const hard = findings.some(f => f.kind === "hard"); return { decision: hard || base.decision === "rework" ? "rework" : unknown ? "cannot_judge" : "pass", reason: hard ? "完整原视频审查发现冻结语义失败" : unknown ? "粗粒度视听已审，精确时序或其他必检仍无法判断" : base.reason, findings, soft_semantic_only: !hard && base.soft_semantic_only, video_checks: entries, timing_certified: false,...(policy?{advisories}: {}) };
}
