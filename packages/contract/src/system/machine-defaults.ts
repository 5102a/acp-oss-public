import {
  DEFAULT_MACHINE_PORTS,
  INSTANCE_ROLES,
  EnvironmentResolutionError,
  assertLoopbackPortMatchesUrl,
  resolveEnvironmentProfile,
  type EnvironmentRegistryHost,
  type InstanceRole,
  type MachineEnvironment,
} from './environment-registry.ts';

export { DEFAULT_MACHINE_PORTS, INSTANCE_ROLES, type InstanceRole, type MachineEnvironment };

export interface MachineNetworkOptions {
  readonly host?: EnvironmentRegistryHost;
  readonly registryFile?: string | null;
}

/** Shared network defaults; importing this module never reads or changes the environment. */
export function machineNetwork(env: MachineEnvironment, options: MachineNetworkOptions = {}) {
  const resolved = resolveEnvironmentProfile(env, { registryFile: options.registryFile, host: options.host });
  const profile = resolved.profile;
  const port = (name: string, fallback: number, minimum = 1) => {
    const value = env[name]?.trim(), number = value ? Number(value) : fallback;
    if (!Number.isInteger(number) || number < minimum || number > 65535) throw new Error(`${name} must be a port from ${minimum} to 65535`);
    return number;
  };
  const httpUrl = (name: string, fallback: string) => {
    const value = env[name]?.trim() || fallback;
    if (!['http:', 'https:'].includes(new URL(value).protocol)) throw new Error(`${name} must be an HTTP(S) URL`);
    return value.replace(/\/+$/, '');
  };
  const explicitRuntimePort = Boolean(env.ACP_PORT?.trim());
  const explicitRuntimeUrl = Boolean(env.ACP_URL?.trim());
  const runtimePort = port('ACP_PORT', profile.runtime_port, 0);
  const webPort = port('ACP_WEB_PORT', profile.web_port);
  const showcasePort = port('ACP_SHOWCASE_PORT', profile.showcase_port);
  const runtimeHost = env.ACP_HOST?.trim() || profile.runtime_host;
  const defaultRuntimeUrl = explicitRuntimePort ? `http://127.0.0.1:${runtimePort}` : profile.runtime_url;
  const runtimeUrl = httpUrl('ACP_URL', defaultRuntimeUrl);
  assertLoopbackPortMatchesUrl(runtimePort, runtimeUrl, explicitRuntimePort, explicitRuntimeUrl);
  return {
    environment: resolved.environment,
    environmentSource: resolved.environment_source,
    registrySource: resolved.registry_source,
    runtimePort, webPort, showcasePort, runtimeHost,
    runtimeUrl,
    comfyUrl: httpUrl('ACP_COMFYUI_URL', `http://127.0.0.1:${profile.comfy_port}`),
    webRuntimeUrl: httpUrl('ACP_WEB_RUNTIME_URL', runtimeUrl),
    showcaseUrl: httpUrl('ACP_WEB_SHOWCASE_URL', `http://127.0.0.1:${showcasePort}`),
  };
}

/** Integer version of the client/Runtime HTTP surface: bump it when a client must refuse an older or newer Runtime (a CLI that cannot talk to it would otherwise fail halfway through a write). */
export const RUNTIME_API_PROTOCOL = 1;

/** ACP_INSTANCE_ROLE when it names a role; otherwise `production` when targeting the registered production port/environment, and `isolated` otherwise. */
export function runtimeInstanceRole(env: MachineEnvironment, options: MachineNetworkOptions = {}): InstanceRole {
  const resolved = resolveEnvironmentProfile(env, { registryFile: options.registryFile, host: options.host });
  const named = env.ACP_INSTANCE_ROLE?.trim().toLowerCase();
  const role = INSTANCE_ROLES.find(candidate => candidate === named);
  const environmentExplicit = Boolean(env.ACP_ENV?.trim()) || resolved.registry_explicit;
  if (role) {
    if (environmentExplicit) {
      if (resolved.environment === 'production' && role !== 'production') {
        throw new EnvironmentResolutionError('ENVIRONMENT_MISMATCH', `环境 ${resolved.environment}（来源：${resolved.environment_source}）与 ACP_INSTANCE_ROLE=${role} 冲突`, '统一环境配置（ACP_ENV / 环境登记）与 ACP_INSTANCE_ROLE。');
      }
      if (resolved.environment === 'local' && role === 'production') {
        throw new EnvironmentResolutionError('ENVIRONMENT_MISMATCH', `环境 ${resolved.environment}（来源：${resolved.environment_source}）与 ACP_INSTANCE_ROLE=production 冲突`, '统一环境配置（ACP_ENV / 环境登记）与 ACP_INSTANCE_ROLE。');
      }
    }
    return role;
  }
  if (environmentExplicit && resolved.environment !== 'production') return resolved.profile.instance_role;
  const network = machineNetwork(env, options);
  return network.runtimePort === resolved.registry.environments.production.runtime_port ? 'production' : 'isolated';
}
/** The role a client may assume for a Runtime URL it has not asked: only the port tells (the same default rule the Runtime applies when ACP_INSTANCE_ROLE is not set). */
export function inferredRoleOfUrl(url: string, env?: MachineEnvironment, options?: MachineNetworkOptions): InstanceRole {
  try {
    const parsed = new URL(url);
    const productionPort = env ? resolveEnvironmentProfile(env, options).registry.environments.production.runtime_port : DEFAULT_MACHINE_PORTS.runtime;
    return Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80)) === productionPort ? 'production' : 'isolated';
  } catch { return 'isolated'; }
}
