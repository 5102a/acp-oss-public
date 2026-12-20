import { GraphNode, MUSIC_POSTPRODUCTION_MASTER_DEFAULTS, MUSIC_POSTPRODUCTION_MIX_DEFAULTS, MUSIC_POSTPRODUCTION_STEM_DEFAULTS, getNodeDefinition, portsForNodeConfig, projectLegacyNodeConfig } from "@acp/contract";
import { type WorkflowIOSchema } from "@acp/contract/workflows";
import { normalizeCanonicalGraphNode } from "@acp/sdk/node-config-compat";
import { api } from "./api.ts";
import { UPSCALE_WORKFLOWS, ensureUpscaleWorkflow } from "./features/workflows/upscale-workflows.ts";
import { ASR_WORKFLOWS, ensureAsrWorkflow } from "./features/workflows/asr-workflows.ts";
import { ATOMIC_WORKFLOWS, ensureAtomicWorkflow } from "./features/workflows/atomic-workflows.ts";
import { isAsrIOSchema } from "./features/node-ops/asr-inputs.ts";

export type CatalogPort = {
  name: string;
  kind: string;
  direction: "in" | "out";
  required: boolean;
};

export type NodeTemplate = {
  key: string; // 形如 "material.image" / "pipeline.t2i" / "workflow.<id>" / "agent.<role>"
  kind: "material" | "pipeline" | "stage_gate" | "assembly" | "delivery" | "workflow" | "agent" | "subject" | "tool";
  title: string;
  description: string;
  pipelineId?: "text-to-image" | "image-to-image" | "image-edit" | "reference-assets-to-video";
  profileRef?: string;
  defaultParams: Record<string, unknown>;
  ports: CatalogPort[];
  workflowId?: string;
  ioSchema?: WorkflowIOSchema;
  builtinWorkflowId?: string;
  workflowCategory?: string;
  functionCategory?: "audio" | "image" | "video";
  case_images?: (string | { url?: string; thumb_url?: string; material_id?: string; [key: string]: unknown })[];
  preview_nodes?: string[];
  /** Runs only on the local GPU: the library hides it while the Runtime has the local GPU off. Nodes already on a canvas stay readable. */
  localGpuOnly?: boolean;
};
export type CatalogCategory = {
  key: string;
  label: string;
  items: NodeTemplate[];
};

export const DND_MIME = "application/x-acp-node-template";

