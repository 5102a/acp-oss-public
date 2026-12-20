import type { GraphNode } from "@acp/contract";
import type { AtomicComfyGraph } from "@acp/adapter-comfyui";
import type { RunningHubClient } from '@acp/adapter-runninghub';
import type { RuntimeService } from "../../../store.ts";
import type { WorkflowDetail } from "../../../workflows/workflow-service.ts";
import type { PortMaterial } from "../../../execution/node-execution.ts";
import { VideoStageRuntimeService, assertVideoGenerationStageIntent } from "./video-stage-runtime-service.ts";
import { SqliteAutopilotStore } from "../../autopilot/store.ts";
import { authorizeWorkbenchVideo } from '../workbench/video-binding.ts';

export type VideoStageSubmissionHook = (submission: {
  project_id: string; run_id: string; node: GraphNode; workflow: WorkflowDetail;
  effective_graph: AtomicComfyGraph; inputs: Record<string, PortMaterial>;
  staged: Record<string, { sha256: string; input_file: string }>;
  runninghub_client?: RunningHubClient;
}) => Record<string, unknown> | undefined | Promise<Record<string, unknown> | undefined>;

/** Runtime-owned dependencies and original SongVersion IDs, never caller approval facts.
 * H3 singing is covered here. Other generation families still need their own
 * effective-graph projection; they cannot use this hook to claim acceptance. */
export function createVideoStageSubmissionHook(runtime: RuntimeService): VideoStageSubmissionHook {
  const service = new VideoStageRuntimeService(runtime.getStore().db, runtime, new SqliteAutopilotStore(runtime.getStore()));
  return submission => {
    const intent = assertVideoGenerationStageIntent(submission.node, submission.workflow, submission.effective_graph);
    if (submission.node.params.workbench_video_binding !== undefined || submission.workflow.doc.execution_family === 'workbench-depth-motion-v1') return authorizeWorkbenchVideo(runtime, submission);
    if (!intent.required || intent.classification !== "h3_singing_generation") return undefined;
    const gate = service.authorizeBeforeProviderSubmit(submission);
    return gate.required ? { ...gate } : undefined;
  };
}
