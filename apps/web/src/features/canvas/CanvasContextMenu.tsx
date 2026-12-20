import { useMenuKeyboard } from "../../design-system/useMenuKeyboard.ts";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { NODE_CATALOG, type CatalogCategory, type NodeTemplate } from "../../node-catalog.ts";
import { renderNodeIcon } from "../../ToolbarMenu.tsx";
import { UiIcon } from "../../UiIcon.tsx";

export interface CanvasContextMenuProps {
  x: number;
  y: number;
  nodeMode?: boolean;
  batchCount?: number;
  nodeTitle?: string;
  isWorkflowNode?: boolean;
  hasWorkflow?: boolean;
  categories?: CatalogCategory[];
  clipboardAvailable?: boolean;
  canDownload?: boolean;
  canUndo?: boolean;
  canRedo?: boolean;
  onAddNode?: (template: NodeTemplate) => void;
  onAction?: (action: string) => void;
  onOpenAssets?: () => void;
  onUpload?: () => void;
  onFoldIsland?: () => void;
  onClose: () => void;
}

const ADD_TYPES = [
  { label: "文本", key: "material.text" },
  { label: "图片", key: "material.image" },
  { label: "视频", key: "material.video" },
  { label: "音频", key: "material.audio" },
  { label: "时间线", key: "assembly.concat" },
  { label: "主体", key: "agent.stylist" },
  { label: "导演台", key: "agent.director" },
] as const;

function MenuRow({ label, hint, disabled, danger, children, onClick, onMouseEnter, expanded }: {
  label: string;
  hint?: React.ReactNode;
  disabled?: boolean;
  danger?: boolean;
  children?: React.ReactNode;
  onClick?: () => void;
  onMouseEnter?: () => void;
  expanded?: boolean;
}): JSX.Element {
  return (
    <button
      type="button"
      role="menuitem"
      aria-haspopup={expanded === undefined ? undefined : "menu"}
      aria-expanded={expanded}
      className={`ds-menu-item ${danger ? "is-danger" : ""}`}
      disabled={disabled}
      onClick={onClick}
      onMouseEnter={onMouseEnter}
    >
      {children}
      <span className="ctx-menu-label">{label}</span>
      {hint && <span className="ctx-menu-hint">{hint}</span>}
    </button>
  );
}

