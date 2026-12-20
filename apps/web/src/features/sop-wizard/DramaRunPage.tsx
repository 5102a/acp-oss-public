import React, { useMemo, useState } from "react";
import type { DramaSopWizardView, DramaWizardStep, DramaWizardStepId } from "@acp/contract/sop";
import { Button, EmptyState, Alert, Loading } from "../../design-system/index.ts";
import { formatApiError } from "../../api.ts";
import { defaultSopWizardClient, type SopWizardClient } from "./sop-wizard-client.ts";
import { usePolledRead, WIZARD_POLL_MS } from "./use-polled-read.ts";
import { dramaStepLead, dramaWizardRun, isAdjudication, recordedVerdict, viewedIndexOf, withRecordedDecision, withStep, type WizardRunView } from "./sop-wizard-model.ts";
import { checkpointStage } from "./drama-bodies-model.ts";
import { FORM_FAILED_TEXT, FORM_LOADING_TEXT, looksLikeCode } from "./sop-wizard-copy.ts";
import { AdjudicationNote } from "./DramaGateNotes.tsx";
import { WizardRunHeader } from "./WizardRunHeader.tsx";
import { WizardStepFrame } from "./WizardStepFrame.tsx";
import { RollbackDialog } from "./RollbackDialog.tsx";
import { CheckpointGate, gateVerdict, type GateState } from "./DramaCheckpoint.tsx";
import { DramaBriefBody, DramaBreakdownBody, DramaScriptBody } from "./DramaDocBodies.tsx";
import { DramaCastBody, DramaDeliveryBody, DramaReviewBody, DramaShotsBody, DramaStoryboardBody, type DramaBodyProps } from "./DramaMediaBodies.tsx";

const BODIES: Record<DramaWizardStepId, (props: DramaBodyProps) => JSX.Element> = {
  brief: props => <DramaBriefBody step={props.step} />,
  script: props => <DramaScriptBody step={props.step} />,
  breakdown: props => <DramaBreakdownBody step={props.step} />,
  cast: DramaCastBody, storyboard: DramaStoryboardBody, shots: DramaShotsBody, review: DramaReviewBody, delivery: DramaDeliveryBody,
};

export interface DramaRunPageProps {
  projectId: string;
  runId: string;
  /** The step asked for in the link (`&step=`); it opens when it is open to the user, else the step the run is on. */
  requestedStep?: string | null;
  /** The viewed step changed (the page keeps the link refreshable). */
  onStepChange?: (stepId: string | null) => void;
  client?: SopWizardClient;
}

/** A completed or canceled run no longer changes: its page is read once and not polled any more. */
export const runIsOver = (view: DramaSopWizardView): boolean => ["completed", "canceled"].includes(view.run_status);

/** The Runtime's own sentence for why a step waits for a ruling (when it is a sentence and not an internal code). */
function adjudicationReason(blockers: ReadonlyArray<{ code: string; message: string }>): string | undefined {
  const message = blockers.find(item => item.code === "awaiting_user" || item.code === "awaiting_checkpoint")?.message;
  return message && !looksLikeCode(message) ? message.replace(/[。；;]+$/u, "") : undefined;
}

/** What the footer says about the checkpoint form while it is read or cannot be read (never the Runtime's internal code). */
const gateBlockers = (gate: GateState | null): Array<{ message: string }> | undefined =>
  gate?.status === "loading" ? [{ message: FORM_LOADING_TEXT }] : gate?.status === "error" ? [{ message: FORM_FAILED_TEXT }] : undefined;

