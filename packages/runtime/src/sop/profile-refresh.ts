import { createHash } from "node:crypto";
import { existsSync, realpathSync, statSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { PlatformError, SopExecutionOperator, authorizationExpired, type SopExecutionProfile } from "@acp/contract";
import { SopProfileRefreshRequest, SopProfileRefreshResult } from "@acp/contract/sop";
import { snapshotHash } from "../execution/json-snapshot.ts";
import type { DramaSopService } from "./service.ts";

export interface SopProfileOperatorAuthority { authenticate(token: string, projectId: string): Promise<{ operator_id: string; authorization_id: string; expires_at?: string | null } | null> }
/** Read one fixed local operator file. No caller path, graph, role or verdict can be installed. */
export class DramaSopProfileRefreshService {
  constructor(private readonly dataRoot: string, private readonly sop: Pick<DramaSopService, "get" | "authorizeExecution">,
    private readonly bridge: { registerProfile(profile: SopExecutionProfile): SopExecutionProfile }, private readonly operator: SopProfileOperatorAuthority,
    private readonly clock: () => number = () => Date.now()) {}
  async refresh(raw: SopProfileRefreshRequest, token: string): Promise<SopProfileRefreshResult> {
    const input = SopProfileRefreshRequest.parse(raw);
    const authority = await this.operator.authenticate(token, input.project_id);
    if (!authority || !authority.operator_id || !authority.authorization_id || authorizationExpired(authority.expires_at,this.clock())) throw new PlatformError("TASK_NOT_RUNNABLE", "缺少独立SOP配置管理权限", "配置专用operator身份；真人判定权限不授予配置管理。", 403);
    const path = join(this.dataRoot, "sop", "execution-profiles.json");
    if (!existsSync(path)) throw new PlatformError("ADAPTER_UNAVAILABLE", "固定SOP执行profile文件不存在", "由配置管理员准备本地execution-profiles.json。", 503);
    const root = realpathSync(this.dataRoot), actual = realpathSync(path), rel = relative(root, actual);
    if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`) || !statSync(actual).isFile() || statSync(actual).size > 4 * 1024 * 1024) throw new PlatformError("ADAPTER_UNAVAILABLE", "SOP执行profile路径或大小无效", "只读取固定本地管理文件。", 503);
    const bytes = readFileSync(actual), configHash = createHash("sha256").update(bytes).digest("hex");
    const config = SopExecutionOperator.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
    const candidates = config.profiles.filter(profile => profile.project_id === input.project_id && profile.profile_id === input.profile_id);
    if (candidates.length !== 1) throw new PlatformError("VALIDATION_FAILED", "本项目profile缺失或重复", "选择固定文件内唯一不可变profile。", 422);
    const profile = candidates[0]!;
    const admission = await this.sop.authorizeExecution(input.project_id, input.run_id, input.expected_revision, profile.stage);
    const rule = admission.run.plan.stages.find(stage => stage.stage === profile.stage)!;
    if (profile.baseline_sha256 !== admission.run.plan.baseline_sha256 || snapshotHash(profile.outputs.map(output => output.slot).sort()) !== snapshotHash([...rule.required_output_slots].sort())) throw new PlatformError("GRAPH_CONFLICT", "profile不符合当前基线及必需输出", "冻结当前真实父产物与完整输出槽位。", 409);
    // Never substitute a newer SOP revision after asynchronous authority checks.
    const current = this.sop.get(input.project_id, input.run_id);
    if (current.revision !== input.expected_revision || current.current_stage !== profile.stage || current.status !== "awaiting_outputs" || createHash("sha256").update(readFileSync(actual)).digest("hex") !== configHash || realpathSync(path) !== actual) throw new PlatformError("GRAPH_CONFLICT", "热注册期间配置或阶段发生变化", "重新审查当前确切配置。", 409);
    // registerProfile synchronously checks real graph/node/input hashes and immutable DB identity.
    this.bridge.registerProfile(profile);
    return SopProfileRefreshResult.parse({ project_id: input.project_id, run_id: input.run_id, stage: profile.stage, profile_id: profile.profile_id,
      profile_sha256: snapshotHash(profile), configuration_sha256: configHash, registered: true, operator_id: authority.operator_id });
  }
}
