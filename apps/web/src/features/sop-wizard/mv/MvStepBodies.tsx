/**
 * One body component per MV step (web-split.md): MvSongStep, MvWindowStep, MvCastStep, MvStoryboardStep, MvShotsStep, MvSamplesStep, MvReviewStep, MvDeliveryStep. Each takes
 * `{ aspect, storyboard, songId, onChanged }` (MvStepProps) plus optional extras; the step files stay small and this file only names them in one place.
 *
 * Which body shows which step: MV_STEP_BODIES maps a step id of mv-wizard-model.ts to its component, so the page renders `MV_STEP_BODIES[model.current]`-style without a switch.
 */
import type React from "react";
import type { MvWizardStepId } from "./mv-wizard-model.ts";
import { MvCastStep, MvSongStep, MvWindowStep } from "./MvEarlySteps.tsx";
import { MvShotsStep } from "./MvShotsStep.tsx";
import { MvStoryboardStep } from "./MvStoryboardStep.tsx";
import { MvDeliveryStep, MvReviewStep, MvSamplesStep } from "./MvFinalSteps.tsx";
import type { MvStepProps } from "./MvStepShared.tsx";

export { MvSongStep, MvWindowStep, MvCastStep, MvStoryboardStep, MvShotsStep, MvSamplesStep, MvReviewStep, MvDeliveryStep };
export type { MvStepProps };
export type { MvSongStepProps, MvCastStepProps } from "./MvEarlySteps.tsx";
export type { MvStoryboardStepProps } from "./MvStoryboardStep.tsx";

export const MV_STEP_BODIES: Record<MvWizardStepId, (props: MvStepProps) => JSX.Element> = {
  song: MvSongStep, window: MvWindowStep, cast: MvCastStep, storyboard: MvStoryboardStep as (props: MvStepProps) => JSX.Element, shots: MvShotsStep, samples: MvSamplesStep, review: MvReviewStep, delivery: MvDeliveryStep,
};
export type MvStepBody = React.ComponentType<MvStepProps>;
