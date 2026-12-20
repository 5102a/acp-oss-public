export const CANVAS_LAYOUT_MODES = [
  { value: "balanced", label: "智能均衡" },
  { value: "horizontal", label: "横向流程" },
  { value: "vertical", label: "纵向层级" },
  { value: "modules", label: "模块分区" },
  { value: "compact", label: "紧凑总览" },
] as const;
export type CanvasLayoutMode = typeof CANVAS_LAYOUT_MODES[number]["value"];
