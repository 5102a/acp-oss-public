import type { CommandSpec, Effect, FlagSpec } from '../command-spec.ts';

const pos = (...names: string[]) => ({ min: names.length, max: names.length, names });
const str = (description: string, required = false): FlagSpec => ({ type: 'string', description, ...(required ? { required } : {}) });
const int = (description: string): FlagSpec => ({ type: 'int', description });
const bool = (description: string): FlagSpec => ({ type: 'bool', description });
type DomainSpec = (usage: string, description: string, effect?: Effect, extra?: Partial<CommandSpec>) => CommandSpec;
type ObjectSpec = (value: Pick<CommandSpec, 'usage' | 'description' | 'effect'> & Partial<CommandSpec>) => CommandSpec;

export function taskPipelineSpecs(spec: DomainSpec): Record<string,CommandSpec> {
  return {
  submit: spec('submit --input-file <request.json>', '按请求幂等键提交原子生成任务；所选后端可能产生付费调用，返回 task_handle 后用 status/events 观察', 'paid', { input_schema: 'SubmitRequest', output_schema: 'SubmitResult' }),
  status: spec('status <task_handle>', '读取原子任务状态；任务 failed/canceled 等业务状态仍在响应内，查询成功退出 0', 'read', { positional: pos('task_handle'), output_schema: 'TaskView' }),
  events: spec('events <task_handle> [--since <seq>]', '读取原子任务增量事件数组（元素为 RunEvent）；用上次 seq 作为下一次游标', 'read', { positional: pos('task_handle'), flags: { since: int('非负事件序号；省略则读取已有事件') } }),
  cancel: spec('cancel <task_handle>', '请求取消指定原子任务并读取更新后的任务状态', 'runtime_write', { positional: pos('task_handle'), output_schema: 'TaskView' }),
  reconcile: spec('reconcile', '执行 Runtime 中断恢复标记：旧 running 原子任务置为 failed，running WorkItem 转为 unknown/reconciling；不提交新任务，也不替代逐任务 provider 对账', 'runtime_write', { output_schema: 'RuntimeReconcileResponse' }),
  inspect: spec('inspect <run_id>', '读取原子执行的解析快照与回执，run_id 来自原任务事件', 'read', { positional: pos('run_id'), output_schema: 'ResolutionSnapshot' }),
  };
}

export function taskWorkItemSpecs(spec: DomainSpec): Record<string,CommandSpec> {
  return {
  'workitems create': spec('workitems create --input-file <workitem.json>', '创建并排队执行 WorkItem；幂等键绑定完整请求，所选生成后端可能产生付费调用', 'paid', { input_schema: 'CreateWorkItemInput', output_schema: 'WorkItem' }),
  'workitems get': spec('workitems get <workitem_id>', '读取 WorkItem 当前状态和运行关联，不创建新 Attempt', 'read', { positional: pos('workitem_id'), output_schema: 'WorkItem' }),
  'workitems list': spec('workitems list [--project-id <project_id>]', '列出 WorkItem 数组，可按项目过滤；数组元素为 WorkItem', 'read', { flags: { 'project-id': str('仅列出此项目的 WorkItem') } }),
  'workitems retry': spec('workitems retry <workitem_id> [--from-attempt-id <attempt_id>]', '从终态 WorkItem 创建新 Attempt 并重新排队；原尝试历史不变，可能再次产生生成费用', 'paid', { positional: pos('workitem_id'), flags: { 'from-attempt-id': str('源 Attempt ID，必须属于此 WorkItem；省略使用默认来源') }, output_schema: 'WorkItem' }),
  'workitems events': spec('workitems events <workitem_id> [--since <seq>]', '读取 WorkItem 增量事件数组，元素为 RunEvent；since 是已读非负事件序号', 'read', { positional: pos('workitem_id'), flags: { since: int('从此事件序号之后读取；省略读取已有事件') } }),
  'workitems cancel': spec('workitems cancel <workitem_id>', '请求取消指定 WorkItem，返回当前 WorkItem 状态', 'runtime_write', { positional: pos('workitem_id'), output_schema: 'WorkItem' }),
  'workitems reconcile': spec('workitems reconcile <workitem_id>', '使用持久化 provider 任务 ID 对账 unknown/reconciling WorkItem，并取回原结果；不重新提交生成', 'runtime_write', { positional: pos('workitem_id'), output_schema: 'WorkItemRecoveryResult', mode: 'job', resumable: true }),
  'attempts list': spec('attempts list <workitem_id>', '列出一个 WorkItem 的执行尝试数组，元素为 Attempt', 'read', { positional: pos('workitem_id') }),
  'attempts get': spec('attempts get <attempt_id>', '按 Attempt ID 读取原执行尝试及其状态', 'read', { positional: pos('attempt_id'), output_schema: 'Attempt' }),
  };
}

