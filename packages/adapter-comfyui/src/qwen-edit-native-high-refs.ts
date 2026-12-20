import { HighEditInputLayout, PlatformError } from "@acp/contract";
import type { QwenEditVariantGraph } from "./qwen-edit-variants.ts";
import { readFileSync } from "node:fs";
import { WorkflowIOSchema } from "@acp/contract";
import { inflateSync } from "node:zlib";
import { inspectImageBytes } from "./inspect.ts";
import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { inspectSafetensors } from "./artifact-validator.ts";

/** Read pixels for gates only; never generates or corrects model output. */
function decodeNativeHighPng(bytes: Uint8Array, requireOpaque = false) {
  const mask = inspectImageBytes(bytes), png = Buffer.from(bytes);
  if (mask.format !== "png" || mask.width * mask.height > 16_777_216) throw new Error("Native high requires bounded PNG input");
  const channels = ({ 0: 1, 2: 3, 4: 2, 6: 4 } as Record<number, number>)[png[25]!];
  if (png[24] !== 8 || !channels || png[26] !== 0 || png[27] !== 0 || png[28] !== 0) throw new Error("Binary mask requires non-interlaced 8-bit grayscale/RGB PNG");
  const chunks: Buffer[] = []; let ended = false;
  for (let offset = 8; offset + 12 <= png.length;) {
    const size = png.readUInt32BE(offset), type = png.subarray(offset + 4, offset + 8).toString("ascii");
    if (size > png.length - offset - 12) throw new Error("Truncated mask PNG chunk");
    if (type === "IDAT") chunks.push(png.subarray(offset + 8, offset + 8 + size));
    if (type === "tRNS") throw new Error("Binary mask transparency is unsupported");
    if (type === "IEND") { ended = true; break; } offset += size + 12;
  }
  if (!ended || !chunks.length) throw new Error("Incomplete mask PNG");
  const stride = mask.width * channels, raw = inflateSync(Buffer.concat(chunks), { maxOutputLength: (stride + 1) * mask.height });
  if (raw.length !== (stride + 1) * mask.height) throw new Error("Mask scanline size mismatch");
  let previous = Buffer.alloc(stride); const rgb = Buffer.alloc(mask.width * mask.height * 3);
  for (let y = 0; y < mask.height; y++) {
    const start = y * (stride + 1), filter = raw[start]!, row = Buffer.alloc(stride);
    if (filter > 4) throw new Error("Invalid mask PNG filter");
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? row[x - channels]! : 0, b = previous[x]!, c = x >= channels ? previous[x - channels]! : 0;
      const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
      const predictor = filter === 0 ? 0 : filter === 1 ? a : filter === 2 ? b : filter === 3 ? Math.floor((a + b) / 2) : pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      row[x] = (raw[start + 1 + x]! + predictor) & 255;
    }
    for (let x = 0; x < stride; x += channels) {
      const v = row[x]!;
      if (requireOpaque && (channels === 2 || channels === 4) && row[x + channels - 1] !== 255) throw new Error("Native high mask PNG must be opaque");
      const offset = (y * mask.width + x / channels) * 3;
      rgb[offset] = v; rgb[offset + 1] = channels >= 3 ? row[x + 1]! : v; rgb[offset + 2] = channels >= 3 ? row[x + 2]! : v;
    }
    previous = row;
  }
  return { width: mask.width, height: mask.height, rgb };
}

export function validateNativeHighBinaryMask(baseBytes: Uint8Array, maskBytes: Uint8Array) {
  const base = decodeNativeHighPng(baseBytes), mask = decodeNativeHighPng(maskBytes, true);
  if (base.width !== mask.width || base.height !== mask.height) throw new Error("Native high mask must have original base dimensions");
  let white = 0;
  for (let i = 0; i < mask.rgb.length; i += 3) {
    const v = mask.rgb[i]!;
    if ((v !== 0 && v !== 255) || mask.rgb[i + 1] !== v || mask.rgb[i + 2] !== v) throw new Error("Mask must be binary grayscale, white=edit");
    if (v === 255) white++;
  }
  if (!white) throw new Error("Empty native high mask");
  return { width: mask.width, height: mask.height, white_pixels: white, polarity: "white=edit" as const };
}

