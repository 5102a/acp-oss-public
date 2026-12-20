import React from "react";
import { Groove } from "../../design-system/index.ts";
import type { PipelineStage } from "./music-pipeline-client.ts";
import { orderedStages, stageGrooveState, stageTooltip } from "./stage-model.ts";

export const StageBar = React.memo(function StageBar({ stages }: { stages: readonly PipelineStage[] }): JSX.Element {
  return <Groove className="mp-stage-bar" aria-label="流水线阶段" stages={orderedStages(stages).map(stage => ({ id: stage.id, label: stage.label, state: stageGrooveState(stage.state), description: stageTooltip(stage) }))} />;
});
