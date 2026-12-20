import { z } from "zod";
import { PLATFORM_OPERATIONS } from "../schemas/operations.ts";

/** Existing image-edit IDs are intentionally retained for stored graphs and API clients. */
export const CapabilityDefinition = z.object({
  capability_id: z.string().min(1), name: z.string().min(1),
  node_type_ids: z.array(z.string().min(1)), description: z.string().default(""),
}).strict();
export type CapabilityDefinition = z.infer<typeof CapabilityDefinition>;
export const CapabilityFunction = z.object({
  function_id: z.string().min(1), name: z.string().min(1), capabilities: z.array(CapabilityDefinition),
}).strict();
export type CapabilityFunction = z.infer<typeof CapabilityFunction>;
const capability = (capability_id: string, name: string, node_type_ids: string[], description = ""): CapabilityDefinition =>
  ({ capability_id, name, node_type_ids, description });

export const CAPABILITY_CATALOG: CapabilityFunction[] = [
  { function_id: "image_generation", name: "图像生成", capabilities: [
    capability("image.text_to_image", "文生图", ["material.image"]),
    capability("image.image_to_image", "图生图", ["material.image"]),
    capability("image.character_sheet", "角色设定与多视图", ["material.image", "agent.stylist"]),
    capability("image.asset_design", "服装、发型与场景资产打样", ["material.image", "agent.stylist"]),
  ] },
  { function_id: "image_edit", name: "图像编辑", capabilities: [
    capability("regular_edit", "常规图像编辑", ["material.image"]),
    capability("high_res_local_edit", "高分局部编辑", ["material.image", "tool.image.inpaint"], "需要遮罩，保护未选择区域"),
    capability("outpaint", "扩图", ["material.image", "tool.image.outpaint"]),
    capability("image.erase", "局部擦除", ["tool.image.erase"]),
  ] },
  { function_id: "image_processing", name: "图像处理", capabilities: [
    capability("image.depth", "图片深度提取", ["workflow.new"], "DA3 Mono Large 相对深度图片"),
    capability("image.grid", "切分网格", ["tool.image.grid"]),
    capability("image.collage", "拼图", ["tool.image.collage"]),
    capability("image.crop_resize", "裁剪与缩放", ["tool.image.crop_resize"]),
    capability("image.upscale", "图像超分", ["tool.image.upscale"]),
    capability("image.remove_bg", "背景移除", ["tool.image.remove_bg"]),
  ] },
  { function_id: "video_generation", name: "视频生成", capabilities: [
    capability("video.reference_to_video", "参考图与首帧生成视频", ["material.video"]),
    capability("video.text_to_video", "纯文本生成视频", ["workflow.new"], "只用提示词，不带任何参考图、视频或音频；时长由固定工作流决定"),
    capability("video.motion_transfer", "参考视频动作迁移", ["material.video", "agent.director"]),
    capability("video.digital_human_singing", "数字人演唱视频", ["agent.director", "creative.timeline"], "由 Skill 编排歌曲、素材、逐镜演唱、审查与整曲装配"),
    capability("video.audio_driven_singing", "音频驱动演唱单镜", ["material.video"], "锁定源音频区间与参考素材，独立生成一个演唱镜头"),
    capability("video.singing_continuation", "演唱镜头续接", ["material.video"], "依赖前序已选视频与确切 Latent 版本，延续同一镜头"),
  ] },
  { function_id: "video_processing", name: "视频处理", capabilities: [
    capability("video.depth", "视频深度提取", ["workflow.new"], "VDA Small 离线时序深度，输入单镜头视频"),
    capability("video.frames", "视频抽帧", ["tool.video.frames"]),
    capability("video.trim", "视频裁剪", ["tool.video.trim"]),
    capability("video.extract_audio", "提取音轨", ["tool.video.extract_audio"]),
    capability("video.upscale", "视频超分", ["workflow.new"]),
  ] },
  { function_id: "audio", name: "音频", capabilities: [
    capability("audio.tts", "语音合成", ["material.audio"]),
    capability("audio.music", "唱歌与音乐生成", ["workflow.new"], "原生 Comfy YuE2 云端工作区按冻结描述与歌词生成歌曲"),
    capability("audio.music_production", "原创歌曲制作", ["workflow.new", "agent.director"], "创作评审冻结后，由原生 Comfy YuE2 云端生成、检查发音并后期，交用户试听定稿"),
    capability("audio.music_plan", "原创歌曲规划（历史）", [], "旧计划仅供查看、复核及重新打包发行；新歌使用原生 YuE2 工作区"),
    capability("audio.music_render_exact", "原计划渲染（历史）", [], "旧渲染工件仅供查看、复核及重新打包发行，不再发起生成"),
    capability("audio.music_render_edited", "修改计划渲染（历史）", [], "旧渲染工件仅供查看、复核及重新打包发行，不再发起生成"),
    capability("audio.music_cover", "参考歌曲重新编曲（历史）", [], "MuLaCover 历史作品仅供查看、复核及重新打包发行，不再发起生成"),
    capability("audio.master", "音频母带候选与检测", ["tool.audio.master"], "本地双遍响度处理，输出48kHz/24bit WAV和实测报告；仍需听审"),
    capability("audio.separate_stems", "人声与伴奏分轨", ["tool.audio.separate_stems"], "本地CPU htdemucs分轨，输出24bit人声、伴奏WAV与带版本的分轨报告；分轨为模型分离结果，仍需听审"),
    capability("audio.mix_master", "分轨混音与母带", ["tool.audio.mix_master"], "原音、人声、伴奏按固定参数混音并双遍响度母带，输出母带、混音与实测报告；仍需听审"),
    capability("audio.listening_copy", "原音复核收听副本", ["tool.audio.listening_copy"], "FLAC单声道16kHz，仅供模型原音复核；时长或大小超限即拒绝，不截断，不能用于发行或真人试听"),
    capability("audio.instrumental_score", "主旋律转器乐声部", ["tool.music.instrumental_score"], "本机转换模型原谱并核对音高、起点、时值与和弦；实际无人声仍需试听"),
    capability("audio.trim", "音频裁剪", ["tool.audio.trim"]),
    capability("audio.transcribe", "语音转写", ["workflow.new"], "R2T2 默认语音识别，支持上下文与热词"),
    capability("subtitle.generate_srt", "生成 SRT 字幕", ["workflow.new"], "基于真实 VAD 分段时间生成，需校对，不承诺逐词对齐"),
  ] },
  { function_id: "creative_planning", name: "创作与策划", capabilities: [
    capability("text.compose", "文本编辑与润色", ["material.text", "agent.writer"]),
    capability("agent.script", "编剧", ["agent.writer"]),
    capability("agent.style", "造型策划", ["agent.stylist"]),
    capability("agent.direction", "导演与分镜", ["agent.director"]),
    capability("agent.judge", "内容质检", ["agent.judge"]),
    capability("agent.browser", "浏览与素材检索", ["agent.browser"]),
    capability("drama.production", "漫剧与短剧全流程", ["agent.director", "creative.timeline"]),
  ] },
  { function_id: "production", name: "生产管理与交付", capabilities: [
    capability("timeline.assembly", "时间线编排与成片", ["creative.timeline"]),
    capability("subject.profile", "主体档案", ["subject.profile"]),
    capability("gate.review", "阶段验收", ["stage_gate.review"]),
    capability("delivery.publish", "平台分发", ["delivery.platform"]),
    capability("workflow.execute", "固定版本工作流执行", ["workflow.new"]),
    capability("material.import", "导入素材", ["material.text", "material.image", "material.video", "material.audio"]),
  ] },
];

