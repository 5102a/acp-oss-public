import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DRAMA_EPISODE_EDIT_SCHEMA, DRAMA_SOP_STAGES, GraphNode, GraphPatch, SopStageProducerConfig, portsForNodeConfig, type DramaSopStage, type DramaSegmentGrid } from "@acp/contract";

/**
 * Instantiates templates/generic-drama-graph.json for one grid (plan section 9.1, `brief.graph`). The template is a generic creative graph without anything that belongs to one
 * story; the grid (segment ids and frame counts), the episode length and the brief's aspect (the delivery frame) are the only inputs. The graph names no cloud workflow, model or asset: those
 * live in the frozen execution profile of the stage (`cloud_plan`), which is why a later phase can add the A1, S1 and V1 plans without touching the graph or the Bible lock.
 */
interface TemplateStage { stage: string; title: string; max_output_tokens: number; segment_ids?: boolean; segment_frames?: boolean; render_config?: boolean; episode_duration_sec?: boolean; segment_shape?: "two_hander_v1"; episode_edit?: boolean }
interface Template {
  schema: "acp-generic-drama-graph-v1"; note: string; node_prefix: string;
  seed: { title: string }; reference_index: { title: string; text: string };
  render: { audio_mode: "h3_native" | "post_dub" | "silent"; output_width: number; output_height: number; fps: number };
  stages: TemplateStage[];
  edges: Array<{ suffix: string; from: string; from_port: string; to: string; to_port: string }>;
  context_links: { to: string; default_port: string; port_by_stage: Record<string, string> };
}

let cached: Template | null = null;
export function loadGenericDramaTemplate(): Template {
  if (!cached) {
    const value = JSON.parse(readFileSync(fileURLToPath(new URL("./templates/generic-drama-graph.json", import.meta.url)), "utf8")) as Template;
    if (value.schema !== "acp-generic-drama-graph-v1" || !Array.isArray(value.stages) || value.stages.length !== DRAMA_SOP_STAGES.length - 1
      || value.stages.some(s => !(DRAMA_SOP_STAGES as readonly string[]).includes(s.stage) || s.stage === "B0")) throw new Error("GENERIC_DRAMA_GRAPH_TEMPLATE_INVALID");
    cached = value;
  }
  return cached;
}

export function dramaNodeId(stage: DramaSopStage | "seed"): string { return `${loadGenericDramaTemplate().node_prefix}-${stage}`; }
export const DRAMA_SEED_NODE_ID = "drama-seed";

/**
 * The one delivery size of a brief's aspect (the user's choice in the wizard): portrait 9:16 is 576x1024, landscape 16:9 is 1024x576 — the same frame in both cases, turned. The
 * three-reference storyboard template (s1Geometry) and the H3 shot graphs take both. The graph's render config and the project baseline must name the same preset, so both read it here.
 */
export type DramaAspect = "9:16" | "16:9";
export const DRAMA_FRAME_PRESETS: Record<DramaAspect, { name: string; output_width: number; output_height: number }> = {
  "9:16": { name: "drama-portrait", output_width: 576, output_height: 1024 },
  "16:9": { name: "drama-landscape", output_width: 1024, output_height: 576 },
};

/** The render config a brief's aspect freezes into the graph's P1, R1 and E1 nodes and into the baseline's size preset. Pure. */
export function dramaFrameOf(aspect: DramaAspect | undefined): { name: string; output_width: number; output_height: number } {
  return DRAMA_FRAME_PRESETS[aspect ?? "9:16"];
}

export interface GenericDramaGraphInput {
  grid: DramaSegmentGrid;
  episode_seconds: number;
  /** The registered synopsis (structured-data, text/markdown). */
  seed_material_id: string;
  /** The brief's aspect; absent means the v1 portrait frame (9:16), so a caller written before 16:9 keeps its graph. */
  aspect?: DramaAspect;
}

/** The patch that builds the whole creative graph on an empty one (base revision 0). Pure. */
export function buildGenericDramaGraphPatch(input: GenericDramaGraphInput): GraphPatch {
  const t = loadGenericDramaTemplate(), frame = dramaFrameOf(input.aspect);
  const render = { audio_mode: t.render.audio_mode, delivery: { output_width: frame.output_width, output_height: frame.output_height, fps: t.render.fps } };
  const nodes: GraphNode[] = [];
  const seedConfig = { text: "", text_format: "markdown", skill_ids: [] };
  nodes.push(GraphNode.parse({ id: dramaNodeId("seed"), kind: "material", title: t.seed.title, type_id: "material.text", config_version: 1, config: seedConfig,
    params: { type_id: "material.text", ...seedConfig }, ports: portsForNodeConfig("material.text", seedConfig), material_id: input.seed_material_id }));
  const refConfig = { text: t.reference_index.text, text_format: "markdown", skill_ids: [] };
  nodes.push(GraphNode.parse({ id: dramaNodeId("B0"), kind: "material", title: t.reference_index.title, type_id: "material.text", config_version: 1, config: refConfig,
    params: { type_id: "material.text", ...refConfig }, ports: portsForNodeConfig("material.text", refConfig) }));
  for (const entry of t.stages) {
    const maxOutputTokens = entry.stage === "P1" && input.grid.segment_ids.length >= 16
      ? Math.min(32000, Math.max(entry.max_output_tokens, input.grid.segment_ids.length * 1500))
      : entry.max_output_tokens;
    const config = SopStageProducerConfig.parse({ stage: entry.stage, max_output_tokens: maxOutputTokens,
      ...(entry.render_config ? { render_config: render } : {}), ...(entry.segment_ids ? { segment_ids: input.grid.segment_ids } : {}),
      ...(entry.segment_frames ? { segment_frames: input.grid.segment_frames } : {}), ...(entry.episode_duration_sec ? { episode_duration_sec: input.episode_seconds } : {}),
      ...(entry.segment_shape ? { segment_shape: entry.segment_shape } : {}), ...(entry.episode_edit ? { episode_edit: DRAMA_EPISODE_EDIT_SCHEMA } : {}) });
    nodes.push(GraphNode.parse({ id: dramaNodeId(entry.stage as DramaSopStage), kind: "tool", title: entry.title, type_id: "tool.sop.stage_producer", config_version: 1, config,
      params: { type_id: "tool.sop.stage_producer", ...config }, ports: portsForNodeConfig("tool.sop.stage_producer", config) }));
  }
  const edges = t.edges.map(e => ({ id: `${t.node_prefix}-${e.suffix}`, from_node: e.from === "seed" ? dramaNodeId("seed") : dramaNodeId(e.from as DramaSopStage), from_port: e.from_port,
    to_node: dramaNodeId(e.to as DramaSopStage), to_port: e.to_port }));
  const links = DRAMA_SOP_STAGES.filter(stage => stage !== t.context_links.to).map(stage => ({ id: `${t.node_prefix}-${stage}-actual-reference`, from_node: dramaNodeId(stage),
    from_port: t.context_links.port_by_stage[stage] ?? t.context_links.default_port, to_node: dramaNodeId(t.context_links.to as DramaSopStage) }));
  return GraphPatch.parse({ base_revision: 0, ops: [...nodes.map(node => ({ op: "add_node" as const, node })), ...edges.map(edge => ({ op: "add_edge" as const, edge })),
    ...links.map(link => ({ op: "add_context_link" as const, link }))], note: `autopilot generic drama graph: ${input.grid.segment_ids.length} segments, ${input.episode_seconds} s` });
}
