import { Card, Select, Inline, Alert, Button, Checkbox, EmptyState, HumanOnly, StatusChip, Textarea } from "../../../design-system/index.ts";

import React from "react";
import { MvPreflightSubtitles } from "./MvPreflightSubtitles.tsx";
import { MvPreflightForm } from "./MvPreflightForm.tsx";
import { AvsRenderMode, mvLipSyncCoverage } from "@acp/contract/video";

import { MV_TYPE_DEFAULTS, MV_TYPE_LABELS } from "@acp/contract/video";
import { ESTIMATE_MARK, estimateSummary } from "../../mv/mv-model.ts";
import { OutcomeLine } from "../../mv/MvDecisionCards.tsx";
import { MvTimeline } from "./MvTimeline.tsx";
import { MvShotTable } from "./MvShotTable.tsx";
import { MvShotAssets } from "./MvShotAssets.tsx";
import { MvStoryboardCheck } from "./MvStoryboardCheck.tsx";
import { AvsCodeMotionSummary } from "./AvsCodeMotionSummary.tsx";
import { AgentCommand, type MvStepProps } from "./MvStepShared.tsx";
import { useMvStoryboardController, type MvStoryboardController } from "./use-mv-storyboard-controller.ts";
import { lipSummary } from "./mv-timeline-model.ts";
import { OFFLINE_MODES, offlineMode, shotStrategy, effectiveToggles, mergedWarnings, passedChecks, shotKindMix, type MvShotWarning } from "./mv-wizard-model.ts";
import "./mv-wizard.css";

export interface MvStoryboardStepProps extends MvStepProps {
  /**
   * Added: the controller of the storyboard draft. The page makes one with useMvStoryboardController and passes it here and to its footer, so the 「还差：…」 line and this
   * body read the same blockers. Without it the step keeps its own.
   */
  controller?: MvStoryboardController;
}

const NEXT_NOTE = "确认分镜后，Agent 为全部镜头各出一版（画质与成片相同）；你在「确认样片」认可的镜头直接定为成片镜头，不另外付费。";

/** 「对口型与费用」: lip-sync count on the toggles in effect, the shot mix, the cost estimate (an estimate, never a quote) and the type's default make-up. */
function LipCostCard({ toggles, warnings, storyboard, type }: { toggles: Record<string, boolean>; warnings: readonly MvShotWarning[]; storyboard: NonNullable<MvStepProps["storyboard"]>; type: keyof typeof MV_TYPE_LABELS }): JSX.Element {
  const warnShots = new Set(warnings.map(item => item.shot_id));
  const lip = lipSummary(storyboard.shots, toggles, warnShots), estimate = estimateSummary(storyboard.estimate), mix = shotKindMix(storyboard.shots);
  return <Card as="section" variant="block" className="ds-stack mvw-card" aria-label="对口型与费用">
    <h4 className="mvw-title">对口型与费用</h4>
    {storyboard.preparation?.lip_sync_ratio !== undefined && <p>对口型时长占比：{(mvLipSyncCoverage(storyboard.shots).ratio * 100).toFixed(2)}% / 目标 {(storyboard.preparation.lip_sync_ratio * 100).toFixed(0)}%（按交付时长）</p>}
    <p className="mvw-lipcard-count">对口型 <b>{lip.on}</b> 镜 / 共 {lip.total} 镜</p>
    <ol className="mvw-dots" aria-label="每个镜头的对口型状态">{lip.dots.map(dot => <li key={dot.id} className={`mvw-dot ${dot.state === "on" ? "is-on" : dot.state === "warn" ? "is-warn" : ""}`}
      title={`镜头 ${dot.id}：${dot.state === "on" ? "对口型" : dot.state === "warn" ? "开了对口型但有提示" : "不对口型"}`}>{dot.id.replace(/^[A-Za-z]+/, "") || dot.id}</li>)}</ol>
    {lip.warned > 0 && <p className="mvw-hint is-warn">另有 {lip.warned} 镜已开对口型但有提示，处理前不算在内。</p>}
    <p className="mvw-hint">不对口型的镜，画面和人声不联动；整段音乐始终连续播放。</p>
    <div className="mvw-estimate" aria-label="费用估算">
      <p className="mvw-estimate-line">预计 <b>{estimate.totalExpected}</b><span className="mvw-estimate-mark">{ESTIMATE_MARK}，不是报价</span></p>
      <p className="mvw-hint">最多 {estimate.totalMax}。{estimate.basis}。确认分镜前不会提交镜头视频。</p>
      {estimate.stages.map(stage => <p key={stage.label} className="mvw-hint">{stage.label}：{stage.text}</p>)}
    </div>
    {mix.length > 0 && <ul className="mvw-mix" aria-label="镜头构成">{mix.map(item => <li key={item.key}><span className={`mvw-kind is-${item.key}`}>{item.label} {item.count}</span></li>)}</ul>}
    {!storyboard.preparation && <div className="mvw-defaults">
      <h5 className="mvw-sub-title">类型默认值</h5>
      <p className="mvw-hint">当前是{MV_TYPE_LABELS[type]}：{MV_TYPE_DEFAULTS[type]}。想换类型，告诉 Agent，它会按新类型的默认构成重排分镜；这一版留在版本记录里。</p>
    </div>}
  </Card>;
}

