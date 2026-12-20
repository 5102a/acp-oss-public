import { mvSampleShotForProgress, pipelineStageJobs, pipelineStageStateFromJobs, pipelineJobLog, type PipelineJobInput, type MvAspectView, type GraphJob, type WorkbenchTaskSummary, type WorkbenchTaskDetail } from '@acp/contract';

export function boardJob(id: string, label: string, state: PipelineJobInput['state'], detail: string, extra: Partial<PipelineJobInput> = {}): PipelineJobInput {
  return { id, label: label.slice(0, 60), state, detail: detail.slice(0, 1000), owner: state === 'waiting_user' ? 'user' : 'system', ...extra };
}
export function boardStage(id: string, label: string, jobs: PipelineJobInput[], stalled = false) {
  const built = pipelineStageJobs(jobs);
  return { id, label, state: pipelineStageStateFromJobs(built.jobs) ?? 'pending', stalled, ...built };
}
export function graphBoardJobs(jobs: GraphJob[]): PipelineJobInput[] {
  return jobs.map((job, index) => boardJob(`run.${index + 1}`, `生成任务 ${index + 1}`, job.status === 'succeeded' ? 'passed' : job.status === 'failed' ? 'failed' : job.status === 'reconciling' ? 'blocked' : job.status,
    job.error?.message ?? `原任务 ${job.job_id}：${job.status}${job.status === 'succeeded' ? '；技术完成不代表本人认可' : ''}`, {
      action: { kind: 'agent_command', label: '查看原任务', command: `acp graph job-get ${job.job_id}` },
      ...(job.error ? { log: pipelineJobLog([job.error.message, job.error.fix].filter(Boolean).join('\n')) } : {}),
    }));
}

