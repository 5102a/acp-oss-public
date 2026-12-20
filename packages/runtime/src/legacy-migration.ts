import type { GraphEdge, GraphNode, GraphPort, ProjectGraph } from "@acp/contract";

export const LEGACY_STATIC_TYPES = [
  "material.image", "material.video", "material.audio", "material.text",
  "pipeline.t2i", "pipeline.i2i", "pipeline.edit", "pipeline.h3video",
  "stage_gate.review", "assembly.mux", "assembly.concat", "assembly.subtitle",
  "delivery.file", "delivery.douyin", "delivery.kuaishou", "delivery.xiaohongshu",
  "agent.writer", "agent.stylist", "agent.director", "agent.judge", "agent.browser",
] as const;

// A migration copy can be previewed again. Already converted V2 nodes must
// remain ordinary preserved nodes instead of appearing as unknown legacy nodes.
const V2_TYPES = new Set([
  "creative.timeline", "delivery.platform", "subject.profile", "workflow.new",
  "image.grid", "image.collage", "image.crop_resize", "image.upscale",
  "image.remove_bg", "image.erase", "image.inpaint", "image.outpaint",
  "video.frames", "video.trim", "video.extract_audio", "audio.trim",
]);

type Change = { node_id: string; from_type_id: string; to_type_id: string; status: "converted" | "preserved" | "compatibility"; note: string };
export type LegacyMigrationPreview = { source_revision: number; nodes: GraphNode[]; edges: GraphEdge[]; context_links: ProjectGraph["context_links"]; changes: Change[]; warnings: string[]; counts: { source: number; converted: number; preserved: number; compatibility: number } };
const port = (name: string, kind: GraphPort["kind"], direction: GraphPort["direction"], required = false): GraphPort => ({ name, kind, direction, required });
const input = (name: string, kind: GraphPort["kind"], required = false) => port(name, kind, "in", required);
const output = (name: string, kind: GraphPort["kind"]) => port(name, kind, "out");
const timelinePorts = (...inputs: GraphPort[]): GraphPort[] => [...inputs, output("video", "material.video"), output("timeline", "material.timeline")];
const oldType = (node: GraphNode): string => String(node.params.type_id ?? (node.kind === "pipeline" ? `pipeline.${node.pipeline_id ?? ""}` : ""));

