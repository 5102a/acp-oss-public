import { randomBytes, randomUUID } from "node:crypto";
import { MV_FAILURES, MV_MATRIX_MIN_CONTRAST, mvMatrixLyricContrast, type MvEvalRecordV1, type MvPair, type MvRegistration, type MvReview } from "@acp/contract";
import { bradleyTerry, ownerScore, pareto, randomSequence, ring } from "./math.ts";
import { requireMv } from "./validation.ts";

export interface Sample extends MvRegistration {
  /** Set only by the internal matrix producer, never by a public registration payload. */
  matrix_batch_id?: string;
  blind_id: string;
  preview_id: string;
  record?: MvEvalRecordV1;
  review?: MvReview;
  stopped?: { id: "SAFE01"; start_ms: number; end_ms: number };
  decision?: string;
}
interface Pair {
  pair_id: string;
  i: number;
  j: number;
  first: number;
  left: number;
  vote?: MvPair;
  y?: number | null;
}
export interface Session {
  session_id: string;
  seed: number;
  samples: Sample[];
  pairs?: Pair[];
  snapshot_event?: string;
}
export function newSession(): Session {
  return { session_id: randomUUID(), seed: randomBytes(4).readUInt32LE(), samples: [] };
}
export function ready(s: Session) {
  return s.samples.length === s.samples[0]?.batch_size && s.samples.every(sample => sample.record);
}
export function matrixContrastRework(sample: Sample): boolean {
  if (!sample.matrix_batch_id || !sample.record) return false;
  const contrast = mvMatrixLyricContrast(sample.record);
  return contrast !== null && contrast < MV_MATRIX_MIN_CONTRAST;
}
const passed = (sample: Sample) => sample.record?.l0.result === "pass" && !matrixContrastRework(sample);
const safe = (sample: Sample) => passed(sample) && !sample.stopped && !sample.review?.failures.some(f => f.id === "SAFE01");
export const blocked = (sample: Sample) => !safe(sample) || !sample.review ||
  sample.review.failures.some(f => MV_FAILURES[f.id][1] !== "minor") ||
  sample.record!.l0.events.some(e => e.disposition === "open");

