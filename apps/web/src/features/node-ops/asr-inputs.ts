import type { WorkflowIOSchema } from "@acp/contract/workflows";

export const ASR_LANGUAGE_CHOICES: Array<[string, string]> = [
  ["Auto", "自动识别"], ["Chinese", "中文（普通话）"], ["English", "英语"], ["Cantonese", "粤语"],
  ["Japanese", "日语"], ["Korean", "韩语"], ["German", "德语"], ["French", "法语"],
  ["Russian", "俄语"], ["Portuguese", "葡萄牙语"], ["Spanish", "西班牙语"], ["Italian", "意大利语"],
];
export const ASR_CHANNEL_CHOICES: Array<[string, string]> = [["mean", "双声道合并"], ["left", "仅左声道"], ["right", "仅右声道"]];

export function isAsrIOSchema(schema: WorkflowIOSchema | undefined): boolean {
  return Boolean(schema?.inputs?.some((port) => port.port === "hotwords") && schema.inputs.some((port) => port.port === "context")
    && schema.outputs?.some((port) => port.port === "transcript_json"));
}

export function validateAsrInputOverrides(schema: WorkflowIOSchema, inputs: Record<string, unknown>): void {
  if (!isAsrIOSchema(schema)) return;
  const text = (key: string) => String(inputs[key] ?? schema.inputs.find((port) => port.port === key)?.default ?? "");
  if (text("context").length + text("hotwords").length > 8000) throw new Error("上下文与热词合计不能超过 8000 个字符");
  if (!ASR_LANGUAGE_CHOICES.some(([language]) => language === text("language"))) throw new Error("请选择支持的识别语言");
  if (!ASR_CHANNEL_CHOICES.some(([channel]) => channel === text("channel"))) throw new Error("请选择有效声道");
  for (const key of ["offset_ms", "chinese_chars", "english_chars", "allow_partial"]) {
    const port = schema.inputs.find((entry) => entry.port === key);
    if (!port) continue;
    const number = Number(inputs[key] ?? port.default);
    if (!Number.isFinite(number) || !Number.isInteger(number)) throw new Error(`${port.label || key} 须为整数`);
    if (key === "chinese_chars" && (number < 4 || number > 80)) throw new Error(`${port.label || key} 须在 4 至 80 之间`);
    if (key === "english_chars" && (number < 8 || number > 160)) throw new Error(`${port.label || key} 须在 8 至 160 之间`);
    if (key === "offset_ms" && Math.abs(number) > 86400000) throw new Error(`${port.label || key} 须在 -86400000 至 86400000 毫秒之间`);
    if (key === "allow_partial" && number !== 0 && number !== 1) throw new Error("部分对齐设置须为 0 或 1");
  }
}
