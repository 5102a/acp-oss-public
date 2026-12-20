import { PlatformError } from "@acp/contract";
import type { AtomicComfyGraph } from "./h3-singing.ts";
import { planVideoStageDimensions, videoConfigurationSha256, VIDEO_PIXEL_TARGET, withinVideoPixelBudget } from "./video-generation-stage.ts";

type Binding = { node_id: string; class_type: string; field: string };
/** Runtime registry authority, never deserialized from a generation request.
 * Registration must establish that these ports cover EVERY spatial generation
 * branch and that decoder/output dimensions follow them without resizing.
 * Full effective graph SHA binds links, models, seeds and unrelated inputs.
 * This is a numeric-port capability; ResolutionSelector needs a separately
 * verified algorithm and is deliberately not inferred from node names. */
export interface VideoNumericGeometryCapability {
  capability_id: string;
  backend: "comfyui" | "runninghub";
  graph_sha256: string;
  stride: number;
  max_width: number;
  max_height: number;
  dimensions: Array<{ width: Binding; height: Binding }>;
}
export type VideoAspectIntent = {
  width: number; height: number;
  origin: "user_selected" | "verified_source" | "profile_default";
};
const fail = (message: string): never => { throw new PlatformError("VALIDATION_FAILED", message, "使用已登记的实际尺寸端口，按约1MP（短边768）生成样片。", 422); };

/** Pure sample planning only. Final requires the existing Runtime human approval
 * store/gate; a caller's stage or approved flag cannot authorize it here. */
export function projectVideoSampleGeometry(graph: AtomicComfyGraph, capability: VideoNumericGeometryCapability,
  aspect: VideoAspectIntent, stage: "sample" | "final" = "sample",
  checkpoint?: { width: number; height: number }) {
  if (stage !== "sample") fail("本投影接口仅生成样片；成片须独立验证用户审批");
  if (!capability.capability_id.trim() || !["comfyui", "runninghub"].includes(capability.backend)
    || !/^[a-f0-9]{64}$/.test(capability.graph_sha256)
    || capability.graph_sha256 !== videoConfigurationSha256(graph)) fail("尺寸能力与实际冻结图不匹配");
  if (!["user_selected", "verified_source", "profile_default"].includes(aspect.origin)) fail("宽高比来源必须明确");
  if (!Array.isArray(capability.dimensions) || !capability.dimensions.length
    || ![capability.stride, capability.max_width, capability.max_height].every(Number.isSafeInteger)
    || capability.stride < 1 || capability.max_width < capability.stride || capability.max_height < capability.stride) fail("后端尺寸能力无效");
  let dimensions = planVideoStageDimensions(aspect.width, aspect.height, "sample", capability.stride);
  if (dimensions.width > capability.max_width || dimensions.height > capability.max_height) {
    const candidates: typeof dimensions[] = [];
    for (let width = capability.stride; width <= Math.min(4096, capability.max_width); width += capability.stride)
      for (let height = capability.stride; height <= Math.min(4096, capability.max_height); height += capability.stride) {
        const pixels = width * height, aspectError = Math.abs((width / height) / (aspect.width / aspect.height) - 1);
        if (withinVideoPixelBudget(width, height) && aspectError <= .02)
          candidates.push({ ...dimensions, width, height, pixels, megapixels: pixels / 1e6, aspect_error: aspectError });
      }
    candidates.sort((a, b) => Math.abs(a.pixels - VIDEO_PIXEL_TARGET) - Math.abs(b.pixels - VIDEO_PIXEL_TARGET)
      || a.aspect_error - b.aspect_error || a.width - b.width || a.height - b.height);
    if (!candidates[0]) fail("样片尺寸超出已验证后端上限");
    dimensions = candidates[0]!;
  }
  if (checkpoint && (checkpoint.width !== dimensions.width || checkpoint.height !== dimensions.height)) fail("续接checkpoint尺寸不兼容；不能改metadata假装兼容");
  const projected = structuredClone(graph), seen = new Set<string>();
  const overrides: Array<{ nodeId: string; fieldName: string; fieldValue: number }> = [];
  for (const pair of capability.dimensions) for (const axis of ["width", "height"] as const) {
    const port = pair[axis], key = `${port.node_id}:${port.field}`;
    if (seen.has(key)) fail("尺寸端口重复或宽高绑定到同一字段");
    seen.add(key);
    const node = projected[port.node_id];
    if (!node || node.class_type !== port.class_type || !Object.hasOwn(node.inputs, port.field)
      || !Number.isSafeInteger(node.inputs[port.field]) || Number(node.inputs[port.field]) <= 0) fail("尺寸端口class/字段不匹配或为连线；需登记实际数值源端口");
    node!.inputs[port.field] = dimensions[axis];
    overrides.push({ nodeId: port.node_id, fieldName: port.field, fieldValue: dimensions[axis] });
  }
  return {
    graph: projected,
    parameters: { width: dimensions.width, height: dimensions.height },
    delivery: { width: dimensions.width, height: dimensions.height },
    node_info_list: capability.backend === "runninghub" ? overrides : [],
    evidence: { stage: "sample" as const, capability_id: capability.capability_id,
      aspect: { ...aspect }, dimensions, original_graph_sha256: capability.graph_sha256,
      effective_graph_sha256: videoConfigurationSha256(projected),
      acceptance: "cpu_projection_only" as const },
  };
}

/** Known local generic H3 builder layout, distinct from singing node136.
 * Does not claim that this local profile was qualified on RunningHub. */
export function genericLocalH3GeometryCapability(graph: AtomicComfyGraph): VideoNumericGeometryCapability {
  const eq = (actual: unknown, expected: unknown) => videoConfigurationSha256(actual) === videoConfigurationSha256(expected);
  const selflift = graph["50"]?.class_type === "SelfLiftH3Sampler";
  const conditioning = graph["40"]?.class_type ?? "";
  const allowedConditioning = ["MiniMaxH3ImageToVideo", "MiniMaxH3ReferenceToVideo", "MiniMaxH3HybridRefAndKeyframe"];
  const outputConnected = selflift
    ? graph["69"]?.class_type === "CreateVideo" && eq(graph["69"].inputs.images, ["60", 0])
      && graph["70"]?.class_type === "SaveVideo" && eq(graph["70"].inputs.video, ["69", 0])
    : graph["70"]?.class_type === "VHS_VideoCombine" && eq(graph["70"].inputs.images, ["60", 0]);
  if (!allowedConditioning.includes(conditioning)
    || !["KSampler", "SelfLiftH3Sampler"].includes(graph["50"]?.class_type ?? "") || !eq(graph["50"]?.inputs.latent_image, ["40", 1])
    || !["VAEDecode", "VAEDecodeTiled"].includes(graph["60"]?.class_type ?? "") || !eq(graph["60"]?.inputs.samples, ["50", 0])
    || !outputConnected
    || Object.entries(graph).some(([id, n]) => id !== "40" && /ToVideo|Empty.*Latent|ResolutionSelector/.test(n.class_type))) fail("不是单生成分支的通用本地H3图");
  return { capability_id: "local-h3-reference-builder-v1", backend: "comfyui", graph_sha256: videoConfigurationSha256(graph),
    stride: 32, max_width: 4096, max_height: 4096,
    dimensions: [{ width: { node_id: "40", class_type: conditioning, field: "width" },
      height: { node_id: "40", class_type: conditioning, field: "height" } }] };
}
