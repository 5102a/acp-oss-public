/**
 * Single environment registry and target resolver (browser-safe, strip-only TypeScript, zero imports).
 *
 * Unifies `production` and `local` environment identities (root, runtime/web/showcase/comfy ports, base URLs,
 * Windows scheduled task names, and data directory relative path) across deploy, CLI, SDK, MCP, Runtime, Web,
 * and maintenance scripts. When an explicit registry or environment selector contradicts a target override,
 * resolution fails closed with a stable exit code (2) before any lock, file write, git command, or HTTP call.
 */

export const DEFAULT_MACHINE_PORTS = { runtime: 4310, web: 4320, showcase: 4330, comfy: 8188 } as const;
export type MachineEnvironment = Readonly<Record<string, string | undefined>>;
/** Which Runtime a client is talking to (GET /healthz and /runtime/build-info). `production` is the one users and the web page work on; `isolated` and `test` are throwaway instances. */
export const INSTANCE_ROLES = ['production', 'isolated', 'test'] as const;
export type InstanceRole = (typeof INSTANCE_ROLES)[number];

export const ENVIRONMENT_REGISTRY_SCHEMA = 'acp-environment-registry-v1' as const;
export const ENVIRONMENT_NAMES = ['production', 'local'] as const;
export type EnvironmentName = (typeof ENVIRONMENT_NAMES)[number];

export const DEFAULT_PRODUCTION_ROOT = 'C:/acp/production';
export const DEFAULT_ENVIRONMENT_DATA_DIR_RELATIVE = 'acp-data/runtime';
export const DEFAULT_LOCAL_PORTS = { runtime: 4410, web: 4420, showcase: 4330, comfy: 8188 } as const;
/** Loopback discard address used by test gates (`scripts/test-all.mjs`, `scripts/verify.mjs`) so tests cannot reach a live Runtime. */
export const TEST_DISCARD_RUNTIME_URL = 'http://127.0.0.1:9';

export type EnvironmentErrorCode =
  | 'ENVIRONMENT_INVALID'
  | 'ENVIRONMENT_MISMATCH'
  | 'ENVIRONMENT_REGISTRY_INVALID'
  | 'TARGET_MISMATCH'
  | 'TEST_ENVIRONMENT';

export class EnvironmentResolutionError extends Error {
  readonly code: EnvironmentErrorCode;
  readonly exitCode: number;
  readonly fix: string;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(code: EnvironmentErrorCode, message: string, fix: string, details?: Readonly<Record<string, unknown>>, exitCode = 2) {
    super(message);
    this.name = 'EnvironmentResolutionError';
    this.code = code;
    this.exitCode = exitCode;
    this.fix = fix;
    this.details = details;
  }
}

export interface EnvironmentProfile {
  readonly name: EnvironmentName;
  readonly instance_role: InstanceRole;
  readonly root: string | null;
  readonly runtime_host: string;
  readonly runtime_port: number;
  readonly web_port: number;
  readonly showcase_port: number;
  readonly comfy_port: number;
  readonly runtime_url: string;
  readonly web_url: string;
  readonly runtime_task_name: string;
  readonly web_task_name: string;
  readonly data_dir_relative: string;
}

export interface EnvironmentRegistry {
  readonly schema: typeof ENVIRONMENT_REGISTRY_SCHEMA;
  readonly default_environment: EnvironmentName;
  readonly environments: Readonly<Record<EnvironmentName, EnvironmentProfile>>;
}

export interface EnvironmentRegistryHost {
  readFile?: (path: string) => string;
  resolve?: (...parts: string[]) => string;
  platform?: string;
}

export interface LoadedEnvironmentRegistry {
  readonly registry: EnvironmentRegistry;
  readonly source: string;
  readonly registry_path: string | null;
  readonly explicit: boolean;
}

export interface ResolvedEnvironmentProfile {
  readonly environment: EnvironmentName;
  readonly environment_source: string;
  readonly profile: EnvironmentProfile;
  readonly registry: EnvironmentRegistry;
  readonly registry_source: string;
  readonly registry_path: string | null;
  readonly registry_explicit: boolean;
}

export interface ResolveEnvironmentOptions {
  readonly environment?: string | null;
  readonly deployMode?: boolean;
  readonly requiredEnvironment?: EnvironmentName;
  readonly registryFile?: string | null;
  readonly host?: EnvironmentRegistryHost;
}

export interface ResolvedDeployTarget {
  readonly environment: EnvironmentName;
  readonly environment_source: string;
  readonly instance_role: InstanceRole;
  readonly registry_source: string;
  readonly registry_path: string | null;
  readonly registry_explicit: boolean;
  readonly main_root: string;
  readonly prod_root: string;
  readonly runtime_url: string;
  readonly runtime_port: number;
  readonly web_url: string;
  readonly web_port: number;
  readonly runtime_task: string;
  readonly web_task: string;
  readonly data_dir: string;
  readonly sources: Readonly<{
    environment: string;
    registry: string;
    main_root: string;
    prod_root: string;
    runtime_url: string;
    web_url: string;
    runtime_task: string;
    web_task: string;
    data_dir: string;
  }>;
}

export interface ResolveDeployTargetOptions {
  readonly mainRootDefault: string;
  readonly environmentFlag?: string | null;
  readonly registryFileFlag?: string | null;
  readonly host: {
    resolve: (...parts: string[]) => string;
    readFile?: (path: string) => string;
    platform?: string;
  };
}

