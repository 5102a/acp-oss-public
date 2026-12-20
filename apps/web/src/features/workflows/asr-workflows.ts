import type { GraphPort } from "@acp/contract";
import type { WorkflowLibraryDetail } from "@acp/contract/workflows";

/** Menu handles only: actual IO binds and documents come from Runtime on import. */
const menuPorts = (source: "material.audio" | "material.video", subtitle: boolean): GraphPort[] => [
  { name: "media", kind: source, direction: "in", required: true },
  { name: "text", kind: "scalar.text", direction: "out", required: false },
  { name: "transcript_json", kind: "scalar.text", direction: "out", required: false },
  ...(subtitle ? [{ name: "srt", kind: "material.subtitle", direction: "out", required: false } as GraphPort] : []),
];

export const ASR_WORKFLOWS = [
  { id: "r2t2_transcribe_audio", logicalId: "r2t2_transcribe", category: "语音转写", name: "语音转写（音频）", description: "R2T2 识别音频，支持上下文和热词，输出文本与真实分段时间信息（近似时间，需校对）", ports: menuPorts("material.audio", false) },
  { id: "r2t2_transcribe_video", logicalId: "r2t2_transcribe", category: "语音转写", name: "语音转写（视频）", description: "R2T2 识别视频音轨，支持上下文和热词，输出文本与真实分段时间信息（近似时间，需校对）", ports: menuPorts("material.video", false) },
  { id: "r2t2_subtitle_audio", logicalId: "r2t2_subtitle_srt", category: "字幕生成", name: "SRT 字幕生成（音频）", description: "R2T2 识别音频并生成 SRT，支持上下文、热词和字幕断句；分段时间需校对", ports: menuPorts("material.audio", true) },
  { id: "r2t2_subtitle_video", logicalId: "r2t2_subtitle_srt", category: "字幕生成", name: "SRT 字幕生成（视频）", description: "R2T2 识别视频音轨并生成 SRT，支持上下文、热词和字幕断句；分段时间需校对", ports: menuPorts("material.video", true) },
] as const;

export type AsrLibraryClient = {
  importR2T2Workflow(projectId: string, builtinId: string): Promise<WorkflowLibraryDetail>;
};
const pending = new Map<string, Promise<WorkflowLibraryDetail>>();

/** Runtime owns preset identity, version and reuse. Concurrent clicks share one request. */
export async function ensureAsrWorkflow(client: AsrLibraryClient, projectId: string, builtinId: string): Promise<WorkflowLibraryDetail> {
  if (!ASR_WORKFLOWS.some((entry) => entry.id === builtinId)) throw new Error(`未知语音识别工作流：${builtinId}`);
  const key = `${projectId}:${builtinId}`;
  if (pending.has(key)) return pending.get(key)!;
  const operation = client.importR2T2Workflow(projectId, builtinId);
  pending.set(key, operation);
  try { return await operation; } finally { pending.delete(key); }
}
