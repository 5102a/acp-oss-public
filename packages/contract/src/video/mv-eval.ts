import { z } from "zod";
import { isSafeAvsRelPath } from "./avs-contract-v1.ts";

const eventId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,127}$/);
const label = z.string().min(1).max(256);
const id = label;
const pinned = label.regex(/^(?!latest$).+/i);
const path = z.string().refine(isSafeAvsRelPath);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const nonnegative = z.number().nonnegative();
const count = z.int().nonnegative();
const positive = z.int().positive();
const fraction = z.number().min(0).max(1);
const score = z.number().min(0).max(100);
const obj = z.strictObject;
const span = { start_ms: count, end_ms: positive };
const version = z.enum(["MV30-SDR-v1", "MV24-SDR-v1"]);
const protocol = obj({
  protocol_version: version, gate_version: z.literal("gate.1.0.0"), metric_version: z.literal("metric.1.0.0"),
  rubric_version: pinned, pair_version: pinned,
  manifest_id: id, manifest_sha256: digest, tool_lock_id: id,
});
const list = <T extends z.ZodType>(item: T) => z.array(item).max(10000);
const task = obj({
  id, batch_id: id, sample_id: id, direction_id: id, direction: label, segment_id: id,
  mode: z.enum(["A", "B", "C"]), seed: z.int().nullable(), seed_reason: label.optional(),
  attempt: positive, prior_sample_id: id.nullable(),
  models: list(obj({ role: label, id: label, version: pinned })).min(1),
});
const box = z.array(z.int()).length(4);
const histogram = z.array(fraction).length(64);
const beatTime = z.string().regex(/^[0-9]{1,12}\/[1-9][0-9]{0,11}$/);
const target = obj({ id, beat_time: beatTime, design_offset_ms: z.number(), is_climax: z.boolean(), shot_id: id });
const baseline = z.array(z.number()).length(2);
const gateId = z.string().regex(/^G0[0-8]$/);
const attempt = obj({ id, generation: nonnegative.nullable(), render: nonnegative.nullable(),
  delivery: nonnegative.nullable(), other: nonnegative.nullable(), l0: z.enum(["pass", "fail", "pending", "aborted"]).nullable() });
const efficiencyInput = obj({
  currency: z.string().regex(/^[A-Z]{3}$/), cost_policy: id, budget_cost: nonnegative, budget_s: nonnegative,
  attempts: list(attempt).min(1),
  critical_path_s: obj({ queue: nonnegative, generation: nonnegative, render: nonnegative,
    rework_wait: nonnegative, qc: nonnegative }),
  quota_units: nonnegative, labor_min: nonnegative,
});
const efficiency = efficiencyInput.extend({
  total_cost: nonnegative.nullable(), cost_per_s: nonnegative.nullable(), wall_s: nonnegative,
  missing_reason: label.optional(), first_pass: z.boolean(), reworked: z.boolean(),
});

export const MvEvalBundleV1 = obj({
  schema_version: z.literal("mv_eval_bundle.v1"), synthetic: z.boolean(), task,
  protocol: protocol.extend({ segment_id: id, target_duration_ms: positive.max(30000) }),
  video_sha256: digest,
  reference_audio: obj({ relpath: path, sha256: digest, segment_id: id, start_sample: count, end_sample: positive }),
  clean_video_relpath: path, clean_video_sha256: digest, active_box: box,
  beats: list(beatTime), music_accents: list(obj({ id, beat_time: beatTime, type: z.enum(["cut", "motion", "any"]) })),
  required_cuts: list(target), required_motion: list(target),
  rendered_events: list(obj({ id, kind: z.enum(["motion", "cut", "dissolve"]), frame: count,
    weights: list(fraction).min(1).optional() })).nullable(),
  sync_anchors: list(obj({ id, window_start_ms: count, window_end_ms: positive, video_time: beatTime,
    frame: count, marker_box: box, marker_rgb: z.array(count.max(255)).length(3) })),
  shots: list(obj({ id, ...span, source: label, dynamic: z.boolean(), style_id: id })).min(1),
  framing_targets: list(obj({ id, ...span, target: box, actual: box.nullable(), confirmed_absent: z.boolean() })),
  protected_regions: list(obj({ id, ...span, box })), ui_regions: list(box),
  subject_refs: list(obj({ id, ...span, box, reference: histogram, confirmed_absent: z.boolean() })),
  style_boards: list(obj({ id, histogram })),
  lyrics: obj({ language: label, layout_version: pinned,
    lines: list(obj({ id, ...span, text: label, graphemes: list(label).min(1), read_start_ms: count, read_end_ms: positive })),
    layouts: list(obj({ line_id: id, start_frame: count, end_frame: positive, text: z.string().max(256),
      glyphs: list(box), alpha: fraction, plate: box.nullable(), plate_alpha: fraction, baseline,
      planned_baseline: baseline })).nullable() }),
  exceptions: list(obj({ id, ...span, type: z.enum(["black", "freeze", "flash_glitch", "lighting"]),
    purpose: label, limit_ms: positive, approved_by: label })),
  efficiency_input: efficiencyInput,
});
export type MvEvalBundleV1 = z.infer<typeof MvEvalBundleV1>;

