import {collectNativeComfyYuE2JobProof,isNativeComfyYuE2Job} from './native-comfy-yue2-source-proof.ts';
import {AdmitNativeComfySource,NativeComfySourceAdmission} from '@acp/contract';
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { inspectFlac } from "@acp/adapter-comfyui";
import { CreateNativeAudioReview, GEMINI_REQUEST_MODEL, LYRICS_INTELLIGIBILITY_V3_DUAL, LyricsFidelityReport, NATIVE_AUDIO_GEMINI_ROUTE, NATIVE_AUDIO_QWEN_ROUTE, NATIVE_AUDIO_WINDOWED_METHOD, NATIVE_AUDIO_WINDOW_PLAN_VERSION, NativeAudioGatewayProof, NativeAudioGatewayWire, NativeAudioReview, NativeAudioObservation, NativeAudioSource, PlatformError, QWEN_REQUEST_MODEL, type NativeAudioWindowRecord, type SongMaterialIdentity } from "@acp/contract";
import type { RuntimeService } from "../store.ts";
import { OMNI_AUDIO_ACCEPTED_RETURNED_MODELS, OMNI_REVIEW_MODEL, assertGatewayOmniAudioProof, type OmniGatewayHooks, type OmniGatewayReviewer } from "../media/omni-gateway-reviewer.ts";
import { snapshotHash } from "../execution/json-snapshot.ts";
import { songAudioSnapshotMatches } from './song-audio-snapshot.ts';
import { SongService } from "./song-service.ts";
import {resolveFrozenSongAudioProof,resolveFrozenSongAudioProofAsync,audioProofStep,runAudioProofSync,runAudioProofAsync} from "./frozen-song-audio-proof.ts";
import { isDerivedMasterJob } from "./music-derived-master-proof.ts";
import { PROVIDER_RESPONSE_BLOCKED, providerBlockFromBytes } from "./native-audio-provider-block.ts";
import { assertRuntimeAcceptingNewWork } from "../runtime-maintenance.ts";
import { assertZeroPaidAllowed } from "../execution/zero-paid-guard.ts";
import { assertActiveRuntimeHostOwnership } from "../bootstrap/host-heartbeat.ts";
import { combineWindowObservations, decodePcm16, encodeFlac16, energyPrefix, pcmSha256, planWindows, sliceFrames, splitWindow, windowId, windowInstructionLine, type SampleWindow } from "./native-audio-windows.ts";

/** Whole-audio coverage literal per source: a derived master is heard through its verified listening copy (spec W0 §3.3). */
export function nativeReviewFullCoverage(source: NativeAudioReview["source"]): NativeAudioReview["coverage"] {
  return source?.kind === "derived_master_listening_copy" ? "full_derived_master_listening_copy" : "full_original_audio";
}
/** A receipt covers the whole audio when its coverage is the full coverage of its source, or (windowed fallback, derived masters only) the exact-window coverage of the same listening copy.
 *  The windowed coverage is only believed after the verifier re-derived the window plan and every clip from the listening copy. */
export function nativeReviewCoverageIsFull(receipt: Pick<NativeAudioReview, "coverage" | "source" | "method">): boolean {
  return receipt.coverage === nativeReviewFullCoverage(receipt.source)
    || (receipt.method === NATIVE_AUDIO_WINDOWED_METHOD && receipt.coverage === "full_windowed_master_listening_copy" && receipt.source?.kind === "derived_master_listening_copy");
}

const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const now = () => new Date().toISOString();
const pending = new Set<string>();
const admissions = new Map<string, number>();
/** Include asynchronous preparation; same-key races are one admission until every caller settles. */
export const nativeAudioReviewsInFlight = () => admissions.size;
function fail(message: string): never { throw new PlatformError("GRAPH_CONFLICT", message, "使用同一真实原Job、冻结版本及Demo制作计划；不能导入报告代替服务执行。", 409); }
/** A verified stored receipt plus (rule v2 only) its observation recomputed from the stored provider response. */
export type NativeAudioRecomputed = { receipt: NativeAudioReview; recomputed: NativeAudioObservation | null };
type Row = { review_id: string; project_id: string; song_id: string; version_id: string; input_sha256: string; status: string; receipt_json: string };
export type NativeAudioTransport = (requestFile: string, model: string) => Promise<{ http_status: number; request_id: string | null; raw_body_base64: string }>;
/** Local dependency/configuration check only: never makes a provider request. */
export async function assertLocalNativeAudioReady(): Promise<void> {
  assertZeroPaidAllowed("listening_gateway", "assertLocalNativeAudioReady");
  const cfgPath = process.env.ACP_NATIVE_AUDIO_CONFIG?.trim();
  if (!cfgPath) {
    throw new PlatformError("ADAPTER_UNAVAILABLE", "原音审查运行环境未配置，尚未提交", "请先设置 ACP_NATIVE_AUDIO_CONFIG 指向本地代理配置文件后重试。", 503);
  }
  const check = "import os, yaml; from pathlib import Path; c=yaml.safe_load(Path(os.environ['ACP_NATIVE_AUDIO_CONFIG']).read_text(encoding='utf-8')); assert isinstance(c.get('port'),int) and 1<=c['port']<=65535; assert isinstance(c.get('api-keys'),list) and isinstance(c['api-keys'][0],str) and c['api-keys'][0]; print('native_transport_ready')";
  try {
    const result = await promisify(execFile)(process.env.ACP_NATIVE_AUDIO_PYTHON ?? "python", ["-c", check], { timeout: 15000, maxBuffer: 65536, windowsHide: true });
    if (result.stdout.trim() !== "native_transport_ready") throw new Error("local_setup_check_failed");
  } catch {
    throw new PlatformError("ADAPTER_UNAVAILABLE", "原音审查运行环境未就绪，尚未提交", "检查已配置Python的YAML依赖及 ACP_NATIVE_AUDIO_CONFIG 代理配置，然后重新检查环境。", 503);
  }
}
/** Credentials stay in the already configured private local proxy transport. */
export const localNativeAudioTransport: NativeAudioTransport = async (requestFile, model) => {
  assertZeroPaidAllowed("listening_gateway", "localNativeAudioTransport");
  const script = join(dirname(fileURLToPath(import.meta.url)), "../../../../scripts/music-production-native-transport.py");
  const result = await promisify(execFile)(process.env.ACP_NATIVE_AUDIO_PYTHON ?? "python", [script, requestFile, model], { timeout: 190_000, maxBuffer: 12 * 1024 * 1024, windowsHide: true });
  const data = JSON.parse(result.stdout);
  if (!Number.isInteger(data.http_status) || typeof data.raw_body_base64 !== "string" || !(data.request_id === null || typeof data.request_id === "string")) throw new Error("native_transport_unknown");
  return data;
};
const instruction = `你是原音歌词观察员。只依据附带的完整原音忠实转录实际听到的歌词，不根据风格、文件名或常见句子补全，不附和任何期望文本。逐句听完；听不清的音节保留[听不清]，不得强行选择同音字。纯器乐音频必须返回空heard_lyrics，不编造人声。无法实际处理音频时audio_supported=false。完整覆盖音频才能coverage_complete=true。不确定或不支持时uncertain=true并解释。仅输出JSON：{"heard_lyrics":"实际听到的文字", "coverage_complete":true, "audio_supported":true, "uncertain":false, "uncertainty_reasons":[]}。这只是观察，不是歌词门禁、听感定稿或发布批准。`;

/** Exact gateway-reported identities per REQUESTED model. Deployments may map provider-neutral model labels to their
 *  configured backend model IDs; exact match only, no fuzzy alias or fallback matching. */
export const NATIVE_AUDIO_REPORTED_MODEL_IDS: Readonly<Record<string, readonly string[]>> = {
  "reviewer-primary": ["reviewer-primary", "reviewer-primary-alt"],
  "reviewer-secondary": ["reviewer-secondary"],
};
const IDENTITIES_ADMITTED_LATER: Readonly<Record<string, readonly string[]>> = { "reviewer-primary": ["reviewer-primary-alt"] };
export const NATIVE_AUDIO_REPORTED_MODEL_IDS_BEFORE_CONTROL: Readonly<Record<string, readonly string[]>> = Object.fromEntries(
  Object.entries(NATIVE_AUDIO_REPORTED_MODEL_IDS).map(([model, ids]) => [model, ids.filter(id => !(IDENTITIES_ADMITTED_LATER[model] ?? []).includes(id))]));
/** Provider output is an observation, not an acceptance verdict. Reused on certificate verification. */
export function parseNativeAudioProvider(raw: Record<string, unknown>, requestedModel: string = GEMINI_REQUEST_MODEL, identities: Readonly<Record<string, readonly string[]>> = NATIVE_AUDIO_REPORTED_MODEL_IDS) {
  const returnedModel = typeof raw.modelVersion === "string" ? raw.modelVersion : null;
  const responseId = typeof raw.responseId === "string" ? raw.responseId : null;
  const candidates = Array.isArray(raw.candidates) ? raw.candidates : [];
  const texts = candidates.flatMap((candidate: { content?: { parts?: { text?: string; thought?: boolean }[] } }) => candidate.content?.parts?.filter(part => !part.thought).map(part => part.text ?? "") ?? []);
  const parsed = NativeAudioObservation.parse(JSON.parse(texts.join("\n").trim().replace(/^```(?:json)?\s*|\s*```$/gu, "")));
  const reasons = [...parsed.uncertainty_reasons];
  if (!parsed.audio_supported) reasons.push("audio_not_supported");
  if (!parsed.coverage_complete) reasons.push("coverage_incomplete");
  if (!parsed.heard_lyrics.trim()) reasons.push("no_observed_lyrics");
  if (/听不清|不确定|unclear|inaudible|uncertain|<unk>|\?/iu.test(parsed.heard_lyrics)) reasons.push("unclear_lyrics_marker");
  if (!returnedModel || !responseId) reasons.push("provider_identity_missing");
  // Preserve routing/fallback labels verbatim; these cannot establish fixed model identity.
  // Exact gateway-reported IDs only; no prefix, fuzzy alias, or fallback suffix matching.
  if (returnedModel && !(identities[requestedModel] ?? []).includes(returnedModel)) reasons.push("returned_model_identity_unverified");
  if (candidates.length !== 1 || candidates[0]?.finishReason !== "STOP") reasons.push("provider_response_not_complete");
  return { returnedModel, responseId, modelObservation: parsed, observation: { ...parsed, uncertain: parsed.uncertain || reasons.length > 0, uncertainty_reasons: [...new Set(reasons)] } };
}
/** One window response of the windowed fallback: parsed exactly like a full-song response (same identity table, same reasons), except that "no_observed_lyrics" is judged
 *  on the joined text of all windows (a window can legitimately be instrumental), see combineWindowObservations. */