/** Finite IDs from the same registry used by functional routing. */
export const CapabilityId = z.enum(CAPABILITY_CATALOG.flatMap(group => group.capabilities.map(item => item.capability_id)) as [string, ...string[]]);
export type CapabilityId = z.infer<typeof CapabilityId>;

const ReferenceCountRange = z.object({ min: z.number().int().nonnegative().optional(), max: z.number().int().nonnegative().optional() }).strict()
  .refine((range) => range.min === undefined || range.max === undefined || range.min <= range.max, "min must be <= max");
export const SkillRoutingStatus = z.enum(["draft", "approved"]);
export type SkillRoutingStatus = z.infer<typeof SkillRoutingStatus>;
export const SkillRouteObjective = z.enum(["quality", "speed", "preserve_region"]);
export const SkillRoutingWhen = z.object({
  /** @deprecated Execution backend and resource readiness belong to execution bindings; accepted only for old configuration. */
  backend: z.enum(["local", "cloud"]).optional(), scene: z.array(z.string().min(1)).optional(),
  reference_count: ReferenceCountRange.optional(), has_mask: z.boolean().optional(), has_reference_audio: z.boolean().optional(),
  objective: SkillRouteObjective.optional(), available: z.boolean().optional(),
  requires_resources: z.array(z.string().min(1)).optional(),
}).strict();
export type SkillRoutingWhen = z.infer<typeof SkillRoutingWhen>;
export const SkillRoutingRule = z.object({
  rule_id: z.string().min(1), capability_id: z.string().min(1), workflow_id: z.string().min(1),
  priority: z.number().int(), enabled: z.boolean().default(true),
  when: SkillRoutingWhen.default({}), reason: z.string().default(""),
}).strict();
export type SkillRoutingRule = z.infer<typeof SkillRoutingRule>;
export const SkillRouteContext = z.object({
  /** @deprecated Backend selection and environment availability are ignored by functional workflow routing. */
  capability_id: z.string().min(1), backend: z.enum(["local", "cloud"]).optional(), scene: z.string().optional(),
  /** Total referenced images, including the source / first frame. Qwen supports one source plus up to 15 extra references. */
  reference_count: z.number().int().nonnegative().default(0), has_mask: z.boolean().default(false), has_reference_audio: z.boolean().default(false),
  objective: SkillRouteObjective.optional(), explicit_workflow_id: z.string().min(1).optional(),
  unavailable_workflow_ids: z.array(z.string().min(1)).default([]),
  available_workflow_ids: z.array(z.string().min(1)).optional(),
  unavailable_resource_ids: z.array(z.string().min(1)).default([]),
}).strict();
export type SkillRouteContext = z.infer<typeof SkillRouteContext>;
/** The workbench's fixed cloud routes; each configured workspace binding is exactly one of them. */
export const WorkspaceBindingRoute = z.enum(["image_generate", "image_edit", "image_local_edit", "image_upscale", "video_first_frame", "video_text", "music_native_comfy_yue2"]);
export type WorkspaceBindingRoute = z.infer<typeof WorkspaceBindingRoute>;
/**
 * Optional catalog metadata on a workspace binding configuration: the logical workflow it implements, written explicitly. Only its shape is
 * checked when the configuration loads; whether it names a known, route-compatible entry is resolved by `resolveWorkspaceBindingAssociation`.
 * It is never part of a definition digest, qualification, request key or frozen node.
 */
export const CatalogLogicalWorkflowId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/);
export const WorkflowImplementation = z.object({
  workflow_id: z.string().min(1), name: z.string().min(1), capability_ids: z.array(z.string().min(1)),
  execution_type: z.enum(["pipeline", "workflow_template", "node_executor", "recipe", "skill_orchestration"]), execution_ref: z.string().min(1),
  /** @deprecated Read compatibility only; new logical implementations do not carry a backend choice. */
  backend: z.enum(["local", "cloud", "any"]).optional(), available: z.boolean(),
  support_status: z.enum(["ready", "partial", "alias"]).default("ready"),
  shared_implementation_id: z.string().optional(),
  input_constraints: z.object({ reference_count: ReferenceCountRange.optional(), has_mask: z.boolean().optional(), has_reference_audio: z.boolean().optional() }).strict().default({}),
  description: z.string().default(""),
  /**
   * Set only on an entry that exists solely as this workspace route: it has no static execution binding, is not a Skill routing candidate, and
   * only bindings of this route may associate with it. Discovery and provenance; the catalog never proves the backend is available.
   */
  workspace_route: WorkspaceBindingRoute.optional(),
}).strict();
export type WorkflowImplementation = z.infer<typeof WorkflowImplementation>;
const implementation = (workflow_id: string, name: string, capability_ids: string[], execution_type: WorkflowImplementation["execution_type"], execution_ref: string,
  options: Partial<Pick<WorkflowImplementation, "backend" | "available" | "support_status" | "shared_implementation_id" | "input_constraints" | "description" | "workspace_route">> = {}): WorkflowImplementation =>
  (() => {
    const { backend: _legacyBackend, ...metadata } = options;
    return { workflow_id, name, capability_ids, execution_type, execution_ref, available: true, support_status: "ready", input_constraints: {}, description: "", ...metadata };
  })();

