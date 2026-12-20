import { VideoEditAction } from "../timeline/VideoEditAction.tsx";
import { CardGrid } from "../../design-system/index.ts";
import { Inline, Button, Card, DetailDisclosure, Dialog, Input, Pagination, StatusChip, usePagedItems, VideoPlayer } from "../../design-system/index.ts";
import React, { useContext, useEffect, useRef, useState } from 'react';

import { ImagePreview, type PreviewItem } from '../../ImagePreview.tsx';
import type { VideoWorkspaceView } from '@acp/contract/video';
import { materialDownloadUrl, materialPosterUrl } from '../../runtime-api.ts';
import { MediaInfoBadge } from '../../MediaInfoBadge.tsx';
import { useMediaModelLabel } from '../../media-info.ts';
import { CopyLineButton } from '../../CopyLineButton.tsx';
import { estimateText } from '../workbench/UsageLine.tsx';
import { VideoCompare } from './VideoCompare.tsx';
import { PromptEnhancementDetails } from '../workbench/PromptEnhancementDetails.tsx';
import {
  approveStateOf, canvasHref, finalEstimateOf, finalsOf, finalStatusOf, JOB_LABEL, jobOf, MODE_LABEL, outputsOf, PROMPT_MODE_NOTE, REGION_LABEL, samplesOf, shotsOf, tasksHref,
  type ShotCandidate, type ShotRow, type VideoCandidate,
} from './video-request.ts';

const sourceAlt = (shotTitle: string) => `首帧参考：${shotTitle}`;
const timeText = (iso: string) => iso.replace('T', ' ').replace(/\.\d+Z$/, 'Z');
/** The frame size the candidate was generated at, as a CSS aspect ratio; a portrait video is shown beside its details instead of in a 16:9 box. */
const frameOf = (candidate: VideoCandidate): { ratio: string; portrait: boolean } | null => {
  const size = candidate.parameters;
  return size && size.width > 0 && size.height > 0 ? { ratio: `${size.width} / ${size.height}`, portrait: size.height > size.width } : null;
};
export type ApproveError = { id: string; message: string } | null;
export type ApproveHandler = (candidate: VideoCandidate, note?: string) => void | Promise<void>;
export type ApproveAllHandler = (candidates: VideoCandidate[]) => void | Promise<void>;
/** The `ApproveError` id of a refusal while approving several shots at once. */
export const APPROVE_ALL = 'approve-all';
type ApprovalDraft = { confirming: boolean; note: string };
const ApprovalDrafts = React.createContext<Map<string, ApprovalDraft> | null>(null);

/** The user's one decision on a sample: approve it, so it becomes the final (the sample is already ~1MP, nothing is generated again). Two clicks (ask, then confirm), because the decision is recorded. */
function ApproveControl({ shot, candidate, approving, error, onApprove }: { shot: ShotRow; candidate: ShotCandidate; approving: string | null; error: ApproveError; onApprove?: ApproveHandler }): JSX.Element | null {
  const drafts = useContext(ApprovalDrafts), saved = drafts?.get(candidate.node_run_id);
  const [confirming, setConfirming] = useState(saved?.confirming ?? false), [note, setNote] = useState(saved?.note ?? '');
  // Keep an unsubmitted approval note when paging unmounts its media card.
  useEffect(() => { drafts?.set(candidate.node_run_id, { confirming, note }); }, [drafts, candidate.node_run_id, confirming, note]);
  const state = approveStateOf(shot, candidate), busy = approving !== null, mine = approving === candidate.node_run_id;
  if (state.kind === 'not_a_sample') return null;
  if (state.kind === 'approved') return <p className="vw-approved" role="status">你已认可这条样片 · {timeText(state.approval.created_at)}{state.approval.note ? ` · 备注：${state.approval.note}` : ''}</p>;
  if (state.kind === 'other_approved') return <p className="vw-muted">这个镜头已认可另一条样片，不再认可第二条。</p>;
  if (!onApprove) return null;
  const estimate = estimateText(finalEstimateOf(shot.stages));
  return <><Button type="button" disabled={busy} aria-haspopup="dialog" aria-expanded={confirming} onClick={() => setConfirming(true)}>认可这条样片</Button>
    <Dialog open={confirming} size="wide" title={`确认认可 ${shot.shot_title} 候选 #${candidate.number}`} onClose={()=>{if(!busy)setConfirming(false);}}>
    <div className="vw-confirm" role="group" aria-label={`确认认可 ${shot.shot_title} 候选 #${candidate.number}`}>
    <p>这条样片已是约 1MP 的成片画质：认可后它直接定为这个镜头的成片，不再重新生成，不额外付费。{estimate ? ` ${estimate}` : ''}</p>
    <label>备注（可选）<Input value={note} maxLength={1000} onChange={event => setNote(event.target.value)} /></label>
    <Inline className="vw-confirm-actions">
      <Button type="button" variant="primary" disabled={busy} onClick={() => void onApprove(candidate, note.trim() || undefined)}>{mine ? '正在记录…' : '确认认可这条样片'}</Button>
      <Button type="button" disabled={busy} onClick={() => setConfirming(false)}>取消</Button>
    </Inline>
    {error?.id === candidate.node_run_id && <p role="alert" className="vw-warn">{error.message}</p>}
  </div></Dialog></>;
}