export function parseNativeAudioWindow(raw: Record<string, unknown>, requestedModel: string = GEMINI_REQUEST_MODEL, identities: Readonly<Record<string, readonly string[]>> = NATIVE_AUDIO_REPORTED_MODEL_IDS) {
  const parsed = parseNativeAudioProvider(raw, requestedModel, identities), reasons = parsed.observation.uncertainty_reasons.filter(reason => reason !== "no_observed_lyrics");
  return { returnedModel: parsed.returnedModel, responseId: parsed.responseId, observation: { ...parsed.observation, uncertain: parsed.modelObservation.uncertain || reasons.length > 0, uncertainty_reasons: reasons } };
}
/** The fixed instruction plus the exact line that makes a window request "window k of n of one song, transcribe it completely". */
const windowText = (k: number, n: number, half: 1 | 2 | null) => `${instruction}\n${windowInstructionLine(k, n, half)}`;
const windowPayload = (k: number, n: number, half: 1 | 2 | null, clip: Buffer) => ({ contents: [{ role: "user", parts: [{ text: windowText(k, n, half) }, { inlineData: { mimeType: "audio/flac", data: clip.toString("base64") } }] }], generationConfig: { responseMimeType: "application/json" } });
type Windowed = NonNullable<NativeAudioReview["windowed"]>;
type WindowContext = { project: string; reviewId: string; audio: SongMaterialIdentity; listening: SongMaterialIdentity; channels: number; sampleRate: number; model: string };
type SourceData = ReturnType<NativeAudioReviewService["sources"]>;

// ---- Qwen observation (dual-model rule, user 2026-10-18) ------------------------------------------------------------------------------------------------------------
/** The gateway reviewer the Runtime holds when ACP_AV_DUAL_MODEL=qwen-omni-gateway (bootstrap/server.ts); null = Qwen requests are 503, never silently Gemini-only. */
export type NativeAudioOmniReviewer = Pick<OmniGatewayReviewer, "reviewAudio">;
const isQwen = (receipt: Pick<NativeAudioReview, "provider_route">) => receipt.provider_route === NATIVE_AUDIO_QWEN_ROUTE;
/** The durable request material of a Qwen request: the instruction text (IDENTICAL to the Gemini one, plus the same window line for windows) and the exact heard
 *  FLAC (the listening copy, or the window clip) it was sent with. The gateway builds the wire body from exactly these; its proof binds the heard bytes. */
const qwenRequestDocument = (text: string, heard: SongMaterialIdentity) => ({ route: NATIVE_AUDIO_QWEN_ROUTE, model: OMNI_REVIEW_MODEL, requested_model: QWEN_REQUEST_MODEL, text, audio: heard, mime: "audio/flac", format: "flac" });
/** The exact body the gateway reviewer hashes into request_sha256 for an audio request of `text`: `audioData` is `<audio:sha256>` for inline (base64) transport
 *  (the payload is replaced by that marker before hashing) and the temp-object url for object_temp_upload (the body as sent). */
export function qwenWireHashedBody(text: string, audioData: string): string {
  const message = { role: "user", content: [{ type: "text", text }, { type: "input_audio", input_audio: { data: audioData, format: "flac" } }] };
  return JSON.stringify({ model: OMNI_REVIEW_MODEL, messages: [message], response_format: { type: "json_object" }, reasoning_effort: "high", stream: false });
}
/** request_sha256 the gateway reviewer records for an inline (base64) audio request of `text` (the audio payload is replaced by a marker before hashing). */
export function qwenInlineWireRequestSha256(text: string): string { return sha(qwenWireHashedBody(text, "<audio:sha256>")); }
type GatewayWireCapture = { request_sha256: string | null; response_sha256: string | null; record: NativeAudioGatewayWire | null };
const newWireCapture = (): GatewayWireCapture => ({ request_sha256: null, response_sha256: null, record: null });
/** A recorded wire record must be exactly the body of this instruction with its own audio reference (marker or the recorded OSS url). */
function checkGatewayWire(recorded: unknown, text: string): NativeAudioGatewayWire {
  const parsed = NativeAudioGatewayWire.safeParse(recorded);
  if (!parsed.success || parsed.data.hashed_body !== qwenWireHashedBody(text, parsed.data.oss_url ?? "<audio:sha256>")) fail("Qwen网关请求记录不是固定指令与所记录的音频引用（OSS地址）");
  return parsed.data;
}
const stripFence = (content: string) => content.trim().replace(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i, "$1").trim();
/** A stored gateway (OpenAI-style) response -> observation, with the same reasons as the Gemini parser. Identity = the returned `model` is an accepted Qwen id AND the gateway
 *  proof (null when the reviewer never returned one) carries that same id; `id` is the response id; completeness = exactly one choice that finished with "stop". */
export function parseQwenAudioProvider(raw: Record<string, any>, proof: NativeAudioGatewayProof | null) {
  const returnedModel = typeof raw.model === "string" ? raw.model : null, responseId = typeof raw.id === "string" ? raw.id : null;
  const choices = Array.isArray(raw.choices) ? raw.choices : [], content = choices[0]?.message?.content;
  if (typeof content !== "string") throw new Error("gateway_content_missing");
  const parsed = NativeAudioObservation.parse(JSON.parse(stripFence(content)));
  const reasons = [...parsed.uncertainty_reasons];
  if (!parsed.audio_supported) reasons.push("audio_not_supported");
  if (!parsed.coverage_complete) reasons.push("coverage_incomplete");
  if (!parsed.heard_lyrics.trim()) reasons.push("no_observed_lyrics");
  if (/听不清|不确定|unclear|inaudible|uncertain|<unk>|\?/iu.test(parsed.heard_lyrics)) reasons.push("unclear_lyrics_marker");
  if (!returnedModel || !responseId || !proof) reasons.push("provider_identity_missing");
  if (returnedModel && (!OMNI_AUDIO_ACCEPTED_RETURNED_MODELS.includes(returnedModel) || (proof && proof.returned_model !== returnedModel))) reasons.push("returned_model_identity_unverified");
  if (choices.length !== 1 || choices[0]?.finish_reason !== "stop") reasons.push("provider_response_not_complete");
  return { returnedModel, responseId, modelObservation: parsed, observation: { ...parsed, uncertain: parsed.uncertain || reasons.length > 0, uncertainty_reasons: [...new Set(reasons)] } };
}
export function parseQwenAudioWindow(raw: Record<string, any>, proof: NativeAudioGatewayProof | null) {
  const parsed = parseQwenAudioProvider(raw, proof), reasons = parsed.observation.uncertainty_reasons.filter(reason => reason !== "no_observed_lyrics");
  return { returnedModel: parsed.returnedModel, responseId: parsed.responseId, observation: { ...parsed.observation, uncertain: parsed.modelObservation.uncertain || reasons.length > 0, uncertainty_reasons: reasons } };
}
/** Envelope identity of a stored response by route: Gemini `modelVersion`/`responseId`, gateway `model`/`id`. */
const responseIdentity = (qwen: boolean, provider: any) => qwen
  ? { returned_model: typeof provider?.model === "string" ? provider.model : null, response_id: typeof provider?.id === "string" ? provider.id : null }
  : { returned_model: typeof provider?.modelVersion === "string" ? provider.modelVersion : null, response_id: typeof provider?.responseId === "string" ? provider.responseId : null };
/** The gateway proof must bind exactly the heard bytes, this instruction and the request/response the hooks saw. With a wire record (every request since
 *  2026-10-18) the proof's request hash must be the hash of the recorded body, which is this instruction plus the recorded audio reference, so a temp-OSS request is
 *  bound to its instruction and url as well; without one only an inline request can be checked (marker body), and an OSS proof is refused. */
function checkGatewayProof(proof: unknown, heard: SongMaterialIdentity, text: string, wire: { request_sha256: string | null; response_sha256: string | null }, recorded: unknown): NativeAudioGatewayProof {
  assertGatewayOmniAudioProof(proof);
  const parsed = NativeAudioGatewayProof.parse(proof);
  if (recorded !== undefined && recorded !== null) {
    const record = checkGatewayWire(recorded, text);
    if (record.transport !== parsed.transport || sha(record.hashed_body) !== parsed.request_sha256) fail("音画网关证明与所记录的Qwen请求体或OSS地址不符");
  } else if (parsed.transport !== "inline_base64") fail("Qwen临时OSS请求缺少请求记录（OSS地址与请求体），无法复核");
  if (parsed.material_id !== heard.material_id || parsed.source_sha256 !== heard.sha256 || parsed.mime !== "audio/flac" || (parsed.transport === "inline_base64" && parsed.request_sha256 !== qwenInlineWireRequestSha256(text))
    || (wire.request_sha256 !== null && parsed.request_sha256 !== wire.request_sha256) || (wire.response_sha256 !== null && parsed.response_sha256 !== wire.response_sha256)) fail("音画网关证明与本次Qwen请求的试听副本、固定指令或请求响应不符");
  return parsed;
}

/** No caller-supplied transcript, report, endpoint, prompt, path, or partial coverage. */
export class NativeAudioReviewService {
  constructor(private readonly runtime: RuntimeService, private readonly transport: NativeAudioTransport = localNativeAudioTransport, private readonly omni: NativeAudioOmniReviewer | null = null) {}
  private assertSubmissionHost(): void {
    const store = this.runtime.getStore();
    if (store.schemaMode !== 'versioned') return;
    const file = store.db.prepare('PRAGMA database_list').all().find(row => row.name === 'main')?.file;
    try { if (typeof file !== 'string' || !file) throw new Error('persistent Runtime required'); assertActiveRuntimeHostOwnership(file); }
    catch { throw new PlatformError('GRAPH_CONFLICT', '目标数据库没有当前 Runtime 的有效宿主心跳', '恢复目标 Runtime 的同库独占宿主；保留原请求与回执。', 409); }
  }
  private assertNewSubmission(): void { assertRuntimeAcceptingNewWork(this.runtime.getStore(), '原音审查'); this.assertSubmissionHost(); }

