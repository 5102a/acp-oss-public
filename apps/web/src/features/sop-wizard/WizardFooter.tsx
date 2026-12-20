import React from "react";
import { ActionBar, Button, HumanOnly } from "../../design-system/index.ts";
import type { FooterModel } from "./sop-wizard-model.ts";

export interface WizardFooterProps {
  model: FooterModel;
  /** Opens another step for reading (0-based index). */
  onOpenStep: (index: number) => void;
  /** Back to the step the work is on (the primary of a read-only look). */
  onReturnLive?: () => void;
  /** The user's own decision of the step: called for a `decision` primary; for a `goto` primary it only takes the user to the card that holds the real button. */
  onDecision?: () => void;
  decisionBusy?: boolean;
  /** An extra secondary decision next to the primary (成片审片: 不认可). */
  secondary?: { label: string; onClick: () => void; disabled?: boolean; humanOnly?: boolean } | null;
}

/**
 * The bar at the foot of every step page: 「查看上一步：<名>」 (read-only browsing) on the left, the line of what is still missing or who is being waited for in the middle,
 * and the one primary action on the right. A user-owned decision carries the lock; an Agent step has no page button at all, only a disabled "next" so the user sees
 * where the flow goes; a finished step returns to the live one.
 */
export function WizardFooter({ model, onOpenStep, onReturnLive, onDecision, decisionBusy, secondary }: WizardFooterProps): JSX.Element {
  const { previous, viewNext, primary } = model;
  const decision = primary.kind === "decision";
  return <ActionBar className="sw-foot" aria-label="步骤操作"
    leading={previous ? <Button icon="chevronLeft" onClick={() => onOpenStep(previous.index)}>查看上一步：{previous.label}</Button> : <span className="sw-foot-none" aria-hidden="true" />}
    status={<p className="sw-foot-middle" role="status">{model.middle}</p>}>
      {viewNext && <Button onClick={() => onOpenStep(viewNext.index)}>查看下一步：{viewNext.label}</Button>}
      {((secondary && secondary.humanOnly !== false) || (decision && primary.humanOnly)) && <HumanOnly />}
      {secondary && <Button variant="danger" disabled={secondary.disabled} onClick={secondary.onClick}>{secondary.label}</Button>}
      {primary.kind === "return_live" && <Button variant="primary" onClick={() => onReturnLive?.()}>{primary.label}</Button>}
      {primary.kind === "goto" && <Button variant="primary" onClick={() => onDecision?.()}>{primary.label}</Button>}
      {decision && <>
        <Button variant="primary" busy={decisionBusy} disabled={primary.disabled || !onDecision} onClick={() => onDecision?.()}
          title={primary.disabled ? model.middle || undefined : undefined}>{primary.label}</Button>
      </>}
      {primary.kind === "wait" && <Button variant="primary" disabled title={model.middle || undefined}>{primary.label}</Button>}
  </ActionBar>;
}
