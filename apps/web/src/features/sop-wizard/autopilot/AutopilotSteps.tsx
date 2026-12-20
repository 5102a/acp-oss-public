import { Inline, Button, PipelineJobs, StatusChip, Steps } from "../../../design-system/index.ts";
import React, { useEffect, useRef, useState } from "react";
import type { AutopilotProductionView } from "@acp/contract/autopilot";

import { AUTOPILOT_STEP_LABELS, autopilotStepBar } from "./autopilot-model.ts";
import { AutopilotCard } from "./AutopilotCards.tsx";
import { MvPreparationCard } from "./MvPreparationCard.tsx";
import { MvAssetsCard } from "./MvAssetsCard.tsx";
import { MvOutlineReadOnly } from "./MvOutlineEditor.tsx";
import { outlineContextOf } from "./mv-outline-editor-model.ts";
import type { AutopilotClient } from "./autopilot-client.ts";
import { MvWindowTimeline } from "../mv/MvWindowTimeline.tsx";
import { MV_STEP_BODIES } from "../mv/MvStepBodies.tsx";

export function AutopilotSteps({ view, client, onChanged, onNavigate }: { view: AutopilotProductionView; client: AutopilotClient; onChanged: () => void; onNavigate: (href: string) => void }): JSX.Element {
  const progress = autopilotStepBar(view).current;
  const [chosen, setChosen] = useState<{ progress: string; step: string } | null>(null);
  const bar = autopilotStepBar(view, chosen?.progress === progress ? chosen.step : null);
  const step = view.steps.find(item => item.id === bar.current)!;
  const Body = ["storyboard", "shots", "samples", "review", "delivery"].includes(step.id) ? MV_STEP_BODIES[step.id as keyof typeof MV_STEP_BODIES] : null;
  const navigation = useRef<HTMLElement>(null);
  useEffect(() => { navigation.current?.querySelector('[aria-current="step"]')?.scrollIntoView({ block: "nearest", inline: "nearest" }); }, [bar.current]);
  return <>
    <section ref={navigation} className="sw-bar ap-pipeline" aria-label="制作进度">
      <Steps aria-label={`${view.kind === "mv" ? "MV" : "漫剧与短剧"}的 ${view.steps.length} 个步骤`} {...bar}
        onSelect={step => setChosen({ progress, step })} />
      <p className="ds-hint ap-panel-line">点已完成的步骤可回看；MV 暂停等待确认时可修改指定内容，受影响的步骤需要重新确认。</p>
    </section>
    <section className="ap-step" aria-label={`${step.label}的任务`} data-state={step.state}>
      <Inline className="ap-panel-head" justify="between">
        <strong>{view.steps.indexOf(step) + 1}. {step.label}</strong>
        <StatusChip tone={step.state === "blocked" ? "fail" : step.state === "waiting_user" ? "decide" : "neutral"}>{AUTOPILOT_STEP_LABELS[step.state]}</StatusChip>
        {bar.live && <Button size="sm" variant="quiet" onClick={() => setChosen(null)}>回到当前步骤</Button>}
      </Inline>
      {view.mv_preparation && !bar.live && view.mv_preparation.scope !== null && !(view.mv_preparation.outline && !view.mv_preparation.confirmed) && !(Body && view.waiting?.kind === "human_gate") && <AutopilotCard view={view} client={client} onChanged={onChanged} onNavigate={onNavigate} />}
      {view.mv_preparation && step.id === "window" && view.mv_preparation.scope && <div>
        <p>已选择：{view.mv_preparation.scope === "full" ? "整首歌" : "推荐片段"}</p>
        {view.mv_preparation.window && <><p>音乐范围：{view.mv_preparation.window.start_sec}–{view.mv_preparation.window.end_sec} 秒</p>
          <MvWindowTimeline storyboard={{ window: view.mv_preparation.window, shots: [],
            ...(view.mv_preparation.vocal_envelope ? { vocal_segments: view.mv_preparation.vocal_envelope.filter(segment => segment.kind === "sung").map(({ start_frame, end_frame }) => ({ start_frame, end_frame })) } : {}),
            lyric_cues: view.mv_preparation.window.lyric_lines.filter(line => line.text.trim() && line.end_frame > line.start_frame).map(({ start_frame, end_frame, text }) => ({ start_frame, end_frame, text })) }} /></>}
      </div>}
      {view.mv_preparation?.confirmed && step.id === "script" && view.mv_preparation.outline && (view.mv_preparation.outline.structure
        ? <MvOutlineReadOnly structure={view.mv_preparation.outline.structure} ctx={outlineContextOf(view)} />
        : <div>
          <p>主题：{view.mv_preparation.outline.theme}</p><p>推进段落：</p><ol>{view.mv_preparation.outline.sections.map((item, index) => <li key={index}>{item}</li>)}</ol>
          <p>人物：{view.mv_preparation.outline.characters.join("、") || "无"}</p><p>场景：{view.mv_preparation.outline.scenes.join("、")}</p>
        </div>)}
      {view.mv_preparation && (step.id === "window" && !view.mv_preparation.scope || step.id === "script" && Boolean(view.mv_preparation.outline)) && <MvPreparationCard view={view} client={client} onChanged={onChanged} />}
      {view.mv_preparation && step.id === "cast" && <MvAssetsCard view={view} client={client} onChanged={onChanged} />}
      {view.mv_pipeline && view.refs.song_id && Body && <Body aspect={view.mv_pipeline} storyboard={view.mv_pipeline.storyboard} songId={view.refs.song_id} versionId={view.mv_preparation?.version_id} preparation={view.mv_preparation} onChanged={onChanged} readOnly={!["waiting_user", "delivered"].includes(view.state)}
        allowRework={!bar.live && view.state === "waiting_agent" && step.id === "shots" && step.state === "blocked"} />}
      {step.jobs.length > 0 ? <PipelineJobs jobs={step.jobs} aria-label={`${step.label}的任务明细`} /> : <p className="ds-hint">{step.state === "done" || step.state === "skipped" ? "这一步已处理，无执行任务记录。" : "这一步还没有任务。"}</p>}
    </section>
  </>;
}