export const LEGACY_NODE_CATALOG: CatalogCategory[] = [
  {
    key: "material",
    label: "物料载入",
    items: [
      {
        key: "material.image",
        kind: "material",
        title: "图像素材",
        description: "载入或引用首帧/分镜/主体参考图像",
        defaultParams: {
          role: "first_frame",
          label: "首帧图像",
        },
        ports: [
          { name: "image", kind: "material.image", direction: "out", required: false },
        ],
      },
      {
        key: "material.video",
        kind: "material",
        title: "视频素材",
        description: "载入或引用参考视频/动作素材",
        defaultParams: {
          role: "reference_image",
          label: "参考视频",
        },
        ports: [
          { name: "video", kind: "material.video", direction: "out", required: false },
        ],
      },
      {
        key: "material.audio",
        kind: "material",
        title: "音频素材",
        description: "载入或引用配音/背景音乐/音效",
        defaultParams: {
          role: "audio",
          label: "配音音频",
        },
        ports: [
          { name: "audio", kind: "material.audio", direction: "out", required: false },
        ],
      },
      {
        key: "material.text",
        kind: "material",
        title: "文本素材",
        description: "载入剧本文档/分镜台词/提示词文本",
        defaultParams: {
          role: "storyboard",
          label: "分镜文本",
        },
        ports: [
          { name: "text", kind: "scalar.text", direction: "out", required: false },
        ],
      },
    ],
  },
  {
    key: "pipeline",
    label: "生成引擎",
    items: [
      {
        key: "pipeline.t2i",
        kind: "pipeline",
        title: "文生图引擎",
        description: "根据文本提示词生成高精度图像 (text-to-image)",
        pipelineId: "text-to-image",
        profileRef: "krea.turbo",
        defaultParams: {
          text: "",
          preferred_backend: "local",
        },
        ports: [
          { name: "text", kind: "scalar.text", direction: "in", required: false },
          { name: "image", kind: "material.image", direction: "out", required: false },
        ],
      },
      {
        key: "pipeline.i2i",
        kind: "pipeline",
        title: "图生图引擎",
        description: "参考原图与文本提示词生成衍生图像 (image-to-image)",
        pipelineId: "image-to-image",
        profileRef: "krea.realism",
        defaultParams: {
          text: "",
          preferred_backend: "local",
        },
        ports: [
          { name: "image", kind: "material.image", direction: "in", required: true },
          { name: "text", kind: "scalar.text", direction: "in", required: false },
          { name: "image", kind: "material.image", direction: "out", required: false },
        ],
      },
      {
        key: "pipeline.edit",
        kind: "pipeline",
        title: "图像编辑引擎",
        description: "基于指令或参考进行保真换头/换身/重绘 (image-edit)",
        pipelineId: "image-edit",
        profileRef: "image-edit.qwen.standard",
        defaultParams: {
          text: "",
          preferred_backend: "local",
        },
        ports: [
          { name: "image", kind: "material.image", direction: "in", required: true },
          { name: "text", kind: "scalar.text", direction: "in", required: false },
          { name: "image", kind: "material.image", direction: "out", required: false },
        ],
      },
      {
        key: "pipeline.h3video",
        kind: "pipeline",
        title: "H3 音画视频引擎",
        description: "MiniMax H3 音画同生视频生成 (reference-assets-to-video)",
        pipelineId: "reference-assets-to-video",
        profileRef: "video.h3.standard",
        defaultParams: {
          text: "",
        },
        ports: [
          { name: "first_frame", kind: "material.image", direction: "in", required: true },
          { name: "ref_audio", kind: "material.audio", direction: "in", required: false },
          { name: "text", kind: "scalar.text", direction: "in", required: false },
          { name: "video", kind: "material.video", direction: "out", required: false },
        ],
      },
    ],
  },
  {
    key: "stage_gate",
    label: "质检门禁",
    items: [
      {
        key: "stage_gate.review",
        kind: "stage_gate",
        title: "质检审核门禁",
        description: "人工或自动质量评分门禁拦截，确保交付标准",
        defaultParams: {},
        ports: [
          { name: "input_image", kind: "material.image", direction: "in", required: false },
          { name: "output_image", kind: "material.image", direction: "out", required: false },
        ],
      },
    ],
  },
  {
    key: "assembly",
    label: "后期装配",
    items: [
      {
        key: "assembly.mux",
        kind: "assembly",
        title: "音视频混流",
        description: "将视频画面与配音/音效混流合成 (audio_mux)",
        defaultParams: {
          mode: "audio_mux",
        },
        ports: [
          { name: "video", kind: "material.video", direction: "in", required: true },
          { name: "audio", kind: "material.audio", direction: "in", required: true },
          { name: "output", kind: "material.video", direction: "out", required: false },
        ],
      },
      {
        key: "assembly.concat",
        kind: "assembly",
        title: "多片段拼接",
        description: "将多个连续分镜视频片段拼接成片 (video_concat)",
        defaultParams: {
          mode: "video_concat",
        },
        ports: [
          { name: "video_1", kind: "material.video", direction: "in", required: true },
          { name: "video_2", kind: "material.video", direction: "in", required: false },
          { name: "output", kind: "material.video", direction: "out", required: false },
        ],
      },
      {
        key: "assembly.subtitle",
        kind: "assembly",
        title: "字幕压制",
        description: "烧录分镜台词或歌词字幕到视频画面 (subtitle_burn)",
        defaultParams: {
          mode: "subtitle_burn",
        },
        ports: [
          { name: "video", kind: "material.video", direction: "in", required: true },
          { name: "subtitle", kind: "material.subtitle", direction: "in", required: false },
          { name: "output", kind: "material.video", direction: "out", required: false },
        ],
      },
    ],
  },
  {
    key: "delivery",
    label: "交付分发",
    items: [
      {
        key: "delivery.file",
        kind: "delivery",
        title: "文件导出",
        description: "导出成片至本地文件系统或下载目录",
        defaultParams: {
          channel: "file",
        },
        ports: [
          { name: "video", kind: "material.video", direction: "in", required: false },
          { name: "image", kind: "material.image", direction: "in", required: false },
        ],
      },
      {
        key: "delivery.douyin",
        kind: "delivery",
        title: "抖音分发",
        description: "自动化推送到抖音创作者平台待发布",
        defaultParams: {
          channel: "douyin",
        },
        ports: [
          { name: "video", kind: "material.video", direction: "in", required: true },
        ],
      },
      {
        key: "delivery.kuaishou",
        kind: "delivery",
        title: "快手分发",
        description: "自动化推送到快手创作者平台待发布",
        defaultParams: {
          channel: "kuaishou",
        },
        ports: [
          { name: "video", kind: "material.video", direction: "in", required: true },
        ],
      },
      {
        key: "delivery.xiaohongshu",
        kind: "delivery",
        title: "小红书分发",
        description: "自动化推送到小红书创作者服务平台待发布",
        defaultParams: {
          channel: "xiaohongshu",
        },
        ports: [
          { name: "image", kind: "material.image", direction: "in", required: false },
          { name: "video", kind: "material.video", direction: "in", required: false },
        ],
      },
    ],
  },
  {
    key: "workflow",
    label: "工作流封装",
    items: [],
  },
  {
    key: "agent",
    label: "Agent 节点",
    items: [
      {
        key: "agent.writer",
        kind: "agent",
        title: "编剧 Agent",
        description: "多智能体编剧：根据故事主题规划故事大纲、分镜剧情与角色台词",
        defaultParams: {
          agent_role: "writer",
          goal_template: "根据输入主题生成故事大纲与分镜台词脚本",
        },
        ports: [
          { name: "theme", kind: "scalar.text", direction: "in", required: true },
          { name: "script", kind: "scalar.text", direction: "out", required: true },
        ],
      },
      {
        key: "agent.stylist",
        kind: "agent",
        title: "造型总监 Agent",
        description: "角色造型工坊：生成服装穿搭与发型资产，输出无面人台打样与提示词",
        defaultParams: {
          agent_role: "stylist",
          goal_template: "根据角色设定设计服装与发型资产，并进行商业棚拍打样",
          model: "krea",
        },
        ports: [
          { name: "character", kind: "scalar.text", direction: "in", required: false },
          { name: "ref_image", kind: "material.image", direction: "in", required: false },
          { name: "outfit_1", kind: "material.image", direction: "out", required: false },
          { name: "outfit_2", kind: "material.image", direction: "out", required: false },
          { name: "hair_1", kind: "material.image", direction: "out", required: false },
          { name: "hair_2", kind: "material.image", direction: "out", required: false },
          { name: "plan", kind: "scalar.text", direction: "out", required: false },
        ],
      },
      {
        key: "agent.director",
        kind: "agent",
        title: "总控导演 Agent",
        description: "全流程总控：并发调度编剧、造型、生图与生视频任务，编排时间线",
        defaultParams: {
          agent_role: "director",
          goal_template: "总控制作全流水线多智能体协同，调度任务并组装成片时间线",
        },
        ports: [
          { name: "instruction", kind: "scalar.text", direction: "in", required: true },
          { name: "script", kind: "scalar.text", direction: "out", required: false },
          { name: "timeline", kind: "material.timeline", direction: "out", required: true },
          { name: "plan", kind: "scalar.text", direction: "out", required: false },
        ],
      },
      {
        key: "agent.judge",
        kind: "agent",
        title: "Judge 判定 Agent",
        description: "JEV Decisions 质量门禁：对生成资产进行多维度质检与一致性裁决",
        defaultParams: {
          agent_role: "judge",
          goal_template: "基于 JEV Decisions 对画面构图、美学质量与人脸一致性进行门禁裁决",
          judge_questions: [],
        },
        ports: [
          { name: "candidate", kind: "material.any", direction: "in", required: true },
          { name: "criteria", kind: "scalar.text", direction: "in", required: false },
          { name: "verdict", kind: "scalar.text", direction: "out", required: true },
        ],
      },
      {
        key: "agent.browser",
        kind: "agent",
        title: "Browser 采集 Agent",
        description: "搜索 Wikimedia Commons 公共图片/视频，预览来源并选定导入资产库",
        defaultParams: {
          agent_role: "browser",
          goal_template: "搜索真实公共素材，核对来源并选定导入",
          search_query: "",
          selected_candidate_url: "",
        },
        ports: [
          { name: "target_url", kind: "scalar.text", direction: "in", required: false },
          { name: "candidates", kind: "scalar.text", direction: "out", required: false },
          { name: "media_image", kind: "material.image", direction: "out", required: false },
          { name: "media_video", kind: "material.video", direction: "out", required: false },
        ],
      },
    ],
  },
];

