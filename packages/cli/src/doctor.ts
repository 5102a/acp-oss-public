import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { INSTANCE_ROLES, PlatformError, RUNTIME_API_PROTOCOL, inferredRoleOfUrl, type InstanceRole } from '@acp/contract';
import { catalogEntries, catalogRevision } from './command-registry.ts';
import { machineConfig } from './machine-config.ts';

/** What doctor and the role check need from a Runtime: one GET with a timeout (a failure carries `status` when the Runtime answered). service-maintenance.ts is not imported: it reads the machine configuration when it loads, and doctor must still run, and report it, when that configuration is broken. */
export interface RuntimeGet { get(path: string, timeoutMs?: number): Promise<any> }
export function runtimeGet(baseUrl: string, fetchImpl: typeof fetch = fetch): RuntimeGet {
  const base = baseUrl.replace(/\/+$/, '');
  return { async get(path, timeoutMs = 5000) {
    let response: Response;
    try { response = await fetchImpl(`${base}${path}`, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs) }); }
    catch (error) { throw Object.assign(new Error(`GET ${path}：Runtime 不可达（${error instanceof Error ? error.message : String(error)}）`), { status: null }); }
    if (!response.ok) throw Object.assign(new Error(`GET ${path} -> HTTP ${response.status}`), { status: response.status });
    try { return await response.json(); } catch { throw Object.assign(new Error(`GET ${path} 返回的不是 JSON`), { status: response.status }); }
  } };
}

/**
 * `acp doctor` and `acp whoami`: where am I, and can I work from here. doctor reads (offline part: Node, repo, configuration, entry; online part: the target Runtime's
 * /healthz, maintenance, build-info, instance role, API protocol and paid-gate mode); whoami never touches the network.
 * Both only report whether ACP_SOP_HUMAN_TOKEN / ACP_SOP_OPERATOR_TOKEN are set, never their values.
 */
export interface DoctorCheck { id: string; ok: boolean; detail: string; fix?: string; skipped?: boolean; warn?: boolean }

export const FALLBACK_MIN_NODE_MAJOR = 24;
const ROOT_PACKAGE_JSON = fileURLToPath(new URL('../../../package.json', import.meta.url));
const CREDENTIALS = ['ACP_SOP_HUMAN_TOKEN', 'ACP_SOP_OPERATOR_TOKEN'] as const;
const CHECK_TIMEOUT_MS = 5000;

/** Parses the minimum required Node major version from an npm `engines.node` range (e.g. `>=24`, `>=24.19.0`, `^24.0.0`, `24.x`). */
export function parseMinNodeMajor(range: string | undefined): number | null {
  if (typeof range !== 'string') return null;
  const trimmed = range.trim();
  if (!trimmed) return null;
  const gt = /^>\s*(\d+)(?:\.\d+(?:\.\d+)?)?(?:\s|$)/.exec(trimmed);
  if (gt) {
    const major = Number(gt[1]) + 1;
    return Number.isInteger(major) && major > 0 ? major : null;
  }
  const match = /^(?:>=|\^|~|=)?\s*(\d+)(?:\.(?:\d+|x|\*)(?:\.(?:\d+|x|\*))?)?(?:\s|$)/.exec(trimmed);
  if (!match) return null;
  const major = Number(match[1]);
  return Number.isInteger(major) && major > 0 ? major : null;
}

/** Parses the major version from a Node version string such as `v24.21.0` or `22.23.2`. */
export function parseNodeMajor(version: string | undefined): number | null {
  if (typeof version !== 'string') return null;
  const match = /^v?(\d+)(?:\.\d+(?:\.\d+)?)?(?:[-+].*)?$/.exec(version.trim());
  if (!match) return null;
  const major = Number(match[1]);
  return Number.isInteger(major) && major > 0 ? major : null;
}

export interface NodeRequirement { major: number; source: 'package.json' | 'fallback'; enginesNode: string | null }

