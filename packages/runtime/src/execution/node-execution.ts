import { PlatformError, type GraphNode } from "@acp/contract";
import { MIDI_MIMES, SAFETENSORS_MIME, MUSIC_PLAN_BUNDLE_MIME, MUSIC_NATIVE_BUNDLE_MIME, NUMERIC_NPY_MIME, validateWorkflowArtifact } from "@acp/adapter-comfyui";

/** The byte-level boundary between execution families and graph persistence. */
export type PortMaterial = { material_id: string; mime_type: string; bytes: Buffer };
export type NodeArtifact = { bytes: Buffer; mime: string; metadata?: Record<string, unknown> };
export type NodeOutputs = Record<string, NodeArtifact>;

export function expectedMaterialType(portKind: string): string | null {
  if (portKind === "material.image" || portKind === "material.mask") return "image";
  if (portKind === "material.video") return "video";
  if (portKind === "material.audio") return "audio";
  if (portKind === "material.latent") return "latent";
  if (portKind === "material.report") return "structured-data";
  if (portKind === "scalar.text") return "text";
  if (portKind === "material.subtitle") return "subtitle";
  if (portKind === "material.timeline") return "timeline";
  if (portKind === "material.subject") return "subject";
  return null;
}

export function materialMimeMatches(mime: string, kind: string): boolean {
  if (kind === "latent") return mime === SAFETENSORS_MIME;
  if (kind === "structured-data") return mime.includes("json") || mime.startsWith("text/") || MIDI_MIMES.has(mime) || [MUSIC_PLAN_BUNDLE_MIME, MUSIC_NATIVE_BUNDLE_MIME, NUMERIC_NPY_MIME, "application/vnd.acp.t8-plan-only.plan+zip", "application/vnd.acp.normal-yue2-v169.plan+zip", "application/vnd.acp.normal-yue2-v169.native+zip"].includes(mime);
  if (kind === "subtitle") return ["application/x-subrip", "application/srt", "text/srt", "text/vtt", "text/plain"].includes(mime);
  if (kind === "audio" && MIDI_MIMES.has(mime)) return false;
  if (kind === "text") return mime.startsWith("text/") || mime.includes("json");
  if (kind === "timeline") return mime === "application/vnd.acp.timeline+json";
  if (kind === "subject") return mime === "application/vnd.acp.subject+json";
  return mime.startsWith(`${kind}/`);
}

function validMediaSignature(item: NodeArtifact): boolean {
  const ascii = (start: number, end: number) => item.bytes.subarray(start, end).toString("ascii");
  if (item.mime === "image/png") return item.bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (item.mime === "image/jpeg") return item.bytes[0] === 255 && item.bytes[1] === 216;
  if (item.mime === "image/webp") return ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP";
  if (item.mime === "video/mp4" || item.mime === "audio/mp4") return ascii(4, 8) === "ftyp";
  if (item.mime === "audio/wav") return ascii(0, 4) === "RIFF" && ascii(8, 12) === "WAVE";
  if (item.mime === "audio/flac") return ascii(0, 4) === "fLaC";
  return true;
}

/** Inspect every family before any material or lineage can be committed. */
export function inspectNodeOutputs(node: GraphNode, outputs: NodeOutputs): Array<[string, NodeArtifact]> {
  const entries = Object.entries(outputs);
  if (!entries.length) throw new PlatformError("TASK_NOT_RUNNABLE", `${node.title} 未生成任何文件`, "检查执行参数和输入素材。", 422);
  for (const port of node.ports.filter((entry) => entry.direction === "out" && entry.required)) {
    if (!Object.hasOwn(outputs, port.name)) {
      throw new PlatformError("GRAPH_INVALID", `${node.title} 缺少必填输出 ${port.name}`, "检查执行器的输出契约。", 502);
    }
  }
  for (const [port, item] of entries) {
    const declared = node.ports.find((entry) => entry.direction === "out" && entry.name === port);
    if (!declared || typeof item?.mime !== "string" || !materialMimeMatches(item.mime, expectedMaterialType(declared.kind) ?? item.mime.split("/")[0]!)) {
      throw new PlatformError("GRAPH_INVALID", `${node.title} 的 ${port} 产物与输出端口类型不符`, "检查执行器的输出契约。", 500);
    }
    if (!Buffer.isBuffer(item.bytes) || !item.bytes.length) {
      throw new PlatformError("GRAPH_INVALID", `${node.title} 的 ${port} 没有真实文件内容`, "检查执行器下载、渲染或文本生成结果。", 502);
    }
    if (!validMediaSignature(item)) {
      throw new PlatformError("GRAPH_INVALID", `${node.title} 的 ${port} 文件内容与 ${item.mime} 不符`, "检查真实文件的格式和下载结果。", 502);
    }
    if (item.mime === "application/octet-stream" || /pickle|pytorch/i.test(item.mime)) throw new PlatformError("GRAPH_INVALID", "产物缺少明确的安全文件格式", "声明并校验 safetensors、MIDI 或受支持媒体格式；不支持 pickle。", 502);
    if (item.mime === SAFETENSORS_MIME || MIDI_MIMES.has(item.mime) || [MUSIC_PLAN_BUNDLE_MIME, MUSIC_NATIVE_BUNDLE_MIME, NUMERIC_NPY_MIME].includes(item.mime)) {
      const validation = validateWorkflowArtifact(item.bytes, item.mime);
      if (declared.kind === "material.latent" && !(validation as { comfy_latent?: boolean }).comfy_latent) throw new PlatformError("GRAPH_INVALID", "latent 产物缺少原生 latent_tensor", "使用可由原生 LoadLatent 消费的 SaveLatent 文件。", 502);
    }
  }
  return entries;
}
