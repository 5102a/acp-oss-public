import * as Contract from '@acp/contract/projects';
import { z } from 'zod';
import type { GeneralHelpNote } from '../general-help-types.ts';

type DomainHelpExample = NonNullable<GeneralHelpNote['examples']>[number];
const example = (description: string, args: string[], input?: Record<string, unknown>): DomainHelpExample => ({ description, args, ...(input ? { input } : {}) });
const bodies = (args: string[], input: Record<string, unknown>, description = '把 input 保存为 request.json，替换示例 ID 后运行；此处只展示，不会执行'): DomainHelpExample[] => [example(description, [...args, '--input-file', 'request.json'], input)];
const read = (args: string[]): DomainHelpExample[] => [example('替换示例 ID 后读取现有状态，不创建任务', args)];

const baselineChanges = Contract.CreateBaselineInput.partial().refine(value => Object.keys(value).length > 0, '至少提供一个基线变更字段');
export const PROJECTS_DOMAIN_REQUEST_SCHEMAS: Record<string,z.ZodTypeAny> = {
  'baselines propose': z.union([baselineChanges, z.object({ changes: baselineChanges }).strict()]),
};

export const PROJECTS_DOMAIN_RESPONSE_SCHEMAS: Record<string,z.ZodTypeAny> = {
  'projects list': Contract.Project.array(),
  'projects purge-plan': z.union([Contract.ProjectPurgePlan, Contract.ProjectPurgePlanList]),
  'baselines proposal-list': Contract.BaselineChangeProposal.array(),
};

export const PROJECTS_DOMAIN_HELP: Record<string,GeneralHelpNote> = {
  'baselines propose': {
    request_required: true,
    request_description: '至少修改一个字段：default_pipeline（PipelineId或null）、default_execution_profile_ref（非空字符串或null）、model_revision（非空字符串或null）、lora_bundle（非空字符串数组）、size_presets（{name,width,height}数组，尺寸为正整数）、acceptance_policy（min_quality_score:0..1、require_human_review:boolean、notes:string均可选）。支持直接对象及{changes:对象}；建议统一使用changes包装，勿混入其他包装字段。',
    response_description: 'BaselineChangeProposal：proposal_id是后续操作所需ID；status初始为proposed，from_version/to_version标明提案针对的版本；创建提案不会直接替换当前基线。',
    recovery: ['请求结果未知时先用 baselines proposal-list <project_id> 对照changes与版本定位原提案；再次propose会创建新提案。', '接受前读取 baselines current <project_id>；当前版本与from_version不同的过期提案会被拒绝，应基于新版本重新提案。'],
    examples: bodies(['baselines', 'propose', 'project_example'], { changes: { acceptance_policy: { require_human_review: true }, size_presets: [{ name: 'portrait', width: 720, height: 1280 }] } }),
  },
  'projects list': { response_description: '裸Project数组，含project_id/name/status、队列并发、priority及fairness_weight调度配置；status为active|archived|trashed。', examples: read(['projects', 'list']) },
  'baselines proposal-list': { response_description: '裸BaselineChangeProposal数组。取proposal_id用于proposal-get/accept/reject，比较changes与from_version定位原提案。', examples: read(['baselines', 'proposal-list', 'project_example']) },
  'projects purge-plan': {
    response_description: '不带 project_id：ProjectPurgePlanList（回收站里每个项目的计划，加自动清理的运行状态）；带 project_id：一个 ProjectPurgePlan（state 为 not_in_trash/scheduled/due/protected/blocked/purged，含到期时间、受保护原因、会删掉和保留的内容计数）。只读，不删除任何东西。',
    examples: [example('读回收站里每个项目的清理计划和自动清理的运行状态', ['projects', 'purge-plan']), example('替换示例 ID 后读一个项目的清理计划', ['projects', 'purge-plan', 'project_example'])],
  },
  'projects purge': { response_description: '总是拒绝（退出码 22）：彻底删除只能由用户在回收站页面点按钮。CLI 不发出任何请求；用 projects purge-plan 读出计划讲给用户。' },
  'projects create': { recovery: ['没有创建幂等键；请求结果未知时先 projects list 按名称与创建时间核对，避免重复建项目。'] },
  'baselines create': { request_required: false, request_description: '全部字段有默认值，空对象{}有效：三个默认引用为null，lora_bundle/size_presets为空数组，acceptance_policy为空对象。只写要设置的字段即可。', recovery: ['每次创建可产生新基线版本；结果未知先 baselines current <project_id> 核对version及字段，再决定是否需要新版本。'], examples: bodies(['baselines', 'create', 'project_example'], {}) },
};
