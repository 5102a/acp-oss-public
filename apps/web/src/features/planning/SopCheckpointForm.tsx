/**
 * The human checkpoint of a drama run (角色与场景 = A1, 成片审片 = E1): observe every material, score every dimension with the observed evidence, then approve or send
 * back. The state and the one human-only call live in `useCheckpointForm`, the inputs in `CheckpointFields`, so the old review panel (SopReviewPanel) and the
 * step-by-step wizard (features/sop-wizard) record exactly the same decision with the same scoring. The call is a page button only; agents and the CLI never make it.
 */
import React, { useRef, useState } from 'react';
import {
  SOP_CHECKPOINT_DIMENSIONS, SOP_CHECKPOINT_DIMENSION_CRITERIA, SopCheckpointApprovalRequest,
  type DramaSopArtifactRef, type DramaSopRun, type SopCheckpointScores, type SopCheckpointState,
} from '@acp/contract/sop';
import { sdk } from '../../api.ts';
import { ReviewMaterial, reviewError } from './ProductionPlanReview.tsx';
import { FormSection, Stack, Card, Checkbox, Field, Select, Textarea } from '../../design-system/index.ts';

export const scoreLabels: Record<string, string> = { identity_and_state: '身份与状态', asset_integrity: '资产完整性', visual_style: '视觉风格', production_usability: '后续制作可用性', narrative_and_pacing: '叙事与节奏', identity_and_continuity: '人物与连续性', dialogue_voice_and_lipsync: '对白、声线与口型', audiovisual_quality: '音画质量', delivery_usability: '交付可用性' };
export type SopScoreDraft = { score: '' | 'unknown' | '1' | '2' | '3'; evidence: string; residual: string };
const emptyScore: SopScoreDraft = { score: '', evidence: '', residual: '' };
export const sopRefKey = (ref: DramaSopArtifactRef) => `${ref.material_id}:${ref.revision}:${ref.sha256}`;

export function checkpointInput(run: DramaSopRun, checkpoint: SopCheckpointState, decision: 'approve' | 'reject', notes: string,
  observed: string[], scores: Record<string, SopScoreDraft>, acceptSoft: boolean, commandKey: string): SopCheckpointApprovalRequest {
  if (checkpoint.project_id !== run.project_id || checkpoint.run_id !== run.run_id || checkpoint.mode !== 'production') throw new Error('当前检查点不属于这个作品的人工作业，不能提交。');
  if (!notes.trim()) throw new Error('请填写实际观察说明。');
  if (!checkpoint.required_refs.length || checkpoint.required_refs.some(ref => !observed.includes(sopRefKey(ref)))) throw new Error('请先查看并勾选全部待审素材。');
  const base = { expected_revision: run.revision, idempotency_key: commandKey, stage: checkpoint.stage, bundle_sha256: checkpoint.bundle_sha256,
    observed_refs: checkpoint.required_refs, observation_notes: notes.trim(), accept_soft_residuals: acceptSoft };
  if (decision === 'reject') return SopCheckpointApprovalRequest.parse({ ...base, decision });
  const dimensions: SopCheckpointScores['dimensions'] = SOP_CHECKPOINT_DIMENSIONS[checkpoint.stage].map(id => {
    const draft = scores[id] ?? emptyScore;
    if (!['2', '3'].includes(draft.score) || !draft.evidence.trim()) throw new Error('通过前，每项都要填写实际观察依据，并选择“满足”或“有轻微遗留”。');
    if (draft.score === '2' && (!draft.residual.trim() || !acceptSoft)) throw new Error('有轻微遗留时，请说明遗留问题并明确勾选接受。');
    return { dimension_id: id, score: draft.score === '2' ? 2 : 3, evidence: draft.evidence.trim(), observed_refs: checkpoint.required_refs,
      soft_residual: draft.score === '2', residual: draft.score === '2' ? draft.residual.trim() : '' };
  });
  return SopCheckpointApprovalRequest.parse({ ...base, decision, scores: { schema: 'sop-checkpoint-scores-v1', rubric_version: 'sop-checkpoint-observer-rubric-v1',
    project_id: run.project_id, run_id: run.run_id, stage: checkpoint.stage, bundle_sha256: checkpoint.bundle_sha256, dimensions } });
}