/** Reads the single-source Node requirement from root `package.json#engines.node`, falling back to `FALLBACK_MIN_NODE_MAJOR` if unreadable. */
export function requiredNodeRequirement(packageJsonPath: string = ROOT_PACKAGE_JSON): NodeRequirement {
  try {
    const pkg = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as { engines?: { node?: unknown } };
    const enginesNode = typeof pkg?.engines?.node === 'string' ? pkg.engines.node.trim() : null;
    const parsed = parseMinNodeMajor(enginesNode ?? undefined);
    if (parsed !== null) return { major: parsed, source: 'package.json', enginesNode };
  } catch { /* fall back when package.json is absent or unreadable */ }
  return { major: FALLBACK_MIN_NODE_MAJOR, source: 'fallback', enginesNode: null };
}

const DEFAULT_NODE_REQUIREMENT = requiredNodeRequirement();
export const MIN_NODE_MAJOR = DEFAULT_NODE_REQUIREMENT.major;

/** ACP_EXPECT_ROLE: undefined when unset, the role when valid, null when set to something that is not a role. */
export function expectedRole(env: NodeJS.ProcessEnv = process.env): InstanceRole | null | undefined {
  const raw = env.ACP_EXPECT_ROLE?.trim().toLowerCase();
  if (!raw) return undefined;
  return INSTANCE_ROLES.find(role => role === raw) ?? null;
}

/** Which launcher started this process: acp.cmd / ./acp / acp.ps1 name themselves in ACP_ENTRY; otherwise the script node was given. */
export function cliEntry(env: NodeJS.ProcessEnv = process.env, argv1: string | undefined = process.argv[1]): { entry: string; fragile: boolean } {
  const named = env.ACP_ENTRY?.trim();
  if (named) return { entry: named, fragile: named === 'acp.cmd' };
  const script = (argv1 ?? '').replaceAll('\\', '/');
  if (script.endsWith('/bin/acp.mjs')) return { entry: 'node bin/acp.mjs', fragile: false };
  if (script.endsWith('/packages/cli/src/index.ts')) return { entry: 'packages/cli/src/index.ts（直接运行脚本，例如 pnpm cli）', fragile: false };
  return { entry: script || '未知', fragile: false };
}

const credentialState = (env: NodeJS.ProcessEnv) => Object.fromEntries(CREDENTIALS.map(name => [name, Boolean(env[name]?.trim())])) as Record<(typeof CREDENTIALS)[number], boolean>;

function configuration(baseUrlFlag: string | undefined, env: NodeJS.ProcessEnv) {
  const config = machineConfig(env);
  const target = baseUrlFlag ?? config.runtimeUrl;
  const targetSource = baseUrlFlag ? '--base-url' : env.ACP_URL?.trim() ? 'ACP_URL' : 'default';
  const dataSource = env.ACP_DATA_DIR?.trim() ? 'ACP_DATA_DIR' : env.ACP_DATA_ROOT?.trim() ? 'ACP_DATA_ROOT' : 'default';
  const label = (source: string, fallback: string) => source === 'default' ? fallback : `来自 ${source}`;
  return { target, targetSource, targetLabel: label(targetSource, `默认，127.0.0.1:${config.runtimePort}`), dataDir: config.dataDir, dataSource, dataLabel: label(dataSource, '默认'), repoRoot: config.repoRoot };
}

