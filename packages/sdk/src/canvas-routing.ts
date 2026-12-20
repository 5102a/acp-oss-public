import { readCanvasRouting, type CanvasRoutingPreferences } from "@acp/contract/canvas-routing";
export { CANVAS_EDGE_STYLES, DEFAULT_CANVAS_ROUTING, readCanvasRouting, type CanvasEdgeStyle, type CanvasRoutingPreferences } from "@acp/contract/canvas-routing";
export type RoutePoint = { x: number; y: number };
export type RouteObstacle = { id: string; x: number; y: number; width: number; height: number };
type Box = { left: number; right: number; top: number; bottom: number };
type Side = 'left' | 'right' | 'top' | 'bottom';
const CLEARANCE = 24;
const vector = (side: Side) => side === 'left' ? [-1, 0] : side === 'right' ? [1, 0] : side === 'top' ? [0, -1] : [0, 1];

/** Orthogonal visibility grid: every segment stays outside the padded node bodies. */
export function routeCanvasEdge(source: RoutePoint, target: RoutePoint, obstacles: RouteObstacle[], sourceSide: Side = 'right', targetSide: Side = 'left'): RoutePoint[] {
  const boxes: Box[] = obstacles.map(n => ({ left: n.x - CLEARANCE, right: n.x + n.width + CLEARANCE, top: n.y - CLEARANCE, bottom: n.y + n.height + CLEARANCE }));
  const stub = (point: RoutePoint, side: Side) => { const [x, y] = vector(side); return { x: point.x + x! * (CLEARANCE + 16), y: point.y + y! * (CLEARANCE + 16) }; };
  const start = stub(source, sourceSide), end = stub(target, targetSide);
  const simplify = (points: RoutePoint[]) => points.filter((p, i) => { const a = points[i - 1], b = points[i + 1]; return !a || !b || !((a.x === p.x && p.x === b.x) || (a.y === p.y && p.y === b.y)); });
  const clearSegment = (a: RoutePoint, b: RoutePoint) => !boxes.some(box => a.x === b.x ? a.x > box.left && a.x < box.right && Math.min(a.y, b.y) < box.bottom && Math.max(a.y, b.y) > box.top : a.y > box.top && a.y < box.bottom && Math.min(a.x, b.x) < box.right && Math.max(a.x, b.x) > box.left);
  for (const corner of [{ x: end.x, y: start.y }, { x: start.x, y: end.y }]) if (clearSegment(start, corner) && clearSegment(corner, end)) return simplify([source, start, corner, end, target]);
  const unique = (values: number[]) => [...new Set(values)].sort((a, b) => a - b);
  const xs = unique([start.x, end.x, ...boxes.flatMap(b => [b.left, b.right])]);
  const ys = unique([start.y, end.y, ...boxes.flatMap(b => [b.top, b.bottom])]);
  xs.unshift(xs[0]! - 40); xs.push(xs.at(-1)! + 40); ys.unshift(ys[0]! - 40); ys.push(ys.at(-1)! + 40);
  const intervals = (ranges: number[][]) => {
    const merged: number[][] = [];
    for (const range of ranges.sort((a, b) => a[0]! - b[0]!)) { const last = merged.at(-1); if (last && range[0]! < last[1]!) last[1] = Math.max(last[1]!, range[1]!); else merged.push([...range]); }
    return merged;
  };
  const horizontal = ys.map(y => intervals(boxes.filter(b => y > b.top && y < b.bottom).map(b => [b.left, b.right])));
  const vertical = xs.map(x => intervals(boxes.filter(b => x > b.left && x < b.right).map(b => [b.top, b.bottom])));
  const clear = (ranges: number[][], a: number, b: number) => { const lo = Math.min(a, b), hi = Math.max(a, b); return !ranges.some(([left, right]) => lo < right! && hi > left!); };
  const cols = xs.length, startIndex = ys.indexOf(start.y) * cols + xs.indexOf(start.x), endIndex = ys.indexOf(end.y) * cols + xs.indexOf(end.x);
  const point = (index: number): RoutePoint => ({ x: xs[index % cols]!, y: ys[Math.floor(index / cols)]! });
  const distance = (index: number) => { const p = point(index); return Math.abs(p.x - end.x) + Math.abs(p.y - end.y); };
  const costs = new Map<number, number>(), parents = new Map<number, number>();
  const heap: Array<{ state: number; cost: number; score: number }> = [];
  const push = (item: typeof heap[number]) => {
    heap.push(item); let i = heap.length - 1;
    while (i > 0) { const parent = (i - 1) >> 1; if (heap[parent]!.score <= item.score) break; heap[i] = heap[parent]!; i = parent; } heap[i] = item;
  };
  const pop = () => {
    const first = heap[0]!, last = heap.pop()!;
    if (heap.length) { let i = 0; while (i * 2 + 1 < heap.length) { let child = i * 2 + 1; if (child + 1 < heap.length && heap[child + 1]!.score < heap[child]!.score) child++; if (heap[child]!.score >= last.score) break; heap[i] = heap[child]!; i = child; } heap[i] = last; }
    return first;
  };
  for (const direction of [0, 1]) { const state = startIndex * 2 + direction; costs.set(state, 0); push({ state, cost: 0, score: distance(startIndex) }); }
  let found: number | undefined;
  while (heap.length) {
    const current = pop(); if (current.cost !== costs.get(current.state)) continue;
    const index = Math.floor(current.state / 2), direction = current.state % 2, x = index % cols, y = Math.floor(index / cols);
    if (index === endIndex) { found = current.state; break; }
    for (const [nx, ny, dir] of [[x - 1, y, 0], [x + 1, y, 0], [x, y - 1, 1], [x, y + 1, 1]]) {
      if (nx! < 0 || nx! >= cols || ny! < 0 || ny! >= ys.length) continue;
      if (dir === 0 ? !clear(horizontal[y]!, xs[x]!, xs[nx!]!) : !clear(vertical[x]!, ys[y]!, ys[ny!]!)) continue;
      const nextIndex = ny! * cols + nx!, nextState = nextIndex * 2 + dir!;
      const a = point(index), b = point(nextIndex), cost = current.cost + Math.abs(a.x - b.x) + Math.abs(a.y - b.y) + (direction === dir ? 0 : 24);
      if (cost >= (costs.get(nextState) ?? Infinity)) continue;
      costs.set(nextState, cost); parents.set(nextState, current.state); push({ state: nextState, cost, score: cost + distance(nextIndex) });
    }
  }
  if (found === undefined) return [];
  const path: RoutePoint[] = [];
  for (let state: number | undefined = found; state !== undefined; state = parents.get(state)) path.push(point(Math.floor(state / 2)));
  path.reverse();
  return simplify([source, ...path, target]);
}
export function canvasRoutePath(points: RoutePoint[]): string { return points.map((p, i) => (i ? 'L' : 'M') + p.x + ',' + p.y).join(' '); }

