import type { MvEvalRecordV1, MvReview } from "@acp/contract/video";

export const prior = { R: .25, E: .15, T: .2, V: .2, L: .2 };
export function ownerScore({ V, R, L, N, W }: MvReview["scores"]) {
  return (20 * V + 25 * R + 15 * L + 15 * N + 25 * W - 100) / 4;
}

export function offlineScore(atoms: NonNullable<MvEvalRecordV1["l1"]>["atoms"]) {
  const values = new Map(atoms.map(a => [a.id, a.normalized_0_100]));
  const get = (id: string) => {
    const value = values.get(id);
    if (value == null) throw Error("Missing atom " + id);
    return value;
  };
  const g = Math.min(get("U01"), get("U02")) / 100;
  const box = get("U03"), sharp = get("A06");
  const groups = {
    R: get("A01"), E: get("A02"),
    T: Math.min(.5 * get("A03") + .25 * get("A04") + .25 * get("A05"), 100 * g, 40 + .6 * sharp),
    V: .4 * sharp + .3 * get("A07") + .3 * get("A08"),
    L: Math.min(.5 * get("A09") + .3 * get("A10") + .2 * get("A11"), box),
  };
  const cap = Math.min(100, 55 + 45 * g, 60 + .4 * sharp, 60 + .4 * box);
  const Q = Math.min(cap, Object.entries(prior).reduce((sum, [k, w]) => sum + groups[k as keyof typeof groups] * w, 0));
  return { groups, g, cap, Q };
}

export type Edge = { i: number; j: number; y: number };
export function ring(n: number): [number, number][] {
  if (n < 2) return [];
  if (n === 2) return [[0, 1]];
  const edges: [number, number][] = Array.from({ length: n }, (_, i) => [i, (i + 1) % n]);
  if (n > 3) for (let i = 0; i < Math.ceil(n / 2); i++) edges.push([i, i + Math.floor(n / 2)]);
  return edges;
}
export function randomSequence(seed: number) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}
const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));
const round = (x: number) => Number(x.toFixed(2));
function fit(n: number, edges: Edge[], lambda = 1) {
  const theta = Array<number>(n).fill(0), gradient = [...theta];
  const degree = Math.max(...theta.map((_, k) => edges.filter(e => e.i === k || e.j === k).length));
  // Bound the step for denser replacement schedules and the sensitivity runs.
  const step = Math.min(.4, 1.5 / (lambda + degree / 2));
  for (let iter = 0; iter < 1000; iter++) {
    for (let k = 0; k < n; k++) gradient[k] = theta[k]! * lambda;
    for (const { i, j, y } of edges) {
      const d = sigmoid(theta[i]! - theta[j]!) - y;
      gradient[i]! += d;
      gradient[j]! -= d;
    }
    if (Math.max(...gradient.map(Math.abs)) < 1e-10) return theta;
    for (let k = 0; k < n; k++) theta[k]! -= step * gradient[k]!;
  }
  return null;
}
function ranks(theta: number[]) {
  return theta.map(t => 1 + theta.reduce((sum, x) => sum + (x - t > 1e-8 ? 1 : Math.abs(x - t) <= 1e-8 ? .5 : 0), -.5));
}
function interval(values: number[]): [number, number] | null {
  values.sort((a, b) => a - b);
  if (!values.length || values.at(-1)! - values[0]! < 1e-8) return null;
  function quantile(q: number) {
    const p = q * (values.length - 1), lo = Math.floor(p);
    return round(values[lo]! + (p - lo) * (values[Math.ceil(p)]! - values[lo]!));
  }
  return [quantile(.025), quantile(.975)];
}

export function bradleyTerry(n: number, edges: Edge[]) {
  const config = { bootstrap: "fixed_parametric", seed: 20261230, lambda: 1, draws: 2000 } as const;
  const indices = Array.from({ length: n }, (_, i) => i);
  const pairs = indices.flatMap(i => indices.slice(i + 1).map(j => ({ i, j })));
  const unavailable = (reason: string) => ({
    ...config, reason, differences: [],
    rows: indices.map(node => ({ node, score: null, rank: null, ci95: null, rank_ci95: null, sensitivity: null })),
  });
  const visited = new Set([0]);
  for (const k of visited) for (const { i, j } of edges) {
    if (k === i) visited.add(j);
    if (k === j) visited.add(i);
  }
  if (visited.size !== n || n < 2) return unavailable("disconnected");
  const q = edges.filter(e => e.y === .5).length / edges.length;
  if (q === 1) return unavailable("all_ties");
  const theta = fit(n, edges), low = fit(n, edges, .5), high = fit(n, edges, 2);
  if (!theta || !low || !high) return unavailable("non_convergence");
  const rank = ranks(theta), rLow = ranks(low), rHigh = ranks(high);
  const uniform = randomSequence(config.seed);
  const thresholds = edges.map(({ i, j }) => {
    const p = sigmoid(theta[i]! - theta[j]!);
    const half = Math.min(q / 2, p, 1 - p);
    return { win: p - half, tie: p + half };
  });
  const draws: { theta: number[]; ranks: number[] }[] = [];
  for (let draw = 0; draw < config.draws; draw++) {
    const simulated = edges.map(({ i, j }, k) => {
      const u = uniform(), { win, tie } = thresholds[k]!;
      return { i, j, y: u < win ? 1 : u < tie ? .5 : 0 };
    });
    const fitted = fit(n, simulated);
    if (!fitted) return unavailable("non_convergence");
    draws.push({ theta: fitted, ranks: ranks(fitted) });
  }
  const rows = theta.map((t, node) => ({
    node, score: round(100 * sigmoid(t)), rank: rank[node]!,
    ci95: interval(draws.map(d => 100 * sigmoid(d.theta[node]!))),
    rank_ci95: interval(draws.map(d => d.ranks[node]!)),
    sensitivity: [rLow[node]!, rHigh[node]!],
  }));
  const differences = pairs.map(({ i, j }) => ({
    i, j, ci95: interval(draws.map(d => d.theta[i]! - d.theta[j]!)),
  }));
  const reason = rows.some(row => !row.ci95 || !row.rank_ci95) ? "degenerate" : null;
  return { ...config, rows, differences, reason };
}

interface Point { sample_id: string; H: number; cost: number | null; wall_s: number | null }
export function pareto(points: Point[], p: Point) {
  if (p.cost === null || p.wall_s === null) return null;
  function dominators(time: boolean) {
    return points.filter(other => other.cost !== null && other.wall_s !== null &&
      other.H >= p.H && other.cost <= p.cost! && (!time || other.wall_s <= p.wall_s!) &&
      (other.H > p.H || other.cost < p.cost! || (time && other.wall_s < p.wall_s!)))
      .map(other => other.sample_id);
  }
  return { d2: dominators(false), d3: dominators(true) };
}
