import type { CommandSpec, Effect, FlagSpec } from '../command-spec.ts';
const pos = (...names: string[]) => ({ min: names.length, max: names.length, names });
type DomainSpec = (usage: string, description: string, effect?: Effect, extra?: Partial<CommandSpec>) => CommandSpec;
type ObjectSpec = (value: Pick<CommandSpec, 'usage' | 'description' | 'effect'> & Partial<CommandSpec>) => CommandSpec;

const str = (description: string, required = false): FlagSpec => ({ type: 'string', description, ...(required ? { required } : {}) });
const stage = str('阶段 ID；按当前 SOP 的阶段枚举校验');
const operator = '需要 ACP_SOP_OPERATOR_TOKEN 的独立配置管理员鉴权。';
const human = '只有用户能在页面上点按钮完成，CLI 一律拒绝执行（退出码 22，不发出任何请求）；Agent 用 sop get / sop checkpoint-state 读出内容讲给用户，再请用户去页面点。';
/** Fix text of the human_only refusals of the user's drama flow decisions. */
export const SOP_HUMAN_ONLY_FIX: Record<string, string> = {
  'sop decide': '登记用户对当前产物的仲裁或例外决定只能由用户在短剧流程页面点按钮；先用 acp sop get <project_id> <run_id> 读出当前阶段、产物和政策，讲给用户，请用户去页面做决定。',
  'sop checkpoint-approve': '批准 A1/E1 checkpoint 只能由用户在短剧流程页面点「通过」；先用 acp sop checkpoint-state <project_id> <run_id> --stage A1|E1（只读）读出待批准的内容，讲给用户，请用户去页面点。用户对同一版本只记录一次决定（通过或退回），再次决定返回 409；Agent 接手或出现新版本后才能再决定。',
};
/** Fix text of the human_only refusals of the stage gate decisions. */
export const STAGE_HUMAN_ONLY_FIX: Record<string, string> = {
};
export function sopExitCodes(exits: Record<string,string>) { return {
  ...exits,
  '2': `${exits['2']}；阶段 blocked/rejected/invalid/repair_required，或验证明确失败`,
  '10': '阶段 failed/error，或返回对象无法解释',
  '21': '阶段等待人工/审核，或校验 cannot_judge',
  '24': '已准备/提交/校验但阶段尚未完成；继续读取原 execution 或进行明确的下一步；漫剧运行由自动制作驱动时写命令被拒（AUTOPILOT_OWNS_RUN），next.command 是 acp autopilot get <id>',
  '25': '提交或 checkpoint 结果未知；保留原记录，使用对应观察/对账入口',
}; }

export function sopRecipeSpecs(spec: DomainSpec): Record<string,CommandSpec> {
  return {
  };
}

export function sopProductionSpecs(spec: DomainSpec): Record<string,CommandSpec> {
  return {
  };
}

export function sopEvaluationSpecs(spec: ObjectSpec): Record<string,CommandSpec> {
  return {
  'evaluation run': spec({ usage: 'evaluation run --input-file <evaluation.json>', description: '根据 Runtime 内真实计划、素材和已有评测回执计算并保存评测结果；请求只提供定位信息，不能自报评分或批准。', effect: 'runtime_write', input_schema: 'ProductionEvaluationRequest', output_schema: 'ProductionEvaluationResult' }),
  'evaluation get': spec({ usage: 'evaluation get <project_id> <run_id>', description: '读取已保存的生产评测结果及准出决定，不重新评测。', effect: 'read', positional: pos('project_id', 'run_id'), output_schema: 'ProductionEvaluationResult' }),
  };
}

