import { machineConfig } from '../config/machine.ts';
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

/** The config folder of the Runtime whose database is `dbFile`: `<data dir>/config` when that folder exists (an isolated or dev data dir carries its own),
 * else the shared `<data dir>/../config` (the production layout: runtime-data/canvas-node-v2-real holds the database, runtime-data/config the config).
 * The MV CLI (packages/cli/src/video/mv.ts) and configureSyncNet resolve their config with the same rule, so every config file of one Runtime is in one
 * folder and adding a file can never move another one's lookup. */
export function runtimeConfigDir(dbFile: string): string {
  if (process.env.ACP_CONFIG_DIR?.trim()) return machineConfig().configDir;
  const data = dirname(dbFile);
  return existsSync(join(data, "config")) ? join(data, "config") : join(dirname(data), "config");
}
