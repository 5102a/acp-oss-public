import { CANVAS_LAYOUT_MODES, type CanvasLayoutMode } from "@acp/contract/canvas-layout";
export { CANVAS_LAYOUT_MODES, type CanvasLayoutMode };

export type LayoutNode = { id: string; position: { x: number; y: number }; type?: string; width?: number; height?: number; measured?: { width?: number; height?: number }; style?: { width?: unknown; height?: unknown }; data: Record<string, unknown> };
type Node = LayoutNode;
export type LayoutEdge = { source: string; target: string };
type Edge = LayoutEdge;

// Includes the external port labels, 24px handles and selection outline.
const GAP_X = 280;
const GAP_Y = 48;
const PORT_PITCH = 32;

export function minimumNodeHeight(data: Node["data"]): number {
  if (data.kind === "comfy") {
    const widgets = (data.widgetsValues as unknown[] | undefined)?.length ?? 0;
    const cases = data.case_images || (data.properties as Record<string, unknown> | undefined)?.case_images;
    return Math.max(120, 72 + ((data.inputs as unknown[] | undefined)?.length ?? 0) * 20 + ((data.outputs as unknown[] | undefined)?.length ?? 0) * 20 + (widgets ? 24 + Math.min(4, widgets) * 22 + (widgets > 4 ? 18 : 0) : 0) + (cases ? 40 : 0));
  }
  const node = data.node as { ports?: { direction: string }[] } | undefined;
  const ports = node?.ports ?? [];
  return Math.max(160, 96 + Math.max(ports.filter(p => p.direction === "in").length, ports.filter(p => p.direction === "out").length) * PORT_PITCH);
}

export function canvasNodeSize(node: Node) {
  const dimension = (values: unknown[], fallback: number) => Math.max(fallback, ...values.filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0));
  return {
    width: dimension([node.style?.width, node.width, node.measured?.width], 220),
    height: dimension([node.style?.height, node.height, node.measured?.height], minimumNodeHeight(node.data)),
  };
}

export function sizeCanvasNodes<T extends Node>(nodes: T[]): T[] {
  return nodes.map(node => {
    const minimum = minimumNodeHeight(node.data);
    if (Number(node.style?.height ?? node.height ?? node.measured?.height ?? 0) >= minimum) return node;
    return { ...node, height: undefined, measured: undefined, style: { ...node.style, height: minimum },
      data: node.data.kind === "comfy" ? { ...node.data, size: { width: Number(node.style?.width ?? node.width ?? node.measured?.width ?? 220), height: minimum } } : node.data };
  });
}

export function nodesOverlap(a: Node, b: Node): boolean {
  const sa = canvasNodeSize(a), sb = canvasNodeSize(b);
  return a.position.x < b.position.x + sb.width + GAP_X && a.position.x + sa.width + GAP_X > b.position.x &&
    a.position.y < b.position.y + sb.height + GAP_Y && a.position.y + sa.height + GAP_Y > b.position.y;
}

/** Keep valid manual positions. Resolve moved/new nodes last, leaving their neighbours in place. */
export function avoidNodeOverlap<T extends Node>(input: T[], moving: ReadonlySet<string> = new Set()): T[] {
  const nodes = sizeCanvasNodes(input), placed: T[] = [], result = new Map<string, T>();
  for (const node of [...nodes.filter(n => !moving.has(n.id)), ...nodes.filter(n => moving.has(n.id))]) {
    let next = node;
    if (placed.some(other => nodesOverlap(next, other))) {
      const size = canvasNodeSize(node), origin = node.position;
      const candidates = placed.flatMap(other => {
        const occupied = canvasNodeSize(other);
        return [
          { x: other.position.x + occupied.width + GAP_X, y: origin.y },
          { x: other.position.x - size.width - GAP_X, y: origin.y },
          { x: origin.x, y: other.position.y + occupied.height + GAP_Y },
          { x: origin.x, y: other.position.y - size.height - GAP_Y },
        ];
      }).sort((a, b) => Math.hypot(a.x - origin.x, a.y - origin.y) - Math.hypot(b.x - origin.x, b.y - origin.y));
      // The outermost edge always supplies a free candidate, even on a crowded canvas.
      const position = candidates.find(position => placed.every(other => !nodesOverlap({ ...node, position }, other)))!;
      next = { ...node, position };
    }
    placed.push(next); result.set(next.id, next);
  }
  return input.map(node => result.get(node.id)!);
}

