import { z } from "zod";
import { isSafeAvsRelPath } from "./avs-contract-v1.ts";

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,127}$/);
const label = z.string().trim().min(1).max(512);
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
  rubric_version: z.literal("bars.zh.1"), pair_version: z.literal("ring.1"),
  manifest_id: id, manifest_sha256: digest, tool_lock_id: id, exception_ids: z.array(id),
});
const task = obj({
  id, batch_id: id, sample_id: id, direction_id: id, direction: label, segment_id: id,
  mode: z.enum(["A", "B", "C"]), seed: z.int().nullable(), seed_reason: label.optional(),
  attempt: positive, prior_sample_id: id.nullable(),
  models: z.array(obj({ role: label, id: label, version: label })).min(1),
});
const box = obj({ id, ...span, x: fraction, y: fraction, width: fraction, height: fraction });
const gateId = z.string().regex(/^G0[0-8]$/);
const attempt = obj({ id, generation: nonnegative.nullable(), render: nonnegative.nullable(),
  delivery: nonnegative.nullable(), other: nonnegative.nullable(), l0: z.enum(["pass", "fail", "pending"]).nullable() });
const efficiency = obj({
  currency: z.string().regex(/^[A-Z]{3}$/), cost_policy: id, budget_cost: nonnegative, budget_s: nonnegative,
  total_cost: nonnegative.nullable(), cost_per_s: nonnegative.nullable(), wall_s: nonnegative.nullable(),
  missing_reason: label.optional(), attempts: z.array(attempt).min(1),
  critical_path_s: obj({ queue: nonnegative, generation: nonnegative, render: nonnegative,
    rework_wait: nonnegative, qc: nonnegative }).nullable(),
  quota_units: nonnegative, labor_min: nonnegative, first_pass: z.boolean(), reworked: z.boolean(),
});

export const MvEvalBundleV1 = obj({
  schema_version: z.literal("mv_eval_bundle.v1"), synthetic: z.boolean(), task, protocol,
  master: obj({ sha256: digest, sample_rate_hz: z.literal(48000), start_sample: count, end_sample: positive }),
  beats: z.array(obj({ id, sample: count, target: z.enum(["cut", "motion", "either"]), offset_ms: z.number(),
    required: z.boolean(), climax: z.boolean() })).min(1),
  lyrics: z.array(obj({ id, ...span, text: label })).min(1),
  target_boxes: z.array(box).min(1), protected_regions: z.array(box).min(1),
  exceptions: z.array(obj({ id, check_id: z.enum(["G01", "G02", "G03", "G05", "G06", "G07", "G08"]),
    ...span, purpose: label, limit: nonnegative, confirmed_by: label })),
  efficiency,
});
export type MvEvalBundleV1 = z.infer<typeof MvEvalBundleV1>;

const artifact = obj({
  sha256: digest, duration_ms: positive, audio_duration_ms: positive, container: label,
  video: obj({
    codec: label, profile: label, width: positive, height: positive, sar: label, scan: label, fps: label,
    timing: label, time_base: label, pix_fmt: label, color_range: label, primaries: label, transfer: label,
    matrix: label, bitrate_bps: count,
  }),
  audio: obj({ codec: label, profile: label, sample_rate_hz: positive, channels: positive, bitrate_bps: count }),
});
const result = z.enum(["pass", "fail"]).nullable();
const action = z.enum(["none", "hold", "shot_track_rework", "whole_mv_fail", "rework", "whole_fail"]);
const observed = obj({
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
const l0 = obj({
  status: z.enum(["pending", "complete"]), result, action,
  checks: z.array(obj({ id: gateId, result, action, error_codes: z.array(id), observed, evidence_id: id })).max(9),
  events: z.array(obj({ id, check_id: gateId, code: id, ...span, scope: label, asset_id: id,
    value: z.union([z.number(), label]), threshold: z.union([z.number(), label]), unit: label, evidence_id: id,
    disposition: z.enum(["open", "waived", "fixed"]), exception_id: id.nullable() })),
});
const atom = obj({
  id: z.string().regex(/^(A0[1-9]|A1[01]|U0[1-3]|E0[1-5])$/),
  raw_value: z.union([z.number(), obj({ events: count, targets: positive, cuts: count, motion: count,
    matched_cuts: count, matched_motion: count, weight_sum: nonnegative })]).nullable(),
  normalized_0_100: score.nullable(), tool_version: id, category_offline_or_vlm: z.literal("offline"),
  missing_reason: label.optional(),
});
const groups = obj({ R: score, E: score, T: score, V: score, L: score });
const l1 = obj({
  status: z.enum(["pending", "partial", "complete"]), evidence_id: id, coverage_min: fraction,
  atoms: z.array(atom).max(19), groups: groups.nullable(), g: fraction.nullable(), cap: score.nullable(),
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
const l2 = review.extend({ review_id: id, reviewer: z.literal("owner"), blind_id: id, status: z.literal("sealed"),
  total: score, failures: z.array(failure.extend({ severity: z.enum(["minor", "major", "blocker"]),
    module: label, source: z.literal("owner"), reason: label.optional() })),
  pair_ids: z.array(id), owner_decision: z.union([decision, z.literal("pending")]) });
const interval = z.array(score).length(2);
const ranking = obj({ snapshot_id: id, node: count, pairs: count, score: score.nullable(), ci95: interval.nullable(),
  rank: nonnegative.nullable(), rank_ci95: interval.nullable(), bootstrap: z.literal("fixed_parametric"),
  draws: z.literal(2000), seed: count, lambda: z.literal(1), reason: label.optional() });
const utc = z.iso.datetime();
export const MvEvalRecordV1 = obj({
  schema_version: z.literal("mv_eval_record.v1"), record_id: id, synthetic: z.boolean(),
  task, protocol, artifact, efficiency, l0, l1, l2: l2.nullish(), ranking: ranking.nullish(),
  calibration: obj({ calibration_version: id, weights: obj({ R: fraction, E: fraction, T: fraction, V: fraction, L: fraction }),
    calibrated_score: score.nullable(), state: z.enum(["prior", "shadow", "approved"]) }),
  attribution: z.array(obj({ source: id, ref: id, priority: positive, action: label })),
  audit: obj({ started_at: utc, qc_at: utc, sealed_at: utc.optional(), pairs_sealed_at: utc.optional(),
    revealed_at: utc.optional(), computed_at: utc.optional(), decided_at: utc.optional(), supersedes_id: id.nullable() }),
});
export type MvEvalRecordV1 = z.infer<typeof MvEvalRecordV1>;

const path = z.string().refine(isSafeAvsRelPath);
export const MvEvent = obj({ event_id: id, payload_hash: digest.optional(), payload: z.unknown() });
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
