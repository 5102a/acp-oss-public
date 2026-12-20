import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  DRAMA_SOP_STAGES, DramaSopDecideRequest,
  type DramaSopRun, type SopCheckpointState,
} from '@acp/contract/sop';
import { sdk, materialDownloadUrl } from '../../api.ts';
import { reviewError } from './ProductionPlanReview.tsx';
import { CheckpointFields, ObservedMaterial, sopRefKey, useCheckpointForm } from './SopCheckpointForm.tsx';
import { ActionBar, Stack, Alert, Button, Card, EmptyState, Field, HumanOnly, Loading, PipelineView, Section, Textarea } from '../../design-system/index.ts';
import { subscribeRuntimeRefresh } from '../workbench/runtime-event-refresh.ts';
import { SOP_STAGE_LABELS as stageLabels, sopPipelineStages } from './review-pipeline.ts';

export { checkpointInput, sopRefKey, type SopScoreDraft } from './SopCheckpointForm.tsx';

export function sopDecisionInput(run: DramaSopRun, action: 'accept' | 'rework' | 'adjudicate', reason: string, observed: string[], verdict: 'pass' | 'rework', commandKey: string): DramaSopDecideRequest {
  if (!reason.trim()) throw new Error('请填写审核意见或退回原因。');
  const stage = run.stages.find(item => item.stage === run.current_stage)!;
  const rule = run.plan.stages.find(item => item.stage === run.current_stage)!;
  const base = { expected_revision: run.revision, idempotency_key: commandKey, action, reason: reason.trim() };
  if (action === 'accept' && !rule.allow_soft_semantic_exception) throw new Error('当前方案不允许软语义例外。');
  if (action === 'adjudicate') {
    if (!rule.allow_user_arbitration) throw new Error('当前方案不允许人工裁决。');
    const refs = [...stage.outputs.map(output => output.artifact), ...stage.review_receipts];
    if (!stage.outputs.length || refs.some(ref => !observed.includes(sopRefKey(ref)))) throw new Error('请先查看并勾选本阶段全部产物与评审回执。');
    return DramaSopDecideRequest.parse({ ...base, verdict, observed_outputs: stage.outputs.map(output => output.artifact), reviewed_receipts: stage.review_receipts, observation_notes: reason.trim() });
  }
  return DramaSopDecideRequest.parse({ ...base, ...(action === 'rework' ? { target_stage: run.current_stage } : {}) });
}

export function SopCheckpointReview({ run, checkpoint, onChanged }: { run: DramaSopRun; checkpoint: SopCheckpointState; onChanged: () => Promise<void> }): JSX.Element {
  const form = useCheckpointForm(run, checkpoint, onChanged);
  return <Card as="article" variant="sleeve" tone="decide" className="plan-review-card sop-checkpoint-review">
    <h3 className="ds-section-title is-h3">{stageLabels[checkpoint.stage]} · 人工检查</h3><p>{checkpoint.reason}</p>
    <p>{checkpoint.stage === 'A1' ? '通过后，Agent 可继续准备分镜与后续镜头。' : '通过后，Agent 可继续整理交付。'}此按钮只登记本次决定，不提交新的生成任务。</p>
    <CheckpointFields checkpoint={checkpoint} form={form} />
    {form.canDecide && <ActionBar><Button variant="primary" disabled={form.busy || !form.completeObservation || !form.completeScores} onClick={() => void form.decide('approve')}>通过检查</Button>
      <Button variant="danger" disabled={form.busy || !form.completeObservation} onClick={() => void form.decide('reject')}>退回检查</Button><HumanOnly /></ActionBar>}
    {form.error && <Alert tone="danger">{form.error}</Alert>}
  </Card>;
}

