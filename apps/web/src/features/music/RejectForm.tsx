import { ActionBar, Button, Field, Textarea, ToggleTag } from "../../design-system/index.ts";
import React from "react";

import type { PipelineRejectReason } from "./music-pipeline-client.ts";
import { REJECT_FORM_HINT, REJECT_REASONS, rejectReasonsError } from "./production-model.ts";

/** Longest "one sentence" the form takes (the contract allows more; a sentence is all the creative agent needs). */
export const REJECT_NOTE_MAX = 300;

export interface RejectFormProps {
  reasons: readonly PipelineRejectReason[];
  note: string;
  busy: boolean;
  onToggle: (reason: PipelineRejectReason) => void;
  onNote: (value: string) => void;
  onCancel: () => void;
  onSubmit: () => void;
}

/**
 * 不认可 (spec 1.9): pick at least one reason (感觉 / 节奏 / 旋律 / 歌词发音 / 其他), optionally add one sentence. Submitting is off until a reason is
 * chosen. It is a controlled form without hooks so the drawer owns the state and tests can drive it directly.
 */
export function RejectForm({ reasons, note, busy, onToggle, onNote, onCancel, onSubmit }: RejectFormProps): JSX.Element {
  const missing = rejectReasonsError(reasons);
  return (
    <div className="mp-reject-form" role="group" aria-label="不认可">
      <div className="ds-label" id="mp-reject-reasons-label">不认可的原因（至少选一个）</div>
      <div className="mp-reasons" role="group" aria-labelledby="mp-reject-reasons-label">
        {REJECT_REASONS.map(({ id, label }) => (
          <ToggleTag key={id} pressed={reasons.includes(id)} disabled={busy} onPressedChange={() => onToggle(id)}>{label}</ToggleTag>
        ))}
      </div>
      <Field label="补一句话（选填）" controlId="mp-reject-notes" hint={REJECT_FORM_HINT}>
        <Textarea
          value={note}
          maxLength={REJECT_NOTE_MAX}
          placeholder="一句话说说哪里不满意，创作 Agent 会据此修改"
          onChange={(event) => onNote(event.target.value)}
        />
      </Field>
      {missing && reasons.length === 0 && <p className="ds-error" role="note">{missing}</p>}
      <ActionBar className="mp-actions">
        <Button disabled={busy} onClick={onCancel}>取消</Button>
        <Button variant="danger" disabled={busy || missing !== null} onClick={onSubmit}>提交不认可</Button>
      </ActionBar>
    </div>
  );
}