export interface WhoamiOptions { baseUrl?: string; env?: NodeJS.ProcessEnv }
/** Offline and instant: the target, the data directory, the role known without asking the Runtime, the protocol and catalog the CLI speaks, the launcher. */
export function whoami(options: WhoamiOptions = {}) {
  const env = options.env ?? process.env;
  const config = configuration(options.baseUrl, env);
  const expected = expectedRole(env);
  const role = expected ? { value: expected, source: 'expected_env' as const, verified: false }
    : { value: inferredRoleOfUrl(config.target), source: 'inferred_from_port' as const, verified: false };
  return {
    schema: 'acp-whoami-v1', target_url: config.target, target_source: config.targetSource, data_dir: config.dataDir, data_dir_source: config.dataSource,
    role, expect_role: expected === undefined ? null : expected,
    credentials: credentialState(env), protocol_version: 2, catalog_revision: catalogRevision(), api_protocol: RUNTIME_API_PROTOCOL,
    entry: cliEntry(env).entry, node: process.version,
    note: '角色未向 Runtime 核实（按端口推断或取自 ACP_EXPECT_ROLE）；acp doctor 会连 Runtime 核实',
  };
}

export interface DoctorOptions {
  baseUrl?: string;
  offline?: boolean;
  env?: NodeJS.ProcessEnv;
  http?: RuntimeGet;
  now?: () => string;
  nodeVersion?: string;
  nodeExecPath?: string;
  argv1?: string;
  packageJsonPath?: string;
}

async function readRuntime(http: RuntimeGet, path: string): Promise<{ ok: true; value: any } | { ok: false; status: number | null; error: string }> {
  try { return { ok: true, value: await http.get(path, CHECK_TIMEOUT_MS) }; }
  catch (error) { return { ok: false, status: (error as { status?: number }).status ?? null, error: error instanceof Error ? error.message : String(error) }; }
}

