import { PlatformError } from "@acp/contract";

/** Invalid service output is a server defect, never a client body error. */
export function responseContract<T>(schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }, value: unknown): T {
  let output: unknown;
  try { output = typeof value === "function" ? (value as () => unknown)() : value; }
  catch (error) {
    if (error instanceof PlatformError) throw error;
    throw new PlatformError("INTERNAL_ERROR", "Runtime 响应不符合契约", "检查服务响应结构后重试。", 500);
  }
  const parsed = schema.safeParse(output);
  if (!parsed.success) throw new PlatformError("INTERNAL_ERROR", "Runtime 响应不符合契约", "检查服务响应结构后重试。", 500);
  return parsed.data;
}
