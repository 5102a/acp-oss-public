/**
 * The MV run in the shape the shared wizard components read (WizardRunView): the eight steps of the MV wizard model with their CI job rows, the spend line, the elapsed
 * time, the title and the end state. Pure; MvRunPage.tsx calls it and tests/web-sop-wizard-gates.test.ts covers it. Every user-facing text is Chinese.
 */
import { MV_RUN_CLOSURE_LABELS, type MvAspectView, type MvStoryboardView } from "@acp/contract/video";
import { mvCoins, mvStepJobs, mvSubtitle, type MvWizardModel } from "./mv/mv-wizard-model.ts";
import type { WizardRunView, WizardStepView } from "./sop-wizard-model.ts";

/** The MV model words its waiting lines 「等 Agent：…」; the shared footer adds that prefix itself, so it is taken off here (nothing is said twice). */
export const stripWaitPrefix = (label: string): string => label.replace(/^等\s*(?:Agent|系统)(?:\s*接手)?\s*[：:]\s*/u, "").trim();

export interface MvRunInput {
  aspect: MvAspectView;
  storyboard: MvStoryboardView | null;
  model: MvWizardModel;
  /** The song's title (read once from the music library); the song id stands in until it is known. */
  title: string | null;
  songId: string;
  now?: number;
}

/** 「已结束（已被取代／已放弃）」: the wording of product-spec 3.11 for a run the user ended; nothing says 取消 or 停止. */
export const mvEndedText = (closure: NonNullable<MvAspectView["closure"]>): string => `已结束（${MV_RUN_CLOSURE_LABELS[closure.reason]}）`;

/** The aspect will not change by itself any more: the user ended it, or every stage is done (the page then reads it once and stops polling). */
export const mvAspectIsOver = (aspect: Pick<MvAspectView, "closure" | "stages">): boolean =>
  Boolean(aspect.closure) || (aspect.stages.length > 0 && aspect.stages.every(stage => stage.state === "done" || stage.state === "skipped"));

const timeMs =(iso: string | null | undefined): number | null => {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
};
/**
 * How long the run has been going: from the earliest time the view carries (the storyboard's, the stages' last updates) to now, or to the end record of an ended run.
 * The view has no separate start time, so the earliest stamp it has stands for it; with none at all the header says nothing (never a made-up number).
 */
export function mvElapsedMs(aspect: MvAspectView, storyboard: MvStoryboardView | null, now: number): number | null {
  const stamps = [timeMs(storyboard?.created_at), ...aspect.stages.map(stage => timeMs(stage.updated_at))].filter((value): value is number => value !== null);
  if (!stamps.length) return null;
  const end = aspect.closure ? timeMs(aspect.closure.created_at) ?? now : now;
  return Math.max(0, end - Math.min(...stamps));
}

export function mvWizardRun(input: MvRunInput): WizardRunView {
  const { aspect, storyboard, model } = input;
  const now = input.now ?? Date.now();
  const steps: WizardStepView[] = model.steps.map((step, index) => ({
    id: step.id, index: index + 1, label: step.label, owner: step.owner, humanGate: step.human_gate, state: step.state, summary: step.summary, attempt: null,
    blockers: step.blockers.map(message => ({ code: "blocker", message })),
    nextAction: { actor: step.next.actor, label: step.next.actor === "user" ? step.next.label : stripWaitPrefix(step.next.label), command: step.next.command },
    decisionLabel: step.next.actor === "user" ? step.next.label : null,
    jobs: mvStepJobs(aspect, step.id, now), jobSites: {}, decision: null, ...(step.state === "canceled" ? { stateLabel: "已结束" } : {}),
  }));
  const coins = mvCoins(aspect, storyboard);
  const closure = aspect.closure;
  return {
    kind: "mv", title: input.title?.trim() || input.songId, subtitle: mvSubtitle(aspect, storyboard), unit: "本次", steps,
    liveIndex: Math.max(0, model.steps.findIndex(step => step.id === model.current)),
    spentCoins: coins.spent, ceilingCoins: null, estimateCoins: coins.estimate, elapsedMs: mvElapsedMs(aspect, storyboard, now), rollbackTargets: [], historyCount: null,
    ended: closure ? mvEndedText(closure) : null,
  };
}

/** Steps whose decision buttons live inside the step body (the existing decision cards); the footer only points at them and never carries a decision button of its own. */
export const MV_BODY_DECISION_STEPS: readonly string[] = ["cast", "samples", "review", "delivery"];
