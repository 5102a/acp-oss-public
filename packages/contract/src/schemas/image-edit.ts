import { z } from "zod";

/** Functional subcategories of image_edit, independent of editing scene and model. */
export const ImageEditCapability = z.enum(["regular_edit", "high_res_local_edit", "outpaint"]);
export type ImageEditCapability = z.infer<typeof ImageEditCapability>;

/** Opt-in native high edit contract. Historical ref_count/reference_count are untouched. */
export const HighEditInputLayout = z.object({
  version: z.literal(1),
  base_image_count: z.literal(1),
  replacement_count: z.number().int().min(0).max(3),
  total_image_count: z.number().int().min(1).max(4),
}).strict().refine(value => value.total_image_count === 1 + value.replacement_count,
  "total_image_count must equal base_image_count + replacement_count");
export type HighEditInputLayout = z.infer<typeof HighEditInputLayout>;

/** Preserve order and explicit duplicate roles; never infer count from legacy fields. */
export function highEditReferenceOrder(layout: HighEditInputLayout, inputs: Record<string, { material_id: string }>, fallback: unknown = []): string[] {
  HighEditInputLayout.parse(layout);
  const keys = Object.keys(inputs).filter(key => key === "ref_image" || /^ref_image_\d+$/.test(key));
  if (keys.includes("ref_image") && keys.length !== 1) throw new Error("Ambiguous high edit reference ports");
  keys.sort((a, b) => Number(a.match(/\d+$/)?.[0] ?? 1) - Number(b.match(/\d+$/)?.[0] ?? 1));
  if (keys.length && keys.some((key, index) => key !== (layout.replacement_count === 1 ? "ref_image" : `ref_image_${index + 1}`))) throw new Error("High edit reference slots must be contiguous");
  const refs = keys.length ? keys.map(key => inputs[key]!.material_id) : fallback;
  if (!Array.isArray(refs) || refs.length !== layout.replacement_count || refs.some(id => typeof id !== "string" || !id.trim())) throw new Error("High edit reference count does not match layout");
  return [...refs] as string[];
}

export const IMAGE_EDIT_CAPABILITIES: ReadonlyArray<{ id: ImageEditCapability; name: string }> = [
  { id: "regular_edit", name: "常规图像编辑" },
  { id: "high_res_local_edit", name: "高分局部编辑" },
  { id: "outpaint", name: "扩图" },
];

export const IMAGE_EDIT_DEFAULT_WORKFLOWS: Readonly<Record<ImageEditCapability, string>> = {
  regular_edit: "qwen21_regular_edit",
  high_res_local_edit: "qwen21_high_res_local_edit",
  outpaint: "qwen21_outpaint",
};

/** Semantic selections only; private provider mappings resolve the actual LoRA files. */
export const IMAGE_EDIT_LORAS = [
  { id: "qwen21.consistency", name: "一致性／减少位移" },
  { id: "qwen21.head_swap", name: "换头" },
  { id: "qwen21.body_swap", name: "换身" },
  { id: "qwen21.outpaint", name: "扩图" },
  { id: "qwen21.asian", name: "亚洲人物风格" },
  { id: "qwen21.watermark", name: "去水印" },
  { id: "qwen21.fusion", name: "图像融合" },
  { id: "qwen21.a2real", name: "任意转真人（第一款）" },
] as const;

/** Source phrases are complete templates, not guessed minimal activation tokens. */
export const IMAGE_EDIT_LORA_TRIGGERS: Readonly<Record<string, { mode: "required" | "not_required" | "unverified"; text: string; source: string }>> = {
  "qwen21.consistency": { mode: "not_required", text: "", source: "https://huggingface.co/ausboss/Qwen-Image-2.1-Consistency-LoRA/blob/8f05b0fa027d517fa396fb31b71e0eaf48110e89/README.md" },
  "qwen21.head_swap": { mode: "required", text: "head_swap: start with <image1> as the base image, keeping its lighting, environment, and background. remove the head from <image1> completely and replace it with the head from <image2>, strictly preserving the hair, eye color, nose structure from <image2>. copy the direction of the eye, head rotation, micro expressions from <image1>, high quality, sharp details, 4k", source: "source-workflow:Note853" },
  "qwen21.body_swap": { mode: "required", text: "body_swap: start with <image1> as the base image, keeping its lighting, environment, and background. replace the body from <image1> with the body from <image2>, strictly preserving the clothing, body shape and proportions from <image2>. strictly replicate the exact pose, arm positions, leg positions, hand gestures, head rotation, eye direction and micro expressions from <image1>", source: "source-workflow:Note853" },
  "qwen21.outpaint": { mode: "required", text: "Outpaint the image: replace the solid gray areas with a seamless continuation of the scene, keeping the existing picture unchanged.", source: "source-workflow:Note853" },
  "qwen21.asian": { mode: "required", text: "asian woman", source: "source-workflow:Note853" },
  "qwen21.watermark": { mode: "required", text: "Remove the watermarks", source: "source-workflow:Note853" },
  "qwen21.fusion": { mode: "required", text: "Blend the <对象> into the image seamlessly", source: "source-workflow:Note853" },
  "qwen21.a2real": { mode: "required", text: "Convert this illustration into a real photograph. Keep the same pose, framing, expression, eye color, outfit, and text.", source: "source-workflow:Note853" },
};

/** Pixel side length of the local sampling crop; Qwen requires 32-pixel alignment. */
export const ImageEditCropSize = z.number().int().min(64).max(8192).multipleOf(32);

/** Pixel expansion and feather width. Zero permits an unchanged side. */
export const ImageEditOutpaint = z.object({
  left: z.number().int().nonnegative().default(0),
  top: z.number().int().nonnegative().default(0),
  right: z.number().int().nonnegative().default(0),
  bottom: z.number().int().nonnegative().default(0),
  feathering: z.number().int().nonnegative().default(0),
}).strict();
export type ImageEditOutpaint = z.infer<typeof ImageEditOutpaint>;

/** Older image_edit catalogue rows represent regular editing unless explicitly classified. */
export function imageEditCapabilityForWorkflow(workflow: {
  capability_id?: string;
  task_types: readonly string[];
}): ImageEditCapability | undefined {
  if (workflow.capability_id !== undefined) {
    const declared = ImageEditCapability.safeParse(workflow.capability_id);
    return declared.success ? declared.data : undefined;
  }
  return workflow.task_types.includes("image_edit") ? "regular_edit" : undefined;
}