/** `lead` (a shot with this one candidate) is the shot's own heading and status, shown beside the video above the candidate's details. */
function CandidateCard({ shot, candidate, revisionBusy, approving, approveError, onSelect, onApprove, lead }: {
  shot: ShotRow; candidate: ShotCandidate; revisionBusy: boolean; approving: string | null; approveError: ApproveError;
  onSelect: (candidate: VideoCandidate) => void; onApprove?: ApproveHandler; lead?: React.ReactNode;
}): JSX.Element {
  const label = `${shot.shot_title} · 候选 #${candidate.number}`;
  const [preview, setPreview] = useState<PreviewItem | null>(null);
  const previewItems: PreviewItem[] = preview?.kind === 'image'
    ? shot.candidates.filter(item => item.source).map(item => ({ url: materialDownloadUrl(item.source!.material_id), kind: 'image' as const, caption: `候选 #${item.number} 的参考图片` })).filter((item, index, all) => all.findIndex(other => other.url === item.url) === index)
    : shot.candidates.map(item => ({ url: materialDownloadUrl(item.material_id), kind: 'video', caption: `${shot.shot_title} · 候选 #${item.number}` }));
  const previewIndex = previewItems.findIndex(item => item.url === preview?.url);
  const player = useRef<HTMLVideoElement>(null), frame = frameOf(candidate), modelLabel = useMediaModelLabel(candidate.material_id);
  const openPreview = (item: PreviewItem) => { player.current?.pause(); setPreview(item); };
  return (
    <Card as="article" className={frame?.portrait ? 'vw-candidate is-portrait' : 'vw-candidate'} selected={candidate.is_working} aria-label={label} id={`vw-approve-${candidate.node_run_id}`} tabIndex={-1}>
      <VideoPlayer ref={player} poster={materialPosterUrl(candidate.material_id)} src={materialDownloadUrl(candidate.material_id)} aria-label={`${label} 视频`} style={frame ? { aspectRatio: frame.ratio } : undefined}>
        <a href={materialDownloadUrl(candidate.material_id)}>下载 {label} 视频</a>
      </VideoPlayer>
      <div className="vw-candidate-info">
        {lead}
        <Inline className="vw-candidate-title"><strong>候选 #{candidate.number}</strong>{candidate.is_working && <StatusChip>当前工作版</StatusChip>}
          <Button size="sm" variant="quiet" onClick={() => openPreview({ url: materialDownloadUrl(candidate.material_id), kind: 'video', caption: label })}>放大预览</Button></Inline>
        <MediaInfoBadge materialId={candidate.material_id} kind="video" />
        <VideoEditAction key={candidate.material_id} materialId={candidate.material_id} label={label} />
        <DetailDisclosure label="生成信息与来源" title={`${label} · 生成信息与来源`}><dl className="ds-info-list vw-dl">
          <dt>输入方式</dt><dd>{candidate.input_mode ? MODE_LABEL[candidate.input_mode] : '未登记（这次生成早于输入方式记录）'}</dd>
          <dt>{candidate.input_mode === 'reference_video' ? '参考图片' : '首帧'}</dt><dd>{candidate.source ? <><Button variant="quiet" className="is-media vw-thumb-action" aria-label={`查看${sourceAlt(shot.shot_title)}`} onClick={() => openPreview({ url: materialDownloadUrl(candidate.source!.material_id), kind: 'image', caption: sourceAlt(shot.shot_title) })}><img className="vw-thumb" src={materialPosterUrl(candidate.source.material_id)} alt={sourceAlt(shot.shot_title)} loading="lazy" decoding="async" /></Button>
            <span className="vw-mono">{candidate.source.material_id}</span><br /><span className="vw-mono">{candidate.source.sha256}</span></> : candidate.input_mode === 'text' ? '无参考图（纯文本生成）' : '首帧未登记'}</dd>
          {candidate.reference_video && <><dt>参考视频</dt><dd><Button size="sm" variant="quiet" onClick={() => openPreview({ url: materialDownloadUrl(candidate.reference_video!.material_id), kind: 'video', caption: '原参考视频' })}>查看原参考视频</Button><br /><span className="vw-mono">{candidate.reference_video.material_id}<br />{candidate.reference_video.sha256}</span></dd></>}
          <dt>执行方案</dt><dd title={`方案 ID：${candidate.binding_id}`}>{modelLabel ?? candidate.binding_id} · {REGION_LABEL[candidate.region] ?? candidate.region}</dd>
          <dt>生成时间</dt><dd>{candidate.created_at}</dd>
          <dt>生成参数</dt><dd>{candidate.parameters
            ? `${candidate.parameters.width}×${candidate.parameters.height} · ${candidate.parameters.duration_seconds} 秒 · steps ${candidate.parameters.steps} · 种子 ${candidate.parameters.seed} · ${candidate.parameters.instance_type === 'plus' ? 'Plus' : '默认'}实例 · ${candidate.parameters.prompt_format === 'natural_language' ? '自然语言' : '标准字段'}`
            : '历史提交未记录完整参数'}</dd>
          <dt>提示词</dt><dd className="vw-prompt">{candidate.prompt || '未提供文字提示词'}<p className="vw-hint">{PROMPT_MODE_NOTE[candidate.prompt_mode]}</p></dd>
        </dl></DetailDisclosure>
        <PromptEnhancementDetails original={candidate.original_prompt} prompt={candidate.prompt} enhancementId={candidate.prompt_enhancement_id} />
        <ul className="vw-outputs" aria-label={`${label} 的全部输出`}>
          {outputsOf(candidate).map(output => <li key={output.port}><a href={materialDownloadUrl(output.material_id)} download>下载{output.label}</a>
            <span className="vw-mono"> {output.mime_type} · {output.sha256.slice(0, 12)}…</span></li>)}
        </ul>
        <Button type="button" disabled={revisionBusy || candidate.is_working} onClick={() => onSelect(candidate)}>
          {candidate.is_working ? '已是这一镜头的工作版' : '设为这一镜头的工作版'}</Button>
        <ApproveControl shot={shot} candidate={candidate} approving={approving} error={approveError} onApprove={onApprove} />
      </div>
      {preview && <ImagePreview items={previewIndex < 0 ? [preview] : previewItems} index={Math.max(0, previewIndex)} onClose={() => setPreview(null)} />}
    </Card>
  );
}

