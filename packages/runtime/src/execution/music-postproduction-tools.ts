import { createHash } from "node:crypto";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { NODE_DEFINITIONS, PlatformError, type GraphNode } from "@acp/contract";
import type { NodeOutputs, PortMaterial } from "./node-execution.ts";
import { makeListeningCopy, mixMasterMusicStems, separateMusicStems, type AudioSource } from "../media/music-postproduction.ts";
import { instrumentalScore } from '../music/instrumental-score.ts';

export const MUSIC_POSTPRODUCTION_TOOL_TYPES: ReadonlySet<string> = new Set(["tool.audio.separate_stems", "tool.audio.mix_master", "tool.audio.listening_copy", "tool.music.instrumental_score"]);
type PostproductionType = "tool.audio.separate_stems" | "tool.audio.mix_master" | "tool.audio.listening_copy";

/** Effective node params through the contract schema: absent values take the frozen post-production defaults. */
export function musicPostproductionConfig<T extends PostproductionType>(typeId: T, node: GraphNode): Record<string, any> {
  const schema = NODE_DEFINITIONS[typeId].config_schema;
  const raw = Object.fromEntries(Object.keys(schema.shape).filter((key) => node.params[key] !== undefined && node.params[key] !== null).map((key) => [key, node.params[key]]));
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join(".") || "config"}: ${issue.message}`).join("；");
    throw new PlatformError("VALIDATION_FAILED", `${node.title} 参数无效：${issues.slice(0, 240)}`, "修改节点参数后重试。", 400);
  }
  return JSON.parse(JSON.stringify(parsed.data)) as Record<string, any>;
}

/** Node glue for the three Runtime music post-production tools. Every product is returned for the shared output commit. */
export async function executeMusicPostproductionTool(typeId: string, node: GraphNode, inputs: Record<string, PortMaterial>, context: { workDir: string; inputPath: (port: string) => string; signal: AbortSignal }): Promise<NodeOutputs> {
  if (typeId === 'tool.music.instrumental_score') {
    context.signal.throwIfAborted();
    if (!inputs.abc?.mime_type.startsWith('text/')) throw new PlatformError('VALIDATION_FAILED', '器乐转换需要原始ABC文本', '连接模型写谱的原始ABC。', 422);
    const converted = instrumentalScore(inputs.abc.bytes.toString('utf8'));
    return { abc: { bytes: Buffer.from(converted.abc), mime: 'text/plain', metadata: { adapter: 'yue2-instrumental-transfer', ...converted.report } },
      report: { bytes: Buffer.from(JSON.stringify(converted.report)), mime: 'application/json', metadata: { adapter: 'yue2-instrumental-transfer' } } };
  }
  const source = (port: string): AudioSource => {
    const path = context.inputPath(port);
    return { path, sha256: createHash("sha256").update(inputs[port]!.bytes).digest("hex"), material_id: inputs[port]!.material_id };
  };
  const reportArtifact = (report: Record<string, unknown>, adapter: string, sources: Record<string, string>) => ({
    bytes: Buffer.from(JSON.stringify(report, null, 2), "utf8"), mime: "application/json",
    metadata: { adapter, schema: report.schema, source_material_ids: sources, requires_review: true, business_stage3_approved: false },
  });
  if (typeId === "tool.audio.separate_stems") {
    const params = musicPostproductionConfig(typeId, node);
    const audio = source("audio");
    const { retain_raw_stems, ...effective } = params;
    const result = await separateMusicStems({ source: audio, workDir: context.workDir, signal: context.signal, params: effective as Parameters<typeof separateMusicStems>[0]['params'], retainRawStems: retain_raw_stems });
    const adapter = `demucs.htdemucs.${params.device ?? 'cpu'}`;
    const stem = (role: "vocal" | "instrumental" | 'vocal_raw' | 'instrumental_raw') => ({ bytes: result[role]!.bytes, mime: "audio/wav", metadata: {
      adapter, schema: result.report.schema, stem_role: role, source_material_id: audio.material_id, source_sha256: audio.sha256,
      receipt_schema: result.report.receipt.schema, ...result[role]!.facts, source_kind: "model_separated_not_native_recording", listening_review: "pending", requires_review: true } });
    return { vocal: stem("vocal"), instrumental: stem("instrumental"), ...(retain_raw_stems ? { vocal_raw: stem('vocal_raw'), instrumental_raw: stem('instrumental_raw') } : {}),
      report: reportArtifact(result.report, adapter, { audio: audio.material_id }) };
  }
  if (typeId === "tool.audio.mix_master") {
    const params = musicPostproductionConfig(typeId, node);
    const original = source("original_audio"), vocal = source("vocal"), instrumental = source("instrumental");
    const result = await mixMasterMusicStems({ original, vocal, instrumental, mix: params.mix, master: params.master, workDir: context.workDir, signal: context.signal });
    const sources = { original_audio: original.material_id, vocal: vocal.material_id, instrumental: instrumental.material_id };
    const audio = (port: "master" | "mix" | "mix_float") => ({ bytes: result[port].bytes, mime: "audio/wav", metadata: {
      adapter: "stem_mix_master.py", schema: result.report.schema, output_role: port, source_material_ids: sources, receipt_schema: result.report.receipt.schema,
      ...result[port].facts, ...(port === "master" ? { master_measurement: result.report.master_measurement, normalization_type: result.report.normalization_type } : {}),
      listening_review: "pending", requires_review: true, business_stage3_approved: false } });
    return { master: audio("master"), mix: audio("mix"), mix_float: audio("mix_float"), report: reportArtifact(result.report, "stem_mix_master.py", sources) };
  }
  if (typeId === "tool.audio.listening_copy") {
    musicPostproductionConfig(typeId, node);
    const audio = source("audio");
    const result = await makeListeningCopy({ inPath: audio.path, outPath: join(context.workDir, "listening-copy.flac"), signal: context.signal });
    if (result.report.source_sha256 !== audio.sha256) throw new PlatformError("TASK_NOT_RUNNABLE", "收听副本输入与素材字节不一致", "重新运行节点。", 409);
    // No report port: the duration/size verification travels with the copy itself in its material metadata.
    const bytes = readFileSync(result.path);
    if (createHash("sha256").update(bytes).digest("hex") !== result.report.output_sha256) throw new PlatformError("TASK_NOT_RUNNABLE", "收听副本文件在核验后变化", "重新运行节点。", 409);
    return { audio: { bytes, mime: "audio/flac", metadata: { adapter: "ffmpeg", source_material_id: audio.material_id, ...result.report } } };
  }
  throw new PlatformError("ADAPTER_UNAVAILABLE", `${node.title} 没有本地确定性执行器`, "选择已支持的本地媒体工具。", 503);
}