export function taskGraphJobSpecs(spec: DomainSpec): Record<string,CommandSpec> {
  return {
  'graph prepare-copies': spec('graph prepare-copies <project_id> <node_id> --input-file <copies.json>', '冻结同一提示词与参考素材，准备1到12份不同种子候选；输入 {count,idempotency_key}，不提交生成、不收费；返回节点分别走 graph job-submit 的报价、授权与队列。原节点与历史保留，同键恢复原批次。', 'runtime_write', { positional: pos('project_id', 'node_id'), input_schema: 'PrepareGenerationCopiesInput', output_schema: 'PreparedGenerationCopies' }),
  'graph job-get': spec('graph job-get <job_id>', '读取 Graph Job 的状态、节点及失败信息', 'read', { positional: pos('job_id'), output_schema: 'GraphJob' }),
  'graph job-list': spec('graph job-list <project_id> [--node-id <node_id>]', '列出项目 Graph Job 数组，可精确查询原节点是否已有任务，元素为 GraphJob', 'read', { positional: pos('project_id'),flags:{'node-id':str('只查询该节点的原任务')} }),
  'graph queue-load': spec('graph queue-load','只读读取国内和国际 RunningHub 持久队列负载（排队、运行和对账），不提交任务','read',{output_schema:'GraphCloudQueueLoad'}),
  'graph job-events': spec('graph job-events <job_id> [--since <seq>]', '读取 Graph Job 增量事件数组，元素为 GraphJobEvent；默认 since=0', 'read', { positional: pos('job_id'), flags: { since: int('已读非负事件序号，默认 0') } }),
  'graph job-cancel': spec('graph job-cancel <job_id>', '请求取消 Graph Job 并返回最新任务状态', 'runtime_write', { positional: pos('job_id'), output_schema: 'GraphJob' }),
  'graph reconcile-cloud': spec('graph reconcile-cloud <job_id> --input-file <original-identities.json>', '按原 provider 身份核对中断的云 Graph Job，恢复原结果；输入 RecoverCloudGraphJobInput，不创建新云任务', 'runtime_write', { positional: pos('job_id'), input_schema: 'RecoverCloudGraphJobInput', output_schema: 'GraphJob', mode: 'job', resumable: true }),
  };
}

export function taskCommonSpecs(spec: ObjectSpec): Record<string,CommandSpec> {
  return {
  'tasks list': spec({ usage: 'tasks list', description: '读取全部原子任务，输出 TaskView 数组；不轮询、不提交任务。', effect: 'read' }),
  };
}

export function taskBatchSpecs(spec: ObjectSpec, exits: Record<string,string>, validation: string): Record<string,CommandSpec> {
  return {
  'batch submit': spec({ usage: 'batch submit --input-file <batch.json> --state-file <journal.json>', description: '逐项提交最多 100 个 SubmitRequest，先落意图再调用 Runtime；写持久批次记录，原幂等键各不相同，遇失败停下。', effect: 'paid', mode: 'job', resumable: true, input_schema: 'BatchSubmitInput', flags: { 'state-file': str('本批次的新 JSON 状态文件路径，父目录须存在', true) }, exit_codes: { ...exits, '2': `${validation}；execution_status=blocked，先核对原任务再用相同输入 resume` } }),
  'batch resume': spec({ usage: 'batch resume --input-file <batch.json> --state-file <journal.json>', description: '按原请求哈希、原 Runtime、原幂等键继续批次；跳过已成功项，未知 intent 复用原键，不创建替代重试键；活动或遗留锁需先核对。', effect: 'paid', mode: 'job', resumable: true, input_schema: 'BatchSubmitInput', flags: { 'state-file': str('原批次 JSON 状态文件', true) }, exit_codes: { ...exits, '2': `${validation}；execution_status=blocked，保留原批次对账` } }),
  'batch get': spec({ usage: 'batch get --state-file <journal.json>', description: '读取本地批次状态文件；不访问 Runtime 或推进任务。', effect: 'read', flags: { 'state-file': str('已有批次 JSON 状态文件', true) } }),
  };
}