function shuffle<T>(items: T[], random: () => number) {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [items[i], items[j]] = [items[j]!, items[i]!];
  }
  return items;
}
// Random blind IDs fix the single-review order. A separate seeded permutation
// fixes graph nodes independently of that order and the order of registration.
function singles(s: Session) {
  return s.samples.filter(safe).sort((a, b) => a.blind_id < b.blind_id ? -1 : 1);
}
function nodes(s: Session) {
  return shuffle(singles(s), randomSequence(s.seed));
}
function makeSchedule(s: Session) {
  const n = nodes(s).length, random = randomSequence(s.seed ^ 0x55555555);
  const edges = ring(n).map(([i, j], k) => ({
    i, j, pair_id: randomUUID(), first: k < n || random() < .5 ? i : j,
    left: random() < .5 ? i : j,
  }));
  // Separate screen position from presentation order. For ten entries each
  // appears on the left once or twice and the first clip is left 7 or 8 times.
  if (n >= 4) {
    const orientations = 2 ** edges.length, offset = Math.floor(random() * orientations);
    for (let k = 0; k < orientations; k++) {
      const mask = (k + offset) % orientations;
      const left = edges.map((e, bit) => mask & (1 << bit) ? e.i : e.j);
      const both = edges.filter((e, index) => e.first === left[index]).length;
      if (Math.abs(2 * both - edges.length) > 1) continue;
      if (!Array.from({ length: n }, (_, i) => {
        const degree = edges.filter(e => e.i === i || e.j === i).length;
        return Math.abs(2 * left.filter(x => x === i).length - degree) <= 1;
      }).every(Boolean)) continue;
      edges.forEach((edge, index) => { edge.left = left[index]!; });
      break;
    }
  }
  if (n % 2 || n < 4) return edges;
  const result: Pair[] = [];
  for (const group of [edges.slice(0, n).filter((_, k) => !(k % 2)),
    edges.slice(0, n).filter((_, k) => k % 2), edges.slice(n)]) {
    shuffle(group, random);
    const last = result.at(-1);
    if (last) {
      const k = group.findIndex(e => ![e.i, e.j].includes(last.i) && ![e.i, e.j].includes(last.j));
      if (k > 0) [group[0], group[k]] = [group[k]!, group[0]!];
    }
    result.push(...group);
  }
  return result;
}
function replenish(s: Session) {
  const n = nodes(s).length, pairs = s.pairs!;
  if (pairs.some(p => !p.vote)) return;
  const degree = Array<number>(n).fill(0);
  for (const p of pairs) if (p.y != null) { degree[p.i]!++; degree[p.j]!++; }
  const options = degree.flatMap((a, i) => degree.map((b, j) => ({ i, j, a, b })))
    .filter(({ i, j, a, b }) => i < j && Math.min(a, b) < 3 && !pairs.some(p =>
      (p.i === i && p.j === j) || (p.i === j && p.j === i)));
  const next = options.sort((a, b) => a.a + a.b - b.a - b.b)[0];
  if (next) pairs.push({ pair_id: randomUUID(), i: next.i, j: next.j, first: next.i, left: next.j });
}
export function blindItem(s: Session) {
  requireMv(ready(s) && !s.snapshot_event, "session", 409);
  const session_id = s.session_id, single = singles(s).find(sample => !sample.review);
  if (single) return { stage: "review", session_id, blind_id: single.blind_id } as const;
  const pair = s.pairs?.find(p => !p.vote);
  if (pair) {
    const order = nodes(s);
    return { stage: "pair", session_id, pair_id: pair.pair_id,
      first: order[pair.first]!.blind_id, second: order[pair.i + pair.j - pair.first]!.blind_id,
      first_side: pair.first === pair.left ? "left" : "right",
      number: s.pairs!.indexOf(pair) + 1, total: s.pairs!.length } as const;
  }
  return { stage: "sealed", session_id } as const;
}

export function sealReview(s: Session, review: MvReview | { blind_id: string; stop_ms: number }) {
  const current = blindItem(s);
  requireMv(current.stage === "review" && current.blind_id === review.blind_id, "blind_id", 409);
  const sample = s.samples.find(v => v.blind_id === current.blind_id)!;
  const artifact = sample.record!.artifact;
  requireMv(artifact && "duration_ms" in artifact, "review artifact");
  const duration = artifact.duration_ms;
  if ("stop_ms" in review) {
    requireMv(review.stop_ms < duration, "stop_ms");
    sample.stopped = { id: "SAFE01", start_ms: review.stop_ms, end_ms: review.stop_ms + 1 };
  } else {
    requireMv(review.failures.every(f => f.start_ms < f.end_ms && f.end_ms <= duration), "failures.time");
    sample.review = review;
  }
  if (singles(s).every(sample => sample.review)) s.pairs = makeSchedule(s);
}
export function sealPair(s: Session, vote: MvPair) {
  const current = blindItem(s);
  requireMv(current.stage === "pair" && vote.pair_id === current.pair_id, "pair_id", 409);
  const pair = s.pairs!.find(p => p.pair_id === vote.pair_id)!;
  pair.vote = vote;
  pair.y = vote.choice === "skip" ? null : vote.choice === "tie" || vote.choice === "both_bad" ? .5 :
    Number((vote.choice === "left") === (pair.i === pair.left));
  replenish(s);
}

