import { z } from "zod";
import { DramaSopStage } from "./drama-sop.ts";
import { GraphNode } from "../schemas/graph.ts";
import { DramaSopArtifactRef } from "./drama-sop.ts";

const SopCloudParentSource = z.object({ stage: DramaSopStage, slot: z.string().min(1), pointer: z.string().regex(/^(?:\/.*)?$/).optional() }).strict();
const Sha256 = z.string().regex(/^[a-f0-9]{64}$/);
/**
 * A task of a v2 plan that runs the platform's own canonical stage graph inline (docs/portable-workflows-inline-capabilities.md section 4) instead of the graph a site has
 * saved under a workflow id. The node carries the inline parameters (submit mode, graph reference, carrier, pinned graph hash); this record repeats them so the plan says in
 * one place which route a task takes, and `mode` says why that was allowed: `qualified` (the site had a successful run of this graph when the plan was built) or `probe`
 * (an explicit qualification run; the producer allows it while the route is not blocked). Nothing here is evidence by itself: the producer re-reads the live state.
 */
export const SopCloudInlineRoute = z.object({
  kind: z.literal("sop_stage"), binding_id: z.string().min(1), logical_id: z.string().min(1), site: z.enum(["cn", "international"]), mode: z.enum(["qualified", "probe"]),
  expected_provider_prompt_sha256: Sha256, canonical_graph_sha256: Sha256, carrier_workflow_id: z.string().regex(/^\d{12,25}$/),
  compile_plan_sha256: Sha256.nullable(), qualification_task_id: z.string().min(1).nullable(),
}).strict();
export type SopCloudInlineRoute = z.infer<typeof SopCloudInlineRoute>;
export const SOP_CLOUD_PLAN_V1 = "drama-sop-cloud-plan-v1", SOP_CLOUD_PLAN_V2 = "drama-sop-cloud-plan-v2";
export const SopCloudPlan = z.object({ schema: z.enum([SOP_CLOUD_PLAN_V1, SOP_CLOUD_PLAN_V2]), tasks: z.array(z.object({
  task_key: z.string().min(1), workflow_node: GraphNode, workflow_sha256: z.string().regex(/^[a-f0-9]{64}$/), inline_route: SopCloudInlineRoute.optional(),
  identity_contract: z.object({logical_id:z.string().min(1),expected_gender:z.enum(['female','male','nonbinary']),prompt_port:z.string().min(1),source_sha256:z.string().regex(/^[a-f0-9]{64}$/).optional(),scope_parameter:z.literal('asset_scope').optional(),source:z.union([z.object({stage:z.literal('B0'),slot:z.literal('baseline'),pointer:z.string().regex(/^\/production_bible\/characters\/\d+\/(?:voice_instruct|gender)$/)}).strict(),z.object({stage:z.literal('T1'),slot:z.literal('script'),pointer:z.literal(''),character_registry:z.literal('markdown-logical-id-v1')}).strict()])}).strict().optional(),
  style_contract:z.object({port:z.string().min(1),source:z.object({stage:z.literal('B0'),slot:z.literal('baseline'),pointer:z.enum(['/production_bible/style','/production_bible/visual_style'])}).strict(),projection:z.enum(['visual-style-only-v1','visual-style-only-v2','structured-style-v2']),role_policy:z.literal('asset-role-v1').optional(),source_sha256:z.string().regex(/^[a-f0-9]{64}$/).optional()}).strict().optional(),
  storyboard_contract:z.object({port:z.enum(['action','prompt']),projection:z.enum(['generic-storyboard-v1','generic-targeted-edit-v1','generic-targeted-mask-edit-v1','generic-two-hander-v1']),segment_id:z.string().min(1),source:z.object({stage:z.literal('P1'),slot:z.literal('segments'),pointer:z.string().regex(/^\/segments\/\d+\/action$/)}).strict(),source_sha256:z.string().regex(/^[a-f0-9]{64}$/)}).strict().optional(),
  repair_base:z.object({port:z.literal('repair_base'),source_execution_id:z.string().min(1),source_segment_id:z.string().min(1),artifact:DramaSopArtifactRef}).strict().optional(),
  input_bindings: z.array(z.object({ port: z.string().min(1), source: SopCloudParentSource }).strict()),
  expected_outputs: z.array(z.object({ port: z.string().min(1), mime: z.string().min(1), role: z.enum(["character", "scene", "prop", "voice", "storyboard", "video"]), logical_id: z.string().min(1), state_id: z.string().min(1).optional(), segment_id: z.string().min(1).optional() }).strict()).min(1),
}).strict()).min(1).max(100), retained_assets:z.object({source_execution_id:z.string().min(1),asset_bindings:z.array(z.object({kind:z.enum(['character','scene','prop','voice']),logical_id:z.string().min(1),state_id:z.string().min(1).optional(),artifact:DramaSopArtifactRef}).strict()).min(1).max(100)}).strict().optional(),retained_videos:z.object({source_execution_id:z.string().min(1),video_bindings:z.array(z.object({segment_id:z.string().min(1),video:DramaSopArtifactRef,segment_contract:DramaSopArtifactRef}).strict()).min(1).max(100)}).strict().optional(),retained_storyboards:z.object({source_execution_id:z.string().min(1),storyboard_bindings:z.array(z.object({segment_id:z.string().min(1),artifact:DramaSopArtifactRef}).strict()).min(1).max(100)}).strict().optional() }).strict().superRefine((p, ctx) => {
  for (const t of p.tasks) {
    const params = t.workflow_node.params, inline = params.runninghub_submit_mode === "inline" || params.runninghub_inline_graph_ref !== undefined, route = t.inline_route;
    // v1 plans (every plan frozen before the inline route) only ever name saved workflows; an inline task needs a v2 plan.
    if (p.schema === SOP_CLOUD_PLAN_V1 && (inline || route)) ctx.addIssue({ code: "custom", message: "内联阶段图任务须使用 drama-sop-cloud-plan-v2；v1 计划只允许已保存工作流" });
    if (p.schema === SOP_CLOUD_PLAN_V2 && inline !== Boolean(route)) ctx.addIssue({ code: "custom", message: "v2 计划里内联节点与 inline_route 必须成对出现" });
    if (route) {
      const ref = params.runninghub_inline_graph_ref as { kind?: unknown; binding_id?: unknown } | undefined;
      if (params.runninghub_submit_mode !== "inline" || params.runninghub_region !== route.site || params.runninghub_workflow_id !== route.carrier_workflow_id
        || params.expected_provider_prompt_sha256 !== route.expected_provider_prompt_sha256 || ref?.kind !== "sop_stage" || ref.binding_id !== route.binding_id || Object.keys(ref).length !== 2)
        ctx.addIssue({ code: "custom", message: "inline_route 与节点的内联参数（站点、载体、原件图哈希、原件图引用）不一致" });
      if (route.mode === "qualified" && (!route.qualification_task_id || !route.compile_plan_sha256)) ctx.addIssue({ code: "custom", message: "qualified 路线须记录资格运行的任务号和编译计划哈希" });
    }
  }
  if (new Set(p.tasks.map(t => t.task_key)).size !== p.tasks.length || p.tasks.some(t => new Set(t.input_bindings.map(b => b.port)).size !== t.input_bindings.length || new Set(t.expected_outputs.map(o => o.port)).size !== t.expected_outputs.length)) ctx.addIssue({ code: "custom", message: "cloud任务/输入/输出端口不得重复" });
  const videos=p.retained_videos?.video_bindings??[];if(p.retained_videos&&(p.retained_assets||p.retained_storyboards||new Set(videos.map(v=>v.segment_id)).size!==videos.length||p.tasks.some(t=>t.expected_outputs.length!==1||t.expected_outputs.some(o=>o.role!=='video'||!o.segment_id||videos.some(v=>v.segment_id===o.segment_id)))))ctx.addIssue({code:'custom',message:'retained视频仅允许唯一逐段video任务且不得覆盖新任务或混用其它复用'});
  const retained=p.retained_assets?.asset_bindings??[];if(new Set(retained.map(b=>JSON.stringify([b.kind,b.logical_id,b.state_id??null]))).size!==retained.length)ctx.addIssue({code:'custom',message:'retained资产身份不可重复'});
  const boards=p.retained_storyboards?.storyboard_bindings??[];if(p.retained_assets&&p.retained_storyboards||new Set(boards.map(b=>b.segment_id)).size!==boards.length||p.tasks.some(t=>t.expected_outputs.some(o=>boards.some(b=>b.segment_id===o.segment_id))))ctx.addIssue({code:'custom',message:'retained故事板不得重复、覆盖新任务或混用A1资产复用'});
  if(p.retained_storyboards&&p.tasks.some(t=>t.expected_outputs.some(o=>o.role!=='storyboard'||!o.segment_id)))ctx.addIssue({code:'custom',message:'retained故事板仅允许S1逐段storyboard任务'});
  // Single-action projections write the action port of multi-reference graphs; the generic two-hander projection (sop-s1-three-ref) writes the graph's one text port `prompt`, and the style of
  // the accepted baseline goes into the same port: its style contract names that port, so the projection composes style and action (the producer skips the separate style projection then).
  for(const t of p.tasks){const c=t.storyboard_contract;if(c&&(c.projection==='generic-two-hander-v1'?c.port!=='prompt'||t.style_contract?.port!=='prompt'||t.style_contract.projection!=='structured-style-v2':c.port!=='action'))ctx.addIssue({code:'custom',message:'generic-two-hander-v1只写prompt端口且风格合同同端口structured-style-v2；单动作投影只写action端口'});}
  for(const t of p.tasks)if(t.storyboard_contract&&(!t.input_bindings.some(b=>b.port===t.storyboard_contract!.port&&JSON.stringify(b.source)===JSON.stringify(t.storyboard_contract!.source))||t.expected_outputs.length!==1||t.expected_outputs.some(o=>o.role!=='storyboard'||o.segment_id!==t.storyboard_contract!.segment_id)))ctx.addIssue({code:'custom',message:'storyboard合同须绑定同段单张图及P1实际action端口来源'});
  for(const t of p.tasks){if(t.repair_base&&(!t.storyboard_contract||!['generic-targeted-edit-v1','generic-targeted-mask-edit-v1'].includes(t.storyboard_contract.projection)||t.expected_outputs.length!==1||t.expected_outputs[0]?.role!=='storyboard'||!t.expected_outputs[0]?.segment_id||t.input_bindings.some(b=>b.port==='repair_base')||!t.workflow_node.ports.some(v=>v.name==='repair_base'&&v.kind==='material.image'&&v.direction==='in')))ctx.addIssue({code:'custom',message:'repair_base applies only to targeted storyboard edit tasks with one material.image input'});if(t.storyboard_contract&&['generic-targeted-edit-v1','generic-targeted-mask-edit-v1'].includes(t.storyboard_contract.projection)&&!t.repair_base)ctx.addIssue({code:'custom',message:'targeted edit requires a repair_base input'});}
  for(const t of p.tasks){if(t.identity_contract&&(!t.input_bindings.some(b=>b.port===t.identity_contract!.prompt_port)||t.expected_outputs.some(o=>o.role!=='character'||o.logical_id!==t.identity_contract!.logical_id)))ctx.addIssue({code:'custom',message:'identity合同须绑定本任务character身份及实际prompt端口'});if(t.expected_outputs.some(o=>retained.some(b=>b.kind===o.role&&b.logical_id===o.logical_id&&(b.state_id??null)===(o.state_id??null))))ctx.addIssue({code:'custom',message:'新任务与retained资产不得覆盖同一身份'});}
});
export type SopCloudPlan = z.infer<typeof SopCloudPlan>;

