import { PipelineJob, pipelineJobCounts, pipelineStageStateFromJobs, type PipelineJobInput, type PipelineJobState } from '@acp/contract';
import type { ProductionPlan } from '@acp/contract/tasks';
import { type DramaSopRun, type SopCheckpointState } from '@acp/contract/sop';
import type { PipelineViewStage } from '../../design-system/PipelineView.tsx';

export const SOP_STAGE_LABELS = { B0: '创作基线', T1: '剧本', P1: '分段计划', A1: '人物与场景资产', S1: '分镜', F1: '首帧', R1: '渲染方案', V1: '镜头视频', C1: '镜头衔接', E1: '完整成片', D1: '交付' };
const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
const readAction = (label: string, command: string) => ({ kind: 'agent_command' as const, label, command });
function view(id: string, label: string, jobs: PipelineJobInput[], detail?: string): PipelineViewStage {
  const parsed = jobs.map(job => PipelineJob.parse({ ...job, detail: job.detail.slice(0, 1000) }));
  return { id, label, detail, jobs: parsed, counts: pipelineJobCounts(parsed), state: pipelineStageStateFromJobs(parsed) ?? 'pending' };
}

const planStates: Record<ProductionPlan['stages'][number]['status'], PipelineJobState> = {
  pending: 'queued', submitting: 'running', running: 'running', waiting_review: 'waiting_user', succeeded: 'passed', failed: 'failed', canceled: 'canceled',
};
const scopes = { source: '来源', prompt: '提示词', shot: '镜头', pair: '镜头衔接', subtitle: '字幕', audio: '音频', final: '成片', delivery: '交付' };
export function productionPlanStages(plan: ProductionPlan): PipelineViewStage[] {
  return plan.stages.map(stage => {
    const review = stage.definition.kind === 'review', state = plan.status === 'canceled' && stage.status !== 'succeeded' ? 'canceled' : planStates[stage.status];
    const detail = stage.error || ({ pending: '等待前序阶段或 Agent 推进。', submitting: '正在提交已准备的任务。', running: '已提交，等待原任务结果。', waiting_review: '请查看当前待审内容，再作出决定。', succeeded: '本阶段已完成，原记录和产物保留。', failed: '本阶段失败，请 Agent 先读取原记录再处理。', canceled: '本阶段已取消，保留原记录。' }[stage.status]);
    const jobs: PipelineJobInput[] = [{ id: review ? 'review' : 'execute', label: review ? '审核决定' : '执行任务', state,
      detail, owner: review ? 'user' : 'agent', attempt: { n: stage.attempt, max: null },
      action: state === 'waiting_user' ? { kind: 'user_button', label: '查看并审核' }
        : state === 'failed' || state === 'running' ? readAction('读取原任务状态', stage.job_id ? `acp graph job-get ${quote(stage.job_id)}` : `acp production-plan get ${quote(plan.plan_id)}`) : null,
      ...(stage.error ? { log: stage.error.slice(0, 4000) } : {}),
    }];
    Object.entries(stage.outputs).forEach(([port, asset], index) => jobs.push({ id: `output.${index}`, label: `${port} 产物`.slice(0, 60),
      state: state === 'canceled' ? 'canceled' : 'passed', owner: 'system', detail: `已登记 ${asset.role}；SHA ${asset.sha256.slice(0, 12)}`,
      evidence: [{ material_id: asset.material_id, sha256: asset.sha256, label: asset.role }],
    }));
    return view(stage.definition.stage_id, review ? `${scopes[stage.definition.scope!]}审核` : stage.definition.stage_id, jobs, detail);
  });
}

