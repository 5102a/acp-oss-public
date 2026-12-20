export type CanvasSelection = { nodeIds: string[]; edgeIds: string[] };
export function sameSelection(left: CanvasSelection, right: CanvasSelection): boolean {
  const equal = (a: string[], b: string[]) => a.length === b.length && a.every((id) => b.includes(id));
  return equal(left.nodeIds, right.nodeIds) && equal(left.edgeIds, right.edgeIds);
}
export function contextNodeSelection(selected: readonly string[], nodeId: string): string[] {
  return selected.length > 1 && selected.includes(nodeId) ? [...selected] : [nodeId];
}