export function validateNativeHighArtifacts(baseBytes: Uint8Array, maskBytes: Uint8Array, outputs: Record<string, { bytes: Buffer }>, cropSize: number) {
  validateNativeHighBinaryMask(baseBytes, maskBytes);
  for (const port of ["image", "stitched_before_protect", "crop_input", "decoded_crop", "sampled_latent", "native_empty_latent"]) if (!outputs[port]) throw new Error(`Missing native high evidence output ${port}`);
  const base = decodeNativeHighPng(baseBytes), mask = decodeNativeHighPng(maskBytes), final = decodeNativeHighPng(outputs.image!.bytes), stitch = decodeNativeHighPng(outputs.stitched_before_protect!.bytes);
  if ([final, stitch].some(image => image.width !== base.width || image.height !== base.height)) throw new Error("Native high final dimensions differ from original base");
  let insideMaxDifference = 0;
  for (let i = 0; i < base.rgb.length; i++) {
    if (mask.rgb[Math.floor(i / 3) * 3] === 0 && base.rgb[i] !== final.rgb[i]) throw new Error("Native high original binary mask exterior changed");
    if (mask.rgb[Math.floor(i / 3) * 3] === 255) insideMaxDifference = Math.max(insideMaxDifference, Math.abs(final.rgb[i]! - stitch.rgb[i]!));
  }
  for (const port of ["crop_input", "decoded_crop"]) { const image = inspectImageBytes(outputs[port]!.bytes); if (image.width !== cropSize || image.height !== cropSize) throw new Error("Native high crop/decode dimensions are not the requested sampling size"); }
  const latentEvidence = ["native_empty_latent", "sampled_latent"].map(port => {
    // Independent entrypoint validates ALL tensors, dtype widths, bigint byte
    // products, contiguous non-overlapping offsets and exact payload coverage.
    // Metadata/extra legal tensors are allowed; a shape-only header is rejected.
    const inspected = inspectSafetensors(outputs[port]!.bytes), tensor = inspected.tensors.latent_tensor;
    if (!tensor || !["F16", "BF16", "F32", "F64"].includes(tensor.dtype)) throw new Error("Native high latent_tensor requires a supported floating dtype");
    const shape = tensor.shape;
    if (!isDeepStrictEqual(shape, [1,64,cropSize / 16,cropSize / 16])) throw new Error("Actual native high latent shape does not match verified Qwen21 geometry");
    return { port, shape, dtype: tensor.dtype, data_offsets: tensor.data_offsets, file_bytes: outputs[port]!.bytes.length, payload_bytes: outputs[port]!.bytes.length - inspected.data_offset, tensor_count: Object.keys(inspected.tensors).length };
  });
  return { original_mask_exterior_changed_pixels: 0, inside_saved_png_max_difference: insideMaxDifference, actual_native_shapes: latentEvidence.map(evidence => evidence.shape), actual_native_tensors: latentEvidence, latent_payload_byte_coverage_verified: true, actual_crop_size: cropSize, visual_review_required: true };
}

