import type { Node, Edge } from "@xyflow/react";
import type { PortType, PortDirection } from "@acp/contract";
import type { WorkflowIOBind, WorkflowIOPort, WorkflowIOSchema } from "@acp/contract/workflows";

export type { WorkflowIOBind, WorkflowIOPort, WorkflowIOSchema };

export interface ComfyWfNode {
  id: number;
  type: string;
  pos: number[];
  size?: number[] | { 0: number; 1: number };
  flags?: unknown;
  order?: number;
  mode?: number;
  title?: string;
  inputs?: { name: string; type: string; link: number | null; widget?: unknown }[];
  outputs?: { name: string; type: string; links: (number | null)[] | null; slot_index?: number }[];
  properties?: Record<string, unknown>;
  widgets_values?: unknown[];
  [key: string]: unknown;
}

export interface ComfyWorkflowDoc {
  nodes: ComfyWfNode[];
  links: (number | string | unknown)[];
  groups?: unknown[];
  config?: unknown;
  extra?: Record<string, unknown>;
  version?: number;
  last_node_id?: number;
  last_link_id?: number;
  [key: string]: unknown;
}

export interface ComfyNodeData {
  kind: "comfy"; // 与 ACP 节点 data.kind（"material"|"pipeline"|...）判别
  comfyType: string;
  title: string;
  mode: number;
  size: { width: number; height: number } | null;
  inputs: { name: string; type: string; slot: number }[];
  outputs: { name: string; type: string; slot: number }[];
  widgetsValues: unknown[];
  properties: Record<string, unknown>;
  raw: ComfyWfNode;
  onResizeStart?: (rect: { x: number; y: number; width: number; height: number }) => void;
  onResizeNode?: (rect: { x: number; y: number; width: number; height: number }) => void;
  onRenameInternal?: (nodeId: string, title: string) => void;
  [key: string]: unknown;
}
function isDeepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (a === null || b === null || a === undefined || b === undefined) return a === b;
  if (typeof a === "object") {
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    if (Array.isArray(a)) {
      const arrB = b as unknown[];
      if (a.length !== arrB.length) return false;
      for (let i = 0; i < a.length; i++) {
        if (!isDeepEqual(a[i], arrB[i])) return false;
      }
      return true;
    }
    const keysA = Object.keys(a as object);
    const keysB = Object.keys(b as object);
    if (keysA.length !== keysB.length) return false;
    for (const k of keysA) {
      if (!isDeepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])) return false;
    }
    return true;
  }
  return false;
}

export function parseSlot(handle: string | null | undefined, prefix: "in" | "out"): number {
  if (!handle) return 0;
  if (handle.startsWith(`${prefix}:`)) {
    const num = parseInt(handle.slice(prefix.length + 1), 10);
    return isNaN(num) ? 0 : num;
  }
  const num = parseInt(handle, 10);
  return isNaN(num) ? 0 : num;
}