const TASK_NAME_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_. \\-]{0,127}$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export const DEFAULT_ENVIRONMENT_REGISTRY: EnvironmentRegistry = Object.freeze({
  schema: ENVIRONMENT_REGISTRY_SCHEMA,
  default_environment: 'production',
  environments: Object.freeze({
    production: Object.freeze({
      name: 'production',
      instance_role: 'production',
      root: DEFAULT_PRODUCTION_ROOT,
      runtime_host: '127.0.0.1',
      runtime_port: DEFAULT_MACHINE_PORTS.runtime,
      web_port: DEFAULT_MACHINE_PORTS.web,
      showcase_port: DEFAULT_MACHINE_PORTS.showcase,
      comfy_port: DEFAULT_MACHINE_PORTS.comfy,
      runtime_url: `http://127.0.0.1:${DEFAULT_MACHINE_PORTS.runtime}`,
      web_url: `http://127.0.0.1:${DEFAULT_MACHINE_PORTS.web}`,
      runtime_task_name: `ACP-Runtime-${DEFAULT_MACHINE_PORTS.runtime}`,
      web_task_name: `ACP-Web-${DEFAULT_MACHINE_PORTS.web}`,
      data_dir_relative: DEFAULT_ENVIRONMENT_DATA_DIR_RELATIVE,
    }),
    local: Object.freeze({
      name: 'local',
      instance_role: 'isolated',
      root: null,
      runtime_host: '127.0.0.1',
      runtime_port: DEFAULT_LOCAL_PORTS.runtime,
      web_port: DEFAULT_LOCAL_PORTS.web,
      showcase_port: DEFAULT_LOCAL_PORTS.showcase,
      comfy_port: DEFAULT_LOCAL_PORTS.comfy,
      runtime_url: `http://127.0.0.1:${DEFAULT_LOCAL_PORTS.runtime}`,
      web_url: `http://127.0.0.1:${DEFAULT_LOCAL_PORTS.web}`,
      runtime_task_name: `ACP-Runtime-${DEFAULT_LOCAL_PORTS.runtime}`,
      web_task_name: `ACP-Web-${DEFAULT_LOCAL_PORTS.web}`,
      data_dir_relative: DEFAULT_ENVIRONMENT_DATA_DIR_RELATIVE,
    }),
  }),
});

function normalizeHttpUrl(raw: string, label: string): { url: string; parsed: URL; port: number } {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new EnvironmentResolutionError('ENVIRONMENT_REGISTRY_INVALID', `${label} 不是合法的 URL：${raw}`, `将 ${label} 设为合法的 http(s) 地址。`);
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new EnvironmentResolutionError('ENVIRONMENT_REGISTRY_INVALID', `${label} 必须是 HTTP(S) URL：${raw}`, `将 ${label} 设为 http:// 或 https:// 地址。`);
  }
  const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
  return { url: trimmed.replace(/\/+$/, ''), parsed, port };
}

function normalizePathString(value: string, platform?: string): string {
  const cleaned = value.trim().replaceAll('\\', '/').replace(/\/+$/, '');
  const isWin = platform ? platform === 'win32' : /^[A-Za-z]:\//.test(cleaned);
  return isWin ? cleaned.toLowerCase() : cleaned;
}

function sameResolvedPath(a: string, b: string, resolveFn?: (...parts: string[]) => string, platform?: string): boolean {
  const resolvedA = resolveFn ? resolveFn(a) : a;
  const resolvedB = resolveFn ? resolveFn(b) : b;
  return normalizePathString(resolvedA, platform) === normalizePathString(resolvedB, platform);
}

function validatePort(value: unknown, label: string, minimum = 1): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < minimum || value > 65535) {
    throw new EnvironmentResolutionError('ENVIRONMENT_REGISTRY_INVALID', `${label} 必须是 ${minimum} 到 65535 的整数端口`, `修正登记文件中的 ${label}。`);
  }
  return value;
}

function parseEnvironmentName(raw: string, source: string): EnvironmentName {
  const normalized = raw.trim().toLowerCase();
  const match = ENVIRONMENT_NAMES.find(candidate => candidate === normalized);
  if (!match) {
    throw new EnvironmentResolutionError(
      'ENVIRONMENT_INVALID',
      `${source}=${raw} 不是合法的环境名（允许：${ENVIRONMENT_NAMES.join(' / ')}）`,
      `将 ${source} 设为 ${ENVIRONMENT_NAMES.join(' 或 ')}，或不设置。`,
      { source, value: raw, allowed: ENVIRONMENT_NAMES },
    );
  }
  return match;
}

function trailingPortOfTaskName(taskName: string): number | null {
  const match = /-(\d+)$/.exec(taskName.trim());
  if (!match) return null;
  const parsed = Number(match[1]);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535 ? parsed : null;
}

