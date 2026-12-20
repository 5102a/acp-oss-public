import inventory from "./component-inventory.json";
export const BUSINESS_MODULES = {
  "shared-business": { title: "外壳与跨模块业务", href: "/canvases" },
  assets: { title: "素材、主体与资产", href: "/library" }, board: { title: "总览与待办", href: "/" },
  canvas: { title: "画布交互", href: "/canvases" }, chat: { title: "技能路由", href: "/skills" },
  distribution: { title: "准出与发行评测", href: "/evaluations" }, image: { title: "图片创作", href: "/images" },
  music: { title: "音乐创作", href: "/music" }, mv: { title: "MV 流水线", href: "/music" },
  navigation: { title: "工作台导航", href: "/" }, "node-ops": { title: "节点参数与结果", href: "/canvases" },
  planning: { title: "创作策划与评审", href: "/planning" },
  projects: { title: "项目与回收站", href: "/canvases" }, prompts: { title: "提示词", href: "/prompts" },
  singers: { title: "歌手形象", href: "/singers" }, skills: { title: "创作技能", href: "/skills" },
  "sop-wizard": { title: "漫剧与 MV 向导", href: "/productions" },
  system: { title: "系统状态、模型与额度", href: "/settings" }, tasks: { title: "执行任务与进展", href: "/tasks" },
  timeline: { title: "通用剪辑时间轴", href: "/videos" },
  video: { title: "视频、字幕与剪辑", href: "/videos" }, workbench: { title: "跨创作工作区", href: "/images" },
  workflows: { title: "能力与工作流节点", href: "/workflows" },
} as const;
export type BusinessModule = keyof typeof BUSINESS_MODULES;
export type BusinessComponent = (typeof inventory)[number];
export const ALL_COMPONENTS = inventory;
export const BUSINESS_COMPONENTS = inventory.filter(item => item.layer === "business");
export const COMPONENT_LAYERS = { atomic: "原子组件", common: "通用组件", business: "业务组件" } as const;
export function businessComponentMatches(item: BusinessComponent, query: string, module: string): boolean {
  const title = BUSINESS_MODULES[item.module as BusinessModule]?.title ?? item.module;
  return (module === "all" || item.module === module) && [item.name, item.file, title, ...item.shared].join(" ").toLocaleLowerCase().includes(query.trim().toLocaleLowerCase());
}
export const PREVIEW_STATES = [{value:"normal",label:"正常"},{value:"long",label:"长内容"},{value:"busy",label:"忙碌 / 禁用"},{value:"error",label:"错误 / 受阻"}] as const;
export type PreviewState = (typeof PREVIEW_STATES)[number]["value"];
export interface PreviewProps { module: BusinessModule; state: PreviewState }