type VisualNode = { id: number; type: string; inputs: Array<{ name: string; link: number | null }>; outputs: Array<{ links: number[] | null }>; widgets_values: unknown[]; widgets_values_named: Record<string, unknown> };
type VisualDoc = { nodes: VisualNode[]; links: Array<[number, number, number, number, number, string]>; extra: Record<string, unknown>; last_node_id: number; last_link_id: number };
const resources = new URL("../resources/qwen21/", import.meta.url);
const verifiedResourceHashes = {
  "native_high_v7.visual.json": "10586a460e68fb1217ac4cf32709ad91238621588dc31562ef66280905e1588a",
  "native_high_v7.api.json": "9b5ea6e8619dce9e473b8629bae65c97314936c5b94cc7dae21f14a5902114cc",
  "native_high_v7.io.json": "c65926c0d42c35355b99f8dd5563d834f83601e05e5e68df7f0df97fadf631e4",
} as const;
function verifiedResource(name: keyof typeof verifiedResourceHashes): string {
  const bytes = readFileSync(new URL(name, resources));
  verifyNativeHighResource(name, bytes);
  return bytes.toString("utf8");
}
export function verifyNativeHighResource(name: keyof typeof verifiedResourceHashes, bytes: Uint8Array): void {
  if (createHash("sha256").update(bytes).digest("hex") !== verifiedResourceHashes[name]) throw new Error("Native high source resource differs from actual verified V7 case");
}
/** Pure projection; registration is explicit, never a startup/global registry mutation. */
export function nativeHighWorkflowTemplate(replacementCount: number) {
  const layout = HighEditInputLayout.parse({ version: 1, base_image_count: 1, replacement_count: replacementCount, total_image_count: 1 + replacementCount });
  const doc = JSON.parse(verifiedResource("native_high_v7.visual.json")) as VisualDoc;
  const io = WorkflowIOSchema.parse(JSON.parse(verifiedResource("native_high_v7.io.json")));
  if (replacementCount === 0) {
    const removed = new Set([687, 688]);
    const edges = new Set(doc.links.filter(l => removed.has(l[1]) || removed.has(l[3])).map(l => l[0]));
    doc.nodes = doc.nodes.filter(n => !removed.has(n.id)); doc.links = doc.links.filter(l => !edges.has(l[0]));
    for (const n of doc.nodes) { for (const i of n.inputs ?? []) if (i.link !== null && edges.has(i.link)) i.link = null; for (const o of n.outputs ?? []) o.links = (o.links ?? []).filter(id => !edges.has(id)); }
    io.inputs = io.inputs.filter(p => p.port !== "reference_image_1");
  }
  let nextLink = Math.max(...doc.links.map(l => l[0])) + 1;
  for (let ref = 2; ref <= replacementCount; ref++) {
    const load = structuredClone(doc.nodes.find(n => n.id === 687)!);
    const scale = structuredClone(doc.nodes.find(n => n.id === 688)!);
    load.id = 10100 + ref * 2; scale.id = load.id + 1;
    for (const out of load.outputs) out.links = []; for (const out of scale.outputs) out.links = [];
    load.widgets_values[0] = `__REFERENCE_${ref}__`; load.widgets_values_named.image = `__REFERENCE_${ref}__`;
    const scalePort = scale.inputs.findIndex(i => i.name === "image");
    scale.inputs[scalePort]!.link = nextLink; load.outputs[0]!.links = [nextLink];
    doc.links.push([nextLink++, load.id, 0, scale.id, scalePort, "IMAGE"]);
    const encoder = doc.nodes.find(n => n.id === 705)!;
    const encoderPort = encoder.inputs.findIndex(i => i.name === `images.image_${ref + 1}`);
    if (encoderPort < 0) throw new Error("Cloud visual schema lacks requested reference slot");
    encoder.inputs[encoderPort]!.link = nextLink; scale.outputs[0]!.links = [nextLink];
    doc.links.push([nextLink++, scale.id, 0, 705, encoderPort, "IMAGE"]); doc.nodes.push(load, scale);
    io.inputs.push({ port: `reference_image_${ref}`, label: `替换参考${ref}`, type: "material.image", direction: "in", required: true, advanced: false, bind: { kind: "widget", node_id: load.id, widget_index: 0 } });
  }
  // Case-specific prompting must not silently survive into a different input count.
  delete io.inputs.find(p => p.port === "prompt")!.default;
  const prompt = doc.nodes.find(n => n.id === 683)!;
  prompt.widgets_values[0] = "__EXPLICIT_USER_INSTRUCTION__"; prompt.widgets_values_named.value = "__EXPLICIT_USER_INSTRUCTION__";
  doc.last_node_id = Math.max(...doc.nodes.map(n => n.id)); doc.last_link_id = nextLink - 1;
  doc.extra = { acp: { builtin_workflow_id: "qwen21_high_res_local_edit", implementation: "qwen21.native-high-refs.v7", layout, source_full_equivalence: false, qualification: "pending-by-case" } };
  return { doc: doc as unknown as Record<string, unknown>, io_schema: io, layout };
}

/** The public snapshot ships no provider workflow/task identifiers. Bindings must be qualified against the operator's own account before use. */
export const NATIVE_HIGH_CLOUD_CASES = {} as const;
export function nativeHighVerifiedCase(
  replacementCount: number,
  region: "cn" | "international",
): { workflow_id: string; task_id: string } | undefined {
  if (region !== "cn" && region !== "international") throw new Error("Native high region must be explicit");
  if (!Number.isInteger(replacementCount) || replacementCount < 0) throw new Error("Native high replacement count must be a non-negative integer");
  return undefined;
}

export function nativeHighCloudApi(replacementCount: number): QwenEditVariantGraph {
  nativeHighWorkflowTemplate(replacementCount); // validates supported count and actual visual slots
  const graph = JSON.parse(verifiedResource("native_high_v7.api.json")) as QwenEditVariantGraph;
  if (replacementCount === 0) { delete graph["687"]; delete graph["688"]; delete graph["705"]!.inputs["images.image_2"]; }
  for (let ref = 2; ref <= replacementCount; ref++) {
    const id = String(10100 + ref * 2);
    graph[id] = { class_type: "LoadImage", inputs: { image: `__REFERENCE_${ref}__` } };
    graph[String(Number(id) + 1)] = { class_type: "ImageScaleToTotalPixels", inputs: { image: [id, 0], upscale_method: "lanczos", megapixels: 0.8, resolution_steps: 32 } };
    graph["705"]!.inputs[`images.image_${ref + 1}`] = [String(Number(id) + 1), 0];
  }
  graph["683"]!.inputs.value = "__EXPLICIT_USER_INSTRUCTION__";
  return graph;
}