export function SopRunReview({ run, onChanged }: { run: DramaSopRun; onChanged: () => Promise<void> }): JSX.Element {
  const [checkpoints, setCheckpoints] = useState<SopCheckpointState[]>([]), [readError, setReadError] = useState('');
  const [observed, setObserved] = useState<string[]>([]), [reason, setReason] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const stage = run.stages.find(item => item.stage === run.current_stage)!, rule = run.plan.stages.find(item => item.stage === run.current_stage)!;
  const live = !['completed', 'canceled'].includes(run.status);
  useEffect(() => {
    let active = true;
    const targets = (['A1', 'E1'] as const).filter(target => run.stages.some(item => item.stage === target && item.outputs.length) && DRAMA_SOP_STAGES.indexOf(target) <= DRAMA_SOP_STAGES.indexOf(run.current_stage));
    void Promise.allSettled(targets.map(target => sdk.getDramaSopCheckpoint(run.project_id, run.run_id, target))).then(results => {
      if (!active) return;
      setCheckpoints(results.flatMap(result => result.status === 'fulfilled' ? [result.value] : []));
      setReadError(results.flatMap((result, index) => result.status === 'rejected' ? [`${stageLabels[targets[index]!]}：${reviewError(result.reason)}`] : []).join('；'));
    });
    return () => { active = false; };
  }, [run.project_id, run.run_id, run.revision, run.updated_at]);
  const decide = async (action: 'accept' | 'rework' | 'adjudicate', verdict: 'pass' | 'rework' = 'pass') => {
    if (busy || !live) return;
    setError(''); setBusy(true);
    try { await sdk.decideDramaSop(run.project_id, run.run_id, sopDecisionInput(run, action, reason, observed, verdict, `page-sop-${crypto.randomUUID()}`)); await onChanged(); }
    catch (failure) { setError(reviewError(failure)); }
    finally { setBusy(false); }
  };
  const review = <details className="sop-stage-details ws-disclosure" open={run.status === 'awaiting_human'}><summary>本阶段的产物与人工处理</summary>
      <Stack ><div className="plan-review-materials">{stage.outputs.map(output => <ObservedMaterial key={`${output.slot}:${sopRefKey(output.artifact)}`} artifact={output.artifact} label={output.slot} observed={observed} onObserved={setObserved} disabled={busy || !live} />)}
        {stage.review_receipts.map((ref, index) => <ObservedMaterial key={sopRefKey(ref)} artifact={ref} label={`评审回执 ${index + 1}`} observed={observed} onObserved={setObserved} disabled={busy || !live} />)}</div>
      {live ? <><p>认可只记录这个版本的人工决定，后续由 Agent 接手；退回会使本阶段及依赖它的后续阶段失效并等待返修，不会在此页开始付费生成。</p>
      <Field className="plan-review-reason" label="实际观察与处理理由"><Textarea maxLength={5000} value={reason} disabled={busy} onChange={event => setReason(event.target.value)} /></Field>
      <ActionBar >{rule.allow_user_arbitration && <><Button variant="primary" disabled={busy || !reason.trim()} onClick={() => void decide('adjudicate', 'pass')}>人工裁决：认可</Button><Button disabled={busy || !reason.trim()} onClick={() => void decide('adjudicate', 'rework')}>人工裁决：退回</Button></>}
        {rule.allow_soft_semantic_exception && <Button disabled={busy || !reason.trim()} onClick={() => void decide('accept')}>接受已核验的软语义争议</Button>}
        <Button variant="danger" disabled={busy || !reason.trim()} onClick={() => void decide('rework')}>退回本阶段</Button><HumanOnly />
      </ActionBar>{error && <Alert tone="danger">{error}</Alert>}</> : <p>此制作已结束，保留原产物与检查记录。</p>}</Stack>
    </details>;
  const stages = sopPipelineStages(run, checkpoints);
  return <Card as="section" variant="row" className="sop-run-review"><Stack><h3 className="ds-section-title is-h3">{stageLabels[run.current_stage]} · {run.status === 'awaiting_human' ? '等你决定' : '当前制作状态'}</h3>
    <p className="ds-hint">最近进展：{new Date(run.updated_at).toLocaleString('zh-CN')} · 第 {run.revision} 版</p>
    {readError && <Alert tone="danger">{readError}</Alert>}
    <PipelineView aria-label="SOP 制作与审查流水线" stages={stages} nextStep={live ? `${stageLabels[run.current_stage]}：${stage.reason || '按实际检查结果继续，缺少证据的步骤不会自动通过。'}` : '此制作已结束，原检查与决定保留。'}
      evidenceHref={artifact => materialDownloadUrl(artifact.material_id)} renderAction={(job, selected) => {
        if (job.action?.kind !== 'user_button') return null;
        if (job.id === 'human' && selected.id === run.current_stage) return review;
        const checkpoint = job.id === 'checkpoint' ? checkpoints.find(item => item.stage === selected.id) : null;
        return checkpoint ? <SopCheckpointReview key={`${checkpoint.stage}:${checkpoint.bundle_sha256}:${checkpoint.status}:${run.revision}`} run={run} checkpoint={checkpoint} onChanged={onChanged} /> : null;
      }} />
    {!stages.find(item => item.id === run.current_stage)?.jobs.some(job => job.id === 'human' && job.action) && review}
  </Stack></Card>;
}

export function SopReviewPanel({ projectId }: { projectId: string }): JSX.Element {
  const [runs, setRuns] = useState<DramaSopRun[] | null>(null), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const sequence = useRef(0), owner = useRef(projectId);
  owner.current = projectId;
  const refresh = useCallback(async () => {
    const request = ++sequence.current;
    try {
      const next = await sdk.listDramaSops(projectId);
      if (next.some(run => run.project_id !== projectId)) throw new Error('SOP 记录不属于当前作品，请刷新后核对。');
      if (request === sequence.current && owner.current === projectId) { setRuns(next); setError(''); }
    } catch (failure) { if (request === sequence.current && owner.current === projectId) setError(reviewError(failure)); }
  }, [projectId]);
  useEffect(() => { setRuns(null); setError(''); setNotice(''); const dispose = subscribeRuntimeRefresh(refresh, { projectId, initialRead: true, focusTarget: window }); return () => { sequence.current++; dispose(); }; }, [projectId, refresh]);
  const changed = async () => { if (owner.current === projectId) { setNotice('决定已记录，等 Agent 接手。'); await refresh(); } };
  return <Section title="漫剧与短剧人工审查" className="sop-review-panel" aria-label="漫剧与短剧人工审查" actions={<Button onClick={() => void refresh()}>刷新</Button>}>
    <p className="ds-hint">这里按阶段处理已有制作的人工决定；分步查看进展、退回修改请到「漫剧与 MV」页面。</p>
    {error && <Alert tone="danger">{error}</Alert>}{notice && <Alert tone="ok">{notice}</Alert>}
    {runs === null && !error && <Loading label="正在读取 SOP 记录…" />}{runs?.length === 0 && <EmptyState title="当前作品没有待处理的漫剧或短剧制作。" />}
    <Stack >{runs?.map(run => <SopRunReview key={`${run.run_id}:${run.revision}`} run={run} onChanged={changed} />)}</Stack>
  </Section>;
}
