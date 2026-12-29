import { Card, Alert, EmptyState, StatusChip } from "../../../design-system/index.ts";
import React from "react";
import { MV_OUTPUT_SIZE, mvDraftPlatformOf } from "@acp/contract/video";

import { materialDownloadUrl } from "../../../api.ts";
import { SubtitleStylePicker } from "../../video/SubtitleStylePicker.tsx";
import { defaultMvClient } from "../../mv/mv-client.ts";
import { ClipsCard, DraftsCard, MvConfirmCard, SampleCard } from "../../mv/MvDecisionCards.tsx";
import { DRAFT_PLATFORM_LABELS, formatSeconds, longestSubtitleFragment, mvConfirmBlocker, mvErrorText, proposalOfAspect } from "../../mv/mv-model.ts";
import { AvsCodeMotionSummary } from "./AvsCodeMotionSummary.tsx";
import { MvTimeline } from "./MvTimeline.tsx";
import { AgentCommand, LockedNote, MvMedia, type MvStepProps } from "./MvStepShared.tsx";
import { effectiveToggles } from "./mv-wizard-model.ts";
import "./mv-wizard.css";

const pending = (what: string, detail: string | undefined, command: string | null): JSX.Element =>
  <div className="mvw-body"><EmptyState title={what} hint={detail || "Agent 完成这一步后，会出现在这里。"} /><AgentCommand command={command} /></div>;

/**
 * The subtitle style picker of the sample and the final MV (the same one the song drawer's MV panel has; it stays disabled once the choice can no longer change the film).
 * Applying queues a local re-composition, so a read-only look at a finished step never renders it, and a refused request says why instead of stopping silently.
 */
function SubtitleBlock({ aspect, songId, onChanged, client, running }: Pick<MvStepProps, "aspect" | "songId" | "onChanged" | "client"> & { running: boolean }): JSX.Element | null {
  const sample = aspect.sample, storyboard = aspect.storyboard, mv = client ?? defaultMvClient;
  const [busy, setBusy] = React.useState(false), [problem, setProblem] = React.useState("");
  if (!sample) return null;
  const text = longestSubtitleFragment(storyboard?.shots ?? []);
  return <>{problem && <Alert tone="danger" role="alert">字幕风格没有选用：{problem}</Alert>}<SubtitleStylePicker value={aspect.subtitle_style_id} appearance={aspect.subtitle_appearance} aspect={aspect.aspect}
    poster={aspect.subtitle_preview_material_id ? materialDownloadUrl(aspect.subtitle_preview_material_id) : undefined} previewText={text}
    previewUrl={(id, appearance) => mv.subtitlePreviewUrl(id, appearance)} loadFonts={() => mv.subtitleFonts()} positionPreviewUrl={(id, appearance) => mv.subtitlePositionPreviewUrl(id, aspect.aspect, text, appearance)}
    animationPreviewUrl={(id, appearance) => mv.subtitlePositionPreviewUrl(id, aspect.aspect, text, appearance, 'mp4')}
    disabled={!sample.current || sample.confirmation?.decision === "reject" || aspect.proposal?.decision === "approve" || Boolean(aspect.subtitle_style_pending) || running}
    busy={busy} processing={Boolean(aspect.subtitle_style_pending)}
    onApply={(id, appearance) => {
      setBusy(true); setProblem("");
      void mv.applySubtitleStyle(songId, aspect.aspect, id, sample.sample_digest, appearance).then(() => onChanged()).catch(failure => setProblem(mvErrorText(failure))).finally(() => setBusy(false));
    }} /></>;
}

