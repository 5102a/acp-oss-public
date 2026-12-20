import { z } from "zod";
import { SongMaterialIdentity } from "./song.ts";
import type { WorkflowIOSchema } from "../schemas/graph.ts";

export const MUSIC_JOB_WORKFLOW_IDS = ["yue2", "yue2_plan", "yue2_render_exact", "yue2_render_edited"] as const;
export const MusicJobWorkflowId = z.enum(MUSIC_JOB_WORKFLOW_IDS);
export type MusicJobWorkflowId = z.infer<typeof MusicJobWorkflowId>;
export const MUSIC_PLAN_ARTIFACT_ROLES = ["abc", "plan", "abc_tokens", "prefix", "config", "models", "integrity", "worker_status", "plan_bundle", "native_bundle"] as const;
export const MUSIC_AUDIO_ARTIFACT_ROLES = [...MUSIC_PLAN_ARTIFACT_ROLES, "audio", "semantic_tokens", "audio_latent", "result", "request"] as const;
export const MusicJobSpec = z.object({
  workflow_id: MusicJobWorkflowId, style: z.string().max(2000).default(""), lyrics: z.string().max(30000).default(""),
  seed: z.number().int().min(0).max(2 ** 32 - 1).default(0),
  // Absence is significant: legacy snapshots must not acquire a serialized default.
  cfg_scale: z.number().finite().min(0).max(20).optional(),
  duration_seconds: z.number().min(1).max(300).optional(),
}).strict().superRefine((value, ctx) => {
  if (value.workflow_id === "yue2_render_exact" && value.cfg_scale !== undefined)
    ctx.addIssue({ code: "custom", path: ["cfg_scale"], message: "精确计划渲染不能覆盖CFG；恢复原计划配置" });
  if (["yue2", "yue2_plan"].includes(value.workflow_id) && (!value.style.trim() || !value.lyrics.trim()))
    ctx.addIssue({ code: "custom", message: "生成与规划需要明确风格和分段歌词" });
  if (value.workflow_id === "yue2_plan" && value.duration_seconds !== undefined)
    ctx.addIssue({ code: "custom", path: ["duration_seconds"], message: "规划不交付音频，不能填写音频裁剪时长" });
  if (value.duration_seconds !== undefined && Math.abs(value.duration_seconds * 100 - Math.round(value.duration_seconds * 100)) > 1e-7)
    ctx.addIssue({ code: "custom", path: ["duration_seconds"], message: "音乐交付时长最多两位小数" });
});
export type MusicJobSpec = z.infer<typeof MusicJobSpec>;

/** Public fixed interface; array checkpoints are reports, never H3 LoadLatent objects. */
export function musicJobIOSchema(workflowId: MusicJobWorkflowId): WorkflowIOSchema {
  const render = workflowId.startsWith("yue2_render_");
  const inputs: WorkflowIOSchema["inputs"] = [
    ...(workflowId === "yue2_render_edited" ? [
      { port: "style", label: "新风格条件（留空继承原计划）", type: "scalar.text" as const, direction: "in" as const, required: false, advanced: true, default: "", bind: { kind: "widget" as const, node_id: 1, widget_index: 1 } },
      { port: "lyrics", label: "新歌词（留空继承原计划）", type: "scalar.text" as const, direction: "in" as const, required: false, advanced: true, default: "", bind: { kind: "widget" as const, node_id: 1, widget_index: 2 } },
    ] : []),
    ...(!render ? [{ port: "style", label: "音乐风格", type: "scalar.text" as const, direction: "in" as const, required: true, advanced: false, bind: { kind: "widget" as const, node_id: 1, widget_index: 1 } },
      { port: "lyrics", label: "分段歌词", type: "scalar.text" as const, direction: "in" as const, required: true, advanced: false, bind: { kind: "widget" as const, node_id: 1, widget_index: 2 } }] :
      [{ port: "plan_bundle", label: "固定原生计划包", type: "material.report" as const, direction: "in" as const, required: true, advanced: false, bind: { kind: "widget" as const, node_id: 1, widget_index: 7 } }]),
    { port: "seed", label: "固定种子", type: "scalar.number", direction: "in", required: false, advanced: false, default: 0, bind: { kind: "widget", node_id: 1, widget_index: 3 } },
    ...(workflowId === "yue2_render_edited" ? [{ port: "edited_abc", label: "新版本ABC", type: "scalar.text" as const, direction: "in" as const, required: true, advanced: false, bind: { kind: "widget" as const, node_id: 1, widget_index: 6 } }] : []),
    ...(workflowId !== "yue2_plan" ? [{ port: "duration_seconds", label: "交付截取秒数（留空保留整曲）", type: "scalar.number" as const, direction: "in" as const, required: false, advanced: false, bind: { kind: "widget" as const, node_id: 1, widget_index: 8 } }] : []),
    ...(!render ? [{ port: "cfg_scale", label: "语义CFG（实验参数，默认1）", type: "scalar.number" as const, direction: "in" as const, required: false, advanced: true, default: 1, bind: { kind: "widget" as const, node_id: 1, widget_index: 9 } }] : []),
    ...(workflowId === "yue2_render_edited" ? [{ port: "cfg_scale", label: "语义CFG（留空继承原计划）", type: "scalar.number" as const, direction: "in" as const, required: false, advanced: true, bind: { kind: "widget" as const, node_id: 1, widget_index: 9 } }] : []),
  ];
  const roles = workflowId === "yue2_plan" ? MUSIC_PLAN_ARTIFACT_ROLES : MUSIC_AUDIO_ARTIFACT_ROLES;
  const outputs: WorkflowIOSchema["outputs"] = roles.map((role, index) => ({ port: role, label: role, type: role === "audio" ? "material.audio" : role === "abc" ? "scalar.text" : "material.report", direction: "out", required: true, advanced: false, bind: { kind: "artifact", node_id: index + 2 } }));
  if (workflowId !== "yue2_plan") outputs.push({ port: "original_audio", label: "完整原始音频", type: "material.audio", direction: "out", required: true, advanced: false, bind: { kind: "artifact", node_id: roles.indexOf("audio" as never) + 2 } });
  outputs.push({ port: "manifest", label: "平台生成清单", type: "material.report", direction: "out", required: true, advanced: false, bind: { kind: "artifact", node_id: 1 } });
  return { inputs, outputs };
}

export const MusicJobInputReferences = z.object({ plan_bundle: SongMaterialIdentity.optional(), edited_abc: SongMaterialIdentity.optional() }).strict();