// The product catalogue is 26 node types. Imported legacy graph nodes retain
// their original kind/type_id; they remain readable without occupying new
// creation slots in the V2 library.
const input = (name: string, kind: string, required = true): CatalogPort => ({ name, kind, direction: "in", required });
const output = (name: string, kind: string): CatalogPort => ({ name, kind, direction: "out", required: false });
const tool = (
  key: string,
  title: string,
  description: string,
  ports: CatalogPort[],
  defaultParams: Record<string, unknown> = {},
): NodeTemplate => ({ key: `tool.${key}`, kind: "tool", title, description, ports, defaultParams });

const localGpuTool = (template: NodeTemplate): NodeTemplate => ({ ...template, localGpuOnly: true });

/** Built-in workflows with no cloud route: they run only on the local GPU. Depth extraction has cloud bindings and stays. */
const LOCAL_GPU_ONLY_BUILTINS = new Set<string>(["rtx_image", "rtx_video", "h3_singing_single", "h3_singing_continuation", ...UPSCALE_WORKFLOWS.map((entry) => entry.id), ...ASR_WORKFLOWS.map((entry) => entry.id)]);
export const isLocalGpuOnlyBuiltin = (id: string | undefined): boolean => Boolean(id && LOCAL_GPU_ONLY_BUILTINS.has(id));

