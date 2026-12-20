export type MiniMapFrame = { viewBox: string; x: number; y: number; width: number; height: number };

/** React Flow's mask contains the map bounds followed by the current viewport. */
export function miniMapViewportFrame(viewBox: string, maskPath: string): MiniMapFrame | null {
  const number = "(-?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][+-]?\\d+)?)";
  const rects = [...maskPath.matchAll(new RegExp(`M\\s*${number}[,\\s]+${number}\\s*h\\s*${number}\\s*v\\s*${number}`, "g"))];
  const viewport = rects[1];
  if (!viewport) return null;
  const [, x, y, width, height] = viewport.map(Number);
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return null;
  return { viewBox, x, y, width, height };
}
