import { createHash, randomUUID } from "node:crypto";
import { CreateLyricsFidelityReport, DUAL_REVIEW_MODELS, GEMINI_REQUEST_MODEL, LOCAL_PRONUNCIATION_MODEL, LYRICS_INTELLIGIBILITY_MAX_LINE_CER, LYRICS_INTELLIGIBILITY_V3_DUAL, LYRICS_PRONUNCIATION_MATCH_V1, LYRICS_PRONUNCIATION_MIN_MATCH, LyricsFidelityReport, LyricsFidelityResult, NATIVE_AUDIO_QWEN_ROUTE, NATIVE_AUDIO_WINDOWED_METHOD, NativeAudioReview, PlatformError, QWEN_REQUEST_MODEL, R2T2TranscriptionOptions, R2T2TranscriptionResponse, SongVersion,
  type DualAlignedItem, type DualResolvedItem, type DualReviewItem, type LyricsDualLine, type LyricsDualReport, type LyricsDualSide, type LyricsPinyinFreeze, type LyricsPronunciationReport, type LyricsPronunciationSide, type SongMaterialIdentity } from "@acp/contract";
import type { RuntimeService } from "../store.ts";
import { snapshotHash } from "../execution/json-snapshot.ts";
import { songAudioSnapshotMatches } from './song-audio-snapshot.ts';
import { compareLyrics, compareLyricsDetailed, normalizeLyricsText, stripUnclearMarkers } from "./lyrics-fidelity.ts";
import { compareLyricsSyllables, lyricsPinyinFreeze, lyricsPronunciationPinyin } from "./lyrics-syllables.ts";
import {resolveFrozenSongAudioProof,resolveFrozenSongAudioProofAsync,audioProofStep,runAudioProofSync,runAudioProofAsync,resolveVersionStrongSource,resolveVersionStrongSourceAsync} from "./frozen-song-audio-proof.ts";
import { NativeAudioReviewService, nativeReviewCoverageIsFull, type NativeAudioRecomputed } from "./native-audio-review-service.ts";
import { isDerivedMasterJob, resolveDerivedMasterProof, type DerivedMasterProof } from "./music-derived-master-proof.ts";
import type { LyricsDocument } from "@acp/contract";
import { importedHistory, songRestorePolicySha } from "./song-import-history.ts";
import { LyricsArbitrationService } from './lyrics-arbitration-service.ts';
import { CloudR2T2ObservationService } from './cloud-r2t2-observation-service.ts';
import {isRetiredMusicMaterial,isRetiredMusicReceipt,rejectRetiredMusicVersion} from './generation-retirement.ts';
import {NATIVE_COMFY_CLOUD_IDS,NATIVE_COMFY_PROMPT_SHA256S} from './native-comfy-yue2-source-proof.ts';
import { alignDual, buildDualConsensusRecord, resolveDual } from "../review/dual-model-consensus.ts";

/** Perceptual rule generations. v1/v2 stay for verifying stored v1/v2 reports unchanged; every NEW perceptual report is v3 (tone-numbered pinyin syllables). */
export const LYRICS_INTELLIGIBILITY_RULE_V1 = "lyrics-intelligibility-v1" as const, LYRICS_INTELLIGIBILITY_RULE_V2 = "lyrics-intelligibility-v2" as const, LYRICS_INTELLIGIBILITY_RULE_V3 = "lyrics-intelligibility-v3" as const;
export type IntelligibilityRuleVersion = typeof LYRICS_INTELLIGIBILITY_RULE_V1 | typeof LYRICS_INTELLIGIBILITY_RULE_V2 | typeof LYRICS_INTELLIGIBILITY_RULE_V3;

function fail(message: string): never { throw new PlatformError("GRAPH_CONFLICT", message, "使用原音频、冻结歌词与真实持久识别报告；不能以审核理由覆盖规则。", 409); }
function version(runtime: RuntimeService, songId: string, versionId: string): SongVersion {
  const row = runtime.getStore().db.prepare("SELECT * FROM song_versions WHERE song_id=? AND version_id=?").get(songId, versionId) as { payload_json: string; content_sha256: string; version_id: string; song_id: string; project_id: string; version: number; created_at: string } | undefined;
  if (!row) return fail("歌词检查版本不存在"); const payload = JSON.parse(row.payload_json);
  if (snapshotHash(payload) !== row.content_sha256) fail("冻结歌曲版本摘要不匹配");
  return SongVersion.parse({ ...payload, version_id: row.version_id, song_id: row.song_id, project_id: row.project_id, version: row.version, content_sha256: row.content_sha256, created_at: row.created_at });
}
function read(runtime: RuntimeService, project: string, ref: SongMaterialIdentity) {
  const material = runtime.getMaterialV2(ref.material_id), content = runtime.readMaterialV2Bytes(ref.material_id);
  if ((material.project_id !== null && material.project_id !== project) || material.sha256 !== ref.sha256 || material.size_bytes !== content.bytes.length || createHash("sha256").update(content.bytes).digest("hex") !== ref.sha256) fail("歌词证据素材身份、SHA或实际字节不匹配");
  return { material, ...content };
}
export const uncertaintyMarkers = /\[(?:[^\]]*(?:听不清|不确定|unclear|inaudible|uncertain|\?)[^\]]*)\]|【[^】]*(?:听不清|不确定)[^】]*】|<unk>|\b(?:\[unk\]|inaudible)\b/iu;
function json(value: string): unknown { try { return JSON.parse(value); } catch { return fail("持久歌词观察JSON已损坏"); } }
export function asrUncertainty(result: R2T2TranscriptionResponse["result"], options: Record<string, unknown>, frozen: SongVersion): string[] {
  const reasons: string[] = [], raw = result.raw_result;
  const timingOnly = result.warnings.length > 0 && result.warnings.every(warning => warning === "approximate_segment_timing");
  if (raw.truncated !== false || !(["complete", "finalized"].includes(String(raw.status)) || (raw.status === "requires_review" && timingOnly))) reasons.push("asr_not_complete_or_truncated");
  if (result.warnings.some(warning => warning !== "approximate_segment_timing")) reasons.push("asr_content_warning");
  if (result.requires_review && !timingOnly) reasons.push("asr_requires_review");
  if (Array.isArray(raw.segments) && raw.segments.some(segment => !!segment && typeof segment === "object" && (segment as Record<string, unknown>).truncated === true)) reasons.push("asr_segment_truncated");
  const context = normalizeLyricsText(String(options.context ?? "") + String(options.hotwords ?? ""));
  if (context && frozen.lyrics!.sections.some(section => section.lines.some(line => normalizeLyricsText(line.text).length >= 4 && context.includes(normalizeLyricsText(line.text))))) reasons.push("expected_lyrics_in_recognition_context");
  return reasons;
}

/** Used for both discovery and explicitly supplied ASR, so discovered proof failures cannot be skipped. */
export function persistedAsr(runtime: RuntimeService, frozen: SongVersion, audio: SongMaterialIdentity, evidence: SongMaterialIdentity) {
  const source = read(runtime, frozen.project_id, evidence), observationId = source.material.metadata_json.transcription_id;
  const row = typeof observationId === "string" ? runtime.getStore().db.prepare("SELECT transcription_id,project_id,source_material_id,status,response_json,options_json,request_hash FROM asr_transcriptions WHERE transcription_id=?").get(observationId) : undefined;
  if (!row || row.status !== "succeeded") return fail("识别报告没有同一真实音频的持久ASR回执和血缘");
  const parsed = R2T2TranscriptionResponse.safeParse(json(String(row.response_json)));
  if (!parsed.success) return fail("持久ASR响应契约已损坏");
  const receipt = parsed.data, lineage = runtime.getStore().getLineage(evidence.material_id);
  const bindings = lineage ? json(lineage.input_bindings) : null, derived = lineage ? json(lineage.derived_from) : null;
  if (source.mime !== "application/json" || row.project_id !== frozen.project_id || row.source_material_id !== audio.material_id || receipt.project_id !== frozen.project_id || receipt.transcription_id !== observationId ||
    receipt.source_material_id !== audio.material_id || receipt.outputs.transcript_material_id !== evidence.material_id || receipt.result.source_sha256 !== audio.sha256 ||
    snapshotHash(receipt.result) !== snapshotHash(json(source.bytes.toString("utf8"))) || source.material.metadata_json.source_material_id !== audio.material_id ||
    lineage?.produced_by !== observationId || !bindings || typeof bindings !== "object" || (bindings as Record<string, unknown>).media !== audio.material_id || !Array.isArray(derived) || !derived.includes(audio.material_id)) fail("识别报告没有同一真实音频的持久ASR回执和血缘");
  const options = json(String(row.options_json)) as Record<string, unknown>;
  if (!R2T2TranscriptionOptions.safeParse(options).success) fail("持久ASR请求参数契约已损坏");
  if (receipt.execution && createHash("sha256").update(JSON.stringify(receipt.execution_binding)).digest("hex") !== receipt.execution.binding_sha256) fail("持久CPU ASR执行pins与摘要不匹配");
  if (createHash("sha256").update(JSON.stringify([audio.material_id, audio.sha256, options, ...(receipt.execution ? [receipt.execution] : [])])).digest("hex") !== row.request_hash) fail("持久ASR请求摘要与源音频不匹配");
  return { receipt, options, observationId: String(observationId) };
}

/** Perceptual rule: every certain Runtime recognizer must stay within the frozen whole-song and per-line CER ceilings.
 * Extra recognizers can only tighten the verdict; uncertain observations over a ceiling or unclear-lyrics markers block a pass. */
