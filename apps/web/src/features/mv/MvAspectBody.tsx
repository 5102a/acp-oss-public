import { lazy, useEffect, useRef, useState } from "react";
import { LazySuspense } from "../../lazy-recovery.tsx";
import { ExecutionProgressTasks } from '../tasks/ExecutionProgress.tsx';
import { UiIcon } from "../../UiIcon.tsx";
import { Button, PipelineView, defaultPipelineStage } from "../../design-system/index.ts";
import { materialDownloadUrl } from "../../api.ts";
import type { PreviewItem } from "../../ImagePreview.tsx";
import { UsageLine } from "../workbench/UsageLine.tsx";
import type { MvClient } from "./mv-client.ts";
import { ClipsCard, DraftsCard, MvConfirmCard, SampleCard, StoryboardCard, useAction, OutcomeLine } from "./MvDecisionCards.tsx";
import {
  aspectLabel, decisionCardKey, relativeTime, resumeCommand, showsDrafts,
  proposalOfAspect, longestSubtitleFragment, type MvAspectView, type MvStageView,
} from "./mv-model.ts";
import { mvPipelineStages } from "./mv-pipeline-view.ts";
import { SubtitleStylePicker } from '../video/SubtitleStylePicker.tsx';
const MediaPreview = lazy(() => import("../../ImagePreview.tsx"));

/**
 * One aspect's actual jobs and original decision cards; MvPipelinePanel owns loading, and this view never submits a decision itself.
 */
