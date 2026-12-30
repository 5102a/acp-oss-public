import { Ajv2020 } from "ajv/dist/2020.js";
import { readFileSync } from "node:fs";
import { PlatformError, MvEvalBundleV1, MvEvalRecordV1, type MvRegistration } from "@acp/contract";
import { sha256Hex } from "../video/execution/avs-workspace.ts";
import { offlineScore, prior } from "./math.ts";

const ajv = new Ajv2020({ strict: true, ownProperties: true });
ajv.addFormat("date-time", value => value.endsWith("Z") && Number.isFinite(Date.parse(value)));
function compile(name: string) {
  const path = new URL("../../../../contract/schemas/" + name + ".v1.schema.json", import.meta.url);
  return ajv.compile(JSON.parse(readFileSync(path, "utf8")));
}
export const validateRecord = compile("mv_eval_record");
export const validateBundle = compile("mv_eval_bundle");

export function requireMv(condition: unknown, field: string, status = 422): asserts condition {
  if (!condition) throw new PlatformError(status === 409 ? "GRAPH_CONFLICT" : "VALIDATION_FAILED",
    "MV 评测请求未通过 · " + field, "核对版本、证据和当前封卷进度。", status);
}
function compareUnicodeCodePoints(a: string, b: string): number {
  const ap = Array.from(a, ch => ch.codePointAt(0)!);
  const bp = Array.from(b, ch => ch.codePointAt(0)!);
  const len = Math.min(ap.length, bp.length);
  for (let i = 0; i < len; i++) {
    if (ap[i]! !== bp[i]!) return ap[i]! - bp[i]!;
  }
  return ap.length - bp.length;
}

function formatPythonNumber(value: number): string {
  requireMv(Number.isFinite(value), "finite number");
  if (Number.isInteger(value)) {
    if (Object.is(value, -0)) return "0";
    // Match Python `int(float)` serialization for large integer-valued doubles (e.g. 1e16, 1e21).
    if (Math.abs(value) >= 1e16) return BigInt(value).toString();
    return String(Math.trunc(value));
  }
  const abs = Math.abs(value);
  // Python `json.dumps` switches floats to scientific notation when abs < 1e-4 or abs >= 1e16
  // and always zero-pads the exponent to at least two digits (e.g. 1e-05, -1.23e-05).
  if (abs > 0 && (abs < 1e-4 || abs >= 1e16)) {
    return value.toExponential().replace(/e([+-])(\d)$/, "e$10$2");
  }
  return JSON.stringify(value);
}

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object") return "{" + Object.entries(value)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => compareUnicodeCodePoints(a, b))
    .map(([k, v]) => JSON.stringify(k) + ":" + canonical(v)).join(",") + "}";
  if (typeof value === "number") {
    return formatPythonNumber(value);
  }
  return JSON.stringify(value);
}

/**
 * Computes AVS-compatible `protocol.manifest_sha256` for an `mv_eval_bundle.v1` object:
 * - Does not mutate the input object; excludes only `protocol.manifest_sha256`.
 * - Recursively normalizes finite integer-valued floats (`-0.0->0`, `1.0->1`, `-2.0->-2`), rejects NaN/Infinity.
 * - Serializes with Unicode code-point sorted keys, compact `,` / `:` separators, direct UTF-8 (`ensure_ascii=False`),
 *   no BOM, no trailing newline, and hashes with SHA-256 (64 lowercase hex).
 */
export function computeMvEvalManifestSha256(bundle: unknown): string {
  requireMv(bundle && typeof bundle === "object" && !Array.isArray(bundle), "manifest bundle");
  const copy: Record<string, unknown> = { ...(bundle as Record<string, unknown>) };
  if (copy.protocol && typeof copy.protocol === "object" && !Array.isArray(copy.protocol)) {
    const protocolCopy: Record<string, unknown> = { ...(copy.protocol as Record<string, unknown>) };
    delete protocolCopy.manifest_sha256;
    copy.protocol = protocolCopy;
  }
  return sha256Hex(canonical(copy));
}