/** Names sharing an implementation are catalog entries, not evidence of separate executable templates. */
export const WORKFLOW_IMPLEMENTATIONS: WorkflowImplementation[] = [
  implementation("krea2_character_card", "Krea 2 人物规范卡 LoRA", ["image.character_sheet", "image.text_to_image"], "pipeline", "text-to-image", { shared_implementation_id: "comfyui.krea.character-card.v1", support_status: "partial", input_constraints: { reference_count: { max: 0 } }, description: "无人物参考时固定Krea 2与Krea2_Character_Design_4-View_V1，头部特写加完整正侧背；真实云端LoRA绑定单独验证。" }),
  implementation("da3_image_depth", "DA3 Mono Large 图片深度", ["image.depth"], "workflow_template", "da3_image_depth", { description: "单图相对深度提取；固定模型、项目修订与输入 PNG。" }),
  implementation("vda_video_depth", "VDA Small 视频深度", ["video.depth"], "workflow_template", "vda_video_depth", { description: "单镜头离线时序深度；整片灰度归一化，保留读取帧率。" }),
  ...([
    ["krea2_turbo_t2i_i2i", "Krea 2 Turbo 标准生图"], ["keyframes_krea", "Krea 2 关键帧"],
    ["assets_krea", "Krea 2 资产概念"], ["QuadView_krea2_v1", "Krea 2 四视图"],
  ] as const).map(([id, name]) => implementation(id, name, ["image.text_to_image", "image.character_sheet", "image.asset_design"], "pipeline", "text-to-image", { shared_implementation_id: "comfyui.krea.t2i", support_status: id === "krea2_turbo_t2i_i2i" ? "ready" : "alias", input_constraints: { reference_count: { max: 0 } }, description: "复用 Krea T2I 编译器；目录名称用于提示词场景，不代表独立模板已接通。" })),
  implementation("qwen_edit_basic", "Qwen 2.1 基础编辑 / 图生图", ["regular_edit", "image.image_to_image"], "pipeline", "image-edit / image-to-image", { shared_implementation_id: "comfyui.qwen.edit", input_constraints: { reference_count: { min: 1, max: 16 } } }),
  implementation("qwen_edit_multi_ref", "Qwen 2.1 多图参考", ["regular_edit", "image.image_to_image"], "pipeline", "image-edit / image-to-image", { shared_implementation_id: "comfyui.qwen.edit", support_status: "alias", input_constraints: { reference_count: { min: 2, max: 16 } } }),
  implementation("qwen_edit_upscale", "Qwen 2.1 高清重绘目录", ["regular_edit"], "pipeline", "image-edit", { shared_implementation_id: "comfyui.qwen.edit", support_status: "alias", input_constraints: { reference_count: { min: 1, max: 16 } }, description: "旧目录复用常规编辑编译器，不等同于已接通的局部采样实现。" }),
  implementation("qwen21_regular_edit", "Qwen 2.1 常规编辑", ["regular_edit", "image.character_sheet"], "pipeline", "image-edit", { shared_implementation_id: "comfyui.qwen.edit.regular", input_constraints: { reference_count: { min: 1, max: 16 } } }),
  implementation("qwen21_high_res_local_edit", "Qwen 2.1 高分局部编辑", ["high_res_local_edit"], "pipeline", "image-edit", { shared_implementation_id: "qwen21.native-high-refs.v7", support_status: "partial", input_constraints: { has_mask: true, reference_count: { min: 1, max: 4 } }, description: "reference_count 保留总图数量含底图的历史含义。原生高分布局显式指定 replacement_count；两站1/2张替换参考各有固定已验证案例，0/3张仍逐案例待验证。" }),
  implementation("qwen21_outpaint", "Qwen 2.1 扩图", ["outpaint"], "pipeline", "image-edit", { shared_implementation_id: "comfyui.qwen.edit.outpaint", input_constraints: { reference_count: { min: 1, max: 16 } } }),
  implementation("h3_reference_video", "H3 参考视频生成", ["video.reference_to_video"], "pipeline", "reference-assets-to-video", { backend: "any", support_status: "ready", description: "逻辑工作流统一；本地或云端执行入口分别检查配置与就绪状态。" }),
  // The video workspace's two fixed cloud routes (VideoWorkspace, one owned RunningHub H3 graph run as workflow.new). Not aliases of
  // h3_reference_video: each is its own saved graph with its own input rule, and is reachable only through its workspace bindings.
  implementation("h3_text_video", "H3 纯文本视频（工作区固定路线）", ["video.text_to_video"], "workflow_template", "workflow.new", { workspace_route: "video_text", support_status: "partial", input_constraints: { reference_count: { max: 0 }, has_reference_audio: false }, description: "视频工作区登记的固定 RunningHub H3 云端图，以 workflow.new 执行：只有提示词，图内没有任何参考图、视频或音频输入，时长由图内固定帧数决定。目录条目不证明后端可用；就绪以工作区列表和提交前核验为准。" }),
  implementation("h3_first_frame_video", "H3 首帧视频（工作区固定路线）", ["video.reference_to_video"], "workflow_template", "workflow.new", { workspace_route: "video_first_frame", support_status: "partial", input_constraints: { reference_count: { min: 1, max: 1 }, has_reference_audio: false }, description: "视频工作区登记的固定 RunningHub H3 云端图，以 workflow.new 执行：恰好一张首帧图片加提示词，不重缩放；配置必须保留历史成功推理证据。目录条目不证明后端可用；就绪以工作区列表和提交前核验为准。" }),
  implementation("digital-human-singing", "数字人演唱 Skill 组合编排", ["video.digital_human_singing"], "skill_orchestration", "digital-human-singing", { support_status: "partial", description: "通过 Skill 生成原子制作计划并组织多个任务，不直接提交整曲大图。计划编排及路由批准不代表模型、后端或成片已验收。" }),
  implementation("h3_singing_single", "H3 音频驱动演唱单镜", ["video.audio_driven_singing"], "pipeline", "audio-driven-singing", { support_status: "partial", input_constraints: { reference_count: { min: 1 }, has_reference_audio: true }, description: "仅生成一个锁定歌曲区间的演唱镜头；优先20步 Singularity，8步仅显式诊断预览，不覆盖通用 H3 配置。" }),
  implementation("h3_singing_continuation", "H3 演唱镜头续接", ["video.singing_continuation"], "pipeline", "singing-continuation", { support_status: "partial", input_constraints: { has_reference_audio: true }, description: "前序已选视频与 Latent 散列形成依赖；只续接一个镜头，固定原曲时间，不是整曲大图。" }),
  implementation("dance-motion-transfer", "H3 动作迁移配方", ["video.motion_transfer"], "recipe", "dance-motion-transfer", { available: false, support_status: "partial", description: "需要已锁定参考视频、首帧与配方执行配置。" }),
  implementation("yue2_native_comfy_cloud", "原生 Comfy YuE2 三产物生成（工作区固定路线）", ["audio.music"], "workflow_template", "workflow.new", { workspace_route: "music_native_comfy_yue2", support_status: "partial", input_constraints: { has_reference_audio: false }, description: "源码固定的原生 Comfy YuE2 RunningHub 云端图：音频、ABC、加载观察三产物，没有可恢复计划包，不是 native17，许可未评估。" }),
  implementation("music-production", "原创歌曲制作 Skill", ["audio.music_production"], "skill_orchestration", "music-production", { support_status: "partial", description: "组织创作冻结、原生 Comfy YuE2 云端生成、发音检查和后期，交用户试听定稿；父Skill没有独立大工作流执行绑定。" }),
  implementation("windows.sapi", "Windows SAPI 语音", ["audio.tts"], "node_executor", "material.audio:tts"),
  implementation("r2t2_transcribe", "R2T2 语音转写", ["audio.transcribe"], "workflow_template", "T8:R2T2Transcribe", { description: "音频或视频音轨转文本，支持 context 与 hotwords；Loader 等底层算子内置于模板。" }),
  implementation("r2t2_subtitle_srt", "R2T2 SRT 字幕", ["subtitle.generate_srt"], "workflow_template", "T8:R2T2Transcribe+R2T2Subtitle", { description: "真实识别分段导出 SRT，保留时间偏移、行宽和需校对状态。" }),
  implementation("ultrasharp", "UltraSharp 图像超分", ["image.upscale"], "node_executor", "tool.image.upscale"),
  implementation("bria-rmbg", "BRIA RMBG 1.4 背景移除", ["image.remove_bg"], "node_executor", "tool.image.remove_bg"),
  implementation("vosr2_image", "VOSR 2 图像超分模板", ["image.upscale"], "workflow_template", "vosr2_image", { description: "内置图像模板；执行前需保存为项目工作流并绑定固定版本及输入输出。" }),
  implementation("vosr2_video", "VOSR 2 视频超分模板", ["video.upscale"], "workflow_template", "vosr2_video", { description: "内置视频模板；执行前需保存为项目工作流并绑定固定版本，不是独立产品节点。" }),
  implementation("rtx_image", "RTX 图像超分", ["image.upscale"], "pipeline", "rtx-image-upscale", { support_status: "partial", description: "NVIDIA RTX 图像超分；需验证节点、输入输出与执行绑定，不改变全站 UltraSharp 默认。" }),
  implementation("rtx_video", "RTX 视频超分", ["video.upscale"], "pipeline", "rtx-video-upscale", { support_status: "partial", description: "演唱交付建议 HIGH 及接近1080尺寸；整片通过审查后只超分一次，不改变全站 VOSR 默认。" }),
  ...([
    ["tool.image.grid", "图像网格切分", "image.grid"], ["tool.image.collage", "图像拼接", "image.collage"],
    ["tool.image.crop_resize", "裁剪与缩放", "image.crop_resize"], ["tool.image.erase", "OpenCV 遮罩擦除", "image.erase"],
    ["tool.video.frames", "视频抽帧", "video.frames"], ["tool.video.trim", "视频裁剪", "video.trim"],
    ["tool.audio.master", "音频母带候选与检测", "audio.master"],
    ["tool.audio.separate_stems", "Demucs CPU 人声伴奏分轨", "audio.separate_stems"], ["tool.audio.mix_master", "分轨混音与双遍母带", "audio.mix_master"],
    ["tool.audio.listening_copy", "原音复核收听副本", "audio.listening_copy"],
    ["tool.music.instrumental_score", "主旋律转器乐声部", "audio.instrumental_score"],
    ["tool.video.extract_audio", "音轨提取", "video.extract_audio"], ["tool.audio.trim", "音频裁剪", "audio.trim"],
    ["creative.timeline", "时间线编排与 FFmpeg 成片", "timeline.assembly"], ["subject.profile", "主体版本档案", "subject.profile"],
    ["stage_gate.review", "阶段门禁", "gate.review"], ["delivery.platform", "分发执行器", "delivery.publish"],
    ["workflow.new", "固定版本工作流执行器", "workflow.execute"], ["material.import", "素材导入", "material.import"],
    ["material.text", "文本编辑", "text.compose"],
  ] as const).map(([id, name, cap]) => implementation(id, name, [cap], "node_executor", id, { backend: "any", ...(id === "tool.image.erase" ? { input_constraints: { has_mask: true } } : {}) })),
  implementation("tool.image.inpaint", "工具局部重绘", ["high_res_local_edit"], "node_executor", "tool.image.inpaint", { shared_implementation_id: "comfyui.qwen.edit", input_constraints: { has_mask: true, reference_count: { min: 1, max: 1 } }, description: "工具入口调用 Qwen 编辑后遮罩合成；只接受源图，不支持附加参考。区域保护优先局部裁剪实现。" }),
  implementation("tool.image.outpaint", "工具扩图", ["outpaint"], "node_executor", "tool.image.outpaint", { shared_implementation_id: "comfyui.qwen.edit", input_constraints: { reference_count: { min: 1, max: 1 } }, description: "旧工具入口仅使用源图，生成后合成保护原区域。" }),
  ...[ ["agent.writer", "编剧与润色 Agent", ["agent.script", "text.compose"]], ["agent.stylist", "造型 Agent", ["agent.style"]],
    ["agent.director", "导演 Agent", ["agent.direction"]], ["agent.judge", "质检 Agent", ["agent.judge"]],
    ["agent.browser", "浏览 Agent", ["agent.browser"]] ].map(([id, name, caps]) => implementation(id as string, name as string, caps as string[], "node_executor", id as string, { backend: "any" })),
  implementation("comfy-drama-studio", "漫剧与短剧生产配方", ["drama.production"], "recipe", "comfy-drama-studio", { backend: "any", description: "由规划、生成、验收与时间线实现组合完成。" }),
];

