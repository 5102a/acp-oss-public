import { applyTimelineEdits } from '@acp/contract/timeline-edit';
import { sha256 } from "@noble/hashes/sha2.js";
import {
  PlatformError,
  acceptsNodeContext,
  WorkflowIOSchema,
  TimelineTracks,
  type GraphPatch,
  type GraphValidationResult,
  type GraphIssue,
  type ProjectGraph,
  type GraphNode,
  type GraphPort,
  type GraphEdge,
  type ContextLink,
  type CompiledGraphNode,
  type ExecutionSnapshot,
  type ImpactAnalysis,
  type GraphBudget,
} from "@acp/contract";
import { configureGraphNode, normalizeCanonicalGraphNode } from "../node-config-compat.ts";

/**
 * v0.3 Increment A — pure graph domain functions.
 *
 * No I/O, no persistence, no provider calls. These are the single kernel for:
 *   - applyPatch        : typed patch -> next revision (optimistic lock)
 *   - validateGraph     : ports / types / required inputs / cycles / orphans / profiles
 *   - compileGraph      : a locked revision -> immutable, deterministic ExecutionSnapshot
 *   - analyzeImpact     : upstream change -> downstream invalidated + reusable sets
 */

function nowIso(): string {
  return new Date().toISOString();
}

function assertPortChangeSafe(node: GraphNode, nextPorts: GraphPort[], edges: Map<string, GraphEdge>, contexts: Map<string, ContextLink>): void {
  const key = (port: GraphPort) => `${port.direction}:${port.name}`;
  const oldByKey = new Map(node.ports.map((port) => [key(port), port]));
  const nextByKey = new Map<string, GraphPort>();
  for (const port of nextPorts) {
    const name = key(port);
    if (nextByKey.has(name)) throw new PlatformError("GRAPH_INVALID", `Duplicate port '${name}' on node '${node.id}'.`, "Give every port a unique name per direction.", 400);
    nextByKey.set(name, port);
  }
  const connected = new Set<string>();
  for (const edge of edges.values()) {
    if (edge.from_node === node.id) connected.add(`out:${edge.from_port}`);
    if (edge.to_node === node.id) connected.add(`in:${edge.to_port}`);
  }
  for (const link of contexts.values()) if (link.from_node === node.id) connected.add(`out:${link.from_port}`);
  for (const name of connected) {
    const before = oldByKey.get(name);
    const after = nextByKey.get(name);
    if (!before || !after || before.kind !== after.kind || before.required !== after.required) {
      throw new PlatformError("GRAPH_CONFLICT", `Connected port '${node.id}.${name}' cannot change.`, "Disconnect its edges or references before changing the port contract.", 409);
    }
  }
}

// ---------------------------------------------------------------------------
// Patch application (A02)
// ---------------------------------------------------------------------------

