import { machineNetwork, type MachineEnvironment } from './machine-defaults.ts';
import { DEFAULT_ENVIRONMENT_DATA_DIR_RELATIVE, resolveEnvironmentProfile } from './environment-registry.ts';

/** What resolving the machine's folders needs from the host. The Runtime and the CLI pass `node:path` and `existsSync`; this package imports no node module, so the browser can share it. */
export interface MachinePathHost {
  resolve(...parts: string[]): string;
  join(...parts: string[]): string;
  dirname(path: string): string;
  exists(path: string): boolean;
  /** Optional file reader for `ACP_ENV_REGISTRY_FILE` in Node callers. */
  readFile?: (path: string) => string;
  /** `path.delimiter` ( `;` on Windows, `:` elsewhere ), used to search PATH for a bare python name. */
  delimiter: string;
  platform: string;
}
/** The folder that holds data the default way: `<repo>/acp-data/runtime`. */
export const DEFAULT_DATA_DIR_RELATIVE = DEFAULT_ENVIRONMENT_DATA_DIR_RELATIVE;

/** The Runtime data folder: ACP_DATA_DIR (deprecated alias ACP_DATA_ROOT), else the active environment's data_dir_relative, else the default one; a relative setting resolves against the repo root, never the working directory. */
export function resolveMachineDataDir(
  env: MachineEnvironment,
  moduleRepoRoot: string,
  host: Pick<MachinePathHost, 'resolve'> & Partial<Pick<MachinePathHost, 'readFile' | 'platform'>>,
  profileDataDirRelative?: string,
): string {
  const repoRoot = host.resolve(env.ACP_REPO_ROOT?.trim() || moduleRepoRoot);
  const registeredDataDir = profileDataDirRelative ?? resolveEnvironmentProfile(env, {
    host: {
      resolve: host.resolve,
      ...(host.readFile ? { readFile: host.readFile } : {}),
      ...(host.platform ? { platform: host.platform } : {}),
    },
  }).profile.data_dir_relative;
  return host.resolve(repoRoot, env.ACP_DATA_DIR?.trim() || env.ACP_DATA_ROOT?.trim() || registeredDataDir);
}

/** The single source of the machine's folders and ports (Runtime `config/machine.ts` and CLI `machine-config.ts` both call it; the CLI only adds its own extras).
 * `moduleRepoRoot` is the checkout the calling module lives in; ACP_REPO_ROOT overrides it. Relative settings resolve against the repo root, never the working directory. */
export function resolveMachineConfig(env: MachineEnvironment, moduleRepoRoot: string, host: MachinePathHost) {
  const { resolve, join, dirname } = host;
  const registryHost = { resolve, readFile: host.readFile, platform: host.platform };
  const resolvedEnv = resolveEnvironmentProfile(env, { host: registryHost });
  const network = machineNetwork(env, { host: registryHost });
  const repoRoot = resolve(env.ACP_REPO_ROOT?.trim() || moduleRepoRoot);
  const dataDir = resolveMachineDataDir(env, moduleRepoRoot, host, resolvedEnv.profile.data_dir_relative);
  const resourceRoot = host.exists(join(dataDir, 'config')) ? dataDir : dirname(dataDir);
  const systemPython = env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'Programs/Python/Python312/python.exe') : '';
  const python = env.ACP_PYTHON?.trim() || env.COMFYUI_PYTHON?.trim() || (systemPython && host.exists(systemPython) ? systemPython : 'python');
  const pythonPath = /[/\\]/.test(python) ? resolve(repoRoot, python) : (env.PATH || env.Path || '').split(host.delimiter).filter(Boolean)
    .flatMap(dir => [python, ...(host.platform === 'win32' ? [`${python}.exe`] : [])].map(name => join(dir, name))).find(host.exists) || python;
  const explicitRuntimePort = Boolean(env.ACP_PORT?.trim());
  const explicitWebPort = Boolean(env.ACP_WEB_PORT?.trim());
  return {
    ...network,
    instanceRole: resolvedEnv.profile.instance_role,
    productionRoot: resolvedEnv.registry.environments.production.root ? resolve(resolvedEnv.registry.environments.production.root) : null,
    runtimeTaskName: env.ACP_RUNTIME_TASK_NAME?.trim() || (explicitRuntimePort ? `ACP-Runtime-${network.runtimePort}` : resolvedEnv.profile.runtime_task_name),
    webTaskName: env.ACP_DEPLOY_WEB_TASK?.trim() || env.ACP_WEB_TASK_NAME?.trim() || (explicitWebPort ? `ACP-Web-${network.webPort}` : resolvedEnv.profile.web_task_name),
    repoRoot, dataDir,
    configDir: resolve(repoRoot, env.ACP_CONFIG_DIR?.trim() || join(resourceRoot, 'config')),
    releasesDir: resolve(repoRoot, env.ACP_RELEASES_DIR?.trim() || join(resourceRoot, 'releases')),
    skillsDir: resolve(repoRoot, env.ACP_SKILLS_DIR?.trim() || '.agents/skills'),
    comfyDir: resolve(repoRoot, env.ACP_LOCAL_GPU_DIR?.trim() || env.COMFYUI_DIR?.trim() || '../../ComfyUI'),
    python: pythonPath,
    syncnetDir: resolve(repoRoot, env.ACP_SYNCNET_TOOL_ROOT?.trim() || '../tools/syncnet'),
  };
}
