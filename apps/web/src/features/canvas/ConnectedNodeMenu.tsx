import { useMenuKeyboard } from "../../design-system/useMenuKeyboard.ts";
import React, { useEffect, useRef } from "react";
import type { GraphNodeView } from "../../api.ts";
import type { NodeTemplate } from "../../node-catalog.ts";
import { renderNodeIcon } from "../../ToolbarMenu.tsx";
import { compatibleTemplatePort } from "./connection-policy.ts";

const GROUPS = [
  { label: "文本", keys: ["material.text", "agent.writer"] },
  { label: "图片", keys: ["pipeline.i2i", "pipeline.edit", "pipeline.t2i", "material.image"] },
  { label: "视频", keys: ["pipeline.h3video", "assembly.concat", "material.video"] },
  { label: "音频", keys: ["assembly.mux", "material.audio"] },
  { label: "时间线", keys: ["assembly.concat", "assembly.subtitle"] },
  { label: "主体", keys: ["agent.stylist"] },
  { label: "导演台", keys: ["agent.director"] },
] as const;

export function compatiblePort(origin: GraphNodeView, direction: "in" | "out", portName: string, template: NodeTemplate): string | null {
  return compatibleTemplatePort(origin, direction, portName, template.ports);
}

export function ConnectedNodeMenu({ x, y, origin, direction, portName, templates, onAdd, onClose }: {
  x: number;
  y: number;
  origin: GraphNodeView;
  direction: "in" | "out";
  portName: string;
  templates: NodeTemplate[];
  onAdd: (template: NodeTemplate, otherPortName: string) => void;
  onClose: () => void;
}): JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  const onMenuKeyDown = useMenuKeyboard(ref, onClose);
  const groups: Array<{ label: string; keys: readonly string[] }> = [...GROUPS];
  if (direction === "out" && origin.ports.some((port) => port.direction === "out" && port.name === portName && ["material.audio", "material.video"].includes(port.kind))) {
    groups.push({ label: "语音转写", keys: ["workflow.builtin.r2t2_transcribe_audio", "workflow.builtin.r2t2_transcribe_video"] },
      { label: "字幕生成", keys: ["workflow.builtin.r2t2_subtitle_audio", "workflow.builtin.r2t2_subtitle_video"] });
  }
  const left = Math.max(8, Math.min(x + 9, window.innerWidth - 214));
  const menuHeight = 316 + (groups.length - GROUPS.length) * 38;
  const promptTop = document.querySelector<HTMLElement>(".nop-panel")?.getBoundingClientRect().top ?? window.innerHeight;
  const availableBottom = Math.min(promptTop - 8, window.innerHeight - 8);
  const showAbove = y + menuHeight > availableBottom && y - menuHeight >= 58;
  const top = Math.max(58, Math.min(showAbove ? y - menuHeight : y, availableBottom - menuHeight));
  useEffect(() => {
    const outside = (event: PointerEvent) => { if (!ref.current?.contains(event.target as Node)) onClose(); };
    window.addEventListener("pointerdown", outside, true);
    return () => { window.removeEventListener("pointerdown", outside, true); };
  }, [onClose]);

  return (
    <div ref={ref} className="ctx-menu ctx-connected-menu ds-menu" style={{ left, top }} role="menu" aria-label="添加相连节点" onKeyDown={onMenuKeyDown}>
      <div className="ctx-menu-title">添加节点</div>
      {groups.map((group) => {
        const compatible = group.keys.map((key) => templates.find((item) => item.key === key)).find((item) => item && compatiblePort(origin, direction, portName, item));
        const otherPort = compatible ? compatiblePort(origin, direction, portName, compatible) : null;
        const iconTemplate = compatible || templates.find((item) => item.key === group.keys[0]);
        return (
          <button
            key={group.label}
            type="button"
            className="ds-menu-item"
            role="menuitem"
            disabled={!compatible || !otherPort}
            title={compatible ? `添加${compatible.title}并连接` : "无法连接这些节点"}
            onClick={() => { if (compatible && otherPort) { onAdd(compatible, otherPort); onClose(); } }}
          >
            <span className="ctx-type-icon">{iconTemplate ? renderNodeIcon(iconTemplate.kind) : null}</span>
            <span className="ctx-menu-label">{group.label}</span>
          </button>
        );
      })}
    </div>
  );
}
