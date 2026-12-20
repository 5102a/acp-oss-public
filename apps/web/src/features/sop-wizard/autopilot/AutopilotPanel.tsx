import { Inline, Alert, Card, PipelineJobs, StatusChip } from "../../../design-system/index.ts";
import React from "react";
import type { AutopilotProductionView } from "@acp/contract/autopilot";
import { formatApiError } from "../../../api.ts";

import { usePolledRead } from "../use-polled-read.ts";
import { AutopilotCard, AutopilotDoneCard } from "./AutopilotCards.tsx";
import { AutopilotControls } from "./AutopilotControls.tsx";
import { AutopilotSteps } from "./AutopilotSteps.tsx";
import { AutopilotClient, defaultAutopilotClient } from "./autopilot-client.ts";
import { AUTOPILOT_STATE_LABELS, AUTOPILOT_STATE_TONES, AUTOPILOT_STEP_LABELS, autopilotIsFinal, autopilotPollMs, panelSummary, runHrefOf, spendLine } from "./autopilot-model.ts";

const END_WORDS: Record<string, string> = { user_ended: "你结束了这次制作", source_gone: "歌曲或项目已经变化，这次制作无法继续", user_stopped: "你停止了这次制作", fatal: "平台出了无法恢复的问题" };

export interface AutopilotPanelProps {
  productionId: string;
  client?: AutopilotClient;
  onNavigate: (href: string) => void;
  /** Every read of the production, so the page around the panel can follow it (the early page moves on to the run page once the run exists). */
  onView?: (view: AutopilotProductionView) => void;
}

/** One step of the production: its state word and its jobs as CI rows. Open while something in it needs looking at. */
function StepRows({ step }: { step: AutopilotProductionView["steps"][number] }): JSX.Element {
  const attention = step.state === "running" || step.state === "blocked" || step.state === "waiting_user" || step.state === "waiting_agent";
  return <details className="ap-step" open={attention} data-state={step.state}>
    <summary><span className="ap-step-label">{step.label}</span><span className="ap-step-state">{AUTOPILOT_STEP_LABELS[step.state]}</span>{step.jobs.length > 0 && <span className="ds-hint"> · {step.jobs.length} 项</span>}</summary>
    {step.jobs.length > 0 ? <PipelineJobs jobs={step.jobs} aria-label={`${step.label}的任务`} /> : <p className="ds-hint">这一步还没有任务。</p>}
  </details>;
}

/**
 * Before the run exists, show the shared step bar and its selected jobs; afterwards the run page owns the bar and the execution records stay folded here.
 * Polling stops when the production is over.
 */
export function AutopilotPanel({ productionId, client = defaultAutopilotClient, onNavigate, onView }: AutopilotPanelProps): JSX.Element {
  const read = usePolledRead<AutopilotProductionView>(`ap:${productionId}`, async signal => { const view = await client.get(productionId, signal); onView?.(view); return view; }, autopilotPollMs("running"), view => autopilotIsFinal(view.state));
  const view = read.data;
  if (!view) {
    return <Card as="section" variant="block" className="ap-panel" aria-label="自动制作" aria-busy={read.loading}>
      {read.error !== null ? <Alert tone="danger">读不到这次自动制作：{formatApiError(read.error)}</Alert> : <p className="ds-hint" role="status">正在读取自动制作…</p>}
    </Card>;
  }
  return <Card as="section" variant="block" className="ap-panel" aria-label="自动制作" aria-busy={read.loading} data-state={view.state}>
    <Inline className="ap-panel-head" justify="between">
      <div className="ap-panel-title"><strong>自动制作</strong><StatusChip tone={AUTOPILOT_STATE_TONES[view.state]}>{AUTOPILOT_STATE_LABELS[view.state]}</StatusChip></div>
      <AutopilotControls view={view} client={client} onChanged={() => void read.reload()} />
    </Inline>
    <p className="ap-panel-line">{panelSummary(view)}</p>
    <p className="ds-hint ap-panel-line">{spendLine(view)}</p>
    {read.error !== null && <Alert tone="warn" role="status">刷新没有成功，下面是上一次读到的内容：{formatApiError(read.error)}</Alert>}
    {view.end && <Alert tone="info">已结束：{END_WORDS[view.end.reason] ?? view.end.reason}{view.end.user_words ? `（${view.end.user_words}）` : ""}</Alert>}
    {!view.mv_preparation && <AutopilotCard view={view} client={client} onChanged={() => void read.reload()} onNavigate={onNavigate} />}
    <AutopilotDoneCard view={view} onNavigate={onNavigate} />
    {runHrefOf(view)
      ? <details><summary>自动制作任务记录</summary><div className="ap-steps">{view.steps.map(step => <StepRows key={step.id} step={step} />)}</div></details>
      : <AutopilotSteps key={productionId} view={view} client={client} onChanged={() => void read.reload()} onNavigate={onNavigate} />}
  </Card>;
}