export function ObservedMaterial({ artifact, label, observed, onObserved, disabled }: { artifact: DramaSopArtifactRef; label: string; observed: string[]; onObserved: (value: string[]) => void; disabled: boolean }): JSX.Element {
  const key = sopRefKey(artifact);
  return <div className="sop-review-evidence"><ReviewMaterial asset={{ material_id: artifact.material_id, sha256: artifact.sha256, role: label }} />
    <Checkbox label="我已实际查看这份素材" disabled={disabled} checked={observed.includes(key)} onCheckedChange={checked => onObserved(checked ? [...observed, key] : observed.filter(value => value !== key))} />
  </div>;
}

export interface CheckpointForm {
  observed: string[]; setObserved: (value: string[]) => void;
  notes: string; setNotes: (value: string) => void;
  scores: Record<string, SopScoreDraft>; setScores: React.Dispatch<React.SetStateAction<Record<string, SopScoreDraft>>>;
  acceptSoft: boolean; setAcceptSoft: (value: boolean) => void;
  busy: boolean; error: string;
  /** The Runtime takes a page decision on this checkpoint now. */
  canDecide: boolean;
  completeObservation: boolean; completeScores: boolean;
  /** What is still missing for 通过, in plain words (empty when the form is complete). */
  missing: string[];
  decide: (decision: 'approve' | 'reject') => Promise<void>;
}

/** One command key per (bundle, decision, form content): a retry of the same decision reuses it (the Runtime then replays the receipt), a changed form gets a new one. */
export function stableCommandKey(slot: { current: { signature: string; value: string } | null }, signature: string): string {
  if (slot.current?.signature !== signature) slot.current = { signature, value: `page-checkpoint-${crypto.randomUUID()}` };
  return slot.current.value;
}

/**
 * The form state of one checkpoint and its single human-only call (`sdk.approveDramaSopCheckpoint`); `onChanged` runs after the Runtime took the decision, `onFailed`
 * after a request that failed (the page re-reads the checkpoint: the first try may have gone through and only the answer got lost). The form keeps what was typed.
 */
export function useCheckpointForm(run: DramaSopRun, checkpoint: SopCheckpointState, onChanged: () => Promise<void>, onFailed?: () => Promise<void>): CheckpointForm {
  const [observed, setObserved] = useState<string[]>([]), [notes, setNotes] = useState(''), [scores, setScores] = useState<Record<string, SopScoreDraft>>({});
  const [acceptSoft, setAcceptSoft] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const commandKey = useRef<{ signature: string; value: string } | null>(null);
  // A decided version (approved or sent back) takes no second decision: the Agent acts, or a new version comes.
  const canDecide = checkpoint.mode === 'production' && !['approved', 'rejected'].includes(checkpoint.status) && !['completed', 'canceled'].includes(run.status);
  const dimensions = SOP_CHECKPOINT_DIMENSIONS[checkpoint.stage];
  const everyObserved = checkpoint.required_refs.length > 0 && checkpoint.required_refs.every(ref => observed.includes(sopRefKey(ref)));
  const completeObservation = everyObserved && Boolean(notes.trim());
  const completeScores = dimensions.every(id => { const draft = scores[id]; return draft && ['2', '3'].includes(draft.score) && draft.evidence.trim() && (draft.score !== '2' || draft.residual.trim() && acceptSoft); });
  const missing = [
    ...(everyObserved ? [] : ['勾选已查看全部待审素材']),
    ...(notes.trim() ? [] : ['写一句总体观察说明']),
    ...(completeScores ? [] : ['每一项都选结果并写观察依据']),
  ];
  const decide = async (decision: 'approve' | 'reject') => {
    if (busy) return;
    setError('');
    let input: SopCheckpointApprovalRequest;
    try {
      const probe = checkpointInput(run, checkpoint, decision, notes, observed, scores, acceptSoft, 'page-checkpoint-probe');
      input = { ...probe, idempotency_key: stableCommandKey(commandKey, JSON.stringify(probe)) };
    } catch (failure) { setError(reviewError(failure)); return; }
    setBusy(true);
    try { await sdk.approveDramaSopCheckpoint(run.project_id, run.run_id, input); await onChanged(); }
    catch (failure) {
      setError(reviewError(failure));
      try { await onFailed?.(); } catch { /* the error above stays; the next poll reads again */ }
    }
    finally { setBusy(false); }
  };
  return { observed, setObserved, notes, setNotes, scores, setScores, acceptSoft, setAcceptSoft, busy, error, canDecide, completeObservation, completeScores, missing, decide };
}