// A valid JSON object's colon tokens correspond one-to-one to its surviving keys.
// Count outside strings so duplicate keys (including escaped equivalents) fail closed.
export function parseExchange(text: string): unknown {
  let keys = 0, depth = 0, quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "\\" && quoted) i++;
    else if (c === '"') quoted = !quoted;
    else if (!quoted && c === ":") keys++;
    else if (!quoted && (c === "{" || c === "[")) requireMv(++depth <= 64, "JSON depth");
    else if (!quoted && (c === "}" || c === "]")) depth--;
  }
  let result: unknown;
  try {
    result = JSON.parse(text, (key, value) => {
      if (key === "__proto__" || key === "constructor") throw Error();
      if (value && typeof value === "object" && !Array.isArray(value)) keys -= Object.keys(value).length;
      if (typeof value === "number" && !Number.isFinite(value)) throw Error();
      return value;
    });
  } catch { requireMv(false, "JSON"); }
  requireMv(keys === 0, "duplicate key");
  return result;
}

const same = (a: unknown, b: unknown) => canonical(a) === canonical(b);
const unique = (items: { id: string }[]) => new Set(items.map(v => v.id)).size === items.length;
const close = (x: number | null | undefined, y: number) => x != null && Math.abs(x - y) < 1e-6;

function checkLyricBox([left, top, right, bottom]: number[]) {
  // Allow out-of-canvas lyric boxes to pass through so AVS G06 can measure overflow_px,
  // while still rejecting inverted or zero-area geometry.
  requireMv(left! < right! && top! < bottom!, "box");
}

// Only the matrix builder supplies a render canvas. Ledger registration always
// uses the landscape protocol bounds, never dimensions from an incoming bundle.
export function checkBundle(raw: unknown, canvas = { width: 1920, height: 1080 }) {
  function checkBox([left, top, right, bottom]: number[]) {
    requireMv(0 <= left! && left! < right! && right! <= canvas.width &&
      0 <= top! && top! < bottom! && bottom! <= canvas.height, "box");
  }
  requireMv(validateBundle(raw), "bundle" + validateBundle.errors?.[0]?.instancePath);
  const b = MvEvalBundleV1.parse(raw);
  const { reference_audio: audio, protocol, task } = b;
  requireMv(protocol.target_duration_ms === 30000 && audio.end_sample - audio.start_sample === 1440000 &&
    task.segment_id === audio.segment_id && task.segment_id === protocol.segment_id, "segment");
  requireMv(protocol.rubric_version === "bars.zh.1" && protocol.pair_version === "ring.1", "rubric / pairs");
  requireMv(task.seed !== null || task.seed_reason, "task.seed_reason");
  const targets = [...b.required_cuts, ...b.required_motion];
  const beats = new Set(b.beats);
  requireMv(beats.size === b.beats.length && b.beats.every(time => {
    const [n, d] = time.split("/").map(Number);
    return n! < 30 * d!;
  }) && targets.length && targets.every(v => beats.has(v.beat_time)), "beats");
  const spans = [b.lyrics.lines, b.shots, b.framing_targets, b.protected_regions, b.subject_refs, b.exceptions];
  requireMv([...spans, targets, b.music_accents, b.sync_anchors, b.rendered_events ?? [],
    b.style_boards, b.efficiency_input.attempts].every(unique), "duplicate id");
  for (const span of spans.flat()) {
    requireMv(span.start_ms < span.end_ms && span.end_ms <= 30000, "time range");
  }
  checkBox(b.active_box);
  for (const anchor of b.sync_anchors) checkBox(anchor.marker_box);
  for (const frame of b.framing_targets) {
    checkBox(frame.target);
    if (frame.actual) checkBox(frame.actual);
  }
  for (const region of b.protected_regions) checkBox(region.box);
  for (const region of b.ui_regions) checkBox(region);
  for (const subject of b.subject_refs) checkBox(subject.box);
  for (const layout of b.lyrics.layouts ?? []) {
    for (const glyph of layout.glyphs) checkLyricBox(glyph);
    if (layout.plate) checkLyricBox(layout.plate);
  }
  let end = 0, duration = 0;
  for (const e of [...b.exceptions].sort((a, b) => a.start_ms - b.start_ms)) {
    duration += Math.max(0, e.end_ms - Math.max(end, e.start_ms));
    end = Math.max(end, e.end_ms);
  }
  requireMv(duration <= 6000, "exceptions duration");
  return b;
}