const artifact = obj({
  sha256: digest, duration_ms: positive, audio_duration_ms: positive, container: label,
  video: obj({
    codec: label, profile: label, width: positive, height: positive, sar: label, scan: label, fps: label,
    timing: z.enum(["CFR", "VFR"]), time_base: label, pix_fmt: label, color_range: label, primaries: label, transfer: label,
    matrix: label, bitrate_bps: count,
  }),
  audio: obj({ codec: label, profile: label, sample_rate_hz: positive, channels: positive, bitrate_bps: count }),
});
const result = z.enum(["pass", "fail"]).nullable();
const action = z.enum(["none", "hold", "rework", "whole_fail"]);
const code = z.enum([
  "E_INPUT_INTEGRITY", "E_DECODE", "E_EVIDENCE", "E_CUT_MISS", "E_CUT_80", "E_CUT_SYSTEM", "E_MOTION_80",
  "E_AV_LOCAL", "E_AV_OFFSET", "E_AV_DRIFT", "E_BLACK", "E_FREEZE", "E_FLASH_GLITCH", "E_FLASH_RISK",
  "E_DROPOUT", "E_CLIP", "E_POP", "E_LYR_BOUNDS", "E_LYR_OVERLAP", "E_LYR_OCCLUDE", "E_LYR_TEXT",
  "E_LUFS_I", "E_LUFS_S", "E_TRUE_PEAK", "E_AUDIO_MASTER", "E_CONTAINER", "E_VIDEO_SPEC", "E_VFR",
  "E_RATE", "E_AUDIO_SPEC", "E_DURATION",
]);
const evidence = z.record(z.string(), z.unknown());
const observed = z.looseObject({
  hash_ok: z.boolean(), decode_errors: count, segment_ok: z.boolean(),
  required: count, missing: count, max_abs_ms: nonnegative, over_80: count,
  anchor_times_s: z.array(nonnegative), residual_ms: z.array(z.number()), drift_ms: nonnegative, lip_required: z.boolean(),
  unapproved_black_frames: count, freeze_ms: nonnegative, flash_glitches: count,
  max_general_per_s: count, max_red_per_s: count, area_review: label,
  gap_ms: nonnegative, missing_packet_ms: nonnegative, clip_clusters: count, pops: count,
  overflow_px: count, overlap_max: fraction, protected_max: fraction, missing_lines: count, text_match: z.boolean(),
  i_lufs: z.number(), s_max_lufs: z.number(), tp_dbtp: z.number(),
  frames: count, max_pts_error_ticks: nonnegative, duration_delta_ms: z.number(), spec_match: z.boolean(),
  missing_reason: label,
}).partial();
const distinct = (items: { id: string }[]) => new Set(items.map(v => v.id)).size === items.length;
const l0 = obj({
  status: z.enum(["pending", "complete"]), result, action,
  checks: z.array(obj({ id: gateId, result, action, error_codes: list(code), observed, evidence_id: id })).length(9).refine(distinct),
  events: z.array(obj({ id, check_id: gateId, code, ...span, scope: label, asset_id: id,
    value: z.union([z.number(), label, z.boolean()]), threshold: z.union([z.number(), label, z.boolean()]), unit: label, evidence_id: id,
    disposition: z.enum(["open", "waived", "fixed"]), exception_id: id.nullable() })).max(100000),
});
const atom = obj({
  id: z.string().regex(/^(A0[1-9]|A1[01]|U0[1-3]|E0[1-5])$/),
  raw_value: z.union([z.number(), evidence]).nullable(), valid: count.optional(), expected: count.optional(),
  normalized_0_100: score.nullable(), tool_version: pinned, category_offline_or_vlm: z.literal("offline"),
  missing_reason: label.optional(),
});
const groups = obj({ R: score, E: score, T: score, V: score, L: score });
const l1 = obj({
  status: z.enum(["pending", "partial", "complete"]), evidence_id: id, coverage_min: fraction,
  evidence: evidence.optional(), atoms: z.array(atom).length(19).refine(distinct), groups: groups.nullable(), g: fraction.nullable(), cap: score.nullable(),
  offline_score: score.nullable(),
  vlm: obj({ enabled: z.literal(false), status: z.literal("disabled"), atoms: z.array(z.never()).max(0) }),
});
export const MV_FAILURES = {
  VIS01: ["AI 主体畸变", "blocker", "生成/合成"], VIS02: ["纹理闪烁", "major", "时序生成/渲染"],
  VIS03: ["细节糊化", "major", "缩放/降噪"], VIS04: ["轮廓锯齿", "minor", "抗锯齿/编码"],
  VIS05: ["身份漂移", "major", "主体参考管理"], RHY01: ["卡点拖拍或抢拍", "major", "节拍网格/剪辑"],
  RHY02: ["无意义高频硬切", "major", "剪辑策略"], RHY03: ["情绪错配", "major", "音乐分析/导演"],
  AUD01: ["持续音画漂移", "blocker", "时钟/封装"], AUD02: ["掉音或削波", "blocker", "音频合成"],
  TXT01: ["字幕糊脸或遮挡", "major", "版式/保护区"], TXT02: ["吞字或错词", "blocker", "歌词时轴/字库"],
  TXT03: ["对比不足或来不及读", "major", "字色/排时"], TXT04: ["基线微跳", "minor", "排版/取整"],
  SEQ01: ["风格割裂", "major", "调色/混排"], SEQ02: ["PPT 感过重", "major", "动作设计"],
  SEQ03: ["循环填时", "major", "片段编排"], SEQ04: ["过渡接缝", "minor", "合成/剪辑"],
  SEM01: ["意象误读", "major", "简报/分镜"], SAFE01: ["疑似高风险频闪", "blocker", "特效/质检"],
  ENG01: ["工程交付故障", "blocker", "导出/媒体管线"],
} as const;
const tag = z.enum(Object.keys(MV_FAILURES) as [keyof typeof MV_FAILURES, ...(keyof typeof MV_FAILURES)[]]);
const rating = z.int().min(1).max(5);
const scores = obj({ V: rating, R: rating, L: rating, N: rating, W: rating });
const failure = obj({ id: tag, ...span });
const review = obj({ scores, elapsed_s: positive, novelty: z.enum(["yes", "no", "unsure"]), recognized: z.boolean(),
  failures: z.array(failure).max(2), note: z.string().max(1000) });