  private requireOmni(): NativeAudioOmniReviewer {
    if (!this.omni) throw new PlatformError("ADAPTER_UNAVAILABLE", "Qwen原音观察需要音画双模型网关，当前Runtime未配置", "以 ACP_AV_DUAL_MODEL=qwen-omni-gateway 启动Runtime（scripts/start-runtime.ps1）；双模型观察不会降级为只用Gemini。", 503);
    return this.omni;
  }
  /** The heard bytes' identity: the listening copy of a derived master, otherwise the audio itself. */
  private heard(data: { content: { material: { material_id: string }; bytes: Buffer } }): SongMaterialIdentity { return { material_id: data.content.material.material_id, sha256: sha(data.content.bytes) }; }
  async assertTransportReady(): Promise<void> { if (this.transport === localNativeAudioTransport) await assertLocalNativeAudioReady(); }
  private ready() { if (!this.runtime.getStore().db.prepare("SELECT 1 FROM sqlite_master WHERE name='native_audio_reviews'").get()) throw new PlatformError("ADAPTER_UNAVAILABLE", "原音复核存储未迁移", "应用统一版本化迁移0022。", 503); }
  private read(project: string, ref: SongMaterialIdentity) {
    const material = this.runtime.getMaterialV2(ref.material_id), content = this.runtime.readMaterialV2Bytes(ref.material_id);
    if ((material.project_id !== project && material.project_id !== null) || material.sha256 !== ref.sha256 || material.size_bytes !== content.bytes.length || sha(content.bytes) !== ref.sha256) fail("原音复核素材身份或实际SHA不一致");
    return { material, ...content };
  }
  private versionSnapshotMatches(version: SourceData['frozen'], expected: string): boolean {
    if (version.content_sha256 === expected) return true;
    const row = this.runtime.getStore().db.prepare('SELECT payload_json FROM song_versions WHERE version_id=?').get(version.version_id)!;
    return songAudioSnapshotMatches(JSON.parse(String(row.payload_json)), expected, cover => {
      const content = this.read(version.project_id, cover);
      if (content.material.type_id !== 'image' || !content.mime.startsWith('image/')) fail('历史封面不是图像素材');
    });
  }
  private material(project: string, reviewId: string, role: string, bytes: Buffer, inputs: Record<string, string>, extra?: { mime: string; meta: Record<string, unknown> }) {
    const material = this.runtime.registerMaterial({ project_id: project, type_id: extra?.mime === "audio/flac" ? "audio" : "structured-data", mime_type: extra?.mime ?? "application/json", retention_class: "project", bytes_base64: bytes.toString("base64"), metadata_json: { native_audio_review_id: reviewId, native_audio_role: role, ...(extra?.meta ?? {}) } });
    const old = this.runtime.getStore().getLineage(material.material_id);
    if (old) { if (old.produced_by !== reviewId || old.input_bindings !== JSON.stringify(inputs)) fail("复核材料已有不同归属血缘"); }
    else this.runtime.getStore().insertLineage({ lineage_id: `lin_${randomUUID()}`, material_id: material.material_id, produced_by: reviewId, derived_from: JSON.stringify(Object.values(inputs)), input_bindings: JSON.stringify(inputs) });
    return { material_id: material.material_id, sha256: material.sha256 };
  }
  private save(receipt: NativeAudioReview) {
    receipt.updated_at = now();
    this.runtime.getStore().db.prepare("UPDATE native_audio_reviews SET status=?,receipt_json=?,updated_at=? WHERE review_id=?").run(receipt.status, JSON.stringify(NativeAudioReview.parse(receipt)), receipt.updated_at, receipt.review_id);
  }
  private row(songId: string, versionId: string, reviewId: string): Row {
    this.ready(); const row = this.runtime.getStore().db.prepare("SELECT * FROM native_audio_reviews WHERE review_id=? AND song_id=? AND version_id=?").get(reviewId, songId, versionId) as Row | undefined;
    if (!row) throw new PlatformError("TASK_NOT_FOUND", "原音复核不存在", "使用本版本返回的review_id。", 404);
    return row;
  }
  sources(songId: string, versionId: string, jobId: string, planId: string | null = null) {
    const data=resolveFrozenSongAudioProof(this.runtime,songId,versionId,jobId,{productionPlanId:planId,requireNativeSource:true});
    return this.checkSources(data);
  }
  async sourcesAsync(songId:string,versionId:string,jobId:string,planId:string|null=null){
    return this.checkSources(await resolveFrozenSongAudioProofAsync(this.runtime,songId,versionId,jobId,{productionPlanId:planId,requireNativeSource:true}));
  }
  private checkSources(data:Awaited<ReturnType<typeof resolveFrozenSongAudioProofAsync>>){
    if(!data.source)fail("原音来源证明缺失");
    if(data.content.mime!=="audio/flac"||data.content.bytes.length>14*1024*1024)fail("首版仅支持14MiB内完整原音FLAC；不得静默裁切");
    const info=inspectFlac(data.content.bytes);if(!info.total_samples)fail("原音缺少精确总样本数");
    return{...data,source:data.source,info};
  }
  /** Read-only request preparation. Does not persist an intent, contact a model,
   * or claim that the audio has been heard. Always rebuilds source proof. */
  async prepareAsync(songId:string,versionId:string,raw:CreateNativeAudioReview){
    this.ready();const input=CreateNativeAudioReview.parse(raw);
    if(input.windowed!==undefined||input.fallback_for_review_id!==undefined||input.recheck_for_report!==undefined)throw new PlatformError("VALIDATION_FAILED","整曲请求不接受windowed、fallback_for_review_id与recheck_for_report","窗口化观察走createWindowed，不经整曲请求准备。",400);
    const data=await this.sourcesAsync(songId,versionId,input.job_id,input.production_plan_id);
    const inputHash=snapshotHash({input,version:data.frozen.content_sha256,lyrics:snapshotHash(data.frozen.lyrics),audio:data.audio});
    const payload={contents:[{role:'user',parts:[{text:instruction},{inlineData:{mimeType:'audio/flac',data:data.content.bytes.toString('base64')}}]}],generationConfig:{responseMimeType:'application/json'}};
    return{input,data,inputHash,payload,body:Buffer.from(JSON.stringify(payload))};
  }
  /** A NEW key is refused while the Runtime drains, before any intent is written: an existing key is never refused, the
   *  idempotency key and receipt are unchanged, and nothing is ever resubmitted. */
  async create(songId: string, versionId: string, raw: CreateNativeAudioReview): Promise<NativeAudioReview> {
    assertZeroPaidAllowed("listening_gateway", "NativeAudioReviewService.create");
    const requested = CreateNativeAudioReview.parse(raw), store = this.runtime.getStore();
    this.ready();
    if (store.db.prepare("SELECT 1 FROM native_audio_reviews WHERE version_id=? AND idempotency_key=?").get(versionId, requested.idempotency_key)) return this.createReview(songId, versionId, requested);
    this.assertNewSubmission();
    const key = `${store.db.prepare('PRAGMA database_list').all().find(row => row.name === 'main')?.file}\0${versionId}\0${requested.idempotency_key}`;
    admissions.set(key, (admissions.get(key) ?? 0) + 1);
    try { return await this.createReview(songId, versionId, requested); }
    finally { const remaining = admissions.get(key)! - 1; if (remaining) admissions.set(key, remaining); else admissions.delete(key); }
  }
  private async createReview(songId: string, versionId: string, raw: CreateNativeAudioReview): Promise<NativeAudioReview> {
    const requested = CreateNativeAudioReview.parse(raw);
    if (requested.windowed !== undefined || requested.fallback_for_review_id !== undefined || requested.recheck_for_report !== undefined) return this.createWindowed(songId, versionId, requested);
    if (requested.model === QWEN_REQUEST_MODEL) return this.createQwen(songId, versionId, requested);
    const {input,data,inputHash,body}=await this.prepareAsync(songId,versionId,raw);
    const old = this.runtime.getStore().db.prepare("SELECT review_id,input_sha256 FROM native_audio_reviews WHERE version_id=? AND idempotency_key=?").get(versionId, input.idempotency_key) as { review_id: string; input_sha256: string } | undefined;
    if (old) { if (old.input_sha256 !== inputHash) fail("复核幂等键已绑定其他固定请求"); return this.getAsync(songId, versionId, old.review_id); }
    await this.assertTransportReady();
    this.assertNewSubmission();
    const reviewId = `nativeaudio_${randomUUID()}`, at = now();
    let requestMaterial!: SongMaterialIdentity, receipt!: NativeAudioReview;
    const raced=this.runtime.getStore().transaction(()=>{
    const existing=this.runtime.getStore().db.prepare("SELECT review_id,input_sha256 FROM native_audio_reviews WHERE version_id=? AND idempotency_key=?").get(versionId,input.idempotency_key);
    if(existing){if(existing.input_sha256!==inputHash)fail("复核幂等键已绑定其他固定请求");return String(existing.review_id);}
    requestMaterial = this.material(data.frozen.project_id, reviewId, "request", body, { audio: data.audio.material_id });
    receipt = NativeAudioReview.parse({ schema_version: 1, method: "runtime_native_audio_observation_v1", review_id: reviewId, project_id: data.frozen.project_id, song_id: songId, version_id: versionId,
      version_sha256: data.frozen.content_sha256, lyrics_sha256: snapshotHash(data.frozen.lyrics), job_id: input.job_id, production_plan_id: input.production_plan_id, node_run_id: data.owned.node_run_id, audio: data.audio, source: data.source,
      source_bytes: data.content.bytes.length, sample_rate: data.info.sample_rate, total_samples: data.info.total_samples, coverage: nativeReviewFullCoverage(data.source),
      requested_model: input.model, returned_model: null, response_id: null, request_id: null, http_status: null, provider_route: "local_cli_proxy_generate_content", instruction_sha256: sha(instruction), request_sha256: sha(body),
      request_material: requestMaterial, response_material: null, observation_material: null, observation: null, status: "submitting", error_code: null, created_at: at, updated_at: at });
    // Intent is durable before the sole outbound submission. No automatic retry is safe.
    this.runtime.getStore().db.prepare("INSERT INTO native_audio_reviews VALUES(?,?,?,?,?,?,?,?,?,?)").run(reviewId, receipt.project_id, songId, versionId, input.idempotency_key, inputHash, "submitting", JSON.stringify(receipt), at, at);
    return null;
    });
    if(raced)return this.getAsync(songId,versionId,raced);
    pending.add(reviewId);
    try {
      const requestPath = join(this.runtime.getMaterialStorageRoot(), this.runtime.getMaterialV2(requestMaterial.material_id).storage_object_id);
      this.assertSubmissionHost();
      const response = await this.transport(requestPath, input.model), bytes = Buffer.from(response.raw_body_base64, "base64");
      if (!bytes.length || bytes.length > 8 * 1024 * 1024) throw new Error("response_missing_or_large");
      receipt.response_material = this.material(receipt.project_id, reviewId, "response", bytes, { audio: receipt.audio.material_id, request: requestMaterial.material_id });
      receipt.request_id = response.request_id;
      receipt.http_status = response.http_status;
      try { const provider = JSON.parse(bytes.toString("utf8")); receipt.returned_model = typeof provider.modelVersion === "string" ? provider.modelVersion : null; receipt.response_id = typeof provider.responseId === "string" ? provider.responseId : null; } catch { /* Preserve raw malformed body; it cannot become an observation. */ }
      if (response.http_status < 200 || response.http_status >= 300) { receipt.status = "failed"; receipt.error_code = `provider_http_${response.http_status}`; this.save(receipt); return receipt; }
      this.save(receipt); // Preserve real provider bytes before interpretation, including malformed JSON.
      return this.complete(receipt);
    } catch {
      receipt.status = receipt.response_material ? "needs_review" : "submission_unknown";
      receipt.error_code = receipt.response_material ? this.interpretationErrorCode(receipt) : "native_transport_unknown";
      this.save(receipt); return receipt;
    } finally { pending.delete(reviewId); }
  }
  /** Gateway hooks shared by the full-song and window Qwen requests: the sent request hash and the raw response are recorded (response durable BEFORE interpretation);
   *  no degenerate-reply retry hook is given, so the gateway never sends a request twice. */
  private gatewayHooks(wire: GatewayWireCapture, onResponse: (info: Parameters<OmniGatewayHooks["onResponse"]>[0]) => void, onRequest: (record: NativeAudioGatewayWire | null) => void): OmniGatewayHooks {
    return { beforeUpload: () => { this.assertSubmissionHost(); },
      beforeRequest: info => {
        this.assertSubmissionHost();
        wire.request_sha256 = info.request_sha256;
        // The wire record (OSS url + hashed body) is durable BEFORE the request leaves; a body that does not hash to the request hash is not recorded (re-read then refuses OSS).
        const parsed = typeof info.hashed_body === "string" && sha(info.hashed_body) === info.request_sha256
          ? NativeAudioGatewayWire.safeParse({ transport: info.oss_url ? "object_temp_upload" : "inline_base64", oss_url: info.oss_url ?? null, hashed_body: info.hashed_body }) : null;
        wire.record = parsed?.success ? parsed.data : null;
        onRequest(wire.record);
      },
      onResponse: info => { wire.response_sha256 = info.response_sha256; onResponse(info); } };
  }
  /** Qwen full-song observation: the IDENTICAL instruction and the SAME heard FLAC as the Gemini request, through the gateway reviewer. Same table, idempotency key,
   *  intent-before-submit and no-resubmit rules as the Gemini path; identity is the gateway audio proof instead of the Gemini transport identity. */
  private async createQwen(songId: string, versionId: string, raw: CreateNativeAudioReview): Promise<NativeAudioReview> {
    const { input, data, inputHash } = await this.prepareAsync(songId, versionId, raw), db = this.runtime.getStore().db;
    const old = db.prepare("SELECT review_id,input_sha256 FROM native_audio_reviews WHERE version_id=? AND idempotency_key=?").get(versionId, input.idempotency_key) as { review_id: string; input_sha256: string } | undefined;
    if (old) { if (old.input_sha256 !== inputHash) fail("复核幂等键已绑定其他固定请求"); return this.getAsync(songId, versionId, old.review_id); }
    const omni = this.requireOmni(), heard = this.heard(data), body = Buffer.from(JSON.stringify(qwenRequestDocument(instruction, heard)));
    this.assertNewSubmission();
    const reviewId = `nativeaudio_${randomUUID()}`, at = now();
    let requestMaterial!: SongMaterialIdentity, receipt!: NativeAudioReview;
    const raced = this.runtime.getStore().transaction(() => {
      const existing = db.prepare("SELECT review_id,input_sha256 FROM native_audio_reviews WHERE version_id=? AND idempotency_key=?").get(versionId, input.idempotency_key) as { review_id: string; input_sha256: string } | undefined;
      if (existing) { if (existing.input_sha256 !== inputHash) fail("复核幂等键已绑定其他固定请求"); return String(existing.review_id); }
      requestMaterial = this.material(data.frozen.project_id, reviewId, "request", body, { audio: data.audio.material_id });
      receipt = NativeAudioReview.parse({ schema_version: 1, method: "runtime_native_audio_observation_v1", review_id: reviewId, project_id: data.frozen.project_id, song_id: songId, version_id: versionId,
        version_sha256: data.frozen.content_sha256, lyrics_sha256: snapshotHash(data.frozen.lyrics), job_id: input.job_id, production_plan_id: input.production_plan_id, node_run_id: data.owned.node_run_id, audio: data.audio, source: data.source,
        source_bytes: data.content.bytes.length, sample_rate: data.info.sample_rate, total_samples: data.info.total_samples, coverage: nativeReviewFullCoverage(data.source),
        requested_model: QWEN_REQUEST_MODEL, returned_model: null, response_id: null, request_id: null, http_status: null, provider_route: NATIVE_AUDIO_QWEN_ROUTE, instruction_sha256: sha(instruction), request_sha256: sha(body),
        request_material: requestMaterial, response_material: null, observation_material: null, observation: null, status: "submitting", error_code: null, created_at: at, updated_at: at, gateway_proof: null });
      // Intent is durable before the sole outbound submission. No automatic retry is safe.
      db.prepare("INSERT INTO native_audio_reviews VALUES(?,?,?,?,?,?,?,?,?,?)").run(reviewId, receipt.project_id, songId, versionId, input.idempotency_key, inputHash, "submitting", JSON.stringify(receipt), at, at);
      return null;
    });
    if (raced) return this.getAsync(songId, versionId, raced);
    pending.add(reviewId);
    const wire = newWireCapture();
    try {
      const result = await omni.reviewAudio({ text: instruction, audio: data.content.bytes, mime: "audio/flac", materialId: heard.material_id }, this.gatewayHooks(wire, info => {
        receipt.response_material = this.material(receipt.project_id, reviewId, "response", Buffer.from(info.raw_response), { audio: receipt.audio.material_id, request: requestMaterial.material_id });
        receipt.request_id = info.request_id; receipt.http_status = Number.isInteger(info.status) && info.status >= 100 && info.status <= 599 ? info.status : null;
        let provider: any = null; try { provider = JSON.parse(info.raw_response); } catch { /* malformed body is kept as is; it cannot become an observation */ }
        Object.assign(receipt, responseIdentity(true, provider));
        this.save(receipt); // the real gateway bytes are durable before interpretation
      }, record => { if (record) { receipt.gateway_wire = record; this.save(receipt); } }));
      receipt.gateway_proof = checkGatewayProof(result.proof, heard, instruction, wire, wire.record);
      this.save(receipt);
      return this.complete(receipt);
    } catch {
      if (!receipt.response_material) { receipt.status = wire.request_sha256 === null ? "failed" : "submission_unknown"; receipt.error_code = wire.request_sha256 === null ? "gateway_request_not_sent" : "native_transport_unknown"; }
      else if (receipt.http_status === null || receipt.http_status < 200 || receipt.http_status >= 300) { receipt.status = "failed"; receipt.error_code = `provider_http_${receipt.http_status ?? "unknown"}`; }
      // A 2xx reply the reviewer refused (identity mismatch, proof mismatch, ...) is still interpreted from its stored bytes; without a proof its identity stays unverified.
      else { try { return this.complete(receipt); } catch { receipt.status = "needs_review"; receipt.error_code = "response_interpretation_failed"; } }
      this.save(receipt); return receipt;
    } finally { pending.delete(reviewId); }
  }
  /** Error code of a stored response that could not be interpreted: a provider safety block (2xx, no candidates, promptFeedback.blockReason) is recorded
   *  distinctly on NEW receipts; anything else (malformed JSON, unparsable candidate text, ...) stays response_interpretation_failed. Status remains needs_review. */
  private interpretationErrorCode(receipt: NativeAudioReview): string {
    try {
      if (!isQwen(receipt) && receipt.response_material && providerBlockFromBytes(receipt.http_status, this.read(receipt.project_id, receipt.response_material).bytes)) return PROVIDER_RESPONSE_BLOCKED;
    } catch { /* unreadable response material: keep the generic code */ }
    return "response_interpretation_failed";
  }
  private complete(receipt: NativeAudioReview): NativeAudioReview {
    if (!receipt.response_material || receipt.http_status === null || receipt.http_status < 200 || receipt.http_status >= 300) fail("原音复核没有成功的真实响应材料");
    const raw = JSON.parse(this.read(receipt.project_id, receipt.response_material).bytes.toString("utf8"));
    // Keep raw identity even if the structured observation cannot be parsed.
    Object.assign(receipt, responseIdentity(isQwen(receipt), raw));
    receipt.observation = isQwen(receipt) ? parseQwenAudioProvider(raw, receipt.gateway_proof ?? null).observation : parseNativeAudioProvider(raw, receipt.requested_model).observation;
    receipt.status = receipt.observation.uncertain ? "needs_review" : "observed";
    receipt.observation_material = this.material(receipt.project_id, receipt.review_id, "observation", Buffer.from(JSON.stringify({ method: receipt.method, review_id: receipt.review_id, ...receipt.observation })), { audio: receipt.audio.material_id, request: receipt.request_material.material_id, response: receipt.response_material.material_id });
    this.save(receipt); return receipt;
  }
  // ---- windowed fallback: contiguous <= 60 s windows of the SAME listening copy, only after the full-song request was provider-blocked ----------------
  /** The trigger must be a FULL-SONG needs_review without observation whose stored response is exactly a provider safety block, of this version, job and audio. */
  private assertProviderBlockedFullReview(songId: string, versionId: string, fallbackId: string, jobId: string, data: SourceData): NativeAudioReview {
    this.ready();
    const row = this.runtime.getStore().db.prepare("SELECT version_id FROM native_audio_reviews WHERE review_id=?").get(fallbackId) as { version_id: string } | undefined;
    if (!row) throw new PlatformError("TASK_NOT_FOUND", "窗口化观察引用的整曲复核不存在", "使用本版本被拦截的整曲复核返回的review_id。", 404);
    if (row.version_id !== versionId) fail("窗口化观察只能引用同一版本的整曲复核");
    const review = this.get(songId, versionId, fallbackId), response = review.response_material;
    if (review.method !== "runtime_native_audio_observation_v1" || review.windowed !== undefined || review.status !== "needs_review" || review.observation !== null || review.observation_material !== null || !response
      || !providerBlockFromBytes(review.http_status, this.read(review.project_id, response).bytes)) fail("窗口化观察只在整曲请求被provider安全过滤拦截（2xx、无candidates、promptFeedback.blockReason）后使用");
    if (review.job_id !== jobId || review.audio.material_id !== data.audio.material_id || review.audio.sha256 !== data.audio.sha256 || snapshotHash(review.source) !== snapshotHash(data.source) || !this.versionSnapshotMatches(data.frozen, review.version_sha256)
      || review.sample_rate !== data.info.sample_rate || review.total_samples !== data.info.total_samples || review.coverage !== nativeReviewFullCoverage(data.source)) fail("被拦截的整曲复核与本次窗口化观察不是同一版本、Job与音频");
    return review;
  }
  /** consensus_recheck trigger: the referenced report must be a stored dual lyrics report of THIS version (event + intact CAS bytes), still pending its recheck, of the same Job and audio. */
  private assertPendingDualReport(songId: string, versionId: string, ref: SongMaterialIdentity, jobId: string, data: Pick<SourceData, "frozen" | "audio">): void {
    const rows = this.runtime.getStore().db.prepare("SELECT detail_json FROM song_events WHERE song_id=? AND version_id=? AND kind='lyrics_fidelity_checked' ORDER BY rowid").all(songId, versionId) as Array<{ detail_json: string }>;
    const event = rows.map(row => { try { return JSON.parse(String(row.detail_json)); } catch { return null; } }).find(detail => detail?.report_material?.material_id === ref.material_id && detail.report_material.sha256 === ref.sha256);
    if (!event) throw new PlatformError("TASK_NOT_FOUND", "共识复核引用的双模型歌词报告不在本版本", "使用本版本 lyrics-fidelity 返回的待复核（pending_recheck）报告素材。", 404);
    let report: LyricsFidelityReport;
    try { report = LyricsFidelityReport.parse(JSON.parse(this.read(data.frozen.project_id, ref).bytes.toString("utf8"))); } catch (error) { if (error instanceof PlatformError) throw error; return fail("共识复核引用的歌词报告不是有效报告"); }
    if (snapshotHash(report) !== event.content_hash) fail("共识复核引用的歌词报告与其记录不符");
    if (report.rule_version !== LYRICS_INTELLIGIBILITY_V3_DUAL || report.verdict !== "pending_recheck" || report.dual?.stage !== "initial" || !report.dual.recheck_required) fail("共识复核只能引用待复核（pending_recheck）的双模型初审歌词报告");
    if (report.song_id !== songId || report.version_id !== versionId || !this.versionSnapshotMatches(data.frozen, report.version_sha256) || report.job_id !== jobId || report.audio.material_id !== data.audio.material_id || report.audio.sha256 !== data.audio.sha256)
      fail("共识复核与所引用的双模型报告不是同一版本、Job与音频");
  }
  /** Exact PCM clip of one window as FLAC; refused unless decoding it reproduces precisely the planned slice. */
  private exactClip(pcm: Int16Array, channels: number, sampleRate: number, window: SampleWindow) {
    const slice = sliceFrames(pcm, channels, window), bytes = encodeFlac16(slice, sampleRate, channels), info = inspectFlac(bytes);
    if (info.total_samples !== window.end_sample - window.start_sample || info.sample_rate !== sampleRate || info.channels !== channels || pcmSha256(decodePcm16(bytes, sampleRate, channels)) !== pcmSha256(slice)) fail("窗口片段不是试听副本的精确PCM样本");
    return { bytes, pcm_sha256: pcmSha256(slice) };
  }
  private windowRecord(ctx: WindowContext, k: number, n: number, half: 1 | 2 | null, window: SampleWindow, clip: { bytes: Buffer; pcm_sha256: string }): NativeAudioWindowRecord {
    const id = windowId(k, half), meta = { native_audio_window_id: id, start_sample: window.start_sample, end_sample: window.end_sample }, base = { audio: ctx.audio.material_id, listening_copy: ctx.listening.material_id };
    const clipRef = this.material(ctx.project, ctx.reviewId, "window_clip", clip.bytes, base, { mime: "audio/flac", meta }), qwen = ctx.model === QWEN_REQUEST_MODEL;
    const body = Buffer.from(JSON.stringify(qwen ? qwenRequestDocument(windowText(k, n, half), clipRef) : windowPayload(k, n, half, clip.bytes))), requestRef = this.material(ctx.project, ctx.reviewId, "window_request", body, { ...base, clip: clipRef.material_id }, { mime: "application/json", meta });
    return { window_id: id, k, n, half, start_sample: window.start_sample, end_sample: window.end_sample, clip_material: clipRef, clip_pcm_sha256: clip.pcm_sha256, request_material: requestRef, request_sha256: sha(body),
      response_material: null, http_status: null, request_id: null, returned_model: null, response_id: null, observation: null, status: "planned", error_code: null, ...(qwen ? { gateway_proof: null } : {}) };
  }
  /** The window request body a receipt must have stored: the Gemini payload with the inline clip, or the Qwen request document naming the clip. */
  private windowRequestBody(receipt: Pick<NativeAudioReview, "provider_route">, window: Pick<NativeAudioWindowRecord, "k" | "n" | "half" | "clip_material">, clip: Buffer): Buffer {
    return Buffer.from(JSON.stringify(isQwen(receipt) ? qwenRequestDocument(windowText(window.k, window.n, window.half), window.clip_material) : windowPayload(window.k, window.n, window.half, clip)));
  }
  private planDocument(receipt: Pick<NativeAudioReview, "method" | "review_id" | "sample_rate" | "total_samples"> & { windowed: Windowed }) {
    const windowed = receipt.windowed;
    // The trigger is named exactly as recorded: provider-block receipts keep their original plan document byte-for-byte; a consensus recheck names its pending report instead.
    const trigger = windowed.recheck_for_report !== undefined ? { trigger: "consensus_recheck", recheck_for_report: windowed.recheck_for_report } : { fallback_for_review_id: windowed.fallback_for_review_id };
    return { method: receipt.method, plan_version: windowed.plan_version, review_id: receipt.review_id, ...trigger, source_pcm_sha256: windowed.source_pcm_sha256, sample_rate: receipt.sample_rate, channels: windowed.channels, total_samples: receipt.total_samples,
      windows: windowed.windows.filter(window => window.half === null).map(({ window_id, k, n, start_sample, end_sample, clip_pcm_sha256, clip_material, request_material, request_sha256 }) => ({ window_id, k, n, start_sample, end_sample, clip_pcm_sha256, clip_material, request_material, request_sha256 })) };
  }
  private responseManifest(receipt: NativeAudioReview) {
    return { method: receipt.method, review_id: receipt.review_id, windows: receipt.windowed!.windows.map(({ window_id, k, n, half, start_sample, end_sample, request_material, response_material, http_status, request_id, returned_model, response_id, status, error_code }) =>
      ({ window_id, k, n, half, start_sample, end_sample, request_material, response_material, http_status, request_id, returned_model, response_id, status, error_code })) };
  }
  private responseBindings(receipt: NativeAudioReview) {
    return { audio: receipt.audio.material_id, request: receipt.request_material.material_id, ...Object.fromEntries(receipt.windowed!.windows.filter(window => window.response_material).map(window => [`response_${window.window_id}`, window.response_material!.material_id])) };
  }
  private async createWindowed(songId: string, versionId: string, raw: CreateNativeAudioReview): Promise<NativeAudioReview> {
    const input = CreateNativeAudioReview.parse(raw), qwen = input.model === QWEN_REQUEST_MODEL;
    // Exactly one trigger: the provider-blocked Gemini full-song review (Gemini only), or the pending dual lyrics report of a consensus recheck (both models).
    if (input.windowed !== true || (input.fallback_for_review_id === undefined) === (input.recheck_for_report === undefined)) throw new PlatformError("VALIDATION_FAILED", "windowed须与fallback_for_review_id或recheck_for_report之一同时提供", "provider拦截后的窗口化观察用fallback_for_review_id；双模型共识复核用recheck_for_report（待复核的双模型歌词报告）。", 400);
    if (qwen && input.fallback_for_review_id !== undefined) throw new PlatformError("VALIDATION_FAILED", "provider拦截后的窗口化回退只适用于Gemini", "Qwen的窗口化观察只用于双模型共识复核（recheck_for_report）。", 400);
    this.ready();
    const data = await this.sourcesAsync(songId, versionId, input.job_id, input.production_plan_id), source = data.source;
    if (source.kind !== "derived_master_listening_copy" || data.info.bits_per_sample !== 16) fail("窗口化观察只用于派生母带的16位试听副本");
    if (input.fallback_for_review_id !== undefined) this.assertProviderBlockedFullReview(songId, versionId, input.fallback_for_review_id, input.job_id, data);
    else this.assertPendingDualReport(songId, versionId, input.recheck_for_report!, input.job_id, data);
    const inputHash = snapshotHash({ input, version: data.frozen.content_sha256, lyrics: snapshotHash(data.frozen.lyrics), audio: data.audio, window_plan: NATIVE_AUDIO_WINDOW_PLAN_VERSION }), db = this.runtime.getStore().db;
    const old = db.prepare("SELECT review_id,input_sha256 FROM native_audio_reviews WHERE version_id=? AND idempotency_key=?").get(versionId, input.idempotency_key) as { review_id: string; input_sha256: string } | undefined;
    if (old) { if (old.input_sha256 !== inputHash) fail("复核幂等键已绑定其他固定请求"); return this.getAsync(songId, versionId, old.review_id); }
    if (qwen) this.requireOmni(); else await this.assertTransportReady();
    // CPU work (decode, plan, exact clips) first; the clip/request/plan materials and the durable intent row are one transaction.
    const channels = data.info.channels, sampleRate = data.info.sample_rate, total = data.info.total_samples, pcm = decodePcm16(data.content.bytes, sampleRate, channels);
    if (pcm.length !== total * channels) fail("原音解码样本数不匹配");
    const prefix = energyPrefix(pcm, channels), plan = planWindows(prefix, sampleRate, total), clips = plan.map(window => this.exactClip(pcm, channels, sampleRate, window));
    this.assertNewSubmission();
    const reviewId = `nativeaudio_${randomUUID()}`, at = now(), ctx: WindowContext = { project: data.frozen.project_id, reviewId, audio: data.audio, listening: source.observation_audio, channels, sampleRate, model: input.model };
    let receipt!: NativeAudioReview;
    const raced = this.runtime.getStore().transaction(() => {
      const existing = db.prepare("SELECT review_id,input_sha256 FROM native_audio_reviews WHERE version_id=? AND idempotency_key=?").get(versionId, input.idempotency_key) as { review_id: string; input_sha256: string } | undefined;
      if (existing) { if (existing.input_sha256 !== inputHash) fail("复核幂等键已绑定其他固定请求"); return String(existing.review_id); }
      const windowed: Windowed = { plan_version: NATIVE_AUDIO_WINDOW_PLAN_VERSION, ...(input.recheck_for_report !== undefined ? { recheck_for_report: input.recheck_for_report } : { fallback_for_review_id: input.fallback_for_review_id! }),
        source_pcm_sha256: pcmSha256(pcm), channels, window_count: plan.length, windows: plan.map((window, index) => this.windowRecord(ctx, index + 1, plan.length, null, window, clips[index]!)) };
      const planBody = Buffer.from(JSON.stringify(this.planDocument({ method: NATIVE_AUDIO_WINDOWED_METHOD, review_id: reviewId, sample_rate: sampleRate, total_samples: total, windowed })));
      const planMaterial = this.material(ctx.project, reviewId, "request", planBody, { audio: data.audio.material_id, listening_copy: source.observation_audio.material_id });
      receipt = NativeAudioReview.parse({ schema_version: 1, method: NATIVE_AUDIO_WINDOWED_METHOD, review_id: reviewId, project_id: ctx.project, song_id: songId, version_id: versionId,
        version_sha256: data.frozen.content_sha256, lyrics_sha256: snapshotHash(data.frozen.lyrics), job_id: input.job_id, production_plan_id: input.production_plan_id, node_run_id: data.owned.node_run_id, audio: data.audio, source: data.source,
        source_bytes: data.content.bytes.length, sample_rate: sampleRate, total_samples: total, coverage: "full_windowed_master_listening_copy",
        requested_model: input.model, returned_model: null, response_id: null, request_id: null, http_status: null, provider_route: qwen ? NATIVE_AUDIO_QWEN_ROUTE : NATIVE_AUDIO_GEMINI_ROUTE, instruction_sha256: sha(instruction), request_sha256: sha(planBody),
        request_material: planMaterial, response_material: null, observation_material: null, observation: null, status: "submitting", error_code: null, created_at: at, updated_at: at, windowed });
      // Intent (the whole window plan) is durable before the first outbound submission; each window then records its own intent before it is sent.
      db.prepare("INSERT INTO native_audio_reviews VALUES(?,?,?,?,?,?,?,?,?,?)").run(reviewId, receipt.project_id, songId, versionId, input.idempotency_key, inputHash, "submitting", JSON.stringify(receipt), at, at);
      return null;
    });
    if (raced) return this.getAsync(songId, versionId, raced);
    pending.add(reviewId);
    try {
      const windows = receipt.windowed!.windows;
      for (let index = 0; index < windows.length; index++) {
        const window = windows[index]!;
        if (window.status !== "planned") continue;
        await this.submitWindow(receipt, window);
        // A provider-blocked window is split ONCE into halves (>= 20 s each); a blocked half, or a window too short to split, ends the attempt as a technical needs_review.
        const settled = window.status as NativeAudioWindowRecord["status"];
        if (settled === "needs_review" && window.error_code === PROVIDER_RESPONSE_BLOCKED && window.half === null) {
          const halves = splitWindow(prefix, sampleRate, window);
          if (halves) {
            const records = halves.map((half, h) => this.windowRecord(ctx, window.k, window.n, (h + 1) as 1 | 2, half, this.exactClip(pcm, channels, sampleRate, half)));
            window.status = "split"; windows.splice(index + 1, 0, ...records); this.save(receipt);
            continue;
          }
        }
        if (!window.observation) break;
      }
      this.finalizeWindowed(receipt);
    } catch {
      // Unexpected local failure: whatever was submitted keeps its durable state; nothing is ever resubmitted automatically.
      for (const window of receipt.windowed!.windows) if (window.status === "submitting") { window.status = "submission_unknown"; window.error_code = "window_run_aborted"; }
      this.finalizeWindowed(receipt, "window_run_aborted");
    } finally { pending.delete(reviewId); }
    return receipt;
  }
  private windowMeta(window: NativeAudioWindowRecord) { return { native_audio_window_id: window.window_id, start_sample: window.start_sample, end_sample: window.end_sample }; }
  /** One outbound request: the intent is durable before sending, the raw response bytes are durable before interpretation. */
  private async submitWindow(receipt: NativeAudioReview, window: NativeAudioWindowRecord): Promise<void> {
    if (isQwen(receipt)) return this.submitQwenWindow(receipt, window);
    this.assertSubmissionHost();
    window.status = "submitting"; this.save(receipt);
    try {
      const requestPath = join(this.runtime.getMaterialStorageRoot(), this.runtime.getMaterialV2(window.request_material.material_id).storage_object_id);
      this.assertSubmissionHost();
      const response = await this.transport(requestPath, receipt.requested_model), bytes = Buffer.from(response.raw_body_base64, "base64");
      if (!bytes.length || bytes.length > 8 * 1024 * 1024) throw new Error("response_missing_or_large");
      window.response_material = this.material(receipt.project_id, receipt.review_id, "window_response", bytes, { audio: receipt.audio.material_id, request: window.request_material.material_id }, { mime: "application/json", meta: this.windowMeta(window) });
      window.request_id = response.request_id; window.http_status = response.http_status;
      try { const provider = JSON.parse(bytes.toString("utf8")); window.returned_model = typeof provider.modelVersion === "string" ? provider.modelVersion : null; window.response_id = typeof provider.responseId === "string" ? provider.responseId : null; } catch { /* Preserve raw malformed body; it cannot become an observation. */ }
      if (response.http_status < 200 || response.http_status >= 300) { window.status = "failed"; window.error_code = `provider_http_${response.http_status}`; this.save(receipt); return; }
      this.save(receipt);
      this.interpretWindow(receipt, window);
    } catch {
      window.status = window.response_material ? "needs_review" : "submission_unknown";
      window.error_code = window.response_material ? this.windowErrorCode(receipt, window) : "native_transport_unknown";
    }
    this.save(receipt);
  }
  /** The Qwen form of one window request: the same instruction + window line and the exact clip, through the gateway; the gateway proof binds the clip. */
  private async submitQwenWindow(receipt: NativeAudioReview, window: NativeAudioWindowRecord): Promise<void> {
    this.assertSubmissionHost();
    window.status = "submitting"; this.save(receipt);
    const wire = newWireCapture();
    try {
      const omni = this.requireOmni(), clip = this.read(receipt.project_id, window.clip_material).bytes, text = windowText(window.k, window.n, window.half);
      const result = await omni.reviewAudio({ text, audio: clip, mime: "audio/flac", materialId: window.clip_material.material_id }, this.gatewayHooks(wire, info => {
        window.response_material = this.material(receipt.project_id, receipt.review_id, "window_response", Buffer.from(info.raw_response), { audio: receipt.audio.material_id, request: window.request_material.material_id }, { mime: "application/json", meta: this.windowMeta(window) });
        window.request_id = info.request_id; window.http_status = Number.isInteger(info.status) && info.status >= 100 && info.status <= 599 ? info.status : null;
        let provider: any = null; try { provider = JSON.parse(info.raw_response); } catch { /* malformed body is kept as is */ }
        Object.assign(window, responseIdentity(true, provider));
        this.save(receipt);
      }, record => { if (record) { window.gateway_wire = record; this.save(receipt); } }));
      window.gateway_proof = checkGatewayProof(result.proof, window.clip_material, text, wire, wire.record);
      this.save(receipt);
      this.interpretWindow(receipt, window);
    } catch {
      if (!window.response_material) { window.status = wire.request_sha256 === null ? "failed" : "submission_unknown"; window.error_code = wire.request_sha256 === null ? "gateway_request_not_sent" : "native_transport_unknown"; }
      else if (window.http_status === null || window.http_status < 200 || window.http_status >= 300) { window.status = "failed"; window.error_code = `provider_http_${window.http_status ?? "unknown"}`; }
      else { try { this.interpretWindow(receipt, window); } catch { window.status = "needs_review"; window.error_code = "response_interpretation_failed"; } }
    }
    this.save(receipt);
  }
  private windowErrorCode(receipt: NativeAudioReview, window: NativeAudioWindowRecord): string {
    try { if (!isQwen(receipt) && window.response_material && providerBlockFromBytes(window.http_status, this.read(receipt.project_id, window.response_material).bytes)) return PROVIDER_RESPONSE_BLOCKED; } catch { /* unreadable response: generic code */ }
    return "response_interpretation_failed";
  }
  private interpretWindow(receipt: NativeAudioReview, window: NativeAudioWindowRecord): void {
    if (!window.response_material || window.http_status === null || window.http_status < 200 || window.http_status >= 300) fail("窗口没有成功的真实响应材料");
    const raw = JSON.parse(this.read(receipt.project_id, window.response_material).bytes.toString("utf8"));
    Object.assign(window, responseIdentity(isQwen(receipt), raw));
    window.observation = isQwen(receipt) ? parseQwenAudioWindow(raw, window.gateway_proof ?? null).observation : parseNativeAudioWindow(raw, receipt.requested_model).observation;
    window.status = window.observation.uncertain ? "needs_review" : "observed"; window.error_code = null;
  }
  /** Top-level state from the leaf windows: any unknown outcome -> submission_unknown; any HTTP failure -> failed; any response without observation -> needs_review;
   *  otherwise the combined observation (heard_lyrics joined with "\n", reasons = union, coverage/audio flags = all). */
  private finalizeWindowed(receipt: NativeAudioReview, incompleteCode = "runtime_restarted_after_intent"): void {
    const windows = receipt.windowed!.windows, leaves = windows.filter(window => window.status !== "split");
    const distinct = (values: Array<string | null>) => { const list = [...new Set(values.filter((value): value is string => value !== null))]; return list.length ? list.join(",") : null; };
    receipt.returned_model = distinct(leaves.map(window => window.returned_model)); receipt.response_id = distinct(leaves.map(window => window.response_id)); receipt.request_id = distinct(leaves.map(window => window.request_id));
    const refused = leaves.find(window => window.http_status !== null && (window.http_status < 200 || window.http_status >= 300));
    receipt.http_status = (refused ?? leaves.find(window => window.http_status !== null))?.http_status ?? null;
    if (windows.some(window => window.response_material)) receipt.response_material = this.material(receipt.project_id, receipt.review_id, "response", Buffer.from(JSON.stringify(this.responseManifest(receipt))), this.responseBindings(receipt));
    const unknown = leaves.find(window => window.status === "submission_unknown" || window.status === "submitting"), failed = leaves.find(window => window.status === "failed"), unusable = leaves.find(window => !window.observation && window.response_material);
    if (unknown) { receipt.status = "submission_unknown"; receipt.error_code = unknown.error_code ?? "native_transport_unknown"; }
    else if (failed) { receipt.status = "failed"; receipt.error_code = failed.error_code; }
    else if (unusable) { receipt.status = "needs_review"; receipt.error_code = unusable.error_code ?? "response_interpretation_failed"; }
    else if (leaves.some(window => !window.observation)) { receipt.status = "submission_unknown"; receipt.error_code = incompleteCode; }
    else {
      receipt.observation = NativeAudioObservation.parse(combineWindowObservations(leaves.map(window => window.observation!)));
      receipt.status = receipt.observation.uncertain ? "needs_review" : "observed"; receipt.error_code = null;
      receipt.observation_material = this.material(receipt.project_id, receipt.review_id, "observation", Buffer.from(JSON.stringify({ method: receipt.method, review_id: receipt.review_id, ...receipt.observation })),
        { audio: receipt.audio.material_id, request: receipt.request_material.material_id, response: receipt.response_material!.material_id });
    }
    this.save(receipt);
  }
  /** A restart after the intent: a window with a stored response is interpreted again from its own bytes; a window whose request may have been sent is submission_unknown; nothing is resubmitted. */
  private recoverWindowed(receipt: NativeAudioReview): void {
    for (const window of receipt.windowed!.windows) {
      if (window.status !== "submitting") continue;
      if (!window.response_material) { window.status = "submission_unknown"; window.error_code = "runtime_restarted_after_intent"; continue; }
      try { if (window.http_status !== null && window.http_status >= 200 && window.http_status < 300) this.interpretWindow(receipt, window); else { window.status = "failed"; window.error_code = `provider_http_${window.http_status}`; } }
      catch { window.status = "needs_review"; window.error_code = this.windowErrorCode(receipt, window); }
    }
    this.finalizeWindowed(receipt);
  }
  private assertOwned(receipt: NativeAudioReview, ref: SongMaterialIdentity, role: string, bindings: Record<string, string>, window?: NativeAudioWindowRecord) {
    const material = this.read(receipt.project_id, ref).material, lineage = this.runtime.getStore().getLineage(ref.material_id), meta = material.metadata_json;
    if (meta.native_audio_review_id !== receipt.review_id || meta.native_audio_role !== role || (window && (meta.native_audio_window_id !== window.window_id || meta.start_sample !== window.start_sample || meta.end_sample !== window.end_sample))
      || lineage?.produced_by !== receipt.review_id || snapshotHash(JSON.parse(lineage.input_bindings)) !== snapshotHash(bindings) || snapshotHash(JSON.parse(lineage.derived_from)) !== snapshotHash(Object.values(bindings))) fail("窗口化观察CAS与血缘不符");
  }
  /** Re-derives everything a windowed receipt claims from the listening copy: the PCM, the deterministic window plan (and splits), every clip (decode == slice), every request
   *  (fixed instruction + exact "window k of n" line + the clip), the CAS lineage and, at the observation level, each window's response and the combined observation.
   *  With `recompute` (rule v2) the responses are re-parsed against the current exact identity table and the recomputed combined observation is returned. */
  private verifyWindowed(receipt: NativeAudioReview, data: SourceData, level: "envelope" | "observation", recompute = false): NativeAudioObservation | null {
    const windowed = receipt.windowed, source = data.source, qwen = isQwen(receipt);
    if (!windowed || receipt.method !== NATIVE_AUDIO_WINDOWED_METHOD || source.kind !== "derived_master_listening_copy" || receipt.coverage !== "full_windowed_master_listening_copy") fail("窗口化观察回执不是派生母带试听副本的窗口观察");
    if (windowed.recheck_for_report !== undefined) this.assertPendingDualReport(receipt.song_id, receipt.version_id, windowed.recheck_for_report, receipt.job_id, data);
    const channels = data.info.channels, sampleRate = data.info.sample_rate, total = data.info.total_samples;
    if (receipt.instruction_sha256 !== sha(instruction) || windowed.plan_version !== NATIVE_AUDIO_WINDOW_PLAN_VERSION || windowed.channels !== channels || data.info.bits_per_sample !== 16 || windowed.window_count !== windowed.windows.filter(window => window.half === null).length) fail("窗口化观察的固定指令或窗口计划版本不符");
    const pcm = decodePcm16(data.content.bytes, sampleRate, channels);
    if (pcm.length !== total * channels || pcmSha256(pcm) !== windowed.source_pcm_sha256) fail("窗口化观察的试听副本PCM与记录不符");
    const prefix = energyPrefix(pcm, channels), plan = planWindows(prefix, sampleRate, total), primaries = windowed.windows.filter(window => window.half === null);
    if (primaries.length !== plan.length || primaries.some((window, index) => window.k !== index + 1 || window.n !== plan.length || window.start_sample !== plan[index]!.start_sample || window.end_sample !== plan[index]!.end_sample)) fail("窗口划分不是按确定性最低能量点规则从该试听副本得出");
    windowed.windows.forEach((window, index) => {
      if (window.window_id !== windowId(window.k, window.half) || window.end_sample > total) fail("窗口编号或偏移不合法");
      if (window.status !== "split") return;
      const halves = splitWindow(prefix, sampleRate, window), first = windowed.windows[index + 1]!, second = windowed.windows[index + 2]!;
      if (!halves || first.start_sample !== halves[0].start_sample || first.end_sample !== halves[0].end_sample || second.start_sample !== halves[1].start_sample || second.end_sample !== halves[1].end_sample) fail("拆分窗口不是该窗口的确定性两半");
    });
    // Top-level materials: the window plan (request), the response manifest, the combined observation.
    const planBody = this.read(receipt.project_id, receipt.request_material).bytes;
    if (sha(planBody) !== receipt.request_sha256 || snapshotHash(JSON.parse(planBody.toString("utf8"))) !== snapshotHash(this.planDocument({ ...receipt, windowed }))) fail("窗口计划材料与回执不符");
    this.assertOwned(receipt, receipt.request_material, "request", { audio: receipt.audio.material_id, listening_copy: source.observation_audio.material_id });
    for (const window of windowed.windows) {
      const slice = sliceFrames(pcm, channels, window), clip = this.read(receipt.project_id, window.clip_material), info = inspectFlac(clip.bytes);
      if (info.total_samples !== window.end_sample - window.start_sample || info.sample_rate !== sampleRate || info.channels !== channels || window.clip_pcm_sha256 !== pcmSha256(slice) || pcmSha256(decodePcm16(clip.bytes, sampleRate, channels)) !== window.clip_pcm_sha256) fail("窗口片段不是试听副本的精确PCM样本");
      const request = this.read(receipt.project_id, window.request_material);
      if (sha(request.bytes) !== window.request_sha256 || !request.bytes.equals(this.windowRequestBody(receipt, window, clip.bytes))) fail("窗口请求不是固定指令加窗口k/n说明行与精确片段");
      if (window.gateway_wire !== undefined) checkGatewayWire(window.gateway_wire, windowText(window.k, window.n, window.half));
      if (window.gateway_proof) checkGatewayProof(window.gateway_proof, window.clip_material, windowText(window.k, window.n, window.half), { request_sha256: null, response_sha256: null }, window.gateway_wire);
      const base = { audio: receipt.audio.material_id, listening_copy: source.observation_audio.material_id };
      this.assertOwned(receipt, window.clip_material, "window_clip", base, window);
      this.assertOwned(receipt, window.request_material, "window_request", { ...base, clip: window.clip_material.material_id }, window);
      if (window.response_material) {
        this.assertOwned(receipt, window.response_material, "window_response", { audio: receipt.audio.material_id, request: window.request_material.material_id }, window);
        let provider: any = null; try { provider = JSON.parse(this.read(receipt.project_id, window.response_material).bytes.toString("utf8")); } catch { /* malformed body: identity stays null */ }
        const identity = responseIdentity(qwen, provider);
        if (identity.returned_model !== window.returned_model || identity.response_id !== window.response_id) fail("窗口provider身份与回执不符");
      }
    }
    if (receipt.response_material) {
      const manifest = this.read(receipt.project_id, receipt.response_material).bytes;
      if (snapshotHash(JSON.parse(manifest.toString("utf8"))) !== snapshotHash(this.responseManifest(receipt))) fail("窗口响应清单与回执不符");
      this.assertOwned(receipt, receipt.response_material, "response", this.responseBindings(receipt));
    }
    if (receipt.observation_material && receipt.response_material) this.assertOwned(receipt, receipt.observation_material, "observation", { audio: receipt.audio.material_id, request: receipt.request_material.material_id, response: receipt.response_material.material_id });
    if (level === "envelope") return null;
    // ---- observation level: every leaf has its own parsed observation and the combined one is exactly their combination ---------------------------------
    const leaves = windowed.windows.filter(window => window.status !== "split");
    if (!receipt.observation || !receipt.response_material || leaves.some(window => !window.observation || !window.response_material)) fail("窗口化观察缺少逐窗口观察");
    const stored = receipt.observation, response = (window: NativeAudioWindowRecord) => JSON.parse(this.read(receipt.project_id, window.response_material!).bytes.toString("utf8")) as Record<string, unknown>;
    const core = ({ uncertain: _uncertain, uncertainty_reasons: _reasons, ...rest }: NativeAudioObservation) => rest;
    const withoutIdentity = (reasons: string[]) => new Set(reasons.filter(reason => reason !== "returned_model_identity_unverified"));
    const sameReasons = (a: string[], b: string[]) => { const x = withoutIdentity(a), y = withoutIdentity(b); return x.size === y.size && [...x].every(reason => y.has(reason)); };
    const statusOf = (observation: NativeAudioObservation) => observation.uncertain ? "needs_review" : "observed";
    const reparse = (window: NativeAudioWindowRecord, identities: Readonly<Record<string, readonly string[]>> = NATIVE_AUDIO_REPORTED_MODEL_IDS) =>
      qwen ? parseQwenAudioWindow(response(window), window.gateway_proof ?? null).observation : parseNativeAudioWindow(response(window), receipt.requested_model, identities).observation;
    if (recompute) {
      const recomputedLeaves = leaves.map(window => reparse(window));
      leaves.forEach((window, index) => { const parsed = recomputedLeaves[index]!, saved = window.observation!; if (snapshotHash(core(parsed)) !== snapshotHash(core(saved)) || !sameReasons(parsed.uncertainty_reasons, saved.uncertainty_reasons) || window.status !== statusOf(saved)) fail("窗口观察与原响应不同或抹去了不确定性"); });
      const combined = NativeAudioObservation.parse(combineWindowObservations(recomputedLeaves));
      if (snapshotHash(core(combined)) !== snapshotHash(core(stored)) || !sameReasons(combined.uncertainty_reasons, stored.uncertainty_reasons) || receipt.status !== statusOf(stored)) fail("观察与原响应不同或抹去了不确定性");
      return combined;
    }
    const matches = (identities: Readonly<Record<string, readonly string[]>>) => leaves.every(window => snapshotHash(reparse(window, identities)) === snapshotHash(window.observation) && window.status === statusOf(window.observation!));
    if (!matches(NATIVE_AUDIO_REPORTED_MODEL_IDS) && !matches(NATIVE_AUDIO_REPORTED_MODEL_IDS_BEFORE_CONTROL)) fail("观察与原响应不同或抹去了不确定性");
    if (snapshotHash(stored) !== snapshotHash(NativeAudioObservation.parse(combineWindowObservations(leaves.map(window => window.observation!)))) || receipt.status !== statusOf(stored)) fail("观察与原响应不同或抹去了不确定性");
    return null;
  }
  private readReceipt(songId:string,versionId:string,reviewId:string):NativeAudioReview{
    const row = this.row(songId, versionId, reviewId), receipt = NativeAudioReview.parse(JSON.parse(row.receipt_json));
    if (row.status !== receipt.status || row.project_id !== receipt.project_id || receipt.review_id !== reviewId || receipt.song_id !== songId || receipt.version_id !== versionId) fail("原音复核回执与服务记录不匹配");
    return receipt;
  }
  get(songId: string, versionId: string, reviewId: string): NativeAudioReview {
    const receipt=this.readReceipt(songId,versionId,reviewId);
    if (receipt.status === "submitting" && !pending.has(reviewId)) {
      if (receipt.windowed) this.recoverWindowed(receipt);
      else if (receipt.response_material) { try { return this.complete(receipt); } catch { receipt.status = "needs_review"; receipt.error_code = this.interpretationErrorCode(receipt); } }
      else { receipt.status = "submission_unknown"; receipt.error_code = "runtime_restarted_after_intent"; }
      this.save(receipt);
    }
    return receipt;
  }
  /** Independent CPU-only verification; no review row, model request, execution or license grant. */
  async admitNativeComfySource(songId:string,raw:unknown){
    const request=AdmitNativeComfySource.parse(raw),proof=await collectNativeComfyYuE2JobProof(this.runtime,songId,request.job_id,request.evidence);
    const {admission,source,assets,lyrics,audio,abc,dossier,candidate_input,evidence,source_format,artistic_accepted,lyrics_verified,release_accepted}=proof;
    return NativeComfySourceAdmission.parse({admission,source,assets,lyrics,audio,abc,dossier,...(candidate_input?{candidate_input}:{}),evidence,source_format,artistic_accepted,lyrics_verified,release_accepted});
  }
  async getAsync(songId:string,versionId:string,reviewId:string){
    const receipt=this.get(songId,versionId,reviewId);
    // Native and derived-master sources are re-verified in full; receipts of the deleted routes' versions are stored history (2026-11-07).
    return receipt.source?.kind==='derived_master_listening_copy'||isNativeComfyYuE2Job(this.runtime,receipt.job_id)||isDerivedMasterJob(this.runtime,receipt.job_id)?this.verifyEnvelopeAsync(songId,versionId,reviewId):receipt;
  }
  async listAsync(songId:string,versionId:string){this.ready();new SongService(this.runtime).getVersion(songId,versionId);const rows=this.runtime.getStore().db.prepare("SELECT review_id FROM native_audio_reviews WHERE song_id=? AND version_id=? ORDER BY rowid").all(songId,versionId);const reviews:NativeAudioReview[]=[];for(const row of rows)reviews.push(await this.getAsync(songId,versionId,String(row.review_id)));return reviews;}
  list(songId: string, versionId: string): NativeAudioReview[] {
    this.ready(); new SongService(this.runtime).getVersion(songId, versionId);
    return this.runtime.getStore().db.prepare("SELECT review_id FROM native_audio_reviews WHERE song_id=? AND version_id=? ORDER BY rowid").all(songId, versionId).map(row => this.get(songId, versionId, String(row.review_id)));
  }
  /** Qwen full-song receipt: the request material is exactly the fixed instruction naming the heard bytes of THIS source (listening copy or audio), its CAS lineage is the
   *  service's own, and a stored gateway proof binds those same heard bytes and (inline transport) this instruction. */
  private verifyQwenFull(receipt: NativeAudioReview, data: { content: { material: { material_id: string }; bytes: Buffer } }): void {
    const heard = this.heard(data), request = this.read(receipt.project_id, receipt.request_material);
    if (receipt.requested_model !== QWEN_REQUEST_MODEL || sha(request.bytes) !== receipt.request_sha256 || receipt.instruction_sha256 !== sha(instruction) || !request.bytes.equals(Buffer.from(JSON.stringify(qwenRequestDocument(instruction, heard))))) fail("Qwen原音请求不是服务固定指令与完整实际试听副本");
    if (receipt.gateway_wire !== undefined) checkGatewayWire(receipt.gateway_wire, instruction);
    if (receipt.gateway_proof) checkGatewayProof(receipt.gateway_proof, heard, instruction, { request_sha256: null, response_sha256: null }, receipt.gateway_wire);
    for (const [role, ref] of [["request", receipt.request_material], ["response", receipt.response_material]] as const) {
      if (!ref) continue;
      const material = this.read(receipt.project_id, ref).material, lineage = this.runtime.getStore().getLineage(ref.material_id), bindings = role === "request" ? { audio: receipt.audio.material_id } : { audio: receipt.audio.material_id, request: receipt.request_material.material_id };
      if (material.metadata_json.native_audio_review_id !== receipt.review_id || material.metadata_json.native_audio_role !== role || lineage?.produced_by !== receipt.review_id || snapshotHash(JSON.parse(lineage.input_bindings)) !== snapshotHash(bindings) || snapshotHash(JSON.parse(lineage.derived_from)) !== snapshotHash(Object.values(bindings))) fail("Qwen原音CAS与血缘不符");
    }
  }
  /** Envelope-only proof for retaining failed/unknown diagnostics; never asserts hearing. */
  verifyEnvelope(songId:string,versionId:string,reviewId:string):NativeAudioReview {return runAudioProofSync(this.envelopeSteps(songId,versionId,reviewId,false));}
  verifyEnvelopeAsync(songId:string,versionId:string,reviewId:string){return runAudioProofAsync(this.envelopeSteps(songId,versionId,reviewId,true));}
  /** Historical envelope read: complete CPU source proof, no status recovery,
   * observation creation or submission; inactive projects remain readable. */
  getHistoricalAsync(songId:string,versionId:string,reviewId:string){return runAudioProofAsync(this.envelopeSteps(songId,versionId,reviewId,true,true));}
  private *envelopeSteps(songId:string,versionId:string,reviewId:string,asyncMode:boolean,historical=false):Generator<Promise<unknown>,NativeAudioReview,unknown> {
    const receipt=historical?this.readReceipt(songId,versionId,reviewId):this.get(songId,versionId,reviewId),data=yield* audioProofStep(asyncMode,()=>this.sources(songId,versionId,receipt.job_id,receipt.production_plan_id),async()=>historical?this.checkSources(await resolveFrozenSongAudioProofAsync(this.runtime,songId,versionId,receipt.job_id,{productionPlanId:receipt.production_plan_id,requireNativeSource:false})):this.sourcesAsync(songId,versionId,receipt.job_id,receipt.production_plan_id));
    if (!receipt.source || snapshotHash(receipt.source)!==snapshotHash(data.source)) fail("原音来源证书与实际任务权威不符");
    if(snapshotHash(receipt.audio)!==snapshotHash(data.audio)||!this.versionSnapshotMatches(data.frozen,receipt.version_sha256)||receipt.lyrics_sha256!==snapshotHash(data.frozen.lyrics)||receipt.node_run_id!==data.owned.node_run_id||receipt.source_bytes!==data.content.bytes.length||receipt.sample_rate!==data.info.sample_rate||receipt.total_samples!==data.info.total_samples)fail('原音诊断信封物理归属不符');
    if(receipt.windowed){this.verifyWindowed(receipt,data,"envelope");return receipt;}
    if(isQwen(receipt)){this.verifyQwenFull(receipt,data);return receipt;}
    const request=this.read(receipt.project_id,receipt.request_material),expected={contents:[{role:'user',parts:[{text:instruction},{inlineData:{mimeType:'audio/flac',data:data.content.bytes.toString('base64')}}]}],generationConfig:{responseMimeType:'application/json'}};
    if(sha(request.bytes)!==receipt.request_sha256||receipt.instruction_sha256!==sha(instruction)||!request.bytes.equals(Buffer.from(JSON.stringify(expected))))fail('原音诊断请求不是固定盲听全文原音');
    for(const [role,ref] of [['request',receipt.request_material],['response',receipt.response_material]] as const){if(!ref)continue;const material=this.read(receipt.project_id,ref).material,lineage=this.runtime.getStore().getLineage(ref.material_id),bindings=role==='request'?{audio:receipt.audio.material_id}:{audio:receipt.audio.material_id,request:receipt.request_material.material_id};if(material.metadata_json.native_audio_review_id!==receipt.review_id||material.metadata_json.native_audio_role!==role||lineage?.produced_by!==receipt.review_id||snapshotHash(JSON.parse(lineage.input_bindings))!==snapshotHash(bindings)||snapshotHash(JSON.parse(lineage.derived_from))!==snapshotHash(Object.values(bindings)))fail('原音诊断CAS与血缘不符');}
    return receipt;
  }
  /** For the existing char-diff service only: certificate lookup, never imported JSON self-attestation. */
  verifyObservation(songId:string,versionId:string,jobId:string,evidence:SongMaterialIdentity):NativeAudioReview{return runAudioProofSync(this.observationSteps(songId,versionId,jobId,evidence,false,false)).receipt;}
  verifyObservationAsync(songId:string,versionId:string,jobId:string,evidence:SongMaterialIdentity){return runAudioProofAsync(this.observationSteps(songId,versionId,jobId,evidence,true,false)).then(verified=>verified.receipt);}
  /** Lyrics rule v2: the same certificate lookup and physical proof, but the provider response is RE-PARSED against the current exact identity
   *  table and the recomputed observation is returned next to the stored receipt. The stored status/reasons may differ from it only by
   *  `returned_model_identity_unverified` (an id admitted after the receipt was written); nothing is written back. */
  verifyObservationRecomputed(songId:string,versionId:string,jobId:string,evidence:SongMaterialIdentity):NativeAudioRecomputed{return runAudioProofSync(this.observationSteps(songId,versionId,jobId,evidence,false,true));}
  verifyObservationRecomputedAsync(songId:string,versionId:string,jobId:string,evidence:SongMaterialIdentity){return runAudioProofAsync(this.observationSteps(songId,versionId,jobId,evidence,true,true));}
  private *observationSteps(songId:string,versionId:string,jobId:string,evidence:SongMaterialIdentity,asyncMode:boolean,recompute:boolean):Generator<Promise<unknown>,NativeAudioRecomputed,unknown> {
    this.ready(); const rows = this.runtime.getStore().db.prepare("SELECT review_id,receipt_json FROM native_audio_reviews WHERE song_id=? AND version_id=?").all(songId, versionId);
    const found = rows.find(row => { const receipt = NativeAudioReview.parse(JSON.parse(String(row.receipt_json))); return receipt.observation_material?.material_id === evidence.material_id && receipt.observation_material.sha256 === evidence.sha256; });
    if (!found) fail("观察材料没有Runtime原音执行证书");
    const receipt = this.get(songId, versionId, String(found.review_id));
    if (!receipt.observation || !receipt.observation_material || !receipt.response_material || receipt.http_status === null || receipt.http_status < 200 || receipt.http_status >= 300 || receipt.job_id !== jobId || !["observed", "needs_review"].includes(receipt.status)) fail("原音复核没有可核验观察");
    const data = yield* audioProofStep(asyncMode,()=>this.sources(songId,versionId,jobId,receipt.production_plan_id),()=>this.sourcesAsync(songId,versionId,jobId,receipt.production_plan_id));
    if (!receipt.source || snapshotHash(receipt.source)!==snapshotHash(data.source)) fail("原音来源证书与实际任务权威不符");
    if (receipt.audio.material_id !== data.audio.material_id || receipt.audio.sha256 !== data.audio.sha256 || !this.versionSnapshotMatches(data.frozen, receipt.version_sha256) || receipt.lyrics_sha256 !== snapshotHash(data.frozen.lyrics) || receipt.node_run_id !== data.owned.node_run_id || receipt.source_bytes !== data.content.bytes.length || receipt.total_samples !== data.info.total_samples || receipt.sample_rate !== data.info.sample_rate) fail("原音观察证书不属于冻结源版本");
    // Windowed receipts: the plan, every clip/request/response and the combination are re-derived from the listening copy (verifyWindowed); the shared material checks below still apply to the top-level materials.
    const windowedRecomputed = receipt.windowed ? this.verifyWindowed(receipt, data, "observation", recompute) : null;
    if (!receipt.windowed && isQwen(receipt)) this.verifyQwenFull(receipt, data);
    else if (!receipt.windowed) {
      const request = this.read(receipt.project_id, receipt.request_material), payload = JSON.parse(request.bytes.toString("utf8"));
      if (sha(request.bytes) !== receipt.request_sha256 || receipt.instruction_sha256 !== sha(instruction) || snapshotHash(payload) !== snapshotHash({ contents: [{ role: "user", parts: [{ text: instruction }, { inlineData: { mimeType: "audio/flac", data: data.content.bytes.toString("base64") } }] }], generationConfig: { responseMimeType: "application/json" } })) fail("原音请求不是服务固定指令与完整实际原音");
    }
    for (const [role, ref] of [["request", receipt.request_material], ["response", receipt.response_material], ["observation", receipt.observation_material]] as const) {
      const material = this.read(receipt.project_id, ref).material, lineage = this.runtime.getStore().getLineage(ref.material_id);
      if (material.metadata_json.native_audio_review_id !== receipt.review_id || material.metadata_json.native_audio_role !== role || lineage?.produced_by !== receipt.review_id || JSON.parse(lineage.input_bindings).audio !== receipt.audio.material_id) fail("原音复核材料登记与原运行血缘不符");
    }
    const observation = JSON.parse(this.read(receipt.project_id, evidence).bytes.toString("utf8"));
    if (snapshotHash(observation) !== snapshotHash({ method: receipt.method, review_id: receipt.review_id, ...receipt.observation })) fail("观察材料与原执行回执不符");
    if (receipt.windowed) return { receipt, recomputed: recompute ? windowedRecomputed : null };
    const provider = JSON.parse(this.read(receipt.project_id, receipt.response_material).bytes.toString("utf8"));
    if (isQwen(receipt)) {
      // Gateway route: identity = the stored envelope's model/id, re-parsed with the stored gateway proof; no historical identity tables exist for it.
      const identity = responseIdentity(true, provider);
      if (identity.returned_model !== receipt.returned_model || identity.response_id !== receipt.response_id) fail("原网关身份与回执不符");
      const parsed = parseQwenAudioProvider(provider, receipt.gateway_proof ?? null).observation;
      if (snapshotHash(parsed) !== snapshotHash(receipt.observation) || receipt.status !== (parsed.uncertain ? "needs_review" : "observed")) fail("观察与原响应不同或抹去了不确定性");
      return { receipt, recomputed: recompute ? parsed : null };
    }
    if (provider.modelVersion !== receipt.returned_model || provider.responseId !== receipt.response_id) fail("原provider身份与回执不符");
    // Reparse provider output independently so modified receipt text cannot masquerade as what was heard.
    if (recompute) {
      const parsed = parseNativeAudioProvider(provider, receipt.requested_model).observation, stored = receipt.observation;
      const core = ({ uncertain: _uncertain, uncertainty_reasons: _reasons, ...rest }: NativeAudioObservation) => rest;
      const withoutIdentity = (reasons: string[]) => new Set(reasons.filter(reason => reason !== "returned_model_identity_unverified"));
      const a = withoutIdentity(parsed.uncertainty_reasons), b = withoutIdentity(stored.uncertainty_reasons);
      if (snapshotHash(core(parsed)) !== snapshotHash(core(stored)) || a.size !== b.size || [...a].some(reason => !b.has(reason)) || receipt.status !== (stored.uncertain ? "needs_review" : "observed")) fail("观察与原响应不同或抹去了不确定性");
      return { receipt, recomputed: parsed };
    }
    const matches = (identities: Readonly<Record<string, readonly string[]>>) => {
      const original = parseNativeAudioProvider(provider, receipt.requested_model, identities).observation;
      return snapshotHash(original) === snapshotHash(receipt.observation) && receipt.status === (original.uncertain ? "needs_review" : "observed");
    };
    if (!matches(NATIVE_AUDIO_REPORTED_MODEL_IDS) && !matches(NATIVE_AUDIO_REPORTED_MODEL_IDS_BEFORE_CONTROL)) fail("观察与原响应不同或抹去了不确定性");
    return { receipt, recomputed: null };
  }
}