export async function runDoctor(options: DoctorOptions = {}) {
  const env = options.env ?? process.env;
  const checks: DoctorCheck[] = [], add = (check: DoctorCheck) => { checks.push(check); };

  // ---- offline ----
  const nodeReq = options.packageJsonPath ? requiredNodeRequirement(options.packageJsonPath) : DEFAULT_NODE_REQUIREMENT;
  const nodeVersion = options.nodeVersion ?? process.version;
  const nodeExecPath = options.nodeExecPath ?? process.execPath;
  const major = parseNodeMajor(nodeVersion);
  add({
    id: 'node',
    ok: major !== null && major >= nodeReq.major,
    detail: `Node ${nodeVersion}（${nodeExecPath}）`,
    fix: `需要 Node ${nodeReq.major} 或更新（${nodeReq.enginesNode ? `package.json engines.node: ${nodeReq.enginesNode}` : `最低主版本 ${nodeReq.major}`}）：安装后重新运行；也可用 ACP_NODE 指向较新的 node`,
  });
  let config: ReturnType<typeof configuration> | undefined;
  try { config = configuration(options.baseUrl, env); }
  catch (error) { add({ id: 'config', ok: false, detail: `配置无效：${error instanceof Error ? error.message : String(error)}`, fix: '检查 ACP_URL、ACP_PORT 等环境变量（必须是有效的 http(s) 地址和端口）' }); }
  const repoOk = config ? existsSync(join(config.repoRoot, 'packages', 'cli', 'src', 'index.ts')) : false;
  if (config) add({ id: 'repo', ok: repoOk, detail: `仓库根 ${config.repoRoot}`, fix: '不是 ACP 仓库根：设置 ACP_REPO_ROOT，或从仓库里运行 acp' });
  add({ id: 'cli', ok: true, detail: `协议 2，catalog_revision ${catalogRevision()}，${catalogEntries().length} 条命令，Runtime api_protocol ${RUNTIME_API_PROTOCOL}` });
  if (config) {
    add({ id: 'target', ok: true, detail: `目标 Runtime ${config.target}（${config.targetLabel}）；数据目录 ${config.dataDir}（${config.dataLabel}）${existsSync(config.dataDir) ? '' : '，本机不存在（连远端 Runtime 时正常）'}` });
  }
  const credentials = credentialState(env);
  add({ id: 'credentials', ok: true, warn: credentials.ACP_SOP_HUMAN_TOKEN,
    detail: `ACP_SOP_HUMAN_TOKEN ${credentials.ACP_SOP_HUMAN_TOKEN ? '已设置' : '未设置'}，ACP_SOP_OPERATOR_TOKEN ${credentials.ACP_SOP_OPERATOR_TOKEN ? '已设置' : '未设置'}（只报有无，不显示值）${credentials.ACP_SOP_HUMAN_TOKEN ? '；人工令牌是用户页面的凭据，Agent 不应持有' : ''}`,
    ...(credentials.ACP_SOP_HUMAN_TOKEN ? { fix: '从 Agent 的环境里去掉 ACP_SOP_HUMAN_TOKEN：人工决定由用户在页面做' } : {}) });
  const expected = expectedRole(env);
  if (expected === null) add({ id: 'expect_role', ok: false, detail: `ACP_EXPECT_ROLE=${env.ACP_EXPECT_ROLE} 不是实例角色`, fix: `ACP_EXPECT_ROLE 只能是 ${INSTANCE_ROLES.join(' / ')}，或不设置` });
  else if (expected) add({ id: 'expect_role', ok: true, detail: `ACP_EXPECT_ROLE=${expected}：所有非 read 命令写入前会核对 Runtime 的实例角色` });
  const launcher = cliEntry(env, options.argv1);
  add({ id: 'entry', ok: true, warn: launcher.fragile, detail: `入口 ${launcher.entry}${env.ACP_NODE?.trim() ? `；ACP_NODE=${env.ACP_NODE.trim()}` : ''}`,
    ...(launcher.fragile ? { fix: 'acp.cmd 遇到未加引号的 & % ^ 参数会被 cmd.exe 截断甚至执行：Agent 请用 node bin/acp.mjs（任何系统）或 ./acp（POSIX shell）' } : {}) });

  // ---- online ----
  const url = config?.target ?? options.baseUrl ?? '';
  let role: InstanceRole | null = null, apiProtocol: number | null = null;
  const skipOnline = (why: string, ids = ['runtime_health', 'maintenance', 'build_info', 'instance_role', 'api_protocol', 'paid_gate']) => { for (const id of ids) add({ id, ok: true, skipped: true, detail: why }); };
  if (options.offline) skipOnline('--offline：不连 Runtime');
  else if (!config) skipOnline('目标地址无效，跳过');
  else {
    const http = options.http ?? runtimeGet(url);
    const health = await readRuntime(http, '/healthz');
    if (!health.ok || health.value?.ok !== true) {
      add({ id: 'runtime_health', ok: false, detail: `Runtime ${url} 不可用：${health.ok ? '/healthz 没有返回 ok' : health.error}`,
        fix: '目标不对时用 ACP_URL 或 --base-url 指向正确的 Runtime；Runtime 没启动时用 acp service runtime-start 拉起（acp service status 查的是 ComfyUI，不是 Runtime）；恢复后重跑 acp doctor' });
      skipOnline('Runtime 不可达，跳过', ['maintenance', 'build_info', 'instance_role', 'api_protocol', 'paid_gate']);
    } else {
      add({ id: 'runtime_health', ok: true, detail: `Runtime ${url} 在线` });
      const maintenance = await readRuntime(http, '/runtime/maintenance');
      if (maintenance.ok) {
        const maintenanceState = typeof maintenance.value?.state === 'string' && maintenance.value.state ? maintenance.value.state : '未知';
        add({ id: 'maintenance', ok: maintenanceState === 'normal', detail: `Runtime 维护状态 ${maintenanceState}`, fix: 'Runtime 正在排空（维护窗口）：等重启完成再开始写命令；acp service maintenance-status 看细节' });
      }
      else add({ id: 'maintenance', ok: true, skipped: true, detail: maintenance.status === 404 ? 'Runtime 不支持维护状态查询（旧版），跳过' : `维护状态不可读：${maintenance.error}` });
      const build = await readRuntime(http, '/runtime/build-info');
      if (build.ok) add({ id: 'build_info', ok: true, detail: `Runtime v${build.value?.version ?? '?'}，${typeof build.value?.git_revision === 'string' ? build.value.git_revision.slice(0, 8) : '源码导出'}${build.value?.git_dirty ? '，有未提交改动' : ''}，契约 ${String(build.value?.contract_sha256 ?? '').slice(0, 12)}` });
      else add({ id: 'build_info', ok: true, skipped: true, detail: build.status === 404 ? 'Runtime 没有 build-info（旧版），跳过' : `build-info 不可读：${build.error}` });
      const buildInfo = build.ok ? build.value : undefined;
      const reported = health.value?.instance_role ?? buildInfo?.instance_role;
      role = INSTANCE_ROLES.find(candidate => candidate === reported) ?? null;
      if (!role) add({ id: 'instance_role', ok: true, warn: true, detail: 'Runtime 不报告实例角色（旧版），无法确认它是不是生产实例', fix: '更新 Runtime；在此之前自己核对 ACP_URL 指向的是不是生产（默认 8789）' });
      else if (expected && expected !== role) add({ id: 'instance_role', ok: false, detail: `Runtime 的实例角色是 ${role}，但 ACP_EXPECT_ROLE=${expected}`, fix: `换成实例角色为 ${expected} 的 Runtime（ACP_URL / --base-url），或去掉 ACP_EXPECT_ROLE` });
      else add({ id: 'instance_role', ok: true, detail: role === 'production' ? '实例角色 production（生产）：写命令会改生产数据；要做隔离测试，先起隔离 Runtime 并把 ACP_URL 指过去' : `实例角色 ${role}（非生产）` });
      const reportedProtocol = health.value?.api_protocol ?? buildInfo?.api_protocol;
      apiProtocol = typeof reportedProtocol === 'number' ? reportedProtocol : null;
      if (apiProtocol === null) add({ id: 'api_protocol', ok: true, warn: true, detail: `Runtime 不报告 api_protocol（旧版）；本 CLI 使用 ${RUNTIME_API_PROTOCOL}`, fix: '更新 Runtime 后重跑 acp doctor' });
      else add({ id: 'api_protocol', ok: apiProtocol === RUNTIME_API_PROTOCOL, detail: `Runtime api_protocol ${apiProtocol}，本 CLI ${RUNTIME_API_PROTOCOL}`, fix: 'CLI 与 Runtime 的 api_protocol 不一致：把较旧的一方更新到同一版本，再运行写命令' });
      const policy = await readRuntime(http, '/paid-submission-policy');
      if (policy.ok) {
        const domains = Object.entries(policy.value?.domains ?? {}) as Array<[string, { mode?: string }]>;
        const modes = domains.map(([name, domain]) => `${name}=${domain.mode ?? '?'}`).join('，');
        const off = domains.filter(([, domain]) => domain.mode === 'off').map(([name]) => name);
        add({ id: 'paid_gate', ok: true, warn: off.length > 0, detail: `付费闸门（${policy.value?.source === 'file' ? '策略文件' : '默认策略'}）：${modes}${policy.value?.enforce_from ? `；enforce_from ${policy.value.enforce_from}` : ''}；audit 只记录不拒绝，enforce 才拒绝没有授权的付费提交`,
          ...(off.length ? { fix: `${off.join('、')} 的闸门是 off：服务端不计数，只有本地账本限制次数；用户确认前不要开跑付费步骤` } : {}) });
      } else add({ id: 'paid_gate', ok: true, skipped: true, detail: policy.status === 404 ? 'Runtime 没有付费闸门路由（旧版），跳过' : `付费策略不可读：${policy.error}` });
    }
  }

  // A passing check without a warning has nothing to fix: keep `fix` and `warn` only where they say something.
  for (const check of checks) { if (check.ok && !check.warn) delete check.fix; if (!check.warn) delete check.warn; }
  const ok = checks.filter(check => !check.skipped).every(check => check.ok);
  const failed = checks.filter(check => !check.ok && !check.skipped);
  return {
    schema: 'acp-doctor-v1', ok, state: ok ? 'ready' : 'not_ready', exit_code: ok ? 0 : 2, offline: options.offline === true,
    checks, runtime: { url, role, api_protocol: apiProtocol }, checked_at: (options.now ?? (() => new Date().toISOString()))(),
    ...(ok ? {} : { next: { actor: 'agent', action: 'fix_failed_checks', detail: failed.map(check => `${check.id}：${check.fix ?? check.detail}`).join('；') } }),
  };
}

