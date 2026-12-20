import { PlatformError, MEDIA_MEGAPIXEL_TIERS, mediaMegapixels, mediaSizeForMegapixels } from "@acp/contract";
import type { RunningHubWorkflowPrompt } from "@acp/adapter-runninghub";

export type RunningHubNodeOverride = { nodeId: string; fieldName: string; fieldValue: string | number };

const RESOLUTION_SELECTOR_RATIOS: Record<string, string> = {
  "1:1": "1:1 (Square)",
  "21:9": "21:9 (Ultrawide)",
  "16:9": "16:9 (Widescreen)",
  "3:2": "3:2 (Photo)",
  "2:3": "2:3 (Portrait Photo)",
  "9:16": "9:16 (Portrait Widescreen)",
  "4:3": "4:3 (Standard)",
  "3:4": "3:4 (Portrait Standard)",
};

function ratioOf(width: number, height: number): string {
  let a = width;
  let b = height;
  while (b) [a, b] = [b, a % b];
  return `${width / a}:${height / a}`;
}

function directField(prompt: RunningHubWorkflowPrompt, nodeId: string, fieldName: "width" | "height", value: number): RunningHubNodeOverride {
  const input = prompt[nodeId]?.inputs[fieldName];
  if (typeof input === "number") return { nodeId, fieldName, fieldValue: value };
  if (Array.isArray(input) && input.length === 2) {
    const sourceId = String(input[0]);
    if (typeof prompt[sourceId]?.inputs.value === "number") return { nodeId: sourceId, fieldName: "value", fieldValue: value };
  }
  throw new PlatformError("ADAPTER_UNAVAILABLE", `RunningHub 工作流的${fieldName === "width" ? "宽度" : "高度"}不可配置`, "换用支持尺寸设置的工作流。", 503);
}

export function runningHubGeometryOverrides(prompt: RunningHubWorkflowPrompt, kind: "image" | "video", width: number, height: number, selectedRatio?: string): RunningHubNodeOverride[] {
  if (![width, height].every((value) => Number.isInteger(value) && value >= 64 && value <= 4096)) {
    throw new PlatformError("VALIDATION_FAILED", "生成尺寸须为 64–4096 的整数像素", "选择有效的画面尺寸。", 422);
  }
  const nodes = Object.entries(prompt);
  if (kind === "video") {
    const selectors = nodes.filter(([, node]) => node.class_type === "ResolutionSelector" && typeof node.inputs.aspect_ratio === "string" && typeof node.inputs.megapixels === "number");
    if (selectors.length === 1) {
      const ratio = RESOLUTION_SELECTOR_RATIOS[selectedRatio || ratioOf(width, height)];
      if (!ratio) throw new PlatformError("VALIDATION_FAILED", "该云端视频工作流不支持当前画幅比例", "选择画面设置中支持的比例。", 422);
      const selectedTier = selectedRatio ? MEDIA_MEGAPIXEL_TIERS.find((tier) => {
        const [expectedWidth, expectedHeight] = mediaSizeForMegapixels(selectedRatio, tier);
        return expectedWidth === width && expectedHeight === height;
      }) : undefined;
      const megapixels = selectedTier ?? Math.round(mediaMegapixels(width, height) * 1000) / 1000;
      if (megapixels < 0.1 || megapixels > 16) throw new PlatformError("VALIDATION_FAILED", "云端视频尺寸超出工作流范围", "选择约 0.1–16 MP 的尺寸。", 422);
      return [
        { nodeId: selectors[0]![0], fieldName: "aspect_ratio", fieldValue: ratio },
        { nodeId: selectors[0]![0], fieldName: "megapixels", fieldValue: megapixels },
      ];
    }
  }
  const candidates = nodes.filter(([, node]) => node.inputs && Object.hasOwn(node.inputs, "width") && Object.hasOwn(node.inputs, "height") && /Latent|Video|Resolution/i.test(node.class_type));
  if (candidates.length !== 1) {
    throw new PlatformError("ADAPTER_UNAVAILABLE", "RunningHub 工作流无法唯一定位尺寸设置", "选用具有单一尺寸入口的工作流。", 503);
  }
  const nodeId = candidates[0]![0];
  return [directField(prompt, nodeId, "width", width), directField(prompt, nodeId, "height", height)];
}

export function runningHubSeedOverride(prompt: RunningHubWorkflowPrompt, seed: number): RunningHubNodeOverride {
  const candidates = Object.entries(prompt).flatMap(([nodeId, node]) => {
    if (!/Sampler|RandomNoise/i.test(node.class_type)) return [];
    return ["seed", "noise_seed"].filter((fieldName) => Object.hasOwn(node.inputs, fieldName)).map((fieldName) => ({ nodeId, fieldName, input: node.inputs[fieldName] }));
  });
  if (candidates.length !== 1) throw new PlatformError("ADAPTER_UNAVAILABLE", "RunningHub 工作流无法唯一定位随机种子", "换用具备单一采样种子的工作流，或生成 1 张。", 503);
  const candidate = candidates[0]!;
  if (typeof candidate.input === "number") return { nodeId: candidate.nodeId, fieldName: candidate.fieldName, fieldValue: seed };
  if (Array.isArray(candidate.input) && candidate.input.length === 2) {
    const sourceId = String(candidate.input[0]);
    if (typeof prompt[sourceId]?.inputs.value === "number") return { nodeId: sourceId, fieldName: "value", fieldValue: seed };
  }
  throw new PlatformError("ADAPTER_UNAVAILABLE", "RunningHub 工作流随机种子不可配置", "换用支持随机种子设置的工作流，或生成 1 张。", 503);
}
