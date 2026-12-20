import type { ContextLinkView, GraphEdgeView, GraphNodeView, GraphPortView, ProjectGraphView } from "../../api.ts";
import { acceptsNodeContext } from "@acp/contract";

export type ConnectionIssue = { message: string; tone: "info" | "error" };
type Command<T> = { ok: true; value: T } | { ok: false; issue: ConnectionIssue };
export type BodyConnectionDecision =
  | { kind: "reference"; targetId: string }
  | { kind: "execution"; targetId: string; portName: string }
  | { kind: "port-choice"; targetId: string; ports: GraphPortView[] }
  | { kind: "reject"; issue: ConnectionIssue }
  | { kind: "add-node-menu" };

export function portTypesCompatible(output: string, input: string): boolean {
  return output === input || input === "material.any" && output.startsWith("material.") || output === "material.image" && input === "material.mask";
}

export function referenceConnection(graph: ProjectGraphView | null, sourceId: string, fromPort: string, targetId: string, id: string): Command<ContextLinkView> {
  const source = graph?.nodes.find((node) => node.id === sourceId);
  const target = graph?.nodes.find((node) => node.id === targetId);
  if (!source || !target || sourceId === targetId || !acceptsNodeContext(target)) {
    return { ok: false, issue: { message: "参考连线只能连接到创作或 Agent 节点本体", tone: "error" } };
  }
  if (!source.ports.some((port) => port.direction === "out" && port.name === fromPort)) {
    return { ok: false, issue: { message: "参考连线缺少源输出端口", tone: "error" } };
  }
  if (graph?.context_links?.some((link) => link.from_node === sourceId && link.from_port === fromPort && link.to_node === targetId)) {
    return { ok: false, issue: { message: "这条参考连线已存在", tone: "info" } };
  }
  return { ok: true, value: { id, from_node: sourceId, from_port: fromPort, to_node: targetId } };
}

export function executionConnection(graph: ProjectGraphView | null, sourceId: string, fromPort: string, targetId: string, toPort: string, id: string): Command<GraphEdgeView> {
  const output = graph?.nodes.find((node) => node.id === sourceId)?.ports.find((port) => port.direction === "out" && port.name === fromPort);
  const input = graph?.nodes.find((node) => node.id === targetId)?.ports.find((port) => port.direction === "in" && port.name === toPort);
  if (!output || !input || !portTypesCompatible(output.kind, input.kind)) return { ok: false, issue: { message: "端口类型不匹配，无法连接", tone: "error" } };
  if (sourceId === targetId || graph?.edges.some((edge) => edge.from_node === sourceId && edge.from_port === fromPort && edge.to_node === targetId && edge.to_port === toPort)) {
    return { ok: false, issue: { message: "这条连线已存在或不能连接到自身", tone: "info" } };
  }
  if (graph?.edges.some((edge) => edge.to_node === targetId && edge.to_port === toPort)) {
    return { ok: false, issue: { message: "输入端口已被占用，请先断开原连线", tone: "error" } };
  }
  return { ok: true, value: { id, from_node: sourceId, from_port: fromPort, to_node: targetId, to_port: toPort } };
}

/** Body drops on creative nodes add context; explicit-input nodes only select compatible unoccupied ports. */
export function decideBodyConnection(graph: ProjectGraphView | null, origin: { nodeId: string; direction: "in" | "out"; portName: string }, targetId?: string): BodyConnectionDecision {
  const target = graph?.nodes.find((node) => node.id === targetId);
  if (origin.direction !== "out" || !target || target.id === origin.nodeId) return { kind: "add-node-menu" };
  if (acceptsNodeContext(target)) return { kind: "reference", targetId: target.id };
  const output = graph?.nodes.find((node) => node.id === origin.nodeId)?.ports.find((port) => port.direction === "out" && port.name === origin.portName);
  if (!output) return { kind: "reject", issue: { message: "参考连线缺少源输出端口", tone: "error" } };
  const ports = target.ports.filter((port) => port.direction === "in" && portTypesCompatible(output.kind, port.kind) &&
    !graph?.edges.some((edge) => edge.to_node === target.id && edge.to_port === port.name));
  if (ports.length === 1) return { kind: "execution", targetId: target.id, portName: ports[0]!.name };
  if (ports.length > 1) return { kind: "port-choice", targetId: target.id, ports };
  return { kind: "reject", issue: { message: "没有兼容且未占用的输入端口，请连接到指定端口", tone: "error" } };
}

export function compatibleTemplatePort(origin: GraphNodeView, direction: "in" | "out", portName: string, ports: readonly GraphPortView[]): string | null {
  const source = origin.ports.find((port) => port.name === portName && port.direction === direction);
  if (!source) return null;
  const opposite = direction === "out" ? "in" : "out";
  return ports.find((port) => port.direction === opposite && (direction === "out" ? portTypesCompatible(source.kind, port.kind) : portTypesCompatible(port.kind, source.kind)))?.name ?? null;
}