export function MvAspectBody({ aspect, songId, versionId, now, client, copied, onCopy, onChanged }: {
  aspect: MvAspectView; songId: string; versionId: string | null; now: number; client: MvClient;
  copied: boolean; onCopy: (text: string) => void; onChanged: () => void;
}): JSX.Element {
  const stages = mvPipelineStages(aspect, now);
  const continuation = useAction(onChanged);
  const [selection, setSelection] = useState<string | null>(null);
  const [preview, setPreview] = useState<PreviewItem | null>(null);
  const initial = aspect.stages.find(stage => stage.state === "waiting_user")?.key ?? aspect.current_stage
    ?? stages.find(stage => stage.state === "blocked")?.id ?? aspect.stages.find(stage => stage.state === "running")?.key ?? defaultPipelineStage(stages);
  useEffect(() => setSelection(null), [aspect.aspect, initial]);
  const selected = stages.find(stage => stage.id === selection) ?? stages.find(stage => stage.id === initial);
  const original = aspect.stages.find(stage => stage.key === selected?.id);
  const subtitlePreviewText = longestSubtitleFragment(aspect.storyboard?.shots ?? []);
  const decisionContent = useRef<HTMLDivElement>(null);
  const showDecision = () => {
    decisionContent.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    decisionContent.current?.querySelector<HTMLElement>("button:not([disabled]), input:not([disabled]), video, audio")?.focus();
  };
  /** The card under a stage: the decision card while the stage waits for the user, the read-only draft list under the draft stage. */
  const renderCard = (stage: MvStageView): JSX.Element | null => {
    const key = `${aspect.aspect}:${stage.key}`, card = decisionCardKey(stage);
    if (card === "storyboard_confirm") return <StoryboardCard key={key} songId={songId} aspect={aspect.aspect} storyboard={aspect.storyboard} client={client} onDone={onChanged} />;
    if (card === "sample_confirm") return <SampleCard key={key} songId={songId} aspect={aspect.aspect} sample={aspect.sample} storyboard={aspect.storyboard} client={client} onDone={onChanged} processing={aspect.subtitle_style_pending} />;
    if (card === "mv_confirm") return <MvConfirmCard key={key} songId={songId} versionId={versionId} aspect={aspect.aspect} storyboard={aspect.storyboard} sample={aspect.sample}
      proposal={proposalOfAspect(aspect, versionId)} client={client} onDone={onChanged} processing={aspect.subtitle_style_pending} />;
    if (card === "clips_select") return <ClipsCard key={key} songId={songId} aspect={aspect.aspect} clipSet={aspect.clip_set} client={client} onDone={onChanged} />;
    if (showsDrafts(aspect, stage)) return <DraftsCard key={key} aspect={aspect} clipSet={aspect.clip_set} now={now} />;
    return null;
  };
  return <>
    <AspectSummary aspect={aspect} now={now} copied={copied} onCopy={onCopy} />
    {aspect.usage && <details><summary>用量与费用</summary><div className="mv-usage">
      <UsageLine prefix="镜头版本" used={aspect.usage.used} cap={aspect.usage.cap} inFlight={aspect.usage.in_flight} coinsTotal={aspect.usage.coins_total}
        estimate={aspect.usage.estimate ? { coins: aspect.usage.estimate.expected_coins, basis: aspect.usage.estimate.note, label: "整支 MV" } : null} />
      <ul className="mv-shot-usage" aria-label="各镜头用量">{aspect.usage.shots.map(shot => <li key={shot.shot_id}>
        <span>{shot.shot_id}</span><span>已用 {shot.used}/{shot.cap}{shot.in_flight > 0 ? ` · 在生成 ${shot.in_flight}` : ""}</span>
      </li>)}</ul>
    </div></details>}
    <PipelineView aria-label={`${aspectLabel(aspect.aspect)} 的 MV 步骤`} stages={stages} selectedStageId={selected?.id ?? null} onSelectStage={setSelection}
      nextStep={selected?.detail} renderAction={(job) => job.action?.kind === "user_button"
        ? <Button size="sm" onClick={showDecision}>{job.action.label}</Button>
        : job.action?.kind === 'resume' && job.owner === 'system' ? <Button size="sm" disabled={continuation.busy}
          onClick={() => continuation.run('继续处理失败', '系统将按原运行继续处理', () => client.continue(songId, aspect.aspect))}>{continuation.busy ? '正在继续…' : '继续处理'}</Button> : null}
      renderEvidence={evidence => <Button size="sm" variant="quiet" onClick={() => setPreview({ url: materialDownloadUrl(evidence.material_id), kind: "video", caption: evidence.label })}>{evidence.label}</Button>} />
    {aspect.storyboard?.mv_project_id&&['sample_generation','final_generation'].includes(selected?.id??'')&&<ExecutionProgressTasks key={aspect.storyboard.mv_project_id} projectId={aspect.storyboard.mv_project_id}/>}
    <OutcomeLine outcome={continuation.outcome} />
    {original && <div ref={decisionContent}>{renderCard(original)}</div>}
    {['sample_generation', 'sample_confirm', 'final_generation', 'mv_confirm'].includes(selected?.id ?? '') && <SubtitleStylePicker value={aspect.subtitle_style_id} appearance={aspect.subtitle_appearance} aspect={aspect.aspect}
      poster={aspect.subtitle_preview_material_id ? materialDownloadUrl(aspect.subtitle_preview_material_id) : undefined}
      previewText={subtitlePreviewText}
      previewUrl={(id, appearance) => client.subtitlePreviewUrl(id, appearance)} loadFonts={() => client.subtitleFonts()}
      positionPreviewUrl={(id, appearance) => client.subtitlePositionPreviewUrl(id, aspect.aspect, subtitlePreviewText, appearance)}
      animationPreviewUrl={(id, appearance) => client.subtitlePositionPreviewUrl(id, aspect.aspect, subtitlePreviewText, appearance, 'mp4')}
      disabled={!aspect.sample?.current || aspect.sample.confirmation?.decision === 'reject' || aspect.proposal?.decision === 'approve' || aspect.subtitle_style_pending || aspect.stages.some(stage => stage.state === 'running')}
      busy={continuation.busy} processing={aspect.subtitle_style_pending} onApply={(id, appearance) => { if (aspect.sample) void continuation.run('字幕选用失败', '字幕选择已保存，完成样片合成后，后续成片将沿用此字幕',
        () => client.applySubtitleStyle(songId, aspect.aspect, id, aspect.sample!.sample_digest, appearance)); }} />}
    {preview && <LazySuspense fallback={null}><MediaPreview items={[preview]} onClose={() => setPreview(null)} /></LazySuspense>}
  </>;
}

/** Singer, phase, last report and the hand-over line to paste to the agent. */
function AspectSummary({ aspect, now, copied, onCopy }: { aspect: MvAspectView; now: number; copied: boolean; onCopy: (text: string) => void }): JSX.Element {
  const resume = aspect.stages.some(stage => stage.owner === 'system' && stage.state === 'blocked') ? null : resumeCommand(aspect);
  return <div className="mv-summary">
    <p className="mv-meta">
      {aspect.singer ? <>歌手 {aspect.singer.name} · </> : null}
      最近进展 <time dateTime={aspect.updated_at ?? undefined} title={aspect.updated_at ?? ""}>{relativeTime(aspect.updated_at, now)}</time>
    </p>
    {resume && <details><summary>执行详情</summary><div className="mv-resume">
      <span>需要 Agent 接手时，把这行发给它：</span>
      <code className="mv-code" tabIndex={0}>{resume}</code>
      <Button size="sm" onClick={() => onCopy(resume)}><UiIcon name="copy" size={13} />{copied ? "已复制" : "复制继续口令"}</Button>
    </div></details>}
  </div>;
}