function scoreObservations(observations: LyricsFidelityReport["observations"], acceptance: { max_cer: number; max_line_cer: number }) {
  const round = (value: number) => Math.round(value * 1e6) / 1e6;
  return observations.map(observation => {
    const expected = observation.lines.reduce((sum, line) => sum + line.expected_characters, 0);
    const lines = observation.lines.map(line => ({ line_id: line.line_id, cer: round(observation.edits.filter(edit => edit.section_id === line.section_id && edit.line_id === line.line_id).length / line.expected_characters) }));
    const worst = lines.reduce<{ line_id: string | null; cer: number }>((a, b) => b.cer > a.cer ? b : a, { line_id: null, cer: 0 }), cer = expected ? round(observation.edit_distance / expected) : 1;
    return { evidence: observation.evidence, certain: observation.provenance === "runtime_receipt" && !observation.uncertain && !observation.historical_import, cer, worst_line_cer: worst.cer, worst_line_id: worst.line_id, within: expected > 0 && cer <= acceptance.max_cer && worst.cer <= acceptance.max_line_cer };
  });
}
/** v1 (stored reports are re-verified with exactly this code): unclear-lyrics markers make an observation uncertain and block a pass. */
export function lyricsIntelligibility(observations: LyricsFidelityReport["observations"], acceptance: { max_cer: number; max_line_cer: number }) {
  const scores = scoreObservations(observations, acceptance);
  const certain = scores.filter(score => score.certain), exceeded = certain.some(score => !score.within), blocked = scores.some(score => !score.certain && !score.within);
  const unclear = observations.some(observation => observation.uncertainty_reasons.includes("unclear_lyrics_marker"));
  const verdict = exceeded ? "failed" as const : certain.length && !blocked && !unclear ? "pass" as const : "inconclusive" as const;
  return { verdict, reasons: [...(exceeded ? ["intelligibility_threshold_exceeded"] : []), ...(!certain.length ? ["no_certain_runtime_observation"] : []), ...(blocked ? ["uncertain_observation_exceeds_threshold"] : []), ...(unclear ? ["recognizer_reported_unclear_lyrics"] : [])],
    intelligibility: { acceptance: { mode: "perceptual_intelligibility" as const, max_cer: acceptance.max_cer, max_line_cer: acceptance.max_line_cer }, scores,
      decisive_cer: certain.length ? Math.max(...certain.map(score => score.cer)) : null, decisive_line_cer: certain.length ? Math.max(...certain.map(score => score.worst_line_cer)) : null } };
}

/** v2 (user decision 2026-10-17): "[听不清]"-style markers were removed from each observation before the diff, so the unheard expected characters are
 *  deletions already counted in CER. Verdict order: a CERTAIN observation over a ceiling => failed (hard); no certain observation => inconclusive; any uncertain
 *  observation over a ceiling => inconclusive (blocks); certain observations with flagged lines => needs_human (the user decides by listening); else pass.
 *  needs_human is driven ONLY by the flagged lines of CERTAIN observations; the lines of uncertain observations stay on those observations as diagnostics
 *  (`observations[].unclear_lines`) and never reach `intelligibility.unclear_lines`. An UNCERTAIN observation can never fail a song. */
export function lyricsIntelligibilityV2(observations: LyricsFidelityReport["observations"], acceptance: { max_cer: number; max_line_cer: number }) {
  const scores = scoreObservations(observations, acceptance);
  const certain = scores.filter(score => score.certain), exceeded = certain.some(score => !score.within), blocked = scores.some(score => !score.certain && !score.within);
  const flagged = observations.map((observation, index) => ({ certain: scores[index]!.certain, evidence: observation.evidence, lines: observation.unclear_lines ?? [] }));
  const seen = new Set<string>(), unclear_lines = flagged.filter(item => item.certain).flatMap(item => item.lines.map(line => ({ ...line, evidence: item.evidence })))
    .filter(line => { const key = JSON.stringify([line.section_id, line.line_id]); if (seen.has(key)) return false; seen.add(key); return true; });
  const hasUnclear = unclear_lines.length > 0;
  const verdict = exceeded ? "failed" as const : !certain.length || blocked ? "inconclusive" as const : hasUnclear ? "needs_human" as const : "pass" as const;
  return { verdict, reasons: [...(exceeded ? ["intelligibility_threshold_exceeded"] : []), ...(!certain.length ? ["no_certain_runtime_observation"] : []), ...(blocked ? ["uncertain_observation_exceeds_threshold"] : []),
      ...(hasUnclear ? ["unclear_markers_counted_as_errors"] : []), ...(verdict === "needs_human" ? ["unclear_lyrics_need_human_listening"] : [])],
    intelligibility: { acceptance: { mode: "perceptual_intelligibility" as const, max_cer: acceptance.max_cer, max_line_cer: acceptance.max_line_cer }, scores,
      decisive_cer: certain.length ? Math.max(...certain.map(score => score.cer)) : null, decisive_line_cer: certain.length ? Math.max(...certain.map(score => score.worst_line_cer)) : null, unclear_lines } };
}

/** v3 (user decision 2026-10-17): scored on what a listener hears. Each observation's decisive diff is `syllables` (tone-numbered pinyin, see
 *  lyrics-syllables.ts): `cer`/`worst_line_cer`/`decisive_*` are syllable error rates against the unchanged ceilings, structural repeats are excluded
 *  from them, the character CER stays informational (`character_cer`). Markers, certainty and the verdict order are exactly v2's. */
function scoreSyllables(observations: LyricsFidelityReport["observations"], acceptance: { max_cer: number; max_line_cer: number }) {
  const round = (value: number) => Math.round(value * 1e6) / 1e6, characters = scoreObservations(observations, acceptance);
  return observations.map((observation, index) => {
    const syllables = observation.syllables, expected = syllables ? syllables.lines.reduce((sum, line) => sum + line.expected_syllables.length, 0) : 0;
    const lines = (syllables?.lines ?? []).map(line => ({ line_id: line.line_id, cer: round(syllables!.edits.filter(edit => edit.section_id === line.section_id && edit.line_id === line.line_id).length / line.expected_syllables.length) }));
    const worst = lines.reduce<{ line_id: string | null; cer: number }>((a, b) => b.cer > a.cer ? b : a, { line_id: null, cer: 0 }), cer = expected ? round(syllables!.edit_distance / expected) : 1;
    return { evidence: observation.evidence, certain: characters[index]!.certain, cer, worst_line_cer: worst.cer, worst_line_id: worst.line_id, within: expected > 0 && cer <= acceptance.max_cer && worst.cer <= acceptance.max_line_cer,
      character_cer: characters[index]!.cer };
  });
}
export function lyricsIntelligibilityV3(observations: LyricsFidelityReport["observations"], acceptance: { max_cer: number; max_line_cer: number }, pinyin: LyricsPinyinFreeze) {
  const scores = scoreSyllables(observations, acceptance);
  const certain = scores.filter(score => score.certain), exceeded = certain.some(score => !score.within), blocked = scores.some(score => !score.certain && !score.within);
  const flagged = observations.map((observation, index) => ({ certain: scores[index]!.certain, evidence: observation.evidence, lines: observation.unclear_lines ?? [] }));
  const seen = new Set<string>(), unclear_lines = flagged.filter(item => item.certain).flatMap(item => item.lines.map(line => ({ ...line, evidence: item.evidence })))
    .filter(line => { const key = JSON.stringify([line.section_id, line.line_id]); if (seen.has(key)) return false; seen.add(key); return true; });
  const structural_repeats = observations.flatMap((observation, index) => scores[index]!.certain ? (observation.syllables?.structural_repeats ?? []).map(repeat => ({ ...repeat, evidence: observation.evidence })) : []);
  const hasUnclear = unclear_lines.length > 0;
  const verdict = exceeded ? "failed" as const : !certain.length || blocked ? "inconclusive" as const : hasUnclear ? "needs_human" as const : "pass" as const;
  return { verdict, reasons: [...(exceeded ? ["intelligibility_threshold_exceeded"] : []), ...(!certain.length ? ["no_certain_runtime_observation"] : []), ...(blocked ? ["uncertain_observation_exceeds_threshold"] : []),
      ...(hasUnclear ? ["unclear_markers_counted_as_errors"] : []), ...(verdict === "needs_human" ? ["unclear_lyrics_need_human_listening"] : [])],
    intelligibility: { acceptance: { mode: "perceptual_intelligibility" as const, max_cer: acceptance.max_cer, max_line_cer: acceptance.max_line_cer }, scores,
      decisive_cer: certain.length ? Math.max(...certain.map(score => score.cer)) : null, decisive_line_cer: certain.length ? Math.max(...certain.map(score => score.worst_line_cer)) : null, unclear_lines,
      unit: "tone_pinyin_syllable" as const, pinyin, decisive_character_cer: certain.length ? Math.max(...certain.map(score => score.character_cer)) : null, structural_repeats } };
}

/** Rule v2 certainty of a recomputed native receipt: the reasons recomputed from the stored provider response may contain nothing but an
 *  unclear-lyrics marker (identity re-verified against the current exact table, response complete, audio supported, full coverage). */
function nativeV2Uncertainty(verified: NativeAudioRecomputed): string[] {
  const { receipt, recomputed } = verified, reasons = recomputed!.uncertainty_reasons.filter(reason => reason !== "unclear_lyrics_marker");
  if (!nativeReviewCoverageIsFull(receipt) || !recomputed!.coverage_complete) reasons.push("native_coverage_incomplete");
  return [...new Set(reasons)];
}

/** The sources a pronunciation report may compare: the two audio-model observations and the free local R2T2 CPU transcription (docs/product-spec.md section 1.5). */
export type PronunciationSideKey = "gemini" | "qwen" | "local";
const PRONUNCIATION_MODELS: Record<PronunciationSideKey, LyricsPronunciationSide["model"]> = { gemini: DUAL_REVIEW_MODELS.gemini, qwen: DUAL_REVIEW_MODELS.qwen, local: LOCAL_PRONUNCIATION_MODEL };
const PRONUNCIATION_SIDES: readonly PronunciationSideKey[] = ["gemini", "qwen", "local"];
/** Pronunciation rule lyrics-pronunciation-match-v1 (user rule 2026-10-18) over observations that carry a TONELESS syllable comparison, one per source (gemini, qwen, local).
 *  match = matched written syllables / written syllables (structural repeats skipped, "[听不清]" counted as unheard). A side is certain when it is a Runtime receipt with
 *  no remaining uncertainty and the lyrics have syllables. The highest certain match decides (gemini on a tie): >= min_match pass, else failed; none certain -> inconclusive. */