export function parseComfyWorkflow(input: string | object): {
  nodes: Node<ComfyNodeData>[];
  edges: Edge[];
  doc: ComfyWorkflowDoc;
} {
  let rawObj: Record<string, unknown>;
  if (typeof input === "string") {
    try {
      rawObj = JSON.parse(input);
    } catch {
      rawObj = { nodes: [], links: [] };
    }
  } else if (input && typeof input === "object") {
    rawObj = input as Record<string, unknown>;
  } else {
    rawObj = { nodes: [], links: [] };
  }

  const rawNodes: ComfyWfNode[] = Array.isArray(rawObj.nodes) ? (rawObj.nodes as ComfyWfNode[]) : [];
  const rawLinks: unknown[] = Array.isArray(rawObj.links) ? (rawObj.links as unknown[]) : [];

  const nodeIds = new Set<number>();
  for (const n of rawNodes) {
    if (n && (typeof n.id === "number" || !isNaN(Number(n.id)))) {
      nodeIds.add(Number(n.id));
    }
  }

  // Filter isolated links (referencing non-existent nodes) and build React Flow edges
  const validLinks: (number | string | unknown)[] = [];
  const validLinkIds = new Set<number>();
  const edges: Edge[] = [];

  for (const linkItem of rawLinks) {
    if (!Array.isArray(linkItem) || linkItem.length < 5) continue;
    const [linkId, srcNode, srcSlot, dstNode, dstSlot, type] = linkItem;
    const linkIdNum = Number(linkId);
    const srcNodeNum = Number(srcNode);
    const dstNodeNum = Number(dstNode);

    if (!nodeIds.has(srcNodeNum) || !nodeIds.has(dstNodeNum)) {
      // Isolated link referencing deleted/missing node -> drop
      continue;
    }

    validLinks.push(linkItem);
    if (!isNaN(linkIdNum)) {
      validLinkIds.add(linkIdNum);
    }

    edges.push({
      id: String(linkId),
      source: String(srcNode),
      target: String(dstNode),
      sourceHandle: `out:${srcSlot ?? 0}`,
      targetHandle: `in:${dstSlot ?? 0}`,
      data: {
        linkType: type !== undefined ? type : "*",
      },
    });
  }

  // Clean dangling link references inside node inputs and outputs if any link was dropped
  let anyLinkCleaned = false;
  const cleanedNodes: ComfyWfNode[] = rawNodes.map((node) => {
    let nodeModified = false;
    let inputs = node.inputs;
    let outputs = node.outputs;

    if (Array.isArray(inputs)) {
      const newInputs = inputs.map((inp) => {
        if (inp.link !== null && inp.link !== undefined && !validLinkIds.has(Number(inp.link))) {
          nodeModified = true;
          return { ...inp, link: null };
        }
        return inp;
      });
      if (nodeModified) inputs = newInputs;
    }

    if (Array.isArray(outputs)) {
      const newOutputs = outputs.map((out) => {
        if (Array.isArray(out.links)) {
          const filtered = out.links.filter(
            (lid) => lid !== null && lid !== undefined && validLinkIds.has(Number(lid))
          );
          if (filtered.length !== out.links.length) {
            nodeModified = true;
            return {
              ...out,
              links: filtered.length > 0 ? filtered : null,
            };
          }
        }
        return out;
      });
      if (nodeModified) outputs = newOutputs;
    }

    if (nodeModified) {
      anyLinkCleaned = true;
      return {
        ...node,
        inputs,
        outputs,
      };
    }
    return node;
  });

  const cleanDoc: ComfyWorkflowDoc = {
    ...rawObj,
    nodes: anyLinkCleaned ? cleanedNodes : rawNodes,
    links: validLinks.length === rawLinks.length ? (rawLinks as (number | string | unknown)[]) : validLinks,
  };

  // Convert ComfyWfNodes to React Flow nodes
  const nodes: Node<ComfyNodeData>[] = cleanedNodes.map((node) => {
    const x = Array.isArray(node.pos) ? node.pos[0] ?? 0 : (node.pos as any)?.[0] ?? 0;
    const y = Array.isArray(node.pos) ? node.pos[1] ?? 0 : (node.pos as any)?.[1] ?? 0;

    let sizeObj: { width: number; height: number } | null = null;
    if (Array.isArray(node.size) && node.size.length >= 2) {
      sizeObj = { width: Number(node.size[0]) || 0, height: Number(node.size[1]) || 0 };
    } else if (node.size && typeof node.size === "object") {
      const s = node.size as Record<string, unknown>;
      if (s[0] !== undefined && s[1] !== undefined) {
        sizeObj = { width: Number(s[0]) || 0, height: Number(s[1]) || 0 };
      } else if (s.width !== undefined && s.height !== undefined) {
        sizeObj = { width: Number(s.width) || 0, height: Number(s.height) || 0 };
      }
    }

    const inputs = (node.inputs || []).map((inp, idx) => ({
      name: inp.name || "",
      type: inp.type || "",
      slot: idx,
    }));

    const outputs = (node.outputs || []).map((out, idx) => ({
      name: out.name || "",
      type: out.type || "",
      slot: idx,
    }));

    const widgetsValues = Array.isArray(node.widgets_values) ? [...node.widgets_values] : [];
    const properties = node.properties && typeof node.properties === "object" ? { ...node.properties } : {};

    const data: ComfyNodeData = {
      kind: "comfy",
      comfyType: node.type,
      title: node.title || node.type,
      mode: typeof node.mode === "number" ? node.mode : 0,
      size: sizeObj,
      inputs,
      outputs,
      widgetsValues,
      properties,
      raw: node,
    };

    return {
      id: String(node.id),
      type: "comfy",
      position: { x: Number(x) || 0, y: Number(y) || 0 },
      data,
      ...(sizeObj ? { width: sizeObj.width, height: sizeObj.height, style: { width: sizeObj.width, height: sizeObj.height } } : {}),
    };
  });

  return { nodes, edges, doc: cleanDoc };
}