export function snapshot(s: Session, snapshot_id: string) {
  requireMv(blindItem(s).stage === "sealed", "unsealed", 409);
  const order = nodes(s), edges = (s.pairs ?? []).filter(p => p.y != null).map(p => ({ i: p.i, j: p.j, y: p.y! }));
  // Simulate in the frozen ring / diameter order irrespective of playback order.
  const schedule = ring(order.length);
  const index = (e: { i: number; j: number }) => {
    const k = schedule.findIndex(([i, j]) => i === e.i && j === e.j);
    return k < 0 ? schedule.length : k;
  };
  const bt = bradleyTerry(order.length, edges.sort((a, b) => index(a) - index(b)));
  const points = order.map((sample, k) => {
    const { task, efficiency, l1, calibration, attribution } = sample.record!;
    requireMv(l1, "ranked L1");
    const review = sample.review!, H = ownerScore(review.scores), Qcal = calibration.calibrated_score;
    const failures = review.failures.map(f => ({ ...f, severity: MV_FAILURES[f.id][1], module: MV_FAILURES[f.id][2] }));
    return {
      sample_id: task.sample_id, direction_id: task.direction_id, direction: task.direction, mode: task.mode,
      models: task.models, attempt: task.attempt, prior_sample_id: task.prior_sample_id,
      artifact_sha256: sample.artifact_sha256, preview_id: sample.preview_id,
      H, W: review.scores.W, Q: l1.offline_score, Qcal, delta: Qcal === null ? null : H - Qcal,
      cost: efficiency.total_cost, wall_s: efficiency.wall_s, attempts: efficiency.attempts,
      first_pass: efficiency.first_pass, reworked: efficiency.reworked,
      bt: bt.rows[k]!, opponents: edges.filter(e => e.i === k || e.j === k).length,
      atoms: l1.atoms, failures, blocked: blocked(sample), overtime: review.elapsed_s > 120,
      attribution: [...failures.map((f, i) => ({ source: "owner" as const, ref: f.id, priority: i + 1, action: "复核" + f.module })), ...attribution],
    };
  });
  const rows = points.map(p => ({ ...p, frontier: pareto(points, p) }))
    .sort((a, b) => (a.bt.rank ?? 0) - (b.bt.rank ?? 0));
  const exceptions = s.samples.filter(sample => !safe(sample)).map(sample => {
    const { task, l0, attribution } = sample.record!;
    return { sample_id: task.sample_id, direction_id: task.direction_id, direction: task.direction,
      artifact_sha256: sample.artifact_sha256, mode: task.mode, models: task.models,
      action: matrixContrastRework(sample) && l0.result === "pass" ? "rework" as const
        : passed(sample) ? "whole_fail" as const : l0.action, events: l0.events, attribution,
      failures: sample.stopped ? [sample.stopped] : sample.review?.failures ?? [] };
  });
  const first = s.samples[0]!.record!;
  return {
    snapshot_id, synthetic: first.synthetic, segment_id: first.task.segment_id,
    protocol_version: first.protocol.protocol_version, calibration_version: first.calibration.calibration_version,
    currency: first.efficiency.currency, rows, exceptions,
    counts: {
      pending: exceptions.filter(e => e.action === "hold").length + rows.filter(r => r.Q === null).length,
      returned: exceptions.filter(e => e.action === "whole_fail").length,
      rework: exceptions.filter(e => e.action === "rework").length + rows.filter(r => r.blocked).length,
    },
    disagreements: rows.filter(p => p.delta !== null).sort((a, b) => Math.abs(b.delta!) - Math.abs(a.delta!))
      .map(p => ({ sample_id: p.sample_id, delta: p.delta! })),
    bt, warnings: [
      ...(bt.reason ? [bt.reason] : []),
      ...(rows.some(r => r.cost === null) ? ["missing_cost"] : []),
      ...(rows.some(r => r.wall_s === null) ? ["missing_time"] : []),
      ...(rows.some(r => r.opponents < Math.min(3, rows.length - 1)) ? ["few_opponents"] : []),
      ...(rows.length && rows.every(r => r.H < 75) ? ["below_threshold"] : []),
    ],
  };
}