export const ExecutionBinding = z.object({
  binding_id: z.string().min(1), workflow_id: z.string().min(1).nullable(),
  backend_id: z.enum(["comfyui", "runninghub", "system"]), execution_ref: z.string().min(1),
  configured: z.boolean(), status: z.enum(["ready", "requires_configuration", "unavailable"]), reason: z.string(),
}).strict();
export type ExecutionBinding = z.infer<typeof ExecutionBinding>;
/** Binding readiness is independent of logical workflow ranking. Static metadata never substitutes for a runtime health check. */
export const EXECUTION_BINDINGS: ExecutionBinding[] = [
  // A workspace-route entry's only bindings are its configured workspace bindings; a static one here would be an invented execution entry.
  ...WORKFLOW_IMPLEMENTATIONS.filter((impl) => impl.execution_type !== "skill_orchestration" && !impl.workspace_route).map((impl): ExecutionBinding => {
    const special = ["krea2_character_card", "h3_reference_video", "h3_singing_single", "h3_singing_continuation", "rtx_image", "rtx_video"].includes(impl.workflow_id) || impl.execution_type === "workflow_template" || impl.execution_type === "recipe" || impl.workflow_id === "workflow.new";
    const backend_id = impl.execution_type === "pipeline" || impl.execution_type === "workflow_template" ||
      ["ultrasharp", "bria-rmbg", "tool.image.inpaint", "tool.image.outpaint"].includes(impl.workflow_id) ? "comfyui" : "system";
    return { binding_id: `${backend_id}:${impl.workflow_id}`, workflow_id: impl.workflow_id, backend_id,
      execution_ref: impl.execution_ref, configured: !special && impl.available,
      status: !impl.available ? "unavailable" : special ? "requires_configuration" : "ready",
      reason: !impl.available ? "执行渲染实现尚未接通" : special ? "需要锁定执行配置、固定工作流版本或启用对应执行入口" : "已接通平台执行入口；提交时仍须检查实际运行环境" };
  }),
  { binding_id: "runninghub:h3_reference_video", workflow_id: "h3_reference_video", backend_id: "runninghub", execution_ref: "reference-assets-to-video", configured: false, status: "requires_configuration", reason: "需要固定 RunningHub H3 工作流与输入输出映射" },
  ...WORKFLOW_IMPLEMENTATIONS.filter((impl) => ["h3_singing_single", "h3_singing_continuation", "rtx_image", "rtx_video", "da3_image_depth", "vda_video_depth"].includes(impl.workflow_id)).map((impl): ExecutionBinding => ({ binding_id: `runninghub:${impl.workflow_id}`, workflow_id: impl.workflow_id, backend_id: "runninghub", execution_ref: impl.execution_ref, configured: false, status: "requires_configuration", reason: "需要固定 RunningHub 原子工作流版本、输入输出映射与素材版本" })),
  { binding_id: "runninghub.image", workflow_id: null, backend_id: "runninghub", execution_ref: "text-to-image", configured: false, status: "requires_configuration", reason: "通用云端图像入口尚未绑定明确的逻辑工作流，不能推断为 Krea 或 Qwen" },
];
export const WorkflowExecutionContext = z.object({
  backend: z.enum(["local", "cloud", "system"]).optional(), backend_id: z.enum(["comfyui", "runninghub", "system"]).optional(),
  available_binding_ids: z.array(z.string().min(1)).optional(), unavailable_binding_ids: z.array(z.string().min(1)).default([]),
  explicit_binding_id: z.string().min(1).optional(),
}).strict();
export type WorkflowExecutionContext = z.infer<typeof WorkflowExecutionContext>;
export const WorkflowExecutionResult = z.object({
  preview_only: z.literal(true), workflow_id: z.string(),
  bindings: z.array(ExecutionBinding.extend({ ready: z.boolean(), reasons: z.array(z.string()) })),
  selected_binding_id: z.string().nullable(), selection_required: z.boolean(), errors: z.array(z.string()),
}).strict();
export type WorkflowExecutionResult = z.infer<typeof WorkflowExecutionResult>;
/** Read compatibility for historical references; deprecated workflows never become catalog candidates. */
const retiredMusicCapabilities: Readonly<Record<string, string>> = {
  'minimax-music3': 'audio.music', yue2: 'audio.music', yue2_normal_cloud_v169: 'audio.music',
  yue2_plan: 'audio.music_plan', yue2_render_exact: 'audio.music_render_exact', yue2_render_edited: 'audio.music_render_edited', mulacover: 'audio.music_cover',
};
export const MUSIC3_DEPRECATED_REASON = "Music 3、T8、普通 YuE2 与 MuLaCover 的旧音乐路线已停用，并于 2026-11-07 删除（deprecated）；新歌使用原生 Comfy YuE2 云端工作区。历史作品只保留查看，已发行歌曲的发行包和发行记录不受影响。";
/** docs/product-spec.md 4.3 (user 2026-11-07): Qwen Image 2.1 only edits images; its text-to-image route is retired, text-to-image is Krea 2. */
export const QWEN_T2I_DEPRECATED_REASON = "千问 Image 2.1 只做图像编辑，千问文生图已停用（deprecated）；文生图用 Krea 2，有源图的改图仍用千问编辑。历史作品仅保留查看。";
const retiredWorkflowReasons: Readonly<Record<string, string>> = {
  ...Object.fromEntries(Object.keys(retiredMusicCapabilities).map((id) => [id, MUSIC3_DEPRECATED_REASON])),
  qwen_t2i: QWEN_T2I_DEPRECATED_REASON,
};
export const DEPRECATED_WORKFLOW_IDS = Object.keys(retiredWorkflowReasons);
/** Why a retired workflow id can no longer run (undefined for a live or unknown id). */
export const deprecatedWorkflowReason = (workflowId: string): string | undefined => retiredWorkflowReasons[workflowId];
export function resolveWorkflowExecutionBindings(workflowId: string, rawContext: z.input<typeof WorkflowExecutionContext> = {}): WorkflowExecutionResult {
  const context = WorkflowExecutionContext.parse(rawContext);
  const errors: string[] = [];
  if (deprecatedWorkflowReason(workflowId)) errors.push(deprecatedWorkflowReason(workflowId)!);
  else if (!WORKFLOW_IMPLEMENTATIONS.some((impl) => impl.workflow_id === workflowId)) errors.push("未知逻辑工作流");
  const explicitBackend = context.explicit_binding_id ? EXECUTION_BINDINGS.find((binding) => binding.workflow_id === workflowId && binding.binding_id === context.explicit_binding_id)?.backend_id : undefined;
  const requestedBackend = context.backend_id ?? (context.backend === "cloud" ? "runninghub" : context.backend === "local" ? "comfyui" : context.backend === "system" ? "system" : explicitBackend);
  if (context.backend_id && context.backend && requestedBackend !== (context.backend === "cloud" ? "runninghub" : context.backend === "local" ? "comfyui" : "system")) errors.push("执行后端选择互相冲突");
  const bindings = EXECUTION_BINDINGS.filter((binding) => binding.workflow_id === workflowId).map((binding) => {
    const reportedReady = context.available_binding_ids?.includes(binding.binding_id);
    const reasons: string[] = [];
    if (context.unavailable_binding_ids.includes(binding.binding_id)) reasons.push("此执行入口当前不可用");
    if (binding.status === "unavailable") reasons.push(binding.reason);
    else if (context.available_binding_ids ? !reportedReady : !binding.configured || binding.status !== "ready") reasons.push(binding.reason);
    if (requestedBackend ? binding.backend_id !== requestedBackend : binding.backend_id === "runninghub") reasons.push("执行后端尚未被选定或与请求不一致");
    reasons.push(...errors);
    return { ...binding, ready: !reasons.length, reasons: reasons.length ? reasons : ["已选逻辑工作流的执行入口就绪"] };
  });
  let selected_binding_id: string | null = null;
  if (context.explicit_binding_id) {
    const explicit = bindings.find((binding) => binding.binding_id === context.explicit_binding_id);
    if (!explicit) errors.push("显式执行入口不属于已选逻辑工作流");
    else if (!explicit.ready) errors.push(...explicit.reasons);
    else selected_binding_id = explicit.binding_id;
  } else if (!errors.length) selected_binding_id = bindings.find((binding) => binding.ready)?.binding_id ?? null;
  return { preview_only: true, workflow_id: workflowId, bindings, selected_binding_id, selection_required: selected_binding_id === null, errors };
}

