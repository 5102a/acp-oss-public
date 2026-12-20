import { LOCAL_IMAGE_2K_MEGAPIXELS, localImageDefaultSize, MEDIA_MEGAPIXEL_TIERS, NODE_DEFINITIONS } from "@acp/contract";
import { aspectLabel, CREATIVE_RATIOS } from "./media-settings.ts";
import { cloudWorkflowConfigured } from "./cloud-workflow-settings.ts";
import { LocalVideoTier, localVideoDimensions } from "@acp/contract/video";

export type GeometryCapabilities = {
  ratios: ReadonlyArray<readonly [string, string, number, number]>;
  megapixels: readonly number[];
  counts: readonly number[];
};
export type DurationCapabilities = { minimum: number; maximum: number; precision: 2 };
export type GeometryViewModel = { ratio: string; width: number; height: number; count: number; countUnit: "张" | "段"; capabilities: GeometryCapabilities };
type GenerationBackend = "comfyui" | "runninghub";
export type MediaGenerationViewModel =
  | { kind: "image"; mode: string; backend: GenerationBackend; geometry: GeometryViewModel; showGeometry: boolean; cloudMappingMissing: boolean }
  | { kind: "video"; mode: string; backend: GenerationBackend; geometry: GeometryViewModel; showGeometry: boolean; cloudMappingMissing: boolean; duration: { seconds: number; capabilities: DurationCapabilities } }
  | { kind: "audio"; mode: string; voiceId: string; duration: { seconds: number; capabilities: DurationCapabilities } };

/** The published node schema supplies choices; the current H3 execution profile is explicitly limited to 5–15 s. */
export const GENERATION_DURATION_CAPABILITIES: Record<"video" | "music", DurationCapabilities> = {
  video: { minimum: 5, maximum: 15, precision: 2 },
  music: { minimum: 5, maximum: 300, precision: 2 },
};
export function geometryCapabilities(kind: "image" | "video"): GeometryCapabilities {
  const schema = NODE_DEFINITIONS[kind === "image" ? "material.image" : "material.video"].config_schema;
  return {
    ratios: CREATIVE_RATIOS.filter(([ratio]) => schema.shape.aspect_ratio.safeParse(ratio).success),
    megapixels: MEDIA_MEGAPIXEL_TIERS,
    counts: [1, 2, 3, 4].filter((count) => schema.shape.output_count.safeParse(count).success),
  };
}
function finiteNumber(value: unknown, fallback: number): number {
  if (value === undefined || value === null || value === "") return fallback;
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}
function geometry(kind: "image" | "video", values: Record<string, unknown>): GeometryViewModel {
  const localImage = kind === "image" && ["comfyui", "local"].includes(String(values.preferred_backend ?? values.backend_id));
  const defaults = localImage ? localImageDefaultSize(String(values.aspect_ratio ?? "16:9")) : kind === "image" ? [512, 512] : [768, 432];
  const width = finiteNumber(values.width, defaults[0]!);
  const height = finiteNumber(values.height, defaults[1]!);
  const capabilities = geometryCapabilities(kind);
  if (localImage) capabilities.megapixels = [...MEDIA_MEGAPIXEL_TIERS, LOCAL_IMAGE_2K_MEGAPIXELS];
  const storedRatio = String(values.aspect_ratio ?? "");
  return { width, height, ratio: capabilities.ratios.some(([name]) => name === storedRatio) ? storedRatio : aspectLabel(width, height),
    count: finiteNumber(values.output_count, 1), countUnit: kind === "video" ? "段" : "张", capabilities };
}

/** Replace the import node's placeholder canvas only when first enabling ordinary local generation. */
export function localImageGenerationDefaults(values: Record<string, unknown>, next: Record<string, unknown>): Record<string, number> {
  if (next.preferred_backend !== "comfyui" || next.mode === "import"
    || (next.mode === "image_edit" && next.image_edit_capability !== "regular_edit")) return {};
  if (values.width !== undefined && values.height !== undefined
    && !((values.mode ?? "import") === "import" && values.width === 640 && values.height === 640)) return {};
  const [width, height] = localImageDefaultSize(String(values.aspect_ratio ?? "16:9"));
  return { width, height };
}

/** UI draft projection accepts legacy fields, keeps exact explicit geometry and does not mutate persisted configuration. */
export function mediaGenerationViewModel(typeId: string, values: Record<string, unknown>): MediaGenerationViewModel | null {
  const mode = String(values.mode ?? "import");
  // Cloud is the default: only a node that explicitly names the local GPU reads as local.
  const named = values.preferred_backend ?? values.backend_id;
  const backend: GenerationBackend = named === "comfyui" || named === "local" ? "comfyui" : "runninghub";
  if (typeId === "material.image") return { kind: "image", mode, backend, geometry: geometry("image", values), showGeometry: mode !== "import",
    cloudMappingMissing: mode === "text_to_image" && backend === "runninghub" && !cloudWorkflowConfigured("image", values) };
  if (typeId === "material.video") {
    const frameSeconds = Math.max(1, Math.round((finiteNumber(values.length, 124) - 4) / 24 * 100) / 100);
    const seconds = finiteNumber(values.runninghub_duration_seconds ?? values.duration_seconds, frameSeconds);
    const videoGeometry = geometry("video", values);
    if (backend === "comfyui" && mode === "first_frame_to_video") {
      const tier = LocalVideoTier.parse(values.local_video_tier ?? "production");
      [videoGeometry.width, videoGeometry.height] = localVideoDimensions(tier, `${videoGeometry.width}:${videoGeometry.height}`);
    }
    return { kind: "video", mode, backend, geometry: videoGeometry, showGeometry: mode === "first_frame_to_video",
      cloudMappingMissing: mode === "first_frame_to_video" && backend === "runninghub" && !cloudWorkflowConfigured("video", values),
      duration: { seconds, capabilities: GENERATION_DURATION_CAPABILITIES.video } };
  }
  if (typeId === "material.audio") return { kind: "audio", mode, voiceId: String(values.voice_id ?? "Microsoft Huihui Desktop"),
    duration: { seconds: finiteNumber(values.duration_seconds, 30), capabilities: GENERATION_DURATION_CAPABILITIES.music } };
  return null;
}

export function validGenerationDuration(value: string, capabilities: DurationCapabilities): boolean {
  const number = Number(value);
  return /^\d{1,3}(?:\.\d{1,2})?$/.test(value) && Number.isFinite(number) && number >= capabilities.minimum && number <= capabilities.maximum;
}