function smoothRoutePath(points: RoutePoint[], cubic = false): string {
  if (!points.length) return '';
  let path = 'M' + points[0]!.x + ',' + points[0]!.y;
  for (let i = 1; i < points.length - 1; i++) {
    const a = points[i - 1]!, b = points[i]!, c = points[i + 1]!;
    const before = Math.hypot(b.x - a.x, b.y - a.y), after = Math.hypot(c.x - b.x, c.y - b.y);
    if (!before || !after || (b.x - a.x) * (c.y - b.y) === (b.y - a.y) * (c.x - b.x)) { path += ' L' + b.x + ',' + b.y; continue; }
    // The radius stays inside the router's padded corridor, including concave obstacle corners.
    const radius = Math.min(cubic ? 20 : 12, before / 2, after / 2);
    const start = { x: b.x + (a.x - b.x) / before * radius, y: b.y + (a.y - b.y) / before * radius };
    const end = { x: b.x + (c.x - b.x) / after * radius, y: b.y + (c.y - b.y) / after * radius };
    path += ' L' + start.x + ',' + start.y;
    path += cubic ? ' C' + (start.x + (b.x - start.x) * 2/3) + ',' + (start.y + (b.y - start.y) * 2/3) + ' ' + (end.x + (b.x - end.x) * 2/3) + ',' + (end.y + (b.y - end.y) * 2/3) + ' ' + end.x + ',' + end.y : ' Q' + b.x + ',' + b.y + ' ' + end.x + ',' + end.y;
  }
  const last = points.at(-1)!; return path + ' L' + last.x + ',' + last.y;
}

