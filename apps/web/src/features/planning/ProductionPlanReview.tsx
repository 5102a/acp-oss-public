import React, { useCallback, useEffect, useRef, useState } from 'react';
import { LazySuspense } from "../../lazy-recovery.tsx";
import { ProductionPlanPageReview, type ProductionPlan, type ProductionReviewCard, type ProductionAssetRef } from '@acp/contract/tasks';
import { createProductionPlanApi } from '@acp/sdk/tasks';
import { sdk, formatApiError, materialDownloadUrl } from '../../api.ts';
import { HUMAN_ONLY_MESSAGE } from '../../human-only.ts';
import { ActionBar, Stack, Inline, Alert, AudioPlayer, Button, Card, Dialog, Field, HumanOnly, Loading, MediaFrame, PipelineView, Section, StatusChip, Textarea, VideoPlayer } from '../../design-system/index.ts';
import { productionPlanStages } from './review-pipeline.ts';
import { subscribeRuntimeRefresh } from '../workbench/runtime-event-refresh.ts';
import type { PreviewItem } from '../../ImagePreview.tsx';
import { MediaInfoBadge } from '../../MediaInfoBadge.tsx';

const plansApi = createProductionPlanApi('/api');
const ImagePreview = React.lazy(() => import('../../ImagePreview.tsx').then(module => ({ default: module.ImagePreview })));

export function pendingReviewStages(plans: ProductionPlan[]) {
  return plans.flatMap(plan => plan.stages.filter(stage => stage.definition.kind === 'review' && stage.status === 'waiting_review')
    .map(stage => ({ planId: plan.plan_id, stageId: stage.definition.stage_id })));
}

export function reviewInput(card: ProductionReviewCard, decision: 'approve' | 'reject', reason: string) {
  if (!card.can_decide || !card.input_digest) throw new Error(card.cannot_decide_reason ?? '这个阶段已变化，请刷新后再决定。');
  return ProductionPlanPageReview.parse({ input_digest: card.input_digest, decision, ...(reason.trim() ? { reason: reason.trim() } : {}) });
}

export function reviewError(error: unknown): string {
  const detail = typeof error === 'object' && error !== null && 'envelope' in error ? error.envelope : error;
  if (typeof detail === 'object' && detail !== null) {
    if ('code' in detail && detail.code === 'HUMAN_ONLY') return HUMAN_ONLY_MESSAGE;
    if ('message' in detail && typeof detail.message === 'string' && 'fix' in detail && typeof detail.fix === 'string') return `${detail.message}。${detail.fix}`;
  }
  return formatApiError(error);
}

function ReviewMaterialGroup({ assets }: { assets: ProductionAssetRef[] }): JSX.Element {
  const [ready, setReady] = useState<Record<string, PreviewItem | undefined>>({});
  const onReady = useCallback((key: string, item: PreviewItem | undefined) => setReady(previous => ({ ...previous, [key]: item })), []);
  const gallery = assets.map(asset => ready[`${asset.material_id}:${asset.sha256}`]).filter((item): item is PreviewItem => Boolean(item));
  return <>{assets.map(asset => <ReviewMaterial key={`${asset.material_id}:${asset.sha256}:${asset.role}`} asset={asset} gallery={gallery} onReady={onReady} />)}</>;
}

export function ReviewMaterial({ asset, gallery = [], onReady }: { asset: ProductionAssetRef; gallery?: PreviewItem[]; onReady?: (key: string, item: PreviewItem | undefined) => void }): JSX.Element {
  const [preview, setPreview] = useState<{ mime: string; text?: string } | null>(null), [error, setError] = useState('');
  const [opened, setOpened] = useState(false);
  const url = materialDownloadUrl(asset.material_id);
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setPreview(null); setError('');
    onReady?.(`${asset.material_id}:${asset.sha256}`, undefined);
    void (async () => {
      try {
        const material = await sdk.getMaterialV2(asset.material_id);
        if (material.sha256 !== asset.sha256) throw new Error('素材版本与待审记录不一致，请让 Agent 刷新方案。');
        const mime = material.mime_type.toLowerCase();
        let text: string | undefined;
        // shortcut: 超过 256 KiB 的文本通过原文件查看，需内嵌长稿时再做分段加载。
        if ((mime.startsWith('text/') || mime.startsWith('application/json') || mime.includes('+json')) && material.size_bytes <= 256 * 1024) {
          const response = await fetch(url, { signal: controller.signal });
          if (!response.ok) throw new Error(`素材内容读取失败（${response.status}）`);
          text = (await response.text()).slice(0, 256 * 1024);
        }
        if (active) { setPreview({ mime, text }); if (mime.startsWith('image/')) onReady?.(`${asset.material_id}:${asset.sha256}`, { url, kind: 'image', caption: asset.role }); }
      } catch (failure) { if (active) setError(reviewError(failure)); }
    })();
    return () => { active = false; controller.abort(); };
  }, [asset.material_id, asset.sha256, asset.role, url, onReady]);
  const galleryIndex = gallery.findIndex(item => item.url === url);
  return <figure className="plan-review-material">
    <figcaption className="ds-label">{asset.role}</figcaption>
    {error && <Alert tone="danger">{error}</Alert>}
    {preview?.mime.startsWith('image/') && <MediaFrame variant="print" ratio="wide"><img src={url} alt={asset.role} loading="lazy" /></MediaFrame>}
    {preview?.mime.startsWith('video/') && <MediaFrame variant="film"><VideoPlayer src={url} preload="none" aria-label={asset.role} /></MediaFrame>}
    {preview && /^(image|video)\//.test(preview.mime) && <MediaInfoBadge materialId={asset.material_id} kind={preview.mime.startsWith('video/') ? 'video' : 'image'} />}
    {preview?.mime.startsWith('audio/') && <AudioPlayer src={url} preload="none" aria-label={asset.role} />}
    {preview?.text !== undefined && <pre className="ds-textarea ws-pre">{preview.text}</pre>}
    <div>{preview && /^(image|video|audio)\//.test(preview.mime)
      ? <Button variant="quiet" size="sm" onClick={() => setOpened(true)}>在本页预览</Button>
      : <a className="ds-btn is-quiet is-sm" href={url} target="_blank" rel="noreferrer">查看完整素材 ↗</a>}</div>
    {opened && preview && <LazySuspense fallback={<Loading label="正在打开预览…" />}><ImagePreview items={galleryIndex >= 0 ? gallery : [{ url, kind: preview.mime.split('/')[0] as 'image' | 'video' | 'audio', caption: asset.role }]} index={Math.max(0, galleryIndex)} onClose={() => setOpened(false)} /></LazySuspense>}
  </figure>;
}

