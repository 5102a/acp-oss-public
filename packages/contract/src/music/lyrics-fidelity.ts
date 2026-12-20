import { z } from "zod";
import { SongMaterialIdentity } from "./song.ts";
import { DualAlignedItem, DualConsensusRecord, DualReviewItem, DUAL_DISPUTE_REASONS, DUAL_REVIEW_MODELS } from "../schemas/dual-model-consensus.ts";
const id = z.string().min(1).max(160), sha = z.string().regex(/^[a-f0-9]{64}$/);
/** Perceptual intelligibility ceilings; callers may tighten but never loosen them. */
export const LYRICS_INTELLIGIBILITY_MAX_CER = 0.05, LYRICS_INTELLIGIBILITY_MAX_LINE_CER = 0.34;
export const LyricsIntelligibilityAcceptance = z.object({ mode: z.literal("perceptual_intelligibility"), max_cer: z.number().min(0).max(LYRICS_INTELLIGIBILITY_MAX_CER).default(LYRICS_INTELLIGIBILITY_MAX_CER), max_line_cer: z.number().min(0).max(LYRICS_INTELLIGIBILITY_MAX_LINE_CER).default(LYRICS_INTELLIGIBILITY_MAX_LINE_CER) }).strict();
/** Dual-model lyrics rule: `initial` scores the blind whole-song observation of each model (one reviewer-primary, one reviewer-secondary
 *  receipt of the same version and audio); `final` re-scores the non-common items of that pending report on both models' windowed blind re-transcriptions
 *  (consensus_recheck receipts that name the pending report). With `dual`, `evidence_refs` stays empty and the perceptual `acceptance` is required (checked by the service). */
export const CreateLyricsDualStage = z.discriminatedUnion("stage", [
  z.object({ stage: z.literal("initial"), gemini: SongMaterialIdentity, qwen: SongMaterialIdentity }).strict(),
  z.object({ stage: z.literal("final"), pending_report: SongMaterialIdentity, gemini: SongMaterialIdentity, qwen: SongMaterialIdentity }).strict(),
]);
export type CreateLyricsDualStage = z.infer<typeof CreateLyricsDualStage>;
/** Pronunciation rule (user 2026-10-18): after generation the ONLY lyrics check is whether the sung lyrics match the written ones by pronunciation.
 *  Each named whole-song blind observation (reviewer-primary and/or reviewer-secondary) is compared over TONELESS pinyin syllables (homophones and
 *  tone differences count as correct, structural repeats excluded); match = matched written syllables / written syllables. The higher certain match
 *  decides and one usable model is enough: >= min_match pass, else failed; no certain side inconclusive. No recheck, no needs_human. */
export const LYRICS_PRONUNCIATION_MATCH_V1 = "lyrics-pronunciation-match-v1";
export const LYRICS_PRONUNCIATION_MIN_MATCH = 0.9;
/** The local engine's name in a pronunciation report: the free CPU speech recognition of the platform (R2T2 Confucius4 Q8), no model call. */
export const LOCAL_PRONUNCIATION_MODEL = "Confucius4-R2T2-GGUF-Q8" as const;
export const PRONUNCIATION_SIDE_MODELS = [DUAL_REVIEW_MODELS.gemini, DUAL_REVIEW_MODELS.qwen, LOCAL_PRONUNCIATION_MODEL] as const;
/** `local` = the persisted local R2T2 CPU transcription (an asr_transcriptions transcript of the version's audio, see SongPronunciationCheck). */
export const CreateLyricsPronunciation = z.object({ gemini: SongMaterialIdentity.optional(), qwen: SongMaterialIdentity.optional(), local: SongMaterialIdentity.optional() }).strict()
  .refine(value => Boolean(value.gemini || value.qwen || value.local), { message: "pronunciation needs at least one observation (gemini, qwen or local)" });
export const CreateLyricsFidelityReport = z.object({ job_id: id, evidence_refs: z.array(SongMaterialIdentity).max(32).default([]), acceptance: LyricsIntelligibilityAcceptance.optional(), dual: CreateLyricsDualStage.optional(),
  pronunciation: CreateLyricsPronunciation.optional() }).strict();
