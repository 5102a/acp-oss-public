import React from "react";
import { Alert, Button, StatusChip } from "../../design-system/index.ts";
import { UiIcon } from "../../UiIcon.tsx";
import { STEP_STATE_LABELS, STEP_STATE_TONES, ownerCaption, readOnlyBanner, recordedVerdict, type WizardRunView, type WizardStepView } from "./sop-wizard-model.ts";
import { RECORDED_DECISION_LABEL, VERDICT_WORDS, userLabel } from "./sop-wizard-copy.ts";
import { CommandDisclosure } from "./CommandDisclosure.tsx";

/** The banner above the bar while a finished step is only being read, with the way back to the step the work is on. */
export function ReadOnlyBanner({ run, viewedIndex, onReturnLive }: { run: WizardRunView; viewedIndex: number; onReturnLive: () => void }): JSX.Element | null {
  const banner = readOnlyBanner(run, viewedIndex);
  if (!banner) return null;
  return <div className="sw-readonly" role="note">
    <UiIcon name="eye" size={18} />
    <span className="sw-readonly-text">{banner.text}</span>
    <Button size="sm" variant="ivory" icon="chevronRight" onClick={onReturnLive}>{banner.backLabel}</Button>
  </div>;
}

export interface WizardStepHeadProps {
  step: WizardStepView;
  lead: string;
  readOnly: boolean;
}

/** 「5. 故事板」, the one-line lead, who owns the step now and its state; a read-only look says so. */
export function WizardStepHead({ step, lead, readOnly }: WizardStepHeadProps): JSX.Element {
  return <header className="sw-step-head">
    <div className="ds-inline sw-step-title-row">
      <h2 className="sw-step-title"><span className="sw-step-number">{step.index}.</span> {step.label}</h2>
      <div className="sw-step-tags">
        {readOnly && <span className="sw-ro-tag"><UiIcon name="eye" size={13} />只读查看</span>}
        <span className="sw-owner">{ownerCaption(step)}</span>
        <StatusChip tone={STEP_STATE_TONES[step.state]}>{step.stateLabel ?? STEP_STATE_LABELS[step.state]}</StatusChip>
      </div>
    </div>
    <p className="sw-step-lead">{lead}</p>
  </header>;
}

/** The Agent's turn, shown in the user's words (the Runtime's label without its hand-over detail); the command to hand over stays collapsed (product-spec 7.2: the page never runs agent work). */
export function AgentWaitNote({ step }: { step: WizardStepView }): JSX.Element | null {
  const action = step.nextAction, verdict = recordedVerdict(step);
  if (action.actor === "user" || action.actor === "none") return null;
  if (step.state === "done" || step.state === "not_started" && !action.label) return null;
  const who = action.actor === "system" ? "系统" : "Agent";
  const title = verdict ? RECORDED_DECISION_LABEL : `等${who}：${userLabel(action.label) || "按流程继续"}`;
  const line = verdict ? `你已${VERDICT_WORDS[verdict]}这一版。接下来由 Agent 继续，页面不会替它执行。` : `这一步由${who}完成，页面不会替它执行。${action.command ? "" : "进行中的任务可以离开页面，回来接着看。"}`;
  return <Alert tone="info" title={title} className="sw-agent-note">
    <p className="sw-agent-line">{line}</p>
    <CommandDisclosure command={action.command} lead="需要 Agent 接手时，把这条发给它：" />
  </Alert>;
}
