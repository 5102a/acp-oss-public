import { DRAMA_SOP_STAGES } from "@acp/contract/sop";
import type { DramaSopRun, DramaSopStage, DramaSopStageRecord, DramaWizardDecision, DramaWizardStepDef, SopWizardNextAction } from "@acp/contract/sop";

/**
 * What the page shows at a human gate (docs/product-spec.md 7.2, 11.5): a decision the user already made must be shown as recorded ("等 Agent 接手"), not asked for
 * again. The decision itself is the stored checkpoint approval record (drama_sop_checkpoint_jobs plus its receipt, written by the checkpoint-approve route); nothing
 * here recomputes a bundle, runs a validator or touches a model. A decision belongs to the CURRENT bundle when the receipt's bundle has the closure and parent seals
 * of the stage as the run holds it now; a decision on an older bundle (a rejection before a rework) is history and the new bundle is simply `pending`.
 */
export const CHECKPOINT_STAGES = ["A1", "E1"] as const;
export type CheckpointStage = (typeof CHECKPOINT_STAGES)[number];
export const DECIDED_LABEL = "已记录你的决定，等 Agent 接手";

/** One human decision as stored, with what ties it to a bundle. `parent_seals` is the JSON of the receipt bundle's parent seals, compared as text. */
export interface WizardDecisionRecord { stage: CheckpointStage; status: "approved" | "rejected"; decided_at: string; bundle_sha256: string; closure_sha256: string; parent_seals: string }
export type WizardDecisionRecords = Partial<Record<CheckpointStage, readonly WizardDecisionRecord[]>>;

export const isCheckpointStage = (stage: DramaSopStage): stage is CheckpointStage => (CHECKPOINT_STAGES as readonly string[]).includes(stage);
const stageRecord = (run: Pick<DramaSopRun, "stages">, stage: DramaSopStage): DramaSopStageRecord => run.stages[DRAMA_SOP_STAGES.indexOf(stage)]!;

/**
 * Why an A1/E1 stage waits for the user besides the checkpoint form: a review that could not judge, a review that asks for rework, an approval the plan requires, or
 * the user's own earlier ruling to redo (service.ts assess()). These are the texts the state machine writes into `reason`; anything else at A1/E1 (the
 * `SOP_CHECKPOINT_REQUIRED:<stage>:<status>` error, the best-available hold) is the checkpoint itself.
 */
const ADJUDICATION_REASONS = ["真实用户最终裁决要求重做", "独立批准要求未满足", "真实语义审核无法判断", "语义复审要求返工"];
const waitsForRuling = (record: DramaSopStageRecord): boolean => ADJUDICATION_REASONS.some(text => record.reason.includes(text));

/** The stage of a step that waits for a user (a stage that is `awaiting_human`), if any. */
const waitingStage = (run: Pick<DramaSopRun, "stages">, def: Pick<DramaWizardStepDef, "stages">): DramaSopStage | null =>
  def.stages.find(stage => stageRecord(run, stage).status === "awaiting_human") ?? null;
const gateStage = (def: Pick<DramaWizardStepDef, "stages">): CheckpointStage | null => def.stages.find(isCheckpointStage) ?? null;

/**
 * The decision state of one gate step (角色与场景, 成片审片): always present (`none` when nothing waits), `adjudication` when it waits for a ruling the page has no form
 * for, so the page can say so and point to the existing ruling panel instead of showing a form that cannot resolve it. Other steps carry no decision (null, as the
 * contract says); their wait for a ruling is the `awaiting_user` blocker with the user's next action.
 */
export function stepDecision(run: Pick<DramaSopRun, "stages" | "status">, def: Pick<DramaWizardStepDef, "stages">, records: WizardDecisionRecords): DramaWizardDecision | null {
  const gate = gateStage(def);
  if (gate === null) return null;
  const waiting = ["canceled", "completed"].includes(run.status) ? null : waitingStage(run, def);
  if (waiting === null) return { stage: gate, status: "none", decided_at: null, bundle_sha256: null };
  const record = stageRecord(run, waiting);
  if (!isCheckpointStage(waiting) || waitsForRuling(record)) return { stage: waiting, status: "adjudication", decided_at: null, bundle_sha256: null };
  const seals = JSON.stringify(record.parent_seals);
  const decided = record.closure_sha256 === null ? undefined : (records[waiting] ?? []).find(item => item.closure_sha256 === record.closure_sha256 && item.parent_seals === seals);
  return decided ? { stage: waiting, status: decided.status, decided_at: decided.decided_at, bundle_sha256: decided.bundle_sha256 } : { stage: waiting, status: "pending", decided_at: null, bundle_sha256: null };
}
/** True when the user decided the current bundle and the agent has not moved on: the step is the agent's to continue. */
export const isDecided = (decision: DramaWizardDecision | null): decision is DramaWizardDecision & { status: "approved" | "rejected" } =>
  decision !== null && (decision.status === "approved" || decision.status === "rejected");

/** What the agent does next after the user's decision: advance after an approval, rework the stage after a rejection (acp sop advance / revise; the page only copies it). */
export function decidedNextAction(run: Pick<DramaSopRun, "project_id" | "run_id">, decision: DramaWizardDecision): SopWizardNextAction {
  const ids = `${run.project_id} ${run.run_id}`;
  return { actor: "agent", label: DECIDED_LABEL, command: decision.status === "rejected" ? `acp sop revise ${ids} --input-file <request.json>` : `acp sop advance ${ids} --input-file <request.json>` };
}
