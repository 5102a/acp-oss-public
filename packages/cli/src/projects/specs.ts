import type { CommandSpec, Effect, FlagSpec } from '../command-spec.ts';
const pos = (...names: string[]) => ({ min: names.length, max: names.length, names });
const str = (description: string, required = false): FlagSpec => ({ type: 'string', description, ...(required ? { required } : {}) });
type DomainSpec = (usage: string, description: string, effect?: Effect, extra?: Partial<CommandSpec>) => CommandSpec;

/** Fix text of the human_only refusal of the permanent delete. */
export const PROJECTS_HUMAN_ONLY_FIX: Record<string, string> = {
  'projects purge': '彻底删除项目只能由用户在回收站页面点「彻底删除」；Agent 可以用 acp projects purge-plan [project_id]（只读）读出哪些项目到期、哪些因含已发行作品被保护、会删掉什么，讲给用户听，再请用户去页面点按钮。回收站项目满保留天数后平台也会自动清理（含已发行作品的项目永不自动清理）。',
};

/** Fix text of the human_only refusals of the baseline change decisions. */
export const BASELINE_HUMAN_ONLY_FIX: Record<string, string> = {
  'baselines proposal-accept': '基线变更提案的「接受」只能由用户在项目的基线变更提案面板点按钮；先用 acp baselines proposal-get <proposal_id>（只读）读出变更内容，讲给用户，请用户去页面点。',
  'baselines proposal-reject': '基线变更提案的「拒绝」只能由用户在项目的基线变更提案面板点按钮；先用 acp baselines proposal-get <proposal_id>（只读）读出变更内容，讲给用户，请用户去页面点。',
};

export function projectSpecs(spec: DomainSpec): Record<string,CommandSpec> {
  return {
  'projects create': spec('projects create --input-file <project.json>', '创建项目及其队列、预算等配置；输入 CreateProjectInput。调试验收项目填写 output_purpose:"debug"，新生成产物和普通产物一样保留 7 天、显示在素材列表里（不进回收站），不替换用户的资产候选集；调试项目不出现在项目列表和页面上，按 project_id 读取，满 7 天且产物到期后自动移入回收站；省略表示普通创作', 'runtime_write', { input_schema: 'CreateProjectInput', output_schema: 'Project' }),
  'projects get': spec('projects get <project_id>', '读取一个项目的配置及状态', 'read', { positional: pos('project_id'), output_schema: 'Project' }),
  'projects list': spec('projects list', '列出项目数组，数组元素为 Project；调试项目（output_purpose=debug）不列出，只能按 project_id 读取'),
  'projects archive': spec('projects archive <project_id>', '将指定项目归档并返回项目记录', 'runtime_write', { positional: pos('project_id'), output_schema: 'Project' }),
  'projects trash': spec('projects trash <project_id>', '将指定项目移入回收站并返回项目记录', 'runtime_write', { positional: pos('project_id'), output_schema: 'Project' }),
  'projects restore': spec('projects restore <project_id>', '恢复回收站或已归档（取消归档）的指定项目为活动项目并返回项目记录；已彻底删除的项目、已是活动状态的项目拒绝（退出码 5）', 'runtime_write', { positional: pos('project_id'), output_schema: 'Project' }),
  'projects purge-plan': spec('projects purge-plan [project_id]', '只读：不带 project_id 列出回收站里每个项目的清理计划和自动清理的运行状态；带 project_id 读该项目的计划。计划写明：到期时间（回收站保留天数，默认 30 天）、是否含已发行作品（受保护，永不自动清理也不能手动彻底删除）、会删掉什么、会保留什么。不删除任何东西', 'read', { positional: { min: 0, max: 1, names: ['project_id'] } }),
  'projects purge': spec('projects purge <project_id>', '彻底删除回收站里的项目：只有用户能在回收站页面点「彻底删除」完成，CLI 一律拒绝执行（退出码 22，不发出任何请求）；含已发行作品的项目连页面也拒绝。先用 projects purge-plan 读出会删掉什么，讲给用户，再请用户去页面点按钮', 'human_only', { positional: pos('project_id'), output_schema: 'ProjectPurgeResult', exit_codes: { '22': 'AGENT_POLICY_VIOLATION：human_only 命令，CLI 一律拒绝执行（不发出任何请求）' } }),
  };
}

export function baselineSpecs(spec: DomainSpec): Record<string,CommandSpec> {
  return {
  'baselines create': spec('baselines create <project_id> --input-file <baseline.json>', '为项目创建基线；配置默认管线、执行配置、模型修订、LoRA、尺寸预设及验收策略', 'runtime_write', { positional: pos('project_id'), input_schema: 'CreateBaselineInput', output_schema: 'ProjectBaseline' }),
  'baselines lock': spec('baselines lock <project_id> [--baseline-id <baseline_id>]', '锁定指定项目基线；省略 baseline-id 由 Runtime 选择当前基线', 'runtime_write', { positional: pos('project_id'), flags: { 'baseline-id': str('需要锁定的基线 ID；省略锁定当前基线') }, output_schema: 'ProjectBaseline' }),
  'baselines propose': spec('baselines propose <project_id> --input-file <changes.json>', '为锁定基线提出变更；输入可为 {changes:{...}} 或直接变更对象，提交后由 proposal-accept/reject 决定', 'runtime_write', { positional: pos('project_id'), output_schema: 'BaselineChangeProposal' }),
  'baselines proposal-list': spec('baselines proposal-list <project_id>', '列出项目基线变更提案数组，元素为 BaselineChangeProposal', 'read', { positional: pos('project_id') }),
  'baselines proposal-get': spec('baselines proposal-get <proposal_id>', '按提案 ID 读取基线变更提案；此处位置参数不是项目 ID', 'read', { positional: pos('proposal_id'), output_schema: 'BaselineChangeProposal' }),
  'baselines proposal-accept': spec('baselines proposal-accept <proposal_id>', '接受基线变更提案：只有用户能在项目的基线变更提案面板点「接受」完成，CLI 一律拒绝执行（退出码 22，不发出任何请求）。先用 baselines proposal-get 读出变更内容，讲给用户，再请用户去页面点按钮', 'human_only', { positional: pos('proposal_id'), output_schema: 'BaselineChangeProposal', exit_codes: { '22': 'AGENT_POLICY_VIOLATION：human_only 命令，CLI 一律拒绝执行（不发出任何请求）；用 acp baselines proposal-get 读提案' } }),
  'baselines proposal-reject': spec('baselines proposal-reject <proposal_id>', '拒绝基线变更提案：只有用户能在项目的基线变更提案面板点「拒绝」完成，CLI 一律拒绝执行（退出码 22，不发出任何请求）。先用 baselines proposal-get 读出变更内容，讲给用户，再请用户去页面点按钮', 'human_only', { positional: pos('proposal_id'), output_schema: 'BaselineChangeProposal', exit_codes: { '22': 'AGENT_POLICY_VIOLATION：human_only 命令，CLI 一律拒绝执行（不发出任何请求）；用 acp baselines proposal-get 读提案' } }),
  'baselines current': spec('baselines current <project_id>', '读取指定项目当前基线及锁定状态', 'read', { positional: pos('project_id'), output_schema: 'ProjectBaseline' }),
  };
}