export function taskPaidSpecs(spec: ObjectSpec, ex: (two?: string, ok?: string) => Record<string,string>): Record<string,CommandSpec> {
  return {
  'paid quote': spec({ usage: 'paid quote <project_id> <node_id> --idempotency-key <K>', effect: 'read', positional: pos('project_id', 'node_id'),
    flags: { 'idempotency-key': str('将用于 graph job-submit 的幂等键（必填；报价和授权都绑定它）', true) }, output_schema: 'PaidQuote',
    description: '只读报价：这个节点按此幂等键提交 Graph Job 会产生几次付费提交、属于哪个领域和封顶目标、request_digest、confirm_token（graph job-submit --confirm 用）和当前额度；不创建授权、不提交、不调用模型' }),
  'paid caps': spec({ usage: 'paid caps --project <project_id> [--target <target_key>]', effect: 'read',
    flags: { project: str('项目 ID（必填）', true), target: str('封顶目标，如 song:<song_id>、mv:<song_id>:<shot_id>；不给则列出该项目有记录的全部目标') }, output_schema: 'PaidCapsResponse',
    description: '只读：服务端付费额度，权威口径。每个目标的上限、已成功次数、在途、未决、连续失败、已预留授权和剩余次数，加上当前策略（各领域 off/audit/enforce）' }),
  'paid submissions': spec({ usage: 'paid submissions --project <project_id> [--target <target_key>]', effect: 'read',
    flags: { project: str('项目 ID（必填）', true), target: str('封顶目标；不给则列出该项目全部') }, output_schema: 'PaidSubmissionListResponse',
    description: '只读：付费提交账本，每条含决定（allowed / would_deny）、授权来源、结果（success、in_flight、pending、failed、unknown、canceled、released）和模式' }),
  'paid release': spec({ usage: 'paid release <target_key> --project <project_id> --reason <text> [--verified-no-charge <evidence>]', effect: 'runtime_write', positional: pos('target_key'),
    flags: { project: str('项目 ID（必填）', true), reason: str('为什么放行（必填，写进审计）', true),
      'verified-no-charge': str('不确定结果的提交必须带：你在 RunningHub 任务列表里核对了哪些任务、看到什么，证明没有扣费（至少12个字，原样写进审计）') },
    output_schema: 'PaidReleaseResult',
    description: '放行被付费安全阀拦住的目标（连续失败或有未决提交）：只在 Runtime 健康检查通过、且拦住它的提交全是明确失败（没有创建云端任务）时放行；结果不确定的提交必须先去 RunningHub 任务列表核对，再带 --verified-no-charge 写下核对证据；证据不足时拒绝并说明要核对什么。放行只追加一条审计记录，不改动任何提交记录，也不绕过额度上限',
    exit_codes: ex('目标现在没有被安全阀拦住；PAID_SAFETY_STOP（退出码29）=健康检查没过或还有结果不确定的提交缺核对证据，错误的 fix 写明要核对什么') }),
  'graph job-submit': spec({ usage: 'graph job-submit <project_id> <node_id> --input-file <{idempotency_key,...}> [--dry-run] [--confirm <token>]', effect: 'paid',
    positional: pos('project_id', 'node_id'), dry_run: true, flags: { 'dry-run': bool('只输出付费报价，不授权、不提交'), confirm: str('报价里的 confirm_token；付费节点在 enforce 域必须带，CLI 先建授权（source=token）再提交') },
    input_schema: 'SubmitGraphJobInput', output_schema: 'GraphJob',
    description: '提交 Graph Job（节点可能是付费云任务）。永远先取付费报价：--dry-run 只打印报价；付费节点在 enforce 域不带 --confirm 本地拒绝（退出码 27），带 --confirm 时 token 必须等于当前报价再建授权后提交；audit 域不带 --confirm 照常提交，输出附 paid_gate: would_deny',
    exit_codes: ex('--confirm 与报价不符；服务端 PAID_* 拒绝的退出码见 27/28/29') }),
  };
}