const capabilitiesOf = (...functionIds: string[]) => CAPABILITY_CATALOG.filter((group) => functionIds.includes(group.function_id)).flatMap((group) => group.capabilities.map((cap) => cap.capability_id));
// Prompt-only video and video from reference images are different input semantics: neither route takes the other's capability.
const TEXT_TO_VIDEO = "video.text_to_video";
/**
 * What each workspace route gives a logical entry (capability family, number of input images) and the catalogued operations that prepare and
 * submit its candidates. A music candidate is submitted by advancing its production plan (after its source review and budget gate), not by a
 * direct graph.job-submit on the node.
 */
const WORKSPACE_ROUTES: Readonly<Record<WorkspaceBindingRoute, { label: string; capability_ids: readonly string[]; images: number; operation_ids: readonly string[] }>> = {
  image_generate: { label: "图片生成（不带源图）", capability_ids: capabilitiesOf("image_generation", "image_edit"), images: 0, operation_ids: ["image.prepare", "graph.job-submit"] },
  image_edit: { label: "图片编辑（一张源图）", capability_ids: capabilitiesOf("image_generation", "image_edit"), images: 1, operation_ids: ["image.prepare", "graph.job-submit"] },
  image_upscale: { label: "图片超清放大（一张源图）", capability_ids: ["image.upscale"], images: 1, operation_ids: ["image.prepare", "graph.job-submit"] },
  image_local_edit: { label: "图片局部编辑（原图与蒙版）", capability_ids: ["high_res_local_edit"], images: 1, operation_ids: ["image.prepare", "graph.job-submit"] },
  video_text: { label: "纯文本视频（不带图）", capability_ids: [TEXT_TO_VIDEO], images: 0, operation_ids: ["video.prepare", "graph.job-submit"] },
  video_first_frame: { label: "首帧视频（一张首帧）", capability_ids: capabilitiesOf("video_generation").filter((cap) => cap !== TEXT_TO_VIDEO), images: 1, operation_ids: ["video.prepare", "graph.job-submit"] },
  music_native_comfy_yue2: { label: "原生 Comfy YuE2 歌曲生成", capability_ids: ["audio.music"], images: 0, operation_ids: ["music.bindings", "music.simple-prepare", "graph.job-submit", "music.simple-complete"] },
};
for (const facts of Object.values(WORKSPACE_ROUTES)) for (const id of facts.operation_ids)
  if (!PLATFORM_OPERATIONS.some((operation) => operation.operation_id === id)) throw new Error(`workspace route names an operation outside the catalog: ${id}`);

export type WorkspaceBindingAssociation = {
  state: "explicit" | "unmapped" | "rejected"; workflow_id: string | null; declared_workflow_id: string | null;
  capability_ids: string[]; operation_ids: string[]; reason: string | null;
};
/**
 * The catalog association of one workspace binding, from its explicitly written `logical_workflow_id` only (never its title or model name).
 * Absent: unmapped. Unknown, an alias, a Skill/recipe/node-executor entry, or an entry whose capabilities or input rule (images, mask, reference
 * audio) contradict the route: rejected with the reason, and the binding's execution is unaffected. Pure: no readiness, no scheduling.
 */
