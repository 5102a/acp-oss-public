import { getNodeDefinition, portsForNodeConfig, IMAGE_EDIT_DEFAULT_WORKFLOWS, type ImageEditCapability, type NodeTypeId } from "@acp/contract";

const presentationFields = new Set(["background_color", "label", "ui_tag_color", "instance_name", "mime"]);

/** Preserve the small legacy presentation layer while config writes move to the typed graph op. */
export function isNodePresentationField(param: string): boolean {
  return presentationFields.has(param);
}

function defaultImageProfile(mode: string, backend: string): string {
  if (backend === "runninghub") return "runninghub.workflow";
  return mode === "image_to_image" ? "qwen.i2i" : mode === "image_edit" ? "image-edit.qwen.standard" : "krea.turbo";
}

/** Returns null only for explicitly reviewed presentation fields. */
export function buildCanonicalConfigEdit(node: { type_id?: string; config_version?: number; config?: Record<string, unknown> }, edits: Record<string, unknown>): Record<string, unknown> | null {
  if (!node.config || !node.type_id || node.config_version !== 1) return null;
  const definition = getNodeDefinition(node.type_id);
  if (!definition) throw new Error(`未注册节点类型 ${node.type_id}`);
  const typeId = definition.type_id;
  const next = structuredClone(node.config);
  let changedConfig = false;
  const aliases: Record<string, string> = {
    preferred_backend: "backend_id",
    backend: "backend_id",
    model: "model_id",
    runninghub_duration_seconds: "duration_seconds",
  };
  const shape = definition.config_schema.shape as Record<string, unknown>;
  const entries = Object.entries(edits).filter(([param]) => !presentationFields.has(param));
  for (const [param, value] of entries) {
    let field = aliases[param] ?? param;
    let resolved = value;
    if (param === "length" && typeId === "material.video") {
      // The old H3 form still submits its frame count beside explicit seconds.
      if (Object.hasOwn(edits, "runninghub_duration_seconds")) continue;
      field = "duration_seconds";
      resolved = Math.round((Number(value) - 4) / 24 * 100) / 100;
    }
    if (param === "text" && !Object.hasOwn(shape, "text") && Object.hasOwn(shape, "prompt")) field = "prompt";
    if (!Object.hasOwn(shape, field)) throw new Error(`节点 ${typeId} 尚未声明配置项 ${param}`);
    if (field === "backend_id" && resolved === "local") resolved = "comfyui";
    if (field === "backend_id" && resolved === "cloud") resolved = "runninghub";
    if (field === "subject_version" && typeof resolved === "string" && resolved.trim()) resolved = Number(resolved);
    if (resolved === undefined || resolved === null || (field === "subject_version" && resolved === "")) delete next[field];
    else next[field] = resolved;
    changedConfig = true;
  }
  if (!changedConfig) return null;

  if (typeId === "material.image") {
    const mode = String(next.mode ?? "import");
    if (Object.hasOwn(edits, "image_edit_capability") && !Object.hasOwn(edits, "workflow_id")) next.workflow_id = IMAGE_EDIT_DEFAULT_WORKFLOWS[next.image_edit_capability as ImageEditCapability];
    if (Object.hasOwn(edits, "mode") && mode !== "import") {
      // Cloud is the default. Image-to-image and editing have no cloud route on the canvas, so they stay on the local GPU.
      if (mode === "text_to_image") { if (!next.backend_id) next.backend_id = "runninghub"; }
      else if (!next.backend_id || next.backend_id === "runninghub") next.backend_id = "comfyui";
      if (!Object.hasOwn(edits, "profile_ref")) next.profile_ref = defaultImageProfile(mode, String(next.backend_id));
      if (!Object.hasOwn(edits, "workflow_id")) next.workflow_id = mode === "text_to_image" ? "krea2_turbo_t2i_i2i"
        : ["head_swap", "outfit_swap", "multi_ref"].includes(String(next.edit_scene ?? "")) ? "qwen_edit_multi_ref" : "qwen_edit_basic";
    }
    if (Object.hasOwn(edits, "preferred_backend") && mode !== "import" && !Object.hasOwn(edits, "profile_ref")) {
      next.profile_ref = defaultImageProfile(mode, String(next.backend_id));
    }
  }
  if (typeId === "material.video") {
    if (Object.hasOwn(edits, "mode") && next.mode === "first_frame_to_video" && !next.backend_id) next.backend_id = "runninghub";
    if ((Object.hasOwn(edits, "mode") || Object.hasOwn(edits, "preferred_backend")) && next.mode === "first_frame_to_video" && !Object.hasOwn(edits, "profile_ref")) {
      next.profile_ref = next.backend_id === "runninghub" ? "runninghub.h3.workflow" : "video.h3.standard";
    }
  }

  const parsed = definition.config_schema.parse(next) as Record<string, unknown>;
  portsForNodeConfig(typeId as NodeTypeId, parsed);
  return parsed;
}