/** Fix text of the human_only refusal of the plan stage review. */
export const PLAN_HUMAN_ONLY_FIX: Record<string, string> = {
  'production-plan review': '批准或退回审核阶段只能由用户在制作计划页面点「通过 / 退回」；请先用 acp production-plan review-card <plan_id> <stage_id>（只读）把阶段产出、费用和批准之后会发生的事讲给用户，请用户去页面点按钮。用户通过之后用 acp production-plan get 读状态，再 acp production-plan advance 继续。',
};

export function taskPlanSpecs(spec: ObjectSpec, exSdk: () => Record<string,string>): Record<string,CommandSpec> {
  return {
  'production-plan create': spec({ usage: 'production-plan create <project_id> --input-file <plan.json>', description: '在项目里创建制作计划（写 Runtime，不提交任务；输入为 CreateProductionPlan）', effect: 'runtime_write', positional: pos('project_id'),
    input_schema: 'CreateProductionPlan', output_schema: 'ProductionPlan', exit_codes: exSdk() }),
  'production-plan list': spec({ usage: 'production-plan list <project_id>', description: '列出项目里的全部制作计划及各阶段状态（只读）；用它找到 plan_id 后接着 get / review-card / advance', effect: 'read', positional: pos('project_id'), output_schema: 'ProductionPlanList', since: '2026-11-05', exit_codes: exSdk() }),
  'production-plan get': spec({ usage: 'production-plan get <plan_id>', description: '读取制作计划及各阶段状态', effect: 'read', positional: pos('plan_id'), output_schema: 'ProductionPlan', exit_codes: exSdk() }),
  'production-plan advance': spec({ usage: 'production-plan advance <plan_id>', description: '推进制作计划：对账已有任务，把到达的审核阶段置为待审，并提交已批准阶段的 GraphJob（节点阶段可能是付费云任务）', effect: 'paid', positional: pos('plan_id'),
    output_schema: 'ProductionPlan', exit_codes: exSdk() }),
  'production-plan review-card': spec({ usage: 'production-plan review-card <plan_id> <stage_id>', description: '读取一个审核阶段交给用户批准的完整内容：阶段产出、预估费用、批准之后会发生什么，以及当前是否可批准；只读，Agent 用它把审核内容讲给用户', effect: 'read',
    positional: pos('plan_id', 'stage_id'), output_schema: 'ProductionReviewCard', exit_codes: exSdk() }),
  'production-plan review': spec({ usage: 'production-plan review <plan_id> <stage_id>', description: '批准或退回制作计划的一个审核阶段：只有用户能在制作计划页面点「通过 / 退回」完成，CLI 一律拒绝执行（退出码 22，不发出任何请求）。批准即付费触发，下一次 advance 会提交付费任务；先用 production-plan review-card 读出审核内容讲给用户，再请用户去页面点按钮', effect: 'human_only',
    positional: pos('plan_id', 'stage_id'), input_schema: 'ProductionPlanPageReview', output_schema: 'ProductionPlan', exit_codes: { '22': 'AGENT_POLICY_VIOLATION：human_only 命令，CLI 一律拒绝执行（不发出任何请求）' } }),
  'production-plan cancel': spec({ usage: 'production-plan cancel <plan_id>', description: '取消制作计划并按原任务状态收尾', effect: 'runtime_write', positional: pos('plan_id'), output_schema: 'ProductionPlan', exit_codes: exSdk() }),
  'production-plan invalidate': spec({ usage: 'production-plan invalidate <plan_id> <stage_id>', description: '使一个阶段及其下游的结果作废（写 Runtime）', effect: 'runtime_write', positional: pos('plan_id', 'stage_id'), output_schema: 'ProductionPlan', exit_codes: exSdk() }),
  };
}