export function resolveWorkspaceBindingAssociation(route: WorkspaceBindingRoute, declared: string | null): WorkspaceBindingAssociation {
  const none = { workflow_id: null, capability_ids: [], operation_ids: [] };
  if (declared === null) return { state: "unmapped", ...none, declared_workflow_id: null, reason: null };
  const facts = WORKSPACE_ROUTES[route], impl = WORKFLOW_IMPLEMENTATIONS.find((entry) => entry.workflow_id === declared);
  const reject = (reason: string): WorkspaceBindingAssociation => ({ state: "rejected", ...none, declared_workflow_id: declared, reason });
  if (!impl) return reject((DEPRECATED_WORKFLOW_IDS as readonly string[]).includes(declared) ? `已停用的逻辑工作流：${declared}` : `未知逻辑工作流：${declared}`);
  if (impl.workspace_route && impl.workspace_route !== route) return reject(`${declared} 只属于工作区路线 ${impl.workspace_route}，本绑定是 ${route}`);
  if (impl.support_status === "alias") return reject(`${declared} 是共享实现的目录别名，不是独立实现`);
  if (impl.execution_type !== "pipeline" && impl.execution_type !== "workflow_template") return reject(`${declared} 的执行方式是 ${impl.execution_type}，不是固定工作流`);
  if (!impl.capability_ids.some((cap) => facts.capability_ids.includes(cap))) return reject(`${declared} 的能力与${facts.label}不符`);
  const { reference_count: range, has_mask: mask, has_reference_audio: audio } = impl.input_constraints;
  if (!rangeMatches(range, facts.images) || mask === true && route !== 'image_local_edit' || audio === true) return reject(`${declared} 的输入约束与${facts.label}冲突`);
  return { state: "explicit", workflow_id: declared, declared_workflow_id: declared, capability_ids: [...impl.capability_ids], operation_ids: [...facts.operation_ids], reason: null };
}

export const SkillRouteCandidate = z.object({
  workflow_id: z.string(), name: z.string(), priority: z.number().int(), eligible: z.boolean(),
  blockers: z.array(z.string()), matched_rule_ids: z.array(z.string()), reasons: z.array(z.string()),
}).strict();
export const SkillRouteResult = z.object({
  preview_only: z.literal(true),
  capability_id: z.string(), routing_status: SkillRoutingStatus, candidates: z.array(SkillRouteCandidate),
  selected_workflow_id: z.string().nullable(), selection_required: z.boolean(), errors: z.array(z.string()),
}).strict();
export type SkillRouteResult = z.infer<typeof SkillRouteResult>;
export const CapabilityCatalogResponse = z.object({ categories: z.array(CapabilityFunction), implementations: z.array(WorkflowImplementation), execution_bindings: z.array(ExecutionBinding).default([]) }).strict();
export type CapabilityCatalogResponse = z.infer<typeof CapabilityCatalogResponse>;
export const CapabilitiesResponse = CapabilityCatalogResponse;
export type CapabilitiesResponse = z.infer<typeof CapabilitiesResponse>;
export const SkillRouteRequest = SkillRouteContext;
export type SkillRouteRequest = z.infer<typeof SkillRouteRequest>;
export const SkillRouteResponse = SkillRouteResult;
export type SkillRouteResponse = z.infer<typeof SkillRouteResponse>;

type RoutableSkill = { capability_ids: string[]; routing_rules: SkillRoutingRule[]; routing_status: SkillRoutingStatus };
/** Project legacy backend-conditioned rules into functional routing without losing custom priority or unrelated Skill fields. */
export function normalizeSkillRoutingForBackendSeparation<T extends RoutableSkill>(skill: T): T {
  const rules = new Map<string, SkillRoutingRule>();
  for (const previous of skill.routing_rules) {
    if (previous.workflow_id === "runninghub.image") continue;
    const workflow_id = ["comfyui.h3.video", "runninghub.h3.video"].includes(previous.workflow_id) ? "h3_reference_video" : previous.workflow_id;
    const { backend: _backend, available: _available, requires_resources: _resources, ...conditions } = previous.when;
    const when = SkillRoutingWhen.parse(conditions);
    const mapped = { ...previous, workflow_id, when };
    const key = JSON.stringify([mapped.capability_id, workflow_id, when]);
    const existing = rules.get(key);
    if (!existing || mapped.priority > existing.priority) rules.set(key, mapped);
  }
  const used = new Set<string>();
  const routing_rules = [...rules.values()].map((route) => {
    let rule_id = route.rule_id;
    let suffix = 2;
    while (used.has(rule_id)) rule_id = `${route.rule_id}:${suffix++}`;
    used.add(rule_id);
    return { ...route, rule_id };
  });
  return { ...skill, routing_rules };
}
/** Cross-field configuration checks, separate from CreativeSkill so partial updates remain available. */
export function validateSkillRouting(skill: RoutableSkill): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  const knownCapabilities = new Set(CAPABILITY_CATALOG.flatMap((group) => group.capabilities.map((cap) => cap.capability_id)));
  for (const cap of skill.capability_ids) if (!knownCapabilities.has(cap)) errors.push(`未知二级能力：${cap}`);
  if (new Set(skill.capability_ids).size !== skill.capability_ids.length) errors.push("能力 ID 不可重复");
  const ids = new Set<string>();
  for (const route of skill.routing_rules) {
    if (ids.has(route.rule_id)) errors.push(`规则 ID 重复：${route.rule_id}`);
    ids.add(route.rule_id);
    if (!skill.capability_ids.includes(route.capability_id)) errors.push(`规则能力未在 Skill 中声明：${route.capability_id}`);
    const impl = WORKFLOW_IMPLEMENTATIONS.find((entry) => entry.workflow_id === route.workflow_id);
    const retired = deprecatedWorkflowReason(route.workflow_id) !== undefined;
    if (retired && !retiredMusicCapabilities[route.workflow_id]) errors.push(`已停用的工作流不能作为路由目标：${route.workflow_id}`);
    else if (retired && route.capability_id !== retiredMusicCapabilities[route.workflow_id]) errors.push(`工作流不支持规则能力：${route.workflow_id}/${route.capability_id}`);
    if (!impl && !(DEPRECATED_WORKFLOW_IDS as readonly string[]).includes(route.workflow_id)) errors.push(`未知工作流实现：${route.workflow_id}`);
    else if (impl?.workspace_route) errors.push(`工作区固定路线条目只用于绑定发现与溯源，不能作为Skill路由目标：${route.workflow_id}`);
    else if (impl && !impl.capability_ids.includes(route.capability_id)) errors.push(`工作流不支持规则能力：${route.workflow_id}/${route.capability_id}`);
  }
  return { ok: errors.length === 0, errors };
}
const rangeMatches = (range: z.infer<typeof ReferenceCountRange> | undefined, count: number): boolean =>
  !range || (range.min === undefined || count >= range.min) && (range.max === undefined || count <= range.max);
function whenMatches(when: SkillRoutingWhen, context: SkillRouteContext): boolean {
  return (!when.scene || context.scene !== undefined && when.scene.includes(context.scene)) &&
    rangeMatches(when.reference_count, context.reference_count) &&
    (when.has_mask === undefined || when.has_mask === context.has_mask) &&
    (when.has_reference_audio === undefined || when.has_reference_audio === context.has_reference_audio) &&
    (!when.objective || when.objective === context.objective);
}

