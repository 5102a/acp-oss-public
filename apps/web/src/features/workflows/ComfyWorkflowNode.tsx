import { minimumNodeHeight } from "@acp/sdk/canvas-layout";
import { UiIcon } from "../../UiIcon.tsx";
import React, { memo, useEffect, useRef, useState } from "react";
import { Handle, NodeResizeControl, Position, type NodeProps, type Node } from "@xyflow/react";
import type { ComfyNodeData } from "./comfy-workflow.ts";
import { CaseImagesStrip } from "../../CaseImagesStrip.tsx";
import { StatusChip } from "../../design-system/index.ts";

export type ComfyWorkflowNodeType = Node<ComfyNodeData, "comfy">;

function formatWidgetValue(v: unknown): string {
  if (v === null) return "null";
  if (v === undefined) return "undefined";
  if (typeof v === "object") {
    try {
      return JSON.stringify(v);
    } catch {
      return String(v);
    }
  }
  return String(v);
}

function getModeLabel(mode: number): string {
  switch (mode) {
    case 1:
      return "EVENT";
    case 2:
      return "MUTED";
    case 3:
      return "TRIGGER";
    case 4:
      return "BYPASS";
    default:
      return `MODE ${mode}`;
  }
}

export const ComfyWorkflowNode: React.FC<NodeProps<ComfyWorkflowNodeType>> = memo((props) => {
  const { data, selected } = props;
  const title = data.title || data.comfyType || "Node";
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(title);
  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const editFinishedRef = useRef(false);
  useEffect(() => { if (!editingTitle) setTitleDraft(title); }, [editingTitle, title]);
  useEffect(() => { if (editingTitle) titleInputRef.current?.select(); }, [editingTitle]);
  const finishTitleEdit = (save: boolean) => {
    if (editFinishedRef.current) return;
    editFinishedRef.current = true;
    const next = titleDraft.trim();
    if (save && next && next !== title) data.onRenameInternal?.(String(props.id), next);
    setEditingTitle(false);
  };
  const showSubtype = data.title && data.title !== data.comfyType;
  const isMuted = data.mode === 2 || data.mode === 4;

  const visibleWidgets = (data.widgetsValues || []).slice(0, 4);
  const remainingWidgetsCount = (data.widgetsValues || []).length - visibleWidgets.length;

  return (
    <div
      className={`comfy-node comfy-wf-node ${selected ? "is-selected" : ""} ${isMuted ? "is-muted" : ""}`}
      data-node-id={data.id}
    >
      <NodeResizeControl position="bottom-right" className="node-corner-resize" minWidth={180} minHeight={minimumNodeHeight(data)} maxWidth={1000} maxHeight={Math.max(850, minimumNodeHeight(data))} onResizeStart={(_, rect) => data.onResizeStart?.(rect)} onResizeEnd={(_, rect) => data.onResizeNode?.(rect)}><UiIcon name="resize" size={14} /></NodeResizeControl>
      <div className="comfy-node-header comfy-wf-header">
        <UiIcon name="box" size={14} />

        {editingTitle ? <input
          ref={titleInputRef}
          className="comfy-node-title-input comfy-wf-title-input nodrag nopan"
          aria-label={`重命名内部节点 ${title}`}
          value={titleDraft}
          onChange={(event) => setTitleDraft(event.target.value)}
          onPointerDown={(event) => event.stopPropagation()}
          onMouseDown={(event) => event.stopPropagation()}
          onDoubleClick={(event) => event.stopPropagation()}
          onBlur={() => finishTitleEdit(true)}
          onKeyDown={(event) => {
            if (event.key === "Enter") { event.preventDefault(); event.stopPropagation(); finishTitleEdit(true); }
            if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); finishTitleEdit(false); }
          }}
        /> : <span role="button" tabIndex={0} aria-label={"重命名内部节点 " + title} onKeyDown={event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); event.stopPropagation(); editFinishedRef.current = false; setTitleDraft(title); setEditingTitle(true); } }} className="comfy-node-title comfy-wf-title nodrag nopan" title={`${title} · 双击改名`} onPointerDown={(event) => event.stopPropagation()} onClick={(event) => event.stopPropagation()} onDoubleClick={(event) => {
          event.stopPropagation();
          editFinishedRef.current = false;
          setTitleDraft(title);
          setEditingTitle(true);
        }}>{title}</span>}

        {showSubtype && (
          <span className="comfy-wf-type-tag" title={data.comfyType}>
            {data.comfyType}
          </span>
        )}

        {data.mode !== 0 && (
          <StatusChip tone={isMuted ? "fail" : "decide"} className="comfy-wf-mode-badge">{getModeLabel(data.mode)}</StatusChip>
        )}
      </div>

      {/* Node Body */}
      <div className="comfy-node-body comfy-wf-body">
        {/* Ports (Inputs on Left, Outputs on Right) */}
        <div className="comfy-wf-ports">
          {/* Inputs */}
          {data.inputs && data.inputs.length > 0 && (
            <div className="comfy-wf-inputs">
              {data.inputs.map((inp) => (
                <div key={`in-${inp.slot}`} className="comfy-port-row in comfy-wf-port-row">
                  <Handle
                    type="target"
                    position={Position.Left}
                    id={`in:${inp.slot}`}
                    className="comfy-handle handle-target"
                  />
                  <span className="port-name" title={`${inp.name} (${inp.type})`}>
                    {inp.name} <span className="comfy-wf-port-type">· {inp.type}</span>
                  </span>
                </div>
              ))}
            </div>
          )}

          {/* Outputs */}
          {data.outputs && data.outputs.length > 0 && (
            <div className="comfy-wf-outputs">
              {data.outputs.map((out) => (
                <div key={`out-${out.slot}`} className="comfy-port-row out comfy-wf-port-row">
                  <span className="port-name" title={`${out.name} (${out.type})`}>
                    {out.name} <span className="comfy-wf-port-type">· {out.type}</span>
                  </span>
                  <Handle
                    type="source"
                    position={Position.Right}
                    id={`out:${out.slot}`}
                    className="comfy-handle handle-source"
                  />
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Compact Widgets Values (≤4 lines + N more) */}
        {data.widgetsValues && data.widgetsValues.length > 0 && (
          <div className="comfy-wf-widgets">
            {visibleWidgets.map((val, idx) => {
              const formatted = formatWidgetValue(val);
              return (
                <div key={idx} className="comfy-wf-widget-line" title={formatted}>
                  {formatted}
                </div>
              );
            })}
            {remainingWidgetsCount > 0 && (
              <div className="comfy-wf-widgets-more">
                +{remainingWidgetsCount} 项参数
              </div>
            )}
          </div>
        )}

        {/* Case Images Strip for ComfyWorkflowNode */}
        {((data as any).case_images || (data.properties as any)?.case_images) && (
          <CaseImagesStrip
            caseImages={(data as any).case_images || (data.properties as any)?.case_images}
            previewNodes={(data as any).preview_nodes || (data.properties as any)?.preview_nodes}
          />
        )}
      </div>
    </div>
  );
});

export default ComfyWorkflowNode;