export function lyricsPronunciationRule(entries: Array<{ side: PronunciationSideKey; review_id: string; observation: LyricsFidelityReport["observations"][number] }>, pinyin: LyricsPronunciationReport["pinyin"]) {
  const round = (value: number) => Math.round(value * 1e6) / 1e6;
  const sides: LyricsPronunciationSide[] = entries.map(({ side, review_id, observation }) => {
    const syllables = observation.syllables;
    if (!syllables || syllables.unit !== "toneless_pinyin_syllable") throw new PlatformError("INTERNAL_ERROR", "读音匹配需要无声调音节比对", "这是规则实现错误；保留证据并修复代码。", 500);
    const expected = syllables.lines.reduce((sum, line) => sum + line.expected_syllables.length, 0), matched = syllables.lines.reduce((sum, line) => sum + line.matched_syllables, 0);
    return { model: PRONUNCIATION_MODELS[side], review_id, evidence: observation.evidence, certain: observation.provenance === "runtime_receipt" && !observation.uncertain && expected > 0,
      reasons: [...observation.uncertainty_reasons], expected_syllables: expected, matched_syllables: matched, heard_syllables: syllables.normalized_observed ? syllables.normalized_observed.split(" ").length : 0,
      repeat_syllables: syllables.structural_repeats.reduce((sum, repeat) => sum + repeat.syllable_count, 0), match: expected ? round(matched / expected) : 0 };
  });
  const best = sides.filter(side => side.certain).reduce<LyricsPronunciationSide | null>((a, b) => !a || b.match > a.match ? b : a, null);
  const verdict = !best ? "inconclusive" as const : best.match >= LYRICS_PRONUNCIATION_MIN_MATCH ? "pass" as const : "failed" as const;
  const reasons = verdict === "pass" ? [] : verdict === "failed" ? ["pronunciation_match_below_min"] : ["no_certain_observation", ...entries.flatMap(({ side }, index) => sides[index]!.reasons.map(reason => `${side}:${reason}`))];
  // The revision hint: the decisive side's written lines matched below min_match, with the heard text as that model transcribed it.
  const decisive = best ? entries[sides.indexOf(best)]!.observation.syllables! : null;
  const weak_lines = (decisive?.lines ?? []).filter(line => line.expected_syllables.length && round(line.matched_syllables / line.expected_syllables.length) < LYRICS_PRONUNCIATION_MIN_MATCH)
    .map(line => ({ section_id: line.section_id, line_id: line.line_id, expected_text: line.expected_text, heard_text: line.observed_text, match: round(line.matched_syllables / line.expected_syllables.length) }));
  const pronunciation: LyricsPronunciationReport = { min_match: LYRICS_PRONUNCIATION_MIN_MATCH, pinyin, sides, decisive_model: best?.model ?? null, decisive_match: best?.match ?? null, weak_lines };
  return { verdict, reasons, pronunciation };
}

// ---- dual-model rule (lyrics-intelligibility-v3-dual-v1, user rule 2026-10-18) -----------------------------------------------------------------------------------------------
type Observation = LyricsFidelityReport["observations"][number];
type Acceptance = { mode: "perceptual_intelligibility"; max_cer: number; max_line_cer: number };
type Scored = ReturnType<typeof lyricsIntelligibilityV3>;
type DualSideKey = "gemini" | "qwen";
const DUAL_SIDES: readonly DualSideKey[] = ["gemini", "qwen"];
const round6 = (value: number) => Math.round(value * 1e6) / 1e6;
/** Per-line syllable error rates of one v3 observation, computed with exactly the v3 formula (scoreSyllables); lines without expected syllables are not scored. */
function syllableLineRates(observation: Observation): Map<string, number> {
  const syllables = observation.syllables, rates = new Map<string, number>();
  for (const line of syllables?.lines ?? []) if (line.expected_syllables.length) rates.set(line.line_id, round6(syllables!.edits.filter(edit => edit.section_id === line.section_id && edit.line_id === line.line_id).length / line.expected_syllables.length));
  return rates;
}
/** One model's items from its v3 result: `song` (major over max_cer), `line:<line_id>` (major over max_line_cer), `unclear` (minor when "[听不清]" lines remain within the
 *  ceilings, the v3 needs_human case). Windows stay empty: the observation carries no timing, and the recheck re-transcribes the whole song anyway. */
export function lyricsDualItems(observation: Observation, scored: Scored, acceptance: Acceptance): DualReviewItem[] {
  const score = scored.intelligibility.scores[0]!, unclear = scored.intelligibility.unclear_lines ?? [];
  const items: DualReviewItem[] = [{ key: "song", tier: score.cer > acceptance.max_cer ? "major" : "ok", windows: [], evidence: String(score.cer) }];
  const heard = new Map((observation.syllables?.lines ?? []).map(line => [line.line_id, line.observed_text]));
  for (const [lineId, rate] of syllableLineRates(observation)) items.push({ key: `line:${lineId}`, tier: rate > acceptance.max_line_cer ? "major" : "ok", windows: [], evidence: heard.get(lineId) ?? "" });
  items.push({ key: "unclear", tier: unclear.length && score.within ? "minor" : "ok", windows: [], evidence: unclear.map(line => line.line_id).join(",") });
  return items;
}
type SideView = { observation: Observation; scored: Scored };
/** Reader lines for one finally failing / disputed item: the lyric line, both deciding sides' heard text and (song/line) syllable error rates. `unclear` expands to its flagged lines. */
function dualLines(item: { key: string; status: LyricsDualLine["status"]; tier: "minor" | "major" | null; reason: LyricsDualLine["reason"] },
  frozen: SongVersion, sides: Record<DualSideKey, SideView>): LyricsDualLine[] {
  const lines = frozen.lyrics!.sections.flatMap(section => section.lines.map(line => ({ section_id: section.section_id, line_id: line.line_id, text: line.text })));
  const heardOf = (side: DualSideKey, lineId: string) => sides[side].observation.syllables?.lines.find(line => line.line_id === lineId)?.observed_text ?? "";
  const base = { key: item.key, status: item.status, tier: item.tier, reason: item.reason };
  const forLine = (lineId: string, rates: LyricsDualLine["rates"]): LyricsDualLine => {
    const line = lines.find(entry => entry.line_id === lineId);
    return { ...base, line_id: lineId, section_id: line?.section_id ?? null, expected_text: line?.text ?? "", heard: { gemini: heardOf("gemini", lineId), qwen: heardOf("qwen", lineId) }, rates };
  };
  if (item.key === "song") return [{ ...base, line_id: null, section_id: null, expected_text: "", heard: { gemini: "", qwen: "" },
    rates: { gemini: sides.gemini.scored.intelligibility.scores[0]!.cer, qwen: sides.qwen.scored.intelligibility.scores[0]!.cer } }];
  if (item.key.startsWith("line:")) {
    const lineId = item.key.slice(5), rate = (side: DualSideKey) => syllableLineRates(sides[side].observation).get(lineId) ?? 0;
    return [forLine(lineId, { gemini: rate("gemini"), qwen: rate("qwen") })];
  }
  const flagged = [...new Set(DUAL_SIDES.flatMap(side => (sides[side].scored.intelligibility.unclear_lines ?? []).map(line => line.line_id)))];
  const ordered = lines.filter(line => flagged.includes(line.line_id)).map(line => line.line_id);
  return ordered.length ? ordered.map(lineId => forLine(lineId, null)) : [{ ...base, line_id: null, section_id: null, expected_text: "", heard: { gemini: "", qwen: "" }, rates: null }];
}
const sideBlock = (side: DualSideKey, review: NativeAudioReview, view: SideView, items: DualReviewItem[]): LyricsDualSide =>
  ({ model: DUAL_REVIEW_MODELS[side], review_id: review.review_id, evidence: view.observation.evidence, verdict: view.scored.verdict, reasons: [...view.scored.reasons], intelligibility: view.scored.intelligibility, items });
const sidePrefixed = (sides: Record<DualSideKey, SideView>) => DUAL_SIDES.flatMap(side => sides[side].scored.reasons.map(reason => `${side}:${reason}`));

type ObserveContext = { songId: string; versionId: string; jobId: string; frozen: SongVersion; audio: SongMaterialIdentity; audioBytes: number; restoration: ReturnType<typeof importedHistory>;
  v2: boolean; v3: boolean; maxLineCer: number | null; cloud: CloudR2T2ObservationService; toneless?: boolean };