/** Pure preview: no queue, backend probing, config writes, or execution. Highest matched priority wins; ties keep catalog order. */
export function resolveSkillWorkflowRoute(skill: RoutableSkill, rawContext: z.input<typeof SkillRouteContext>): SkillRouteResult {
  const context = SkillRouteContext.parse(rawContext);
  const cardWorkflow = context.capability_id === "image.character_sheet" ? (context.reference_count ? "qwen21_regular_edit" : "krea2_character_card") : undefined;
  const errors: string[] = validateSkillRouting(skill).errors;
  if (!CAPABILITY_CATALOG.some((group) => group.capabilities.some((cap) => cap.capability_id === context.capability_id))) errors.push("未知二级能力");
  if (!skill.capability_ids.includes(context.capability_id)) errors.push("此 Skill 未声明该能力");
  const retiredRoute = context.explicit_workflow_id ? (deprecatedWorkflowReason(context.explicit_workflow_id) ? context.explicit_workflow_id : undefined)
    : skill.routing_rules.find((route) => route.enabled && route.capability_id === context.capability_id && deprecatedWorkflowReason(route.workflow_id) && whenMatches(route.when, context))?.workflow_id;
  if (['audio.music_plan', 'audio.music_render_exact', 'audio.music_render_edited', 'audio.music_cover'].includes(context.capability_id)) errors.push(MUSIC3_DEPRECATED_REASON);
  else if (retiredRoute) errors.push(deprecatedWorkflowReason(retiredRoute)!);
  const candidates = WORKFLOW_IMPLEMENTATIONS.filter((impl) => impl.capability_ids.includes(context.capability_id) && !impl.workspace_route).map((impl) => {
    const available = impl.available;
    const rules = skill.routing_rules.filter((rule) => rule.capability_id === context.capability_id && rule.workflow_id === impl.workflow_id);
    const matched = rules.filter((rule) => rule.enabled && whenMatches(rule.when, context));
    const blockers: string[] = [];
    if (cardWorkflow && impl.workflow_id !== cardWorkflow) blockers.push("人物规范卡固定按实际参考图数量路由：无图Krea 2加规范卡LoRA，有图Qwen-Image-2.1");
    if (!available) blockers.push("逻辑工作流所需的功能实现尚未接通");
    if (!rangeMatches(impl.input_constraints.reference_count, context.reference_count)) blockers.push("参考图数量不满足输入约束");
    if (impl.input_constraints.has_mask === true && !context.has_mask) blockers.push("此实现必须提供遮罩");
    if (impl.input_constraints.has_reference_audio === true && !context.has_reference_audio) blockers.push("此实现必须提供参考音频");
    if (context.capability_id === "high_res_local_edit" && !context.has_mask) blockers.push("高分局部编辑必须提供遮罩");
    if (errors.length) blockers.push(...errors);
    return { workflow_id: impl.workflow_id, name: impl.name, priority: matched.length ? Math.max(...matched.map((rule) => rule.priority)) : 0,
      eligible: blockers.length === 0, blockers, matched_rule_ids: matched.map((rule) => rule.rule_id),
      reasons: [...(matched.length ? matched.map((rule) => rule.reason).filter(Boolean) : ["当前条件未匹配启用的路由规则"]),
        ...(context.capability_id === "regular_edit" && context.objective === "preserve_region" ? ["需要保护未选区域时，建议切换至 high_res_local_edit 能力并提供遮罩"] : [])] };
  }).sort((a, b) => Number(b.eligible) - Number(a.eligible) || Number(Boolean(b.matched_rule_ids.length)) - Number(Boolean(a.matched_rule_ids.length)) || b.priority - a.priority);
  let selected_workflow_id: string | null = null;
  if (context.explicit_workflow_id) {
    const explicit = candidates.find((candidate) => candidate.workflow_id === context.explicit_workflow_id);
    if (!explicit) errors.push("显式指定的工作流不属于请求能力");
    else if (!explicit.eligible) errors.push(...explicit.blockers.map((blocker) => `显式工作流不可选：${blocker}`));
    else selected_workflow_id = explicit.workflow_id;
  } else if (cardWorkflow && !errors.length) {
    selected_workflow_id = candidates.find((candidate) => candidate.workflow_id === cardWorkflow && candidate.eligible)?.workflow_id ?? null;
  } else if (skill.routing_status === "approved" && !errors.length) {
    selected_workflow_id = candidates.find((candidate) => candidate.eligible && candidate.matched_rule_ids.length)?.workflow_id ?? null;
  }
  return { preview_only: true, capability_id: context.capability_id, routing_status: cardWorkflow ? "approved" : skill.routing_status, candidates, selected_workflow_id,
    selection_required: selected_workflow_id === null, errors };
}

export type SkillRoutingConfiguration = RoutableSkill & { source_ref?: string };
const rule = (capability_id: string, workflow_id: string, priority: number, reason: string, when: SkillRoutingWhen = {}): SkillRoutingRule =>
  ({ rule_id: `${capability_id}:${workflow_id}:${priority}`, capability_id, workflow_id, priority, enabled: true, when, reason });
const imageGenerationRules = [
  rule("image.text_to_image", "krea2_turbo_t2i_i2i", 60, "摄影风格与快速打样的默认建议", {}),
  rule("image.text_to_image", "krea2_turbo_t2i_i2i", 100, "快速生成优先 Krea Turbo", { objective: "speed" }),
  rule("image.text_to_image", "krea2_character_card", 120, "无人物参考的规范卡固定Krea 2加规范卡LoRA", { scene: ["character_sheet", "character_card"], reference_count: { max: 0 } }),
  rule("image.character_sheet", "krea2_character_card", 120, "无人物参考的规范卡固定Krea 2加规范卡LoRA", { reference_count: { max: 0 } }),
  rule("image.character_sheet", "qwen21_regular_edit", 120, "有人物参考的规范卡固定Qwen-Image-2.1参考编辑", { reference_count: { min: 1, max: 16 } }),
  rule("image.asset_design", "assets_krea", 80, "服装与发型摄影资产默认 Krea", {}),
];
const imageEditRules = [
  rule("regular_edit", "qwen21_regular_edit", 100, "新常规编辑分支优先于旧目录", {}),
  rule("regular_edit", "qwen_edit_multi_ref", 80, "多参考旧目录作为兼容备选", { reference_count: { min: 2, max: 16 } }),
  rule("regular_edit", "qwen_edit_basic", 60, "基础旧编辑作为兼容备选", {}),
  rule("regular_edit", "qwen_edit_upscale", 40, "旧高清重绘名称不表示独立超分实现", {}),
  rule("high_res_local_edit", "qwen21_high_res_local_edit", 150, "高分局部裁剪并保护未选区域", { has_mask: true }),
  rule("high_res_local_edit", "tool.image.inpaint", 50, "工具入口作为已知区域约束下的备选", { has_mask: true }),
  rule("outpaint", "qwen21_outpaint", 120, "专用扩图分支优先", {}),
  rule("outpaint", "tool.image.outpaint", 50, "旧扩图工具入口备选", {}),
  rule("image.image_to_image", "qwen_edit_basic", 60, "旧图生图目录兼容", {}),
  rule("image.image_to_image", "qwen_edit_multi_ref", 80, "有附加参考图时可选多图目录，复用图生图编译器", { reference_count: { min: 2, max: 16 } }),
];
const config = (capability_ids: string[], routing_rules: SkillRoutingRule[], source_ref?: string): SkillRoutingConfiguration =>
  ({ capability_ids, routing_rules, routing_status: "draft", ...(source_ref ? { source_ref } : {}) });