export function applyPatch(graph: ProjectGraph, patch: GraphPatch): ProjectGraph {
  if (patch.base_revision !== graph.revision) {
    throw new PlatformError(
      "GRAPH_CONFLICT",
      `Graph is at revision ${graph.revision}; patch was based on ${patch.base_revision}.`,
      "Re-read the current graph and re-apply your patch against the latest revision.",
      409,
    );
  }

  const nodeMap = new Map(graph.nodes.map((n) => [n.id, normalizeCanonicalGraphNode({ ...n, params: { ...n.params }, ports: n.ports.map((p) => ({ ...p })) })]));
  const edgeMap = new Map(graph.edges.map((e) => [e.id, { ...e }]));
  const contextMap = new Map((graph.context_links ?? []).map((link) => [link.id, { ...link }]));

  for (const op of patch.ops) {
    switch (op.op) {
      case "add_node": {
        if (nodeMap.has(op.node.id)) {
          throw new PlatformError("GRAPH_INVALID", `Node '${op.node.id}' already exists.`, "Use a unique node id.", 400);
        }
        nodeMap.set(op.node.id, normalizeCanonicalGraphNode({ ...op.node, params: { ...op.node.params }, ports: op.node.ports.map((p) => ({ ...p })) }));
        break;
      }
      case "remove_node": {
        if (!nodeMap.delete(op.node_id)) {
          throw new PlatformError("GRAPH_NODE_NOT_FOUND", `Cannot remove missing node '${op.node_id}'.`, "Remove edges first, or check the node id.", 404);
        }
        for (const [eid, e] of edgeMap) {
          if (e.from_node === op.node_id || e.to_node === op.node_id) edgeMap.delete(eid);
        }
        for (const [linkId, link] of contextMap) {
          if (link.from_node === op.node_id || link.to_node === op.node_id) contextMap.delete(linkId);
        }
        break;
      }
      case "add_edge": {
        if (edgeMap.has(op.edge.id)) {
          throw new PlatformError("GRAPH_INVALID", `Edge '${op.edge.id}' already exists.`, "Use a unique edge id.", 400);
        }
        if (!nodeMap.has(op.edge.from_node) || !nodeMap.has(op.edge.to_node)) {
          throw new PlatformError("GRAPH_NODE_NOT_FOUND", `Edge '${op.edge.id}' references a missing node.`, "Both endpoints must exist.", 404);
        }
        const source = nodeMap.get(op.edge.from_node)!;
        const target = nodeMap.get(op.edge.to_node)!;
        const output = source.ports.find((port) => port.direction === "out" && port.name === op.edge.from_port);
        const input = target.ports.find((port) => port.direction === "in" && port.name === op.edge.to_port);
        if (!output || !input) {
          throw new PlatformError("GRAPH_INVALID", `Edge '${op.edge.id}' references an undeclared input or output port.`, "Select existing named ports.", 400);
        }
        if (!typeAssignable(output.kind, input.kind)) {
          throw new PlatformError("GRAPH_INVALID", `PORT_TYPE_MISMATCH: ${output.kind} cannot connect to ${input.kind}.`, "Connect a resource with the required port type.", 400);
        }
        if ([...edgeMap.values()].some((edge) => edge.to_node === target.id && edge.to_port === input.name)) {
          throw new PlatformError("GRAPH_INVALID", `Input port '${target.id}.${input.name}' already has a connection.`, "Disconnect it before connecting another source.", 409);
        }
        edgeMap.set(op.edge.id, { ...op.edge });
        break;
      }
      case "remove_edge": {
        if (!edgeMap.delete(op.edge_id)) {
          throw new PlatformError("GRAPH_INVALID", `Cannot remove missing edge '${op.edge_id}'.`, "Check the edge id.", 404);
        }
        break;
      }
      case "add_context_link": {
        if (contextMap.has(op.link.id)) {
          throw new PlatformError("GRAPH_INVALID", `Context link '${op.link.id}' already exists.`, "Use a unique link id.", 400);
        }
        if (!nodeMap.has(op.link.from_node) || !nodeMap.has(op.link.to_node)) {
          throw new PlatformError("GRAPH_NODE_NOT_FOUND", `Context link '${op.link.id}' references a missing node.`, "Both endpoints must exist.", 404);
        }
        const target = nodeMap.get(op.link.to_node)!;
        if (op.link.from_node === op.link.to_node || !acceptsNodeContext(target)) {
          throw new PlatformError("GRAPH_INVALID", `Context link '${op.link.id}' cannot target node '${target.id}'.`, "Connect a resource to a creative or Agent node body; strict nodes require named ports.", 400);
        }
        const source = nodeMap.get(op.link.from_node)!;
        if (!source.ports.some((port) => port.direction === "out" && port.name === op.link.from_port)) {
          throw new PlatformError("GRAPH_INVALID", `Context link '${op.link.id}' has no output port '${op.link.from_port}'.`, "Choose a declared output port.", 400);
        }
        if ([...contextMap.values()].some((link) => link.from_node === op.link.from_node && link.from_port === op.link.from_port && link.to_node === op.link.to_node)) {
          throw new PlatformError("GRAPH_INVALID", "This Agent reference is already connected.", "Use the existing reference or choose another source.", 400);
        }
        contextMap.set(op.link.id, { ...op.link });
        break;
      }
      case "remove_context_link": {
        if (!contextMap.delete(op.link_id)) {
          throw new PlatformError("GRAPH_INVALID", `Cannot remove missing context link '${op.link_id}'.`, "Check the link id.", 404);
        }
        break;
      }
      case "set_material": {
        const n = nodeMap.get(op.node_id);
        if (!n) throw new PlatformError("GRAPH_NODE_NOT_FOUND", `Cannot set material on missing node '${op.node_id}'.`, "Check the node id.", 404);
        if (n.kind !== "material") throw new PlatformError("GRAPH_INVALID", `Node '${op.node_id}' is not a material node.`, "Select a compatible material node.", 400);
        n.material_id = op.material_id;
        n.params = { ...n.params, material_id: op.material_id };
        break;
      }
      case "rename_node": {
        const n = nodeMap.get(op.node_id);
        if (!n) throw new PlatformError("GRAPH_NODE_NOT_FOUND", `Cannot rename missing node '${op.node_id}'.`, "Check the node id.", 404);
        const title = op.title.trim();
        if (!title) throw new PlatformError("VALIDATION_FAILED", "Node title cannot be empty.", "Enter a non-empty title.", 400);
        n.title = title;
        break;
      }
      case "set_ports": {
        const n = nodeMap.get(op.node_id);
        if (!n) throw new PlatformError("GRAPH_NODE_NOT_FOUND", `Cannot set ports on missing node '${op.node_id}'.`, "Check the node id.", 404);
        if (n.config !== undefined) throw new PlatformError("GRAPH_INVALID", "Canonical ports follow node config", "Use set_node_config to update this node.", 400);
        assertPortChangeSafe(n, op.ports, edgeMap, contextMap);
        n.ports = op.ports.map((port) => ({ ...port }));
        break;
      }
      case "set_node_config": {
        const n = nodeMap.get(op.node_id);
        if (!n) throw new PlatformError("GRAPH_NODE_NOT_FOUND", `Cannot configure missing node '${op.node_id}'.`, "Check the node id.", 404);
        const next = configureGraphNode(n, op.type_id, op.config_version, op.config);
        assertPortChangeSafe(n, next.ports, edgeMap, contextMap);
        nodeMap.set(op.node_id, next);
        break;
      }
      case 'edit_timeline': {
        const n = nodeMap.get(op.node_id);
        if (!n) throw new PlatformError('GRAPH_NODE_NOT_FOUND', '时间线节点不存在', '先读取项目图核对node_id。', 404);
        const config = n.config ?? n.params;
        if ((n.type_id ?? n.params.type_id) !== 'creative.timeline') throw new PlatformError('GRAPH_INVALID', '只能编辑creative.timeline节点', '选择剪辑时间线节点。', 400);
        if (config.audio_mode === 'original_song' || config.workbench_video_timeline === true) throw new PlatformError('GRAPH_CONFLICT', '冻结时间线只读，不能代替人工决定或改写原曲帧区间', '另存独立普通剪辑后编辑。', 409);
        try {
          const tracks = TimelineTracks.parse(applyTimelineEdits(TimelineTracks.parse(config.tracks), op.edits, Number(config.fps) || 24));
          if (n.config !== undefined) { const next = configureGraphNode(n, 'creative.timeline', 1, { ...config, tracks }); assertPortChangeSafe(n, next.ports, edgeMap, contextMap); nodeMap.set(n.id, next); }
          else n.params = { ...n.params, tracks };
        } catch (cause) { if (cause instanceof PlatformError) throw cause; throw new PlatformError('GRAPH_INVALID', cause instanceof Error ? cause.message : String(cause), '修正剪辑操作；整个批次未写入。', 422); }
        break;
      }
      case "bind_param": {
        const n = nodeMap.get(op.node_id);
        if (!n) {
          throw new PlatformError("GRAPH_NODE_NOT_FOUND", `Cannot bind param on missing node '${op.node_id}'.`, "Create the node first.", 404);
        }
        if (n.config !== undefined && !["background_color", "label", "ui_tag_color", "instance_name", "mime"].includes(op.param)) {
          throw new PlatformError("GRAPH_INVALID", `Param '${op.param}' belongs to typed node config`, "Use set_node_config for execution fields.", 400);
        }
        n.params = { ...n.params, [op.param]: op.value };
        break;
      }
      case "unbind_param": {
        const n = nodeMap.get(op.node_id);
        if (!n) {
          throw new PlatformError("GRAPH_NODE_NOT_FOUND", `Cannot unbind param on missing node '${op.node_id}'.`, "Create the node first.", 404);
        }
        if (n.config !== undefined && !["background_color", "label", "ui_tag_color", "instance_name", "mime"].includes(op.param)) {
          throw new PlatformError("GRAPH_INVALID", `Param '${op.param}' belongs to typed node config`, "Use set_node_config for execution fields.", 400);
        }
        const nextParams = { ...n.params };
        delete nextParams[op.param];
        n.params = nextParams;
        break;
      }
      case "set_gate": {
        const n = nodeMap.get(op.node_id);
        if (!n) {
          throw new PlatformError("GRAPH_NODE_NOT_FOUND", `Cannot set gate on missing node '${op.node_id}'.`, "Create the node first.", 404);
        }
        n.gate_config = { ...op.gate_config };
        break;
      }
    }
  }

  return {
    project_id: graph.project_id,
    revision: graph.revision + 1,
    nodes: [...nodeMap.values()],
    edges: [...edgeMap.values()],
    context_links: [...contextMap.values()],
    canvas: graph.canvas ? { ...graph.canvas } : undefined,
  };
}

