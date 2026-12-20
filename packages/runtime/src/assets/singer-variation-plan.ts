import { randomInt } from 'node:crypto';
import type { SingerVariation } from '@acp/contract';

function shuffle<T>(items: T[]): T[] {
  for (let i = items.length - 1; i > 0; i--) { const j = randomInt(i + 1); [items[i], items[j]] = [items[j]!, items[i]!]; }
  return items;
}

/** Balanced columns, distinct combinations first; candidate count never favours one selected option. */
export function singerVariationPlan(dimensions: SingerVariation[], count: number): string[][] {
  if (!dimensions.length) return Array.from({ length: count }, () => []);
  const values = dimensions.map(dimension => shuffle([...dimension.values]));
  const sizes = values.map(options => options.length), used = new Set<string>();
  let code = 0, cursor = sizes.map(() => 0);
  const combinations = sizes.reduce((a, b) => a * b, 1);
  // Diagonal orbits partition the Cartesian product and keep every column balanced.
  const best = Array.from({ length: count }, () => {
    if (used.has(JSON.stringify(cursor))) {
      do { let rest = code++; cursor = sizes.map(size => { const value = rest % size; rest = Math.floor(rest / size); return value; }); }
      while (used.has(JSON.stringify(cursor)) && code < combinations);
      if (used.has(JSON.stringify(cursor))) { used.clear(); code = 0; cursor = sizes.map(() => 0); }
    }
    const row = [...cursor]; used.add(JSON.stringify(row)); cursor = cursor.map((value, d) => (value + 1) % sizes[d]!); return row;
  });
  return best.map(row => row.map((value, d) => values[d]![value]!));
}
