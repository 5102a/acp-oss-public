/** Optional, project-scoped execution-condition check.
 *
 * The public distribution ships no host-specific CPU-profile launcher or
 * preload hook. A data directory without `cpu-profile.json` is simply not
 * using that opt-in mode; a directory that asks for it is rejected rather
 * than silently running without the condition.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";

export const RUNTIME_CPU_LAUNCHER_SHA256 = "";
export const RUNTIME_CPU_PYTHON_SHA256 = "";

export function assertRuntimeNodeOptions(): void {
  if (!process.env.NODE_OPTIONS) return;
  throw new Error("Runtime CPU execution condition rejected: host-specific release preload is not part of the public snapshot");
}

export function assertRuntimeCpuExecutionCondition(dataDir: string) {
  const file = join(dataDir, "cpu-profile.json");
  if (!existsSync(file)) return null;
  throw new Error("Runtime CPU execution condition rejected: host-specific CPU profile launcher is not part of the public snapshot");
}