export type CreateLyricsFidelityReport = z.infer<typeof CreateLyricsFidelityReport>;
export const LyricsCharacterEdit = z.object({ kind: z.enum(["replace", "delete", "insert"]), expected: z.string(), observed: z.string(), expected_index: z.number().int().nonnegative(), observed_index: z.number().int().nonnegative(), section_id: id, line_id: id }).strict();
/** A line whose observed text contained an "[听不清]"-style marker (rule v2). The markers are removed before the character diff, so the
 *  unheard expected characters are deletions counted in CER; the line is flagged for the user to decide by listening. */
export const LyricsUnclearLine = z.object({ line_id: id, section_id: id, expected_text: z.string(), observed_text: z.string() }).strict();
export type LyricsUnclearLine = z.infer<typeof LyricsUnclearLine>;
export const LyricsUnclearLineEvidence = z.object({ line_id: id, section_id: id, expected_text: z.string(), observed_text: z.string(), evidence: SongMaterialIdentity }).strict();
export const LYRICS_INTELLIGIBILITY_V1 = "lyrics-intelligibility-v1", LYRICS_INTELLIGIBILITY_V2 = "lyrics-intelligibility-v2", LYRICS_INTELLIGIBILITY_V3 = "lyrics-intelligibility-v3";
/** Dual-model rule: v3 (unchanged scoring and ceilings) computed per model, aligned into items (song / line:<line_id> / unclear) and resolved by consensus. */
export const LYRICS_INTELLIGIBILITY_V3_DUAL = "lyrics-intelligibility-v3-dual-v1";
/** Release cutover: a lyrics report whose lyrics_fidelity_checked event was recorded at or after this instant needs a FINAL dual report to be released;
 *  earlier reports keep the v2/v3 acceptance they were written under. Mirrored in scripts/music_publisher/release_contract.py. */
export const DUAL_LYRICS_REQUIRED_FROM = "2026-10-18T02:00:00Z";
/** Rules whose reports carry the "[听不清]" marker semantics of v2 (unclear lines, needs_human, recomputed native identity). */
export const LYRICS_INTELLIGIBILITY_MARKER_RULES: readonly string[] = [LYRICS_INTELLIGIBILITY_V2, LYRICS_INTELLIGIBILITY_V3];
/** Rule v3 (user decision 2026-10-17): lyrics are compared as heard, over tone-numbered pinyin syllables. One unit per Han character
 *  ("ta1"; a Han character without a dictionary reading is "h:<char>"), one per run of other letters/digits lower-cased ("w:hello").
 *  Same syllable + same tone matches (它/他 ta1); a different syllable or tone is an error (蘸 zhan4 / 沾 zhan1). */
export const LYRICS_SYLLABLE_UNIT = "tone_pinyin_syllable";
export const LyricsSyllableEdit = z.object({ kind: z.enum(["replace", "delete", "insert"]), expected: z.string(), observed: z.string(), expected_text: z.string(), observed_text: z.string(),
  expected_index: z.number().int().nonnegative(), observed_index: z.number().int().nonnegative(), section_id: id, line_id: id }).strict();
export const LyricsSyllableLine = z.object({ section_id: id, line_id: id, expected_text: z.string(), observed_text: z.string(), expected_syllables: z.array(z.string()), observed_syllables: z.array(z.string()),
  matched_syllables: z.number().int().nonnegative(), exact: z.boolean() }).strict();
/** Rule v3: a heard run that repeats complete expected line(s) within the line ceiling beyond the lyrics' own occurrences (an arrangement deviation,
 *  e.g. an extra chorus pass). Excluded from the error rate and reported here; it never changes the verdict. */
export const LyricsStructuralRepeat = z.object({ lines: z.array(z.object({ section_id: id, line_id: id, expected_text: z.string(), heard_text: z.string(), edit_distance: z.number().int().nonnegative() }).strict()).min(1),
  heard_text: z.string(), syllable_count: z.number().int().positive(), observed_start: z.number().int().nonnegative(), observed_end: z.number().int().nonnegative() }).strict();