const legacy = (key: string): NodeTemplate => {
  const found = LEGACY_NODE_CATALOG.flatMap((category) => category.items).find((item) => item.key === key);
  if (!found) throw new Error(`Missing legacy node template: ${key}`);
  return found;
};

const PRESENTATION_NODE_CATALOG: CatalogCategory[] = [
  {
    key: "material",
    label: "基础创作",
    items: [
      { ...legacy("material.text"), title: "文本", description: "编辑文本，或用 Agent 与 Skill 生成提示词、剧本和文案" },
      { ...legacy("material.image"), title: "图片", description: "导入、文生图、图生图与图像编辑", defaultParams: { mode: "import", role: "reference_image", profile_ref: "krea.turbo", workflow_id: "krea2_turbo_t2i_i2i", preferred_backend: "runninghub", aspect_ratio: "1:1", width: 640, height: 640, output_count: 1 } },
      { ...legacy("material.video"), title: "视频", description: "导入视频或使用已接通的生成后端", defaultParams: { mode: "import", role: "reference_video", preferred_backend: "runninghub", aspect_ratio: "16:9", width: 864, height: 480, length: 124, runninghub_duration_seconds: 5, output_count: 1 } },
      { ...legacy("material.audio"), title: "音频", description: "导入与配音；新歌曲使用音乐工作区", defaultParams: { mode: "import", role: "audio", voice_id: "Microsoft Huihui Desktop" } },
      {
        key: "creative.timeline", kind: "assembly", title: "时间线",
        description: "编排视频、音频与字幕轨道并渲染成片",
        defaultParams: { tracks: [] },
        ports: [input("video", "material.video", false), input("audio", "material.audio", false), input("subtitle", "material.subtitle", false), output("timeline", "material.timeline"), output("video", "material.video")],
      },
      {
        key: "subject.profile", kind: "subject", title: "主体",
        description: "人物、动物或物品的跨项目设定与版本引用",
        defaultParams: { subject_id: "", subject_kind: "person" },
        ports: [output("subject", "material.subject")],
      },
    ],
  },
  {
    key: "workflow",
    label: "工作流",
    items: [{
      key: "workflow.new", kind: "workflow", title: "工作流", description: "创建空白工作流，或选用已导入的工作流",
      defaultParams: {}, ports: [],
    }],
  },
  {
    key: "process",
    label: "质检与交付",
    items: [
      {
        key: "stage_gate.review", kind: "stage_gate", title: "质检门禁", description: "读取 Judge 报告，按质量阈值或人工确认决定放行",
        defaultParams: { policy: "require_human", min_score: 80, final_delivery: false },
        ports: [input("report", "scalar.text"), input("candidate", "material.any"), output("accepted_image", "material.image"), output("accepted_video", "material.video"), output("accepted_audio", "material.audio"), output("record", "scalar.text")],
      },
      {
        key: "delivery.platform", kind: "delivery", title: "平台分发", description: "选择抖音、快手、小红书，预检并分别记录真实回执",
        defaultParams: { platforms: [], mode: "draft" },
        ports: [input("video", "material.video", false), input("image", "material.image", false), output("receipt", "material.report")],
      },
    ],
  },
  {
    key: "agent",
    label: "Agent",
    items: ["agent.writer", "agent.stylist", "agent.director", "agent.judge", "agent.browser"].map(legacy),
  },
  {
    key: "tool",
    label: "工具",
    items: [
      tool("image.grid", "图片分宫格", "将真实图片切成 2×2、3×3 或指定行列", [input("image", "material.image"), ...Array.from({ length: 4 }, (_, i) => output(`cell_${i + 1}`, "material.image"))], { rows: 2, columns: 2 }),
      tool("image.collage", "图片拼接", "按输入顺序把多张图片拼接为一张", [input("image_1", "material.image"), input("image_2", "material.image"), input("image_3", "material.image", false), input("image_4", "material.image", false), output("image", "material.image")], { layout: "horizontal" }),
      tool("image.crop_resize", "图片裁剪/缩放", "按区域裁剪或按尺寸缩放", [input("image", "material.image"), output("image", "material.image")], { mode: "resize", aspect_ratio: "free" }),
      localGpuTool(tool("image.upscale", "超清放大", "由可用的 AI 后端提升图片分辨率", [input("image", "material.image"), output("image", "material.image")], { scale: 2, model: "UltraSharp", preferred_backend: "comfyui" })),
      localGpuTool(tool("image.remove_bg", "抠图/去背景", "输出保留主体的透明图片", [input("image", "material.image"), output("image", "material.image")])),
      tool("image.erase", "图像消除", "使用遮罩移除指定区域内容", [input("image", "material.image"), input("mask", "material.mask"), output("image", "material.image")]),
      localGpuTool(tool("image.inpaint", "局部重绘", "按遮罩和指令重绘目标区域", [input("image", "material.image"), input("mask", "material.mask"), output("image", "material.image")])),
      localGpuTool(tool("image.outpaint", "扩图", "向目标画幅扩展画面", [input("image", "material.image"), output("image", "material.image")])),
      tool("video.frames", "视频抽帧", "按时间点或间隔抽取实际视频帧", [input("video", "material.video"), output("frame_1", "material.image")], { time_seconds: 0, count: 1 }),
      tool("video.trim", "视频裁剪/转码", "裁剪时间范围并输出可播放视频", [input("video", "material.video"), output("video", "material.video")], { start_seconds: 0, video_codec: "h264", crf: 23 }),
      tool("video.extract_audio", "从视频提取音频", "提取真实音轨", [input("video", "material.video"), output("audio", "material.audio")]),
      tool("audio.master", "音频母带候选", "本地双遍响度处理，48kHz/24bit WAV与实测报告，需听审", [input("audio", "material.audio"), output("audio", "material.audio"), output("report", "material.report")], { target_lufs: -16, target_true_peak_dbtp: -1.5, target_lra_lu: 11 }),
      tool("audio.trim", "音频裁剪/转码", "裁剪或转换音频编码", [input("audio", "material.audio"), output("audio", "material.audio")], { start_seconds: 0, format: "wav" }),
      tool("music.instrumental_score", "主旋律转器乐声部", "将YuE2原谱主旋律移入器乐声部，保留音高、起点、时值与和弦并输出检查报告", [input("abc", "scalar.text"), output("abc", "scalar.text"), output("report", "material.report")]),
      tool("audio.separate_stems", "人声/伴奏分轨", "CPU htdemucs 分轨，输出24bit人声、伴奏WAV与分轨报告，需听审", [input("audio", "material.audio"), output("vocal", "material.audio"), output("instrumental", "material.audio"), output("report", "material.report")], { ...MUSIC_POSTPRODUCTION_STEM_DEFAULTS }),
      tool("audio.mix_master", "分轨混音与母带", "原音+人声+伴奏固定混音与双遍母带（−16 LUFS / −1.6 dBTP），输出母带、混音与报告，需听审", [input("original_audio", "material.audio"), input("vocal", "material.audio"), input("instrumental", "material.audio"), output("master", "material.audio"), output("mix", "material.audio"), output("mix_float", "material.audio"), output("report", "material.report")], { mix: structuredClone(MUSIC_POSTPRODUCTION_MIX_DEFAULTS), master: structuredClone(MUSIC_POSTPRODUCTION_MASTER_DEFAULTS) }),
      tool("audio.listening_copy", "原音复核收听副本", "FLAC单声道16kHz，仅供模型原音复核，不能用于发行或真人试听", [input("audio", "material.audio"), output("audio", "material.audio")]),
      tool("sop.stage_producer", "SOP阶段产物", "仅由已授权SOP受管任务执行，缺能力保持阻断", [input("source", "scalar.text", false), output("document", "scalar.text")], { stage: "P1" }),
    ],
  },
];

