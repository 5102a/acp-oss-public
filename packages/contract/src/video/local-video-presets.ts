import { z } from "zod";
import { mediaSizeForMegapixels } from "../media-geometry.ts";

export const LocalVideoTier = z.enum(["quick_preview", "preview", "production"]);
export type LocalVideoTier = z.infer<typeof LocalVideoTier>;

export const LOCAL_VIDEO_PRESETS = {
  quick_preview: { label: "快速预览", megapixels: 1, width: 1344, height: 768, steps: 8, fb_cache_threshold: null },
  preview: { label: "预览", megapixels: 0.7, width: 1120, height: 640, steps: 25, fb_cache_threshold: 0.08 },
  production: { label: "生产", megapixels: 1, width: 1344, height: 768, steps: 25, fb_cache_threshold: null },
} as const;

/** Width and height select the aspect; the tier sets the aligned pixel budget, independently of duration. */
export function localVideoDimensions(tier: LocalVideoTier, ratio = "16:9"): [number, number] {
  const preset = LOCAL_VIDEO_PRESETS[tier];
  return mediaSizeForMegapixels(ratio, preset.width * preset.height / (1024 * 1024));
}

// 1MP sampling alone measured ~24 minutes; leave time for encoding and decoding.
export const LOCAL_VIDEO_TIMEOUT_MS = 60 * 60 * 1000;
