import { machineConfig } from '../config/machine.ts';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { PlatformError, authorizationExpired, reviewAgentAllowsProject, ConfigureNativeReviewInput, ConfigureNativeReviewResult, ConfigureSyncNetInput, ConfigureSyncNetResult, RegisterSopExecutionProfileInput, RegisterSopExecutionProfileResult } from '@acp/contract';
import { assertLocalOmpRouteAuthorization } from '@acp/adapter-agent-omp';
import type { RuntimeService } from '../store.ts';
import type { SopProfileOperatorAuthority } from '../sop/profile-refresh.ts';
import type { DramaSopService } from '../sop/service.ts';
import type { DramaSopExecutionBridge } from '../sop/execution-bridge.ts';
import { buildReviewAdapterOptions, loadSopReviewAgent } from '../bootstrap/sop-review-agent.ts';
import { pinSyncNetTool, readSyncNetToolConfig, verifySyncNetTool } from '../features/video/media/mv-syncnet.ts';
import { snapshotHash } from '../execution/json-snapshot.ts';
import { assertRuntimeConfigurationOwner, assertRuntimeConfigurationWritable } from '../runtime-configuration-guard.ts';

function refuse(message: string, status = 409): never { throw new PlatformError(status === 403 ? 'TASK_NOT_RUNNABLE' : 'GRAPH_CONFLICT', message, '保留现有配置；核对真实授权、项目和冻结来源后通过目标 Runtime 操作。', status); }
const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const canonical = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path;
function fixedPath(path: string): void {
  if (existsSync(path) && canonical(realpathSync(path)) !== canonical(resolve(path))) refuse('配置路径不能通过联接或链接改变目标');
}
function createOnly(path: string, bytes: string, guard: () => unknown): boolean {
  fixedPath(dirname(path)); fixedPath(path); guard(); mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.tmp-${randomUUID()}`;
  const fd = openSync(temp, 'wx');
  try { writeFileSync(fd, bytes); fixedPath(dirname(path)); guard(); linkSync(temp, path); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false; throw error; }
  finally { closeSync(fd); unlinkSync(temp); }
}

/** Existing host, operator and SOP authority own these writes; callers never gain a new executor. */
export class RuntimeConfigurationService {
  constructor(private readonly runtime: RuntimeService, private readonly operator?: SopProfileOperatorAuthority,
    private readonly sop?: Pick<DramaSopService, 'get' | 'authorizeExecution'>,
    private readonly bridge?: Pick<DramaSopExecutionBridge, 'registerProfile'>,
    private readonly syncnetToolRoot = machineConfig().syncnetDir) {}

  private async authorize(token: string, project: string) {
    if (this.runtime.getProject(project).status !== 'active') refuse('配置目标项目不是活动状态');
    const actor = await this.operator?.authenticate(token, project);
    if (!actor?.operator_id || !actor.authorization_id || authorizationExpired(actor.expires_at, Date.now())) refuse('缺少当前项目有效的独立配置管理员授权', 403);
    return actor;
  }

  async configureNativeReview(raw: unknown, token: string): Promise<ConfigureNativeReviewResult> {
    const input = ConfigureNativeReviewInput.parse(raw), store = this.runtime.getStore();
    const guard = () => assertRuntimeConfigurationWritable(store, input.data_root);
    const { root } = guard(); await this.authorize(token, input.project_id); guard();
    const file = join(root, 'sop/review-agent.json'); fixedPath(dirname(file)); fixedPath(file);
    const existing = () => {
      fixedPath(file);
      const config = loadSopReviewAgent(root);
      if (!config || config.authorization_id !== input.authorization_id || !reviewAgentAllowsProject(config, input.project_id, 'native_av')) refuse('目标已有不同的独立评审配置或授权');
      return ConfigureNativeReviewResult.parse({ status: 'already_configured', project_id: input.project_id, path: file, restart_required: true, media_approved: false });
    };
    if (existsSync(file)) return existing();
    const source = realpathSync(resolve(input.source_data_root)), template = loadSopReviewAgent(source);
    if (!template || template.provider !== 'configured-review-provider' || template.route.kind !== 'explicit_env_route') refuse('缺少已核验的显式环境路由');
    if (template.authorization_id !== input.authorization_id || !reviewAgentAllowsProject(template, input.project_id, 'native_av')) refuse('authorization_id 或项目不属于真实源评审授权', 403);
    assertLocalOmpRouteAuthorization(buildReviewAdapterOptions(source, template));
    const config = { ...template, allowed_projects: template.allowed_projects === 'all' ? 'all' as const : [input.project_id] };
    const result = ConfigureNativeReviewResult.parse({ status: 'configured', project_id: input.project_id, path: file, provider: config.provider, model: config.model, restart_required: true, media_approved: false });
    if (!createOnly(file, JSON.stringify(config, null, 2) + '\n', guard)) return existing();
    return result;
  }

  async registerSopProfile(raw: unknown, token: string): Promise<RegisterSopExecutionProfileResult> {
    const input = RegisterSopExecutionProfileInput.parse(raw), store = this.runtime.getStore();
    const guard = () => assertRuntimeConfigurationOwner(store, input.data_root); guard();
    await this.authorize(token, input.project_id);
    if (!this.sop || !this.bridge) refuse('SOP 受控注册服务未配置');
    const profile = input.profile;
    if (profile.project_id !== input.project_id) refuse('profile 与授权项目不一致');
    const admission = await this.sop.authorizeExecution(input.project_id, input.run_id, input.expected_revision, profile.stage);
    const admissionHash = snapshotHash(admission.run);
    const rule = admission.run.plan.stages.find(stage => stage.stage === profile.stage), baseline = this.runtime.getCurrentBaseline(input.project_id);
    if (!baseline.locked || snapshotHash(baseline) !== profile.baseline_sha256 || profile.baseline_sha256 !== admission.run.plan.baseline_sha256
      || !rule || snapshotHash(profile.outputs.map(output => output.slot).sort()) !== snapshotHash([...rule.required_output_slots].sort())) refuse('profile 不符合当前真实基线及必需输出');
    const actor = await this.authorize(token, input.project_id); guard();
    const current = this.sop.get(input.project_id, input.run_id);
    if (snapshotHash(current) !== admissionHash || current.revision !== input.expected_revision || current.current_stage !== profile.stage || current.status !== 'awaiting_outputs'
      || snapshotHash(this.runtime.getCurrentBaseline(input.project_id)) !== profile.baseline_sha256) refuse('profile 注册期间 SOP 阶段或基线发生变化');
    const result = RegisterSopExecutionProfileResult.parse({ project_id: input.project_id, run_id: input.run_id, stage: profile.stage, profile_id: profile.profile_id,
      profile_sha256: snapshotHash(profile), registered: true, operator_id: actor.operator_id, restart_required: false });
    this.bridge.registerProfile(profile);
    return result;
  }

  configureSyncNet(raw: unknown): ConfigureSyncNetResult {
    const input = ConfigureSyncNetInput.parse(raw), store = this.runtime.getStore(), guard = () => assertRuntimeConfigurationWritable(store, input.data_root), { root } = guard();
    const resourceRoot = existsSync(join(root, 'config')) ? root : dirname(root), file = join(resourceRoot, 'config/syncnet-tool.json');
    fixedPath(dirname(file)); fixedPath(file);
    let created = false;
    if (!existsSync(file)) {
      const config = pinSyncNetTool(this.syncnetToolRoot);
      if (!verifySyncNetTool(config).ok) refuse('SyncNet 工具在钉住期间变化');
      created = createOnly(file, JSON.stringify(config, null, 2) + '\n', guard);
    }
    try {
      fixedPath(file);
      if (!verifySyncNetTool(readSyncNetToolConfig(file)).ok) refuse('已有 SyncNet 配置已漂移，不能覆盖');
      return ConfigureSyncNetResult.parse({ status: created ? 'configured' : 'already_configured', path: file, sha256: sha(readFileSync(file)), restart_required: false });
    } catch (error) {
      if (created) throw new PlatformError('INTERNAL_ERROR', 'SyncNet 配置创建后核验失败，写入结果未知', '保留目标配置，先读取并核对其SHA与工具；不能把本次请求当作未写入。', 500);
      throw error;
    }
  }
}