export type LyricsStructuralRepeat = z.infer<typeof LyricsStructuralRepeat>;
/** `toneless_pinyin_syllable`: the pronunciation rule's unit (a reading without its tone digit, "ta"); every other rule keeps the tone-numbered unit. */
export const LYRICS_TONELESS_SYLLABLE_UNIT = "toneless_pinyin_syllable";
export const LyricsSyllableComparison = z.object({ unit: z.enum(["tone_pinyin_syllable", "toneless_pinyin_syllable"]), observed_sha256: sha, normalized_observed: z.string(), exact: z.boolean(),
  edit_distance: z.number().int().nonnegative(), edits: z.array(LyricsSyllableEdit), lines: z.array(LyricsSyllableLine), structural_repeats: z.array(LyricsStructuralRepeat) }).strict();
export type LyricsSyllableComparison = z.infer<typeof LyricsSyllableComparison>;
/** Rule v3 freeze: the converter, its exact version and options, and the sha256 of the expected syllable sequence (JSON array of units). */
export const LyricsPinyinFreeze = z.object({ library: z.literal("pinyin-pro"), version: z.string().min(1).max(40), tone_type: z.literal("num"), tone_sandhi: z.literal(false), expected_sha256: sha }).strict();
export type LyricsPinyinFreeze = z.infer<typeof LyricsPinyinFreeze>;
export const LyricsLineCoverage = z.object({ section_id: id, line_id: id, expected_text: z.string(), normalized_expected: z.string(), observed_text: z.string(), matched_characters: z.number().int().nonnegative(), expected_characters: z.number().int().nonnegative(), coverage: z.number().min(0).max(1), exact: z.boolean() }).strict();
export const LyricsIntelligibilityResult = z.object({ acceptance: LyricsIntelligibilityAcceptance.required(), scores: z.array(z.object({ evidence: SongMaterialIdentity, certain: z.boolean(), cer: z.number().min(0), worst_line_cer: z.number().min(0), worst_line_id: id.nullable(), within: z.boolean(),
      /** Rule v3 only: the character error rate of the same observation, informational (`cer`/`worst_line_cer` are then syllable error rates). */
      character_cer: z.number().min(0).optional() }).strict()), decisive_cer: z.number().min(0).nullable(), decisive_line_cer: z.number().min(0).nullable(),
    /** Rule v2/v3: every flagged line across observations (certain observations first, one entry per line), for the user's listening decision. */
    unclear_lines: z.array(LyricsUnclearLineEvidence).optional(),
    /** Rule v3 only: the decisive unit (`cer`, `decisive_cer` and the ceilings are over pinyin syllables), the frozen converter, the informational
     *  character CER and the structural repeats of the certain observations (never verdict-changing). */
    unit: z.literal("tone_pinyin_syllable").optional(), pinyin: LyricsPinyinFreeze.optional(), decisive_character_cer: z.number().min(0).nullable().optional(),
    structural_repeats: z.array(LyricsStructuralRepeat.extend({ evidence: SongMaterialIdentity }).strict()).optional() }).strict();
/** Dual rule: one model's side of a stage, i.e. rule v3 computed on that model's single observation exactly as a v3 report would, and the items derived from it
 *  (`song` major when the song syllable error rate exceeds max_cer, `line:<line_id>` major when that line exceeds max_line_cer, `unclear` minor when "[听不清]"
 *  lines remain within the ceilings, i.e. what v3 calls needs_human; anything else ok). */
export const LyricsDualSide = z.object({ model: z.enum([DUAL_REVIEW_MODELS.gemini, DUAL_REVIEW_MODELS.qwen]), review_id: id, evidence: SongMaterialIdentity,
  verdict: z.enum(["pass", "failed", "inconclusive", "needs_human"]), reasons: z.array(z.string()), intelligibility: LyricsIntelligibilityResult, items: z.array(DualReviewItem) }).strict();