/** Computes rules from stored evidence, never from request-body text or a claimed audio path. */
export class LyricsFidelityService {
  constructor(private readonly runtime: RuntimeService) {}
  /** `ruleVersion` only matters with an explicit perceptual `acceptance`: new reports use v3; v1/v2 exist to re-verify stored v1/v2 reports unchanged. */
  evaluate(songId:string,versionId:string,raw:CreateLyricsFidelityReport,ruleVersion:IntelligibilityRuleVersion=LYRICS_INTELLIGIBILITY_RULE_V3):LyricsFidelityReport{return runAudioProofSync(this.evaluateSteps(songId,versionId,raw,false,ruleVersion));}
  evaluateAsync(songId:string,versionId:string,raw:CreateLyricsFidelityReport,ruleVersion:IntelligibilityRuleVersion=LYRICS_INTELLIGIBILITY_RULE_V3){return runAudioProofAsync(this.evaluateSteps(songId,versionId,raw,true,ruleVersion));}
  private *evaluateSteps(songId:string,versionId:string,raw:CreateLyricsFidelityReport,asyncMode:boolean,ruleVersion:IntelligibilityRuleVersion):Generator<Promise<unknown>,LyricsFidelityReport,unknown> {
    const requested = CreateLyricsFidelityReport.parse(raw);
    if (requested.pronunciation) return yield* this.pronunciationSteps(songId, versionId, raw, asyncMode);
    if (requested.dual) return yield* this.dualSteps(songId, versionId, raw, asyncMode);
    // `v2` = the v2 marker semantics (v2 and its successor v3); `v3` additionally scores tone-numbered pinyin syllables.
    const input = CreateLyricsFidelityReport.parse(raw), frozen = version(this.runtime, songId, versionId), v3 = Boolean(input.acceptance) && ruleVersion === LYRICS_INTELLIGIBILITY_RULE_V3,
      v2 = v3 || (Boolean(input.acceptance) && ruleVersion === LYRICS_INTELLIGIBILITY_RULE_V2);
    const restoration = importedHistory(this.runtime, "song_versions", versionId);
    if (!frozen.lyrics) fail("歌曲版本没有冻结歌词文档");
    frozen.lyrics.source_refs.forEach(ref => read(this.runtime, frozen.project_id, ref));
    const {owned,source} = yield* audioProofStep(asyncMode,()=>resolveFrozenSongAudioProof(this.runtime,songId,versionId,input.job_id),()=>resolveFrozenSongAudioProofAsync(this.runtime,songId,versionId,input.job_id));
    // Derived master version (spec W0 §3.3): the report audio is the master M; it is heard through its listening copy.
    const derived = source?.kind === "derived_master_listening_copy", audioRole = derived ? "master" : "audio";
    const audioMaterial = owned.artifacts.find(item => item.role === audioRole)?.material;
    if (owned.plan_only || !audioMaterial) fail("计划产物没有可试听音频，不得作为歌词成品检查");
    const audio = { material_id: audioMaterial.material_id, sha256: audioMaterial.sha256 };
    if (!frozen.assets.some(asset => asset.role === audioRole && asset.material_id === audio.material_id && asset.sha256 === audio.sha256)) fail("歌词检查Job音频不属于冻结版本");
    const audioContent = read(this.runtime, frozen.project_id, audio);
    const observations: LyricsFidelityReport["observations"] = [];
    const refs = new Map<string, SongMaterialIdentity>();
    const add = (ref: SongMaterialIdentity) => {
      if (refs.has(ref.material_id) && refs.get(ref.material_id)!.sha256 !== ref.sha256) fail("同一歌词观察素材提供了不同SHA");
      refs.set(ref.material_id, ref);
      if (refs.size > 32) fail("同一音频观察超过有界规则检查数量，需要显式仲裁凭证");
    };
    input.evidence_refs.forEach(add);
    // Always discover complete certified ASR, even for ASR-only or empty caller input.
    // Successful rows with damaged receipts/bytes/lineage must fail, never hide a known conflict.
    const rows = this.runtime.getStore().db.prepare("SELECT transcription_id,response_json FROM asr_transcriptions WHERE project_id=? AND source_material_id=? AND status='succeeded' ORDER BY rowid").all(frozen.project_id, audio.material_id);
    for (const row of rows) {
      const parsed = R2T2TranscriptionResponse.safeParse(json(String(row.response_json)));
      if (!parsed.success) fail("持久ASR响应契约已损坏");
      const descriptor = this.runtime.getMaterialV2(parsed.data.outputs.transcript_material_id), ref = { material_id: descriptor.material_id, sha256: descriptor.sha256 };
      const verified = persistedAsr(this.runtime, frozen, audio, ref);
      if (verified.receipt.transcription_id !== row.transcription_id) fail("持久ASR观察行与回执身份不一致");
      const completeness = asrUncertainty(verified.receipt.result, verified.options, frozen);
      // Full, certified ASR remains relevant even when its text is empty/unclear or content needs review.
      // Those uncertainties are evaluated below, not hidden by observation discovery.
      if (!completeness.includes("asr_not_complete_or_truncated") && !completeness.includes("asr_segment_truncated")) add(ref);
    }
    // Unknown identities/needs_review are diagnostics, not automatically trusted observations.
    // Explicit diagnostic refs remain in the set and cannot authorize a pass below.
    if (this.runtime.getStore().db.prepare("SELECT 1 FROM sqlite_master WHERE name='native_audio_reviews'").get()) {
      const native = new NativeAudioReviewService(this.runtime);
      // v2 also reads needs_review receipts: only an unclear-lyrics marker may remain after recomputing their reasons (see nativeV2Uncertainty).
      const statuses = v2 ? ["observed", "needs_review"] : ["observed"];
      const reviews = this.runtime.getStore().db.prepare(`SELECT review_id,receipt_json FROM native_audio_reviews WHERE project_id=? AND song_id=? AND version_id=? AND status IN (${statuses.map(() => "?").join(",")}) ORDER BY rowid`).all(frozen.project_id, songId, versionId, ...statuses);
      for (const row of reviews) {
        const parsed = NativeAudioReview.safeParse(json(String(row.receipt_json))); if (!parsed.success) fail("持久原音观察回执契约已损坏");
        const receipt = parsed.data;
        if (receipt.review_id !== row.review_id || receipt.project_id !== frozen.project_id || receipt.song_id !== songId || receipt.version_id !== versionId || !statuses.includes(receipt.status)) fail("持久原音观察归属与记录不符");
        // Dual-model receipts (the Qwen side and the consensus rechecks) belong to the dual rule; single-rule reports keep discovering exactly what they always did.
        if (receipt.provider_route === NATIVE_AUDIO_QWEN_ROUTE || receipt.windowed?.recheck_for_report !== undefined) continue;
        if (receipt.job_id !== input.job_id || receipt.audio.material_id !== audio.material_id) continue;
        if (!receipt.observation_material) { if (v2 && receipt.status === "needs_review") continue; fail("已观察原音缺少持久观察材料"); }
        if (v2) {
          const checked = yield* audioProofStep(asyncMode,()=>native.verifyObservationRecomputed(songId,versionId,input.job_id,receipt.observation_material!),()=>native.verifyObservationRecomputedAsync(songId,versionId,input.job_id,receipt.observation_material!));
          if (!nativeV2Uncertainty(checked).length) add(checked.receipt.observation_material!);
          continue;
        }
        const verified = yield* audioProofStep(asyncMode,()=>native.verifyObservation(songId,versionId,input.job_id,receipt.observation_material!),()=>native.verifyObservationAsync(songId,versionId,input.job_id,receipt.observation_material!));
        if (verified.status === "observed" && nativeReviewCoverageIsFull(verified) && verified.observation?.coverage_complete && verified.observation.audio_supported && !verified.observation.uncertain && !verified.observation.uncertainty_reasons.length) add(verified.observation_material!);
      }
    }
    // Caller omission cannot hide a newly admitted cloud observation.
    const cloud=new CloudR2T2ObservationService(this.runtime);
    for (const receipt of yield* audioProofStep(asyncMode,()=>cloud.list(songId,versionId),()=>cloud.listAsync(songId,versionId))) {
      if (receipt.job_id === input.job_id && receipt.audio.material_id === audio.material_id) add(receipt.observation_material);
    }
    const effectiveRefs = [...refs.values()].sort((a, b) => a.material_id < b.material_id ? -1 : a.material_id > b.material_id ? 1 : 0);
    const context: ObserveContext = { songId, versionId, jobId: input.job_id, frozen, audio, audioBytes: audioContent.bytes.length, restoration, v2, v3, maxLineCer: input.acceptance?.max_line_cer ?? null, cloud };
    for (const evidence of effectiveRefs) observations.push((yield* this.observeSteps(context, evidence, asyncMode)).observation);
    const mismatch = observations.some(observation => observation.normalized_observed && observation.edit_distance > 0);
    const verified = observations.some(observation => observation.provenance === "runtime_receipt" && observation.exact && !observation.uncertain && !observation.historical_import);
    const uncertain = !observations.length || observations.some(observation => observation.uncertain);
    const verdict = mismatch ? "failed" : verified && !uncertain ? "pass" : "inconclusive";
    // Explicit perceptual acceptance is a separate frozen rule; the strict v1 rule is never relabeled.
    const rule = input.acceptance ? (v3 ? { rule_version: LYRICS_INTELLIGIBILITY_RULE_V3, ...lyricsIntelligibilityV3(observations, input.acceptance, lyricsPinyinFreeze(frozen.lyrics)) }
      : v2 ? { rule_version: LYRICS_INTELLIGIBILITY_RULE_V2, ...lyricsIntelligibilityV2(observations, input.acceptance) } : { rule_version: LYRICS_INTELLIGIBILITY_RULE_V1, ...lyricsIntelligibility(observations, input.acceptance) }) :
      { rule_version: "lyrics-fidelity-v1", verdict, reasons: [...(mismatch ? ["meaningful_character_difference"] : []), ...(!verified ? ["no_certain_runtime_observation"] : []), ...(uncertain ? ["observation_uncertain_or_missing"] : [])] };
    return LyricsFidelityReport.parse({ schema_version: 1, song_id: songId, version_id: versionId, version_sha256: frozen.content_sha256,
      ...(restoration ? { restoration_context: { import_id: restoration.import_id, package_sha256: restoration.package_sha256, validator_sha256: songRestorePolicySha() } } : {}),
      lyrics_sha256: snapshotHash(frozen.lyrics), job_id: input.job_id, node_run_id: owned.node_run_id, audio, ...rule, observations });
  }
  /**
   * Dual-model rule lyrics-intelligibility-v3-dual-v1 (user rule 2026-10-18). Rule v3 is computed per model on that model's ONE observation exactly as a v3 report would
   * (unchanged scoring and ceilings, "[听不清]" counted), turned into items and aligned:
   * - initial (the blind whole-song observation of each model): a COMMON major -> failed at once (the one-sided items are listed as disputed `not_rechecked`, for
   *   information only, and never rechecked); else non-common items -> pending_recheck, naming the keys a windowed blind re-transcription by BOTH models must settle
   *   (never a final verdict); else the common items decide (minor only needs_human, all ok pass).
   * - final (both models' consensus_recheck windowed re-transcriptions naming the pending report): only the non-common keys are re-scored and resolved by consensus;
   *   common items stay as they were. Any final major -> failed; any disputed (未达成共识) or final minor -> needs_human; else pass.
   * A side whose v3 is inconclusive (technical: identity, completeness, coverage) makes the stage inconclusive (retried as a new observation pair, never rescored) -
   * except that a common major of the pending report is final whatever happened to the recheck (failed, never a technical retry).
   */
  private *dualSteps(songId: string, versionId: string, raw: CreateLyricsFidelityReport, asyncMode: boolean): Generator<Promise<unknown>, LyricsFidelityReport, unknown> {
    const input = CreateLyricsFidelityReport.parse(raw), dual = input.dual!, frozen = version(this.runtime, songId, versionId);
    if (input.evidence_refs.length) fail("双模型歌词报告不接受evidence_refs；两侧观察只由dual.gemini与dual.qwen指定");
    if (!input.acceptance) fail("双模型歌词报告需要perceptual_intelligibility验收（v3冻结上限）");
    const acceptance: Acceptance = { mode: "perceptual_intelligibility", max_cer: input.acceptance.max_cer, max_line_cer: input.acceptance.max_line_cer };
    if (importedHistory(this.runtime, "song_versions", versionId)) fail("历史恢复版本不走双模型歌词规则；需当前环境重新观察");
    if (!frozen.lyrics) fail("歌曲版本没有冻结歌词文档");
    frozen.lyrics.source_refs.forEach(ref => read(this.runtime, frozen.project_id, ref));
    if (dual.gemini.material_id === dual.qwen.material_id) fail("双模型歌词报告的两侧不能是同一份观察");
    const { owned, source } = yield* audioProofStep(asyncMode, () => resolveFrozenSongAudioProof(this.runtime, songId, versionId, input.job_id), () => resolveFrozenSongAudioProofAsync(this.runtime, songId, versionId, input.job_id));
    const audioRole = source?.kind === "derived_master_listening_copy" ? "master" : "audio", audioMaterial = owned.artifacts.find(item => item.role === audioRole)?.material;
    if (owned.plan_only || !audioMaterial) fail("计划产物没有可试听音频，不得作为歌词成品检查");
    const audio = { material_id: audioMaterial.material_id, sha256: audioMaterial.sha256 };
    if (!frozen.assets.some(asset => asset.role === audioRole && asset.material_id === audio.material_id && asset.sha256 === audio.sha256)) fail("歌词检查Job音频不属于冻结版本");
    const audioContent = read(this.runtime, frozen.project_id, audio), pinyin = lyricsPinyinFreeze(frozen.lyrics);
    // Final stage: the pending initial report must be stored for this version and must still re-derive byte-identically from its own evidence.
    let pending: LyricsFidelityReport | null = null;
    if (dual.stage === "final") {
      const stored = this.list(songId, versionId).find(item => item.report_material.material_id === dual.pending_report.material_id && item.report_material.sha256 === dual.pending_report.sha256);
      if (!stored) fail("终审引用的待复核双模型歌词报告不在本版本");
      pending = stored.report;
      if (pending.rule_version !== LYRICS_INTELLIGIBILITY_V3_DUAL || pending.verdict !== "pending_recheck" || pending.dual?.stage !== "initial" || !pending.dual.recheck_required) fail("终审只能引用待复核（pending_recheck）的双模型初审报告");
      if (pending.job_id !== input.job_id || pending.audio.material_id !== audio.material_id || pending.audio.sha256 !== audio.sha256 || snapshotHash(pending.dual.acceptance) !== snapshotHash(acceptance)) fail("终审与待复核报告不是同一Job、音频与验收上限");
      const again = yield* this.dualSteps(songId, versionId, { job_id: input.job_id, evidence_refs: [], acceptance, dual: { stage: "initial", gemini: pending.dual.sides.gemini.evidence, qwen: pending.dual.sides.qwen.evidence } }, asyncMode);
      if (snapshotHash(again) !== snapshotHash(pending)) fail("待复核双模型报告的证据已变化，必须重新核验");
    }
    // Both sides: v3 observations of verified native receipts, one per model, same version/job/audio; the stage decides which receipts qualify.
    const context: ObserveContext = { songId, versionId, jobId: input.job_id, frozen, audio, audioBytes: audioContent.bytes.length, restoration: null, v2: true, v3: true, maxLineCer: acceptance.max_line_cer, cloud: new CloudR2T2ObservationService(this.runtime) };
    const views = {} as Record<DualSideKey, SideView>, receipts = {} as Record<DualSideKey, NativeAudioReview>;
    for (const side of DUAL_SIDES) {
      const { observation, nativeReceipt } = yield* this.observeSteps(context, dual[side], asyncMode), model = side === "gemini" ? GEMINI_REQUEST_MODEL : QWEN_REQUEST_MODEL;
      if (!nativeReceipt || observation.method !== "runtime_native_audio_observation") fail(`双模型歌词报告的${side}侧不是Runtime原音观察`);
      if (nativeReceipt.requested_model !== model || (side === "qwen") !== (nativeReceipt.provider_route === NATIVE_AUDIO_QWEN_ROUTE)) fail(`双模型歌词报告的${side}侧必须是 ${model} 的观察（不能同一模型两次）`);
      if (nativeReceipt.job_id !== input.job_id || nativeReceipt.audio.material_id !== audio.material_id || nativeReceipt.audio.sha256 !== audio.sha256 || nativeReceipt.version_id !== versionId) fail("双模型歌词报告的两侧不是同一版本、Job与音频");
      const recheckOf = nativeReceipt.windowed?.recheck_for_report;
      if (dual.stage === "initial" ? recheckOf !== undefined : !(recheckOf && recheckOf.material_id === dual.pending_report.material_id && recheckOf.sha256 === dual.pending_report.sha256))
        fail(dual.stage === "initial" ? "初审使用整曲盲听观察（共识复核观察只用于终审）" : "终审两侧必须是引用该待复核报告的窗口化共识复核观察");
      views[side] = { observation, scored: lyricsIntelligibilityV3([observation], acceptance, pinyin) }; receipts[side] = nativeReceipt;
    }
    const items = { gemini: lyricsDualItems(views.gemini.observation, views.gemini.scored, acceptance), qwen: lyricsDualItems(views.qwen.observation, views.qwen.scored, acceptance) };
    const sides = { gemini: sideBlock("gemini", receipts.gemini, views.gemini, items.gemini), qwen: sideBlock("qwen", receipts.qwen, views.qwen, items.qwen) };
    const technical = DUAL_SIDES.some(side => views[side].scored.verdict === "inconclusive");
    const asLine = (status: LyricsDualLine["status"], tier: "minor" | "major" | null, reason: LyricsDualLine["reason"], decided: Record<DualSideKey, SideView>) => (key: string) =>
      dualLines({ key, status, tier, reason }, frozen, decided);
    let verdict: LyricsFidelityReport["verdict"], reasons: string[], aligned: DualAlignedItem[], recheck: LyricsDualReport["recheck_required"] = null, consensus: LyricsDualReport["consensus"] = null;
    let failing: LyricsDualLine[] = [], disputed: LyricsDualLine[] = [];
    if (dual.stage === "initial") {
      aligned = technical ? [] : alignDual(items.gemini, items.qwen);
      const open = aligned.filter(item => item.class !== "common"), issues = aligned.filter(item => item.class === "common" && (item.gemini.tier === "minor" || item.gemini.tier === "major"));
      failing = issues.flatMap(item => asLine("common", item.gemini.tier as "minor" | "major", null, views)(item.key));
      if (technical) { verdict = "inconclusive"; reasons = ["dual_observation_inconclusive", ...sidePrefixed(views)]; }
      // A COMMON major is final at once (both models heard it independently): failed, never a recheck. The one-sided items are listed (not_rechecked) for information only.
      else if (issues.some(item => item.gemini.tier === "major")) {
        verdict = "failed"; reasons = ["intelligibility_threshold_exceeded", "dual_common_issues", ...(open.length ? ["dual_one_sided_items_not_rechecked"] : [])];
        disputed = open.flatMap(item => asLine("disputed", null, "not_rechecked", views)(item.key));
      }
      else if (open.length) { verdict = "pending_recheck"; reasons = ["dual_items_need_recheck"]; recheck = { keys: open.map(item => item.key), method: "windowed_blind_retranscription", trigger: "consensus_recheck" }; }
      else if (issues.length) { verdict = "needs_human"; reasons = ["unclear_markers_counted_as_errors", "unclear_lyrics_need_human_listening", "dual_common_issues"]; }
      else { verdict = "pass"; reasons = []; }
    } else {
      const initial = pending!.dual!, keys = new Set(initial.recheck_required!.keys), initialSides = { gemini: { observation: pending!.observations[0]!, scored: lyricsIntelligibilityV3([pending!.observations[0]!], acceptance, pinyin) }, qwen: { observation: pending!.observations[1]!, scored: lyricsIntelligibilityV3([pending!.observations[1]!], acceptance, pinyin) } };
      aligned = initial.aligned;
      const commonIssues = aligned.filter(item => item.class === "common" && (item.gemini.tier === "minor" || item.gemini.tier === "major"));
      const commonLines = commonIssues.flatMap(item => asLine("common", item.gemini.tier as "minor" | "major", null, initialSides)(item.key));
      // A technically failed recheck never hides a common major: that one is final whatever the recheck says (failed, not a technical retry).
      if (technical && commonIssues.some(item => item.gemini.tier === "major")) { verdict = "failed"; reasons = ["intelligibility_threshold_exceeded", "dual_common_issues", "dual_recheck_inconclusive", ...sidePrefixed(views)]; failing = commonLines; }
      else if (technical) { verdict = "inconclusive"; reasons = ["dual_recheck_inconclusive", ...sidePrefixed(views)]; failing = commonLines; }
      else {
        const resolved: DualResolvedItem[] = resolveDual(aligned, { gemini: items.gemini.filter(item => keys.has(item.key)), qwen: items.qwen.filter(item => keys.has(item.key)) });
        consensus = buildDualConsensusRecord(resolved, []);
        const issue = (item: DualResolvedItem) => (item.status === "common" || item.status === "consensus") && (item.final_tier === "minor" || item.final_tier === "major");
        failing = [...commonLines, ...resolved.filter(item => item.status === "consensus" && issue(item)).flatMap(item => asLine("consensus", item.final_tier as "minor" | "major", null, views)(item.key))];
        disputed = resolved.filter(item => item.status === "disputed").flatMap(item => asLine("disputed", null, item.reason ?? null, views)(item.key));
        const finals = resolved.filter(issue);
        if (finals.some(item => item.final_tier === "major")) { verdict = "failed"; reasons = ["intelligibility_threshold_exceeded", "dual_final_issues"]; }
        else if (disputed.length || finals.length) { verdict = "needs_human"; reasons = [...(finals.length ? ["unclear_markers_counted_as_errors", "unclear_lyrics_need_human_listening"] : []), ...(disputed.length ? ["dual_items_disputed"] : [])]; }
        else { verdict = "pass"; reasons = []; }
      }
    }
    return LyricsFidelityReport.parse({ schema_version: 1, rule_version: LYRICS_INTELLIGIBILITY_V3_DUAL, song_id: songId, version_id: versionId, version_sha256: frozen.content_sha256, lyrics_sha256: snapshotHash(frozen.lyrics),
      job_id: input.job_id, node_run_id: owned.node_run_id, audio, verdict, reasons, observations: [views.gemini.observation, views.qwen.observation],
      dual: { stage: dual.stage, models: { ...DUAL_REVIEW_MODELS }, acceptance, pinyin, sides, aligned, recheck_required: recheck, pending_report: dual.stage === "final" ? dual.pending_report : null, consensus, failing_lines: failing, disputed_lines: disputed } });
  }
  /**
   * Pronunciation rule lyrics-pronunciation-match-v1 (user rule 2026-10-18): the only lyrics check after generation. Each named whole-song blind observation
   * (one per model) is compared with the frozen lyrics over toneless pinyin syllables (v3 alignment: "[听不清]" removed and counted as unheard, structural
   * repeats skipped); match = matched written syllables / written syllables. The highest CERTAIN match decides against min_match (0.90): pass or failed;
   * no certain side -> inconclusive (technical). One usable model is enough. No consensus recheck, no needs_human.
   */
  private *pronunciationSteps(songId: string, versionId: string, raw: CreateLyricsFidelityReport, asyncMode: boolean): Generator<Promise<unknown>, LyricsFidelityReport, unknown> {
    const input = CreateLyricsFidelityReport.parse(raw), named = input.pronunciation!, frozen = version(this.runtime, songId, versionId);
    if (input.evidence_refs.length || input.dual || input.acceptance) fail("读音匹配报告只接受pronunciation指定的观察（不带evidence_refs、dual或acceptance）");
    if (importedHistory(this.runtime, "song_versions", versionId)) fail("历史恢复版本不走读音匹配规则；需当前环境重新观察");
    if (!frozen.lyrics) fail("歌曲版本没有冻结歌词文档");
    frozen.lyrics.source_refs.forEach(ref => read(this.runtime, frozen.project_id, ref));
    if (named.gemini && named.qwen && named.gemini.material_id === named.qwen.material_id) fail("读音匹配报告的两侧不能是同一份观察");
    const { owned, source } = yield* audioProofStep(asyncMode, () => resolveFrozenSongAudioProof(this.runtime, songId, versionId, input.job_id), () => resolveFrozenSongAudioProofAsync(this.runtime, songId, versionId, input.job_id));
    const audioRole = source?.kind === "derived_master_listening_copy" ? "master" : "audio", audioMaterial = owned.artifacts.find(item => item.role === audioRole)?.material;
    if (owned.plan_only || !audioMaterial) fail("计划产物没有可试听音频，不得作为歌词成品检查");
    const audio = { material_id: audioMaterial.material_id, sha256: audioMaterial.sha256 };
    if (!frozen.assets.some(asset => asset.role === audioRole && asset.material_id === audio.material_id && asset.sha256 === audio.sha256)) fail("歌词检查Job音频不属于冻结版本");
    const audioContent = read(this.runtime, frozen.project_id, audio), pinyin = lyricsPronunciationPinyin(frozen.lyrics);
    const context: ObserveContext = { songId, versionId, jobId: input.job_id, frozen, audio, audioBytes: audioContent.bytes.length, restoration: null, v2: true, v3: true, maxLineCer: LYRICS_INTELLIGIBILITY_MAX_LINE_CER, cloud: new CloudR2T2ObservationService(this.runtime), toneless: true };
    const entries: Array<{ side: PronunciationSideKey; review_id: string; observation: Observation }> = [];
    for (const side of PRONUNCIATION_SIDES) {
      const evidence = named[side]; if (!evidence) continue;
      const { observation, nativeReceipt } = yield* this.observeSteps(context, evidence, asyncMode);
      if (side === "local") {
        // The free local engine: a persisted R2T2 CPU transcription of this very audio (persistedAsr re-verifies its receipt, lineage and request digest).
        if (observation.method !== "persisted_r2t2" || !observation.observation_id) fail("读音匹配报告的local侧不是本机R2T2转写");
        entries.push({ side, review_id: observation.observation_id!, observation });
        continue;
      }
      const model = side === "gemini" ? GEMINI_REQUEST_MODEL : QWEN_REQUEST_MODEL;
      if (!nativeReceipt || observation.method !== "runtime_native_audio_observation") fail(`读音匹配报告的${side}侧不是Runtime原音观察`);
      if (nativeReceipt.requested_model !== model || (side === "qwen") !== (nativeReceipt.provider_route === NATIVE_AUDIO_QWEN_ROUTE)) fail(`读音匹配报告的${side}侧必须是 ${model} 的观察`);
      if (nativeReceipt.job_id !== input.job_id || nativeReceipt.audio.material_id !== audio.material_id || nativeReceipt.audio.sha256 !== audio.sha256 || nativeReceipt.version_id !== versionId) fail("读音匹配报告的观察不是同一版本、Job与音频");
      if (nativeReceipt.windowed?.recheck_for_report !== undefined) fail("读音匹配使用整曲盲听观察，不使用共识复核观察");
      entries.push({ side, review_id: nativeReceipt.review_id, observation });
    }
    const { verdict, reasons, pronunciation } = lyricsPronunciationRule(entries, pinyin), observations = entries.map(entry => entry.observation);
    return LyricsFidelityReport.parse({ schema_version: 1, rule_version: LYRICS_PRONUNCIATION_MATCH_V1, song_id: songId, version_id: versionId, version_sha256: frozen.content_sha256, lyrics_sha256: snapshotHash(frozen.lyrics),
      job_id: input.job_id, node_run_id: owned.node_run_id, audio, verdict, reasons, observations, pronunciation });
  }
  /** One observation entry of a report from one evidence ref (persisted R2T2, cloud composite, Runtime native receipt or imported native report), with the rule
   *  generation's marker / syllable semantics. Shared by the single-rule reports and both sides of the dual rule; `nativeReceipt` = the verified native receipt. */
  private *observeSteps(ctx: ObserveContext, evidence: SongMaterialIdentity, asyncMode: boolean): Generator<Promise<unknown>, { observation: Observation; nativeReceipt: NativeAudioReview | null }, unknown> {
    const { songId, versionId, frozen, audio, restoration, v2, v3, cloud } = ctx, input = { job_id: ctx.jobId, acceptance: ctx.maxLineCer === null ? undefined : { max_line_cer: ctx.maxLineCer } };
    let nativeReceipt: NativeAudioReview | null = null;
    const source = read(this.runtime, frozen.project_id, evidence); if (source.mime !== "application/json") fail("歌词观察需要实际JSON识别报告");
    const data = JSON.parse(source.bytes.toString("utf8")), uncertainty: string[] = [];
    let nativeV2: { recomputed_reasons: string[]; identity_reverified: boolean } | null = null;
    let text: string, method: "persisted_r2t2" | "runtime_cloud_r2t2_composite" | "runtime_native_audio_observation" | "imported_native_audio", observationId: string | null = null;
    if (data.model === "Confucius4-R2T2-GGUF-Q8") {
      method = "persisted_r2t2";
      const verified = persistedAsr(this.runtime, frozen, audio, evidence); observationId = verified.observationId;
      text = verified.receipt.result.text;
      uncertainty.push(...asrUncertainty(verified.receipt.result, verified.options, frozen));
    } else if (data.method === "runtime_cloud_r2t2_composite_v1") {
      method = "runtime_cloud_r2t2_composite";
      const receipt = yield* audioProofStep(asyncMode,()=>cloud.verifyObservation(songId,versionId,input.job_id,evidence),()=>cloud.verifyObservationAsync(songId,versionId,input.job_id,evidence));
      observationId = receipt.observation_id; text = receipt.text; uncertainty.push(...receipt.uncertainty_reasons);
    } else if (data.method === "runtime_native_audio_observation_v1" || data.method === NATIVE_AUDIO_WINDOWED_METHOD) {
      method = "runtime_native_audio_observation";
      const native=new NativeAudioReviewService(this.runtime);
      if (v2) {
        // Identity and the remaining reasons are RE-VERIFIED from the stored provider response bytes against the current exact table;
        // the stored receipt (status/reasons) is read, never rewritten. Only an unclear-lyrics marker may remain.
        const checked=yield* audioProofStep(asyncMode,()=>native.verifyObservationRecomputed(songId,versionId,input.job_id,evidence),()=>native.verifyObservationRecomputedAsync(songId,versionId,input.job_id,evidence));
        observationId = checked.receipt.review_id; nativeReceipt = checked.receipt;
        if (!checked.receipt.observation) return fail("原音复核缺少实际观察");
        text = checked.receipt.observation.heard_lyrics;
        uncertainty.push(...nativeV2Uncertainty(checked));
        nativeV2 = { recomputed_reasons: [...checked.recomputed!.uncertainty_reasons], identity_reverified: Boolean(checked.receipt.returned_model && checked.receipt.response_id) && !checked.recomputed!.uncertainty_reasons.some(reason => reason === "returned_model_identity_unverified" || reason === "provider_identity_missing") };
      } else {
      const receipt=yield* audioProofStep(asyncMode,()=>native.verifyObservation(songId,versionId,input.job_id,evidence),()=>native.verifyObservationAsync(songId,versionId,input.job_id,evidence));
      observationId = receipt.review_id; nativeReceipt = receipt;
      if (!receipt.observation) return fail("原音复核缺少实际观察");
      text = receipt.observation.heard_lyrics;
      if (receipt.status !== "observed") uncertainty.push("native_observation_needs_review");
      if (!nativeReviewCoverageIsFull(receipt) || !receipt.observation.coverage_complete) uncertainty.push("native_coverage_incomplete");
      if (!receipt.observation.audio_supported) uncertainty.push("native_audio_not_supported");
      if (receipt.observation.uncertain) uncertainty.push("native_observation_uncertain");
      uncertainty.push(...receipt.observation.uncertainty_reasons);
      if (!receipt.returned_model || !receipt.response_id) uncertainty.push("native_provider_identity_unverified");
      }
    } else if (data.method === "native_gemini_inline_audio_blind_review") {
      method = "imported_native_audio";
      if (data.source_sha256 !== audio.sha256 || data.source_bytes !== ctx.audioBytes || data.native_audio_request?.inline_bytes_sha256 !== audio.sha256 ||
        typeof data.request_id !== "string" || !data.request_id || typeof data.review?.heard_lyrics !== "string" || !Array.isArray(data.provider_response?.candidates)) fail("外部音频报告未绑定准确音频或原响应");
      const rawText = data.provider_response.candidates.flatMap((candidate: { content?: { parts?: { text?: string; thought?: boolean }[] } }) => candidate.content?.parts?.filter(part => !part.thought).map(part => part.text ?? "") ?? []).join("\n").trim().replace(/^```(?:json)?\s*|\s*```$/gu, "");
      let parsed; try { parsed = JSON.parse(rawText); } catch { return fail("外部试听报告原响应不是可核对的JSON"); }
      if (parsed.heard_lyrics !== data.review.heard_lyrics) fail("外部试听观察与保存的原响应不一致");
      text = data.review.heard_lyrics; uncertainty.push("unattested_external_native_audio");
    } else return fail("歌词观察不是持久R2T2或可核对的原生音频报告");
    // v2: marker tokens are removed BEFORE the diff, so the unheard expected characters are deletions that count in CER (a marker no longer makes the observation uncertain).
    const stripped = v2 ? stripUnclearMarkers(text, uncertaintyMarkers) : null;
    // v2: a heard text made ONLY of markers is not "no lyrics": every expected character is an unheard deletion (hard failure over the ceiling). no_observed_lyrics stays for text with neither lyrics nor markers.
    if (!normalizeLyricsText(stripped ? stripped.text : text) && !(stripped && stripped.boundaries.length)) uncertainty.push("no_observed_lyrics");
    if (!v2 && uncertaintyMarkers.test(text)) uncertainty.push("unclear_lyrics_marker");
    const { unclear_lines, ...diff } = stripped ? compareLyricsDetailed(frozen.lyrics!, stripped.text, stripped.boundaries) : { ...compareLyrics(frozen.lyrics!, text), unclear_lines: undefined };
    // v3: the decisive syllable diff of the same heard text (markers removed and located the v2 way, structural repeats within the line ceiling skipped).
    const heard = v3 ? compareLyricsSyllables(frozen.lyrics!, text, uncertaintyMarkers, input.acceptance!.max_line_cer, ctx.toneless === true) : null;
    if (!diff.lines.length) uncertainty.push("no_expected_lyrics");
    const reasons = v2 ? [...new Set(uncertainty)] : uncertainty;
    return { nativeReceipt, observation: { evidence, method, provenance: method === "imported_native_audio" ? "unattested_external" : "runtime_receipt", observation_id: observationId,
      ...(restoration ? { historical_import: Boolean(observationId && (importedHistory(this.runtime, method === "persisted_r2t2" ? "asr_transcriptions" : "native_audio_reviews", observationId))) } : {}),
      uncertain: reasons.length > 0, uncertainty_reasons: reasons, ...diff, ...(heard ? { unclear_lines: heard.unclear_lines, ...(nativeV2 ?? {}), syllables: heard.comparison } : v2 ? { unclear_lines, ...(nativeV2 ?? {}) } : {}) } };
  }
  async createAsync(songId:string,versionId:string,raw:CreateLyricsFidelityReport){return this.persist(songId,versionId,await this.evaluateAsync(songId,versionId,raw));}
  create(songId: string, versionId: string, raw: CreateLyricsFidelityReport): LyricsFidelityResult {
    return this.persist(songId,versionId,this.evaluate(songId,versionId,raw));
  }
  persist(songId: string,versionId: string,report: LyricsFidelityReport): LyricsFidelityResult {
    const contentHash = snapshotHash(report), frozen = version(this.runtime, songId, versionId), store = this.runtime.getStore();
    if (this.runtime.getProject(frozen.project_id).status !== "active") fail("歌曲项目已停用");
    const old = this.list(songId, versionId).find(item => snapshotHash(item.report) === contentHash); if (old) return old;
    const bytes = Buffer.from(JSON.stringify(report)), staged = this.runtime.stageMaterial({ project_id: frozen.project_id, type_id: "structured-data", mime_type: "application/json", retention_class: "project", bytes_base64: bytes.toString("base64"), metadata_json: { lyrics_fidelity_rule_version: report.rule_version, song_id: songId, version_id: versionId, audio_material_id: report.audio.material_id, job_id: report.job_id } });
    return store.transaction(() => {
      const material = this.runtime.commitStagedMaterial(staged), ref = { material_id: material.material_id, sha256: material.sha256 }, refs = [report.audio, ...report.observations.map(observation => observation.evidence), ...(report.adjudication ? [report.adjudication.prior_failed_report,report.adjudication.observation_material] : []), ...(report.dual?.pending_report ? [report.dual.pending_report] : [])];
      const run = `lyricsrules_${randomUUID()}`;
      store.insertLineage({ lineage_id: `lin_${randomUUID()}`, material_id: ref.material_id, derived_from: JSON.stringify(refs.map(ref => ref.material_id)), produced_by: run, input_bindings: JSON.stringify({ audio: report.audio.material_id, ...Object.fromEntries(report.observations.map((observation, index) => [`evidence_${index}`, observation.evidence.material_id])), ...(report.dual?.pending_report ? { pending_report: report.dual.pending_report.material_id } : {}) }) });
      const song = store.db.prepare("SELECT revision FROM songs WHERE song_id=?").get(songId) as { revision: number };
      store.db.prepare("INSERT INTO song_events VALUES(?,?,?,?,?,?,?)").run(`songev_${randomUUID()}`, songId, song.revision, "lyrics_fidelity_checked", versionId, JSON.stringify({ report_material: ref, content_hash: contentHash, rule_run_id: run, verdict: report.verdict }), new Date().toISOString());
      return LyricsFidelityResult.parse({ report_material: ref, report });
    });
  }
  list(songId: string, versionId: string): LyricsFidelityResult[] {
    const frozen = version(this.runtime, songId, versionId);
    const payload = JSON.parse(String(this.runtime.getStore().db.prepare('SELECT payload_json FROM song_versions WHERE version_id=?').get(versionId)!.payload_json));
    return this.runtime.getStore().db.prepare("SELECT detail_json FROM song_events WHERE song_id=? AND version_id=? AND kind='lyrics_fidelity_checked' ORDER BY rowid").all(songId, versionId).map(row => {
      const details = JSON.parse(String(row.detail_json)), content = read(this.runtime, frozen.project_id, details.report_material), report = LyricsFidelityReport.parse(JSON.parse(content.bytes.toString("utf8")));
      const lineage = this.runtime.getStore().getLineage(details.report_material.material_id);
      const matches = songAudioSnapshotMatches(payload, report.version_sha256, cover => {
        const content = read(this.runtime, frozen.project_id, cover);
        if (content.material.type_id !== 'image' || !content.mime.startsWith('image/')) fail('历史封面不是图像素材');
      });
      if (snapshotHash(report) !== details.content_hash || report.song_id !== songId || report.version_id !== versionId || !matches ||
        report.lyrics_sha256 !== snapshotHash(frozen.lyrics) || !lineage || lineage.produced_by !== details.rule_run_id || JSON.parse(lineage.input_bindings).audio !== report.audio.material_id) fail("规则报告与原执行证书不一致");
      return LyricsFidelityResult.parse({ report_material: details.report_material, report });
    });
  }
  async listAsync(songId:string,versionId:string){
    const reports=this.list(songId,versionId);
    for(const {report} of reports){
      // A derived master re-verifies its whole chain; reports of the deleted routes' versions are stored history and are not re-verified (2026-11-07).
      if(isDerivedMasterJob(this.runtime,report.job_id)){
        const proof=await resolveFrozenSongAudioProofAsync(this.runtime,songId,versionId,report.job_id);
        if(snapshotHash(proof.audio)!==snapshotHash(report.audio))fail('歌词报告不是同一强原音');
      }
    }
    return reports;
  }
  /** `human_accepted`: the caller already verified a latest-approve page acceptance by the user (kind human); only then may a v2 `needs_human` report stand in for `pass`. */
  assertPassed(songId:string,versionId:string,candidate:SongMaterialIdentity,reportRef:SongMaterialIdentity,options:{human_accepted?:boolean}={}):void {runAudioProofSync(this.passedSteps(songId,versionId,candidate,reportRef,false,options.human_accepted===true));}
  assertPassedAsync(songId:string,versionId:string,candidate:SongMaterialIdentity,reportRef:SongMaterialIdentity,options:{human_accepted?:boolean}={}){return runAudioProofAsync(this.passedSteps(songId,versionId,candidate,reportRef,true,options.human_accepted===true));}
  private *passedSteps(songId:string,versionId:string,candidate:SongMaterialIdentity,reportRef:SongMaterialIdentity,asyncMode:boolean,humanAccepted:boolean):Generator<Promise<unknown>,void,unknown> {
    const stored = this.list(songId, versionId).find(item => item.report_material.material_id === reportRef.material_id && item.report_material.sha256 === reportRef.sha256);
    if (!stored || stored.report.audio.material_id !== candidate.material_id || stored.report.audio.sha256 !== candidate.sha256 || !(stored.report.verdict === "pass" || (humanAccepted && stored.report.verdict === "needs_human"))) fail("歌词规则报告未通过（待人工判断的报告只能由用户本人在歌曲流水线页面试听认可后定稿）或不属于本次定稿音频");
    if(stored.report.schema_version===2){new LyricsArbitrationService(this.runtime).assertPassed(songId,versionId,stored);return;}
    const history = importedHistory(this.runtime, "song_versions", versionId);
    if (history && (stored.report.restoration_context?.import_id !== history.import_id || stored.report.restoration_context.package_sha256 !== history.package_sha256 || stored.report.restoration_context.validator_sha256 !== songRestorePolicySha())) fail("历史sealed报告不是当前环境再验凭证");
    if(stored.report.rule_version===LYRICS_PRONUNCIATION_MATCH_V1){
      const named=Object.fromEntries(stored.report.pronunciation!.sides.map(side=>[side.model===DUAL_REVIEW_MODELS.gemini?"gemini":side.model===LOCAL_PRONUNCIATION_MODEL?"local":"qwen",side.evidence])),input={job_id:stored.report.job_id,evidence_refs:[],pronunciation:named};
      const actual=yield* audioProofStep(asyncMode,()=>this.evaluate(songId,versionId,input),()=>this.evaluateAsync(songId,versionId,input));
      if(actual.verdict!==stored.report.verdict||snapshotHash(actual)!==snapshotHash(stored.report))fail("读音匹配歌词规则证据已变化，必须重新核验");
      if(asyncMode){const current=this.list(songId,versionId).find(item=>item.report_material.material_id===reportRef.material_id&&item.report_material.sha256===reportRef.sha256);if(!current||snapshotHash(current)!==snapshotHash(stored))fail('异步重验期间sealed歌词报告已变化');}
      return;
    }
    if(stored.report.rule_version===LYRICS_INTELLIGIBILITY_V3_DUAL){
      // A final dual report (pass, or needs_human with the user's page acceptance) is re-derived from its own two observations (and, final stage, its pending report).
      const dual=stored.report.dual!,input={job_id:stored.report.job_id,evidence_refs:[],acceptance:dual.acceptance,dual:dual.stage==='initial'?{stage:'initial' as const,gemini:dual.sides.gemini.evidence,qwen:dual.sides.qwen.evidence}:{stage:'final' as const,pending_report:dual.pending_report!,gemini:dual.sides.gemini.evidence,qwen:dual.sides.qwen.evidence}};
      const actual=yield* audioProofStep(asyncMode,()=>this.evaluate(songId,versionId,input),()=>this.evaluateAsync(songId,versionId,input));
      if(actual.verdict!==stored.report.verdict||snapshotHash(actual)!==snapshotHash(stored.report))fail("双模型歌词规则证据已变化，必须重新核验");
      if(asyncMode){const current=this.list(songId,versionId).find(item=>item.report_material.material_id===reportRef.material_id&&item.report_material.sha256===reportRef.sha256);if(!current||snapshotHash(current)!==snapshotHash(stored))fail('异步重验期间sealed歌词报告已变化');}
      return;
    }
    // A stored report is re-evaluated under the rule generation it was written with (v1/v2 reports keep verifying exactly as before).
    const rule:IntelligibilityRuleVersion=stored.report.rule_version===LYRICS_INTELLIGIBILITY_RULE_V1?LYRICS_INTELLIGIBILITY_RULE_V1:stored.report.rule_version===LYRICS_INTELLIGIBILITY_RULE_V2?LYRICS_INTELLIGIBILITY_RULE_V2:LYRICS_INTELLIGIBILITY_RULE_V3;
    const input={job_id:stored.report.job_id,evidence_refs:stored.report.observations.map(observation=>observation.evidence),...(stored.report.intelligibility?{acceptance:stored.report.intelligibility.acceptance}:{})},actual=yield* audioProofStep(asyncMode,()=>this.evaluate(songId,versionId,input,rule),()=>this.evaluateAsync(songId,versionId,input,rule));
    if (actual.verdict !== stored.report.verdict || snapshotHash(actual) !== snapshotHash(stored.report)) fail("歌词规则证据已变化，必须重新核验");
    if(asyncMode){const current=this.list(songId,versionId).find(item=>item.report_material.material_id===reportRef.material_id&&item.report_material.sha256===reportRef.sha256);if(!current||snapshotHash(current)!==snapshotHash(stored))fail('异步重验期间sealed歌词报告已变化');}
  }
}