export const SopStageProducerConfig = z.object({ stage: DramaSopStage, max_input_chars: z.number().int().min(1000).max(100000).default(60000),
  max_output_tokens: z.number().int().min(256).max(32000).default(1800),
  cloud_plan: SopCloudPlan.optional(),
  segment_ids: z.array(z.string().min(1)).min(1).max(100).optional(),
  segment_frames: z.array(z.number().int().positive()).min(1).max(100).optional(),
  episode_duration_sec: z.number().positive().optional(),
  render_config: z.object({ audio_mode: z.enum(["h3_native", "post_dub", "silent"]), delivery: z.object({ output_width: z.number().int().positive(), output_height: z.number().int().positive(), fps: z.number().positive() }).strict() }).strict().optional(),
  /** P1 only: the segment shape the shot-video graphs take (`two_hander_v1`: both main characters in frame, one or two of them speak). The producer states it in the P1 prompt. */
  segment_shape: z.literal("two_hander_v1").optional(),
  /** E1 only: the in-place edit the episode gets (drama-episode-edit.ts: subtitles, scene dips to black, audio fades, one loudness). Absent: the plain concatenation of older graphs. */
  episode_edit: z.literal("drama-episode-edit-v1").optional(),
}).strict();
export const SopPlannedSegment = z.object({
  id: z.string().min(1), duration_sec: z.number().positive(), scene_id: z.string().min(1),
  characters: z.array(z.string().min(1)).min(1).max(3), character_states: z.record(z.string(), z.string().min(1)),
  speakers: z.array(z.string().min(1)).max(3),
  dialogue: z.array(z.object({ speaker: z.string().min(1), text: z.string().min(1), mode: z.enum(["dialogue", "vo"]), start_sec: z.number().nonnegative(), end_sec: z.number().positive() }).strict()),
  action: z.string().min(1), camera: z.string().min(1), prompt: z.string().min(1),
  audio_mode: z.enum(["h3_native", "post_dub", "silent"]),
  delivery: z.object({ output_width: z.number().int().positive(), output_height: z.number().int().positive(), fps: z.number().positive() }).strict(),
}).strict().superRefine((s, ctx) => {
  if (new Set(s.characters).size !== s.characters.length || new Set(s.speakers).size !== s.speakers.length || s.characters.some(id => !s.character_states[id]) || Object.keys(s.character_states).some(id => !s.characters.includes(id)) || s.speakers.some(id => !s.characters.includes(id))) ctx.addIssue({ code: "custom", message: "角色/状态/说话人必须唯一且精确对应" });
  if (s.dialogue.some((d, i) => !s.speakers.includes(d.speaker) || d.end_sec <= d.start_sec || d.end_sec > s.duration_sec || (i > 0 && s.dialogue[i - 1]!.start_sec > d.start_sec))) ctx.addIssue({ code: "custom", message: "对白时间窗须排序、界内且绑定已声明说话人" });
});
export const SopSegmentsDocument = z.object({ schema: z.literal("drama-sop-segments-v1"), segments: z.array(SopPlannedSegment).min(1).max(100) }).strict().superRefine((d, ctx) => {
  if (new Set(d.segments.map(s => s.id)).size !== d.segments.length) ctx.addIssue({ code: "custom", message: "段ID不可重复" });
});
export type SopSegmentsDocument = z.infer<typeof SopSegmentsDocument>;
