import { UiIcon } from "./UiIcon.tsx";
import React, { useEffect, useState, useRef } from "react";
import { createPortal } from "react-dom";
import { ToolbarMenu, type ToolbarMenuCategory } from "./ToolbarMenu.tsx";
import { AssetDrawer, SubjectDrawer } from "./features/assets/AssetDrawer.tsx";
import { classifyCanvasFile } from "./canvas-import.ts";
import { NODE_CATALOG, type NodeTemplate, type CatalogCategory } from "./node-catalog.ts";
import { registerLocalMaterialFile, type SubjectView, type UnifiedMaterialItem } from "./api.ts";
import { Inline, IconButton, cx } from "./design-system/index.ts";
import { useNotify } from "./features/canvas/notify.ts";
import "./toolbar.css";

export type PanelId = "library" | "queue" | "history";

export interface LeftRailProps {
  active: PanelId | null;
  onSelect: (id: PanelId | null) => void;
  onAddNode: (t: NodeTemplate) => void;
  categories?: CatalogCategory[];
  projectId?: string;
  onQuoteSubject?: (subject: SubjectView) => void;
  onQuoteMaterial?: (material: UnifiedMaterialItem) => void;
}

export function LeftRail({
  active,
  onSelect,
  onAddNode,
  categories,
  projectId,
  onQuoteSubject,
  onQuoteMaterial,
}: LeftRailProps): JSX.Element {
  // Every rail icon previews a category; only a secondary action creates a node.
  const [activeMenu, setActiveMenu] = useState<string | null>(null);
  const [resourceDragging, setResourceDragging] = useState(false);
  const [anchorTop, setAnchorTop] = useState<number>(60);
  const showToast = useNotify();
  const hoverCloseTimerRef = useRef<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const floatingRoot = typeof document !== "undefined" ? document.querySelector(".studio") : null;
  const renderFloating = (content: React.ReactNode) =>
    floatingRoot ? createPortal(content, floatingRoot) : content;

  useEffect(() => {
    const start = (event: DragEvent) => {
      if ((event.target as HTMLElement | null)?.closest('.ad-card')) setResourceDragging(true);
    };
    const finish = (event: DragEvent) => {
      setResourceDragging(false);
      if (event.type === 'dragend' && event.dataTransfer?.dropEffect === 'copy' &&
          (event.target as HTMLElement | null)?.closest('.ad-card')) setActiveMenu(null);
    };
    document.addEventListener('dragstart', start);
    document.addEventListener('dragend', finish);
    document.addEventListener('drop', finish, true);
    return () => {
      document.removeEventListener('dragstart', start);
      document.removeEventListener('dragend', finish);
      document.removeEventListener('drop', finish, true);
    };
  }, []);

  useEffect(() => {
    const openAssets = () => { setActiveMenu("materials"); onSelect(null); };
    const upload = () => fileInputRef.current?.click();
    window.addEventListener("acp:open-assets", openAssets);
    window.addEventListener("acp:upload-material", upload);
    return () => {
      window.removeEventListener("acp:open-assets", openAssets);
      window.removeEventListener("acp:upload-material", upload);
    };
  }, [onSelect]);

  const cancelHoverClose = () => {
    if (hoverCloseTimerRef.current) window.clearTimeout(hoverCloseTimerRef.current);
    hoverCloseTimerRef.current = null;
  };
  const scheduleHoverClose = () => {
    cancelHoverClose();
    hoverCloseTimerRef.current = window.setTimeout(() => setActiveMenu((menu) => ["create", "compose", "tool", "resource", "advanced"].includes(menu || "") ? null : menu), 220);
  };
  const openRailMenu = (menuKey: string, button: HTMLButtonElement) => {
    cancelHoverClose();
    setAnchorTop(button.getBoundingClientRect().top);
    setActiveMenu(menuKey);
  };
  useEffect(() => () => { if (hoverCloseTimerRef.current) window.clearTimeout(hoverCloseTimerRef.current); }, []);
  useEffect(() => {
    if (activeMenu !== "resource" && activeMenu !== "advanced") return;
    const outside = (event: PointerEvent) => {
      const target = event.target as HTMLElement;
      if (!target.closest(".tb-rail,.tb-rail-action-menu")) setActiveMenu(null);
    };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") setActiveMenu(null); };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("pointerdown", outside); document.removeEventListener("keydown", escape); };
  }, [activeMenu]);

  const handleUploadFiles = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    let count = 0;
    try {
      showToast("正在上传所选素材文件...");
      for (let i = 0; i < files.length; i++) {
        let classified: Awaited<ReturnType<typeof classifyCanvasFile>>;
        try {
          classified = await classifyCanvasFile(files[i]);
        } catch {
          throw new Error(`文件「${files[i].name}」无法识别为媒体；支持 PNG、JPEG、WebP、MP3、WAV、MP4`);
        }
        if (classified.kind !== "material" || !["image", "video", "audio"].includes(classified.typeId)) {
          throw new Error(`文件「${files[i].name}」不能通过媒体上传入口添加；支持 PNG、JPEG、WebP、MP3、WAV、MP4`);
        }
        await registerLocalMaterialFile(files[i], projectId);
        count++;
      }
      showToast(`成功上传 ${count} 个素材文件至公共素材库`);
    } catch (err: any) {
      console.error("Rail upload error", err);
      showToast(`素材上传失败: ${err?.message || String(err)}`);
    } finally {
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  return (
    <nav className="tb-rail" aria-label="创作工具栏" onPointerEnter={cancelHoverClose} onPointerLeave={scheduleHoverClose}>
      <input
        ref={fileInputRef}
        type="file"
        multiple
        hidden
        onChange={handleUploadFiles}
      />

      {([
        ["create", "添加节点", "plus", "文本、图片、视频和音频"],
        ["compose", "编排", "workflow", "时间线与工作流"],
        ["tool", "工具", "wrench", "图片、视频和音频工具"],
        ["resource", "资源", "folderOpen", "素材库、资产档案与本地导入"],
        ["advanced", "全部节点", "box", "完整节点目录"],
      ] as const).map(([key, label, icon, description]) => <IconButton
        key={key}
        className={cx("tb-btn", activeMenu === key && "is-active")}
        icon={icon}
        variant="quiet"
        title={`${label} · ${description}`}
        aria-label={label}
        aria-expanded={activeMenu === key}
        onPointerEnter={(event) => openRailMenu(key, event.currentTarget)}
        onFocus={(event) => openRailMenu(key, event.currentTarget)}
        onClick={(event) => openRailMenu(key, event.currentTarget)}
      />)}

      {/* 贴侧浮出：ToolbarMenu */}
      {activeMenu &&
        ["create", "compose", "tool"].includes(activeMenu) && (
          renderFloating(<ToolbarMenu
            category={activeMenu as ToolbarMenuCategory}
            anchorTop={anchorTop}
            onAddNode={onAddNode}
            onClose={() => setActiveMenu(null)}
            categories={categories}
            onPointerEnter={cancelHoverClose}
            onPointerLeave={scheduleHoverClose}
          />)
        )}

      {(activeMenu === "resource" || activeMenu === "advanced") && renderFloating(<div className="tb-menu ds-menu tb-rail-action-menu" role="menu" aria-label={activeMenu === "resource" ? "资源" : "全部节点"} style={{ top: Math.max(12, Math.min(anchorTop - 8, window.innerHeight - 212)) }} onPointerEnter={cancelHoverClose} onPointerLeave={scheduleHoverClose}>
        <Inline className="tb-menu-header" justify="between"><div className="tb-menu-title">{activeMenu === "resource" ? "资源" : "完整节点目录"}</div></Inline>
        <div className="tb-menu-list">{activeMenu === "resource" ? <>
          <button type="button" role="menuitem" className="ds-menu-item" onClick={() => { cancelHoverClose(); setActiveMenu("materials"); onSelect(null); }}><UiIcon name="image" size={16} /><span>资产库</span></button>
          <button type="button" role="menuitem" className="ds-menu-item" onClick={() => { cancelHoverClose(); setActiveMenu("subject"); onSelect(null); }}><UiIcon name="user" size={16} /><span>资产档案</span></button>
          <button type="button" role="menuitem" className="ds-menu-item" onClick={() => { const template = (categories || NODE_CATALOG).flatMap((category) => category.items).find((item) => item.key === "subject.profile"); if (template) onAddNode(template); setActiveMenu(null); }}><UiIcon name="user" size={16} /><span>添加主体节点</span></button>
          <button type="button" role="menuitem" className="ds-menu-item" onClick={() => { cancelHoverClose(); setActiveMenu(null); fileInputRef.current?.click(); }}><UiIcon name="upload" size={16} /><span>导入本地文件</span></button>
        </> : <button type="button" role="menuitem" className="ds-menu-item" onClick={() => { cancelHoverClose(); setActiveMenu(null); onSelect("library"); }}><UiIcon name="box" size={16} /><span>打开完整节点库</span></button>}</div>
      </div>)}

      {/* 贴侧浮出：主体速览抽屉 (SubjectDrawer) */}
      {activeMenu === "subject" && (
        renderFloating(<>
          <div className={cx("tb-browser-backdrop", resourceDragging && "is-resource-dragging")} onClick={() => setActiveMenu(null)} aria-hidden="true" />
          <SubjectDrawer
            onClose={() => setActiveMenu(null)}
            onSwitchSection={setActiveMenu}
            onQuoteSubject={onQuoteSubject}
            onAddNode={onAddNode}
            onShowToast={showToast}
          />
        </>)
      )}

      {/* 贴侧浮出：公共素材库抽屉 (AssetDrawer) */}
      {activeMenu === "materials" && (
        renderFloating(<>
          <div className={cx("tb-browser-backdrop", resourceDragging && "is-resource-dragging")} onClick={() => setActiveMenu(null)} aria-hidden="true" />
          <AssetDrawer
            onClose={() => setActiveMenu(null)}
            onSwitchSection={setActiveMenu}
            onAddNode={onAddNode}
            onQuoteMaterial={onQuoteMaterial}
            onShowToast={showToast}
            projectId={projectId}
          />
        </>)
      )}
    </nav>
  );
}
