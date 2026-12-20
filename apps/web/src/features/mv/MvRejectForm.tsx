import { ActionBar, Button, Checkbox, FormSection, Pagination, Textarea, usePagedItems } from "../../design-system/index.ts";

import { useState } from "react";
import { UiIcon } from "../../UiIcon.tsx";
import {
  MV_REJECT_REASONS, MV_REJECT_REASON_LABELS, NOTE_MAX, REJECT_EXPLANATION, emptyRejectForm, rejectProblems, toggle,
  type RejectFormState,
} from "./mv-model.ts";

export interface MvRejectShotOption { id: string; hint: string }

/**
 * The 「不认可」 form of the sample MV and of the final MV: name the shots (checkboxes), tick the reasons, optionally add a sentence. The submit button stays
 * disabled with the reason shown until the contract's rule is met (at least one shot, and a reason or a sentence).
 */
export function MvRejectForm({ idPrefix, shots, busy, submitLabel, onSubmit, onCancel }: {
  idPrefix: string; shots: readonly MvRejectShotOption[]; busy: boolean; submitLabel: string;
  onSubmit: (form: RejectFormState) => void; onCancel: () => void;
}): JSX.Element {
  const [form, setForm] = useState<RejectFormState>(emptyRejectForm);
  const paged = usePagedItems(shots, idPrefix);
  const knownShots = shots.map(shot => shot.id);
  const problems = shots.length ? rejectProblems(form, knownShots) : ["读不到镜头列表：刷新页面，或让 Agent 重新提交分镜"];
  return <form className="mv-reject" aria-label="不认可" onSubmit={event => { event.preventDefault(); if (!problems.length && !busy) onSubmit(form); }}>
    <p className="mv-hint">{REJECT_EXPLANATION}</p>
    <FormSection title="哪些镜头不满意（必选）" disabled={busy}>
      <div className="mv-check-grid">
        {paged.items.map(shot => <Checkbox key={shot.id} className={`mv-check ${form.shots.includes(shot.id) ? "is-on" : ""}`} disabled={busy} checked={form.shots.includes(shot.id)} onCheckedChange={() => setForm(current => ({ ...current, shots: toggle(current.shots, shot.id) }))} label={<><span className="mv-mono">{shot.id}</span>{shot.hint && <small>{shot.hint}</small>}</>} />)}
      </div>
      <Pagination {...paged} label="MV 返修镜头分页" />
    </FormSection>
    <FormSection title="原因（可多选）" disabled={busy}>
      <div className="mv-chip-row">
        {MV_REJECT_REASONS.map(reason => <Checkbox key={reason} className={`mv-reason ${form.reasons.includes(reason) ? "is-on" : ""}`} disabled={busy} checked={form.reasons.includes(reason)} onCheckedChange={() => setForm(current => ({ ...current, reasons: toggle(current.reasons, reason) }))} label={MV_REJECT_REASON_LABELS[reason]} />)}
      </div>
    </FormSection>
    <label className="mv-field-label" htmlFor={`${idPrefix}-note`}>补充一句话（可选；没勾原因时必填）</label>
    <Textarea id={`${idPrefix}-note`} className="mv-textarea" value={form.note} maxLength={NOTE_MAX} disabled={busy} placeholder="例如：第二个镜头的人物不像歌手"
      onChange={event => setForm(current => ({ ...current, note: event.target.value }))} />
    {problems.length > 0 && <p className="mv-hint is-warn" role="status">{problems.join("；")}</p>}
    <ActionBar className="mv-actions">
      <Button disabled={busy} onClick={onCancel}>取消</Button>
      <Button type="submit" variant="danger" disabled={busy || problems.length > 0}><UiIcon name="x" size={14} />{busy ? "正在提交…" : submitLabel}</Button>
    </ActionBar>
  </form>;
}