function nodeGroup(node: Node): string {
  const graph = node.data.node as { kind?: string; type_id?: string; params?: { type_id?: string } } | undefined;
  return String(graph?.type_id ?? graph?.params?.type_id ?? node.data.comfyType ?? graph?.kind ?? node.type ?? "node");
}

/** Topological layers first; types within a layer stay together. Cycles form one layer. */
function orderedGroups(nodes: Node[], edges: Edge[]) {
  const byId = new Map(nodes.map(node => [node.id, node]));
  const children = new Map(nodes.map(node => [node.id, new Set<string>()]));
  const neighbours = new Map(nodes.map(node => [node.id, new Set<string>()]));
  for (const edge of edges) if (byId.has(edge.source) && byId.has(edge.target) && edge.source !== edge.target) {
    children.get(edge.source)!.add(edge.target);
    neighbours.get(edge.source)!.add(edge.target); neighbours.get(edge.target)!.add(edge.source);
  }
  // Iterative DFS finish order and reverse traversal find strongly connected components without recursion limits.
  const visited = new Set<string>(), finish: string[] = [];
  for (const node of nodes) {
    const stack: Array<[string, boolean]> = [[node.id, false]];
    while (stack.length) {
      const [id, done] = stack.pop()!;
      if (done) { finish.push(id); continue; }
      if (visited.has(id)) continue;
      visited.add(id); stack.push([id, true]);
      for (const child of children.get(id)!) if (!visited.has(child)) stack.push([child, false]);
    }
  }
  const parents = new Map(nodes.map(n => [n.id, [] as string[]]));
  for (const [id, list] of children) for (const child of list) parents.get(child)!.push(id);
  const component = new Map<string, number>(); let count = 0;
  for (const start of finish.reverse()) {
    if (component.has(start)) continue;
    const stack = [start]; component.set(start, count);
    while (stack.length) for (const parent of parents.get(stack.pop()!)!) if (!component.has(parent)) { component.set(parent, count); stack.push(parent); }
    count++;
  }
  const degrees = Array(count).fill(0), depths = Array(count).fill(0), next = Array.from({ length: count }, () => new Set<number>());
  for (const [id, list] of children) for (const child of list) {
    const a = component.get(id)!, b = component.get(child)!;
    if (a !== b && !next[a]!.has(b)) { next[a]!.add(b); degrees[b]++; }
  }
  const queue = degrees.flatMap((degree, i) => degree === 0 ? [i] : []);
  for (let i = 0; i < queue.length; i++) for (const child of next[queue[i]!]!) {
    depths[child] = Math.max(depths[child], depths[queue[i]!] + 1);
    if (--degrees[child] === 0) queue.push(child);
  }
  const island = new Map<string, number>(); let islandCount = 0;
  for (const node of nodes) if (!island.has(node.id)) {
    const stack = [node.id]; island.set(node.id, islandCount);
    while (stack.length) for (const neighbour of neighbours.get(stack.pop()!)!) if (!island.has(neighbour)) { island.set(neighbour, islandCount); stack.push(neighbour); }
    islandCount++;
  }
  for (const node of nodes) if (!neighbours.get(node.id)!.size) island.set(node.id, islandCount);
  const sequence = (node: Node) => { const order = (node.data.raw as { order?: number } | undefined)?.order; return typeof order === "number" && Number.isFinite(order) ? order : 0; };
  const ordered = [...nodes].sort((a, b) => island.get(a.id)! - island.get(b.id)! || depths[component.get(a.id)!] - depths[component.get(b.id)!] || nodeGroup(a).localeCompare(nodeGroup(b)) || sequence(a) - sequence(b) || a.id.localeCompare(b.id));
  const groups: Node[][] = []; let previous = "";
  for (const node of ordered) {
    const key = JSON.stringify([island.get(node.id), depths[component.get(node.id)!], nodeGroup(node)]);
    if (key !== previous) { groups.push([]); previous = key; }
    groups.at(-1)!.push(node);
  }
  const order = new Map(ordered.map((n, i) => [n.id, i]));
  const center = (node: Node) => { const incoming = parents.get(node.id)!; return incoming.length ? incoming.reduce((sum, id) => sum + order.get(id)!, 0) / incoming.length : order.get(node.id)!; };
  for (const group of groups) {
    group.sort((a, b) => sequence(a) - sequence(b) || center(a) - center(b) || a.id.localeCompare(b.id));
    const first = Math.min(...group.map(n => order.get(n.id)!));
    group.forEach((n, index) => order.set(n.id, first + index));
  }
  return { groups, island, children, depth: new Map(nodes.map(node => [node.id, depths[component.get(node.id)!] as number])) };
}

