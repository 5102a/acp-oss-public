import { Inline } from "./design-system/index.ts";
import { UiIcon } from "./UiIcon.tsx";
import React, { useEffect, useLayoutEffect, useRef, useState, useMemo } from "react";
import {
  NODE_CATALOG,
  type NodeTemplate,
  type CatalogCategory,
} from "./node-catalog.ts";
import "./toolbar.css";

export type ToolbarMenuCategory = "create" | "compose" | "text" | "image" | "video" | "audio" | "timeline" | "workflow" | "tool";

export interface ToolbarMenuProps {
  category: ToolbarMenuCategory;
  anchorTop: number;
  onAddNode: (t: NodeTemplate) => void;
  onClose: () => void;
  categories?: CatalogCategory[];
  onPointerEnter?: () => void;
  onPointerLeave?: () => void;
}

interface CategoryMeta {
  title: string;
  blurb: string;
  keys: string[];
}

const CATEGORY_MAP: Record<ToolbarMenuCategory, CategoryMeta> = {
  create: {
    title: "添加基础节点",
    blurb: "选择文本、图片、视频或音频",
    keys: ["material.text", "material.image", "material.video", "material.audio"],
  },
  compose: {
    title: "编排与智能体",
    blurb: "时间线、工作流和智能体节点",
    keys: ["creative.timeline", "workflow.new", "agent.writer", "agent.stylist", "agent.director", "agent.judge", "agent.browser", "stage_gate.review", "delivery.platform"],
  },
  text: {
    title: "文本与提示词",
    blurb: "文本创作与 Agent 生成",
    keys: ["material.text"],
  },
  image: {
    title: "图像生成与编辑",
    blurb: "选择图像素材、文生图、图生图或编辑节点",
    keys: ["material.image"],
  },
  video: {
    title: "视频生成与采集",
    blurb: "选择视频素材、H3 视频引擎或动作采集",
    keys: ["material.video"],
  },
  audio: {
    title: "音频创作与识别",
    blurb: "音频素材、语音转写与 SRT 字幕生成",
    keys: ["material.audio"],
  },
  timeline: {
    title: "时间线与交付",
    blurb: "多智能体总控、多片段拼接、字幕与分发",
    keys: ["creative.timeline"],
  },
  workflow: {
    title: "工作流",
    blurb: "新建或选择已有工作流",
    keys: ["workflow.new"],
  },
  tool: {
    title: "工具",
    blurb: "固定转换任务，连接具名输入端口后运行",
    keys: NODE_CATALOG.find((category) => category.key === "tool")?.items.map((item) => item.key) ?? [],
  },
};

export function getToolbarCategoryTemplates(category: ToolbarMenuCategory, catalog: CatalogCategory[] = NODE_CATALOG): NodeTemplate[] {
  const allTemplates = catalog.flatMap((entry) => entry.items);
  const matchedKeys = new Set(CATEGORY_MAP[category].keys);
  const primary = allTemplates.filter((template) => matchedKeys.has(template.key));
  const dynamicWorkflows = allTemplates.filter((template) => {
    if (template.kind !== "workflow" || matchedKeys.has(template.key)) return false;
    const portKinds = (template.ports || []).map((port) => port.kind.toLowerCase());
    if (category === "workflow" || category === "compose") return true;
    if (template.functionCategory) return category === template.functionCategory;
    return ["text", "image", "video", "audio"].includes(category) &&
      portKinds.some((kind) => kind.includes(category));
  });
  return [...primary, ...dynamicWorkflows];
}

export function renderNodeIcon(kind: string): JSX.Element {
  switch (kind) {
    case "material":
      return (
        <UiIcon name="image" size={14} />
      );
    case "pipeline":
      return (
        <UiIcon name="workflow" size={14} />
      );
    case "stage_gate":
      return (
        <UiIcon name="check" size={14} />
      );
    case "assembly":
      return (
        <UiIcon name="layers" size={14} />
      );
    case "delivery":
      return (
        <UiIcon name="send" size={14} />
      );
    case "workflow":
      return (
        <UiIcon name="workflow" size={14} />
      );
    case "agent":
      return (
        <UiIcon name="user" size={14} />
      );
    case "tool":
      return (
        <UiIcon name="wrench" size={14} />
      );
    case "subject":
      return (
        <UiIcon name="user" size={14} />
      );
    default:
      return (
        <UiIcon name="help" size={14} />
      );
  }
}

