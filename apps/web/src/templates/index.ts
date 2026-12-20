import krea2TurboWorkflow from "../../../../packages/adapter-comfyui/resources/krea2_turbo_t2i_i2i.json?raw";
import krea2Workflow from "../../../../packages/adapter-comfyui/resources/krea2_identity_edit_v1_2.json?raw";
import qwenWorkflow from "../../../../packages/adapter-comfyui/resources/qwen_image_2_1_image_edit.json?raw";
import h3Workflow from "../../../../packages/adapter-comfyui/resources/h3_fl2va_turbo_guide.json?raw";

export type TemplatePayload =
  | { kind: "blank" }
  | { kind: "workflow"; name: string; workflowJson: string }
  | { kind: "catalog"; items: string[] };

export type CanvasTemplate = {
  id: string;
  title: string;
  blurb: string;
  badge: string;
  icon: "text" | "image" | "video" | "audio" | "agent" | "spark";
  payload: TemplatePayload;
  case_images?: (string | { url?: string; thumb_url?: string; material_id?: string; [key: string]: unknown })[];
  preview_nodes?: string[];
};

export const TEMPLATES: CanvasTemplate[] = [
  {
    id: "blank",
    title: "空白画布",
    blurb: "从零开始自由探索，随心添加物料、生成引擎与工作流节点",
    badge: "基础",
    icon: "spark",
    payload: { kind: "blank" },
  },
  {
    id: "t2i-krea2",
    title: "文生图 · Krea 2 Turbo",
    blurb: "四层摄影镜头规范高画质文生图，高速高质量图像直出",
    badge: "生图",
    icon: "image",
    payload: {
      kind: "workflow",
      name: "文生图·Krea 2 Turbo",
      workflowJson: krea2TurboWorkflow,
    },
    case_images: [],
    preview_nodes: ["9", "save_image_node", "node_output_image"],
  },
  {
    id: "krea2-consistent",
    title: "人物一致性 · Krea2",
    blurb: "Krea 2 Identity Edit 高保真换头换身与角色特征精准迁移",
    badge: "一致性",
    icon: "image",
    payload: {
      kind: "workflow",
      name: "人物一致性·Krea2",
      workflowJson: krea2Workflow,
    },
    case_images: [],
    preview_nodes: ["save_image", "krea_output"],
  },
  {
    id: "image-edit-qwen",
    title: "图像编辑 · Qwen-Image",
    blurb: "多模态大模型智能修图，局部重绘与自然语言精准编辑",
    badge: "修图",
    icon: "image",
    payload: {
      kind: "workflow",
      name: "图像编辑·Qwen-Image",
      workflowJson: qwenWorkflow,
    },
    case_images: [],
    preview_nodes: ["image_edit_output"],
  },
  {
    id: "h3-video",
    title: "主题视频 · MiniMax H3",
    blurb: "MiniMax H3 音画同生视频生成，首帧绑定与自然运镜动作",
    badge: "视频",
    icon: "video",
    payload: {
      kind: "workflow",
      name: "主题视频·MiniMax H3",
      workflowJson: h3Workflow,
    },
    case_images: [],
    preview_nodes: ["video_output"],
  },
];

export const PAUSED_TEMPLATES: CanvasTemplate[] = [
  {
    id: "drama-agents",
    title: "短剧协作 · Agent 编排",
    blurb: "编剧、造型总监与质量裁决三位一体多智能体并行漫剧流水线",
    badge: "Agent",
    icon: "agent",
    payload: {
      kind: "catalog",
      items: ["agent.writer", "agent.stylist", "agent.judge"],
    },
  },
];