function checkPass(r: MvEvalRecordV1, b: MvEvalBundleV1) {
  requireMv(r.artifact && "duration_ms" in r.artifact && r.l1, "pass evidence");
  const o = (k: number) => r.l0.checks.find(c => c.id === "G0" + k)!.observed;
  requireMv(o(0).hash_ok && o(0).segment_ok && o(0).decode_errors === 0, "G00");
  requireMv(o(1).required === b.required_cuts.length + b.required_motion.length && o(1).missing === 0 &&
    o(1).max_abs_ms! <= 80 && o(1).over_80 === 0, "G01");
  const { anchor_times_s: anchors, residual_ms: residual, drift_ms } = o(2);
  requireMv(anchors && residual && anchors.length >= 3 && anchors.length === residual.length &&
    anchors.at(-1)! <= 30 && anchors.at(-1)! - anchors[0]! >= 24 &&
    anchors.every((s, i) => !i || (s > anchors[i - 1]! && s - anchors[i - 1]! <= 5)) &&
    residual.every(ms => Math.abs(ms) <= 40) && drift_ms! <= 40, "G02");
  requireMv(o(3).unapproved_black_frames === 0 && o(3).freeze_ms! < 800 && o(3).flash_glitches === 0, "G03");
  requireMv(o(4).max_general_per_s! <= 3 && o(4).max_red_per_s! <= 3 && o(4).area_review === "clear", "G04");
  requireMv(o(5).gap_ms! < 50 && o(5).missing_packet_ms! < 20 && o(5).clip_clusters === 0 && o(5).pops === 0, "G05");
  requireMv(o(6).overflow_px === 0 && o(6).overlap_max! <= .02 && o(6).protected_max! <= .05 &&
    o(6).missing_lines === 0 && o(6).text_match, "G06");
  requireMv(o(7).i_lufs! >= -15 && o(7).i_lufs! <= -13 && o(7).s_max_lufs! <= -9 && o(7).tp_dbtp! <= -2, "G07");
  const fps = r.protocol.protocol_version === "MV30-SDR-v1" ? 30 : 24;
  const { video: v, audio: a, duration_ms: d, audio_duration_ms: ad } = r.artifact;
  requireMv(o(8).spec_match && o(8).frames === fps * 30 && o(8).max_pts_error_ticks! <= 1 &&
    Math.max(Math.abs(o(8).duration_delta_ms!), Math.abs(d - ad), Math.abs(30000 - d), Math.abs(30000 - ad)) * fps <= 1000 &&
    r.artifact.container === "mp4" && v.fps === fps + "/1" && v.timing === "CFR" && v.codec === "h264" &&
    v.profile === "High" && v.width === 1920 && v.height === 1080 && v.scan === "progressive" && v.sar === "1:1" &&
    v.pix_fmt === "yuv420p" && v.color_range === "tv" && [v.primaries, v.transfer, v.matrix].every(x => x === "bt709") &&
    v.bitrate_bps >= 8000000 && a.codec === "aac" && a.profile === "LC" && a.sample_rate_hz === 48000 &&
    a.channels === 2 && a.bitrate_bps >= 192000, "G08");
}

