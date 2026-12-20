import * as Contract from '@acp/contract/sop';
import { z } from 'zod';
import type { GeneralHelpNote } from '../general-help-types.ts';

type DomainHelpExample = NonNullable<GeneralHelpNote['examples']>[number];
const example = (description: string, args: string[], input?: Record<string, unknown>): DomainHelpExample => ({ description, args, ...(input ? { input } : {}) });
const read = (args: string[]): DomainHelpExample[] => [example('替换示例 ID 后读取现有状态，不创建任务', args)];

const noBody: GeneralHelpNote = { request_required: false };
export const SOP_DOMAIN_RESPONSE_SCHEMAS: Record<string,z.ZodTypeAny> = {
};

export const SOP_DOMAIN_HELP: Record<string,GeneralHelpNote> = {
};

export const SOP_MEDIA_RESPONSE_SCHEMAS: Record<string,z.ZodTypeAny> = {
  'sop list': Contract.DramaSopRun.array(),
  'sop events': Contract.DramaSopEvent.array(),
  'sop wizard-view': Contract.DramaSopWizardView,
  'sop revise-preview': Contract.DramaSopRevisePreview,
  'sop wizard-index': Contract.SopWizardIndex,
  'sop acceptance-standard': Contract.SopAcceptanceStandard.nullable(),
  'sop review-result-reconcile': Contract.SopReviewResultReconcileResult,
};

export const SOP_MEDIA_HELP: Record<string,GeneralHelpNote> = {
  'sop list': { ...noBody, response_description: '直接返回 DramaSopRun 数组；查询成功退出0，数组内各运行可以仍在等待、阻断或失败。' },
  'sop events': { ...noBody, response_description: '直接返回 DramaSopEvent 数组；事件是历史记录，不是新的生产指令。' },
  'sop wizard-view': { ...noBody, response_description: '返回 DramaSopWizardView：steps 固定 8 项（立项、剧本、分镜、角色与场景、故事板、镜头视频、成片审片、交付），每项有 state（not_started/running/waiting_user/stalled/failed/done/needs_redo/canceled）、attempt（有返修政策才有，否则 null）、next_action（actor 为 user 时是页面按钮，agent 时 command 可复制）、jobs、outputs（阶段文档原样列出）、media（Runtime 已展开成可直接展示的行：角色与场景的每张角色/场景/道具图和音色、故事板每段一张图、镜头视频每段一个、成片；读不懂的文档不出行）、decision（人工节点「角色与场景」「成片审片」的决定：none/pending/approved/rejected/adjudication；approved/rejected 表示用户已对当前版本做过决定，该步骤随即归 Agent：state=running，next_action.actor=agent 且带继续命令；adjudication 是等用户对评审分歧裁决）；current_step 是当前所在的步骤，rollback_targets 是可退回的已完成步骤。结果同时带 next：当前步骤该谁做什么。', examples: read(['sop', 'wizard-view', 'project_example', 'run_example']),
    recovery: ['这是只读视图，轮询不会推进或重试任何东西。看到 state=stalled 或 job.state=unknown 时只读对账（acp sop execution-observe），不要换幂等键重提。'] },
  'sop revise-preview': { ...noBody, response_description: '返回 DramaSopRevisePreview：redo_steps（会作废并重做的步骤，含目标步骤）、kept_steps、gates_to_reapprove（要重新确认的 A1/E1 步骤）、active_executions_to_cancel（outcome_unknown=true 的只对账）、estimated_coins（估算，不是报价；没有历史价格时为 null）、warnings；revision 是预览时的版本，真正退回要带它。read_only 恒为 true。',
    examples: [example('预览退回到故事板（S1）会影响什么，不改任何状态', ['sop', 'revise-preview', 'project_example', 'run_example', '--target-stage', 'S1'])],
    recovery: ['目标是尚未进入的后续阶段时退出 2（VALIDATION_FAILED，与真正退回同一条规则）；运行已终止时退出 2（TASK_NOT_RUNNABLE）。预览之后的退回只能由用户在页面上确认。'] },
  'sop wizard-index': { ...noBody, response_description: '返回 SopWizardIndex：items 里每项是一个漫剧/短剧运行或已开始的 MV 画幅，带 step_label、step_index（1-8）、state、owner 和 ref（用来打开对应的分步页）；按最近更新倒序，最多 500 项。自动制作（acp autopilot）的制作带 autopilot 摘要（production_id、state、waiting_label）；底层运行还没建好的制作（待确认开工、排队中）自成一项，ref.kind 是 production。', examples: read(['sop', 'wizard-index']) },
  'sop acceptance-standard': { ...noBody, response_description: '返回 SopAcceptanceStandard 或 null；null 表示不存在匹配的登记标准，不等同于批准。没有 JSON body；--sha256 可指定历史标准的小写64位SHA，省略则查询当前标准。' },
  'sop review-result-reconcile': { request_description: '输入是 SopReviewResultReconcileRequest 判别联合：无 mode 为已知格式失败对账；mode=revalidate_known_duration_boundary 为已知时长边界重验，并要求 original_receipt、固定原/新 duration_policy。必须绑定原真实请求、回执、session/provider 哈希与 expected_revision，不调用模型。', response_description: '返回 SopReviewResultReconcileResult：status=known_format_failed 时含 original_receipt/diagnostic_receipt；status=revalidated_known_duration_boundary 时另外有 derived_receipt。两者都有 job_id、model_resubmitted:false，不能据此宣称媒体已获批准。' },
  'sop checkpoint-state': { ...noBody, response_description: '返回 SopCheckpointState；仅 status=approved 退出0，blocked/rejected 退出2，unknown 退出25，不能把HTTP成功当审核通过。' },
  'sop execution-get': { ...noBody, recovery: ['第二位置参数是 execution_id，不是 SOP run_id。读取冻结 profile/jobs/error 后，再按问题选择 execution-observe 或原执行恢复入口。'] },
  'sop execution-observe': { ...noBody, recovery: ['只观察原任务及来源；不要因为未完成而换新的 idempotency_key。需要执行对账时再显式调用 execution-reconcile。'] },
  'sop execution-reconcile': { ...noBody, recovery: ['该操作会补交原执行记录里尚未提交的 Graph Job；保持原 execution_id，不另起执行。结果 submission_unknown 须先观察原后端，不能循环无条件重提。'] },
  'sop recover-provider': { recovery: ['recovered 退出0，仍等待提供方退出7；绑定原 external_task_id、子运行与请求SHA，不产生新 provider create。全部子任务恢复后才可 continue-provider。'] },
  'sop continue-provider': { recovery: ['先完成 recover-provider 并核对全部子任务，继续原 execution_id；此入口可能提交原执行的后续任务。'] },
  'sop budget': { ...noBody, response_description: '返回 SopRunningHubBudgetSummary。读取前会按已有任务对账并持久化结算，不增加预算或提交新任务；应读取 blocked/issues/余额字段。' },
  'sop rework-state': { ...noBody, response_description: '返回 SopReworkState；active_execution_ids/unresolved_execution_ids 非空时必须先核对原执行，不能把剩余返修轮次当自动重提授权。无 JSON body；--stage 省略时读取当前阶段。存在返修政策时会按已有评审回填轮次和治理事件。' },
};
