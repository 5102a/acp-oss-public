import type { GraphNode } from "../schemas/graph.ts";
import { getNodeDefinition, type NodeInputPolicy } from "./definitions.ts";

type InputPolicyNode = Pick<GraphNode, "kind" | "params"> & { type_id?: string };

/** Registered types own reference admission. The kind fallback supports pre-catalog graph documents only. */
export function nodeInputPolicy(node: InputPolicyNode): NodeInputPolicy {
  const typeId = node.type_id ?? (typeof node.params.type_id === "string" ? node.params.type_id : undefined);
  const definition = typeId ? getNodeDefinition(typeId) : undefined;
  if (definition) return definition.kind === node.kind ? definition.input_policy : "ports";
  return ["material", "pipeline", "agent", "subject", "assembly"].includes(node.kind) ? "mixed" : "ports";
}

export function acceptsNodeContext(node: InputPolicyNode): boolean {
  return nodeInputPolicy(node) !== "ports";
}
