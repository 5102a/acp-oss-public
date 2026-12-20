export type CloudWorkflowField = "runninghub_workflow_id" | "runninghub_prompt_node_id" | "runninghub_image_node_id" | "runninghub_duration_node_id" | "runninghub_steps_node_id" | "runninghub_seed_node_id";

export const CLOUD_WORKFLOW_FIELDS: Record<"image" | "video", Array<{ key: CloudWorkflowField; label: string; required: boolean }>> = {
  image: [
    { key: "runninghub_workflow_id", label: "RunningHub 工作流 ID", required: true },
    { key: "runninghub_prompt_node_id", label: "提示词节点 ID", required: true },
  ],
  video: [
    { key: "runninghub_workflow_id", label: "RunningHub 工作流 ID", required: true },
    { key: "runninghub_prompt_node_id", label: "提示词节点 ID", required: true },
    { key: "runninghub_image_node_id", label: "首帧节点 ID", required: true },
    { key: "runninghub_duration_node_id", label: "时长节点 ID", required: true },
    { key: "runninghub_steps_node_id", label: "步数节点 ID", required: false },
    { key: "runninghub_seed_node_id", label: "种子节点 ID", required: false },
  ],
};

export function cloudWorkflowConfigured(kind: "image" | "video", values: Record<string, unknown>): boolean {
  return CLOUD_WORKFLOW_FIELDS[kind].filter((field) => field.required).every(({ key }) =>
    (key === "runninghub_workflow_id" ? /^\d{12,25}$/ : /^\d+$/).test(String(values[key] ?? "").trim()));
}