function parseProfileOverride(name: EnvironmentName, raw: unknown, base: EnvironmentProfile, sourceLabel: string): EnvironmentProfile {
  if (raw === undefined) return base;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EnvironmentResolutionError('ENVIRONMENT_REGISTRY_INVALID', `${sourceLabel} 中 environments.${name} 必须是对象`, `检查 ${sourceLabel} 的 JSON 结构。`);
  }
  const entry = raw as Record<string, unknown>;
  const allowedKeys = new Set([
    'name', 'instance_role', 'root', 'runtime_host', 'runtime_port', 'web_port', 'showcase_port', 'comfy_port',
    'runtime_url', 'web_url', 'runtime_task_name', 'web_task_name', 'data_dir_relative',
  ]);
  for (const key of Object.keys(entry)) {
    if (!allowedKeys.has(key)) {
      throw new EnvironmentResolutionError('ENVIRONMENT_REGISTRY_INVALID', `${sourceLabel} 中 environments.${name} 含未知字段 ${key}`, `移除未知字段 ${key}，只使用 ${ENVIRONMENT_REGISTRY_SCHEMA} 定义的字段。`);
    }
  }
  if (entry.name !== undefined && entry.name !== name) {
    throw new EnvironmentResolutionError('ENVIRONMENT_REGISTRY_INVALID', `${sourceLabel} 中 environments.${name}.name (${String(entry.name)}) 与键名 ${name} 不一致`, `将 name 设为 ${name} 或省略。`);
  }
  const runtimeHost = entry.runtime_host !== undefined
    ? (typeof entry.runtime_host === 'string' && entry.runtime_host.trim() ? entry.runtime_host.trim() : (() => { throw new EnvironmentResolutionError('ENVIRONMENT_REGISTRY_INVALID', `${sourceLabel} 中 environments.${name}.runtime_host 必须是非空字符串`, '修正 runtime_host。'); })())
    : base.runtime_host;
  const runtimePort = entry.runtime_port !== undefined ? validatePort(entry.runtime_port, `environments.${name}.runtime_port`) : base.runtime_port;
  const webPort = entry.web_port !== undefined ? validatePort(entry.web_port, `environments.${name}.web_port`) : base.web_port;
  const showcasePort = entry.showcase_port !== undefined ? validatePort(entry.showcase_port, `environments.${name}.showcase_port`) : base.showcase_port;
  const comfyPort = entry.comfy_port !== undefined ? validatePort(entry.comfy_port, `environments.${name}.comfy_port`) : base.comfy_port;

  const urlHost = runtimeHost === '0.0.0.0' || runtimeHost === '::' ? '127.0.0.1' : runtimeHost;
  const derivedRuntimeUrl = `http://${urlHost}:${runtimePort}`;
  const derivedWebUrl = `http://127.0.0.1:${webPort}`;

  const runtimeUrl = entry.runtime_url !== undefined
    ? (() => {
      if (typeof entry.runtime_url !== 'string' || !entry.runtime_url.trim()) {
        throw new EnvironmentResolutionError('ENVIRONMENT_REGISTRY_INVALID', `${sourceLabel} 中 environments.${name}.runtime_url 必须是非空字符串`, '修正 runtime_url。');
      }
      const checked = normalizeHttpUrl(entry.runtime_url, `environments.${name}.runtime_url`);
      if (checked.port !== runtimePort) {
        throw new EnvironmentResolutionError(
          'ENVIRONMENT_REGISTRY_INVALID',
          `${sourceLabel} 中 environments.${name}.runtime_url 端口 (${checked.port}) 与 runtime_port (${runtimePort}) 不一致`,
          '使 runtime_url 与 runtime_port 保持一致，或省略 runtime_url 由端口自动推导。',
        );
      }
      return checked.url;
    })()
    : derivedRuntimeUrl;

  const webUrl = entry.web_url !== undefined
    ? (() => {
      if (typeof entry.web_url !== 'string' || !entry.web_url.trim()) {
        throw new EnvironmentResolutionError('ENVIRONMENT_REGISTRY_INVALID', `${sourceLabel} 中 environments.${name}.web_url 必须是非空字符串`, '修正 web_url。');
      }
      const checked = normalizeHttpUrl(entry.web_url, `environments.${name}.web_url`);
      if (checked.port !== webPort) {
        throw new EnvironmentResolutionError(
          'ENVIRONMENT_REGISTRY_INVALID',
          `${sourceLabel} 中 environments.${name}.web_url 端口 (${checked.port}) 与 web_port (${webPort}) 不一致`,
          '使 web_url 与 web_port 保持一致，或省略 web_url 由端口自动推导。',
        );
      }
      return checked.url;
    })()
    : derivedWebUrl;

  let root: string | null = base.root;
  if (entry.root !== undefined) {
    if (entry.root === null) {
      if (name === 'production') {
        throw new EnvironmentResolutionError('ENVIRONMENT_REGISTRY_INVALID', `${sourceLabel} 中 environments.production.root 不能为空`, '为 production 指定明确的生产工作树根目录路径。');
      }
      root = null;
    } else if (typeof entry.root === 'string' && entry.root.trim()) {
      root = entry.root.trim();
    } else {
      throw new EnvironmentResolutionError('ENVIRONMENT_REGISTRY_INVALID', `${sourceLabel} 中 environments.${name}.root 必须是非空路径字符串`, '修正 root 路径。');
    }
  }

  let instanceRole: InstanceRole = base.instance_role;
  if (entry.instance_role !== undefined) {
    if (typeof entry.instance_role !== 'string' || !INSTANCE_ROLES.includes(entry.instance_role as InstanceRole)) {
      throw new EnvironmentResolutionError('ENVIRONMENT_REGISTRY_INVALID', `${sourceLabel} 中 environments.${name}.instance_role 非法：${String(entry.instance_role)}`, `使用 ${INSTANCE_ROLES.join(' / ')}。`);
    }
    instanceRole = entry.instance_role as InstanceRole;
    if (name === 'production' && instanceRole !== 'production') {
      throw new EnvironmentResolutionError('ENVIRONMENT_REGISTRY_INVALID', `${sourceLabel} 中 production 环境的 instance_role 必须为 production`, '将 environments.production.instance_role 设为 production。');
    }
    if (name === 'local' && instanceRole === 'production') {
      throw new EnvironmentResolutionError('ENVIRONMENT_REGISTRY_INVALID', `${sourceLabel} 中 local 环境的 instance_role 不能为 production`, '将 environments.local.instance_role 设为 isolated 或 test。');
    }
  }

  const runtimeTaskName = entry.runtime_task_name !== undefined
    ? (typeof entry.runtime_task_name === 'string' && TASK_NAME_PATTERN.test(entry.runtime_task_name.trim()) ? entry.runtime_task_name.trim()
      : (() => { throw new EnvironmentResolutionError('ENVIRONMENT_REGISTRY_INVALID', `${sourceLabel} 中 environments.${name}.runtime_task_name 非法`, '修正 runtime_task_name。'); })())
    : `ACP-Runtime-${runtimePort}`;
  const webTaskName = entry.web_task_name !== undefined
    ? (typeof entry.web_task_name === 'string' && TASK_NAME_PATTERN.test(entry.web_task_name.trim()) ? entry.web_task_name.trim()
      : (() => { throw new EnvironmentResolutionError('ENVIRONMENT_REGISTRY_INVALID', `${sourceLabel} 中 environments.${name}.web_task_name 非法`, '修正 web_task_name。'); })())
    : `ACP-Web-${webPort}`;
  const dataDirRelative = entry.data_dir_relative !== undefined
    ? (typeof entry.data_dir_relative === 'string' && entry.data_dir_relative.trim() ? entry.data_dir_relative.trim()
      : (() => { throw new EnvironmentResolutionError('ENVIRONMENT_REGISTRY_INVALID', `${sourceLabel} 中 environments.${name}.data_dir_relative 必须是非空字符串`, '修正 data_dir_relative。'); })())
    : base.data_dir_relative;

  return Object.freeze({
    name,
    instance_role: instanceRole,
    root,
    runtime_host: runtimeHost,
    runtime_port: runtimePort,
    web_port: webPort,
    showcase_port: showcasePort,
    comfy_port: comfyPort,
    runtime_url: runtimeUrl,
    web_url: webUrl,
    runtime_task_name: runtimeTaskName,
    web_task_name: webTaskName,
    data_dir_relative: dataDirRelative,
  });
}