function curveClear(points: RoutePoint[], obstacles: RouteObstacle[], depth = 0): boolean {
  const left = Math.min(...points.map(p => p.x)), right = Math.max(...points.map(p => p.x));
  const top = Math.min(...points.map(p => p.y)), bottom = Math.max(...points.map(p => p.y));
  const nearby = obstacles.filter(n => right > n.x && left < n.x + n.width && bottom > n.y && top < n.y + n.height);
  if (!nearby.length) return true;
  if (depth === 12 || Math.max(right - left, bottom - top) < .25) return false;
  const middle = (a: RoutePoint, b: RoutePoint) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
  const [a, b, c, d] = points as [RoutePoint, RoutePoint, RoutePoint, RoutePoint];
  const ab = middle(a,b), bc = middle(b,c), cd = middle(c,d), abc = middle(ab,bc), bcd = middle(bc,cd), center = middle(abc,bcd);
  return curveClear([a,ab,abc,center], nearby, depth+1) && curveClear([center,bcd,cd,d], nearby, depth+1);
}

export function canvasEdgePath(source: RoutePoint, target: RoutePoint, obstacles: RouteObstacle[], preferences: Partial<CanvasRoutingPreferences> = {}, sourceSide: Side = 'right', targetSide: Side = 'left'): string {
  const { edge_style, avoid_nodes } = readCanvasRouting(preferences);
  if (edge_style === 'straight' && (!avoid_nodes || curveClear([source,source,target,target], obstacles))) return canvasRoutePath([source,target]);
  if (edge_style === 'bezier') {
    const [sx,sy] = vector(sourceSide), [tx,ty] = vector(targetSide);
    const offset = Math.max(40, Math.abs(target.x-source.x) * .5 + Math.abs(target.y-source.y) * .1);
    const a = { x: source.x + sx! * offset, y: source.y + sy! * offset }, b = { x: target.x + tx! * offset, y: target.y + ty! * offset };
    if (!avoid_nodes || curveClear([source,a,b,target], obstacles)) return 'M'+source.x+','+source.y+' C'+a.x+','+a.y+' '+b.x+','+b.y+' '+target.x+','+target.y;
  }
  let points: RoutePoint[];
  if (avoid_nodes) points = routeCanvasEdge(source,target,obstacles,sourceSide,targetSide);
  else {
    const [sx,sy] = vector(sourceSide), [tx,ty] = vector(targetSide);
    const a = { x: source.x + sx! * 40, y: source.y + sy! * 40 }, b = { x: target.x + tx! * 40, y: target.y + ty! * 40 };
    points = sourceSide === 'left' || sourceSide === 'right' ? [source,a,{ x: (a.x+b.x)/2, y:a.y },{ x:(a.x+b.x)/2,y:b.y },b,target] : [source,a,{ x:a.x,y:(a.y+b.y)/2 },{ x:b.x,y:(a.y+b.y)/2 },b,target];
  }
  return edge_style === 'orthogonal' || edge_style === 'straight' ? canvasRoutePath(points) : smoothRoutePath(points, edge_style === 'bezier');
}