/** The contract package owns product type, kind and default port semantics. */
export const NODE_CATALOG: CatalogCategory[] = PRESENTATION_NODE_CATALOG.map((category) => ({
  ...category,
  items: category.items.map((item) => {
    const definition = getNodeDefinition(item.key);
    if (!definition) throw new Error(`Missing product node definition: ${item.key}`);
    return {
      ...item,
      kind: definition.kind,
      ports: definition.ports.map((port) => ({ ...port })),
    };
  }),
}));

for (const builtin of UPSCALE_WORKFLOWS) {
  NODE_CATALOG.push({ key: builtin.id === 'vosr2_image' ? 'image_upscale' : 'video_upscale', label: builtin.category, items: [{
    key: `workflow.builtin.${builtin.id}`, kind: 'workflow', title: builtin.name, description: builtin.description,
    builtinWorkflowId: builtin.id, workflowCategory: builtin.category, ioSchema: builtin.io, localGpuOnly: true,
    defaultParams: { backend: 'local' }, ports: ioSchemaToPorts(builtin.io),
  }] });
}

for (const builtin of ATOMIC_WORKFLOWS) {
  const groupKey = builtin.id.endsWith("_depth") ? builtin.id : builtin.functionCategory === "image" ? "image_upscale" : builtin.id === "rtx_video" ? "video_upscale" : builtin.id;
  const item: NodeTemplate = {
    key: `workflow.builtin.${builtin.id}`, kind: "workflow", title: builtin.name, description: builtin.description,
    builtinWorkflowId: builtin.id, workflowCategory: builtin.category, functionCategory: builtin.functionCategory, ioSchema: builtin.io,
    ...(isLocalGpuOnlyBuiltin(builtin.id) ? { localGpuOnly: true, defaultParams: { backend: "local" } } : { defaultParams: {} }), ports: ioSchemaToPorts(builtin.io),
  };
  const category = NODE_CATALOG.find((entry) => entry.key === groupKey);
  if (category) category.items.push(item);
  else NODE_CATALOG.push({ key: groupKey, label: builtin.category, items: [item] });
}