/** Validates and normalizes an `acp-environment-registry-v1` object onto `DEFAULT_ENVIRONMENT_REGISTRY`. */
export function parseEnvironmentRegistry(raw: unknown, sourceLabel = 'environment registry'): EnvironmentRegistry {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EnvironmentResolutionError('ENVIRONMENT_REGISTRY_INVALID', `${sourceLabel} 必须是 JSON 对象`, `确保 ${sourceLabel} 符合 ${ENVIRONMENT_REGISTRY_SCHEMA}。`);
  }
  const doc = raw as Record<string, unknown>;
  if (doc.schema !== ENVIRONMENT_REGISTRY_SCHEMA) {
    throw new EnvironmentResolutionError(
      'ENVIRONMENT_REGISTRY_INVALID',
      `${sourceLabel} 的 schema 为 ${String(doc.schema ?? '缺失')}，应为 ${ENVIRONMENT_REGISTRY_SCHEMA}`,
      `在登记文件中声明 "schema": "${ENVIRONMENT_REGISTRY_SCHEMA}"。`,
    );
  }
  const defaultEnv: EnvironmentName = doc.default_environment !== undefined
    ? (typeof doc.default_environment === 'string' ? parseEnvironmentName(doc.default_environment, `${sourceLabel}.default_environment`)
      : (() => { throw new EnvironmentResolutionError('ENVIRONMENT_REGISTRY_INVALID', `${sourceLabel}.default_environment 必须是字符串`, `将其设为 ${ENVIRONMENT_NAMES.join(' 或 ')}。`); })())
    : DEFAULT_ENVIRONMENT_REGISTRY.default_environment;

  const envs = doc.environments;
  if (!envs || typeof envs !== 'object' || Array.isArray(envs)) {
    throw new EnvironmentResolutionError('ENVIRONMENT_REGISTRY_INVALID', `${sourceLabel} 缺少 environments 对象`, '提供 environments.production / environments.local 配置。');
  }
  const envRecord = envs as Record<string, unknown>;
  for (const key of Object.keys(envRecord)) {
    if (!ENVIRONMENT_NAMES.includes(key as EnvironmentName)) {
      throw new EnvironmentResolutionError('ENVIRONMENT_REGISTRY_INVALID', `${sourceLabel} 包含未知环境 ${key}（允许：${ENVIRONMENT_NAMES.join(' / ')}）`, `仅在 environments 中登记 ${ENVIRONMENT_NAMES.join(' / ')}。`);
    }
  }
  return Object.freeze({
    schema: ENVIRONMENT_REGISTRY_SCHEMA,
    default_environment: defaultEnv,
    environments: Object.freeze({
      production: parseProfileOverride('production', envRecord.production, DEFAULT_ENVIRONMENT_REGISTRY.environments.production, sourceLabel),
      local: parseProfileOverride('local', envRecord.local, DEFAULT_ENVIRONMENT_REGISTRY.environments.local, sourceLabel),
    }),
  });
}

/** Loads the active environment registry from `--env-registry`, `ACP_ENV_REGISTRY_FILE`, `ACP_ENV_REGISTRY_JSON`, or the built-in default. Fails closed on missing/invalid explicit registries. */
export function loadEnvironmentRegistry(env: MachineEnvironment, options: { registryFile?: string | null; host?: EnvironmentRegistryHost } = {}): LoadedEnvironmentRegistry {
  const flagFile = options.registryFile?.trim() || '';
  const envFile = env.ACP_ENV_REGISTRY_FILE?.trim() || '';
  const envJson = env.ACP_ENV_REGISTRY_JSON?.trim() || '';

  if (flagFile && envFile && !sameResolvedPath(flagFile, envFile, options.host?.resolve, options.host?.platform)) {
    throw new EnvironmentResolutionError(
      'ENVIRONMENT_MISMATCH',
      `--env-registry (${flagFile}) 与 ACP_ENV_REGISTRY_FILE (${envFile}) 指向不同登记文件`,
      '只保留一份环境登记来源，或使两者指向同一路径。',
      { flag_file: flagFile, env_file: envFile },
    );
  }
  const file = flagFile || envFile;
  if (file && envJson) {
    throw new EnvironmentResolutionError(
      'ENVIRONMENT_MISMATCH',
      '同时设置了环境登记文件与 ACP_ENV_REGISTRY_JSON，目标来源冲突',
      '二选一：仅设置 ACP_ENV_REGISTRY_FILE / --env-registry，或仅设置 ACP_ENV_REGISTRY_JSON。',
      { registry_file: file },
    );
  }
  if (envJson) {
    let parsed: unknown;
    try { parsed = JSON.parse(envJson); }
    catch (error) {
      throw new EnvironmentResolutionError('ENVIRONMENT_REGISTRY_INVALID', `ACP_ENV_REGISTRY_JSON 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`, '修正 ACP_ENV_REGISTRY_JSON 或改用 ACP_ENV_REGISTRY_FILE。');
    }
    return { registry: parseEnvironmentRegistry(parsed, 'ACP_ENV_REGISTRY_JSON'), source: 'ACP_ENV_REGISTRY_JSON', registry_path: null, explicit: true };
  }
  if (file) {
    const resolvedPath = options.host?.resolve ? options.host.resolve(file) : file;
    const sourceTag = flagFile ? '--env-registry' : 'ACP_ENV_REGISTRY_FILE';
    if (!options.host?.readFile) {
      throw new EnvironmentResolutionError(
        'ENVIRONMENT_REGISTRY_INVALID',
        `${sourceTag}=${file} 已设置，但当前运行环境未提供文件读取宿主，无法加载登记文件`,
        '在 Node 入口传入文件读取宿主，或通过 ACP_ENV_REGISTRY_JSON 传入已解析登记内容。',
        { registry_path: resolvedPath },
      );
    }
    let text: string;
    try { text = options.host.readFile(resolvedPath); }
    catch (error) {
      throw new EnvironmentResolutionError(
        'ENVIRONMENT_REGISTRY_INVALID',
        `无法读取环境登记文件 ${resolvedPath}：${error instanceof Error ? error.message : String(error)}`,
        `核对 ${sourceTag} 路径是否存在且可读，绝不会静默回退到旧默认值。`,
        { registry_path: resolvedPath },
      );
    }
    let parsed: unknown;
    try { parsed = JSON.parse(text); }
    catch (error) {
      throw new EnvironmentResolutionError(
        'ENVIRONMENT_REGISTRY_INVALID',
        `环境登记文件 ${resolvedPath} 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`,
        `修复 ${resolvedPath} 的 JSON 语法并符合 ${ENVIRONMENT_REGISTRY_SCHEMA}。`,
        { registry_path: resolvedPath },
      );
    }
    return { registry: parseEnvironmentRegistry(parsed, resolvedPath), source: `${sourceTag}:${resolvedPath}`, registry_path: resolvedPath, explicit: true };
  }
  return { registry: DEFAULT_ENVIRONMENT_REGISTRY, source: 'builtin_default', registry_path: null, explicit: false };
}

