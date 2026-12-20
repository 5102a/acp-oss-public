import React, { useEffect, useMemo, useRef, useState } from "react";
import { DRAMA_WIZARD_STEPS, type DramaSopRevisePreview, type DramaSopWizardView, type DramaWizardStepId } from "@acp/contract/sop";
import { sdk } from "../../api.ts";
import { Alert, Button, Dialog, Field, HumanOnly, Loading, Select, Textarea, ToggleTag } from "../../design-system/index.ts";
import { reviewError } from "../planning/ProductionPlanReview.tsx";
import { defaultSopWizardClient, type SopWizardClient } from "./sop-wizard-client.ts";
import {
  REWORK_CONFLICT_TEXT, ROLLBACK_REASONS, defaultRollbackTarget, isConflict, rollbackDialogModel, rollbackPreviewRequest, reworkDecision, reworkKey, reworkProblem,
  type RollbackReasonId,
} from "./sop-wizard-model.ts";
import { RollbackImpact } from "./RollbackImpact.tsx";

const stepLabel = (id: string): string => DRAMA_WIZARD_STEPS.find(step => step.id === id)?.label ?? id;

export interface RollbackDialogProps {
  view: DramaSopWizardView;
  /** The step the rollback goes back to when the dialog opens. */
  initialStep: DramaWizardStepId;
  /** Opened from 不认可 in the review: the user also picks the step (the reasons suggest one). */
  fromReview?: boolean;
  onClose: () => void;
  /** The Runtime took the rollback: the page re-reads the view. */
  onDone: () => Promise<void> | void;
  /** Re-read the view (after a conflict). */
  onRefresh?: () => Promise<void> | void;
  client?: SopWizardClient;
}

/**
 * 「退回到「…」修改」: the reasons, the step, and the Runtime's own impact preview (read-only) of what is redone, kept, cancelled and re-approved, with the estimated
 * cost. Only the human-only button 「确认退回」 changes anything: it sends the existing decide (rework) bound to the revision the preview was computed on.
 */
export function RollbackDialog({ view, initialStep, fromReview = false, onClose, onDone, onRefresh, client = defaultSopWizardClient }: RollbackDialogProps): JSX.Element {
  const [step, setStep] = useState<DramaWizardStepId>(initialStep);
  const [reasons, setReasons] = useState<RollbackReasonId[]>([]);
  const [text, setText] = useState("");
  const [preview, setPreview] = useState<DramaSopRevisePreview | null>(null);
  const [previewError, setPreviewError] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [touched, setTouched] = useState(false);
  const key = useRef<{ signature: string; value: string }>({ signature: "", value: "" });
  const sequence = useRef(0);

  const loadPreview = async (target: DramaWizardStepId) => {
    const mine = ++sequence.current;
    setPreview(null); setPreviewError("");
    try {
      const next = await client.reviseImpact(view.project_id, view.run_id, rollbackPreviewRequest(target));
      if (mine === sequence.current) setPreview(next);
    } catch (failure) {
      if (mine === sequence.current) setPreviewError(reviewError(failure));
    }
  };
  useEffect(() => { void loadPreview(step); return () => { sequence.current++; }; }, [step, view.project_id, view.run_id]);

  const toggleReason = (id: RollbackReasonId) => {
    const next = reasons.includes(id) ? reasons.filter(item => item !== id) : [...reasons, id];
    setReasons(next);
    if (fromReview && !touched) { const suggested = defaultRollbackTarget(next, view.rollback_targets); if (suggested) setStep(suggested); }
  };
  const model = useMemo(() => preview ? rollbackDialogModel(preview, view.budget.ceiling_coins !== null && view.budget.spent_coins !== null ? Math.max(0, view.budget.ceiling_coins - view.budget.spent_coins) : null) : null, [preview, view.budget]);
  const problem = reworkProblem(reasons, text);
  const targets = view.rollback_targets.length ? view.rollback_targets : [initialStep];

  const confirm = async () => {
    if (!preview || problem || busy) return;
    setBusy(true); setError("");
    const signature = `${preview.revision}:${preview.target_stage}:${reasons.join(",")}:${text.trim()}`;
    if (key.current.signature !== signature) key.current = { signature, value: reworkKey() };
    try {
      await sdk.decideDramaSop(view.project_id, view.run_id, reworkDecision(preview, reasons, text, key.current.value));
      await onDone();
    } catch (failure) {
      if (isConflict(failure)) { setError(REWORK_CONFLICT_TEXT); await onRefresh?.(); await loadPreview(step); }
      else setError(reviewError(failure));
    } finally { setBusy(false); }
  };

  return <Dialog open size="large" onClose={onClose} className="sw-rollback-dialog" title={`退回到「${stepLabel(step)}」修改`}
    description={`本集会回到第 ${Math.max(1, DRAMA_WIZARD_STEPS.findIndex(item => item.id === step) + 1)} 步，只重做受影响的部分。下面是这次退回的全部影响，你确认后才真正退回。`}
    footer={<>
      <p className="sw-rollback-note ds-hint">旧版本都留在「版本记录」里，随时能找回。</p>
      <HumanOnly />
      <Button onClick={onClose}>取消</Button>
      <Button variant="danger" icon="rotateCcw" busy={busy} disabled={!preview || Boolean(problem) || busy} title={problem ?? undefined} onClick={() => void confirm()}>确认退回</Button>
    </>}>
    <div className="sw-rollback-form">
      <Field label="退回原因" hint={fromReview ? "来自「不认可」，会写进版本记录，也会交给 Agent 作为改稿依据" : "会写进版本记录，也会交给 Agent 作为改稿依据"}>
        <div className="sw-reasons" role="group" aria-label="退回原因（可多选）">
          {ROLLBACK_REASONS.map(reason => <ToggleTag key={reason.id} pressed={reasons.includes(reason.id)} onPressedChange={() => toggleReason(reason.id)}>{reason.label}</ToggleTag>)}
        </div>
      </Field>
      <Field label="说明" hint={problem ?? undefined}>
        <Textarea value={text} maxLength={4000} rows={2} placeholder="例如：段 4 的天台夜景太亮，想改成雨夜" onChange={event => setText(event.target.value)} />
      </Field>
      {fromReview && <Field label="退回到" hint="选了原因会默认推荐一步，也可以自己选">
        <Select value={step} onValueChange={value => { setTouched(true); setStep(value as DramaWizardStepId); }}>
          {targets.map(id => <option key={id} value={id}>{stepLabel(id)}</option>)}
        </Select>
      </Field>}
    </div>
    {!preview && !previewError && <Loading label="正在读取这次退回的影响…" />}
    {previewError && <Alert tone="danger">{previewError}</Alert>}
    {model && <RollbackImpact model={model} />}
    {error && <Alert tone="danger">{error}</Alert>}
  </Dialog>;
}