/** Pure, non-destructive conversion preview. Source graph and its run history are never edited. */
export function previewLegacyMigration(graph: ProjectGraph): LegacyMigrationPreview {
  const warnings: string[] = [];
  const changes: Change[] = [];
  const portNames = new Map<string, { in: Record<string, string>; out: Record<string, string> }>();
  const nodes = graph.nodes.map((source): GraphNode => {
    const from = oldType(source);
    let node: GraphNode = structuredClone(source);
    let status: Change["status"] = "preserved";
    let note = "原节点语义与 V2 一致，保留 ID、参数和端口";
    const remap = { in: {} as Record<string, string>, out: {} as Record<string, string> };
    if (from === "material.video" && source.params.role === "reference_image") {
      node = { ...node, params: { ...node.params, role: "reference_video", migrated_from_type_id: from } };
      status = "converted";
      note = "修正旧视频素材的错误角色标识";
    } else if (["pipeline.t2i", "pipeline.i2i", "pipeline.edit", "pipeline.h3video"].includes(from)) {
      const mode = { "pipeline.t2i": "text_to_image", "pipeline.i2i": "image_to_image", "pipeline.edit": "image_edit", "pipeline.h3video": "first_frame_to_video" }[from]!;
      const video = from === "pipeline.h3video";
      node = { ...node, kind: "material", params: { ...node.params, type_id: video ? "material.video" : "material.image", mode, migrated_from_type_id: from, legacy_pipeline_id: source.pipeline_id ?? null }, profile_ref: source.profile_ref ?? String(source.params.profile_ref ?? (video ? "video.h3.standard" : "krea.turbo")) };
      status = "converted";
      note = `旧生成引擎合入${video ? "视频" : "图片"}节点的 ${mode} 模式，原 profile_ref、参数和端口保留`;
    } else if (from === "stage_gate.review" && source.ports.some((entry) => entry.name === "input_image" || entry.name === "output_image")) {
      node = { ...node, params: { ...node.params, policy: "require_human", min_score: 80, type_id: "stage_gate.review", migrated_from_type_id: from, migration_requires_judge: true }, ports: [input("report", "scalar.text", true), input("candidate", "material.any", true), output("accepted_image", "material.image"), output("accepted_video", "material.video"), output("accepted_audio", "material.audio"), output("record", "scalar.text")] };
      remap.in.input_image = "candidate";
      remap.out.output_image = "accepted_image";
      status = "converted";
      note = "旧图片门禁升级为 Judge 报告门禁；须补连 report 才可运行";
      warnings.push(`${source.title} (${source.id})：缺少 Judge 报告输入，迁移副本不会自动放行。`);
    } else if (["assembly.mux", "assembly.concat", "assembly.subtitle"].includes(from)) {
      const clipBase = source.id.replace(/[^\w-]/g, "_");
      const connected = (name: string) => graph.edges.some((edge) => edge.to_node === source.id && edge.to_port === name);
      const tracks = from === "assembly.mux"
        ? [{ id: "v1", kind: "video", clips: [{ id: `${clipBase}_video`, source_port: "video" }] }, { id: "a1", kind: "audio", clips: [{ id: `${clipBase}_audio`, source_port: "audio" }] }]
        : from === "assembly.concat"
          ? [{ id: "v1", kind: "video", clips: [{ id: `${clipBase}_video_1`, source_port: "video_1" }, ...(connected("video_2") ? [{ id: `${clipBase}_video_2`, source_port: "video_2" }] : [])] }]
          : [{ id: "v1", kind: "video", clips: [{ id: `${clipBase}_video`, source_port: "video" }] }, ...(connected("subtitle") ? [{ id: "s1", kind: "subtitle", clips: [{ id: `${clipBase}_subtitle`, source_port: "subtitle" }] }] : [])];
      const inPorts = source.ports.filter((entry) => entry.direction === "in");
      node = { ...node, kind: "assembly", params: { ...node.params, type_id: "creative.timeline", tracks, migrated_from_type_id: from }, ports: timelinePorts(...inPorts) };
      remap.out.output = "video";
      status = "converted";
      note = "后期步骤转为可编辑时间线轨道；原具名输入与连线保留";
    } else if (from === "delivery.file") {
      const hasVideo = graph.edges.some((edge) => edge.to_node === source.id && edge.to_port === "video");
      const hasImage = graph.edges.some((edge) => edge.to_node === source.id && edge.to_port === "image");
      if (hasVideo && !hasImage) {
        node = { ...node, kind: "assembly", params: { ...node.params, type_id: "creative.timeline", tracks: [{ id: "v1", kind: "video", clips: [{ id: `${source.id.replace(/[^\w-]/g, "_")}_video`, source_port: "video" }] }], migrated_from_type_id: from }, ports: timelinePorts(input("video", "material.video", true)) };
        status = "converted";
        note = "旧视频文件导出改由时间线渲染和下载承接";
      } else {
        status = "compatibility";
        note = "图片文件导出或无输入的旧节点暂留兼容视图，需人工选定时间线/素材";
        warnings.push(`${source.title} (${source.id})：文件导出输入不唯一，保留旧节点避免误转换。`);
      }
    } else if (["delivery.douyin", "delivery.kuaishou", "delivery.xiaohongshu"].includes(from)) {
      const platform = from.slice("delivery.".length);
      node = { ...node, kind: "delivery", params: { ...node.params, type_id: "delivery.platform", platforms: [platform], mode: "draft", migrated_from_type_id: from }, ports: [input("video", "material.video", false), input("image", "material.image", false), output("receipt", "material.report")] };
      status = "converted";
      note = `原 ${platform} 目标保留为单一平台草稿；发布须另行确认`;
      warnings.push(`${source.title} (${source.id})：平台草稿/发布需真实账号授权与最终确认；迁移本身不会发布。`);
    } else if (from === "agent.browser" && !source.ports.some((entry) => entry.name === "candidates")) {
      node = { ...node, params: { ...node.params, migrated_from_type_id: from }, ports: [input("target_url", "scalar.text", false), output("candidates", "scalar.text"), output("media_image", "material.image"), output("media_video", "material.video")] };
      status = "converted";
      note = "采集 Agent 增加候选清单输出，目标文本改为可选";
    } else if (!LEGACY_STATIC_TYPES.includes(from as typeof LEGACY_STATIC_TYPES[number]) && !V2_TYPES.has(from) && source.kind !== "workflow") {
      status = "compatibility";
      note = "未识别的旧类型保持原状，由兼容视图承载";
      warnings.push(`${source.title} (${source.id})：未知类型 ${from}，未自动转换。`);
    }
    portNames.set(source.id, remap);
    changes.push({ node_id: source.id, from_type_id: from, to_type_id: String(node.params.type_id ?? from), status, note });
    return node;
  });
  const edges = graph.edges.map((source) => {
    const from = portNames.get(source.from_node)?.out[source.from_port] ?? source.from_port;
    const to = portNames.get(source.to_node)?.in[source.to_port] ?? source.to_port;
    return { ...source, from_port: from, to_port: to };
  });
  return { source_revision: graph.revision, nodes, edges, context_links: graph.context_links ?? [], changes, warnings, counts: { source: graph.nodes.length, converted: changes.filter((entry) => entry.status === "converted").length, preserved: changes.filter((entry) => entry.status === "preserved").length, compatibility: changes.filter((entry) => entry.status === "compatibility").length } };
}
