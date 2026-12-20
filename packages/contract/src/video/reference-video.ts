import { z } from "zod";

export const ReferenceLayers = ["timeline", "camera", "composition", "actions", "transitions", "text_timing", "text_content", "audio_timing", "audio_style", "visuals", "props_function", "props_visual", "product_brand", "narrative"] as const;
const Policy = z.enum(["preserve", "adapt", "replace", "omit"]);
const Time = z.number().finite().nonnegative();
const Description = z.string().min(1).nullable();
const Identity = z.object({ reference: z.string().min(1), sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict();

/** A declared observation is evidence metadata, never proof of model adherence. */
export const ReferenceVideoContract = z.object({
  schema_version: z.literal(1),
  mode: z.enum(["deconstruct_only", "deconstruct_and_prompt", "selective_remix", "visual_remix_locked", "free_rebuild"]),
  user_constraints: z.string().min(1),
  free_rebuild_authorized: z.boolean().default(false),
  source: z.object({
    evidence: z.enum(["video", "prompt_only", "transcript_only", "mixed"]),
    asset: Identity,
    observations: z.array(Identity).default([]),
  }).strict(),
  duration_seconds: Time.positive().nullable(),
  coverage: z.enum(["full", "excerpt", "untimed"]),
  policy: z.object(Object.fromEntries(ReferenceLayers.map(layer => [layer, Policy])) as Record<typeof ReferenceLayers[number], typeof Policy>).strict(),
  segments: z.array(z.object({
    segment_id: z.string().min(1), shot_id: z.string().min(1),
    start_seconds: Time.nullable(), end_seconds: Time.nullable(),
    camera: Description, composition: Description, action: Description,
    visuals: Description, transition: Description, text: Description, audio: Description,
    narrative_function: Description,
    confidence: z.enum(["high", "medium", "low"]),
    observation_refs: z.array(z.string().min(1)).default([]),
    policy: z.partialRecord(z.enum(ReferenceLayers), Policy).prefault({}),
  }).strict()).min(1),
  unknowns: z.array(z.string().min(1)),
}).strict().superRefine((data, ctx) => {
  const error = (message: string, path: (string | number)[] = []) => ctx.addIssue({ code: z.ZodIssueCode.custom, message, path });
  const video = ["video", "mixed"].includes(data.source.evidence);
  if (video && !data.source.observations.length) error("视频观察须引用真实帧/播放/试听证据文件；声明不等于已审查", ["source", "observations"]);
  if (data.mode === "free_rebuild" && !data.free_rebuild_authorized) error("自由重构须有用户明确授权", ["free_rebuild_authorized"]);
  const locked = ["timeline", "camera", "composition", "actions", "transitions", "audio_timing"] as const;
  if (data.mode === "visual_remix_locked") for (const layer of locked) {
    if (data.policy[layer] !== "preserve") error(`锁定拍法模式须保留${layer}，部分保留使用selective_remix`, ["policy", layer]);
  }
  if (data.coverage !== "untimed" && data.duration_seconds === null) error("有时码的拆解须记录实测或文本声明时长", ["duration_seconds"]);
  if (video && data.coverage === "untimed") error("未取得视频时码时应记录为文本证据，不能声称完整视频拆解", ["coverage"]);
  const ids = new Set<string>(), observations = new Set(data.source.observations.map(item => item.reference));
  let previousEnd = 0;
  for (const [index, segment] of data.segments.entries()) {
    const path = ["segments", index];
    if (ids.has(segment.segment_id)) error("segment_id不可重复；同一长镜头可共享shot_id", [...path, "segment_id"]);
    ids.add(segment.segment_id);
    if (data.coverage === "untimed") {
      if (segment.start_seconds !== null || segment.end_seconds !== null) error("无时间证据时用null，不能编造时码", path);
    } else if (segment.start_seconds === null || segment.end_seconds === null || segment.end_seconds <= segment.start_seconds) error("起止时间须有效且结束晚于开始", path);
    else {
      if (segment.start_seconds < previousEnd - 1e-8) error("拆解片段不可重叠或倒序", path);
      if (data.coverage === "full" && Math.abs(segment.start_seconds - previousEnd) > 1e-8) error("完整拆解不可漏段", path);
      if (data.duration_seconds !== null && segment.end_seconds > data.duration_seconds + 1e-8) error("片段越过来源时长", path);
      previousEnd = segment.end_seconds;
    }
    if (video && !segment.observation_refs.length) error("每段视频观察须关联证据", [...path, "observation_refs"]);
    for (const reference of segment.observation_refs) if (!observations.has(reference)) error("观察引用未登记", [...path, "observation_refs"]);
    if (data.mode === "visual_remix_locked") for (const layer of locked) if (segment.policy[layer] && segment.policy[layer] !== "preserve") error("局部策略不能解除锁定拍法；改用selective_remix", [...path, "policy", layer]);
    for (const field of ["camera", "composition", "action", "visuals", "transition", "text", "audio", "narrative_function"] as const) {
      if (segment[field] === null && !data.unknowns.includes(`${segment.segment_id}.${field}`)) error("未知字段须登记到unknowns（确认不存在写明确描述）", [...path, field]);
    }
  }
  if (data.coverage === "full" && data.duration_seconds !== null && Math.abs(previousEnd - data.duration_seconds) > 1e-8) error("完整拆解须覆盖来源结尾", ["segments"]);
});
export type ReferenceVideoContract = z.infer<typeof ReferenceVideoContract>;