function StoryboardBody({ controller, ...props }: MvStepProps & { controller: MvStoryboardController }): JSX.Element {
  const { aspect, storyboard, readOnly } = props;
  if (!storyboard) return <div className="mvw-body"><EmptyState title="还没有分镜方案" hint={aspect.stages.find(stage => stage.key === "storyboard_confirm")?.detail || "等 Agent 提交分镜和费用估算，提交后会出现在这里。"} /></div>;
  const { model } = controller;
  const frozen = Boolean(readOnly) || Boolean(storyboard.confirmation && !storyboard.preparation);
  const toggleHandlers = frozen ? {} : { onToggle: controller.setLipSync };
  // A confirmed (or only-read) storyboard is the plan as it was: this tab's unsaved draft never changes what is shown, it is only offered to be dropped.
  const toggles = frozen ? effectiveToggles(storyboard, null, {}) : controller.toggles;
  const warnings = frozen ? mergedWarnings(storyboard, null, {}) : model.warnings;
  const notes = frozen ? {} : controller.notes;
  const mode = offlineMode(storyboard);
  const pending = new Map(controller.edits?.status === "pending" ? controller.edits.shots.map(edit => [edit.shot_id, edit]) : []);
  const choices = storyboard.shots.map(shot => frozen ? shotStrategy(shot) :
    controller.templateDrafts[shot.id]?.render_strategy ?? pending.get(shot.id)?.render_strategy ?? shotStrategy(shot));
  const selected = new Set(choices).size > 1 ? "hybrid_composite" : choices[0];
  const reason = model.confirm_blockers.join("；") || (controller.needsAck && !controller.ack ? "先勾选上面的提示：费用暂时无法估算" : null);
  const pendingCount = controller.edits?.shots.length ?? 0;
  return <div className="mvw-body">
    {mode && <>
      <AvsCodeMotionSummary mode={mode} lipSyncMode={storyboard.lip_sync_mode} qa={storyboard.qa_summary} />
      {!frozen && <Card as="section" variant="block" className="ds-stack mvw-card" aria-label="离线生成模式">
        <Inline>
          <b>生成模式</b>
          <Select aria-label="生成模式" value={selected} disabled={controller.busy}
            onValueChange={value => controller.setOfflineMode(AvsRenderMode.parse(value))}>
            {Object.entries(OFFLINE_MODES).filter(([key]) => key !== "hybrid_composite" || choices.length > 1)
              .map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </Select>
        </Inline>
        <p className="mvw-hint" role="status">当前方案为{OFFLINE_MODES[mode]}。已选 {choices.filter(choice => choice === "ai_video").length} 镜 AI 片段、{choices.filter(choice => choice === "code_motion").length} 镜代码模板。保存后等待重排，确认前不会生成。</p>
      </Card>}
    </>}
    {model.pending && <Alert tone="info" title="修改已保存，等待重排分镜">
      <p className="mvw-text">你保存了{pendingCount ? ` ${pendingCount} 镜的` : ""}修改{controller.edits?.note ? "和一段说明" : ""}。Agent 重排好之前不能确认分镜，重排后这里会出现新的一版分镜。</p>
      <AgentCommand command={aspect.resume_command} />
    </Alert>}
    {storyboard.confirmation && <Alert tone="ok" title="你已经确认过这份分镜">{storyboard.preparation && !readOnly ? "仍可修改指定镜头；新方案需要重新确认，已有版本会保留。" : "下面是确认时的样子，只读。"}</Alert>}
    {frozen && model.dirty && <Alert tone="warn" title="这个标签页里有一份没保存的修改">
      <p className="mvw-text">下面显示的是{storyboard.confirmation ? "已确认的分镜" : "这一步当时的分镜"}，没有用这份修改；它也不会被保存。</p>
      <Button variant="quiet" onClick={controller.discard}>放弃未保存的修改</Button>
    </Alert>}
    <MvTimeline storyboard={storyboard} toggles={toggles} warnings={warnings} readOnly={frozen} {...toggleHandlers} />
    <MvShotAssets {...props} readOnly={frozen} dirty={model.dirty} />
    <div className="mvw-grid">
      <MvStoryboardCheck warnings={warnings} passed={passedChecks(storyboard, warnings)} onTurnOff={controller.turnOff} readOnly={frozen} />
      {!mode && <LipCostCard toggles={toggles} warnings={warnings} storyboard={storyboard} type={model.type} />}
    </div>
    <MvShotTable strategies={Object.fromEntries(storyboard.shots.map((s, i) => [s.id, choices[i]!]))} storyboard={storyboard} toggles={toggles} warnings={warnings} readOnly={frozen} notes={notes} {...toggleHandlers} {...(frozen ? {} : { onNote: controller.setNote, templateDrafts: controller.templateDrafts, onTemplateEdit: controller.setTemplateEdit })} />
    {!frozen && <div className="mvw-note-area">
      <label className="mvw-sub-title" htmlFor="mvw-overall-note">给 Agent 的整体说明（可选）</label>
      <Textarea id="mvw-overall-note" value={controller.note} maxLength={2000} rows={2} placeholder="例如：整体再亮一点；副歌的镜头多用歌手近景" onChange={event => controller.setOverallNote(event.target.value)} />
    </div>}
    {!frozen && storyboard.preparation?.preflight_policy && <MvPreflightSubtitles key={`sub-${storyboard.plan_digest}`} storyboard={storyboard} onReady={ready => controller.setPreflightPreviewReady?.(ready)} />}
    {!frozen && storyboard.preparation?.preflight_policy && <MvPreflightForm key={storyboard.plan_digest} stage="frames" items={storyboard.shots.map(s => ({ id: s.id, label: `镜头${s.id}`, start: s.start_state, end: s.end_state }))} disabled={controller.busy || model.pending || model.dirty} onChange={review => controller.setPreflightReview?.(review)} />}
    {!frozen && storyboard.preparation?.preflight_policy && !controller.preflightReview && <p role="status">请先完成全部首帧与字幕前置验收，才能确认视频生成费用。</p>}
    {!frozen && <section className="mvw-decide" aria-label="保存修改与确认分镜">
      <p className="mvw-hint">{mode ? "确认后按当前分镜离线合成。需要调整来源时，请先保存修改。" : NEXT_NOTE}</p>
      {controller.needsAck && <Checkbox label={controller.ackText} checked={controller.ack} disabled={controller.busy} onCheckedChange={controller.setAck} />}
      <Inline className="mvw-decide-row" justify="between">
        {model.dirty && <Button variant="quiet" disabled={controller.busy} onClick={controller.discard}>放弃未保存的修改</Button>}
        <Button icon="send" disabled={controller.busy || !model.can_save} onClick={() => void controller.save()}>{controller.busy ? "正在提交…" : "保存修改，交给 Agent 重排"}</Button>
        <HumanOnly />
      </Inline>
      {model.dirty && model.save_blockers.length > 0 && <p className="mvw-hint is-warn" role="status">保存前还差：{model.save_blockers.join("；")}</p>}
      <Inline className="mvw-decide-row" justify="between">
        {reason && <span className="mvw-hint is-warn" role="status">还差：{reason}</span>}
        {!reason && <StatusChip tone="done">可以确认</StatusChip>}
        <Button variant="primary" icon="check" disabled={controller.busy || !controller.canConfirm} onClick={() => void controller.confirm()}>{controller.busy ? "正在提交…" : mode ? "确认离线分镜（0 金币）" : "确认分镜和预计费用"}</Button>
        <HumanOnly />
      </Inline>
      <OutcomeLine outcome={controller.outcome} />
    </section>}
  </div>;
}

function WithOwnController(props: MvStepProps): JSX.Element {
  const controller = useMvStoryboardController({ aspect: props.aspect, storyboard: props.storyboard, songId: props.songId, onChanged: props.onChanged, ...(props.client ? { client: props.client } : {}) });
  return <StoryboardBody {...props} controller={controller} />;
}

/**
 * Step 4 (分镜), mockup 13: the music timeline with the per-shot 对口型 switches, the storyboard check with its ways out, the lip-sync and cost card, the shot table, then
 * the two human-only buttons: 「保存修改，交给 Agent 重排」 (PUT storyboard-edits; the agent replans and the edits read applied) and the existing storyboard confirmation, which stays
 * disabled while warnings are open, edits are unsaved or saved edits wait for the agent.
 */
export function MvStoryboardStep(props: MvStoryboardStepProps): JSX.Element {
  return props.controller ? <StoryboardBody {...props} controller={props.controller} /> : <WithOwnController {...props} />;
}
