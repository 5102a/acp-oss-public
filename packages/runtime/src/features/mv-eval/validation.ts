import { Ajv2020 } from "ajv/dist/2020.js";
import { readFileSync } from "node:fs";
import { PlatformError, MvEvalBundleV1, MvEvalRecordV1, type MvRegistration } from "@acp/contract";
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
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object") return "{" + Object.entries(value)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([k, v]) => JSON.stringify(k) + ":" + canonical(v)).join(",") + "}";
  requireMv(typeof value !== "number" || Number.isFinite(value), "finite number");
  return JSON.stringify(value);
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
export function checkBundle(raw: unknown) {
  requireMv(validateBundle(raw), "bundle" + validateBundle.errors?.[0]?.instancePath);
  const b = MvEvalBundleV1.parse(raw);
  requireMv(b.master.end_sample - b.master.start_sample === 1440000 &&
    b.beats.every(beat => beat.sample >= b.master.start_sample && beat.sample < b.master.end_sample) &&
    b.beats.some(beat => beat.required), "master/beats");
  requireMv(b.task.seed !== null || b.task.seed_reason, "task.seed_reason");
  requireMv(b.task.models.every(m => m.version !== "latest"), "task.models");
  requireMv([b.beats, b.lyrics, b.protected_regions, b.target_boxes, b.exceptions, b.efficiency.attempts].every(unique), "duplicate id");
  requireMv(same(b.exceptions.map(e => e.id).sort(), [...b.protocol.exception_ids].sort()), "protocol.exception_ids");
  for (const span of [...b.lyrics, ...b.target_boxes, ...b.protected_regions, ...b.exceptions]) {
    requireMv(span.start_ms < span.end_ms && span.end_ms <= 30000, "time range");
    if ("width" in span) requireMv(span.width > 0 && span.height > 0 &&
      span.x + span.width <= 1 && span.y + span.height <= 1, "box");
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
  const o = (k: number) => r.l0.checks.find(c => c.id === "G0" + k)!.observed;
  requireMv(o(0).hash_ok && o(0).segment_ok && o(0).decode_errors === 0, "G00");
  requireMv(o(1).required === b.beats.filter(v => v.required).length && o(1).missing === 0 &&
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
  requireMv(unique(l1.atoms), "l1.atoms");
  for (const a of l1.atoms) {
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
    requireMv(raw.events === raw.cuts + raw.motion && raw.matched_cuts <= raw.cuts &&
      raw.matched_motion <= raw.motion && raw.matched_cuts + raw.matched_motion <= raw.targets &&
      raw.weight_sum <= raw.matched_cuts + raw.matched_motion &&
      close(beat.normalized_0_100, 200 * raw.weight_sum / (raw.events + raw.targets)), "A01");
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
  requireMv(r.artifact.sha256 === reg.artifact_sha256 && same(r.task, b.task) &&
    same(r.protocol, b.protocol) && r.synthetic === b.synthetic, "sample / digest / protocol");
  const { attempts, first_pass, reworked, ...costs } = e;
  const locked = b.efficiency;
  requireMv(same({ ...costs, attempts: attempts.map((a, i) => i === attempts.length - 1 ? { ...a, l0: locked.attempts[i]?.l0 } : a),
    first_pass: locked.first_pass, reworked: locked.reworked }, locked) &&
    attempts.at(-1)?.l0 === (l0.result ?? "pending") && first_pass === (attempts[0]?.l0 === "pass") &&
    reworked === (r.task.attempt > 1), "efficiency.attempts");
  if (e.total_cost === null || e.wall_s === null) requireMv(e.missing_reason, "efficiency.missing_reason");
  if (e.total_cost !== null) {
    const amounts = attempts.flatMap(a => [a.generation, a.render, a.delivery, a.other]);
    requireMv(amounts.every(x => x !== null) &&
      close(e.total_cost, amounts.reduce<number>((s, v) => s + Math.round(v! * 1e6), 0) / 1e6), "efficiency.total_cost");
  }
  if (e.cost_per_s !== null) requireMv(e.total_cost !== null &&
    close(e.cost_per_s, e.total_cost * 1000 / r.artifact.duration_ms), "efficiency.cost_per_s");
  if (e.wall_s !== null) requireMv(e.critical_path_s &&
    close(e.wall_s, Object.values(e.critical_path_s).reduce((s, v) => s + v, 0)), "efficiency.wall_s");
  const values: Record<string, number | null> = {
    E01: e.total_cost, E02: e.cost_per_s, E03: e.wall_s, E04: Number(reworked), E05: Number(first_pass),
  };
  for (const a of r.l1.atoms.filter(a => a.id.startsWith("E"))) {
    const expected = values[a.id];
    requireMv(expected == null ? a.raw_value === null && a.normalized_0_100 === null :
      typeof a.raw_value === "number" && close(a.raw_value, expected), a.id);
  }
  requireMv(unique(l0.checks) && unique(l0.events), "duplicate check / event");
  const whole = (v: string) => ["whole_mv_fail", "whole_fail"].includes(v);
  const local = (v: string) => ["shot_track_rework", "rework"].includes(v);
  for (const c of l0.checks) {
    if (c.result === "pass") requireMv(c.action === "none" && !c.error_codes.length, c.id);
    else if (c.result === "fail") requireMv((whole(c.action) || local(c.action)) && c.error_codes.length &&
      c.error_codes.every(code => l0.events.some(ev => ev.check_id === c.id && ev.code === code && ev.disposition === "open")), c.id);
    else requireMv(c.action === "hold" && c.error_codes.includes("E_EVIDENCE"), c.id);
  }
  for (const event of l0.events) {
    requireMv(event.end_ms <= r.artifact.duration_ms && event.start_ms < event.end_ms, "event range");
    if (event.disposition === "waived") requireMv(b.exceptions.some(ex => ex.id === event.exception_id &&
      ex.check_id === event.check_id && ex.start_ms <= event.start_ms && ex.end_ms >= event.end_ms), "waiver");
  }
  const fail = l0.checks.some(c => c.result === "fail");
  const pending = l0.checks.length < 9 || l0.checks.some(c => c.result === null);
  requireMv(l0.status === (!fail && pending ? "pending" : "complete") &&
    l0.result === (fail ? "fail" : pending ? null : "pass") &&
    (fail ? (l0.checks.some(c => whole(c.action)) ? whole(l0.action) : local(l0.action))
      : l0.action === (pending ? "hold" : "none")), "l0");
  if (exitCode !== undefined) requireMv(exitCode === (fail ? 2 : pending ? 3 : 0), "AVS exit");
  if (l0.result === "pass") {
    requireMv(!l0.events.some(ev => ev.disposition === "open"), "open event");
    checkPass(r, b);
  }
  checkQuality(r);
  return r;
}
