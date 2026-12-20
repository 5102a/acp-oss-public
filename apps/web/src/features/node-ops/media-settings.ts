import { LOCAL_IMAGE_2K_MEGAPIXELS, localImageDefaultSize, MEDIA_MEGAPIXEL_TIERS, mediaMegapixels, mediaSizeForMegapixels } from "@acp/contract";

export function aspectLabel(width: unknown, height: unknown): string {
  const w = Number(width);
  const h = Number(height);
  if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0) return "待配置";
  let a = w;
  let b = h;
  while (b) [a, b] = [b, a % b];
  return `${w / a}:${h / a}`;
}

export const CREATIVE_RATIOS: Array<[string, string, number, number]> = [
  ["21:9", "21:9", 21, 9], ["16:9", "16:9", 16, 9], ["3:2", "3:2", 3, 2],
  ["4:3", "4:3", 4, 3], ["1:1", "1:1", 1, 1], ["3:4", "3:4", 3, 4],
  ["2:3", "2:3", 2, 3], ["9:16", "9:16", 9, 16],
];
export function sizeForMegapixels(ratio: string, megapixels: number): [number, number] {
  return megapixels === LOCAL_IMAGE_2K_MEGAPIXELS ? localImageDefaultSize(ratio) : mediaSizeForMegapixels(ratio, megapixels);
}

function megapixelLabel(width: number, height: number): string {
  return `${mediaMegapixels(width, height).toFixed(2).replace(/\.?(?:0+)$/, "")} MP`;
}

export function selectedMegapixelLabel(ratio: string, width: number, height: number): string {
  const [defaultWidth, defaultHeight] = localImageDefaultSize(ratio);
  if (width === defaultWidth && height === defaultHeight) return "2K";
  const tier = MEDIA_MEGAPIXEL_TIERS.find((value) => {
    const [w, h] = sizeForMegapixels(ratio, value);
    return w === width && h === height;
  });
  return tier === undefined ? megapixelLabel(width, height) : `${tier} MP`;
}