function checkQuality({ l1, calibration: cal }: MvEvalRecordV1) {
  requireMv(cal.state === "prior" && cal.calibration_version === "cal.1.0.0" && same(cal.weights, prior), "calibration");
  if (!l1) {
    requireMv(cal.calibrated_score === null, "missing L1");
    return;
  }
  requireMv(unique(l1.atoms), "l1.atoms");
  const unreadable = l1.atoms.find(a => a.id === "A10" && same(a.raw_value, { unreadable: true }));
  if (unreadable) requireMv(unreadable.normalized_0_100 === 0, "A10");
  for (const a of l1.atoms) {
    if (a.valid !== undefined && a.expected !== undefined) {
      requireMv(a.valid <= a.expected && (l1.status !== "complete" || a.id.startsWith("E") ||
        (a.expected > 0 && a.valid / a.expected >= .8)), a.id + ".coverage");
    }
    if (a.raw_value == null || a.normalized_0_100 == null) requireMv(a.missing_reason, a.id + ".missing_reason");
  }
  if (l1.status !== "complete") {
    requireMv(l1.offline_score === null && cal.calibrated_score === null, "missing scores");
    return;
  }
  requireMv(l1.coverage_min >= .8 && l1.atoms.filter(a => !a.id.startsWith("E") &&
    a.normalized_0_100 != null && a.raw_value != null).length === 14, "l1.coverage");
  const up = (x: number, lo: number, hi: number) => 100 * Math.min(1, Math.max(0, (x - lo) / (hi - lo)));
  const down = (x: number, lo: number, hi: number) => 100 - up(x, lo, hi);
  const beat = l1.atoms.find(a => a.id === "A01")!, raw = beat.raw_value;
  if (typeof raw === "object" && raw !== null) {
    const { events, targets, cuts, motion, matched_cuts, matched_motion, weight_sum } = raw;
    const count = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;
    requireMv(count(events) && count(targets) && targets > 0 && count(cuts) && count(motion) &&
      count(matched_cuts) && count(matched_motion) && typeof weight_sum === "number" && weight_sum >= 0 &&
      events === cuts + motion && matched_cuts <= cuts && matched_motion <= motion &&
      matched_cuts + matched_motion <= targets && weight_sum <= matched_cuts + matched_motion &&
      close(beat.normalized_0_100, 200 * weight_sum / (events + targets)), "A01");
  } else requireMv(typeof raw === "number" && close(beat.normalized_0_100, raw), "A01");
  const mappings: Record<string, (x: number) => number> = {
    A02: x => up(x, 0, .60), A03: x => down(x, .01, .06), A04: x => down(x, .05, .35),
    A05: x => down(x, .05, .45), A06: x => Math.min(up(x, .02, .10), down(x, .20, .35)),
    A07: x => down(x, .02, .22), A08: x => up(x, .35, .85), A09: x => up(x, 2, 4.5),
    A10: x => down(x, 6, 12), A11: x => down(x, .002, .012),
    U01: x => up(x, .1, .4), U02: x => down(x, .3, .8), U03: x => down(x, .18, .35),
  };
  for (const [id, normalize] of Object.entries(mappings)) {
    const a = l1.atoms.find(v => v.id === id)!, x = a.raw_value;
    if (a === unreadable) continue;
    requireMv(typeof x === "number" && x >= (id === "A02" ? -1 : 0) &&
      (id === "A09" || id === "A10" || x <= 1) && close(a.normalized_0_100, normalize(x)), id);
  }
  const { Q, cap, groups, g } = offlineScore(l1.atoms);
  requireMv(close(l1.g, g) && close(l1.cap, cap) && close(l1.offline_score, Q) && close(cal.calibrated_score, Q) &&
    Object.entries(groups).every(([k, v]) => close(l1.groups?.[k as keyof typeof groups], v)), "Q / Qcal");
}