export function buildComfyWorkflow(
  nodes: Node<ComfyNodeData>[],
  edges: Edge[],
  doc: ComfyWorkflowDoc
): ComfyWorkflowDoc;
export function buildComfyWorkflow(
  nodes: Node<any>[],
  edges: Edge[],
  doc: ComfyWorkflowDoc
): ComfyWorkflowDoc;
export function buildComfyWorkflow(
  nodes: Node<any>[],
  edges: Edge[],
  doc: ComfyWorkflowDoc
): ComfyWorkflowDoc {
  const comfyNodes: Node<ComfyNodeData>[] = [];
  const acpNodes: Node<Record<string, unknown>>[] = [];

  for (const n of nodes) {
    if ((n.data as any)?.kind === "comfy") {
      comfyNodes.push(n as Node<ComfyNodeData>);
    } else {
      acpNodes.push(n);
    }
  }

  // 2. Build extra.acp snapshot if ACP nodes exist on canvas
  let newExtra: Record<string, unknown> | undefined = doc.extra;
  if (acpNodes.length > 0) {
    const acpSnapshotNodes = acpNodes.map((n) => {
      const d = (n.data || {}) as any;
      const kind = d.kind || d.node?.kind || "unknown";
      const params = d.params || d.node?.params || {};
      const pos = n.position ? { x: n.position.x, y: n.position.y } : { x: 0, y: 0 };
      return {
        id: n.id,
        kind,
        params,
        pos,
      };
    });

    const origExtra = doc.extra && typeof doc.extra === "object" ? doc.extra : undefined;
    const existingAcp =
      origExtra?.acp && typeof origExtra.acp === "object" ? (origExtra.acp as Record<string, unknown>) : {};

    newExtra = {
      ...(origExtra || {}),
      acp: {
        ...existingAcp,
        nodes: acpSnapshotNodes,
      },
    };
  }

  // 3. Track max node id and max link id
  let maxNodeId = 0;
  for (const n of doc.nodes || []) {
    const idNum = typeof n.id === "number" ? n.id : Number(n.id);
    if (!isNaN(idNum) && idNum > maxNodeId) maxNodeId = idNum;
  }
  if (typeof doc.last_node_id === "number" && doc.last_node_id > maxNodeId) {
    maxNodeId = doc.last_node_id;
  }

  let maxLinkId = 0;
  for (const l of doc.links || []) {
    if (Array.isArray(l)) {
      const lid = Number(l[0]);
      if (!isNaN(lid) && lid > maxLinkId) maxLinkId = lid;
    }
  }
  if (typeof doc.last_link_id === "number" && doc.last_link_id > maxLinkId) {
    maxLinkId = doc.last_link_id;
  }

  // Map comfy RF nodes by their string RF id
  const comfyRfMap = new Map<string, Node<ComfyNodeData>>();
  for (const n of comfyNodes) {
    comfyRfMap.set(String(n.id), n);
  }

  // Map RF node id to numeric Comfy node id (allocate for newly added nodes)
  let anyNewNodes = false;
  const nodeNumericIdMap = new Map<string, number>();

  for (const n of comfyNodes) {
    const rawId = n.data?.raw?.id;
    const idAsNum = Number(n.id);
    const existsInDoc = (doc.nodes || []).some(
      (dn) => (rawId !== undefined && dn.id === rawId) || (!isNaN(idAsNum) && dn.id === idAsNum)
    );

    if (existsInDoc) {
      nodeNumericIdMap.set(String(n.id), rawId !== undefined ? rawId : idAsNum);
    } else {
      anyNewNodes = true;
      const newId = ++maxNodeId;
      nodeNumericIdMap.set(String(n.id), newId);
    }
  }

  // 4. Resolve Edges & Links
  const validEdges = edges.filter(
    (e) => nodeNumericIdMap.has(String(e.source)) && nodeNumericIdMap.has(String(e.target))
  );

  // Map original links in doc.links
  const origLinksList: (number | string | unknown)[][] = [];
  const origLinkById = new Map<number, (number | string | unknown)[]>();

  for (const l of doc.links || []) {
    if (Array.isArray(l)) {
      origLinksList.push(l);
      origLinkById.set(Number(l[0]), l);
    }
  }

  interface ResolvedLink {
    linkId: number;
    srcNode: number;
    srcSlot: number;
    dstNode: number;
    dstSlot: number;
    type: unknown;
    tuple: (number | string | unknown)[];
  }

  const resolvedLinks: ResolvedLink[] = [];
  const usedEdgeIds = new Set<string>();
  let anyNewLinks = false;

  // First pass: match existing doc.links in original order
  for (const origTuple of origLinksList) {
    const linkId = Number(origTuple[0]);
    const srcNode = Number(origTuple[1]);
    const srcSlot = Number(origTuple[2]);
    const dstNode = Number(origTuple[3]);
    const dstSlot = Number(origTuple[4]);

    // Find if an edge corresponds to this link
    const matchingEdge = validEdges.find((e) => {
      if (usedEdgeIds.has(e.id)) return false;
      const edgeSrc = nodeNumericIdMap.get(String(e.source));
      const edgeDst = nodeNumericIdMap.get(String(e.target));
      const edgeSrcSlot = parseSlot(e.sourceHandle, "out");
      const edgeDstSlot = parseSlot(e.targetHandle, "in");

      // Match either by explicit link id or by matching endpoint slots
      if (e.id === String(linkId)) {
        return edgeSrc === srcNode && edgeSrcSlot === srcSlot && edgeDst === dstNode && edgeDstSlot === dstSlot;
      }
      return false;
    }) ?? validEdges.find((e) => {
      if (usedEdgeIds.has(e.id)) return false;
      const edgeSrc = nodeNumericIdMap.get(String(e.source));
      const edgeDst = nodeNumericIdMap.get(String(e.target));
      const edgeSrcSlot = parseSlot(e.sourceHandle, "out");
      const edgeDstSlot = parseSlot(e.targetHandle, "in");
      return edgeSrc === srcNode && edgeSrcSlot === srcSlot && edgeDst === dstNode && edgeDstSlot === dstSlot;
    });

    if (matchingEdge) {
      usedEdgeIds.add(matchingEdge.id);
      resolvedLinks.push({
        linkId,
        srcNode,
        srcSlot,
        dstNode,
        dstSlot,
        type: origTuple[5],
        tuple: origTuple,
      });
    }
  }

  // Second pass: any remaining validEdges are new links
  for (const e of validEdges) {
    if (usedEdgeIds.has(e.id)) continue;
    usedEdgeIds.add(e.id);
    anyNewLinks = true;

    const srcNode = nodeNumericIdMap.get(String(e.source))!;
    const dstNode = nodeNumericIdMap.get(String(e.target))!;
    const srcSlot = parseSlot(e.sourceHandle, "out");
    const dstSlot = parseSlot(e.targetHandle, "in");
    const type = (e.data as any)?.linkType ?? "*";
    const newLinkId = ++maxLinkId;

    const tuple: (number | string | unknown)[] = [newLinkId, srcNode, srcSlot, dstNode, dstSlot, type];
    resolvedLinks.push({
      linkId: newLinkId,
      srcNode,
      srcSlot,
      dstNode,
      dstSlot,
      type,
      tuple,
    });
  }

  const finalLinks: (number | string | unknown)[] = resolvedLinks.map((rl) => rl.tuple);

  // Map inputs & outputs connections for each node
  const inputConnections = new Map<string, number>(); // `${nodeId}:${slot}` -> linkId
  const outputConnections = new Map<string, number[]>(); // `${nodeId}:${slot}` -> linkId[]

  for (const rl of resolvedLinks) {
    const inKey = `${rl.dstNode}:${rl.dstSlot}`;
    inputConnections.set(inKey, rl.linkId);

    const outKey = `${rl.srcNode}:${rl.srcSlot}`;
    const existingOut = outputConnections.get(outKey) || [];
    existingOut.push(rl.linkId);
    outputConnections.set(outKey, existingOut);
  }

  // 5. Update nodes: preserve existing doc.nodes order, drop deleted, append new
  const finalNodes: ComfyWfNode[] = [];
  const processedNumericIds = new Set<number>();

  for (const origNode of doc.nodes || []) {
    const origId = origNode.id;
    const rfNode = comfyRfMap.get(String(origId));

    if (!rfNode) {
      // Node was deleted from canvas -> drop
      continue;
    }

    processedNumericIds.add(origId);

    // Check pos change
    const origX = Array.isArray(origNode.pos) ? origNode.pos[0] : (origNode.pos as any)?.[0];
    const origY = Array.isArray(origNode.pos) ? origNode.pos[1] : (origNode.pos as any)?.[1];
    const posChanged = rfNode.position.x !== origX || rfNode.position.y !== origY;
    const newPos = posChanged ? [rfNode.position.x, rfNode.position.y] : origNode.pos;

    // Check size change
    let sizeChanged = false;
    let newSize = origNode.size;
    if (rfNode.data.size) {
      const origW = Array.isArray(origNode.size) ? origNode.size[0] : (origNode.size as any)?.[0];
      const origH = Array.isArray(origNode.size) ? origNode.size[1] : (origNode.size as any)?.[1];
      if (rfNode.data.size.width !== origW || rfNode.data.size.height !== origH) {
        sizeChanged = true;
        newSize = [rfNode.data.size.width, rfNode.data.size.height];
      }
    }

    // Check widgets_values change (missing key ≡ empty array at parse; keep it absent on write)
    const wvChanged = !isDeepEqual(rfNode.data.widgetsValues, origNode.widgets_values ?? []);
    const newWv = wvChanged ? [...rfNode.data.widgetsValues] : origNode.widgets_values;

    // Check properties change
    const propChanged = !isDeepEqual(rfNode.data.properties, origNode.properties);
    const newProp = propChanged ? { ...rfNode.data.properties } : origNode.properties;

    // Check mode change
    const modeChanged = rfNode.data.mode !== (origNode.mode ?? 0);
    const newMode = modeChanged ? rfNode.data.mode : origNode.mode;

    // Check title change
    const titleChanged = rfNode.data.title !== (origNode.title || origNode.type);
    const newTitle = titleChanged ? rfNode.data.title : origNode.title;

    // Check inputs link changes
    let inputsChanged = false;
    const origInputs = origNode.inputs || [];
    const newInputs = origInputs.map((inp, idx) => {
      const targetLink = inputConnections.get(`${origId}:${idx}`) ?? null;
      if (targetLink !== (inp.link ?? null)) {
        inputsChanged = true;
        return { ...inp, link: targetLink };
      }
      return inp;
    });

    // Check outputs link changes
    let outputsChanged = false;
    const origOutputs = origNode.outputs || [];
    const newOutputs = origOutputs.map((out, idx) => {
      const targetLinks = outputConnections.get(`${origId}:${idx}`) || null;
      const origLinks = out.links && out.links.length > 0 ? out.links : null;
      if (!isDeepEqual(targetLinks, origLinks)) {
        outputsChanged = true;
        return { ...out, links: targetLinks };
      }
      return out;
    });

    if (
      !posChanged &&
      !sizeChanged &&
      !wvChanged &&
      !propChanged &&
      !modeChanged &&
      !titleChanged &&
      !inputsChanged &&
      !outputsChanged
    ) {
      finalNodes.push(origNode);
    } else {
      finalNodes.push({
        ...origNode,
        pos: newPos,
        size: newSize,
        ...(newWv !== undefined ? { widgets_values: newWv } : {}),
        properties: newProp,
        mode: newMode,
        title: newTitle,
        inputs: inputsChanged ? newInputs : origNode.inputs,
        outputs: outputsChanged ? newOutputs : origNode.outputs,
      });
    }
  }

  // Append newly added nodes
  for (const rfNode of comfyNodes) {
    const numId = nodeNumericIdMap.get(String(rfNode.id))!;
    if (processedNumericIds.has(numId)) continue;
    processedNumericIds.add(numId);

    const addedInputs = (rfNode.data.inputs || []).map((inp, idx) => ({
      name: inp.name,
      type: inp.type,
      link: inputConnections.get(`${numId}:${idx}`) ?? null,
    }));

    const addedOutputs = (rfNode.data.outputs || []).map((out, idx) => {
      const targetLinks = outputConnections.get(`${numId}:${idx}`);
      return {
        name: out.name,
        type: out.type,
        links: targetLinks && targetLinks.length > 0 ? targetLinks : null,
        slot_index: idx,
      };
    });

    const addedNode: ComfyWfNode = {
      id: numId,
      type: rfNode.data.comfyType,
      pos: [rfNode.position.x, rfNode.position.y],
      size: rfNode.data.size ? [rfNode.data.size.width, rfNode.data.size.height] : undefined,
      flags: rfNode.data.raw?.flags ?? {},
      order: rfNode.data.raw?.order ?? (doc.nodes?.length ?? 0),
      mode: rfNode.data.mode ?? 0,
      title: rfNode.data.title,
      inputs: addedInputs,
      outputs: addedOutputs,
      properties: rfNode.data.properties ?? {},
      widgets_values: rfNode.data.widgetsValues ?? [],
    };

    finalNodes.push(addedNode);
  }

  const resultDoc: ComfyWorkflowDoc = {
    ...doc,
    nodes: finalNodes,
    links: finalLinks,
  };

  if (newExtra !== undefined) {
    resultDoc.extra = newExtra;
  }

  if (anyNewNodes && doc.last_node_id !== undefined) {
    resultDoc.last_node_id = Math.max(doc.last_node_id, maxNodeId);
  }
  if (anyNewLinks && doc.last_link_id !== undefined) {
    resultDoc.last_link_id = Math.max(doc.last_link_id, maxLinkId);
  }

  return resultDoc;
}