const decision = z.enum(["rework", "reject", "approve"]);
const l2 = review.extend({ elapsed_s: count, note: z.string(), review_id: id, reviewer: z.literal("owner"), blind_id: id, status: z.literal("sealed"),
  total: score, failures: z.array(failure.extend({ severity: z.enum(["minor", "major", "blocker"]),
    module: label, source: label })).max(10000),
  pair_ids: list(id), owner_decision: z.union([decision, z.literal("pending")]) });
const interval = z.array(score).length(2);
const rank = z.number().min(1);
const ranking = z.union([
  obj({ snapshot_id: id, node: count, pairs: count, score, ci95: interval, rank, rank_ci95: z.array(rank).length(2),
    bootstrap: label, draws: positive, seed: z.int(), lambda: z.number().positive() }),
  obj({ snapshot_id: id, missing_reason: label }),
]);
const utc = z.iso.datetime();
export const MvEvalRecordV1 = obj({
  schema_version: z.literal("mv_eval_record.v1"), record_id: id, synthetic: z.boolean(),
  task, protocol: protocol.extend({ exception_ids: list(id) }), efficiency, l0,
  artifact: z.union([artifact, obj({ sha256: digest, missing_reason: label })]).nullable(), l1: l1.nullable(), l2: l2.nullish(), ranking: ranking.nullish(),
  calibration: obj({ calibration_version: pinned, weights: obj({ R: fraction, E: fraction, T: fraction, V: fraction, L: fraction }),
    calibrated_score: score.nullable(), state: z.enum(["prior", "shadow", "approved"]) }),
  attribution: z.array(obj({ source: z.enum(["owner", "offline", "l0"]), ref: id, priority: positive, action: label,
    event_id: id.optional(), asset_id: id.optional(), start_ms: count.optional(), end_ms: positive.optional() })).max(100000),
  audit: obj({ started_at: utc, qc_at: utc, sealed_at: utc.optional(), pairs_sealed_at: utc.optional(),
    revealed_at: utc.optional(), computed_at: utc, decided_at: utc.optional(), supersedes_id: id.nullable(),
    bundle_sha256: digest.optional(), tools: evidence.optional(), missing_reason: label.optional() }),
}).refine(r => r.l0.result === "pass" ? r.artifact && "duration_ms" in r.artifact && r.l1 !== null :
  r.l2 == null && r.ranking == null && ((r.artifact !== null && r.l1 !== null) || !!r.audit.missing_reason));
export type MvEvalRecordV1 = z.infer<typeof MvEvalRecordV1>;

export const MvEvent = obj({ event_id: eventId, payload_hash: digest.optional(), payload: z.unknown() });
export const MvRegistration = obj({
  bundle: MvEvalBundleV1, artifact_sha256: digest, video: path, batch_size: positive.max(10),
});
export const MvReceipt = obj({ sample_id: id, record: MvEvalRecordV1.optional(), run: z.literal(true).optional() })
  .refine(input => Boolean(input.record) !== Boolean(input.run));
export const MvReview = review.extend({ blind_id: id });
export const MvStop = obj({ blind_id: id, stop_ms: count });
export const MvPair = obj({ pair_id: id, choice: z.enum(["left", "right", "tie", "both_bad", "skip"]),
  elapsed_s: positive, recognized: z.boolean() });
export const MvReveal = obj({ session_id: id, calibration_version: z.literal("cal.1.0.0") });
export const MvDecision = obj({ sample_id: id, artifact_sha256: digest, snapshot_id: id, decision });
export type MvRegistration = z.infer<typeof MvRegistration>;
export type MvReview = z.infer<typeof MvReview>;
export type MvPair = z.infer<typeof MvPair>;