/** What finalization established. `strict` = commercial or master rules (spec W0 R1/R3) applied. */
export type MusicFinalizationEvidence = { strict: boolean; derived: DerivedMasterProof | null; source_kind: string | null; job_id: string | null };
/** R1: `human_accepted` is true only when the finalization is kind 'human' with a human_acceptance_id that already passed the latest-approve check
 *  (SongService.humanAcceptance). A v2 `needs_human` lyrics report is accepted ONLY then; agent / no-acceptance finalizations still require `pass`. */
export type MusicFinalizationOptions = { human_accepted?: boolean };
export function assertMusicLyricsFinalization(runtime:RuntimeService,frozen:SongVersion,candidate:SongMaterialIdentity,report?:SongMaterialIdentity,audioRole:'audio'|'master'='audio',options:MusicFinalizationOptions={}):MusicFinalizationEvidence{return runAudioProofSync(musicFinalizationSteps(runtime,frozen,candidate,report,false,audioRole,options.human_accepted===true));}
export function assertMusicLyricsFinalizationAsync(runtime:RuntimeService,frozen:SongVersion,candidate:SongMaterialIdentity,report?:SongMaterialIdentity,audioRole:'audio'|'master'='audio',options:MusicFinalizationOptions={}){return runAudioProofAsync(musicFinalizationSteps(runtime,frozen,candidate,report,true,audioRole,options.human_accepted===true));}
function *musicFinalizationSteps(runtime:RuntimeService,frozen:SongVersion,candidate:SongMaterialIdentity,report:SongMaterialIdentity|undefined,asyncMode:boolean,audioRole:'audio'|'master',humanAccepted:boolean):Generator<Promise<unknown>,MusicFinalizationEvidence,unknown>{
  const commercial=frozen.usage.purpose==='commercial';
  if(commercial||audioRole==='master'){
    // R1/R3: no unknown-source skip. A master needs the section 3.2 derived chain proof; commercial audio needs the existing
    // native strong-source proof (its own collectors; async-only sources are refused on the sync path).
    let requestLyrics:LyricsDocument|null,derived:DerivedMasterProof|null=null,kind:string,jobId:string;
    if(audioRole==='master'){
      derived=yield* audioProofStep(asyncMode,()=>fail('派生母带定稿必须使用异步完整重验入口（父原生强来源证明、派生链与母带响度重测）'),()=>resolveDerivedMasterProof(runtime,frozen,candidate));
      requestLyrics=derived.request_lyrics;kind='derived_master';jobId=derived.mix_master.job_id;
    }else{
      const strong=yield* audioProofStep(asyncMode,()=>resolveVersionStrongSource(runtime,frozen),()=>resolveVersionStrongSourceAsync(runtime,frozen));
      if(strong.audio.material_id!==candidate.material_id||strong.audio.sha256!==candidate.sha256)fail('商用定稿候选不是冻结版本的强原音');
      requestLyrics=strong.request_lyrics;kind=strong.source.kind;jobId=strong.job_id;
    }
    // Lyrics come from the strong source's frozen original request, never from the caller-editable version field.
    if(commercial&&!requestLyrics)fail('商用定稿的强来源证明没有冻结原始请求歌词，不能采信版本歌词');
    if(requestLyrics&&(!frozen.lyrics||snapshotHash(frozen.lyrics)!==snapshotHash(requestLyrics)))fail('定稿版本歌词与强来源冻结原始请求不一致');
    // Model observations are optional; they cannot replace the verified human decision or strong source proof.
    if(!report){if(!humanAccepted)fail('未提供可选歌词模型报告时，定稿必须引用真实用户确认');return{strict:true,derived,source_kind:kind,job_id:jobId};}
    const service=new LyricsFidelityService(runtime);
    yield* audioProofStep(asyncMode,()=>service.assertPassed(frozen.song_id,frozen.version_id,candidate,report,{human_accepted:humanAccepted}),()=>service.assertPassedAsync(frozen.song_id,frozen.version_id,candidate,report,{human_accepted:humanAccepted}));
    return{strict:true,derived,source_kind:kind,job_id:jobId};
  }
  // Versions of the deleted music routes (Music 3, T8, normal YuE2, MuLaCover) are never finalized again (2026-11-07).
  if(frozen.assets.some(asset=>isRetiredMusicMaterial(runtime.getMaterialV2(asset.material_id).metadata_json)))rejectRetiredMusicVersion();
  let requiresReport=false;
  for(const asset of frozen.assets.filter(asset=>asset.role==='audio')){
    const material=runtime.getMaterialV2(asset.material_id),rows=runtime.getStore().db.prepare('SELECT produced_by FROM material_lineages WHERE material_id=?').all(asset.material_id);
    const providers=rows.map(row=>typeof row.produced_by==='string'?runtime.getStore().db.prepare('SELECT provider,receipt_json FROM graph_provider_tasks WHERE node_run_id=?').get(row.produced_by):undefined);
    if(providers.some(row=>row&&isRetiredMusicReceipt(row.provider,json(String(row.receipt_json)))))rejectRetiredMusicVersion();
    const native=providers.some(row=>row&&NATIVE_COMFY_PROMPT_SHA256S.includes((json(String(row.receipt_json)) as {provider_prompt_sha256?:string})?.provider_prompt_sha256 as never)),marked=NATIVE_COMFY_CLOUD_IDS.includes(String(material.metadata_json.runninghub_workflow_id));
    if(!native&&!marked)continue;
    if(rows.length!==1||!native)fail('音乐定稿缺少原Task强来源与唯一lineage');
    const run=String(rows[0]!.produced_by),jobs=runtime.getStore().db.prepare('SELECT job_id,run_ids_json FROM graph_jobs WHERE project_id=?').all(frozen.project_id).filter(row=>{const ids=json(String(row.run_ids_json));return Array.isArray(ids)&&ids.length===1&&ids[0]===run;});
    if(jobs.length!==1)fail('音乐定稿缺少唯一原Job');
    const jobId=String(jobs[0]!.job_id),proof=yield* audioProofStep(asyncMode,()=>resolveFrozenSongAudioProof(runtime,frozen.song_id,frozen.version_id,jobId),()=>resolveFrozenSongAudioProofAsync(runtime,frozen.song_id,frozen.version_id,jobId));
    if(proof.source?.kind!=='comfy_native_yue2_cloud_generate'||proof.audio.material_id!==candidate.material_id||proof.audio.sha256!==candidate.sha256)fail('音乐定稿候选不是冻结版本的强原音');
    requiresReport=true;
  }
  const evidence:MusicFinalizationEvidence={strict:false,derived:null,source_kind:null,job_id:null};
  if(!requiresReport)return evidence;
  if (!report) { if (!humanAccepted) fail('未提供可选歌词模型报告时，定稿必须引用真实用户确认'); return evidence; }
  const service=new LyricsFidelityService(runtime);
  yield* audioProofStep(asyncMode,()=>service.assertPassed(frozen.song_id,frozen.version_id,candidate,report,{human_accepted:humanAccepted}),()=>service.assertPassedAsync(frozen.song_id,frozen.version_id,candidate,report,{human_accepted:humanAccepted}));
  return evidence;
}

/** Production final review cannot approve a vocal music output with reviewer prose alone. */
export function assertPlanMusicLyrics(runtime: RuntimeService, jobs: { job_id: string; audio: SongMaterialIdentity }[], evidence: SongMaterialIdentity[]): void {
  for (const job of jobs) {
    const matches = runtime.getStore().db.prepare("SELECT song_id,version_id,detail_json FROM song_events WHERE kind='lyrics_fidelity_checked'").all() as { song_id: string; version_id: string; detail_json: string }[];
    for (const event of matches) {
      const ref = JSON.parse(event.detail_json).report_material;
      if (!evidence.some(item => item.material_id === ref.material_id && item.sha256 === ref.sha256)) continue;
      const report = new LyricsFidelityService(runtime).list(event.song_id, event.version_id).find(item => item.report_material.material_id === ref.material_id)!.report;
      if (report.job_id !== job.job_id || report.audio.material_id !== job.audio.material_id || report.audio.sha256 !== job.audio.sha256) continue;
      new LyricsFidelityService(runtime).assertPassed(event.song_id, event.version_id, job.audio, ref); break;
    }
    // The plan already binds and verifies actual candidate outputs; only explicitly cited optional reports add their own original rule.
  }
}