// ---------------------------------------------------------------------------
// S2: ComfyUI IO Schema Inference & Bind Helpers
// ---------------------------------------------------------------------------

/** Unique string representation of a WorkflowIOBind target. */
export function getBindKey(bind: WorkflowIOBind): string {
  if (bind.kind === "artifact") {
    return `artifact:${bind.node_id}${bind.file_index === undefined ? "" : `:${bind.file_index}`}`;
  }
  if (bind.kind === "input") {
    return `input:${bind.node_id}:${bind.slot}`;
  }
  return `widget:${bind.node_id}:${bind.widget_index}`;
}

const KNOWN_OUTPUT_TYPES = [
  "saveimage",
  "saveimagewithmetadata",
  "previewimage",
  "imagesave",
  "savevideo",
  "savewebm",
  "saveanimatedwebp",
  "saveanimatedpng",
  "vhs_videocombine",
  "videocombine",
  "saveaudio",
  "vhs_audiosave",
  "audiosave",
];

const KNOWN_PROMPT_TYPES = [
  "cliptextencode",
  "cliptextencodesdxl",
  "textmultimodal",
  "showtext|pysssss",
  "textencode",
];

const KNOWN_IMAGE_LOADER_TYPES = [
  "loadimage",
  "loadimagemask",
];

