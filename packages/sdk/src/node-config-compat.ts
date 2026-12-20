import { CanonicalNode, PlatformError, getNodeDefinition, identifyLegacyNode, portsForNodeConfig, type GraphNode, type NodeTypeId } from "@acp/contract";

/**
 * Compatibility projection for executors and old UI readers. The typed config
 * stays authoritative; legacy params are only a deterministic read adapter.
 */
export function executionParamsForConfig(typeId: NodeTypeId, config: Record<string, unknown>, previous: Record<string, unknown> = {}): Record<string, unknown> {
  const definition = getNodeDefinition(typeId)!;
  const next = structuredClone(previous);
  for (const key of Object.keys(definition.config_schema.shape)) delete next[key];
  if ("backend_id" in definition.config_schema.shape) {
    delete next.preferred_backend;
    delete next.backend;
  }
  if ("model_id" in definition.config_schema.shape) delete next.model;
  if (typeId === "material.video") {
    delete next.runninghub_duration_seconds;
    delete next.length;
  }
  if (typeId === "material.audio" && (config.music_model === "yue2" || config.music_model === "mulacover") && next.workflow_id === "minimax-music3") delete next.workflow_id;
  if ("prompt" in definition.config_schema.shape) delete next.text;
  const legacyWorkflowId = typeof previous.type_id === "string" && previous.type_id.startsWith("workflow.") && previous.type_id !== "workflow.new"
    && previous.workflow_id === config.workflow_id ? previous.type_id : undefined;
  // Includes creative.timeline's internal original_song identity and exact frame
  // windows. They are authoritative schema fields, never stale legacy fallbacks.
  Object.assign(next, structuredClone(config));
  next.type_id = legacyWorkflowId ?? typeId;
  if (typeof config.backend_id === "string") {
    if (typeId === "workflow.new") next.backend = config.backend_id === "comfyui" ? "local" : "cloud";
    else next.preferred_backend = config.backend_id;
  }
  if (typeof config.model_id === "string") next.model = config.model_id;
  if (typeId === "material.video") {
    const duration = Number(config.duration_seconds);
    next.runninghub_duration_seconds = duration;
    next.length = Math.round(duration * 24) + 4;
  }
  if ("prompt" in config) next.text = config.prompt;
  if (typeId.startsWith("agent.")) next.agent_role = typeId.slice("agent.".length);
  return next;
}

/** Validates and normalizes a new-format node before persistence or execution. */
export function normalizeCanonicalGraphNode(node: GraphNode): GraphNode {
  if (node.config === undefined) return node;
  const candidate = {
    id: node.id, type_id: node.type_id, config_version: node.config_version,
    kind: node.kind, title: node.title, config: node.config, ports: node.ports,
    ...(node.material_id ? { material_id: node.material_id } : {}),
  };
  const parsed = CanonicalNode.safeParse(candidate);
  if (!parsed.success) {
    const detail = parsed.error.issues.map((issue) => `${issue.path.join(".") || "node"}: ${issue.message}`).join("; ");
    throw new PlatformError("GRAPH_INVALID", `Invalid canonical node '${node.id}': ${detail}`, "Fix type, config and port snapshot before saving.", 400);
  }
  const typeId = parsed.data.type_id;
  const config = getNodeDefinition(typeId)!.config_schema.parse(parsed.data.config) as Record<string, unknown>;
  return {
    ...node,
    type_id: typeId,
    config_version: 1,
    config,
    params: executionParamsForConfig(typeId, config, node.params),
    ...(typeId === "material.image" || typeId === "material.video"
      ? { profile_ref: typeof config.profile_ref === "string" ? config.profile_ref : null }
      : {}),
  };
}

/** Converts an old node to a typed config under one controlled GraphPatch op. */
export function configureGraphNode(node: GraphNode, typeId: string, version: number, rawConfig: Record<string, unknown>): GraphNode {
  const definition = getNodeDefinition(typeId);
  if (!definition || version !== 1) throw new PlatformError("VALIDATION_FAILED", `Unsupported node configuration ${typeId}@${version}`, "Choose a registered node type and config version.", 400);
  const currentType = node.type_id ?? identifyLegacyNode(node).definition?.type_id;
  if (currentType !== typeId || definition.kind !== node.kind) {
    throw new PlatformError("GRAPH_INVALID", `Node '${node.id}' is ${currentType ?? "unknown"}, not ${typeId}`, "Keep the node type fixed; create another node to change type.", 400);
  }
  const parsed = definition.config_schema.safeParse(rawConfig);
  if (!parsed.success) {
    const detail = parsed.error.issues.map((issue) => `${issue.path.join(".") || "config"}: ${issue.message}`).join("; ");
    throw new PlatformError("VALIDATION_FAILED", detail, "Fix node configuration fields.", 400);
  }
  let ports;
  try { ports = portsForNodeConfig(definition.type_id, parsed.data); }
  catch (error) { throw new PlatformError("VALIDATION_FAILED", error instanceof Error ? error.message : String(error), "Choose values supported by the node executor.", 400); }
  return normalizeCanonicalGraphNode({ ...node, type_id: definition.type_id, config_version: 1, config: parsed.data, ports });
}