export type LyricsDualSide = z.infer<typeof LyricsDualSide>;
/** One finally failing (common or consensus) or disputed item in reader terms: the lyric line (null for the whole-song item), both models' heard text of it and,
 *  for the song/line items, both models' syllable error rates. `disputed` = 未达成共识: the user decides on the page, never a final conclusion.
 *  Reason `not_rechecked` (initial stage only): a COMMON major already failed the report, so the one-sided items were listed for information and never rechecked. */
export const LYRICS_DUAL_LINE_REASONS = [...DUAL_DISPUTE_REASONS, "not_rechecked"] as const;
export const LyricsDualLine = z.object({ key: z.string().min(1).max(200), status: z.enum(["common", "consensus", "disputed"]), tier: z.enum(["minor", "major"]).nullable(),
  reason: z.enum(LYRICS_DUAL_LINE_REASONS).nullable(), line_id: id.nullable(), section_id: id.nullable(), expected_text: z.string(),
  heard: z.object({ gemini: z.string(), qwen: z.string() }).strict(), rates: z.object({ gemini: z.number().min(0), qwen: z.number().min(0) }).strict().nullable() }).strict();
export type LyricsDualLine = z.infer<typeof LyricsDualLine>;
export const LyricsDualReport = z.object({
  stage: z.enum(["initial", "final"]), models: z.object({ gemini: z.literal(DUAL_REVIEW_MODELS.gemini), qwen: z.literal(DUAL_REVIEW_MODELS.qwen) }).strict(),
  acceptance: LyricsIntelligibilityAcceptance.required(), pinyin: LyricsPinyinFreeze,
  /** This stage's two sides: initial = whole-song blind observations, final = windowed blind re-transcriptions. */
  sides: z.object({ gemini: LyricsDualSide, qwen: LyricsDualSide }).strict(),
  /** The alignment of the INITIAL items (the final report carries the pending report's alignment unchanged); empty when a side was inconclusive. */
  aligned: z.array(DualAlignedItem),
  /** Initial stage with non-common items: the recheck that must follow (verdict pending_recheck). */
  recheck_required: z.object({ keys: z.array(z.string().min(1).max(200)).min(1), method: z.literal("windowed_blind_retranscription"), trigger: z.literal("consensus_recheck") }).strict().nullable(),
  /** Final stage: the pending initial report it resolves and the consensus record over its alignment (null when a recheck side was inconclusive). */
  pending_report: SongMaterialIdentity.nullable(), consensus: DualConsensusRecord.nullable(),
  failing_lines: z.array(LyricsDualLine), disputed_lines: z.array(LyricsDualLine),
}).strict();
export type LyricsDualReport = z.infer<typeof LyricsDualReport>;
/** Pronunciation rule: the frozen converter of the toneless comparison (same library and version as v3, tone digits dropped). */
export const LyricsPronunciationPinyin = z.object({ library: z.literal("pinyin-pro"), version: z.string().min(1).max(40), tone_type: z.literal("none"), tone_sandhi: z.literal(false), expected_sha256: sha }).strict();
export type LyricsPronunciationPinyin = z.infer<typeof LyricsPronunciationPinyin>;
/** One model's score: its observation is certain when it is a Runtime receipt whose recomputed reasons left nothing but "[听不清]" markers (those are unheard
 *  syllables, already counted as misses). `heard_syllables` counts every heard unit; `repeat_syllables` the structural repeats excluded from the alignment. */
export const LyricsPronunciationSide = z.object({ model: z.enum(PRONUNCIATION_SIDE_MODELS), review_id: id, evidence: SongMaterialIdentity,
  certain: z.boolean(), reasons: z.array(z.string()), expected_syllables: z.number().int().nonnegative(), matched_syllables: z.number().int().nonnegative(),
  heard_syllables: z.number().int().nonnegative(), repeat_syllables: z.number().int().nonnegative(), match: z.number().min(0).max(1) }).strict();
