import React from "react";
import type { DramaSopWizardView, DramaWizardEdit, DramaWizardMedia, DramaWizardStep } from "@acp/contract/sop";
import { materialDownloadUrl } from "../../api.ts";
import { Alert, Card, EmptyState } from "../../design-system/index.ts";
import { clockText, groupBySegment, segmentProgress, type SegmentGroup } from "./drama-bodies-model.ts";
import { castGroups, castPictures, deliveredEpisode, deliveryDoneText, editNoteLines, episodeMedia, mediaCaption, shotMedia, storyboardMedia } from "./drama-media-model.ts";
import { previewItemOf, WizardMaterial } from "./WizardMaterial.tsx";
import { GateFields, type GateState } from "./DramaCheckpoint.tsx";
import { AdjudicationNote, RecordedDecisionNote } from "./DramaGateNotes.tsx";
import { deliveryFileName, type DecisionVerdict } from "./sop-wizard-copy.ts";

export interface DramaBodyProps {
  view: DramaSopWizardView;
  step: DramaWizardStep;
  /** The viewed step is the one the run is on (a finished step is only read). */
  live: boolean;
  /** The checkpoint of a hard-gate step while it waits for the user (the page's one form); null elsewhere. */
  gate: GateState | null;
  /** The user's decision at this gate is recorded (approved / sent back): the body says so and shows no form. */
  verdict?: DecisionVerdict | null;
  /** The step waits for a user ruling that is not the checkpoint form: the body points at where it is made. */
  adjudication?: boolean;
}

const groupTitle = (group: SegmentGroup<DramaWizardMedia>): string => [group.label, group.title].filter(Boolean).join(" · ");

/** A set of artefacts of one segment: its label, time window and the tiles; pictures page through 看大图 together. */
function SegmentSet({ group }: { group: SegmentGroup<DramaWizardMedia> }): JSX.Element {
  const gallery = group.outputs.filter(item => item.kind === "image").map((item, index) => previewItemOf(item, `${groupTitle(group)} · ${mediaCaption(item, index)}`));
  return <Card as="section" variant="block" className={group.outputs.length > 1 ? "sw-segment is-wide" : "sw-segment"} aria-label={groupTitle(group)} data-segment={group.segmentId ?? "episode"}>
    <header className="ds-inline sw-segment-head">
      <h3 className="sw-segment-title">{groupTitle(group)}</h3>
      {group.startSec !== null && <span className="ds-hint">{clockText(group.startSec)}{group.durationSec !== null ? ` · ${group.durationSec} 秒` : ""}</span>}
    </header>
    <div className="sw-tiles">{group.outputs.map((item, index) => <WizardMaterial key={item.material_id} output={item} gallery={gallery} label={item.label.trim() || `${group.label}-${index + 1}`} compact />)}</div>
  </Card>;
}

function Progress({ done, total, unit }: { done: number; total: number; unit: string }): JSX.Element | null {
  if (total === 0) return null;
  return <p className="sw-progress" role="status" data-done={done} data-total={total}><strong>{done}/{total}</strong> {unit}已出</p>;
}

/** What the gate part of a body shows: the recorded decision, the ruling pointer, or the checkpoint form. */
function GatePart({ view, gate, verdict, adjudication, what }: Pick<DramaBodyProps, "view" | "gate" | "verdict" | "adjudication"> & { what: string }): JSX.Element | null {
  if (verdict) return <RecordedDecisionNote verdict={verdict} what={what} />;
  if (adjudication) return <AdjudicationNote projectId={view.project_id} />;
  return gate ? <GateFields gate={gate} /> : null;
}

/** 角色与场景: the Agent's character, scene, prop and voice assets (named, voices playable), then (while it waits for the user) the checkpoint fields; the buttons are the footer's. */
export function DramaCastBody(props: DramaBodyProps): JSX.Element {
  const { step, gate, verdict, adjudication } = props;
  const groups = castGroups(step), pictures = castPictures(groups).map((item, index) => previewItemOf(item, mediaCaption(item, index)));
  return <>
    {groups.length === 0 && !gate && !verdict && <EmptyState title="角色与场景还没有出" hint="Agent 按剧本为每个角色、每个场景出图并配音色；出齐后你逐项看、确认。" />}
    {groups.length === 0 && gate && !verdict && <Alert tone="warn" role="status">角色与场景的预览暂时没有读到；待审素材在下面的检查表里，也可以在那里直接查看。</Alert>}
    {groups.map(group => <Card key={group.id} as="section" variant="block" aria-label={group.title}>
      <h3 className="sw-segment-title">{group.title}</h3>
      {group.id === "voice"
        ? <div className="sw-audio-list">{group.items.map((item, index) => <WizardMaterial key={item.material_id} output={item} label={mediaCaption(item, index)} compact />)}</div>
        : <div className="sw-tiles">{group.items.map((item, index) => <WizardMaterial key={item.material_id} output={item} gallery={pictures} label={mediaCaption(item, index)} ratio="square" compact />)}</div>}
    </Card>)}
    <GatePart view={props.view} gate={gate} verdict={verdict} adjudication={adjudication} what="这一版角色与场景" />
    {!gate && !verdict && !adjudication && step.state === "done" && <Alert tone="ok">角色与场景已由你确认定稿。后面的故事板和视频都按这一版来做。</Alert>}
  </>;
}

