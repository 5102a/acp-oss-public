import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";

/** Host installation data. Model paths are never part of node/agent contracts. */
export const QwenEditAssets = z.object({
  models: z.object({ unet: z.string().min(1), clip: z.string().min(1), vae: z.string().min(1) }).strict(),
  lora_files: z.record(z.string(), z.string().min(1)).default({}),
}).strict();
export type QwenEditAssets = z.infer<typeof QwenEditAssets>;

export function loadQwenEditAssets(): QwenEditAssets {
  const configured = process.env.ACP_QWEN_EDIT_ASSETS_FILE;
  const file = configured ?? fileURLToPath(new URL("../../../acp-data/resources/qwen21/assets.json", import.meta.url));
  if (existsSync(file)) {
    const assets = QwenEditAssets.parse(JSON.parse(readFileSync(file, "utf8")));
    // Older installation manifests follow the built-in default; explicit resource overrides retain their model choice.
    if (!configured && assets.models.unet === "qwen_image_2.1_int8_convrot.safetensors") assets.models.unet = "qwen_image_2.1_bf16.safetensors";
    return assets;
  }
  if (configured) throw new Error(`图像编辑资源配置不存在：${file}`);
  return { models: { unet: "qwen_image_2.1_bf16.safetensors", clip: "qwen3vl_8b_int8_convrot.safetensors", vae: "qwen_image_2.1_vae_bf16.safetensors" }, lora_files: {} };
}