export function taskWorkbenchSpecs(spec: ObjectSpec, WORKBENCH_EXITS: Record<string,string>): Record<string,CommandSpec> {
  return {
  'workbench progress': spec({usage:'workbench progress --input-file <scope.json>',description:'只读读取作品或候选批次的执行步骤摘要；输入 project_id 或 generation_id 二选一，可用 offset/limit 分页。输出当前阶段与真实数量；用 workbench task 查看细分过程、最近动态和最近状态确认。不会生成、取消或重提任务。',effect:'read',input_schema:'ExecutionProgressQuery',output_schema:'WorkbenchExecutionPage',exit_codes:WORKBENCH_EXITS}),
  'workbench tasks': spec({ usage: 'workbench tasks [--input-file <query.json>] [--metrics]', description: '只读聚合现有生成、画布和制作任务；可按project_id、source_kind、observation筛选并用limit/cursor分页。active_only:true 读取当前队列与未确认结果；execution_view:queue 只读当前队列，execution_view:unresolved 读取最终结果未确认的记录，两者都排除已完成项并去掉画布任务重复的底层执行项。source_kind=generation 包含提示词、文本模型、同步节点与旧 API 任务；execution 标明云端／本地／API 及回执或计划依据，counts.by_execution 给出执行、排队、其他状态数。来源不可用或超出扫描范围时明确报告，不改变原领域状态。CLI 给每行补 resume（续跑/观察命令、actor），local_runs 列出本机未结束的 music/image/video run 回执，leases 列出 Runtime 里有效的驱动租约（现在谁在驱动哪首歌、哪次 MV；acp leases get <scope> 看单个），operation_runs 列出还没有结果的操作运行（status 为 running 在跑、abandoned 心跳已停；acp runs list 看全部和已结束的）。', effect: 'read', flags: { metrics: bool('包含排队/执行历时与已保存费用回执；缺费用保留未知，不代表免费') }, input_schema: 'WorkbenchTaskListQuery', output_schema: 'WorkbenchTaskList', exit_codes: WORKBENCH_EXITS }),
  'workbench board': spec({ usage: 'workbench board', description: '只读读取首页工作看板：decisions（只有用户能做的决定，等得最久的在前）、running（Agent 正在做的事，含最近进展时间、可能停滞标记、用户已决定而 Agent 还没接手的 handoff 和可复制的继续口令）、works（作品墙）和 counts；每个来源单独读取，某个来源失败只在 sources 里标 ok:false，其余照常返回；服务端 5 秒内合并重复读取。看板不做任何决定，卡片只给页面链接', effect: 'read', output_schema: 'WorkBoard', exit_codes: WORKBENCH_EXITS }),
  'workbench task': spec({ usage: 'workbench task <source_kind> <source_id> [--project-id <project_id>] [--metrics]', description: '读取指定来源任务的步骤、事件与原处理入口；CLI 补 resume（续跑/观察命令、actor）；project-id不匹配返回不存在，不自动恢复或重投', effect: 'read', positional: pos('source_kind', 'source_id'), flags: { 'project-id': str('限制到确切所属项目'), metrics: bool('包含排队/执行历时与已保存费用回执；缺费用保留未知，不代表免费') }, output_schema: 'WorkbenchTaskDetail', exit_codes: WORKBENCH_EXITS }),
  };
}

export function taskProviderSpecs(spec: ObjectSpec, E2: string): Record<string,CommandSpec> {
  return {
  'graph provider-tasks': spec({ effect: 'read', positional: pos('job_id'), output_schema: 'GraphJobProviderTasks',
    usage: 'graph provider-tasks <job_id>',
    description: '只读：一个 Graph Job 每个运行（node run）的 provider 身份、external_task_id、request_hash、状态、区域与工作流编号，以及已保存失败回执的脱敏摘要（如缺节点、GPU错误）。它是 graph reconcile-cloud 的 original_tasks 输入，免去手工查 SQLite；不写库、不重新查询或提交云任务。旧Runtime不提供失败摘要时仍可读取原身份。',
    exit_codes: { '0': '成功', '2': E2, '4': 'TASK_NOT_FOUND：没有这个 job_id', '6': 'ADAPTER_UNAVAILABLE：Runtime 不可达（连接被拒绝、重置、超时）', '10': 'Runtime 返回非 2xx 且没有错误信封，或其它未预期异常（stdout 为 INTERNAL_ERROR 信封）', '26': 'RUNTIME_MAINTENANCE：Runtime 在维护排空，稍后重跑同一条命令' } }),
  };
}