export async function resolveWorkflowTemplate(projectId: string, template: NodeTemplate): Promise<NodeTemplate> {
  if (!template.builtinWorkflowId) return template;
  if (ATOMIC_WORKFLOWS.some((entry) => entry.id === template.builtinWorkflowId)) {
    const workflow = await ensureAtomicWorkflow(api, projectId, template.builtinWorkflowId);
    const detail = await api.getWorkflow(projectId, workflow.workflow_id, workflow.revision);
    return { ...template, workflowId: workflow.workflow_id, title: workflow.name, ioSchema: detail.io_schema,
      ports: ioSchemaToPorts(detail.io_schema), defaultParams: { ...template.defaultParams,
        workflow_id: workflow.workflow_id, workflow_revision: workflow.revision, io_schema: detail.io_schema } };
  }
  const isAsr = ASR_WORKFLOWS.some((entry) => entry.id === template.builtinWorkflowId);
  if (isAsr) {
    const workflow = await ensureAsrWorkflow(api, projectId, template.builtinWorkflowId);
    return { ...template, workflowId: workflow.workflow_id, title: workflow.name, ioSchema: workflow.io_schema,
      ports: ioSchemaToPorts(workflow.io_schema), defaultParams: { ...template.defaultParams,
        workflow_id: workflow.workflow_id, workflow_revision: workflow.revision, io_schema: workflow.io_schema } };
  }
  const workflow = await ensureUpscaleWorkflow(api, projectId, template.builtinWorkflowId);
  return { ...template, workflowId: workflow.workflow_id, title: workflow.name,
    defaultParams: { ...template.defaultParams, workflow_id: workflow.workflow_id, workflow_revision: workflow.revision } };
}

