import type { ProjectGraphView } from "../../api.ts";

/** Snapshot both edge domains so a node-menu undo restores exactly the document that was removed. */
export function planMenuNodeRemoval(graph: ProjectGraphView | null, nodeId: string) {
  const node = graph?.nodes.find((entry) => entry.id === nodeId);
  if (!node || !graph) return null;
  const captured = structuredClone(node);
  const edges = structuredClone(graph.edges.filter((edge) => edge.from_node === nodeId || edge.to_node === nodeId));
  const references = structuredClone((graph.context_links ?? []).filter((link) => link.from_node === nodeId || link.to_node === nodeId));
  return { node: captured, removeOps: [{ op: "remove_node", node_id: nodeId }],
    restoreOps: [{ op: "add_node", node: captured }, ...edges.map((edge) => ({ op: "add_edge", edge })), ...references.map((link) => ({ op: "add_context_link", link }))] };
}

/** Disconnect removes only incident connections, never their source/target nodes or unrelated links. */
export function planMenuNodeDisconnect(graph: ProjectGraphView | null, nodeId: string) {
  const edges = structuredClone((graph?.edges ?? []).filter((edge) => edge.from_node === nodeId || edge.to_node === nodeId));
  const references = structuredClone((graph?.context_links ?? []).filter((link) => link.from_node === nodeId || link.to_node === nodeId));
  return {
    removeOps: [...edges.map((edge) => ({ op: "remove_edge", edge_id: edge.id })), ...references.map((link) => ({ op: "remove_context_link", link_id: link.id }))],
    restoreOps: [...edges.map((edge) => ({ op: "add_edge", edge })), ...references.map((link) => ({ op: "add_context_link", link }))],
  };
}