// ---- ACP_EXPECT_ROLE: refuse to write to the wrong Runtime ------------------------------------------------------------------------------------

const roleProbes = new Map<string, Promise<{ role: InstanceRole | null } | { error: string }>>();
/** One /healthz per Runtime URL and process: the answer every later check of this process reuses. */
function probeRole(baseUrl: string, http?: RuntimeGet): Promise<{ role: InstanceRole | null } | { error: string }> {
  const key = http ? `injected:${baseUrl}` : baseUrl;
  let probe = roleProbes.get(key);
  if (!probe) {
    probe = (http ?? runtimeGet(baseUrl)).get('/healthz', 3000).then(
      (value: { instance_role?: unknown }) => ({ role: INSTANCE_ROLES.find(role => role === value?.instance_role) ?? null }),
      (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }));
    roleProbes.set(key, probe);
  }
  return probe;
}

/**
 * ACP_EXPECT_ROLE guards every command that is not `read`: before its first request the Runtime must say it has that instance role, else VALIDATION_FAILED (exit 2) and nothing was sent.
 * A Runtime that cannot be asked (unreachable) fails with ADAPTER_UNAVAILABLE (exit 6, run the same command again) for every effect except local_write, which writes no Runtime state;
 * a Runtime that does not report its role (older than the field) cannot prove it, so it fails too. Unset ACP_EXPECT_ROLE costs nothing: no request is made.
 */
