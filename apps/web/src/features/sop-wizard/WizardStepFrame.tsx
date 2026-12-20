import React from "react";
import { Button, HumanOnly, PipelineJobs, Section } from "../../design-system/index.ts";
import { SITE_LABELS, footerModel, type WizardRunView, type WizardStepView } from "./sop-wizard-model.ts";
import { AgentWaitNote, WizardStepHead } from "./WizardStepHead.tsx";
import { WizardFooter, type WizardFooterProps } from "./WizardFooter.tsx";

/** 「本步任务」: the step's CI-style job rows (国际站 / 国内站 / 本机 per row), open ones first, handled ones collapsed. */
export function WizardJobs({ step }: { step: WizardStepView }): JSX.Element {
  return <Section level={3} title="本步任务" description="每个任务实际跑在哪个站点都会写明；结果未知的任务只对账，不会重新提交。" className="sw-jobs">
    <PipelineJobs aria-label={`${step.label}的任务`} jobs={step.jobs}
      renderMeta={job => { const site = step.jobSites[job.id]; return site ? <span className="ds-pipe-badge" data-site={site}>{SITE_LABELS[site]}</span> : null; }} />
  </Section>;
}

/** The side card of a read-only look: why nothing can be changed here and the one way to change it (a rollback with its impact listed first). */
export function RollbackInvite({ step, onRollback, disabled }: { step: WizardStepView; onRollback: () => void; disabled?: boolean }): JSX.Element {
  return <aside className="sw-rollback-invite" aria-label="要改这一步">
    <h3 className="sw-rollback-title">要改这一步？</h3>
    <p className="sw-rollback-text">现在是只读查看，什么都改不了。想改「{step.label}」，要先退回到这一步：</p>
    <ul className="sw-rollback-list">
      <li><strong>下游受影响的部分需要重做</strong>，其余保留不动</li>
      <li>所有旧版本都留在版本记录里，不删除，随时能对比、能还原</li>
      <li>退回前会先列出会作废什么、保留什么、要花多少币，你确认后才生效</li>
    </ul>
    <div className="sw-rollback-foot"><HumanOnly /><Button icon="rotateCcw" disabled={disabled} onClick={onRollback}>退回到这一步修改…</Button></div>
  </aside>;
}

export interface WizardStepFrameProps {
  run: WizardRunView;
  viewedIndex: number;
  lead: string;
  onOpenStep: (index: number) => void;
  onReturnLive: () => void;
  children?: React.ReactNode;
  /** False where the page has no button for the decision of this step in this phase. */
  pageDecision?: boolean;
  /** The step waits for a user ruling made elsewhere (a review dispute): the footer says 「等你裁决」 instead of a dead button. */
  adjudication?: boolean;
  /** The real decision buttons are in the body (the MV confirmation cards): the footer points at them instead of carrying a button of its own. */
  bodyDecision?: boolean;
  onDecision?: () => void;
  decisionBusy?: boolean;
  decisionLabel?: string;
  /** Extra blockers on top of the Runtime's (what the page itself still lacks, e.g. unfinished scoring). */
  extraBlockers?: Array<{ message: string }>;
  /** Replaces the Runtime's blockers (and the extra ones) where the page itself knows better what is missing (the checkpoint form). */
  blockers?: Array<{ message: string }>;
  secondary?: WizardFooterProps["secondary"];
  /** Opens the rollback dialog for the viewed step (offered only on a read-only look at a step the Runtime allows to roll back to). */
  onRollback?: () => void;
  /** Hide the job list (a step whose body already shows its jobs). */
  hideJobs?: boolean;
  /** Content shown beside the body on a read-only look, under the rollback card (version records). */
  aside?: React.ReactNode;
}

/** One step page: head, the Agent's wait note, the step's own body, its job rows and the footer. Both wizards use it, so every step reads and behaves the same. */
export function WizardStepFrame(props: WizardStepFrameProps): JSX.Element {
  const { run, viewedIndex, lead, onOpenStep, onReturnLive, children, pageDecision, adjudication, bodyDecision, onDecision, decisionBusy, decisionLabel, extraBlockers = [], secondary, onRollback, hideJobs, aside } = props;
  const step = run.steps[viewedIndex]!;
  const readOnly = viewedIndex < run.liveIndex;
  const blockers = props.blockers ?? [...step.blockers, ...extraBlockers];
  const footer = footerModel(run, viewedIndex, { blockers, decisionLabel, pageDecision, adjudication, bodyDecision });
  const canRollback = readOnly && !run.ended && Boolean(onRollback) && run.rollbackTargets.includes(step.id);
  return <section className="sw-step" aria-label={`第 ${step.index} 步：${step.label}`} data-step={step.id} data-state={step.state} data-readonly={readOnly ? "true" : "false"}>
    <WizardStepHead step={step} lead={lead} readOnly={readOnly} />
    {!readOnly && <AgentWaitNote step={step} />}
    <div className={canRollback || aside ? "sw-step-grid has-aside" : "sw-step-grid"}>
      <div className="sw-step-body">{children}</div>
      {(canRollback || aside) && <div className="sw-step-aside">{canRollback && <RollbackInvite step={step} onRollback={onRollback!} />}{aside}</div>}
    </div>
    {!hideJobs && step.jobs.length > 0 && <WizardJobs step={step} />}
    <WizardFooter model={footer} onOpenStep={onOpenStep} onReturnLive={onReturnLive} onDecision={onDecision} decisionBusy={decisionBusy} secondary={secondary} />
  </section>;
}