const KNOWN_AUDIO_LOADER_TYPES = [
  "loadaudio",
];

function isVideoType(typeStr: string): boolean {
  const s = (typeStr || "").toLowerCase();
  return (
    s.includes("video") ||
    s.includes("webm") ||
    s.includes("videocombine") ||
    s.includes("animate") ||
    s.includes("movie") ||
    s.includes("film")
  );
}

function isAudioType(typeStr: string): boolean {
  const s = (typeStr || "").toLowerCase();
  return s.includes("audio") || s.includes("sound") || s.includes("voice");
}

function hasDownstreamConsumers(node: ComfyWfNode, doc: ComfyWorkflowDoc): boolean {
  if (Array.isArray(node.outputs) && node.outputs.length > 0) {
    for (const out of node.outputs) {
      if (Array.isArray(out.links) && out.links.some((l) => l !== null && l !== undefined && l !== 0)) {
        return true;
      }
    }
  }
  if (Array.isArray(doc.links)) {
    for (const link of doc.links) {
      if (Array.isArray(link) && link[1] === node.id && link[3] !== undefined && link[3] !== null) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Informs the external ACP Port schema for a ComfyUI workflow.
 *
 * Deterministic inference rules:
 * - outputs: Terminal artifact nodes (SaveImage, SaveVideo, VHS_VideoCombine, etc., or
 *   heuristic: consumes IMAGE/LATENT/AUDIO and has no downstream consumers) -> bind artifact.
 * - inputs:
 *   - CLIPTextEncode / prompt text widgets -> scalar.text (bind widget)
 *   - LoadImage / LoadAudio file widgets -> material.image / material.audio (bind widget)
 *   - Unconnected internal IMAGE/AUDIO input slots -> material.* (bind input)
 *   - Advanced parameter widgets (seed, steps, cfg, width, height, batch, models) -> advanced: true,
 *     scalar.number / scalar.text (bind widget)
 * - When `previous` is provided, user overrides (expose/hide/label/type/required) are merged
 *   keyed by `getBindKey(bind)`. New nodes are added; deleted nodes are removed.
 */
export function inferIOSchema(doc: ComfyWorkflowDoc, previous?: WorkflowIOSchema): WorkflowIOSchema {
  if (!doc || !Array.isArray(doc.nodes)) {
    return { inputs: [], outputs: [] };
  }

  const rawInputs: WorkflowIOPort[] = [];
  const rawOutputs: WorkflowIOPort[] = [];
  const seenWidgetBinds = new Set<string>();

  for (const node of doc.nodes) {
    const typeLower = (node.type || "").toLowerCase();

    // 1. Detect outputs (Artifacts)
    const isKnownOutput = KNOWN_OUTPUT_TYPES.some((ot) => typeLower.includes(ot));
    const consumesMedia =
      Array.isArray(node.inputs) &&
      node.inputs.some((i) => {
        const t = (i.type || "").toUpperCase();
        return t === "IMAGE" || t === "LATENT" || t === "AUDIO";
      });
    const isHeuristicOutput = consumesMedia && !hasDownstreamConsumers(node, doc);

    if (isKnownOutput || isHeuristicOutput) {
      let outType: PortType = "material.image";
      if (isVideoType(node.type)) {
        outType = "material.video";
      } else if (isAudioType(node.type)) {
        outType = "material.audio";
      } else {
        outType = "material.image";
      }

      rawOutputs.push({
        port: `output_${node.id}`,
        label: node.title || node.type || `产物 #${node.id}`,
        type: outType,
        direction: "out",
        required: false,
        advanced: false,
        bind: { kind: "artifact", node_id: node.id },
      });
    }

    // 2. Detect inputs: Prompt text widgets
    const isPromptNode =
      KNOWN_PROMPT_TYPES.some((pt) => typeLower.includes(pt)) ||
      (node.widgets_values_named &&
        typeof node.widgets_values_named === "object" &&
        ("text" in node.widgets_values_named || "prompt" in node.widgets_values_named));

    if (isPromptNode) {
      let widgetIdx = 0;
      if (node.widgets_values_named && typeof node.widgets_values_named === "object") {
        const keys = Object.keys(node.widgets_values_named);
        if (keys.includes("text")) {
          widgetIdx = keys.indexOf("text");
        } else if (keys.includes("prompt")) {
          widgetIdx = keys.indexOf("prompt");
        }
      }
      if (widgetIdx >= 0) {
        seenWidgetBinds.add(`${node.id}:${widgetIdx}`);
        const defaultVal = Array.isArray(node.widgets_values) ? node.widgets_values[widgetIdx] : undefined;
        rawInputs.push({
          port: `prompt_${node.id}`,
          label: node.title || "提示词",
          type: "scalar.text",
          direction: "in",
          required: false,
          advanced: false,
          bind: { kind: "widget", node_id: node.id, widget_index: widgetIdx },
          ...(defaultVal !== undefined ? { default: defaultVal } : {}),
        });
      }
    }

    // 3. Detect inputs: LoadImage widgets
    if (KNOWN_IMAGE_LOADER_TYPES.some((lt) => typeLower.includes(lt))) {
      const widgetIdx = 0;
      seenWidgetBinds.add(`${node.id}:${widgetIdx}`);
      const defaultVal = Array.isArray(node.widgets_values) ? node.widgets_values[widgetIdx] : undefined;
      rawInputs.push({
        port: `image_${node.id}`,
        label: node.title || "输入图像",
        type: "material.image",
        direction: "in",
        required: false,
        advanced: false,
        bind: { kind: "widget", node_id: node.id, widget_index: widgetIdx },
        ...(defaultVal !== undefined ? { default: defaultVal } : {}),
      });
    }

    // 4. Detect inputs: LoadAudio widgets
    if (KNOWN_AUDIO_LOADER_TYPES.some((lt) => typeLower.includes(lt))) {
      const widgetIdx = 0;
      seenWidgetBinds.add(`${node.id}:${widgetIdx}`);
      const defaultVal = Array.isArray(node.widgets_values) ? node.widgets_values[widgetIdx] : undefined;
      rawInputs.push({
        port: `audio_${node.id}`,
        label: node.title || "输入音频",
        type: "material.audio",
        direction: "in",
        required: false,
        advanced: false,
        bind: { kind: "widget", node_id: node.id, widget_index: widgetIdx },
        ...(defaultVal !== undefined ? { default: defaultVal } : {}),
      });
    }

    // 5. Detect inputs: Unconnected IMAGE/AUDIO/VIDEO input slots
    if (Array.isArray(node.inputs)) {
      for (let slot = 0; slot < node.inputs.length; slot++) {
        const inp = node.inputs[slot];
        const isLinked = inp.link !== null && inp.link !== undefined && inp.link !== 0;
        if (!isLinked) {
          const it = (inp.type || "").toUpperCase();
          let portType: PortType | null = null;
          if (it === "IMAGE") {
            portType = "material.image";
          } else if (it === "AUDIO") {
            portType = "material.audio";
          } else if (it === "VIDEO") {
            portType = "material.video";
          }
          if (portType) {
            const prefix = it.toLowerCase();
            rawInputs.push({
              port: `${prefix}_in_${node.id}_${slot}`,
              label: `${node.title || node.type} ${inp.name || "Input"}`,
              type: portType,
              direction: "in",
              required: false,
              advanced: false,
              bind: { kind: "input", node_id: node.id, slot },
            });
          }
        }
      }
    }

    // 6. Detect advanced parameters (seed, steps, cfg, width, height, batch, models)
    if (node.widgets_values_named && typeof node.widgets_values_named === "object") {
      const namedEntries = Object.entries(node.widgets_values_named);
      for (let i = 0; i < namedEntries.length; i++) {
        const [key, val] = namedEntries[i];
        if (seenWidgetBinds.has(`${node.id}:${i}`)) continue;

        const k = key.toLowerCase();
        let advType: PortType | null = null;
        let advLabel = key;

        if (k.includes("seed")) {
          advType = "scalar.number";
          advLabel = "随机种子";
        } else if (k === "steps") {
          advType = "scalar.number";
          advLabel = "采样步数";
        } else if (k === "cfg" || k.includes("guidance")) {
          advType = "scalar.number";
          advLabel = "CFG 引导度";
        } else if (k === "denoise") {
          advType = "scalar.number";
          advLabel = "重绘幅度";
        } else if (k === "width") {
          advType = "scalar.number";
          advLabel = "宽度";
        } else if (k === "height") {
          advType = "scalar.number";
          advLabel = "高度";
        } else if (k.includes("batch")) {
          advType = "scalar.number";
          advLabel = "批次大小";
        } else if (k.includes("sampler")) {
          advType = "scalar.text";
          advLabel = "采样器";
        } else if (k.includes("scheduler")) {
          advType = "scalar.text";
          advLabel = "调度器";
        } else if (
          k.includes("ckpt") ||
          k.includes("checkpoint") ||
          k.includes("unet") ||
          k.includes("vae") ||
          k.includes("clip") ||
          k.includes("lora") ||
          k.includes("model")
        ) {
          advType = "scalar.text";
          advLabel = `${key} 模型`;
        }

        if (advType) {
          seenWidgetBinds.add(`${node.id}:${i}`);
          const safeKey = k.replace(/[^a-z0-9_]/g, "_");
          rawInputs.push({
            port: `${safeKey}_${node.id}`,
            label: `${node.title || node.type} ${advLabel}`,
            type: advType,
            direction: "in",
            required: false,
            advanced: true,
            bind: { kind: "widget", node_id: node.id, widget_index: i },
            ...(val !== undefined ? { default: val } : {}),
          });
        }
      }
    } else if (Array.isArray(node.widgets_values)) {
      // Fallback for nodes without widgets_values_named
      const t = typeLower;
      if (t === "ksampler" || t === "ksampleradvanced") {
        const defs: { idx: number; key: string; label: string; type: PortType }[] = [
          { idx: 0, key: "seed", label: "随机种子", type: "scalar.number" },
          { idx: 2, key: "steps", label: "采样步数", type: "scalar.number" },
          { idx: 3, key: "cfg", label: "CFG 引导度", type: "scalar.number" },
          { idx: 4, key: "sampler_name", label: "采样器", type: "scalar.text" },
          { idx: 5, key: "scheduler", label: "调度器", type: "scalar.text" },
          { idx: 6, key: "denoise", label: "重绘幅度", type: "scalar.number" },
        ];
        for (const def of defs) {
          if (def.idx < node.widgets_values.length && !seenWidgetBinds.has(`${node.id}:${def.idx}`)) {
            seenWidgetBinds.add(`${node.id}:${def.idx}`);
            const val = node.widgets_values[def.idx];
            rawInputs.push({
              port: `${def.key}_${node.id}`,
              label: `${node.title || node.type} ${def.label}`,
              type: def.type,
              direction: "in",
              required: false,
              advanced: true,
              bind: { kind: "widget", node_id: node.id, widget_index: def.idx },
              ...(val !== undefined ? { default: val } : {}),
            });
          }
        }
      } else if (t === "emptylatentimage") {
        const defs: { idx: number; key: string; label: string; type: PortType }[] = [
          { idx: 0, key: "width", label: "宽度", type: "scalar.number" },
          { idx: 1, key: "height", label: "高度", type: "scalar.number" },
          { idx: 2, key: "batch_size", label: "批次大小", type: "scalar.number" },
        ];
        for (const def of defs) {
          if (def.idx < node.widgets_values.length && !seenWidgetBinds.has(`${node.id}:${def.idx}`)) {
            seenWidgetBinds.add(`${node.id}:${def.idx}`);
            const val = node.widgets_values[def.idx];
            rawInputs.push({
              port: `${def.key}_${node.id}`,
              label: `${node.title || node.type} ${def.label}`,
              type: def.type,
              direction: "in",
              required: false,
              advanced: true,
              bind: { kind: "widget", node_id: node.id, widget_index: def.idx },
              ...(val !== undefined ? { default: val } : {}),
            });
          }
        }
      } else if (t === "checkpointloadersimple") {
        if (node.widgets_values.length > 0 && !seenWidgetBinds.has(`${node.id}:0`)) {
          seenWidgetBinds.add(`${node.id}:0`);
          const val = node.widgets_values[0];
          rawInputs.push({
            port: `ckpt_name_${node.id}`,
            label: `${node.title || node.type} Checkpoint 模型`,
            type: "scalar.text",
            direction: "in",
            required: false,
            advanced: true,
            bind: { kind: "widget", node_id: node.id, widget_index: 0 },
            ...(val !== undefined ? { default: val } : {}),
          });
        }
      } else if (t === "unetloader") {
        if (node.widgets_values.length > 0 && !seenWidgetBinds.has(`${node.id}:0`)) {
          seenWidgetBinds.add(`${node.id}:0`);
          const val = node.widgets_values[0];
          rawInputs.push({
            port: `unet_name_${node.id}`,
            label: `${node.title || node.type} UNET 模型`,
            type: "scalar.text",
            direction: "in",
            required: false,
            advanced: true,
            bind: { kind: "widget", node_id: node.id, widget_index: 0 },
            ...(val !== undefined ? { default: val } : {}),
          });
        }
      } else if (t === "vaeloader") {
        if (node.widgets_values.length > 0 && !seenWidgetBinds.has(`${node.id}:0`)) {
          seenWidgetBinds.add(`${node.id}:0`);
          const val = node.widgets_values[0];
          rawInputs.push({
            port: `vae_name_${node.id}`,
            label: `${node.title || node.type} VAE 模型`,
            type: "scalar.text",
            direction: "in",
            required: false,
            advanced: true,
            bind: { kind: "widget", node_id: node.id, widget_index: 0 },
            ...(val !== undefined ? { default: val } : {}),
          });
        }
      } else if (t === "cliploader") {
        if (node.widgets_values.length > 0 && !seenWidgetBinds.has(`${node.id}:0`)) {
          seenWidgetBinds.add(`${node.id}:0`);
          const val = node.widgets_values[0];
          rawInputs.push({
            port: `clip_name_${node.id}`,
            label: `${node.title || node.type} CLIP 模型`,
            type: "scalar.text",
            direction: "in",
            required: false,
            advanced: true,
            bind: { kind: "widget", node_id: node.id, widget_index: 0 },
            ...(val !== undefined ? { default: val } : {}),
          });
        }
      } else if (t === "loraloader") {
        if (node.widgets_values.length > 0 && !seenWidgetBinds.has(`${node.id}:0`)) {
          seenWidgetBinds.add(`${node.id}:0`);
          const val = node.widgets_values[0];
          rawInputs.push({
            port: `lora_name_${node.id}`,
            label: `${node.title || node.type} LoRA 模型`,
            type: "scalar.text",
            direction: "in",
            required: false,
            advanced: true,
            bind: { kind: "widget", node_id: node.id, widget_index: 0 },
            ...(val !== undefined ? { default: val } : {}),
          });
        }
      }
    }
  }

  // 7. Merge with `previous` schema if provided
  const prevMap = new Map<string, WorkflowIOPort>();
  if (previous) {
    for (const p of previous.inputs || []) {
      prevMap.set(getBindKey(p.bind), p);
    }
    for (const p of previous.outputs || []) {
      prevMap.set(getBindKey(p.bind), p);
    }
  }

  const mergePort = (inferred: WorkflowIOPort): WorkflowIOPort => {
    const key = getBindKey(inferred.bind);
    const prev = prevMap.get(key);
    if (!prev) return inferred;
    return {
      port: prev.port || inferred.port,
      label: prev.label || inferred.label,
      type: prev.type || inferred.type,
      direction: inferred.direction,
      required: typeof prev.required === "boolean" ? prev.required : inferred.required,
      advanced: typeof prev.advanced === "boolean" ? prev.advanced : inferred.advanced,
      bind: inferred.bind,
      default: prev.default !== undefined ? prev.default : inferred.default,
    };
  };

  const finalInputs = rawInputs.map(mergePort);
  const finalOutputs = rawOutputs.map(mergePort);

  // 8. Ensure uniqueness of port names within inputs and outputs
  const usedInputNames = new Set<string>();
  for (const port of finalInputs) {
    let name = port.port;
    let counter = 1;
    while (usedInputNames.has(name)) {
      name = `${port.port}_${counter++}`;
    }
    port.port = name;
    usedInputNames.add(name);
  }

  const usedOutputNames = new Set<string>();
  for (const port of finalOutputs) {
    let name = port.port;
    let counter = 1;
    while (usedOutputNames.has(name)) {
      name = `${port.port}_${counter++}`;
    }
    port.port = name;
    usedOutputNames.add(name);
  }

  return { inputs: finalInputs, outputs: finalOutputs };
}