export function sopPipelineStages(run: DramaSopRun, checkpoints: readonly SopCheckpointState[] = []): PipelineViewStage[] {
  return run.stages.map(stage => {
    const rule = run.plan.stages.find(item => item.stage === stage.stage)!;
    const current = stage.stage === run.current_stage, terminal = run.status === 'completed' || run.status === 'canceled';
    const jobs: PipelineJobInput[] = [];
    const slots = [...new Set([...rule.required_output_slots, ...stage.outputs.map(output => output.slot)])];
    slots.forEach((slot, index) => {
      const output = stage.outputs.find(item => item.slot === slot);
      jobs.push({ id: `output.${index}`, label: `${slot} 产物`.slice(0, 60), state: output ? 'passed' : 'queued', owner: 'agent',
        detail: output ? `已登记第 ${output.artifact.revision} 版；SHA ${output.artifact.sha256.slice(0, 12)}` : '等待 Agent 登记本阶段产物。',
        evidence: output ? [{ material_id: output.artifact.material_id, sha256: output.artifact.sha256, label: slot }] : [],
      });
    });
    if (stage.validation?.checks.length) stage.validation.checks.forEach((check, index) => jobs.push({
      id: `check.${index}`, label: check.check_id.slice(0, 60), state: check.passed === true ? 'passed' : check.passed === false ? 'failed' : 'blocked',
      owner: 'system', detail: check.reason || (check.passed ? '技术检查通过。' : '检查没有给出通过结论。'),
      ...(check.evidence.length ? { log: check.evidence.join('\n').slice(0, 4000) } : {}),
    }));
    else jobs.push({ id: 'validation', label: '技术检查', owner: 'system', state: stage.validation?.status === 'failed' ? 'failed' : 'queued', detail: stage.validation ? '检查没有提供逐项记录，请 Agent 核对原报告。' : '尚无技术检查回执。' });
    stage.reviews.forEach((review, index) => jobs.push({ id: `review.${index}`, label: `${review.role} 复核`.slice(0, 60), owner: 'agent',
      state: !review.source_verified || review.decision === 'cannot_judge' ? 'blocked' : review.decision === 'pass' ? 'passed' : 'failed',
      detail: !review.source_verified ? '回执来源未核实，不能视为通过。' : review.decision === 'pass' ? '实际评审通过。' : review.decision === 'rework' ? '实际评审要求返修；保留原意见。' : '实际评审无法判断，需补证据。',
      evidence: [{ material_id: review.receipt.material_id, sha256: review.receipt.sha256, label: `${review.role} 原回执` }],
    }));
    rule.required_reviewer_roles.filter(role => !stage.reviews.some(review => review.role === role)).forEach((role, index) => jobs.push({ id: `missing_review.${index}`, label: `${role} 复核`.slice(0, 60), owner: 'agent', state: 'queued', detail: '方案要求这项评审，尚无已解析的原回执。' }));
    if (!rule.required_reviewer_roles.length && !stage.reviews.length) jobs.push({ id: 'reviews', label: '模型评审', owner: 'agent', state: stage.review_receipts.length ? 'queued' : 'skipped',
      detail: stage.review_receipts.length ? '已有原始回执，尚未解析评审来源与结论。' : '本阶段方案没有要求模型评审。',
    });
    rule.required_approval_ids.forEach((id, index) => jobs.push({ id: `approval.${index}`, label: `批准要求 ${id}`.slice(0, 60), owner: 'user',
      state: stage.approved_requirement_ids.includes(id) ? 'passed' : 'queued', detail: stage.approved_requirement_ids.includes(id) ? '当前阶段已记录这项批准。' : '尚未记录这项批准，等待实际审批。',
    }));
    const checkpoint = checkpoints.find(item => item.stage === stage.stage);
    if (checkpoint) jobs.push({ id: 'checkpoint', label: '人工检查点', owner: checkpoint.mode === 'production' ? 'user' : 'agent',
      state: checkpoint.status === 'approved' ? 'passed' : checkpoint.status === 'rejected' ? 'failed' : checkpoint.status === 'blocked' && checkpoint.mode === 'production' && !terminal ? 'waiting_user' : 'blocked',
      detail: checkpoint.reason || '按当前检查点记录核对素材与观察结论。',
      action: checkpoint.mode === 'production' && !terminal && checkpoint.status !== 'approved' ? { kind: 'user_button', label: '检查当前素材' } : null,
      evidence: checkpoint.approval_receipt ? [{ material_id: checkpoint.approval_receipt.material_id, sha256: checkpoint.approval_receipt.sha256, label: '检查点原批准回执' }] : [],
    });
    const canDecide = current && !terminal && stage.outputs.length > 0 && (stage.status === 'awaiting_human' || stage.status === 'blocked') && (rule.allow_user_arbitration || rule.allow_soft_semantic_exception);
    if (stage.human_adjudication || stage.human_exception || canDecide) {
      const decision = stage.human_adjudication;
      jobs.push({ id: 'human', label: '人工处理', owner: 'user', state: decision ? decision.verdict === 'pass' ? 'passed' : 'failed' : stage.human_exception ? 'passed' : 'waiting_user',
        detail: decision?.observation_notes || stage.human_exception?.reason || '查看产物和实际评审后作出决定；本页不会开始付费生成。',
        finished_at: decision?.decided_at ?? stage.human_exception?.approved_at ?? null,
        action: canDecide ? { kind: 'user_button', label: '查看并处理' } : null,
      });
    }
    jobs.push({ id: 'closure', label: '阶段结论与封存', owner: 'system', state: stage.status === 'accepted' && stage.seal_sha256 ? 'passed' : stage.status === 'blocked' || stage.status === 'invalidated' || stage.status === 'accepted' ? 'blocked' : 'queued',
      detail: stage.reason || (stage.status === 'accepted' && stage.seal_sha256 ? `已有封存证明 ${stage.seal_sha256.slice(0, 12)}` : stage.status === 'accepted' ? '阶段标记已接受，但没有封存证明。' : '等待本阶段检查和决定完成。'),
      ...(stage.status === 'blocked' || stage.status === 'invalidated' ? { action: readAction('核对原 SOP 状态', `acp sop get ${quote(run.project_id)} ${quote(run.run_id)}`) } : {}),
    });
    if (stage.status === 'canceled' || run.status === 'canceled' && stage.status !== 'accepted') jobs.forEach(job => { job.state = 'canceled'; job.action = null; job.detail = `本阶段已取消；${job.detail}`; });
    return view(stage.stage, SOP_STAGE_LABELS[stage.stage], jobs, stage.reason || `当前阶段记录：${stage.status}`);
  });
}