/** Fresh cloud graph comparison before upload/dispatch; only declared input widgets are mutable. */
export function validateNativeHighCloudPrompt(actual: QwenEditVariantGraph, replacementCount: number) {
  const { doc, io_schema } = nativeHighWorkflowTemplate(replacementCount);
  const uiNodes = doc.nodes as VisualNode[];
  const fields = new Set(io_schema.inputs.map(port => {
    if (port.bind.kind !== "widget") throw new Error("Native high input is not a widget");
    const node = uiNodes.find(n => n.id === port.bind.node_id)!;
    const widgets = node.inputs.filter(i => (i as unknown as { widget?: unknown }).widget);
    const widget = widgets[port.bind.widget_index] as unknown as { name: string; widget?: { name?: string } };
    return `${node.id}:${widget?.widget?.name ?? widget?.name ?? Object.keys(node.widgets_values_named)[port.bind.widget_index]}`;
  }));
  const normalize = (graph: QwenEditVariantGraph) => Object.fromEntries(Object.entries(graph).map(([id, node]) => [id, { class_type: node.class_type,
    inputs: Object.fromEntries(Object.entries(node.inputs).filter(([name]) => !["upload", "control_after_generate"].includes(name)).map(([name, value]) => [name,
      fields.has(`${id}:${name}`) ? "__DECLARED_INPUT__" : id === "670" && name === "filename_prefix" ? "__DATE_MACRO__" : value])) }]));
  if (!isDeepStrictEqual(normalize(actual), normalize(nativeHighCloudApi(replacementCount)))) throw new PlatformError("GRAPH_CONFLICT", "云端高分图与固定原生模板不一致", "核对节点、连线及非输入参数，禁止自动换图提交。", 409);
}

/** Implementation adaptation, not author-source equivalence. No model inference here. */
export function compileNativeHighRefs(graph: QwenEditVariantGraph, layout: unknown, actualReferences: readonly string[]) {
  const parsed = HighEditInputLayout.safeParse(layout);
  if (!parsed.success || parsed.data.replacement_count !== actualReferences.length) {
    throw new PlatformError("VALIDATION_FAILED", "高分编辑图像数量与显式布局不一致", "固定一张底图及实际替换参考数量。", 400);
  }
  const encoder = graph["705"]?.inputs;
  const sampler = graph["679"]?.inputs;
  const crop = graph["720"]?.inputs;
  if (!encoder || !sampler || !crop || !graph["10003"]) throw new PlatformError("VALIDATION_FAILED", "原生高分编辑必须提供独立灰度遮罩", "上传与底图同尺寸的二值遮罩。", 400);
  for (const key of Object.keys(encoder)) if (/^images\.image_\d+$/.test(key) && Number(key.split("_").at(-1)) > actualReferences.length + 1) delete encoder[key];
  encoder["images.image_1"] = ["720", 1];
  for (let i = 0; i < actualReferences.length; i++) {
    const expected = i === 0 ? "688" : String(11001 + i * 2);
    if (JSON.stringify(encoder[`images.image_${i + 2}`]) !== JSON.stringify([expected, 0])) throw new Error("Replacement reference is not connected to conditioning");
  }
  delete graph["697"]; delete graph["698"];
  sampler.latent_image = ["705", 2];
  graph["10070"] = { class_type: "ImageCompositeMasked", inputs: { destination: ["674", 0], source: ["668", 0], mask: ["10003", 0], x: 0, y: 0, resize_source: false } };
  graph["10071"] = { class_type: "SaveImage", inputs: { images: ["10070", 0], filename_prefix: "acp_qwen_native_high" } };
  // A sole final image prevents generic first-output consumers picking unprotected stitch.
  delete graph["670"];
  return { layout: parsed.data, output_node_id: "10071", source_full_equivalence: false as const,
    implementation: "qwen21.native-high-refs.v7" as const,
    boundary_policy: "original_binary_mask_final_composite" as const,
    qualification: "pending-by-case" as const };
}