export type LyricsPronunciationSide = z.infer<typeof LyricsPronunciationSide>;
/** A written line the decisive side matched below min_match (the revision hint; never verdict-changing on its own). */
export const LyricsPronunciationLine = z.object({ section_id: id, line_id: id, expected_text: z.string(), heard_text: z.string(), match: z.number().min(0).max(1) }).strict();
export const LyricsPronunciationReport = z.object({ min_match: z.number().min(LYRICS_PRONUNCIATION_MIN_MATCH).max(1), pinyin: LyricsPronunciationPinyin,
  /** One per named observation, in the order gemini, qwen, local. */
  sides: z.array(LyricsPronunciationSide).min(1).max(3),
  /** The certain side with the highest match (gemini on a tie); null when no side is certain. */
  decisive_model: z.enum(PRONUNCIATION_SIDE_MODELS).nullable(), decisive_match: z.number().min(0).max(1).nullable(),
  weak_lines: z.array(LyricsPronunciationLine) }).strict();
export type LyricsPronunciationReport = z.infer<typeof LyricsPronunciationReport>;
export const LyricsFidelityReport = z.object({
  schema_version: z.union([z.literal(1),z.literal(2)]), rule_version: z.enum(["lyrics-fidelity-v1","lyrics-fidelity-v2-adjudicated","lyrics-intelligibility-v1","lyrics-intelligibility-v2","lyrics-intelligibility-v3","lyrics-intelligibility-v3-dual-v1","lyrics-pronunciation-match-v1"]), song_id: id, version_id: id, version_sha256: sha, lyrics_sha256: sha,
  job_id: id, node_run_id: id, audio: SongMaterialIdentity, verdict: z.enum(["pass", "failed", "inconclusive", "needs_human", "pending_recheck"]), reasons: z.array(z.string()),
  restoration_context: z.object({ import_id: id, package_sha256: sha, validator_sha256: sha }).strict().optional(),
  adjudication: z.object({arbitration_id:id,evidence_set_sha256:sha,prior_failed_report:SongMaterialIdentity,observation_material:SongMaterialIdentity}).strict().optional(),
  intelligibility: LyricsIntelligibilityResult.optional(),
  /** Dual rule only (pending_recheck is only valid here and is never a final verdict). */
  dual: LyricsDualReport.optional(),
  /** Pronunciation rule only. */
  pronunciation: LyricsPronunciationReport.optional(),
  observations: z.array(z.object({ evidence: SongMaterialIdentity, method: z.enum(["persisted_r2t2", "runtime_cloud_r2t2_composite", "runtime_native_audio_observation", "imported_native_audio"]), provenance: z.enum(["runtime_receipt", "unattested_external"]),
    observation_id: z.string().nullable(), normalized_observed: z.string(), uncertain: z.boolean(), uncertainty_reasons: z.array(z.string()), exact: z.boolean(),
    historical_import: z.boolean().optional(),
    /** Rule v2/v3. `unclear_lines`: lines whose observed text contained a marker; `recomputed_reasons`/`identity_reverified`: a native receipt's
     *  reasons recomputed from the stored provider response (never written back to the receipt) and whether its model identity matched the current exact table. */
    unclear_lines: z.array(LyricsUnclearLine).optional(), recomputed_reasons: z.array(z.string()).optional(), identity_reverified: z.boolean().optional(),
    /** `edit_distance`/`edits`/`lines`: the character diff (decisive for v1/v2, informational for v3). */
    edit_distance: z.number().int().nonnegative(), edits: z.array(LyricsCharacterEdit), lines: z.array(LyricsLineCoverage),
    /** Rule v3 only: the decisive syllable diff (v3 `unclear_lines` are located through it). */
    syllables: LyricsSyllableComparison.optional(),
  }).strict()),
}).strict().superRefine((value,ctx)=>{if ((value.schema_version===2)!==(value.rule_version==='lyrics-fidelity-v2-adjudicated') || (value.schema_version===2)!==Boolean(value.adjudication)) ctx.addIssue({code:'custom',message:'v2 adjudication binding required; v1 must remain unadjudicated'});
  const perceptual=value.rule_version==='lyrics-intelligibility-v1'||value.rule_version==='lyrics-intelligibility-v2'||value.rule_version==='lyrics-intelligibility-v3';
  if (perceptual!==Boolean(value.intelligibility) || (perceptual&&value.schema_version!==1)) ctx.addIssue({code:'custom',message:'intelligibility scores bind exactly to lyrics-intelligibility-v1/v2/v3 schema 1'});
  // needs_human exists only under the marker rules (v2, v3) and only with flagged lines; v1 reports never carry the v2 fields (stored v1 stays byte-identical).
  const pronunciationRule=value.rule_version===LYRICS_PRONUNCIATION_MATCH_V1;
  const marker=LYRICS_INTELLIGIBILITY_MARKER_RULES.includes(value.rule_version)||value.rule_version===LYRICS_INTELLIGIBILITY_V3_DUAL||pronunciationRule, v3=value.rule_version===LYRICS_INTELLIGIBILITY_V3, intelligibility=value.intelligibility;
  if (value.verdict==='needs_human'&&value.rule_version!==LYRICS_INTELLIGIBILITY_V3_DUAL&&(!marker||!(intelligibility?.unclear_lines?.length))) ctx.addIssue({code:'custom',message:'needs_human is only valid under lyrics-intelligibility-v2/v3 with unclear lines (or the dual rule, below)'});
  if (!marker&&(intelligibility?.unclear_lines!==undefined||value.observations.some(observation=>observation.unclear_lines!==undefined||observation.recomputed_reasons!==undefined||observation.identity_reverified!==undefined))) ctx.addIssue({code:'custom',message:'unclear lines and recomputed identity belong to lyrics-intelligibility-v2 only (and its successor v3)'});
  // v3 binds the syllable comparison: every observation carries it and the frozen converter is recorded; no other rule carries a v3 field (stored v1/v2 stay byte-identical).
  const v3Fields=intelligibility!==undefined&&(intelligibility.unit!==undefined||intelligibility.pinyin!==undefined||intelligibility.decisive_character_cer!==undefined||intelligibility.structural_repeats!==undefined||intelligibility.scores.some(score=>score.character_cer!==undefined));
  if (!v3&&(v3Fields||(value.rule_version!==LYRICS_INTELLIGIBILITY_V3_DUAL&&!pronunciationRule&&value.observations.some(observation=>observation.syllables!==undefined)))) ctx.addIssue({code:'custom',message:'syllable comparison fields belong to lyrics-intelligibility-v3 only (the dual rule reuses v3 per model; the pronunciation rule uses toneless syllables)'});
  // Only the pronunciation rule compares toneless syllables; v3 and the dual rule stay tone-numbered.
  if (value.observations.some(observation=>observation.syllables!==undefined&&(observation.syllables.unit===LYRICS_TONELESS_SYLLABLE_UNIT)!==pronunciationRule)) ctx.addIssue({code:'custom',message:'toneless syllables belong to lyrics-pronunciation-match-v1 only, which uses nothing else'});
  if (pronunciationRule!==Boolean(value.pronunciation)) ctx.addIssue({code:'custom',message:'the pronunciation block binds exactly to lyrics-pronunciation-match-v1'});
  const pronunciation=value.pronunciation;
  if (pronunciation){
    if (value.schema_version!==1||value.intelligibility||value.dual||!['pass','failed','inconclusive'].includes(value.verdict)) ctx.addIssue({code:'custom',message:'a pronunciation report is schema 1, has no intelligibility or dual block, and is pass, failed or inconclusive'});
    if (value.observations.length!==pronunciation.sides.length||pronunciation.sides.some((side,index)=>value.observations[index]?.evidence.material_id!==side.evidence.material_id||!value.observations[index]?.syllables)) ctx.addIssue({code:'custom',message:'a pronunciation report carries one toneless observation per side, in side order'});
    const sideOrder=pronunciation.sides.map(side=>PRONUNCIATION_SIDE_MODELS.indexOf(side.model));
    if (new Set(pronunciation.sides.map(side=>side.model)).size!==pronunciation.sides.length||sideOrder.some((position,index)=>index&&position<sideOrder[index-1]!)) ctx.addIssue({code:'custom',message:'pronunciation sides are one per model, in the order gemini, qwen, local'});
    const certain=pronunciation.sides.filter(side=>side.certain),best=certain.reduce<LyricsPronunciationSide|null>((a,b)=>!a||b.match>a.match?b:a,null);
    const verdict=!best?'inconclusive':best.match>=pronunciation.min_match?'pass':'failed';
    if (value.verdict!==verdict||pronunciation.decisive_model!==(best?.model??null)||pronunciation.decisive_match!==(best?.match??null)) ctx.addIssue({code:'custom',message:'the pronunciation verdict is decided by the highest certain match against min_match'});
  }
  if (v3&&(!intelligibility?.unit||!intelligibility.pinyin||intelligibility.decisive_character_cer===undefined||!intelligibility.structural_repeats||intelligibility.scores.some(score=>score.character_cer===undefined)||value.observations.some(observation=>!observation.syllables))) ctx.addIssue({code:'custom',message:'lyrics-intelligibility-v3 requires the frozen pinyin converter, character CER and a syllable comparison on every observation'});
  // Dual rule: exactly the two v3 observations of the stage (gemini first), the dual block, no top-level intelligibility; pending_recheck only for an initial stage naming its recheck.
  const dualRule=value.rule_version===LYRICS_INTELLIGIBILITY_V3_DUAL, dual=value.dual;
  if (dualRule!==Boolean(dual)) ctx.addIssue({code:'custom',message:'the dual block binds exactly to lyrics-intelligibility-v3-dual-v1'});
  if (value.verdict==='pending_recheck'&&!(dual?.stage==='initial'&&dual.recheck_required)) ctx.addIssue({code:'custom',message:'pending_recheck is only an initial dual report that names its recheck'});
  if (dual){
    if (value.schema_version!==1||value.observations.length!==2||value.observations.some(observation=>!observation.syllables)||value.observations[0]!.evidence.material_id!==dual.sides.gemini.evidence.material_id||value.observations[1]!.evidence.material_id!==dual.sides.qwen.evidence.material_id) ctx.addIssue({code:'custom',message:'a dual report carries the two v3 observations of its stage, gemini first'});
    if (dual.sides.gemini.model!==DUAL_REVIEW_MODELS.gemini||dual.sides.qwen.model!==DUAL_REVIEW_MODELS.qwen) ctx.addIssue({code:'custom',message:'dual sides are one per model'});
    if (dual.recheck_required&&(dual.stage!=='initial'||value.verdict!=='pending_recheck')) ctx.addIssue({code:'custom',message:'a named recheck makes the initial report pending_recheck'});
    if ((dual.stage==='final')!==(dual.pending_report!==null)||(dual.stage==='initial'&&dual.consensus!==null)) ctx.addIssue({code:'custom',message:'only a final dual report links its pending report and carries a consensus record'});
    if (value.verdict==='needs_human'&&!(dual.disputed_lines.length||dual.failing_lines.some(line=>line.tier==='minor'))) ctx.addIssue({code:'custom',message:'a dual needs_human report lists the lines the user decides'});
    // A common major decides failed at once (never a recheck); the one-sided items next to it are listed as not_rechecked, for information only.
    if (dual.disputed_lines.some(line=>line.reason==='not_rechecked')&&!(dual.stage==='initial'&&value.verdict==='failed'&&dual.failing_lines.some(line=>line.status==='common'&&line.tier==='major'))) ctx.addIssue({code:'custom',message:'not_rechecked lines belong to an initial report failed by a common major'});
  }});
export type LyricsFidelityReport = z.infer<typeof LyricsFidelityReport>;
export const LyricsFidelityResult = z.object({ report_material: SongMaterialIdentity, report: LyricsFidelityReport }).strict();
export type LyricsFidelityResult = z.infer<typeof LyricsFidelityResult>;
export const LyricsFidelityReports = z.object({ reports: z.array(LyricsFidelityResult) }).strict();