/** Resolves the active environment (`production` | `local`) and validates explicit environment selectors and expectations. */
export function resolveEnvironmentProfile(env: MachineEnvironment, options: ResolveEnvironmentOptions = {}): ResolvedEnvironmentProfile {
  const loaded = loadEnvironmentRegistry(env, { registryFile: options.registryFile, host: options.host });
  const candidates: Array<{ source: string; value: EnvironmentName }> = [];
  if (options.environment?.trim()) candidates.push({ source: '--env', value: parseEnvironmentName(options.environment, '--env') });
  if (options.deployMode && env.ACP_DEPLOY_ENV?.trim()) candidates.push({ source: 'ACP_DEPLOY_ENV', value: parseEnvironmentName(env.ACP_DEPLOY_ENV, 'ACP_DEPLOY_ENV') });
  if (env.ACP_ENV?.trim()) candidates.push({ source: 'ACP_ENV', value: parseEnvironmentName(env.ACP_ENV, 'ACP_ENV') });

  for (let i = 1; i < candidates.length; i++) {
    if (candidates[i]!.value !== candidates[0]!.value) {
      throw new EnvironmentResolutionError(
        'ENVIRONMENT_MISMATCH',
        `环境选择冲突：${candidates[0]!.source}=${candidates[0]!.value} 与 ${candidates[i]!.source}=${candidates[i]!.value} 不一致`,
        '统一环境标识（ACP_ENV / ACP_DEPLOY_ENV / --env），不混用不同环境配置。',
        { selectors: candidates },
      );
    }
  }

  const chosen = candidates[0]
    ? { environment: candidates[0].value, source: candidates[0].source }
    : { environment: loaded.registry.default_environment, source: loaded.explicit ? `${loaded.source}.default_environment` : 'default' };

  if (env.ACP_EXPECT_ENV?.trim()) {
    const expected = parseEnvironmentName(env.ACP_EXPECT_ENV, 'ACP_EXPECT_ENV');
    if (expected !== chosen.environment) {
      throw new EnvironmentResolutionError(
        'ENVIRONMENT_MISMATCH',
        `期望环境 ACP_EXPECT_ENV=${expected}，但当前解析到 ${chosen.environment}（来源：${chosen.source}）`,
        `切回 ${expected} 环境配置，或更正 ACP_EXPECT_ENV。`,
        { expected, actual: chosen.environment, source: chosen.source },
      );
    }
  }

  if (options.requiredEnvironment && chosen.environment !== options.requiredEnvironment) {
    throw new EnvironmentResolutionError(
      'ENVIRONMENT_MISMATCH',
      `当前命令要求 ${options.requiredEnvironment} 环境，但配置解析为 ${chosen.environment}（来源：${chosen.source}）`,
      `切换到 ${options.requiredEnvironment} 环境（例如移除 ACP_ENV=${chosen.environment} 或改用 --env ${options.requiredEnvironment}）。`,
      { required: options.requiredEnvironment, actual: chosen.environment, source: chosen.source },
    );
  }

  return {
    environment: chosen.environment,
    environment_source: chosen.source,
    profile: loaded.registry.environments[chosen.environment],
    registry: loaded.registry,
    registry_source: loaded.source,
    registry_path: loaded.registry_path,
    registry_explicit: loaded.explicit,
  };
}

function parseExplicitPortEnv(raw: string | undefined, name: string): number | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new EnvironmentResolutionError('TARGET_MISMATCH', `${name}=${raw} 不是合法端口（1-65535）`, `修正或取消 ${name}。`, { variable: name, value: raw });
  }
  return value;
}

/**
 * Resolves and validates the full deployment target for `scripts/deploy-production.mjs`.
 * Pure read-only: performs zero filesystem writes, zero locks, zero git calls, zero network calls.
 * Refuses (exit code 2) on any environment mismatch, split-brain partial override, or contradicting env var.
 */