export const CanvasContextMenu: React.FC<CanvasContextMenuProps> = ({
  x, y, nodeMode = false, batchCount = 0, isWorkflowNode = false, hasWorkflow = false,
  categories, clipboardAvailable = false, canDownload = false, canUndo = false, canRedo = false,
  onAddNode, onAction, onOpenAssets, onUpload, onFoldIsland, onClose,
}) => {
  const menuRef = useRef<HTMLDivElement>(null);
  const onMenuKeyDown = useMenuKeyboard(menuRef, onClose);
  const addCloseTimerRef = useRef<number | null>(null);
  const moreCloseTimerRef = useRef<number | null>(null);
  const [showAdd, setShowAdd] = useState(false);
  const [showMore, setShowMore] = useState(false);
  const allTemplates = useMemo(() => (categories || NODE_CATALOG).flatMap((cat) => cat.items), [categories]);
  const menuX = Math.max(8, Math.min(x, window.innerWidth - 242));
  const menuY = Math.max(8, Math.min(y, window.innerHeight - (nodeMode ? 310 : 190)));
  const subOnLeft = menuX > window.innerWidth - 460;
  const subRaised = menuY > window.innerHeight - 430;
  const openAdd = () => {
    if (addCloseTimerRef.current !== null) window.clearTimeout(addCloseTimerRef.current);
    addCloseTimerRef.current = null;
    setShowAdd(true);
  };
  const closeAddLater = () => {
    if (addCloseTimerRef.current !== null) window.clearTimeout(addCloseTimerRef.current);
    addCloseTimerRef.current = window.setTimeout(() => setShowAdd(false), 280);
  };
  const openMore = () => {
    if (moreCloseTimerRef.current !== null) window.clearTimeout(moreCloseTimerRef.current);
    moreCloseTimerRef.current = null;
    setShowMore(true);
  };
  const closeMoreLater = () => {
    if (moreCloseTimerRef.current !== null) window.clearTimeout(moreCloseTimerRef.current);
    moreCloseTimerRef.current = window.setTimeout(() => setShowMore(false), 280);
  };

  useEffect(() => {
    if ((showAdd || showMore) && menuRef.current?.contains(document.activeElement)) menuRef.current?.querySelector<HTMLElement>('.ctx-sub [role="menuitem"]:not(:disabled)')?.focus();
  }, [showAdd, showMore]);

  useEffect(() => () => {
    if (addCloseTimerRef.current !== null) window.clearTimeout(addCloseTimerRef.current);
    if (moreCloseTimerRef.current !== null) window.clearTimeout(moreCloseTimerRef.current);
  }, []);

  useEffect(() => {
    const outside = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) onClose();
    };
    const contextmenu = (event: MouseEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) onClose();
    };
    const timer = window.setTimeout(() => {
      window.addEventListener("pointerdown", outside);
      window.addEventListener("contextmenu", contextmenu);
    }, 0);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("pointerdown", outside);
      window.removeEventListener("contextmenu", contextmenu);
    };
  }, [onClose]);

  const act = (action: string) => { onAction?.(action); onClose(); };
  return (
    <div
      ref={menuRef}
      className="ctx-menu ds-menu"
      style={{ left: menuX, top: menuY }}
      role="menu"
      aria-label={batchCount > 1 ? "批量节点菜单" : nodeMode ? "节点菜单" : "画布菜单"}
      onKeyDown={event => {
        const target = event.target as HTMLElement, menu = target.closest('[role="menu"]');
        if (event.key === "ArrowRight" && target.getAttribute("aria-haspopup") === "menu") { event.preventDefault(); target.click(); return; }
        if (event.key === "ArrowLeft" && menu && menu !== menuRef.current) {
          event.preventDefault(); const trigger = menu.parentElement?.querySelector<HTMLElement>('[aria-haspopup="menu"]');
          setShowAdd(false); setShowMore(false); trigger?.focus(); return;
        }
        onMenuKeyDown(event);
      }}
      onContextMenu={(event) => event.preventDefault()}
    >
      {!nodeMode && (
        <div className="ctx-sub-trigger" onMouseEnter={openAdd} onMouseLeave={closeAddLater}>
          <MenuRow label="新建节点" expanded={showAdd} hint={<UiIcon name="chevronRight" size={14} />} onClick={openAdd} />
          {showAdd && (
            <div className={`ctx-sub ds-menu ${subOnLeft ? "is-left" : ""} ${subRaised ? "is-raised" : ""}`} role="menu" aria-label="新建节点" onMouseEnter={openAdd}>
              <div className="ctx-menu-title">添加节点</div>
              {ADD_TYPES.map(({ label, key }) => {
                const template = allTemplates.find((item) => item.key === key);
                return (
                  <MenuRow key={key} label={label} disabled={!template} onClick={() => { if (template) { onAddNode?.(template); onClose(); } }}>
                    <span className="ctx-type-icon">{template ? renderNodeIcon(template.kind) : null}</span>
                  </MenuRow>
                );
              })}
              <div className="ctx-menu-sep" />
              <MenuRow label="从资产库添加" onClick={() => { onOpenAssets?.(); onClose(); }}><span className="ctx-type-icon"><UiIcon name="folderOpen" size={14} /></span></MenuRow>
              <MenuRow label="本地上传" onClick={() => { onUpload?.(); onClose(); }}><span className="ctx-type-icon"><UiIcon name="upload" size={14} /></span></MenuRow>
            </div>
          )}
        </div>
      )}
      {batchCount > 1 ? (
        <>
          <div className="ctx-menu-title">已选择 {batchCount} 个节点</div>
          <MenuRow label="复制所选节点" hint="Ctrl+C" onClick={() => act("copy_selection")} />
          <MenuRow label="创建所选副本" hint="Ctrl+D" onClick={() => act("duplicate_selection")} />
        </>
      ) : nodeMode && (
        <>
          <MenuRow label="复制" hint="Ctrl+C" onClick={() => act("copy")} />
          <MenuRow label="复制副本" hint="Ctrl+D" onClick={() => act("duplicate")} />
        </>
      )}
      <MenuRow label="粘贴" hint="Ctrl+V" disabled={!clipboardAvailable} onClick={() => act("paste")} />
      {nodeMode && batchCount <= 1 && <MenuRow label="下载" disabled={!canDownload} onClick={() => act("download")} />}
      <div className="ctx-menu-sep" />
      <MenuRow label="重做" hint="Ctrl+Shift+Z" disabled={!canRedo} onClick={() => act("redo")} />
      <MenuRow label="撤销" hint="Ctrl+Z" disabled={!canUndo} onClick={() => act("undo")} />
      {batchCount > 1 ? (
        <>
          <div className="ctx-menu-sep" />
          <MenuRow label="删除所选节点" hint="⌫" danger onClick={() => act("delete_selection")} />
        </>
      ) : nodeMode && (
        <>
          <div className="ctx-menu-sep" />
          <MenuRow label="删除" hint="⌫" onClick={() => act("delete")} />
          <div className="ctx-menu-sep" />
          <div className="ctx-sub-trigger" onMouseEnter={openMore} onMouseLeave={closeMoreLater}>
            <MenuRow label="更多操作" expanded={showMore} hint={<UiIcon name="chevronRight" size={14} />} onClick={openMore} />
            {showMore && (
              <div className={`ctx-sub ds-menu ${subOnLeft ? "is-left" : ""} ${subRaised ? "is-raised" : ""}`} role="menu" aria-label="更多节点操作" onMouseEnter={openMore}>
                <MenuRow label="打开属性检查" onClick={() => act("inspect")} />
                <MenuRow label="下游影响分析" onClick={() => act("impact")} />
                {isWorkflowNode && <MenuRow label="进入内部工作流" onClick={() => act("open_interior")} />}
                <MenuRow label="断开全部连线" onClick={() => act("disconnect")} />
              </div>
            )}
          </div>
        </>
      )}
      {!nodeMode && onFoldIsland && hasWorkflow && (
        <>
          <div className="ctx-menu-sep" />
          <MenuRow label="折叠为封装节点" onClick={() => { onFoldIsland(); onClose(); }} />
        </>
      )}
    </div>
  );
};
