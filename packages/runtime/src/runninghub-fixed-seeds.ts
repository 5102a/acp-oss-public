import { PlatformError } from "@acp/contract";
import type { RunningHubWorkflowPrompt } from "@acp/adapter-runninghub";

export type RunningHubLiteralField = { nodeId: string; fieldName: string; fieldValue: string | number };
function fail(message: string): never {
  throw new PlatformError("VALIDATION_FAILED", message, "将实际API种子字段显式传入nodeInfoList；连线仍保持原图，不依赖前端control_after_generate。", 422);
}
function seed(value: unknown): number {
  const number = typeof value === "number" ? value : typeof value === "string" && /^-?\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(number) || number < -1) fail("RunningHub 种子必须是安全整数，-1仅表示显式随机请求");
  return number;
}

/** RH resets literal seeds at API submission. Preserve the effective graph's
 * values explicitly; never override linked inputs or change an existing seed.
 * -1 remains a random request, and is NOT evidence of deterministic generation. */
export function preserveRunningHubLiteralSeeds(prompt: RunningHubWorkflowPrompt, fields: readonly RunningHubLiteralField[]): RunningHubLiteralField[] {
  const result = fields.map(field => ({ ...field })), existing = new Map<string, RunningHubLiteralField>();
  for (const field of result) {
    const key = `${field.nodeId}:${field.fieldName}`;
    if (existing.has(key)) fail("RunningHub 实际提交字段重复，无法冻结随机种子");
    existing.set(key, field);
  }
  for (const [nodeId, node] of Object.entries(prompt)) {
    for (const fieldName of ["seed", "noise_seed"]) {
      if (!Object.hasOwn(node.inputs, fieldName)) continue;
      const value = node.inputs[fieldName];
      if (Array.isArray(value)) continue;
      const expected = seed(value), key = `${nodeId}:${fieldName}`, supplied = existing.get(key);
      if (supplied) {
        if (seed(supplied.fieldValue) !== expected) fail("RunningHub 提交种子与实际冻结图不一致");
      } else {
        const field = { nodeId, fieldName, fieldValue: expected };
        result.push(field); existing.set(key, field);
      }
    }
  }
  return result;
}