/** Where the shot stands after the user's approval: waiting for the Agent (with the line to paste), final being generated, or done. The page never prepares or submits the final. */
function FinalStatus({ shot, workName }: { shot: ShotRow; workName: string }): JSX.Element | null {
  const status = finalStatusOf(shot, workName), estimate = estimateText(finalEstimateOf(shot.stages));
  if (!status) return estimate && samplesOf(shot).length > 0 ? <p className="vw-estimate" role="note">{`认可样片后的成片：${estimate}`}</p> : null;
  return <div className={`vw-final-status is-${status.phase}`} role="status" aria-label={`${shot.shot_title} 成片阶段`}>
    <strong>成片阶段</strong><span>{status.text}</span>
    {status.phase !== 'done' && estimate && <span className="vw-estimate">{estimate}</span>}
    {status.phase === 'waiting_agent' && <span className="vw-handoff"><span>把这句话发给 Agent，它会接着做：</span><code className="vw-mono">{status.command}</code><CopyLineButton text={status.command} /></span>}
  </div>;
}

/** The plan the Agent prepared for this shot, read only: its sample nodes with their prompt, route and state. Nothing here edits or submits it. */
function PreparedPlan({ shot, view }: { shot: ShotRow; view: VideoWorkspaceView }): JSX.Element | null {
  if (!shot.prepared.length) return null;
  return <ul className="vw-prepared" aria-label={`${shot.shot_title} 的样片节点`}>
    {shot.prepared.map(node => {
      const job = jobOf(view, node.node_id);
      return <li key={node.node_id}>
        <span className="vw-mono">{node.node_id}</span>{' '}{node.input_mode === 'text' ? '纯文本 · ' : ''}
        {job ? `${JOB_LABEL[job.status] ?? job.status}${job.error ? `：${job.error.message}` : ''}` : node.submitted ? '已提交' : '已准备，尚未执行'}
        {' '}{!node.submitted && !job ? <a href={canvasHref(view.project_id)}>在画布中执行 ↗</a> : <a href={tasksHref(view.project_id)}>在任务中心查看 ↗</a>}
        <details className="vw-plan"><summary>Agent 准备的方案（只读）</summary>
          <p className="vw-plan-line">执行方案 {node.binding_id}{node.input_mode ? ` · ${MODE_LABEL[node.input_mode]}` : ''}</p>
          <pre className="vw-plan-prompt">{node.prompt || '未提供文字提示词'}</pre><p className="vw-hint">{PROMPT_MODE_NOTE[node.prompt_mode]}</p>
          <PromptEnhancementDetails original={node.original_prompt} prompt={node.prompt} enhancementId={node.prompt_enhancement_id} /></details>
      </li>;
    })}
  </ul>;
}