type LayoutBlock = { nodes: Node[]; width: number; height: number };
type SizeMap = ReadonlyMap<string, { width: number; height: number }>;

function block(nodes: Node[], sizes: SizeMap): LayoutBlock {
  const left = Math.min(...nodes.map(n => n.position.x)), top = Math.min(...nodes.map(n => n.position.y));
  const normalized = nodes.map(n => ({ ...n, position: { x: Math.round(n.position.x - left), y: Math.round(n.position.y - top) } }));
  return { nodes: normalized, width: Math.max(...normalized.map(n => n.position.x + sizes.get(n.id)!.width)), height: Math.max(...normalized.map(n => n.position.y + sizes.get(n.id)!.height)) };
}

function grid(nodes: Node[], columns: number, sizes: SizeMap): LayoutBlock {
  const width = Math.max(...nodes.map(n => sizes.get(n.id)!.width)), height = Math.max(...nodes.map(n => sizes.get(n.id)!.height));
  return block(nodes.map((n, i) => ({ ...n, position: { x: i % columns * (width + GAP_X), y: Math.floor(i / columns) * (height + GAP_Y) } })), sizes);
}

/** Pack whole connected modules; fold adjacent sections locally instead of jumping across the canvas. */
function pack(blocks: LayoutBlock[], limit: number, sizes: SizeMap, fold = false): LayoutBlock {
  const rows: LayoutBlock[][] = [[]]; let width = 0;
  for (const item of blocks) {
    if (width && width + item.width > limit) { rows.push([]); width = 0; }
    rows.at(-1)!.push(item); width += item.width + GAP_X;
  }
  const maxWidth = Math.max(...rows.map(row => row.reduce((sum, item) => sum + item.width + GAP_X, -GAP_X)));
  const result: Node[] = []; let y = 0;
  rows.forEach((row, index) => {
    const reverse = fold && index % 2 === 1; let x = reverse ? maxWidth : 0;
    for (const item of row) {
      if (reverse) x -= item.width;
      result.push(...item.nodes.map(n => ({ ...n, position: { x: x + n.position.x, y: y + n.position.y } })));
      x += reverse ? -GAP_X : item.width + GAP_X;
    }
    y += Math.max(...row.map(item => item.height)) + GAP_Y * 2;
  });
  return block(result, sizes);
}