export function resolveDeployTarget(env: MachineEnvironment, options: ResolveDeployTargetOptions): ResolvedDeployTarget {
  const { resolve, readFile, platform } = options.host;
  const resolvedEnv = resolveEnvironmentProfile(env, {
    environment: options.environmentFlag,
    deployMode: true,
    requiredEnvironment: 'production',
    registryFile: options.registryFileFlag,
    host: { resolve, readFile, platform },
  });
  const profile = resolvedEnv.profile;

  // Test-gate guard: when ACP_URL points at the loopback discard port (test-all / verify), require explicit stand-in targets (or explicit registry).
  const rawAcpUrl = env.ACP_URL?.trim();
  const isTestDiscardUrl = rawAcpUrl === TEST_DISCARD_RUNTIME_URL;
  const rawDeployProdRoot = env.ACP_DEPLOY_PROD_ROOT?.trim() || '';
  const rawDeployRuntimeUrl = env.ACP_DEPLOY_RUNTIME_URL?.trim() || '';
  const rawDeployWebUrl = env.ACP_DEPLOY_WEB_URL?.trim() || '';
  const rawDeployMainRoot = env.ACP_DEPLOY_MAIN_ROOT?.trim() || '';
  const rawDeployDataDir = env.ACP_DEPLOY_DATA_DIR?.trim() || '';
  const rawDeployWebTask = env.ACP_DEPLOY_WEB_TASK?.trim() || '';
  const rawRuntimeTask = env.ACP_RUNTIME_TASK_NAME?.trim() || '';

  if (isTestDiscardUrl && !resolvedEnv.registry_explicit && !(rawDeployRuntimeUrl && rawDeployProdRoot)) {
    throw new EnvironmentResolutionError(
      'TEST_ENVIRONMENT',
      '测试环境（ACP_URL 指向 127.0.0.1:9）里不能对真实生产运行：请设 ACP_DEPLOY_RUNTIME_URL 和 ACP_DEPLOY_PROD_ROOT（或显式 --env-registry）指向替身',
      '在测试中传入隔离替身的 ACP_DEPLOY_PROD_ROOT 与 ACP_DEPLOY_RUNTIME_URL，或使用测试登记文件。',
    );
  }

  // Role consistency guards: production deploy cannot run under non-production role expectations.
  const expectRole = env.ACP_EXPECT_ROLE?.trim().toLowerCase();
  if (expectRole && expectRole !== 'production') {
    throw new EnvironmentResolutionError(
      'TARGET_MISMATCH',
      `部署目标为 production，但 ACP_EXPECT_ROLE=${env.ACP_EXPECT_ROLE} 期望非生产角色`,
      '清除非生产的 ACP_EXPECT_ROLE，或确认当前会话是否误连了隔离环境。',
      { variable: 'ACP_EXPECT_ROLE', value: env.ACP_EXPECT_ROLE, expected: 'production' },
    );
  }
  const instanceRole = env.ACP_INSTANCE_ROLE?.trim().toLowerCase();
  if (instanceRole && instanceRole !== 'production') {
    throw new EnvironmentResolutionError(
      'TARGET_MISMATCH',
      `部署目标为 production，但 ACP_INSTANCE_ROLE=${env.ACP_INSTANCE_ROLE} 声明了非生产实例角色`,
      '清除非生产的 ACP_INSTANCE_ROLE，避免跨环境误部署。',
      { variable: 'ACP_INSTANCE_ROLE', value: env.ACP_INSTANCE_ROLE, expected: 'production' },
    );
  }

  const mainRoot = resolve(rawDeployMainRoot || options.mainRootDefault);
  const mainRootSource = rawDeployMainRoot ? 'ACP_DEPLOY_MAIN_ROOT' : 'script_checkout';

  const profileProdRoot = resolve(profile.root ?? DEFAULT_PRODUCTION_ROOT);
  const prodRoot = rawDeployProdRoot ? resolve(rawDeployProdRoot) : profileProdRoot;
  const prodRootSource = rawDeployProdRoot ? 'ACP_DEPLOY_PROD_ROOT' : resolvedEnv.registry_source;

  const runtimeParsed = normalizeHttpUrl(rawDeployRuntimeUrl || profile.runtime_url, rawDeployRuntimeUrl ? 'ACP_DEPLOY_RUNTIME_URL' : 'production.runtime_url');
  const runtimeUrl = runtimeParsed.url;
  const runtimePort = runtimeParsed.port;
  const runtimeUrlSource = rawDeployRuntimeUrl ? 'ACP_DEPLOY_RUNTIME_URL' : resolvedEnv.registry_source;

  const webParsed = normalizeHttpUrl(rawDeployWebUrl || profile.web_url, rawDeployWebUrl ? 'ACP_DEPLOY_WEB_URL' : 'production.web_url');
  const webUrl = webParsed.url;
  const webPort = webParsed.port;
  const webUrlSource = rawDeployWebUrl ? 'ACP_DEPLOY_WEB_URL' : resolvedEnv.registry_source;

  const webTask = rawDeployWebTask
    || (rawDeployWebUrl && webPort !== profile.web_port ? `ACP-Web-${webPort}` : profile.web_task_name);
  const webTaskSource = rawDeployWebTask
    ? 'ACP_DEPLOY_WEB_TASK'
    : (rawDeployWebUrl && webPort !== profile.web_port ? 'derived_from_web_url' : resolvedEnv.registry_source);

  const runtimeTask = rawRuntimeTask
    || (rawDeployRuntimeUrl && runtimePort !== profile.runtime_port ? `ACP-Runtime-${runtimePort}` : profile.runtime_task_name);
  const runtimeTaskSource = rawRuntimeTask
    ? 'ACP_RUNTIME_TASK_NAME'
    : (rawDeployRuntimeUrl && runtimePort !== profile.runtime_port ? 'derived_from_runtime_url' : resolvedEnv.registry_source);

  const rawDataDirEnv = env.ACP_DATA_DIR?.trim() || '';
  const rawDataRootEnv = env.ACP_DATA_ROOT?.trim() || '';
  const dataDir = resolve(mainRoot, rawDeployDataDir || rawDataDirEnv || rawDataRootEnv || profile.data_dir_relative);
  const dataDirSource = rawDeployDataDir
    ? 'ACP_DEPLOY_DATA_DIR'
    : rawDataDirEnv
      ? 'ACP_DATA_DIR'
      : rawDataRootEnv
        ? 'ACP_DATA_ROOT'
        : resolvedEnv.registry_explicit
          ? resolvedEnv.registry_source
          : 'derived_from_main_root';

  // ---- Mismatch Guards (fail closed before any side effect) ----

  // 1. mainRoot and prodRoot must not be the same checkout.
  if (sameResolvedPath(mainRoot, prodRoot, resolve, platform)) {
    throw new EnvironmentResolutionError(
      'TARGET_MISMATCH',
      `开发主检出 (${mainRoot}) 与生产工作树 (${prodRoot}) 指向同一目录`,
      '生产工作树必须独立于开发主检出；检查登记文件或 ACP_DEPLOY_MAIN_ROOT / ACP_DEPLOY_PROD_ROOT。',
      { main_root: mainRoot, prod_root: prodRoot },
    );
  }

  // 2. When an explicit registry is provided, ACP_DEPLOY_* overrides must not contradict the registered production profile.
  if (resolvedEnv.registry_explicit) {
    if (rawDeployProdRoot && !sameResolvedPath(prodRoot, profileProdRoot, resolve, platform)) {
      throw new EnvironmentResolutionError(
        'TARGET_MISMATCH',
        `ACP_DEPLOY_PROD_ROOT (${prodRoot}) 与环境登记 (${resolvedEnv.registry_source}) 的 production.root (${profileProdRoot}) 不一致`,
        '去掉矛盾的 ACP_DEPLOY_PROD_ROOT，或更新环境登记文件使目标一致。',
        { field: 'prod_root', override: prodRoot, registered: profileProdRoot, registry: resolvedEnv.registry_source },
      );
    }
    if (rawDeployRuntimeUrl && runtimeUrl !== profile.runtime_url) {
      throw new EnvironmentResolutionError(
        'TARGET_MISMATCH',
        `ACP_DEPLOY_RUNTIME_URL (${runtimeUrl}) 与环境登记 (${resolvedEnv.registry_source}) 的 production.runtime_url (${profile.runtime_url}) 不一致`,
        '去掉矛盾的 ACP_DEPLOY_RUNTIME_URL，或更新环境登记文件使目标一致。',
        { field: 'runtime_url', override: runtimeUrl, registered: profile.runtime_url, registry: resolvedEnv.registry_source },
      );
    }
    if (rawDeployWebUrl && webUrl !== profile.web_url) {
      throw new EnvironmentResolutionError(
        'TARGET_MISMATCH',
        `ACP_DEPLOY_WEB_URL (${webUrl}) 与环境登记 (${resolvedEnv.registry_source}) 的 production.web_url (${profile.web_url}) 不一致`,
        '去掉矛盾的 ACP_DEPLOY_WEB_URL，或更新环境登记文件使目标一致。',
        { field: 'web_url', override: webUrl, registered: profile.web_url, registry: resolvedEnv.registry_source },
      );
    }
    if (rawDeployWebTask && webTask !== profile.web_task_name) {
      throw new EnvironmentResolutionError(
        'TARGET_MISMATCH',
        `ACP_DEPLOY_WEB_TASK (${webTask}) 与环境登记 (${resolvedEnv.registry_source}) 的 production.web_task_name (${profile.web_task_name}) 不一致`,
        '去掉矛盾的 ACP_DEPLOY_WEB_TASK，或更新环境登记文件。',
        { field: 'web_task', override: webTask, registered: profile.web_task_name, registry: resolvedEnv.registry_source },
      );
    }
    if (rawRuntimeTask && runtimeTask !== profile.runtime_task_name) {
      throw new EnvironmentResolutionError(
        'TARGET_MISMATCH',
        `ACP_RUNTIME_TASK_NAME (${runtimeTask}) 与环境登记 (${resolvedEnv.registry_source}) 的 production.runtime_task_name (${profile.runtime_task_name}) 不一致`,
        '去掉矛盾的 ACP_RUNTIME_TASK_NAME，或更新环境登记文件使目标一致。',
        { field: 'runtime_task', override: runtimeTask, registered: profile.runtime_task_name, registry: resolvedEnv.registry_source },
      );
    }
  } else {
    // 3. Without an explicit registry, refuse half-overridden split-brain targets (changing root without runtime URL, or vice versa).
    const prodRootDiffersFromDefault = Boolean(rawDeployProdRoot) && !sameResolvedPath(prodRoot, profileProdRoot, resolve, platform);
    const runtimeDiffersFromDefault = Boolean(rawDeployRuntimeUrl) && runtimeUrl !== profile.runtime_url;
    if (prodRootDiffersFromDefault && !rawDeployRuntimeUrl) {
      throw new EnvironmentResolutionError(
        'TARGET_MISMATCH',
        `仅覆盖了 ACP_DEPLOY_PROD_ROOT (${prodRoot})，未指定匹配的 ACP_DEPLOY_RUNTIME_URL（否则会落到默认 ${profile.runtime_url}）`,
        '同时提供匹配的 ACP_DEPLOY_RUNTIME_URL，或改用统一的环境登记文件（--env-registry / ACP_ENV_REGISTRY_FILE）。',
        { prod_root: prodRoot, default_runtime_url: profile.runtime_url },
      );
    }
    if (runtimeDiffersFromDefault && !rawDeployProdRoot) {
      throw new EnvironmentResolutionError(
        'TARGET_MISMATCH',
        `仅覆盖了 ACP_DEPLOY_RUNTIME_URL (${runtimeUrl})，未指定匹配的 ACP_DEPLOY_PROD_ROOT（否则会快进默认目录 ${profileProdRoot}）`,
        '同时提供匹配的 ACP_DEPLOY_PROD_ROOT，或改用统一的环境登记文件（--env-registry / ACP_ENV_REGISTRY_FILE）。',
        { runtime_url: runtimeUrl, default_prod_root: profileProdRoot },
      );
    }
  }

  // 4. Shell ACP_URL / ACP_PORT / ACP_WEB_PORT / ACP_WEB_RUNTIME_URL must not contradict the resolved deploy target.
  if (rawAcpUrl && !isTestDiscardUrl) {
    const normalizedAcpUrl = normalizeHttpUrl(rawAcpUrl, 'ACP_URL').url;
    if (normalizedAcpUrl !== runtimeUrl) {
      throw new EnvironmentResolutionError(
        'TARGET_MISMATCH',
        `环境变量 ACP_URL (${normalizedAcpUrl}) 与解析后的部署目标 Runtime (${runtimeUrl}，来源：${runtimeUrlSource}) 不一致`,
        '对齐 ACP_URL 与部署目标（或改用同一份 --env-registry / ACP_ENV_REGISTRY_FILE），避免 cli/doctor 与部署脚本指向不同实例。',
        { variable: 'ACP_URL', value: normalizedAcpUrl, resolved_runtime_url: runtimeUrl, source: runtimeUrlSource },
      );
    }
  }
  const explicitAcpPort = parseExplicitPortEnv(env.ACP_PORT, 'ACP_PORT');
  if (explicitAcpPort !== null && explicitAcpPort !== runtimePort) {
    throw new EnvironmentResolutionError(
      'TARGET_MISMATCH',
      `环境变量 ACP_PORT (${explicitAcpPort}) 与部署目标 Runtime 端口 (${runtimePort}，${runtimeUrl}) 不一致`,
      '对齐 ACP_PORT 与部署目标端口，或清除多余的 ACP_PORT 覆盖。',
      { variable: 'ACP_PORT', value: explicitAcpPort, resolved_runtime_port: runtimePort },
    );
  }
  const explicitWebPort = parseExplicitPortEnv(env.ACP_WEB_PORT, 'ACP_WEB_PORT');
  if (explicitWebPort !== null && explicitWebPort !== webPort) {
    throw new EnvironmentResolutionError(
      'TARGET_MISMATCH',
      `环境变量 ACP_WEB_PORT (${explicitWebPort}) 与部署目标 Web 端口 (${webPort}，${webUrl}) 不一致`,
      '对齐 ACP_WEB_PORT 与部署目标 Web 端口，或清除多余的 ACP_WEB_PORT 覆盖。',
      { variable: 'ACP_WEB_PORT', value: explicitWebPort, resolved_web_port: webPort },
    );
  }
  const rawWebRuntimeUrl = env.ACP_WEB_RUNTIME_URL?.trim();
  if (rawWebRuntimeUrl && rawWebRuntimeUrl !== TEST_DISCARD_RUNTIME_URL) {
    const normalizedWebRuntime = normalizeHttpUrl(rawWebRuntimeUrl, 'ACP_WEB_RUNTIME_URL').url;
    if (normalizedWebRuntime !== runtimeUrl) {
      throw new EnvironmentResolutionError(
        'TARGET_MISMATCH',
        `环境变量 ACP_WEB_RUNTIME_URL (${normalizedWebRuntime}) 与部署目标 Runtime (${runtimeUrl}) 不一致`,
        '对齐 ACP_WEB_RUNTIME_URL 与部署目标 Runtime。',
        { variable: 'ACP_WEB_RUNTIME_URL', value: normalizedWebRuntime, resolved_runtime_url: runtimeUrl },
      );
    }
  }

  // 5. Task-name port suffix sanity check (when task name explicitly encodes a port like ACP-Web-5174 / ACP-Runtime-8789).
  const webTaskPort = trailingPortOfTaskName(webTask);
  if (webTaskPort !== null && webTaskPort !== webPort) {
    throw new EnvironmentResolutionError(
      'TARGET_MISMATCH',
      `网页计划任务名 ${webTask} 指向端口 ${webTaskPort}，与部署目标 Web 端口 ${webPort} (${webUrl}) 不一致`,
      `调整 ACP_DEPLOY_WEB_TASK 或登记文件中的 web_task_name 使其匹配端口 ${webPort}。`,
      { web_task: webTask, web_task_port: webTaskPort, web_port: webPort },
    );
  }
  const runtimeTaskPort = trailingPortOfTaskName(runtimeTask);
  if (runtimeTaskPort !== null && runtimeTaskPort !== runtimePort) {
    throw new EnvironmentResolutionError(
      'TARGET_MISMATCH',
      `Runtime 计划任务名 ${runtimeTask} 指向端口 ${runtimeTaskPort}，与部署目标 Runtime 端口 ${runtimePort} (${runtimeUrl}) 不一致`,
      `调整 ACP_RUNTIME_TASK_NAME 或登记文件中的 runtime_task_name 使其匹配端口 ${runtimePort}。`,
      { runtime_task: runtimeTask, runtime_task_port: runtimeTaskPort, runtime_port: runtimePort },
    );
  }

  return Object.freeze({
    environment: resolvedEnv.environment,
    environment_source: resolvedEnv.environment_source,
    instance_role: profile.instance_role,
    registry_source: resolvedEnv.registry_source,
    registry_path: resolvedEnv.registry_path,
    registry_explicit: resolvedEnv.registry_explicit,
    main_root: mainRoot,
    prod_root: prodRoot,
    runtime_url: runtimeUrl,
    runtime_port: runtimePort,
    web_url: webUrl,
    web_port: webPort,
    runtime_task: runtimeTask,
    web_task: webTask,
    data_dir: dataDir,
    sources: Object.freeze({
      environment: resolvedEnv.environment_source,
      registry: resolvedEnv.registry_source,
      main_root: mainRootSource,
      prod_root: prodRootSource,
      runtime_url: runtimeUrlSource,
      web_url: webUrlSource,
      runtime_task: runtimeTaskSource,
      web_task: webTaskSource,
      data_dir: dataDirSource,
    }),
  });
}

/** Checks whether a loopback URL's port disagrees with an explicit non-zero ACP_PORT setting. */
export function assertLoopbackPortMatchesUrl(runtimePort: number, runtimeUrl: string, explicitPort: boolean, explicitUrl: boolean): void {
  if (!explicitPort || !explicitUrl || runtimePort === 0 || runtimeUrl === TEST_DISCARD_RUNTIME_URL) return;
  try {
    const parsed = new URL(runtimeUrl);
    if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return;
    const urlPort = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
    if (urlPort !== runtimePort) {
      throw new EnvironmentResolutionError(
        'TARGET_MISMATCH',
        `ACP_PORT (${runtimePort}) 与 ACP_URL (${runtimeUrl}，端口 ${urlPort}) 不一致`,
        '使 ACP_PORT 与 ACP_URL 端口一致，或只设置其中一个。',
        { acp_port: runtimePort, acp_url: runtimeUrl, url_port: urlPort },
      );
    }
  } catch (error) {
    if (error instanceof EnvironmentResolutionError) throw error;
  }
}