export function ToolbarMenu({
  category,
  anchorTop,
  onAddNode,
  onClose,
  categories,
  onPointerEnter,
  onPointerLeave,
}: ToolbarMenuProps): JSX.Element {
  const menuRef = useRef<HTMLDivElement>(null);
  const [topPos, setTopPos] = useState(anchorTop);

  const meta = CATEGORY_MAP[category] || CATEGORY_MAP.image;
  const categoryTemplates = useMemo(() => {
    const templates = getToolbarCategoryTemplates(category, categories || NODE_CATALOG);
    if (category !== "compose") return templates;
    const order = (template: NodeTemplate) => template.kind === "workflow" || template.key === "creative.timeline" ? 0 : template.kind === "agent" ? 1 : 2;
    return templates.sort((a, b) => order(a) - order(b));
  }, [category, categories]);
  const sectionFor = (template: NodeTemplate): string | null => {
    if (template.workflowCategory) return template.workflowCategory;
    if (category === "tool") {
      if (template.key.startsWith("tool.image.")) return "图片处理";
      if (template.key.startsWith("tool.video.")) return "视频处理";
      if (template.key.startsWith("tool.audio.")) return "音频处理";
    }
    if (category === "compose") {
      if (template.kind === "agent") return "智能体";
      if (template.kind === "stage_gate" || template.kind === "delivery") return "流程控制";
      return "编排";
    }
    return null;
  };

  // Click outside to close
  useEffect(() => {
    const handlePointerDown = (e: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        // Also ensure not clicking the active rail button
        const target = e.target as HTMLElement;
        if (target.closest(".tb-btn")) return;
        onClose();
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };

    window.addEventListener("pointerdown", handlePointerDown);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [onClose]);

  // Position against the actual rendered height, not an estimated menu height.
  useLayoutEffect(() => {
    const updatePosition = () => {
      const menuHeight = menuRef.current?.getBoundingClientRect().height ?? 0;
      // Keep the canvas minimap visible while preserving a nearby hover target.
      const lowestTop = Math.max(12, window.innerHeight - menuHeight - 104);
      setTopPos(Math.max(12, Math.min(anchorTop - 8, lowestTop)));
    };
    updatePosition();
    const observer = typeof ResizeObserver !== "undefined" && menuRef.current
      ? new ResizeObserver(updatePosition)
      : null;
    if (observer && menuRef.current) observer.observe(menuRef.current);
    window.addEventListener("resize", updatePosition);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", updatePosition);
    };
  }, [anchorTop, category]);

  const handleSelect = (t: NodeTemplate) => {
    onAddNode(t);
    onClose();
  };

  return (
    <div
      ref={menuRef}
      className="tb-menu ds-menu"
      style={{ top: `${topPos}px` }}
      role="menu"
      aria-label={meta.title}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
    >
      <Inline className="tb-menu-header" justify="between">
        <div className="tb-menu-title">{meta.title}</div>
      </Inline>

      <div className="tb-menu-list">
        {categoryTemplates.length === 0 ? (
          <div className="tb-menu-empty">
            未找到匹配的节点
          </div>
        ) : (
          categoryTemplates.map((t, index) => (
            <React.Fragment key={t.key}>
            {sectionFor(t) && (index === 0 || sectionFor(categoryTemplates[index - 1]) !== sectionFor(t)) && <div className="tb-menu-section" role="presentation">{sectionFor(t)}</div>}
            <button
              type="button"
              className="ds-menu-item tb-menu-item"
              onClick={() => handleSelect(t)}
              title={`${t.title}：${t.description}。点击添加到画布`}
              role="menuitem"
            >
              <span className="tb-menu-item-icon">
                {t.key === "material.text" ? <UiIcon name="type" size={16} /> : t.key === "material.image" ? <UiIcon name="image" size={16} /> : t.key === "material.video" ? <UiIcon name="video" size={16} /> : t.key === "material.audio" ? <UiIcon name="audio" size={16} /> : renderNodeIcon(t.kind)}
              </span>
              <span className="tb-menu-item-title">{t.title}</span>
            </button>
            </React.Fragment>
          ))
        )}
      </div>
    </div>
  );
}