// ---- 6 确认样片 ---------------------------------------------------------------------------------------------------------------------------------
export function MvSamplesStep({ aspect, storyboard, songId, onChanged, client, readOnly }: MvStepProps): JSX.Element {
  const sample = aspect.sample, stage = aspect.stages.find(item => item.key === "sample_confirm"), mv = client ?? defaultMvClient;
  if (!sample) return pending("样片还没有登记", stage?.detail, aspect.resume_command);
  const decided = Boolean(sample.confirmation), look = Boolean(readOnly) || decided;
  const running = aspect.stages.some(item => item.state === "running");
  const isCodeMotion = sample.render_mode === "code_motion" || storyboard?.render_mode === "code_motion";
  return <div className="mvw-body">
    {isCodeMotion && <AvsCodeMotionSummary lipSyncMode={storyboard?.lip_sync_mode ?? aspect.lip_sync_mode} qa={sample.qa ?? storyboard?.qa_summary} />}
    {look ? <Card as="section" variant="block" className="ds-stack mvw-card" aria-label="样片">
      <header className="ds-inline is-between mvw-card-head"><h4 className="mvw-title">样片</h4><span className="mvw-hint">第 {sample.assembly} 次合成 · {formatSeconds(sample.duration_seconds)} · {sample.shots.length} 个镜头{isCodeMotion ? " · 0 金币离线渲染" : ""}</span></header>
      <MvMedia storyboard={storyboard} materialId={sample.mv_material_id} label="样片 MV" />
      {sample.qc_notes.length > 0 && <ul className="mv-notes" aria-label="技术检查">{sample.qc_notes.map(note => <li key={note}>{note}</li>)}</ul>}
      {sample.confirmation && <Alert tone={sample.confirmation.decision === "approve" ? "ok" : "warn"} title={sample.confirmation.decision === "approve" ? "你已确认这版样片" : "你已不认可这版样片"}>
        {sample.confirmation.decision === "approve" ? "认可的镜头直接定为成片镜头，不再重新生成、不额外付费。" : `点名的镜头：${sample.confirmation.rejected_shots.join("、")}；Agent 会返修后重新出样片。`}</Alert>}
    </Card> : <>
      <SampleCard songId={songId} aspect={aspect.aspect} sample={sample} storyboard={storyboard} client={mv} onDone={onChanged} processing={Boolean(aspect.subtitle_style_pending)} />
      <LockedNote>确认样片、不认可都只能由你本人在页面上点；认可的镜头直接定为成片镜头，不再重新生成、不另外付费。</LockedNote>
    </>}
    {!readOnly && <SubtitleBlock aspect={aspect} songId={songId} onChanged={onChanged} client={mv} running={running} />}
  </div>;
}

// ---- 7 成片审片 ---------------------------------------------------------------------------------------------------------------------------------
export function MvReviewStep({ aspect, storyboard, songId, onChanged, client, readOnly, versionId }: MvStepProps): JSX.Element {
  const mv = client ?? defaultMvClient, version = versionId ?? aspect.version_id, proposal = proposalOfAspect(aspect, version);
  const stage = aspect.stages.find(item => item.key === "final_generation") ?? aspect.stages.find(item => item.key === "mv_confirm");
  if (!proposal) return pending("成片还没有提议", stage?.detail, aspect.resume_command);
  const decided = aspect.proposal?.decision !== null && aspect.proposal?.decision !== undefined, look = Boolean(readOnly) || decided;
  const toggles = storyboard ? effectiveToggles(storyboard, null, {}) : {};
  const size = MV_OUTPUT_SIZE[aspect.aspect];
  const isCodeMotion = aspect.render_mode === "code_motion" || storyboard?.render_mode === "code_motion";
  return <div className="mvw-body">
    {isCodeMotion && <AvsCodeMotionSummary lipSyncMode={storyboard?.lip_sync_mode ?? aspect.lip_sync_mode} qa={aspect.sample?.qa ?? storyboard?.qa_summary} />}
    {look ? <Card as="section" variant="block" className="ds-stack mvw-card" aria-label="成片">
      <header className="ds-inline is-between mvw-card-head"><h4 className="mvw-title">成片</h4><span className="mvw-hint">{size.width}×{size.height} · 技术检查：{proposal.qc_verdict ?? "未给出"}</span></header>
      <MvMedia storyboard={storyboard} materialId={proposal.mv_material_id} label="成片 MV" />
      {proposal.qc_notes.length > 0 && <ul className="mv-notes" aria-label="技术检查说明">{proposal.qc_notes.map(note => <li key={note}>{note}</li>)}</ul>}
      {proposal.review_notes.length > 0 && <ul className="mv-notes" aria-label="模型审查说明">{proposal.review_notes.map(note => <li key={note}>{note}</li>)}</ul>}
      {aspect.proposal?.decision && <Alert tone={aspect.proposal.decision === "approve" ? "ok" : "warn"} title={aspect.proposal.decision === "approve" ? "你已确认这版 MV" : "你已不认可这版 MV"}>
        {aspect.proposal.decision === "approve" ? "接下来保存平台草稿，发布由你在平台点。" : "Agent 会按你点名的镜头返修并重新组装，之后再请你确认。"}</Alert>}
    </Card> : <>
      <MvConfirmCard songId={songId} versionId={version} aspect={aspect.aspect} storyboard={storyboard} sample={aspect.sample} proposal={proposal} client={mv} onDone={onChanged} processing={Boolean(aspect.subtitle_style_pending)} />
      <LockedNote>确认 MV、不认可都只能由你本人在页面上点。{mvConfirmBlocker(proposal, aspect.aspect, version) ?? "没有不满意的镜头就确认，有不满意的就点名要重做的镜头。"}</LockedNote>
    </>}
    {storyboard && <MvTimeline storyboard={storyboard} toggles={toggles} warnings={[]} readOnly compact />}
    {storyboard && <p className="mvw-hint">成片的音轨就是歌曲窗口里的原声，没有按镜头切片；上排是镜头切点，对口型的镜头在块上标着开关。</p>}
    {!readOnly && <SubtitleBlock aspect={aspect} songId={songId} onChanged={onChanged} client={mv} running={aspect.stages.some(item => item.state === "running")} />}
  </div>;
}

