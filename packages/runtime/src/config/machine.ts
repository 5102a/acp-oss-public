import { existsSync, readFileSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveMachineConfig, type MachineEnvironment, type MachinePathHost } from '@acp/contract/system';

const MODULE_REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const NODE_HOST: MachinePathHost = { resolve, join, dirname, exists: existsSync, readFile: path => readFileSync(path, 'utf8'), delimiter, platform: process.platform };

/** The machine's folders, ports and tools. The parsing lives in @acp/contract (resolveMachineConfig); the CLI's machine-config.ts calls the same function and adds its own extras. */
export function machineConfig(env: MachineEnvironment = process.env) {
  return resolveMachineConfig(env, MODULE_REPO_ROOT, NODE_HOST);
}