export function sopMediaSpecs(spec: ObjectSpec, exits: Record<string,string>): Record<string,CommandSpec> {
  const sopExits = sopExitCodes(exits);
  const result: Record<string,CommandSpec> = {
  'sop profile-refresh': spec({ usage: 'sop profile-refresh --input-file <profile-refresh.json>', description: `从真实项目/图及输出映射刷新阶段执行 profile；${operator}`, effect: 'runtime_write', input_schema: 'SopProfileRefreshRequest', output_schema: 'SopProfileRefreshResult' }),
  'sop prepare': spec({ usage: 'sop prepare --input-file <prepare.json>', description: '核对项目已锁基线、Bible 和编译快照，登记冻结的 SOP 基线与计划素材；不生成媒体或修改基线。', effect: 'runtime_write', input_schema: 'DramaSopPrepareRequest', output_schema: 'DramaSopPrepareResult' }),
  'sop create': spec({ usage: 'sop create --input-file <create.json>', description: '以真实冻结基线和计划创建短剧 SOP 运行；不直接提交生成。', effect: 'runtime_write', input_schema: 'DramaSopCreateRequest', output_schema: 'DramaSopRun', exit_codes: sopExits }),
  'sop get': spec({ usage: 'sop get <project_id> <run_id>', description: '读取短剧 SOP 当前阶段和准出状态，按实际状态返回退出码。', effect: 'read', positional: pos('project_id', 'run_id'), output_schema: 'DramaSopRun', exit_codes: sopExits }),
  'sop check-entry': spec({ usage: 'sop check-entry <project_id> <run_id>', description: '只读重核当前阶段全部父阶段来源与准入条件；不改变运行修订或批准后续任务。', effect: 'read', positional: pos('project_id', 'run_id'), output_schema: 'DramaSopEntryCheck', exit_codes: sopExits }),
  'sop wizard-view': spec({ usage: 'sop wizard-view <project_id> <run_id>', description: '一次读出统一分步页面要的全部内容：8 个步骤各自的状态（含停滞、需重做）、第几次、检查与产物、任务行（负责人、状态、国际站/国内站/本机、币）、预算、已进行时间和可退回的步骤。只读：不改任何状态，不重算审核检查点，不对账预算，不调用任何提供方。', effect: 'read', positional: pos('project_id', 'run_id'), output_schema: 'DramaSopWizardView' }),
  'sop revise-preview': spec({ usage: 'sop revise-preview <project_id> <run_id> --target-stage <B0..D1>', description: '预览「退回到这一步修改」会作废并重做哪些步骤、保留哪些步骤、要取消哪些进行中的任务、哪些人工确认要重新做，以及重做的预计花费（估算，不是报价）。规则与真正退回是同一份，所以预览就是实际；只读，不改任何状态。退回本身只能由用户在页面上确认。', effect: 'read', positional: pos('project_id', 'run_id'), flags: { 'target-stage': str('要退回到的阶段 ID（B0、T1、P1、A1、S1、F1、R1、V1、C1、E1、D1）；只能是当前或之前的阶段', true) }, output_schema: 'DramaSopRevisePreview' }),
  'sop wizard-index': spec({ usage: 'sop wizard-index', description: '读出统一分步页面的制作列表：所有未归档、非调试项目里的漫剧/短剧运行，加上已开始的 MV；每项带当前在哪一步、状态和负责人。只读，不读素材字节，不改任何状态。', effect: 'read', positional: pos(), output_schema: 'SopWizardIndex' }),
  'sop quality-report': spec({ usage: 'sop quality-report <project_id> <run_id> [--stage <stage_id>]', description: '读取来源可追溯的质量报告；可按阶段筛选，未知维度保留未知，不授予批准。', effect: 'read', positional: pos('project_id', 'run_id'), flags: { stage }, output_schema: 'SopQualityReport' }),
  'sop list': spec({ usage: 'sop list <project_id>', description: '列出项目的 DramaSopRun 数组；不会按各运行状态改变本次查询退出码。', effect: 'read', positional: pos('project_id') }),
  'sop events': spec({ usage: 'sop events <project_id> <run_id>', description: '读取短剧 SOP 的 DramaSopEvent 数组和状态变更证据。', effect: 'read', positional: pos('project_id', 'run_id') }),
  'sop execution-get': spec({ usage: 'sop execution-get <project_id> <execution_id>', description: '读取原阶段执行记录、冻结 profile、Graph Job 与产物；第二参数是 execution_id。', effect: 'read', positional: pos('project_id', 'execution_id'), output_schema: 'SopStageExecution', exit_codes: sopExits }),
  'sop execution-observe': spec({ usage: 'sop execution-observe <project_id> <execution_id>', description: '只读观察原阶段执行、原提供方任务和恢复建议；不提交或重试任务。', effect: 'read', positional: pos('project_id', 'execution_id'), output_schema: 'SopExecutionObservation', exit_codes: sopExits }),
  'sop execution-reconcile': spec({ usage: 'sop execution-reconcile <project_id> <execution_id>', description: '沿原执行记录恢复并对账 Graph Job，可补交尚未提交的原任务并登记产物；保持原幂等键，不是只读查询。', effect: 'paid', positional: pos('project_id', 'execution_id'), mode: 'job', resumable: true, output_schema: 'SopStageExecution', exit_codes: sopExits }),
  'sop checkpoint-state': spec({ usage: 'sop checkpoint-state <project_id> <run_id> --stage <A1|E1>', description: '读取 A1/E1 硬审核节点的真实状态，明确区分 approved、blocked、unknown。', effect: 'read', positional: pos('project_id', 'run_id'), flags: { stage: str('仅 A1 或 E1', true) }, output_schema: 'SopCheckpointState', exit_codes: sopExits }),
  'sop budget': spec({ usage: 'sop budget <project_id>', description: '核对已有 RunningHub 任务并持久化结算，再返回项目预算、在途与已记账情况；不授予新额度或提交生成。', effect: 'runtime_write', positional: pos('project_id'), output_schema: 'SopRunningHubBudgetSummary' }),
  'sop budget-set': spec({ usage: 'sop budget-set <project_id> --input-file <budget.json>', description: `更新项目 SOP 预算；${operator}`, effect: 'runtime_write', positional: pos('project_id'), input_schema: 'SopBudgetSetRequest', output_schema: 'SopRunningHubBudgetSummary' }),
  'sop rework-state': spec({ usage: 'sop rework-state <project_id> <run_id> [--stage <stage_id>]', description: '读取当前或指定阶段的返修轮次、候选和策略状态；有返修政策时会按已有评审回填轮次及治理事件，不生成新媒体。', effect: 'runtime_write', positional: pos('project_id', 'run_id'), flags: { stage }, output_schema: 'SopReworkState' }),
  'sop acceptance-standard': spec({ usage: 'sop acceptance-standard <project_id> <run_id> [--sha256 <sha256>]', description: '读取当前验收标准或指定 SHA 的历史标准；无标准时返回 null。', effect: 'read', positional: pos('project_id', 'run_id'), flags: { sha256: str('指定冻结标准 SHA256；省略读取当前标准') } }),
  };
  result['sop events']!.output_schema = 'DramaSopEventList';
  return result;
}