// ---- 8 交付 -----------------------------------------------------------------------------------------------------------------------------------------
export function MvDeliveryStep({ aspect, storyboard, songId, onChanged, client, readOnly, now }: MvStepProps): JSX.Element {
  const mv = client ?? defaultMvClient, proposal = aspect.proposal, clips = aspect.clip_set?.current ? aspect.clip_set : null, size = MV_OUTPUT_SIZE[aspect.aspect];
  const clipStage = aspect.stages.find(item => item.key === "clips_select"), askClips = !readOnly && clips !== null && clipStage?.state === "waiting_user" && !clips.selection;
  const platform = DRAFT_PLATFORM_LABELS[mvDraftPlatformOf(aspect.aspect)], saved = aspect.drafts.some(draft => ["draft_saved", "published"].includes(draft.state));
  if (!proposal?.decision && !aspect.drafts.length && !clips) return pending("还没到交付", aspect.stages.find(item => item.key === "platform_drafts")?.detail, aspect.resume_command);
  return <div className="mvw-body">
    <Card as="section" variant="block" className="ds-stack mvw-card" aria-label="交付文件">
      <header className="ds-inline is-between mvw-card-head"><h4 className="mvw-title">交付</h4>{saved ? <StatusChip tone="done">已存草稿</StatusChip> : <StatusChip tone="neutral">等存草稿</StatusChip>}</header>
      <dl className="ds-info-list mvw-kv">
        <dt>成片</dt><dd>{size.width}×{size.height} · {aspect.aspect === "9:16" ? "竖屏" : "横屏"}，整段音乐连续{proposal ? "" : "（还没有成片记录）"}</dd>
        <dt>草稿平台</dt><dd>{platform}（{aspect.aspect}）</dd>
        {aspect.clip_set?.selection && <><dt>短视频</dt><dd>已勾选 {aspect.clip_set.selection.selected.length} 条</dd></>}
      </dl>
      {proposal && <MvMedia storyboard={storyboard} materialId={proposal.mv_material_id} label="交付的成片" />}
      <p className="mvw-hint">平台草稿保存后，正式发布仍需由你在平台上确认。</p>
    </Card>
    {askClips && clips && <ClipsCard songId={songId} aspect={aspect.aspect} clipSet={clips} client={mv} onDone={onChanged} />}
    {askClips && <LockedNote>勾选短视频只能由你本人在页面上点。</LockedNote>}
    <DraftsCard aspect={aspect} clipSet={clips} now={now ?? Date.now()} />
  </div>;
}