// ---------------------------------------------------------------------------
// Validation (A04)
// ---------------------------------------------------------------------------

function portOf(node: GraphNode, name: string, direction: "in" | "out") {
  return node.ports.find((p) => p.name === name && p.direction === direction);
}

/** material.* is assignable to material.any and itself; scalar.* to itself. */
function typeAssignable(sourceKind: string, targetKind: string): boolean {
  if (sourceKind === targetKind) return true;
  // A mask is image media with mask semantics validated by the consuming tool.
  if (sourceKind === "material.image" && targetKind === "material.mask") return true;
  if (targetKind === "material.any") return sourceKind.startsWith("material.");
  return false;
}

export interface ValidateOptions {
  knownProfileRefs?: string[];
  /** Locked baseline id; if set, graphs declaring a mismatched baseline are rejected. */
  lockedBaselineId?: string | null;
  declaredBaselineId?: string | null;
}

export function validateGraph(graph: ProjectGraph, opts: ValidateOptions = {}): GraphValidationResult {
  const issues: GraphIssue[] = [];
  const nodeIds = new Set<string>();
  const nodeMap = new Map<string, GraphNode>();

  for (const n of graph.nodes) {
    if (nodeIds.has(n.id)) {
      issues.push({ severity: "error", code: "DUPLICATE_NODE", node_id: n.id, message: `Duplicate node id '${n.id}'.` });
      continue;
    }
    nodeIds.add(n.id);
    nodeMap.set(n.id, n);
  }

  // Node-level structural checks.
  for (const n of graph.nodes) {
    if (n.kind === "pipeline" && !n.pipeline_id) {
      issues.push({ severity: "error", code: "PIPELINE_ID_REQUIRED", node_id: n.id, message: `Pipeline node '${n.id}' must declare pipeline_id.` });
    }
    const materialType = n.type_id ?? String(n.params.type_id ?? "");
    const materialMode = n.config?.mode ?? n.params.mode;
    const assetSource = n.kind === "material" && materialType !== "material.text" && (materialMode === undefined || materialMode === "import");
    if (assetSource && (!n.material_id || n.material_id === "mat_pending")) {
      issues.push({ severity: "error", code: "MATERIAL_REF_REQUIRED", node_id: n.id, message: `Material node '${n.id}' must declare material_id.` });
    }
    if (n.profile_ref && opts.knownProfileRefs && !opts.knownProfileRefs.includes(n.profile_ref)) {
      issues.push({ severity: "error", code: "UNRESOLVABLE_PROFILE", node_id: n.id, message: `Profile '${n.profile_ref}' is not a known/executable profile.` });
    }
  }

  // Edge checks.
  for (const e of graph.edges) {
    const from = nodeMap.get(e.from_node);
    const to = nodeMap.get(e.to_node);
    if (!from) {
      issues.push({ severity: "error", code: "EDGE_ENDPOINT_MISSING", node_id: e.to_node, message: `Edge '${e.id}' starts at missing node '${e.from_node}'.` });
      continue;
    }
    if (!to) {
      issues.push({ severity: "error", code: "EDGE_ENDPOINT_MISSING", node_id: e.from_node, message: `Edge '${e.id}' ends at missing node '${e.to_node}'.` });
      continue;
    }
    const outPort = portOf(from, e.from_port, "out");
    const inPort = portOf(to, e.to_port, "in");
    if (!outPort) {
      issues.push({ severity: "error", code: "PORT_NOT_FOUND", node_id: from.id, message: `Node '${from.id}' has no out port '${e.from_port}'.` });
    }
    if (!inPort) {
      issues.push({ severity: "error", code: "PORT_NOT_FOUND", node_id: to.id, message: `Node '${to.id}' has no in port '${e.to_port}'.` });
    }
    if (outPort && inPort && !typeAssignable(outPort.kind, inPort.kind)) {
      issues.push({ severity: "error", code: "PORT_TYPE_MISMATCH", node_id: to.id, message: `Port '${to.id}.${e.to_port}' (${inPort.kind}) cannot accept '${outPort.kind}'.` });
    }
  }

  // Agent references are validated but do not satisfy input ports or create
  // execution dependencies. Their source may be any declared output type.
  const contextIds = new Set<string>();
  for (const link of graph.context_links ?? []) {
    if (contextIds.has(link.id)) {
      issues.push({ severity: "error", code: "DUPLICATE_CONTEXT_LINK", node_id: link.to_node, message: `Context link '${link.id}' is duplicated.` });
      continue;
    }
    contextIds.add(link.id);
    const from = nodeMap.get(link.from_node);
    const to = nodeMap.get(link.to_node);
    if (!from || !to || from.id === to.id || !acceptsNodeContext(to)) {
      issues.push({ severity: "error", code: "CONTEXT_LINK_INVALID", node_id: link.to_node, message: `Context link '${link.id}' must connect two distinct existing nodes.` });
    } else if (!portOf(from, link.from_port, "out")) {
      issues.push({ severity: "error", code: "PORT_NOT_FOUND", node_id: from.id, message: `Context link '${link.id}' has no output port '${link.from_port}'.` });
    }
  }

  // Required input ports must be connected.
  const connectedIn = new Set<string>(); // `${nodeId}::${portName}`
  for (const e of graph.edges) connectedIn.add(`${e.to_node}::${e.to_port}`);
  for (const n of graph.nodes) {
    for (const p of n.ports) {
      if (p.direction === "in" && p.required && !connectedIn.has(`${n.id}::${p.name}`)) {
        // Named scalar defaults/instance values are execution inputs too. Media
        // references still require real edges; a default filename is not an asset.
        if(n.kind==='workflow'&&(p.kind==='scalar.text'||p.kind==='scalar.number')){
          const params=n.config_version===1?n.config:n.params;
          const io=WorkflowIOSchema.safeParse(params?.io_schema);
          const declared=io.success?io.data.inputs.find(i=>i.port===p.name&&i.type===p.kind):undefined;
          const values=params?.instance_overrides as Record<string,unknown>|undefined;
          const value=values?.[p.name]!==undefined?values[p.name]:declared?.default;
          if(declared&&(p.kind==='scalar.text'?typeof value==='string':typeof value==='number'&&Number.isFinite(value)))continue;
        }
        issues.push({ severity: "error", code: "REQUIRED_INPUT_UNCONNECTED", node_id: n.id, message: `Required input '${n.id}.${p.name}' is not wired.` });
      }
    }
  }

  // Cycle detection (DAG). Edges go upstream -> downstream; a cycle makes it un-runnable.
  if (hasCycle(graph)) {
    issues.push({ severity: "error", code: "CYCLE_DETECTED", node_id: null, message: "Graph contains a cycle; execution graphs must be a DAG." });
  }

  // Orphan / isolated nodes.
  const incident = new Set<string>();
  for (const e of graph.edges) {
    incident.add(e.from_node);
    incident.add(e.to_node);
  }
  for (const link of graph.context_links ?? []) {
    incident.add(link.from_node);
    incident.add(link.to_node);
  }
  for (const n of graph.nodes) {
    if (!incident.has(n.id)) {
      const isEndpoint = ["material", "delivery", "subject", "agent", "pipeline", "workflow"].includes(n.kind);
      issues.push({
        severity: isEndpoint ? "warning" : "error",
        code: "ISOLATED_NODE",
        node_id: n.id,
        message: `Node '${n.id}' ('${n.kind}') is not connected to any other node.`,
      });
    }
  }

  // Locked baseline conflict.
  if (opts.lockedBaselineId && opts.declaredBaselineId && opts.declaredBaselineId !== opts.lockedBaselineId) {
    issues.push({
      severity: "error",
      code: "LOCKED_BASELINE_CONFLICT",
      node_id: null,
      message: `Graph declares baseline '${opts.declaredBaselineId}' but the project baseline is locked at '${opts.lockedBaselineId}'.`,
    });
  }

  return { ok: !issues.some((i) => i.severity === "error"), issues };
}