export function ProductionReviewCardView({ card, reason, onReason, busy, onDecide }: {
  card: ProductionReviewCard; reason: string; onReason: (value: string) => void; busy: boolean;
  onDecide: (decision: 'approve' | 'reject') => void;
}): JSX.Element {
  const [deciding, setDeciding] = useState(false);
  const canDecide = card.can_decide && Boolean(card.input_digest) && !busy;
  const candidates = card.candidates.length ? card.candidates : card.sources;
  return <Card as="article" variant="sleeve" tone="decide" className="plan-review-card">
    <Inline><h3 className="ds-section-title is-h3">{card.scope_label}</h3><StatusChip tone="decide">等你决定</StatusChip><span className="ds-hint">第 {card.attempt} 次 · 负责人：你{card.mode === 'demo' ? ' · 演练' : ''}</span></Inline>
    <Section level={4} title="要批准的内容" aria-label="待审内容">
      <div className="plan-review-materials"><ReviewMaterialGroup assets={candidates} /></div>
      {candidates.length === 0 && <p className="ds-hint">此阶段没有登记待审素材。</p>}
      {card.upstream.length > 0 && <details className="ws-disclosure"><summary>前序阶段的产物</summary>{card.upstream.map(stage => <Stack key={stage.stage_id} >
        <p>{stage.stage_id} · {stage.status}</p><ReviewMaterialGroup assets={Object.values(stage.outputs)} />
      </Stack>)}</details>}
    </Section>
    <Section level={4} title="通过后会发生什么" aria-label="批准后的操作" divided>
      <Stack ><p>{card.effects.approve}</p>
      {card.releases.map(stage => <Stack className="plan-review-next" key={stage.stage_id}>
        <p>{stage.stage_id} · {stage.capability_id}{stage.paid && ` · ${stage.paid_submissions} 次付费提交`}</p>
        {stage.frozen_node && <details className="ws-disclosure" open><summary>Agent 准备的提示词与参数（只读）</summary><pre className="ds-textarea ws-pre">{JSON.stringify(stage.frozen_node, null, 2)}</pre></details>}
        {stage.paid && stage.gate_mode === 'enforce' && <Alert tone="warn" role="note">后续付费步骤需要有效的付费授权；授权不足时平台会拒绝放行。</Alert>}
      </Stack>)}
      <p>{card.cost.paid_submissions === 0 ? '本次不触发付费提交' : <>本次预计：{card.cost.estimate_coins === null ? '暂无法估算 RH 币' : `${card.cost.estimate_coins} RH 币`} · {card.cost.paid_submissions} 次付费提交</>}</p>
      <p className="plan-review-note ds-hint">{card.cost.note}</p><p>退回后：{card.effects.reject}</p></Stack>
    </Section>
    {!card.can_decide && <Alert tone="warn" role="note">{card.cannot_decide_reason ?? '当前阶段不能作出决定。'}</Alert>}
    <Inline ><Button variant="primary" disabled={!canDecide} onClick={() => setDeciding(true)}>填写审核意见并决定</Button><HumanOnly>只有你能决定。</HumanOnly></Inline>
    {deciding && <Dialog open size="wide" title={`${card.scope_label} · 审核决定`} description={card.effects.approve} onClose={() => { if (!busy) setDeciding(false); }}>
      <p>{card.cost.paid_submissions === 0 ? '本次不触发付费提交' : `预计 ${card.cost.estimate_coins ?? '未知'} RH 币 · ${card.cost.paid_submissions} 次付费提交`}</p><p className="ds-hint">{card.cost.note}</p>
    <Field className="plan-review-reason" label="审核意见（退回必填）"><Textarea value={reason} maxLength={2000} disabled={busy} onChange={event => onReason(event.target.value)} /></Field>
    <ActionBar status={<HumanOnly>只有你能决定；此页不会自动执行批准。</HumanOnly>}><Button variant="primary" busy={busy} disabled={!canDecide} onClick={() => onDecide('approve')}>{busy ? '正在提交…' : '通过'}</Button>
      <Button variant="danger" disabled={!canDecide || !reason.trim()} onClick={() => onDecide('reject')}>退回</Button>
      </ActionBar>
    </Dialog>}
  </Card>;
}