/** The materials to observe, the scoring card per dimension, the consent line for soft residuals and the overall note. The buttons are the caller's. */
export function CheckpointFields({ checkpoint, form }: { checkpoint: SopCheckpointState; form: CheckpointForm }): JSX.Element {
  const { observed, setObserved, notes, setNotes, scores, setScores, acceptSoft, setAcceptSoft, busy, canDecide } = form;
  const dimensions = SOP_CHECKPOINT_DIMENSIONS[checkpoint.stage];
  return <>
    <div className="plan-review-materials">{checkpoint.required_refs.map((ref, index) => <ObservedMaterial key={sopRefKey(ref)} artifact={ref} label={`待审素材 ${index + 1}`} observed={observed} onObserved={setObserved} disabled={busy || !canDecide} />)}</div>
    {canDecide && <Stack ><p>逐项记录你的实际观察；分数不会自动填写。每项评价以你上面勾选查看的全部素材为依据。</p>
      {dimensions.map(id => { const value = scores[id] ?? emptyScore, update = (patch: Partial<SopScoreDraft>) => setScores(current => ({ ...current, [id]: { ...(current[id] ?? emptyScore), ...patch } }));
        return <FormSection key={id} className="sop-score" disabled={busy} title={scoreLabels[id]}><p className="ds-hint">{SOP_CHECKPOINT_DIMENSION_CRITERIA[id]}</p>
          <Field label="观察结果"><Select value={value.score} onValueChange={score => update({ score: score as SopScoreDraft['score'] })}><option value="">请选择</option><option value="3">3 · 满足</option><option value="2">2 · 有轻微遗留</option><option value="1">1 · 不满足</option><option value="unknown">无法判断</option></Select></Field>
          <Field label="实际观察依据"><Textarea maxLength={8000} value={value.evidence} onChange={event => update({ evidence: event.target.value })} /></Field>
          {value.score === '2' && <Field label="具体遗留问题"><Textarea maxLength={8000} value={value.residual} onChange={event => update({ residual: event.target.value })} /></Field>}
        </FormSection>;
      })}
      <Checkbox className="sop-soft-consent" label="我明确接受上面记录的轻微遗留问题（不豁免技术或严重问题）" checked={acceptSoft} disabled={busy} onCheckedChange={setAcceptSoft} />
      <Field className="plan-review-reason" label="总体观察说明 / 退回原因"><Textarea maxLength={16000} disabled={busy} value={notes} onChange={event => setNotes(event.target.value)} /></Field>
    </Stack>}
    {!canDecide && <p>{checkpoint.status === 'approved' ? '该版本已批准。' : checkpoint.status === 'rejected' ? '该版本已退回，等 Agent 返工、出新版本后再检查。' : '当前不接受页面人工决定，请让 Agent 核对运行状态与审批模式。'}</p>}
  </>;
}