export async function assertExpectedRole(baseUrl: string, effect: string | undefined, env: NodeJS.ProcessEnv = process.env, http?: RuntimeGet): Promise<void> {
  const expected = expectedRole(env);
  if (expected === undefined || effect === 'read') return;
  if (expected === null) throw new PlatformError('VALIDATION_FAILED', `ACP_EXPECT_ROLE=${env.ACP_EXPECT_ROLE} 不是实例角色`, `ACP_EXPECT_ROLE 只能是 ${INSTANCE_ROLES.join(' / ')}，或不设置。`, 422);
  const answer = await probeRole(baseUrl, http);
  if ('error' in answer) {
    if (effect === 'local_write') return;
    throw new PlatformError('ADAPTER_UNAVAILABLE', `ACP_EXPECT_ROLE=${expected}，但连不上 ${baseUrl}，写入前无法核实实例角色：${answer.error}`, `Runtime 恢复后重跑同一条命令（还没有发出任何写入）；目标不对时改 ACP_URL 或 --base-url。`, 503);
  }
  if (answer.role === null) throw new PlatformError('VALIDATION_FAILED', `${baseUrl} 的 Runtime 不报告 instance_role（旧版），无法证明它是 ACP_EXPECT_ROLE=${expected}；没有发出任何写入`, '更新 Runtime 后重跑；或去掉 ACP_EXPECT_ROLE（那样就不再有防连错的保护）。', 422);
  if (answer.role !== expected) throw new PlatformError('VALIDATION_FAILED', `${baseUrl} 的实例角色是 ${answer.role}，ACP_EXPECT_ROLE=${expected}；没有发出任何写入`,
    `把 ACP_URL 或 --base-url 指向实例角色为 ${expected} 的 Runtime；确实要在 ${answer.role} 上操作时由用户决定，不要为通过检查而自己改 ACP_EXPECT_ROLE。`, 422);
}