export function checkReceipt(raw: unknown, reg: MvRegistration, exitCode?: number) {
  requireMv(validateRecord(raw), "record" + validateRecord.errors?.[0]?.instancePath);
  const r = MvEvalRecordV1.parse(raw), b = reg.bundle, { l0, efficiency: e } = r;
  requireMv(r.l2 == null && r.ranking == null && r.attribution.every(a => a.source !== "owner") &&
    !r.audit.sealed_at && !r.audit.revealed_at && !r.audit.decided_at && !r.audit.pairs_sealed_at, "machine fields");
  const { segment_id, target_duration_ms, ...protocol } = b.protocol;
  const { exception_ids, ...reported } = r.protocol;
  requireMv(segment_id === r.task.segment_id && b.video_sha256 === reg.artifact_sha256 && (!r.artifact || r.artifact.sha256 === reg.artifact_sha256) &&
    same(r.task, b.task) && same(protocol, reported) && r.synthetic === b.synthetic &&
    same([...exception_ids].sort(), b.exceptions.map(e => e.id).sort()), "sample / digest / protocol");
  if (r.audit.bundle_sha256 !== undefined) {
    requireMv(r.audit.bundle_sha256 === sha256Hex(canonical(b)), "audit.bundle_sha256");
  }
  const duration = r.artifact && "duration_ms" in r.artifact ? r.artifact.duration_ms : target_duration_ms;
  const { attempts, first_pass, reworked, total_cost, cost_per_s, wall_s, missing_reason, ...costs } = e;
  const locked = b.efficiency_input;
  requireMv(same({ ...costs, attempts: attempts.map((a, i) => i === attempts.length - 1 ? { ...a, l0: locked.attempts[i]?.l0 } : a) }, locked) &&
    attempts.at(-1)?.l0 === (l0.result ?? "pending") && first_pass === (attempts[0]?.l0 === "pass") &&
    reworked === (r.task.attempt > 1), "efficiency.attempts");
  if (total_cost === null) requireMv(missing_reason, "efficiency.missing_reason");
  if (total_cost !== null) {
    const amounts = attempts.flatMap(a => [a.generation, a.render, a.delivery, a.other]);
    requireMv(amounts.every(x => x !== null) &&
      close(total_cost, amounts.reduce<number>((s, v) => s + Math.round(v! * 1e6), 0) / 1e6), "efficiency.total_cost");
  }
  if (cost_per_s !== null) requireMv(total_cost !== null &&
    close(cost_per_s, total_cost * 1000 / duration), "efficiency.cost_per_s");
  requireMv(close(wall_s, Object.values(e.critical_path_s).reduce((s, v) => s + v, 0)), "efficiency.wall_s");
  const values: Record<string, number | null> = {
    E01: total_cost, E02: cost_per_s, E03: wall_s, E04: Number(reworked), E05: Number(first_pass),
  };
  for (const a of r.l1?.atoms.filter(a => a.id.startsWith("E")) ?? []) {
    const expected = values[a.id];
    requireMv(expected == null ? a.raw_value === null && a.normalized_0_100 === null :
      typeof a.raw_value === "number" && close(a.raw_value, expected), a.id);
  }
  requireMv(unique(l0.checks) && unique(l0.events), "duplicate check / event");
  for (const c of l0.checks) {
    if (c.id === "G04" && c.observed.area_review !== undefined) {
      requireMv(["clear", "blocked", "pending"].includes(c.observed.area_review), "G04.area_review");
    }
    if (c.result === "pass") requireMv(c.action === "none" && !c.error_codes.length, c.id);
    else if (c.result === "fail") requireMv((c.action === "whole_fail" || c.action === "rework") && c.error_codes.length &&
      c.error_codes.every(code => l0.events.some(ev => ev.check_id === c.id && ev.code === code && ev.disposition === "open")), c.id);
    else requireMv(c.action === "hold" && c.error_codes.includes("E_EVIDENCE"), c.id);
  }
  // A short artifact can report missing footage through the end of the target.
  const eventLimit = Math.max(duration, target_duration_ms);
  for (const event of l0.events) {
    requireMv(event.start_ms < event.end_ms && event.end_ms <= eventLimit, "event range");
    if (event.disposition === "waived") requireMv(b.exceptions.some(ex => ex.id === event.exception_id &&
      event.check_id === "G03" && event.code === "E_" + ex.type.toUpperCase() &&
      ex.start_ms <= event.start_ms && ex.end_ms >= event.end_ms && event.end_ms - event.start_ms <= ex.limit_ms), "waiver");
  }
  const fail = l0.checks.some(c => c.result === "fail");
  const pending = l0.checks.some(c => c.result === null);
  requireMv(l0.status === (!fail && pending ? "pending" : "complete") &&
    l0.result === (fail ? "fail" : pending ? null : "pass") &&
    l0.action === (fail ? (l0.checks.some(c => c.action === "whole_fail") ? "whole_fail" : "rework")
      : pending ? "hold" : "none"), "l0");
  if (exitCode !== undefined) requireMv(exitCode === (fail ? 2 : pending ? 3 : 0), "AVS exit");
  if (l0.result === "pass") {
    requireMv(!l0.events.some(ev => ev.disposition === "open"), "open event");
    checkPass(r, b);
  }
  checkQuality(r);
  return r;
}