export function ProductionPlanReview({ projectId }: { projectId: string }): JSX.Element {
  const [cards, setCards] = useState<ProductionReviewCard[] | null>(null), [error, setError] = useState('');
  const [plans, setPlans] = useState<ProductionPlan[]>([]);
  const [reasons, setReasons] = useState<Record<string, string>>({}), [busy, setBusy] = useState<string | null>(null), [notice, setNotice] = useState('');
  const sequence = useRef(0), owner = useRef(projectId);
  owner.current = projectId;
  const refresh = useCallback(async () => {
    const request = ++sequence.current;
    try {
      const { plans } = await plansApi.list(projectId);
      if (plans.some(plan => plan.project_id !== projectId)) throw new Error('制作计划不属于当前作品，请刷新后核对。');
      const next = await Promise.all(pendingReviewStages(plans).map(({ planId, stageId }) => plansApi.reviewCard(planId, stageId)));
      if (next.some(card => card.project_id !== projectId)) throw new Error('待审内容不属于当前作品，请刷新后核对。');
      if (request === sequence.current && owner.current === projectId) { setPlans(plans); setCards(next); setError(''); }
    } catch (failure) { if (request === sequence.current && owner.current === projectId) setError(reviewError(failure)); }
  }, [projectId]);
  useEffect(() => {
    setCards(null); setPlans([]); setError(''); setReasons({}); setNotice(''); setBusy(null);
    const dispose = subscribeRuntimeRefresh(refresh, { projectId, initialRead: true, focusTarget: window });
    return () => { sequence.current++; dispose(); };
  }, [projectId, refresh]);
  const decide = async (card: ProductionReviewCard, decision: 'approve' | 'reject') => {
    if (busy) return;
    const key = `${card.plan_id}:${card.stage_id}`;
    setBusy(key); setError(''); setNotice('');
    try {
      await plansApi.review(card.plan_id, card.stage_id, reviewInput(card, decision, reasons[key] ?? ''));
      if (owner.current !== projectId) return;
      setNotice(decision === 'approve' ? '已通过，等 Agent 接手。' : '已退回，Agent 可查看你的原因。');
      setReasons(current => { const next = { ...current }; delete next[key]; return next; });
      await refresh();
    } catch (failure) { if (owner.current === projectId) setError(reviewError(failure)); }
    finally { if (owner.current === projectId) setBusy(null); }
  };
  if (cards?.length === 0 && plans.length === 0 && !error && !notice) return <p className="ds-hint">当前作品没有等待你审核的制作阶段。</p>;
  return <Section title="等你审核" className="planning-reviews" aria-label="制作计划人工审查" id="plan-reviews" actions={<Button disabled={busy !== null} onClick={() => void refresh()}>刷新</Button>}>
    {error && <Alert tone="danger">{error}</Alert>}{notice && <Alert tone="ok">{notice}</Alert>}
    {cards === null && !error && <Loading label="正在读取待审内容…" />}
    {cards?.length === 0 && <p className="ds-hint">当前作品没有等待你审核的制作阶段。</p>}
    {plans.map(plan => <Section key={plan.plan_id} level={3} title={`制作计划 · ${plan.recipe_id}`}>
      <PipelineView aria-label={`制作计划 ${plan.recipe_id} 流水线`} stages={productionPlanStages(plan)}
        nextStep={plan.status === 'waiting_review' ? '查看待审阶段的产物和费用，再作出决定。' : ['succeeded', 'canceled'].includes(plan.status) ? '保留阶段记录，可展开查看已完成的检查。' : 'Agent 按原计划继续；本页不会提交生成。'}
        evidenceHref={asset => materialDownloadUrl(asset.material_id)} renderAction={(job, stage) => {
          if (job.action?.kind !== 'user_button') return null;
          const card = cards?.find(item => item.plan_id === plan.plan_id && item.stage_id === stage.id);
          if (!card) return <Alert tone="warn">待审内容尚未读取，不能作出决定；请刷新。</Alert>;
          const key = `${card.plan_id}:${card.stage_id}`;
          return <ProductionReviewCardView key={`${key}:${card.input_digest}`} card={card} reason={reasons[key] ?? ''} busy={busy !== null}
            onReason={reason => setReasons(current => ({ ...current, [key]: reason }))} onDecide={decision => void decide(card, decision)} />;
        }} />
    </Section>)}
  </Section>;
}