/** `lead` (a shot whose only candidate is this group's) moves the shot heading and this group's label into that candidate's card. */
function CandidateGroup({ title, hint, items, shot, revisionBusy, approving, approveError, onSelect, onApprove, lead }: {
  title: string; hint: string; items: ShotCandidate[]; shot: ShotRow; revisionBusy: boolean; approving: string | null; approveError: ApproveError;
  onSelect: (candidate: VideoCandidate) => void; onApprove?: ApproveHandler; lead?: React.ReactNode;
}): JSX.Element {
  const paged = usePagedItems(items, `${shot.shot_id}:${title}`);
  const label = <h5 className="vw-stage-label"><strong>{title}</strong><span>{hint}</span></h5>;
  return <>
    {!lead && label}
    <CardGrid className={items.some(candidate => frameOf(candidate)?.portrait) ? 'vw-candidates is-portrait' : 'vw-candidates'}>{paged.items.map(candidate => <CandidateCard key={candidate.node_run_id} shot={shot} candidate={candidate} revisionBusy={revisionBusy}
      approving={approving} approveError={approveError} onSelect={onSelect} onApprove={onApprove} lead={lead && <>{lead}{label}</>} />)}</CardGrid>
    <Pagination {...paged} total={items.length} label={`${shot.shot_title} ${title}分页`} />
  </>;
}

/** Shots still waiting for the user whose only sample can be approved; with a choice of samples the user approves that shot on its own. */
function approvableShots(shots: ShotRow[]): Array<{ shot: ShotRow; candidate: ShotCandidate }> {
  return shots.flatMap(shot => {
    const samples = samplesOf(shot);
    return samples.length === 1 && approveStateOf(shot, samples[0]!).kind === 'available' ? [{ shot, candidate: samples[0]! }] : [];
  });
}

/** One decision for several shots (ask, then confirm): each sample is still approved on its own through the page, in order, and becomes that shot's final. */
function ApproveAll({ items, approving, error, onApproveAll }: { items: Array<{ shot: ShotRow; candidate: ShotCandidate }>; approving: string | null; error: ApproveError; onApproveAll: ApproveAllHandler }): JSX.Element {
  const [confirming, setConfirming] = useState(false), busy = approving !== null, at = items.findIndex(item => item.candidate.node_run_id === approving);
  if (!confirming) return <div className="vw-approve-all">
    <Button type="button" disabled={busy} onClick={() => setConfirming(true)}>{`认可全部 ${items.length} 个镜头的样片`}</Button>
    <span className="vw-hint">这些镜头各只有一条样片，可以一起认可；也可以在下面逐条看过再认可。</span>
  </div>;
  return <div className="vw-confirm" role="group" aria-label="确认认可全部样片">
    <p>{`将依次认可下面 ${items.length} 个镜头各自唯一的样片。样片已是约 1MP 的成片画质：认可后它们直接定为各自镜头的成片，不再重新生成，不额外付费。`}</p>
    <ol className="vw-approve-list">{items.map(item => <li key={item.candidate.node_run_id}>{item.shot.shot_title}</li>)}</ol>
    <Inline className="vw-confirm-actions">
      <Button type="button" variant="primary" disabled={busy} onClick={() => void onApproveAll(items.map(item => item.candidate))}>{busy && at >= 0 ? `正在记录第 ${at + 1} / ${items.length} 条…` : `确认认可这 ${items.length} 条样片`}</Button>
      <Button type="button" disabled={busy} onClick={() => setConfirming(false)}>取消</Button>
    </Inline>
    {error?.id === APPROVE_ALL && <p role="alert" className="vw-warn">{error.message}</p>}
  </div>;
}