NODE_CATALOG.push({ key: "audio_asr", label: "音频识别与字幕", items: ASR_WORKFLOWS.map((builtin) => ({
  key: `workflow.builtin.${builtin.id}`, kind: "workflow", title: builtin.name, description: builtin.description,
  builtinWorkflowId: builtin.id, workflowCategory: builtin.category, functionCategory: "audio", localGpuOnly: true,
  defaultParams: { backend: "local" }, ports: builtin.ports,
})) });

export function templateToNode(t: NodeTemplate, id: string): Record<string, unknown> {
  const clonedPorts: CatalogPort[] = t.ports.map((p) => ({
    name: p.name,
    kind: p.kind,
    direction: p.direction,
    required: p.required,
  }));

  const node: Record<string, unknown> = {
    id,
    kind: t.kind,
    title: t.title,
    params: { type_id: t.key, ...t.defaultParams },
    ports: clonedPorts,
  };

  if (t.kind === "material") {
    node.material_id = typeof t.defaultParams.material_id === "string" ? t.defaultParams.material_id : "mat_pending";
  }

  if (t.kind === "pipeline") {
    if (t.pipelineId) {
      node.pipeline_id = t.pipelineId;
    }
    if (t.profileRef) {
      node.profile_ref = t.profileRef;
    } else {
      node.profile_ref = null;
    }
  }

  if (t.kind === "stage_gate") {
    node.gate_config = {
      policy: t.defaultParams.policy === "require_human" ? "require_human" : "auto_accept",
    };
  }

  if (t.kind === "workflow") {
    node.params = {
      type_id: t.key,
      workflow_id: t.workflowId || (t.defaultParams?.workflow_id as string) || "",
      io_schema: t.ioSchema || (t.defaultParams?.io_schema as WorkflowIOSchema),
      instance_name: t.title,
      ...t.defaultParams,
    };
  }

  if (t.kind === "agent") {
    node.params = {
      type_id: t.key,
      agent_role: (t.defaultParams?.agent_role as string) || "director",
      goal_template: (t.defaultParams?.goal_template as string) || "",
      ...t.defaultParams,
    };
  }

  return node;
}

/** Convert one newly authored Web node. Old graph nodes are never rewritten here. */
export function canonicalizeNewNode(raw: Record<string, unknown>, typeId: string): Record<string, unknown> {
  const params = raw.params as Record<string, unknown> | undefined;
  const legacyShape = GraphNode.parse({
    ...raw,
    params: { type_id: typeId, ...params },
  });
  const projection = projectLegacyNodeConfig(legacyShape, {
    backend_locations: { local: "comfyui", cloud: "runninghub" },
  });
  if (!projection.definition || projection.definition.type_id !== typeId || !projection.config || projection.issues.length) {
    throw new Error(`新节点 ${typeId} 无法转换为类型化配置：${projection.issues.join("；")}`);
  }
  return normalizeCanonicalGraphNode({
    ...legacyShape,
    type_id: projection.definition.type_id,
    config_version: 1,
    config: projection.config,
    ports: portsForNodeConfig(projection.definition.type_id, projection.config),
  });
}