function layered(nodes: Node[], depth: ReadonlyMap<string, number>, children: ReadonlyMap<string, Set<string>>, limit: number, sizes: SizeMap): LayoutBlock {
  const ranks = new Map<number, Node[]>();
  for (const node of nodes) { const rank = depth.get(node.id)!; if (!ranks.has(rank)) ranks.set(rank, []); ranks.get(rank)!.push(node); }
  const columns = [...ranks.values()].map(rank => grid(rank, Math.max(1, Math.floor((limit + GAP_X) / (Math.max(...rank.map(n => sizes.get(n.id)!.width)) + GAP_X))), sizes));
  const height = Math.max(...columns.map(c => c.height)); let x = 0;
  const placed = columns.map(column => {
    const next = column.nodes.map(n => ({ ...n, position: { x: x + n.position.x, y: n.position.y + (height - column.height) / 2 } }));
    x += column.width + GAP_X; return next;
  });
  const byId = new Map(placed.flat().map(n => [n.id, n]));
  // Align parents with their actual children, keeping each column's type/order and collision gaps.
  for (const rank of [...placed].reverse()) {
    const lanes = new Map<number, Node[]>();
    for (const n of rank) { if (!lanes.has(n.position.x)) lanes.set(n.position.x, []); lanes.get(n.position.x)!.push(n); }
    for (const lane of lanes.values()) {
      let bottom = -Infinity, displacement = 0;
      for (const n of lane) {
        const connected = [...children.get(n.id)!].map(id => byId.get(id)).filter((child): child is Node => Boolean(child && depth.get(child.id)! > depth.get(n.id)!));
        const desired = connected.length ? connected.reduce((sum, child) => sum + child.position.y + sizes.get(child.id)!.height / 2, 0) / connected.length - sizes.get(n.id)!.height / 2 : n.position.y;
        n.position.y = Math.max(bottom, desired); displacement += n.position.y - desired;
        // Preserve the collision gutter after fractional alignment is rounded to pixels.
        bottom = n.position.y + sizes.get(n.id)!.height + GAP_Y + 1;
      }
      for (const n of lane) n.position.y -= displacement / lane.length;
    }
  }
  const aligned = block(placed.flat(), sizes);
  // Spread very shallow long chains gradually; one last-node offset would create a single long wire.
  const stagger = Math.max(0, aligned.width / 1.5 - aligned.height) / Math.max(1, columns.length - 1);
  const firstRank = Math.min(...nodes.map(n => depth.get(n.id)!));
  return block(aligned.nodes.map(n => ({ ...n, position: { x: n.position.x, y: n.position.y + (depth.get(n.id)! - firstRank) * stagger } })), sizes);
}

function balanceAspect(nodes: Node[], sizes: SizeMap): Node[] {
  // shortcut: a single node keeps its intrinsic aspect; only multi-node layouts can rebalance spacing.
  if (nodes.length < 2) return nodes;
  const bounds = (axis: "x" | "y", length: "width" | "height") => Math.max(...nodes.map(n => n.position[axis] + sizes.get(n.id)![length]));
  const width = bounds("x", "width"), height = bounds("y", "height");
  if (width / height >= .5 && width / height <= 2) return nodes;
  // Unusually wide/tall nodes can require a larger gutter without resizing their content.
  const axis = width > height ? "y" : "x", length = axis === "x" ? "width" : "height";
  const target = (axis === "y" ? width : height) / 1.5;
  const extent = Math.max(...nodes.map(n => n.position[axis]));
  if (extent === 0) {
    const last = nodes.reduce((a, b) => a.position[axis === "x" ? "y" : "x"] > b.position[axis === "x" ? "y" : "x"] ? a : b);
    return nodes.map(n => n === last ? { ...n, position: { ...n.position, [axis]: Math.ceil(target - sizes.get(n.id)![length]) } } : n);
  }
  let low = 1, high = target / extent + 1;
  for (let i = 0; i < 24; i++) {
    const scale = (low + high) / 2;
    if (Math.max(...nodes.map(n => n.position[axis] * scale + sizes.get(n.id)![length])) < target) low = scale;
    else high = scale;
  }
  return nodes.map(n => ({ ...n, position: { ...n.position, [axis]: Math.ceil(n.position[axis] * high) } }));
}

