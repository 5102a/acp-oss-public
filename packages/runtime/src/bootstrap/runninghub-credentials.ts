import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

export const RUNNINGHUB_CREDENTIALS = [
  ["RUNNINGHUB_API_KEY", "runninghub-api-key.dpapi"],
  ["RUNNINGHUB_CN_API_KEY", "runninghub-cn-api-key.dpapi"],
  ["RUNNINGHUB_INTERNATIONAL_API_KEY", "runninghub-international-api-key.dpapi"],
] as const;

/** Each credential is loaded from its environment variable or, when an unseal helper is explicitly configured, from a local sealed file. */
export function loadRunningHubCredentials(root: string, options: {
  env?: NodeJS.ProcessEnv; platform?: string; exists?: (path: string) => boolean; unseal?: (path: string) => string; unsealScript?: string;
} = {}): void {
  const env = options.env ?? process.env;
  const unsealScript = options.unsealScript ?? env.ACP_RUNNINGHUB_UNSEAL_SCRIPT?.trim() ?? "";
  const exists = options.exists ?? existsSync;
  const unseal = options.unseal ?? (unsealScript && exists(unsealScript) ? ((path: string) => {
    const windowsModulePath = [
      join(env.USERPROFILE ?? "", "Documents", "WindowsPowerShell", "Modules"),
      join(env.ProgramFiles ?? "C:/Program Files", "WindowsPowerShell", "Modules"),
      join(env.WINDIR ?? "C:/Windows", "System32", "WindowsPowerShell", "v1.0", "Modules"),
    ].join(";");
    return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-File", unsealScript, path], {
      encoding: "utf8", windowsHide: true, timeout: 15_000, stdio: ["ignore", "pipe", "ignore"], env: { ...env, PSModulePath: windowsModulePath },
    }).trim();
  }) : null);
  if (!unseal) return;
  for (const [name, filename] of RUNNINGHUB_CREDENTIALS) {
    if (env[name] || (options.platform ?? process.platform) !== "win32") continue;
    const path = join(root, "runtime-data", "secrets", filename);
    if (!exists(path)) continue;
    try { const key = unseal(path).trim(); if (key) env[name] = key; }
    catch { console.warn(`[runtime] ${name} credential could not be opened for this Windows user`); }
  }
}