/**
 * Every shot with its samples, the user's approval, the final stage and the working version. Selecting a working version is not an approval; approving one
 * sample per shot lets the Agent register that exact sample as the final, without another paid generation.
 */
export function ShotBoard({ view, busy, onSelect, onApprove, onApproveAll, approving = null, approveError = null }: {
  view: VideoWorkspaceView; busy: boolean; onSelect: (candidate: VideoCandidate) => void; onApprove?: ApproveHandler; onApproveAll?: ApproveAllHandler; approving?: string | null; approveError?: ApproveError;
}): JSX.Element {
  const shots = shotsOf(view), approvable = approvableShots(shots);
  const paged = usePagedItems(shots, view.project_id), drafts = useRef(new Map<string, ApprovalDraft>());
  if (!shots.length) return <p className="vw-muted">还没有镜头。Agent 准备样片后，镜头会出现在这里。</p>;
  return (
    <ApprovalDrafts.Provider value={drafts.current}><div className="vw-shots">
      {onApproveAll && approvable.length >= 2 && <ApproveAll items={approvable} approving={approving} error={approveError} onApproveAll={onApproveAll} />}
      {paged.items.map(shot => {
        const samples = samplesOf(shot), finals = finalsOf(shot);
        // A shot with one portrait candidate is one block: the video on the left, the shot's heading, status and plan beside it.
        const single = shot.candidates.length === 1 && Boolean(frameOf(shot.candidates[0]!)?.portrait);
        const head = <>
          <h4 id={`vw-shot-${shot.shot_id}`}>{shot.shot_title} <span className="vw-mono">{shot.shot_id}</span></h4>
          <p className="vw-stage-line">样片 {samples.length} 条 · {shot.approval ? '已认可 1 条' : '尚未认可'}{finals.length ? ` · 成片 ${finals.length} 条` : ''}</p>
          <FinalStatus shot={shot} workName={view.name} />
        </>;
        const lead = single ? <>{head}<PreparedPlan shot={shot} view={view} /></> : undefined;
        return <section key={shot.shot_id} className={single ? 'vw-shot is-single' : 'vw-shot'} aria-labelledby={`vw-shot-${shot.shot_id}`}>
          {!single && head}
          {shot.candidates.length >= 2 && <VideoCompare shot={shot} />}
          {shot.working_missing && <p role="alert" className="vw-warn">记录的工作版不在当前成功候选中，请重新选择。</p>}
          {!single && <PreparedPlan shot={shot} view={view} />}
          {shot.candidates.length === 0 ? <p className="vw-muted">这一镜头还没有成功候选。</p> : <>
            {samples.length > 0 && <CandidateGroup title="样片" hint="约 1MP（短边768），就是成片画质；认可其中一条后它直接定为成片" items={samples} shot={shot} revisionBusy={busy} approving={approving} approveError={approveError} onSelect={onSelect} onApprove={onApprove} lead={lead} />}
            {finals.length > 0 && <CandidateGroup title="成片" hint="认可的样片直接定为成片 · 不再重新生成，不额外付费" items={finals} shot={shot} revisionBusy={busy} approving={approving} approveError={approveError} onSelect={onSelect} onApprove={onApprove} lead={lead} />}
          </>}
        </section>;
      })}
      <Pagination {...paged} total={shots.length} label="视频镜头分页" />
      <p className="vw-note" role="note">工作版只标记这一镜头当前用哪一条，不代表认可；只有“认可这条样片”会让它直接定为成片（样片已是约 1MP，不再重新生成，不额外付费）。</p>
    </div></ApprovalDrafts.Provider>
  );
}