function adjacency(graph: ProjectGraph): Map<string, string[]> {
  const m = new Map<string, string[]>();
  for (const n of graph.nodes) m.set(n.id, []);
  // Edges with a missing endpoint are reported as EDGE_ENDPOINT_MISSING by validateGraph; skip them here instead of crashing.
  for (const e of graph.edges) {
    if (m.has(e.to_node)) m.get(e.from_node)?.push(e.to_node);
  }
  return m;
}

function hasCycle(graph: ProjectGraph): boolean {
  const adj = adjacency(graph);
  const UNVISITED = 0, IN_STACK = 1, DONE = 2;
  const state = new Map<string, number>();
  for (const n of graph.nodes) state.set(n.id, UNVISITED);
  const dfs = (start: string): boolean => {
    const stack: string[] = [start];
    while (stack.length) {
      const node = stack[stack.length - 1]!;
      if (state.get(node) === UNVISITED) state.set(node, IN_STACK);
      const next = (adj.get(node) ?? []).find((c) => state.get(c) !== DONE);
      if (next === undefined) {
        state.set(node, DONE);
        stack.pop();
        continue;
      }
      if (state.get(next) === IN_STACK) return true;
      stack.push(next);
    }
    return false;
  };
  for (const n of graph.nodes) {
    if (state.get(n.id) === UNVISITED && dfs(n.id)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Compilation (A05) -> immutable, deterministic ExecutionSnapshot
// ---------------------------------------------------------------------------

export interface CompileOptions extends ValidateOptions {
  budget?: GraphBudget;
  acceptancePolicy?: Record<string, unknown>;
}

export function compileGraph(graph: ProjectGraph, opts: CompileOptions = {}): ExecutionSnapshot {
  const validation = validateGraph(graph, opts);
  if (!validation.ok) {
    throw new PlatformError(
      "GRAPH_INVALID",
      "Graph failed validation; refusing to compile.",
      `Fix issues: ${validation.issues.filter((i) => i.severity === "error").map((i) => i.message).join("; ")}`,
      400,
    );
  }

  const upstream = new Map<string, string[]>();
  for (const n of graph.nodes) upstream.set(n.id, []);
  // depends_on = upstream nodes (those this node reads from) = edges' from_node.
  for (const e of graph.edges) {
    upstream.get(e.to_node)!.push(e.from_node);
  }

  const compiledNodes: CompiledGraphNode[] = graph.nodes
    .map((n) => ({
      node_id: n.id,
      kind: n.kind,
      pipeline_id: n.pipeline_id ?? null,
      profile_ref: n.profile_ref ?? null,
      params: n.params,
      depends_on: [...new Set(upstream.get(n.id) ?? [])].sort(),
      input_material_sha256: {},
    }))
    .sort((a, b) => a.node_id.localeCompare(b.node_id));

  const dependencies: Record<string, string[]> = {};
  for (const c of compiledNodes) dependencies[c.node_id] = c.depends_on;
  const contextLinks: ContextLink[] = (graph.context_links ?? []).map((link) => ({ ...link })).sort((a, b) => a.id.localeCompare(b.id));

  const canonical = JSON.stringify({
    project_id: graph.project_id,
    graph_revision: graph.revision,
    nodes: compiledNodes,
    context_links: contextLinks,
    budget: opts.budget ?? { max_cost: 10, max_egress_mb: 2048 },
    acceptance_policy: opts.acceptancePolicy ?? {},
  });
  const contentHash = Array.from(sha256(new TextEncoder().encode(canonical)), (value) => value.toString(16).padStart(2, "0")).join("");

  return {
    snapshot_id: `snap_${contentHash.slice(0, 16)}`,
    project_id: graph.project_id,
    graph_revision: graph.revision,
    nodes: compiledNodes,
    dependencies,
    context_links: contextLinks,
    budget: opts.budget ?? { max_cost: 10, max_egress_mb: 2048 },
    acceptance_policy: opts.acceptancePolicy ?? {},
    content_hash: contentHash,
    created_at: nowIso(),
  };
}

// ---------------------------------------------------------------------------
// Impact analysis (A06)
// ---------------------------------------------------------------------------

export function analyzeImpact(graph: ProjectGraph, changedNodeIds: string[]): ImpactAnalysis {
  const adj = adjacency(graph);
  const invalidated = new Set<string>(changedNodeIds);
  // BFS downstream (follow edges from -> to).
  const queue = [...changedNodeIds];
  while (queue.length) {
    const cur = queue.shift()!;
    for (const next of adj.get(cur) ?? []) {
      if (!invalidated.has(next)) {
        invalidated.add(next);
        queue.push(next);
      }
    }
  }
  const invalidatedArr = [...invalidated].sort();
  const reusable = graph.nodes.map((n) => n.id).filter((id) => !invalidated.has(id)).sort();
  return {
    changed_node_ids: [...changedNodeIds].sort(),
    invalidated_node_ids: invalidatedArr,
    reusable_node_ids: reusable,
  };
}
