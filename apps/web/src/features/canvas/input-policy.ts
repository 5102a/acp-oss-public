export type CanvasPoint = { x: number; y: number };
export type CanvasShortcut = "select-all" | "duplicate" | "delete";

export function canvasShortcut(event: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey">, hasSelection: boolean): CanvasShortcut | null {
  const command = event.ctrlKey || event.metaKey;
  if (command && !event.altKey && event.key.toLowerCase() === "a") return "select-all";
  if (command && !event.altKey && event.key.toLowerCase() === "d" && hasSelection) return "duplicate";
  if (hasSelection && ["Delete", "Backspace"].includes(event.key)) return "delete";
  return null;
}

/** Canvas commands must leave text editors and modal/menu input to their owners. */
export function ownsCanvasInput(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null;
  if (!element || typeof element.closest !== "function") return true;
  return !element.isContentEditable && !element.closest('input, textarea, select, [contenteditable="true"], [role="dialog"], [role="menu"], .tb-menu');
}

export function fileDropPositions(count: number, point: CanvasPoint, viewport: { width: number; height: number }): CanvasPoint[] {
  if (count <= 0) return [];
  const columns = Math.min(count, Math.max(1, Math.floor((viewport.width - 96) / 250)));
  const rows = Math.ceil(count / columns);
  const startX = Math.max(76, Math.min(point.x, viewport.width - 260 - (columns - 1) * 250));
  const startY = Math.max(64, Math.min(point.y, viewport.height - 260 - (rows - 1) * 270));
  return Array.from({ length: count }, (_, index) => ({ x: startX + (index % columns) * 250, y: startY + Math.floor(index / columns) * 270 }));
}
