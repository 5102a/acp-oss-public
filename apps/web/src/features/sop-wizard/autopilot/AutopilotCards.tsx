import { CardFooter, Inline, Alert, Button, Card, HumanOnly, Table, Td, Th } from "../../../design-system/index.ts";

import React, { useState } from "react";
import type { AutopilotProductionView } from "@acp/contract/autopilot";
import type { AutopilotEstimate } from "@acp/contract/autopilot";

import { CommandDisclosure } from "../CommandDisclosure.tsx";
import { EndButton } from "./AutopilotControls.tsx";
import { AutopilotClient, ESTIMATE_CHANGED_CODE, REVISION_CONFLICT_CODE, defaultAutopilotClient } from "./autopilot-client.ts";
import { autopilotCommand, doneCardOf, estimateLine, estimateRows, waitingCardOf, type WaitingCard } from "./autopilot-model.ts";

/** The estimate as a small table (what is capped, what it may cost, where it is confirmed) with the sentence that says it is an estimate. */
export function EstimateTable({ estimate }: { estimate: AutopilotEstimate }): JSX.Element {
  const rows = estimateRows(estimate);
  return <div className="ap-estimate">
    <p className="ap-estimate-line" role="status">{estimateLine(estimate)}</p>
    <details className="ap-estimate-detail">
      <summary>费用估算明细</summary>
      <Table aria-label="费用估算明细" wrapperClassName="ap-estimate-table">
        <thead><tr><Th>项目</Th><Th numeric>上限</Th><Th numeric>币数</Th><Th>在哪确认</Th></tr></thead>
        <tbody>{rows.map(row => <tr key={row.id}><Td><strong>{row.label}</strong><br /><span className="ds-hint">{row.basis}</span></Td><Td numeric>{row.count}</Td><Td numeric>{row.coins}</Td><Td>{row.where}</Td></tr>)}</tbody>
      </Table>
    </details>
  </div>;
}

export interface ConfirmButtonProps {
  view: AutopilotProductionView;
  card: WaitingCard;
  client?: AutopilotClient;
  /** The production after a confirmation (or null when only a refresh is needed). */
  onChanged: (view: AutopilotProductionView | null) => void;
  /** The one-line failure the dialog shows next to its own button (a changed estimate asks to click again). */
  onNotice?: (notice: { tone: "warn" | "danger"; text: string } | null) => void;
  label?: string;
  size?: "sm" | "md" | "lg";
  /** A draft the dialog has just created: its revision was read from the create answer. */
  disabled?: boolean;
}

/** The user's own decision of a production: 确认费用并开工 / 加预算 / 再来一轮. Locked (「只供你本人」); a changed estimate or revision asks for a fresh look instead of failing. */
export function ConfirmButton({ view, card, client = defaultAutopilotClient, onChanged, onNotice, label, size, disabled }: ConfirmButtonProps): JSX.Element | null {
  const [busy, setBusy] = useState(false);
  const action = card.action, estimate = card.estimate;
  if (!estimate || (action.kind !== "confirm_start" && action.kind !== "raise" && action.kind !== "retry_round")) return null;
  const text = label ?? (action.kind === "confirm_start" ? "确认费用并开工" : action.kind === "raise" ? "加预算" : "再来一轮");
  const click = async () => {
    setBusy(true);
    onNotice?.(null);
    try {
      const result = action.kind === "confirm_start" ? await client.confirmStart(view.production_id, estimate.digest, view.revision)
        : action.kind === "raise" ? await client.confirmRaise(view.production_id, estimate.digest, view.revision, action.caps)
          : await client.confirmRetryRound(view.production_id, estimate.digest, view.revision, action.step);
      onChanged(result.production);
    } catch (failure) {
      const code = (failure as { code?: string }).code;
      if (code === ESTIMATE_CHANGED_CODE) { onNotice?.({ tone: "warn", text: "费用估算刚刚变了（例如费率更新），已刷新，请看过新的估算后再点一次。" }); onChanged(null); }
      else if (code === REVISION_CONFLICT_CODE) { onNotice?.({ tone: "warn", text: "这次制作刚刚有变化，已刷新，请再看一眼后再点。" }); onChanged(null); }
      else onNotice?.({ tone: "danger", text: failure instanceof Error && failure.message ? failure.message : "没有成功，请稍后再试。" });
    } finally { setBusy(false); }
  };
  return <span className="ap-confirm">
    <HumanOnly />
    <Button variant="primary" size={size} busy={busy} disabled={disabled} onClick={() => void click()}>{text}</Button>
  </span>;
}

export interface AutopilotCardProps {
  view: AutopilotProductionView;
  client?: AutopilotClient;
  onChanged: (view: AutopilotProductionView | null) => void;
  onNavigate: (href: string) => void;
}

/** What the production waits for: the user's decision (with its button), the agent's turn, a result being reconciled, or a problem of the environment. */
export function AutopilotCard({ view, client = defaultAutopilotClient, onChanged, onNavigate }: AutopilotCardProps): JSX.Element | null {
  const [notice, setNotice] = useState<{ tone: "warn" | "danger"; text: string } | null>(null);
  const card = waitingCardOf(view);
  if (!card) return null;
  const action = card.action;
  return <Card as="section" variant="block" tone={card.tone === "decide" ? "decide" : undefined} className="ap-card" data-waiting={card.waitingKind} aria-label={card.title}>
    <Inline className="ap-card-head">
      <strong className="ap-card-title">{card.title}</strong>
    </Inline>
    <p className="ap-card-body">{card.body}</p>
    {card.detail && <p className="ds-hint ap-card-detail">{card.detail}</p>}
    {card.estimate && card.waitingKind !== "confirm_start" && <p className="ds-hint">{estimateLine(card.estimate)}</p>}
    {card.waitingKind === "confirm_start" && card.estimate && <EstimateTable estimate={card.estimate} />}
    {notice && <Alert tone={notice.tone}>{notice.text}</Alert>}
    <CardFooter className="ap-card-actions">
      <ConfirmButton view={view} card={card} client={client} onChanged={onChanged} onNotice={setNotice} />
      {action.kind === "link" && <Button variant="primary" icon="chevronRight" onClick={() => onNavigate(action.href)}>{action.label}</Button>}
      {card.canEnd && <EndButton view={view} client={client} onChanged={() => onChanged(null)} label="结束这次制作" size="md" />}
    </CardFooter>
    {card.waitingKind === "agent" || card.waitingKind === "reconcile" || card.waitingKind === "environment"
      ? <CommandDisclosure always command={card.command ?? autopilotCommand(view.production_id)} lead="这一步需要能操作的 Agent：把命令交给它，页面不会替它执行。" /> : null}
  </Card>;
}

/** A finished drama: the delivery is done, with the way to the cut and the manifest on the run page (the delivery step). */
export function AutopilotDoneCard({ view, onNavigate }: { view: AutopilotProductionView; onNavigate: (href: string) => void }): JSX.Element | null {
  const card = doneCardOf(view);
  if (!card) return null;
  return <Card as="section" variant="block" className="ap-card" data-done="true" aria-label={card.title}>
    <Inline className="ap-card-head"><strong className="ap-card-title">{card.title}</strong></Inline>
    <p className="ap-card-body">{card.body}</p>
    <CardFooter className="ap-card-actions"><Button variant="primary" icon="chevronRight" onClick={() => onNavigate(card.href)}>{card.label}</Button></CardFooter>
  </Card>;
}