/** New UI creations write typed config; templateToNode remains the exact legacy fixture path. */
export function templateToCanonicalNode(t: NodeTemplate, id: string): Record<string, unknown> {
  return canonicalizeNewNode(templateToNode(t, id), t.kind === "workflow" ? "workflow.new" : t.key);
}

export function ioSchemaToPorts(ioSchema?: WorkflowIOSchema | null): CatalogPort[] {
  return ioSchema ? portsForNodeConfig("workflow.new", { workflow_id: "", io_schema: ioSchema }) : [];
}

export function workflowToTemplate(wf: {
  workflow_id: string;
  name: string;
  revision?: number;
  node_count?: number;
  link_count?: number;
  io_schema?: WorkflowIOSchema;
  case_images?: (string | { url?: string; thumb_url?: string; material_id?: string; [key: string]: unknown })[];
  preview_nodes?: string[];
}): NodeTemplate {
  const ports = ioSchemaToPorts(wf.io_schema);
  const atomic = ATOMIC_WORKFLOWS.find((builtin) => wf.name === `${builtin.category} / ${builtin.name}`);
  return {
    key: `workflow.${wf.workflow_id}`,
    kind: "workflow",
    title: wf.name,
    workflowCategory: isAsrIOSchema(wf.io_schema) ? wf.io_schema?.outputs.some((port) => port.port === "srt") ? "字幕生成" : "语音转写" : atomic?.category ?? (wf.name.startsWith('图像超分 / ') ? '图像超分' : wf.name.startsWith('视频超分 / ') ? '视频超分' : undefined),
    functionCategory: isAsrIOSchema(wf.io_schema) ? "audio" : atomic?.functionCategory,
    description: atomic ? atomic.description : `ComfyUI 工作流封装 · ${wf.node_count ?? 0} 节点 / ${wf.link_count ?? 0} 连线`,
    workflowId: wf.workflow_id,
    ioSchema: wf.io_schema,
    case_images: wf.case_images,
    preview_nodes: wf.preview_nodes,
    ...((isAsrIOSchema(wf.io_schema) || (atomic && isLocalGpuOnlyBuiltin(atomic.id)) || /^(图像超分|视频超分) \/ /.test(wf.name)) ? { localGpuOnly: true } : {}),
    defaultParams: {
      workflow_id: wf.workflow_id,
      workflow_revision: wf.revision,
      io_schema: wf.io_schema,
      instance_name: wf.name,
      ...((isAsrIOSchema(wf.io_schema) || (atomic && isLocalGpuOnlyBuiltin(atomic.id)) || /^(图像超分|视频超分) \/ /.test(wf.name)) ? { backend: "local" } : {}),
      case_images: wf.case_images,
    },
    ports,
  };
}

export async function fetchWorkflowTemplates(projectId: string): Promise<NodeTemplate[]> {
  try {
    const res = await api.listWorkflows(projectId);
    return (res.workflows || []).map(workflowToTemplate);
  } catch (err) {
    console.error("Failed to list workflows for catalog", err);
    return [];
  }
}

export function updateWorkflowCatalog(workflows: Array<{
  workflow_id: string;
  name: string;
  node_count?: number;
  link_count?: number;
  io_schema?: WorkflowIOSchema;
}>): CatalogCategory[] {
  const items = workflows.map(workflowToTemplate);
  const cat = NODE_CATALOG.find((c) => c.key === "workflow");
  if (cat) {
    cat.items = [cat.items.find((item) => item.key === "workflow.new") ?? {
      key: "workflow.new", kind: "workflow", title: "工作流", description: "创建空白工作流",
      defaultParams: {}, ports: [],
    }, ...items];
  } else {
    NODE_CATALOG.push({
      key: "workflow",
      label: "工作流封装",
      items,
    });
  }
  return NODE_CATALOG;
}

/** The library as the user may use it: while the local GPU is off (or not known to be on), templates that only run there are hidden. Empty categories go too. */
export function visibleCatalog(categories: CatalogCategory[], localGpuEnabled: boolean): CatalogCategory[] {
  if (localGpuEnabled) return categories;
  return categories
    .map((category) => ({ ...category, items: category.items.filter((item) => !item.localGpuOnly) }))
    .filter((category) => category.items.length > 0);
}