/** The drama wizard of one run: 8 steps over the Runtime's wizard view, polled while the tab is visible. Agent work is only shown; the user's decisions are the page buttons. */
export function DramaRunPage({ projectId, runId, requestedStep = null, onStepChange, client = defaultSopWizardClient }: DramaRunPageProps): JSX.Element {
  const read = usePolledRead<DramaSopWizardView>(`drama:${projectId}:${runId}`, signal => client.dramaView(projectId, runId, signal), WIZARD_POLL_MS, runIsOver);
  const view = read.data;
  const run = useMemo(() => view ? dramaWizardRun(view) : null, [view]);
  const [chosen, setChosen] = useState<{ key: string; stepId: string } | null>(null);
  const [rollback, setRollback] = useState<{ step: DramaWizardStepId; fromReview: boolean } | null>(null);
  const runKey = `${projectId}:${runId}`;

  if (!view || !run) {
    if (read.loading) return <Loading block label="正在读取这次制作…" />;
    return <EmptyState title="读不到这次制作" hint={read.error ? formatApiError(read.error) : "请确认链接里的作品和制作编号。"} action={<Button onClick={() => void read.reload()}>重试</Button>} />;
  }
  const pick = chosen && chosen.key === runKey ? chosen.stepId : requestedStep;
  const viewedIndex = Math.min(viewedIndexOf(run, pick), run.liveIndex);
  const live = viewedIndex === run.liveIndex;
  const step = view.steps[viewedIndex] as DramaWizardStep;
  const viewed = run.steps[viewedIndex]!;
  const open = (index: number) => {
    const target = run.steps[index];
    if (!target) return;
    const stepId = index === run.liveIndex ? null : target.id;
    setChosen({ key: runKey, stepId: stepId ?? "" });
    onStepChange?.(stepId);
  };
  const returnLive = () => { setChosen({ key: runKey, stepId: "" }); onStepChange?.(null); };
  const reload = async () => { await read.reload(); };
  const Body = BODIES[step.id];
  const adjudication = live && !run.ended && isAdjudication(viewed);
  const gateStage = live && viewed.state === "waiting_user" && !run.ended && !adjudication ? checkpointStage(view, step.id) : null;
  const toReview = () => setRollback({ step: view.rollback_targets[view.rollback_targets.length - 1] ?? "shots", fromReview: true });

  const frame = (gate: GateState | null) => {
    const form = gate?.status === "ready" ? gate.form : null;
    // The decision is the Runtime's record first; the checkpoint's own state covers the moment before the view catches up.
    const verdict = (live ? recordedVerdict(viewed) ?? gateVerdict(gate) : null);
    const shown: WizardRunView = verdict && !recordedVerdict(viewed) ? withStep(run, viewedIndex, withRecordedDecision(viewed, verdict)) : run;
    const cast = step.id === "cast", review = step.id === "review", asksForm = cast || review, asking = asksForm && !verdict && !adjudication;
    return <WizardStepFrame run={shown} viewedIndex={viewedIndex} lead={dramaStepLead(step.id)} onOpenStep={open} onReturnLive={returnLive}
      pageDecision={asking} adjudication={adjudication} decisionLabel={cast ? "确认角色与场景" : review ? "通过，生成交付" : undefined}
      blockers={asking ? (form ? form.missing.map(message => ({ message })) : gateBlockers(gate)) : undefined}
      onDecision={form && asking ? () => void form.decide("approve") : undefined} decisionBusy={form?.busy}
      secondary={form && asking && review ? { label: "不认可", onClick: toReview, disabled: form.busy }
        : form && asking && cast ? { label: "退回检查", onClick: () => void form.decide("reject"), disabled: form.busy || !form.completeObservation } : null}
      onRollback={() => setRollback({ step: step.id, fromReview: false })}>
      {adjudication && !asksForm && <AdjudicationNote projectId={view.project_id} reason={adjudicationReason(viewed.blockers)} />}
      <Body view={view} step={step} live={live} gate={verdict ? null : gate} verdict={verdict} adjudication={adjudication} />
    </WizardStepFrame>;
  };
  return <div className="sw-page" data-kind="drama">
    <WizardRunHeader run={run as WizardRunView} viewedIndex={viewedIndex} onOpenStep={open} onReturnLive={returnLive} onRefresh={() => void read.reload()} />
    {read.error !== null && <Alert tone="warn" role="status">刷新没有成功，下面显示的是上一次读到的内容：{formatApiError(read.error)}</Alert>}
    {gateStage
      ? <CheckpointGate key={`${gateStage}:${view.run_id}`} projectId={view.project_id} runId={view.run_id} stage={gateStage} revision={view.revision} onChanged={reload}>{frame}</CheckpointGate>
      : frame(null)}
    {rollback && <RollbackDialog view={view} initialStep={rollback.step} fromReview={rollback.fromReview} onRefresh={reload}
      onClose={() => setRollback(null)} onDone={async () => { setRollback(null); returnLive(); await read.reload(); }} />}
  </div>;
}
