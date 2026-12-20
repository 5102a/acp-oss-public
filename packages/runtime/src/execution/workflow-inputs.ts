import { PlatformError, type GraphNode, type WorkflowIOSchema, type WorkflowIOPort } from "@acp/contract";

/** Resolve the same frozen named widget for cloud execution and submission checks. */
export function cloudWorkflowField(workflow: { doc: Record<string, unknown> }, port: WorkflowIOPort, prompt: Record<string, { class_type: string; inputs: Record<string, unknown> }>): string {
  if (port.bind.kind !== "widget") throw new PlatformError("ADAPTER_UNAVAILABLE", `云端输入 ${port.port} 不支持 ${port.bind.kind} 绑定`, "绑定输入算子的可写 widget。", 422);
  const bind = port.bind;
  const ui = (workflow.doc.nodes as Array<{ id: number; type: string; inputs?: Array<{ name: string; widget?: { name?: string } }>; widgets_values_named?: Record<string, unknown> }> | undefined)?.find(entry => entry.id === bind.node_id);
  const apiNode = prompt[String(bind.node_id)];
  if (!ui || !apiNode || ui.type !== apiNode.class_type) throw new PlatformError("GRAPH_CONFLICT", `云端算子 ${bind.node_id} 与固定工作流定义不一致`, "重新核对云端 API 格式与本地工作流修订。", 409);
  const widgets = ui.inputs?.filter(entry => entry.widget) ?? [];
  const name = widgets[bind.widget_index]?.widget?.name ?? widgets[bind.widget_index]?.name ?? Object.keys(ui.widgets_values_named ?? {})[bind.widget_index];
  if (!name || !Object.hasOwn(apiNode.inputs, name)) throw new PlatformError("GRAPH_INVALID", `无法精确定位云端输入 ${port.port} 的字段`, "在固定工作流中保存具名 widget 输入，避免按未知顺序猜测。", 422);
  return name;
}

/** Both providers consume the same named-instance override and default policy. */
export function workflowInstanceInputs(node: GraphNode, io: WorkflowIOSchema): { ports: WorkflowIOPort[]; values: Record<string, unknown> } {
  const values = node.params.instance_overrides && typeof node.params.instance_overrides === "object" && !Array.isArray(node.params.instance_overrides)
    ? node.params.instance_overrides as Record<string, unknown> : {};
  const names = new Set(io.inputs.map((port) => port.port));
  for (const name of Object.keys(values)) if (!names.has(name)) {
    throw new PlatformError("VALIDATION_FAILED", `工作流覆盖参数 ${name} 不在固定具名输入中`, "使用工作流接口中声明的输入名称。", 422);
  }
  return { ports: io.inputs.filter((port) => !port.advanced || Object.hasOwn(values, port.port)), values };
}

export function hasWorkflowInputValue(node: GraphNode, io: WorkflowIOSchema, portName: string): boolean {
  const { values } = workflowInstanceInputs(node, io);
  const port = io.inputs.find((entry) => entry.port === portName);
  return Boolean(port && (values[portName] !== undefined || port.default !== undefined));
}
