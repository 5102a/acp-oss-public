/** Match ComfyUI ResolutionSelector: MP is based on 1024² pixels and dimensions snap to 32. */
export const MEDIA_MEGAPIXEL_TIERS = [0.2, 0.4, 0.5, 0.7, 1] as const;

export const LOCAL_IMAGE_2K_MEGAPIXELS = 2560 * 1440 / (1024 * 1024);

export function localImageDefaultSize(ratio = "16:9"): [number, number] {
  return mediaSizeForMegapixels(ratio, ratio === "1:1" ? 4 : LOCAL_IMAGE_2K_MEGAPIXELS);
}

export function mediaSizeForMegapixels(ratio: string, megapixels: number): [number, number] {
  const [rw, rh] = ratio.split(":").map(Number);
  if (!rw || !rh || !Number.isFinite(megapixels) || megapixels <= 0) throw new Error("Invalid media ratio or megapixel tier");
  const pixels = megapixels * 1024 * 1024;
  const align = (value: number) => Math.max(64, Math.min(4096, Math.round(value / 32) * 32));
  return [align(Math.sqrt(pixels * rw / rh)), align(Math.sqrt(pixels * rh / rw))];
}

export function mediaMegapixels(width: number, height: number): number {
  return width * height / (1024 * 1024);
}
