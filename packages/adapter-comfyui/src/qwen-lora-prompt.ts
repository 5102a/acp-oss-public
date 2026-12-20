import { IMAGE_EDIT_LORA_TRIGGERS, PlatformError, type LoraStackEntry } from "@acp/contract";

export interface LoRaTriggerTrace {
  asset_id: string;
  mode: "required" | "not_required" | "disabled";
  text: string;
  injected: boolean;
  source: string;
}
const normalize = (value: string) => value.toLowerCase().replace(/\s+/g, " ").trim();

/** Apply reviewed prompts at the provider boundary, leaving the user's saved brief intact. */
export function prepareQwenLoRaPrompt(prompt: string, stack: readonly LoraStackEntry[] = []): { text: string; triggers: LoRaTriggerTrace[] } {
  let text = prompt.trim();
  const triggers: LoRaTriggerTrace[] = [];
  for (const entry of stack) {
    const preset = IMAGE_EDIT_LORA_TRIGGERS[entry.asset_id];
    if (entry.strength === 0) { triggers.push({ asset_id: entry.asset_id, mode: "disabled", text: "", injected: false, source: "zero_strength" }); continue; }
    if (entry.trigger_text === undefined && (!preset || preset.mode === "unverified")) throw new PlatformError("VALIDATION_FAILED", `LoRA ${entry.asset_id} 的触发词尚未确认`, "填写其触发词，或在明确不需要时显式保存空触发词。", 400);
    const phrase = (entry.trigger_text ?? preset?.text ?? "").replaceAll("<对象>", entry.trigger_subject ?? "subject from <image2>").trim();
    if (!phrase && preset?.mode === "required") throw new PlatformError("VALIDATION_FAILED", `LoRA ${entry.asset_id} 不能清空已确认必需的触发词`, "恢复提示模板或填写正确触发词。", 400);
    const injected = !!phrase && !normalize(text).includes(normalize(phrase));
    if (injected) text = `${text}\n\n${phrase}`.trim();
    triggers.push({ asset_id: entry.asset_id, mode: phrase ? "required" : "not_required", text: phrase, injected, source: entry.trigger_text === undefined ? preset!.source : "explicit_node_config" });
  }
  return { text, triggers };
}
