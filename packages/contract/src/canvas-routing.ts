export const CANVAS_EDGE_STYLES = [
  { value: 'orthogonal', label: '直角折线' },
  { value: 'rounded', label: '圆角折线' },
  { value: 'bezier', label: '平滑曲线' },
  { value: 'straight', label: '直线优先' },
] as const;
export type CanvasEdgeStyle = typeof CANVAS_EDGE_STYLES[number]['value'];
export type CanvasRoutingPreferences = { edge_style: CanvasEdgeStyle; avoid_nodes: boolean };
export const DEFAULT_CANVAS_ROUTING: CanvasRoutingPreferences = { edge_style: 'rounded', avoid_nodes: true };
export function readCanvasRouting(view?: Partial<CanvasRoutingPreferences>): CanvasRoutingPreferences {
  return { edge_style: view?.edge_style ?? DEFAULT_CANVAS_ROUTING.edge_style, avoid_nodes: view?.avoid_nodes ?? DEFAULT_CANVAS_ROUTING.avoid_nodes };
}