/** MV jobs are projected from the same current proposal/shot/draft records, never from a stage's completion count alone. */
export function mvBoardStages(aspect: MvAspectView) {
  return aspect.stages.map(stage => {
    // A stage waiting for the agent to pick up the user's decision has not started (queued); one the automatic run stopped at, for the agent to fix, stays blocked.
    const state = stage.state === 'done' ? 'passed' : stage.state === 'pending' || stage.waiting_agent && stage.state !== 'blocked' ? 'queued' : stage.state;
    const agent = (label: string) => boardJob('agent', label, state, stage.detail || `等待${stage.owner === 'system' ? '系统' : ' Agent '}${label}`, { owner: stage.owner,
      recoverable: stage.state === 'blocked' && Boolean(aspect.resume_command),
      action: aspect.resume_command && !['done', 'skipped'].includes(stage.state) ? { kind: stage.state === 'blocked' ? 'resume' : 'agent_command', label: '沿原运行继续', command: aspect.resume_command } : null,
      ...(stage.state === 'blocked' ? { log: pipelineJobLog(stage.detail) } : {}),
    });
    const decision = () => boardJob('decision', stage.label, state, stage.detail, { owner: 'user', action: state === 'waiting_user' ? { kind: 'open', label: '查看待审内容', where: stage.key } : null });
    let jobs: PipelineJobInput[];
    if (stage.state === 'skipped') jobs = [boardJob('skipped', stage.label, 'skipped', stage.detail || '当前流程不包含此阶段')];
    else if (stage.key === 'storyboard_confirm') jobs = [
      boardJob('storyboard', '导演分镜登记', aspect.storyboard ? 'passed' : 'queued', aspect.storyboard ? `已登记第 ${aspect.storyboard.plan_version} 版、${aspect.storyboard.shots.length} 个镜头` : '等待导演提交分镜', { owner: 'agent' }),
      boardJob('estimate', '分镜费用估算', aspect.storyboard ? aspect.storyboard.estimate.unavailable_reason ? 'blocked' : 'passed' : 'queued', aspect.storyboard ? aspect.storyboard.estimate.unavailable_reason ?? `预期 ${aspect.storyboard.estimate.total.expected_coins ?? '未知'} 币（估算）` : '等待分镜后估算'), decision()];
    else if (['sample_confirm', 'mv_confirm'].includes(stage.key) && stage.owner === 'system') jobs = [agent('所选字幕合成')];
    else if (stage.key === 'sample_generation') {
      const sample = aspect.sample;
      jobs = (aspect.storyboard?.shots ?? []).flatMap((shot, index) => {
        const output = mvSampleShotForProgress(sample, aspect.storyboard?.plan_digest, shot.id), usage = aspect.usage?.shots.find(item => item.shot_id === shot.id);
        return [boardJob(`shot.${index + 1}`, `镜头 ${shot.id}`, output ? 'passed' : usage?.in_flight ? 'running' : 'queued', output ? `已登记原任务 ${output.job_id}` : '等待当前分镜的镜头产物登记', {
          owner: stage.owner, attempt: { n: usage?.used ?? output?.version ?? 0, max: usage?.cap ?? null }, evidence: output ? [{ material_id: output.sample_material_id, sha256: output.sample_sha256, label: `镜头 ${shot.id}` }] : [] }),
        boardJob(`sync.${index + 1}`, `镜头 ${shot.id} 口型校时`, shot.lip_sync ? 'queued' : 'skipped', shot.lip_sync ? '快照没有逐镜校时回执，等待同步，不能推断通过' : '场景镜头不做口型校时')];
      });
      jobs.push(agent('样片拼接登记'));
    } else if (stage.key === 'final_generation') {
      jobs = [boardJob('approved', '样片本人认可', aspect.sample?.current && aspect.sample.confirmation?.decision === 'approve' ? 'passed' : 'queued', aspect.sample?.current && aspect.sample.confirmation?.decision === 'approve' ? '已记录本人认可，沿用样片、不重新生成' : '等待认可当前样片', { owner: 'user' }), agent('成片登记')];
      if (aspect.proposal) for (const [id, label, report] of [['qc', '成片技术检查', aspect.proposal.qc_summary], ['review', '成片模型审查', aspect.proposal.review_summary]] as const) {
        const verdict = report?.verdict.toLowerCase(), result = !report ? 'queued' : ['pass', 'passed', 'accepted', 'ok'].includes(verdict!) ? 'passed' : verdict === 'skipped' || (id === 'review' && verdict === 'not_reviewed') ? 'skipped' : 'failed';
        jobs.push(boardJob(id, label, result, report ? `原结论 ${report.verdict}：${report.notes.join('；')}` : '未附审查回执，等待同步', { evidence: [{ material_id: aspect.proposal.mv_material_id, sha256: aspect.proposal.mv_sha256, label: '当前成片' }] }));
      }
    } else if (stage.key === 'platform_drafts') {
      const set = aspect.clip_set?.current ? aspect.clip_set : null;
      const items = set?.selection ? ['mv', ...set.selection.selected.map(id => `clip:${id}`)] : [];
      jobs = items.map((item, index) => {
        const materialSha = item === 'mv' ? aspect.proposal?.mv_sha256 : set?.clips.find(clip => `clip:${clip.clip_id}` === item)?.sha256;
        const draft = aspect.drafts.filter(draft => draft.item === item && draft.platform === (aspect.aspect === '9:16' ? 'douyin' : 'bilibili') && draft.mv_sha256 === aspect.proposal?.mv_sha256 && draft.material_sha256 === materialSha).at(-1);
        return boardJob(`draft.${index + 1}`, `${aspect.aspect === '9:16' ? '抖音' : 'B站'} · ${item}`, !draft ? 'queued' : draft.state === 'draft_saved' ? 'passed' : draft.state === 'skipped' ? 'skipped' : draft.state === 'failed' ? 'failed' : 'blocked', draft ? draft.state === 'draft_saved' ? `已存草稿 ${draft.platform_draft_id ?? ''}，等待本人发布` : draft.reason || draft.state : '没有当前素材的草稿回执', { owner: stage.owner });
      });
      if (!jobs.length) jobs.push(agent('保存平台草稿'));
    } else if (stage.key === 'clips_select') {
      jobs = (aspect.clip_set?.current ? aspect.clip_set.clips : []).map((clip, index) => boardJob(`clip.${index + 1}`, clip.label, 'passed', `已登记 ${clip.duration_sec} 秒短视频`, { evidence: [{ material_id: clip.material_id, sha256: clip.sha256, label: clip.label }] }));
      if (!jobs.length) jobs.push(boardJob('clips', '剪辑短视频', 'queued', '等待从当前成片剪辑短视频', { owner: stage.owner === 'system' ? 'system' : 'agent' }));
      jobs.push(decision());
    } else jobs = [decision()];
    return { ...boardStage(stage.key, stage.label, jobs, stage.stalled), detail: stage.detail };
  });
}

export function taskBoardStage(task: WorkbenchTaskSummary, detail?: WorkbenchTaskDetail) {
  const taskState = task.external_outcome_unknown || task.observation === 'outcome_unknown' || task.observation === 'reconciling' ? 'blocked' : task.observation === 'paused_for_human' ? 'waiting_user'
    : task.observation === 'failed' ? 'failed' : task.observation === 'succeeded' ? 'passed' : task.observation === 'canceled' ? 'canceled' : task.observation === 'queued' ? 'queued' : 'running';
  const jobs = [boardJob('execution', '原任务执行', taskState, task.error?.message ?? task.pause_reason ?? `${task.source_id}：${task.status_text}`, {
    action: { kind: 'agent_command', label: '查看原任务', command: `acp workbench task ${task.source_kind} ${task.source_id}` }, ...(task.error ? { log: pipelineJobLog(task.error.message) } : {}),
  })];
  for (const [index, step] of (detail?.steps ?? []).entries()) jobs.push(boardJob(`step.${index + 1}`, step.label ?? `执行步骤 ${index + 1}`,
    step.status === 'succeeded' ? 'passed' : step.status === 'failed' ? 'failed' : step.status === 'canceled' ? 'canceled' : step.status === 'queued' ? 'queued' : step.status === 'running' ? 'running' : 'blocked',
    step.error?.message ?? `${step.step_id}：${step.status}；提供方 ${step.provider_state ?? '未记录'}`, { ...(step.error ? { log: pipelineJobLog(step.error.message) } : {}) }));
  return boardStage(task.observation, task.status_text, jobs);
}