export const DEFAULT_SKILL_ROUTING: Record<string, SkillRoutingConfiguration> = {
  "human-presence": config(["agent.style", "agent.direction"], [], ".agents/skills/human-presence/SKILL.md"),
  "reference-video-remix": config(["agent.direction"], [], ".agents/skills/reference-video-remix/SKILL.md"),
  "mv-storyboard-director": config(["agent.direction"], [], ".agents/skills/mv-storyboard-director/SKILL.md"),
  "digital-human-singing": { ...config(["video.digital_human_singing", "video.audio_driven_singing", "video.singing_continuation", "audio.trim", "subtitle.generate_srt", "image.character_sheet", "image.upscale", "video.upscale", "timeline.assembly", "gate.review"], [
    rule("video.digital_human_singing", "digital-human-singing", 100, "通过数字人演唱 Skill 编排原子任务；入口指引不直接执行整曲"),
    rule("video.audio_driven_singing", "h3_singing_single", 100, "锁定原曲区间与参考素材后逐镜生成；20步 Singularity 为演唱配置", { reference_count: { min: 1 }, has_reference_audio: true }),
    rule("video.singing_continuation", "h3_singing_continuation", 100, "同镜续接依赖前序已选版本及 Latent 散列，不跨镜复用 latest", { has_reference_audio: true }),
    rule("audio.trim", "tool.audio.trim", 100, "按冻结原曲时间裁出逐镜音频，记录精确区间"),
    rule("subtitle.generate_srt", "r2t2_subtitle_srt", 100, "实唱转写生成逐句字幕，唱词与时间人工核对"),
    rule("image.character_sheet", "krea2_character_card", 100, "缺少人物素材时用 Krea 2 人物规范卡 LoRA"),
    rule("image.upscale", "rtx_image", 100, "演唱素材可选 RTX 图像超分；就绪单独验证"),
    rule("video.upscale", "rtx_video", 100, "原分辨率整片及切点审查通过后单次 RTX HIGH 超分，接近1080交付"),
    rule("timeline.assembly", "creative.timeline", 100, "按原曲时间装配已选镜头，锁定完整原音避免重复拼接音轨"),
    rule("gate.review", "stage_gate.review", 100, "前置审最终输入，后置审实际镜头及切点，分别绑定版本散列"),
  ], ".agents/skills/digital-human-singing/SKILL.md"), routing_status: "approved" },
  "speech-transcription": { ...config(["audio.transcribe", "subtitle.generate_srt"], [rule("audio.transcribe", "r2t2_transcribe", 100, "默认 R2T2 真实语音识别，支持上下文与热词"), rule("subtitle.generate_srt", "r2t2_subtitle_srt", 100, "按真实分段导出 SRT 并提示时间需校对")], ".agents/skills/speech-transcription/SKILL.md"), routing_status: "approved" },
  "music-production": { ...config(["audio.music_production", "audio.music", "audio.master"], [rule("audio.master", "tool.audio.master", 100, "本地确定性双遍响度处理与实测报告，候选仍需听审"), rule("audio.music_production", "music-production", 100, "由父Skill规划歌曲，原生生成沿用music-workspace run")], ".agents/skills/music-production/SKILL.md"), routing_status: "approved" },
  "music-generation": { ...config(["audio.music", "audio.music_cover"], [], ".agents/skills/music-generation/SKILL.md"), routing_status: "approved" },
  "audio-voice": config(["audio.tts", "audio.trim"], [rule("audio.tts", "windows.sapi", 100, "Windows 已安装语音合成器"), rule("audio.trim", "tool.audio.trim", 100, "按音频时间范围裁剪")], ".agents/skills/audio-voice/SKILL.md"),
  "timeline-edit": config(["timeline.assembly", "video.trim", "video.frames", "video.extract_audio", "audio.trim"], [rule("timeline.assembly", "creative.timeline", 100, "轨道锁定后统一合成"), rule("video.trim", "tool.video.trim", 100, "视频时间段裁剪"), rule("video.frames", "tool.video.frames", 100, "确定性抽帧"), rule("video.extract_audio", "tool.video.extract_audio", 100, "提取原始音轨"), rule("audio.trim", "tool.audio.trim", 100, "音频时间段裁剪")], ".agents/skills/timeline-edit/SKILL.md"),
  "media-review": config(["agent.judge", "gate.review"], [rule("agent.judge", "agent.judge", 100, "基于媒体证据评审"), rule("gate.review", "stage_gate.review", 100, "绑定具体候选的阶段验收")], ".agents/skills/media-review/SKILL.md"),
  "workflow-guide": config(["workflow.execute", "video.upscale", "image.upscale"], [rule("workflow.execute", "workflow.new", 100, "固定版本及输入输出契约后执行"), rule("video.upscale", "vosr2_video", 100, "固定 VOSR2 视频工作流版本后使用", {}), rule("image.upscale", "ultrasharp", 80, "已接通的 UltraSharp 执行器优先", {}), rule("image.upscale", "vosr2_image", 70, "固定 VOSR2 图像工作流版本后作为备选", {})], ".agents/skills/workflow-guide/SKILL.md"),
  "browser-collect": config(["agent.browser", "material.import"], [rule("agent.browser", "agent.browser", 100, "浏览检索并保留来源"), rule("material.import", "material.import", 100, "将选中素材导入平台")], ".agents/skills/browser-collect/SKILL.md"),
  "krea2-image-gen": config(["image.text_to_image", "image.character_sheet", "image.asset_design"], imageGenerationRules, ".agents/skills/comfy-studio/SKILL.md"),
  "image-edit-forge": config(["image.text_to_image", "image.image_to_image", "regular_edit", "high_res_local_edit", "outpaint", "image.character_sheet", "image.asset_design"], [...imageGenerationRules, ...imageEditRules], ".agents/skills/image-edit-forge/SKILL.md"),
  "asset-forge": config(["image.asset_design", "image.character_sheet", "agent.style"], [...imageGenerationRules.filter((r) => ["image.asset_design", "image.character_sheet"].includes(r.capability_id)), rule("agent.style", "agent.stylist", 100, "造型策划交给 Stylist Agent")], ".agents/skills/asset-forge/SKILL.md"),
  "comfy-drama-studio": config(["drama.production", "agent.direction", "video.reference_to_video", "timeline.assembly", "gate.review"], [rule("drama.production", "comfy-drama-studio", 100, "使用结构化生产配方"), rule("agent.direction", "agent.director", 100, "导演与分镜规划"), rule("video.reference_to_video", "h3_reference_video", 100, "H3 参考视频生成；执行入口另行配置与选择"), rule("timeline.assembly", "creative.timeline", 100, "锁定素材后统一装配"), rule("gate.review", "stage_gate.review", 100, "阶段验收")], ".agents/skills/comfy-drama-studio/SKILL.md"),
  "h3-prompt-writing": config(["video.reference_to_video"], [rule("video.reference_to_video", "h3_reference_video", 100, "H3 参考视频生成；执行后端不影响工作流推荐")], ".agents/skills/h3-prompt-writing/SKILL.md"),
  "dance-motion-transfer": config(["video.motion_transfer"], [rule("video.motion_transfer", "dance-motion-transfer", 100, "锁定参考视频与首帧后使用动作迁移配方", {})], ".agents/skills/dance-motion-transfer/SKILL.md"),
  "humanizer": config(["text.compose"], [rule("text.compose", "agent.writer", 100, "文本润色由 Writer Agent 执行")], ".agents/skills/humanizer/SKILL.md"),
  "social-publisher": config(["delivery.publish"], [rule("delivery.publish", "delivery.platform", 100, "以平台执行器输出真实分发回执")], ".agents/skills/social-publisher/SKILL.md"),
};