export function sopProfileSpecs(spec: ObjectSpec, WORKBENCH_EXITS: Record<string,string>): Record<string,CommandSpec> {
  return {
  'sop profile-register': spec({ usage: 'sop profile-register --input-file <request.json>', description: '由目标Runtime核验同库宿主、SOP当前修订和配置管理员，再将不可变profile登记到已有SOP仓库；凭据仅ACP_SOP_OPERATOR_TOKEN传Bearer，MCP不继承，不写配置文件、不派发执行', effect: 'runtime_write', stdin_mode: 'explicit', input_schema: 'RegisterSopExecutionProfileInput', output_schema: 'RegisterSopExecutionProfileResult', exit_codes: WORKBENCH_EXITS }),
  };
}

type SopAction = { name: string; description: string; input: string; output?: string; effect?: Effect; job?: boolean; execution?: boolean; resumable?: boolean; normalExit?: boolean };
const sopActions: SopAction[] = [
  { name: 'start', input: 'DramaSopActionRequest', description: '核对父阶段来源并进入当前阶段，等待真实输出；不直接提交生成。' },
  { name: 'validate', input: 'DramaSopValidateRequest', description: '登记/校验当前阶段真实输出并重算准出；程序通过仍需对应审核。' },
  { name: 'review', input: 'DramaSopActionRequest', description: '调用当前阶段已接入的主审模型，保存实际评审回执并更新状态；未知结果先查询原运行。', effect: 'external_model', job: true },
  { name: 'cross-review', input: 'DramaSopReviewRequest', description: '按冻结上下文调用交叉评审模型并重核准出；保留真实分歧和未知结果。', effect: 'external_model', job: true },
  { name: 'review-result-reconcile', input: 'SopReviewResultReconcileRequest', description: `按原请求和回执证据对账已知格式或时长边界结果；不伪造评审评分。${operator}` },
  { name: 'review-abandon-unknown', input: 'SopReviewAbandonUnknownRequest', output: 'SopReviewAbandonUnknownResult', description: `根据原运行证据关闭允许放弃的未知评审记录；不能把未知标为通过。${operator}` },
  { name: 'review-resume-abandoned', input: 'SopReviewResumeAbandonedRequest', description: `沿已登记的放弃记录发起允许的 V1 交叉补审；重新调用模型。${operator}`, effect: 'external_model', job: true },
  { name: 'checkpoint-policy-set', input: 'SopCheckpointPolicySetRequest', output: 'SopCheckpointPolicy', description: `更新 checkpoint 审核政策；不批准当前产物。${operator}` },
  { name: 'checkpoint-approve', input: 'SopCheckpointApprovalRequest', output: 'SopCheckpointState', description: `为指定当前 checkpoint 记录真实用户批准。${human}`, effect: 'human_only' },
  { name: 'checkpoint-demo-review', input: 'SopCheckpointActionRequest', output: 'SopCheckpointState', description: `在允许的 demo 政策下执行真实代理审核；不能替代 production 人工批准。${operator}`, effect: 'external_model', job: true },
  { name: 'checkpoint-reconcile-preexecution', input: 'SopCheckpointReconcileRequest', output: 'SopCheckpointReconcileResult', description: `对账已证明发生在执行前的 checkpoint 异常，保留来源记录。${operator}` },
  { name: 'checkpoint-reconcile-native-error', input: 'SopCheckpointNativeErrorReconcileRequest', output: 'SopCheckpointNativeErrorReconcileResult', description: `按原报告来源对账已知 native 审核错误，不重新生成通过结果。${operator}` },
  { name: 'checkpoint-adopt-verified-report', input: 'SopCheckpointAdoptVerifiedReportRequest', output: 'SopCheckpointAdoptVerifiedReportResult', description: `把原真实已核验报告绑定到当前版本，严格核对来源和新命令键；不接受 caller 自报分数。${operator}` },
  { name: 'advance', input: 'DramaSopActionRequest', description: '重核当前阶段全部准出条件，通过后移动到下一阶段；不直接提交下一阶段任务。' },
  { name: 'revise', input: 'DramaSopReviseRequest', description: '使指定当前或前置阶段及下游失效，并请求取消归属任务；外部取消仍需原回执确认。Agent 的返工不越过用户已确认的步骤：目标在用户确认过的「角色与场景」或「成片审片」之前（含它）时被拒绝（退出码 22，什么都没改），要退回那里只能由用户在页面上退回。' },
  { name: 'decide', input: 'DramaSopDecideRequest', description: `登记当前产物的用户仲裁/例外决定，仍受来源和政策约束。${human}`, effect: 'human_only' },
  { name: 'cancel', input: 'DramaSopActionRequest', description: '取消 SOP 控制运行并处理其归属任务；已提交外部任务的取消须按真实后端证据确认。' },
  { name: 'execute', input: 'SopExecuteRequest', output: 'SopStageExecution', description: '按可信 profile 和冻结快照提交当前阶段 Graph Job；同键重放沿原 execution 对账，未知结果不得更换幂等键。', effect: 'paid', job: true, resumable: true },
  { name: 'recover-text', input: 'SopP1RecoverRequest', output: 'SopStageExecution', description: '为已确认的 P1 失败执行恢复原文本产物并继续原执行对账；须原任务、修订和来源一致。', execution: true, resumable: true, job: true },
  { name: 'recover-pre-provider', input: 'SopPreProviderRecoverRequest', output: 'SopStageExecution', description: '修复已证明发生在提供方提交前的原执行状态；仅限 Runtime 显式配置允许的项目/阶段，不提交新提供方任务。', execution: true },
  { name: 'recover-provider', input: 'SopProviderRecoverRequest', output: 'SopStageExecution', description: '绑定原 external_task_id 和请求哈希恢复提供方结果，provider_creates=0；recovered 退出 0，仍等待提供方退出 7。', execution: true, resumable: true, job: true },
  { name: 'continue-provider', input: 'SopProviderRecoverRequest', output: 'SopStageExecution', description: '原提供方结果全部核验恢复后，继续同一执行的后续提交与对账；保持原任务来源，可能触发后续生成。', execution: true, effect: 'paid', resumable: true, job: true },
  { name: 'rework-policy-set', input: 'SopReworkPolicySetRequest', output: 'SopReworkPolicy', description: `设置返修预算和候选选择政策；不把现有候选标为通过。${operator}`, normalExit: true },
  { name: 'select-best', input: 'SopBestAvailableSelectionRequest', description: `依据已记录真实评审选择符合政策的候选，保留不合格项和来源；不能伪造验收。${operator}` },
  { name: 'acceptance-standard-set', input: 'SopAcceptanceStandardSetRequest', output: 'SopAcceptanceStandard', description: `登记冻结验收标准并记录其 SHA；不回填审核结论。${operator}`, normalExit: true },
];
export function sopActionSpecs(spec: ObjectSpec, exits: Record<string,string>): Record<string,CommandSpec> {
  const sopExits = sopExitCodes(exits), result: Record<string,CommandSpec> = {};
for (const item of sopActions) {
  const target = item.execution ? 'execution_id' : 'run_id';
  result[`sop ${item.name}`] = spec({ usage: `sop ${item.name} <project_id> <${target}> --input-file <request.json>`, description: item.description,
    effect: item.effect ?? 'runtime_write', positional: pos('project_id', target), input_schema: item.input,
    // The real union preserves both reconciled and unchanged outcomes.
    output_schema: item.name === 'review-result-reconcile' ? 'SopReviewResultReconcileResult' : item.output ?? 'DramaSopRun',
    mode: item.job ? 'job' : 'sync', resumable: item.resumable ?? false,
    exit_codes: item.name === 'recover-provider' ? { ...exits, '7': 'provider_recovery 尚未 recovered；继续观察原提供方任务' } : item.normalExit ? exits : sopExits,
  });
}
  return result;
}
