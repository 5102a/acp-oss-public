import { existsSync, readFileSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveMachineConfig, resolveMachineDataDir, type MachineEnvironment, type MachinePathHost } from '@acp/contract/system';

const MODULE_REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const NODE_HOST: MachinePathHost = { resolve, join, dirname, exists: existsSync, readFile: path => readFileSync(path, 'utf8'), delimiter, platform: process.platform };

/** Just the Runtime data folder (no PATH search for python): where ACP_DATA_DIR, or the default, points. */
export function machineDataDir(env: MachineEnvironment = process.env): string {
  return resolveMachineDataDir(env, MODULE_REPO_ROOT, NODE_HOST);
}

/** The same machine configuration the Runtime reads (resolveMachineConfig in @acp/contract) plus what only the CLI needs: the ComfyUI service receipt / staging folders. */
export function machineConfig(env: MachineEnvironment = process.env) {
  const base = resolveMachineConfig(env, MODULE_REPO_ROOT, NODE_HOST);
  const { repoRoot, dataDir } = base;
  const legacyServiceRoot = resolve(repoRoot, '../AI创作项目/00-系统运行');
  const legacyReceipts = join(legacyServiceRoot, '服务回执'), legacyStaging = join(legacyServiceRoot, 'ComfyUI暂存');
  return {
    ...base,
    serviceReceiptDir: resolve(repoRoot, env.ACP_SERVICE_RECEIPT_DIR?.trim() || (existsSync(legacyReceipts) ? legacyReceipts : join(dataDir, 'service_runs'))),
    stagingDir: resolve(repoRoot, env.ACP_STAGING_ROOT?.trim() || (existsSync(legacyStaging) ? legacyStaging : join(dataDir, 'comfyui-staging'))),
  };
}