/** 故事板: the storyboard picture of each segment, once. */
export function DramaStoryboardBody({ view, step }: DramaBodyProps): JSX.Element {
  const items = storyboardMedia(step);
  const groups = groupBySegment(items, view.segments);
  const progress = segmentProgress(items, view.segments);
  return <>
    <Progress {...progress} unit="段故事板" />
    {groups.length === 0 && <EmptyState title="故事板还没有出" hint="Agent 按分镜表为每一段出一张故事板，并导出每段的首帧。" />}
    <div className="sw-segments">{groups.map(group => <SegmentSet key={group.segmentId ?? "all"} group={group} />)}</div>
  </>;
}

/** 镜头视频: the video of each segment, with the progress line; the step's job rows sit under it (the frame lists them). */
export function DramaShotsBody({ view, step }: DramaBodyProps): JSX.Element {
  const items = shotMedia(step);
  const groups = groupBySegment(items, view.segments);
  const progress = segmentProgress(items, view.segments);
  return <>
    <Progress {...progress} unit="段视频" />
    {groups.length === 0 && <EmptyState title="镜头视频还没有出" hint="Agent 按故事板和角色定稿为每一段生成视频；每步最多 3 次，失败只对账、不重复提交。" />}
    <div className="sw-segments">{groups.map(group => <SegmentSet key={group.segmentId ?? "all"} group={group} />)}</div>
  </>;
}

/** 剪辑说明: how the episode was edited (transitions, fades, subtitles, sound), read-only; the Runtime's summary of the E1 contract. */
function EditNote({ edit }: { edit: DramaWizardEdit }): JSX.Element {
  return <Card as="section" variant="block" className="sw-edit-note" aria-label="剪辑说明">
    <h3 className="sw-segment-title">剪辑说明</h3>
    <dl className="sw-facts-list">{editNoteLines(edit).map(line => <div key={line.label}><dt>{line.label}</dt><dd>{line.text}</dd></div>)}</dl>
    <p className="ds-hint">剪辑由系统自动完成，不改时长、不换镜头。</p>
  </Card>;
}

/** 成片审片: the assembled episode beside the edit note and the checkpoint fields (hard gate). 不认可 is the footer's button and opens the rollback dialog. */
export function DramaReviewBody(props: DramaBodyProps): JSX.Element {
  const { step, gate, verdict, adjudication } = props;
  const videos = episodeMedia(step), showGate = Boolean(gate) && !verdict && !adjudication;
  return <>
    {videos.length === 0 && <EmptyState title="成片还没有拼好" hint="Agent 把每段视频剪成整集（转场、字幕、声音）并做自动检查；剪好后你从头看一遍。" />}
    <div className={showGate ? "sw-review-grid has-gate" : "sw-review-grid"}>
      {videos.length > 0 && <Card as="section" variant="block" className="sw-review-video" aria-label="整集成片">{videos.map((item, index) => <WizardMaterial key={item.material_id} output={item} label={videos.length > 1 ? `成片 ${index + 1}` : item.label.trim() || "整集成片"} />)}</Card>}
      <div className="sw-review-side">
        {step.edit && <EditNote edit={step.edit} />}
        <GatePart view={props.view} gate={gate} verdict={verdict} adjudication={adjudication} what="这一版成片" />
      </div>
    </div>
    {!gate && !verdict && !adjudication && step.state === "done" && <Alert tone="ok">整集已由你审片通过。</Alert>}
  </>;
}

/** 交付: the delivered cut and the manifest and files the system exported, by their names; platform drafts and the formal publish are the user's own, on the platform. */
export function DramaDeliveryBody({ view, step }: DramaBodyProps): JSX.Element {
  const files = step.outputs, cut = deliveredEpisode(view), done = deliveryDoneText(step);
  return <>
    {done && <Alert tone="ok" role="status">{done}</Alert>}
    {files.length === 0 && <EmptyState title="交付文件还没有生成" hint="整集通过后，系统会导出文件清单并做校验；平台草稿和正式发布由你在平台上操作。" />}
    {cut.length > 0 && <Card as="section" variant="block" className="sw-review-video" aria-label="交付的整集成片">{cut.map((item, index) => <WizardMaterial key={item.material_id} output={item} label={cut.length > 1 ? `整集成片 ${index + 1}` : "整集成片"} />)}</Card>}
    {files.length > 0 && <Card as="section" variant="block" aria-label="交付文件"><ul className="sw-files">{files.map((output, index) => <li key={`${output.slot}:${output.material_id}`} className="sw-file">
      <span className="sw-file-name">{deliveryFileName(output.slot, index)}</span>
      <a className="ds-btn is-quiet is-sm" href={materialDownloadUrl(output.material_id)} target="_blank" rel="noreferrer">打开 ↗</a>
    </li>)}</ul></Card>}
    <p className="ds-hint">平台草稿和正式发布由你在平台上操作，页面不替你提交。</p>
  </>;
}