function wiringScore(nodes: Node[], edges: Edge[], sizes: SizeMap, area: number, mode: CanvasLayoutMode): number {
  const byId = new Map(nodes.map(n => [n.id, n]));
  const pitch = nodes.reduce((sum, n) => sum + sizes.get(n.id)!.width + GAP_X, 0) / nodes.length;
  let length = 0, longest = 0, reverse = 0;
  for (const edge of edges) {
    const a = byId.get(edge.source), b = byId.get(edge.target); if (!a || !b || a === b) continue;
    const sa = sizes.get(a.id)!, sb = sizes.get(b.id)!;
    const distance = Math.hypot(b.position.x - a.position.x - sa.width, b.position.y + sb.height / 2 - a.position.y - sa.height / 2) / pitch;
    length += distance * distance; longest = Math.max(longest, distance * distance);
    reverse += b.position.x < a.position.x ? 4 : b.position.x < a.position.x + sa.width ? 1.5 : 0;
  }
  const width = Math.max(...nodes.map(n => n.position.x + sizes.get(n.id)!.width)), height = Math.max(...nodes.map(n => n.position.y + sizes.get(n.id)!.height));
  const ratio = width / height;
  const target = mode === "compact" ? 1.25 : 16 / 9;
  return (ratio < .5 || ratio > 2 ? 1000 : 0) + (mode !== "compact" && ratio < 1 ? 12 : 0) + (length + reverse * (mode === "horizontal" ? 3 : 1)) / Math.max(1, edges.length) + longest * .5 + width * height / area * (mode === "compact" ? 2 : .3) + Math.abs(Math.log(ratio / target)) * (mode === "balanced" ? .75 : .5);
}

/** Prefer short left-to-right connections, local folds and a balanced frame without changing graph semantics. */
export function layoutCanvasNodes<T extends Node>(input: T[], edges: Edge[], mode: CanvasLayoutMode = "balanced"): T[] {
  if (!input.length) return input;
  const nodes = sizeCanvasNodes(input), topology = orderedGroups(nodes, edges);
  if (mode === "vertical") {
    const rotated = nodes.map(n => { const s = canvasNodeSize(n); return { ...n, width: s.height, height: s.width, measured: undefined, style: { width: s.height, height: s.width }, data: { ...n.data, node: undefined, kind: undefined } }; });
    const positions = new Map(layoutCanvasNodes(rotated, edges, "horizontal").map(n => [n.id, { x: n.position.y, y: n.position.x }]));
    const placed = avoidNodeOverlap(nodes.map(n => ({ ...n, position: positions.get(n.id)! })));
    const sizes = new Map(placed.map(n => [n.id, canvasNodeSize(n)]));
    return balanceAspect(placed, sizes) as T[];
  }
  const sizes = new Map(nodes.map(n => { const size = canvasNodeSize(n); return [n.id, { width: Math.ceil(size.width), height: Math.ceil(size.height) }]; }));
  const modules = new Map<number, Node[]>();
  for (const node of topology.groups.flat()) { const id = topology.island.get(node.id)!; if (!modules.has(id)) modules.set(id, []); modules.get(id)!.push(node); }
  const area = nodes.reduce((sum, n) => { const s = sizes.get(n.id)!; return sum + (s.width + GAP_X) * (s.height + GAP_Y); }, 0);
  const minWidth = Math.max(...nodes.map(n => sizes.get(n.id)!.width));
  let best: Node[] = nodes, bestScore = Infinity;
  for (let step = 0; step <= 16; step++) {
    const limit = minWidth + step / 16 * Math.sqrt(area) * 2.5;
    for (const [tileColumns, tileRows] of [[0, 0], [2, 2], [3, 2], [4, 2], [2, 3], [3, 3]]) {
      const blocks = [...modules.values()].map(module => {
        if (mode === "modules") return pack(topology.groups.filter(group => module.some(n => n.id === group[0]!.id)).map(group => grid(group, Math.max(1, Math.ceil(Math.sqrt(group.length))), sizes)), limit, sizes);
        if (!tileColumns) return layered(module, topology.depth, topology.children, limit, sizes);
        const tiles: LayoutBlock[] = [];
        for (let i = 0; i < module.length; i += tileColumns! * tileRows!) tiles.push(grid(module.slice(i, i + tileColumns! * tileRows!), tileColumns!, sizes));
        return pack(tiles, limit, sizes, true);
      });
      const candidate = balanceAspect(pack(blocks, limit, sizes).nodes, sizes);
      const score = wiringScore(candidate, edges, sizes, area, mode);
      if (score < bestScore) { best = candidate; bestScore = score; }
    }
  }
  const result = new Map(best.map(n => [n.id, n]));
  return nodes.map(n => result.get(n.id)! as T);
}
