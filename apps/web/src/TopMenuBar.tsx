import React, { useState, useRef, useEffect } from "react";
import { BackendsHealthBadge } from "./features/system/BackendsHealthBadge.tsx";
import type { Project } from "./api.ts";
import { Inline, Button, IconButton, SkinMenu, cx } from "./design-system/index.ts";
import { UiIcon } from "./UiIcon.tsx";

export interface TopMenuBarProps {
  projectName: string;
  revision: number;
  nodeCount?: number;
  busy: boolean;
  canDelete: boolean;
  onRun: (mode: "manual" | "agent") => void;
  onValidate: () => void;
  onCompile: () => void;
  onImpact: () => void;
  onDelete: () => void;
  onView: (kind: "fit" | "zoomIn" | "zoomOut" | "reset" | "layout") => void;
  onToggleDrawer: (id: "baseline" | "assets" | null) => void;
  activeDrawer: "baseline" | "assets" | "agent" | null;
  onOpenPanel: (id: "library" | "queue" | "history" | null) => void;
  onArchive?: () => void;
  hasWorkflow?: boolean;
  onImportWorkflow?: (file: File) => void;
  onExportWorkflow?: () => void;
  onFoldIsland?: () => void;
  onOpenTemplates?: () => void;
  onOpenMigration?: () => void;
  onBackHome?: () => void;
  projects: Project[];
  onProjectMenuOpenChange: (open: boolean) => void;
  currentProjectId: string | null;
  onSelectProject: (projectId: string) => void;
  onCreateCanvas: () => Promise<void> | void;
  onDeleteCanvas?: () => void;
  historyOpen?: boolean;
  queueOpen?: boolean;
  batchCount?: number;
  onBatchRun?: (() => void) | null;
}

export function TopMenuBar({
  projectName,
  revision,
  nodeCount = 0,
  busy,
  canDelete,
  onRun,
  onValidate,
  onCompile,
  onImpact,
  onDelete,
  onView,
  onToggleDrawer,
  activeDrawer,
  onOpenPanel,
  onArchive,
  hasWorkflow = false,
  onImportWorkflow,
  onExportWorkflow,
  onFoldIsland,
  onOpenTemplates,
  onOpenMigration,
  onBackHome,
  projects,
  onProjectMenuOpenChange,
  currentProjectId,
  onSelectProject,
  onCreateCanvas,
  onDeleteCanvas,
  historyOpen = false,
  queueOpen = false,
  batchCount = 0,
  onBatchRun,
}: TopMenuBarProps): JSX.Element {
  const [toolsOpen, setToolsOpen] = useState(false);
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const [creatingCanvas, setCreatingCanvas] = useState(false);
  const toolsRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const projectMenuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const handleOutsideClick = (e: MouseEvent) => {
      if (toolsRef.current && !toolsRef.current.contains(e.target as Node)) {
        setToolsOpen(false);
      }
      if (projectMenuRef.current && !projectMenuRef.current.contains(e.target as Node)) {
        setProjectMenuOpen(false);
      }
    };
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setProjectMenuOpen(false);
        setToolsOpen(false);
      }
    };
    document.addEventListener("mousedown", handleOutsideClick);
    document.addEventListener("keydown", handleEscape);
    return () => {
      document.removeEventListener("mousedown", handleOutsideClick);
      document.removeEventListener("keydown", handleEscape);
    };
  }, []);

  useEffect(() => {
    if (!projectMenuOpen) return;
    onProjectMenuOpenChange(true);
    return () => onProjectMenuOpenChange(false);
  }, [projectMenuOpen, onProjectMenuOpenChange]);

  const openProjects = projectMenuOpen ? projects.filter((project) => project.status !== "trashed") : [];

  return (
    <header className="top-menu">
      {/* Canvas title and state float directly above the canvas. */}
      <div className="top-project-controls" ref={projectMenuRef}>
        <IconButton className="top-home-mark" icon="sparkles" variant="quiet" size="sm" onClick={() => { setProjectMenuOpen(false); onBackHome?.(); }} aria-label="返回首页" title="返回首页" />
        <Button className="top-project-title" variant="quiet" size="sm" onClick={() => setProjectMenuOpen((open) => !open)} title="切换画布" aria-expanded={projectMenuOpen}>
          <span>{projectName || "未选择项目"}</span>
          <UiIcon name="chevronDown" size={14} />
        </Button>
        <span className="top-node-count">节点 {nodeCount}</span>
        <span className="top-save-status" title={`修订 v${revision}`}>{busy ? "处理中" : "已保存"}</span>
        {projectMenuOpen && (
          <div className="top-project-popover ds-menu" role="menu" aria-label="所有画布">
            <Inline className="top-project-popover-heading" justify="between">所有画布</Inline>
            <div className="top-project-popover-list">
              {openProjects.length === 0 ? <div className="top-project-popover-empty">暂无画布</div> : openProjects.map((project) => (
                <button
                  key={project.project_id}
                  type="button"
                  role="menuitem"
                  className={cx("ds-menu-item top-project-option", project.project_id === currentProjectId && "is-current")}
                  onClick={() => { setProjectMenuOpen(false); onSelectProject(project.project_id); }}
                >
                  <span className="top-project-option-mark" aria-hidden="true"><UiIcon name="layoutGrid" size={15} /></span>
                  <span className="top-project-option-name">{project.name}</span>
                  {project.project_id === currentProjectId && <span className="top-project-option-current">当前</span>}
                </button>
              ))}
            </div>
            <button type="button" role="menuitem" className="ds-menu-item top-project-create" disabled={creatingCanvas} onClick={async () => {
              setCreatingCanvas(true);
              try { await onCreateCanvas(); setProjectMenuOpen(false); }
              finally { setCreatingCanvas(false); }
            }}>
              <UiIcon name="plus" size={15} />{creatingCanvas ? "正在新建…" : "新建画布"}
            </button>
            {currentProjectId && onDeleteCanvas && <button type="button" role="menuitem" className="ds-menu-item is-danger top-project-delete" onClick={() => { setProjectMenuOpen(false); onDeleteCanvas(); }}>删除当前画布…</button>}
          </div>
        )}
      </div>

      {/* The ComfyUI workflow file picker; the tool sheet opens it. */}
      <input
        type="file"
        ref={fileInputRef}
        accept=".json,application/json,text/plain"
        hidden
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) {
            onImportWorkflow?.(f);
          }
          e.target.value = "";
        }}
      />

      {/* Right group: backend health, panel toggles, batch run and the one primary Run button */}
      <div className="top-menu-right">
        <SkinMenu />
        <div className="top-backends-status"><BackendsHealthBadge /></div>
        <div className="top-utility-group">
          {onOpenTemplates && <IconButton className="top-icon-btn" icon="layoutGrid" variant="quiet" size="sm" aria-label="模板库" title="模板库" onClick={() => { setToolsOpen(false); onOpenPanel(null); onOpenTemplates(); }} />}
          <IconButton className={cx("top-icon-btn", queueOpen && "is-active")} icon="list" variant="quiet" size="sm" aria-label="执行队列" title="执行队列" aria-expanded={queueOpen} onClick={() => { setToolsOpen(false); onOpenPanel("queue"); }} />
          <IconButton className={cx("top-icon-btn", historyOpen && "is-active")} icon="history" variant="quiet" size="sm" aria-label="运行历史" title="运行历史" aria-expanded={historyOpen} onClick={() => { setToolsOpen(false); onOpenPanel("history"); }} />
          <div className="top-tools" ref={toolsRef}>
            <IconButton className={cx("top-icon-btn", toolsOpen && "is-active")} icon="sliders" variant="quiet" size="sm" aria-label="更多画布工具" title="更多画布工具" aria-expanded={toolsOpen} onClick={() => { if (!toolsOpen) onOpenPanel(null); setToolsOpen((open) => !open); }} />
            {toolsOpen && <div className="top-tools-menu ds-menu" role="menu" aria-label="画布工具">
              <Inline className="top-tools-heading" justify="between"><span>画布工具</span><IconButton icon="x" variant="quiet" size="sm" aria-label="关闭画布工具" onClick={() => setToolsOpen(false)} /></Inline>
              <button type="button" role="menuitem" className="ds-menu-item" onClick={() => { setToolsOpen(false); onToggleDrawer(activeDrawer === "baseline" ? null : "baseline"); }}>基线提案</button>
              <div className="top-tools-divider" role="separator" />
              <button type="button" role="menuitem" className="ds-menu-item" disabled={busy || !nodeCount} onClick={() => { setToolsOpen(false); onView("layout"); }}>自动优化布局</button>
              <button type="button" role="menuitem" className="ds-menu-item" disabled={busy} onClick={() => { setToolsOpen(false); onValidate(); }}>校验画布</button>
              <button type="button" role="menuitem" className="ds-menu-item" disabled={busy} onClick={() => { setToolsOpen(false); onCompile(); }}>编译快照</button>
              <button type="button" role="menuitem" className="ds-menu-item" disabled={busy} onClick={() => { setToolsOpen(false); onImpact(); }}>影响分析</button>
              <div className="top-tools-divider" role="separator" />
              <button type="button" role="menuitem" className="ds-menu-item" onClick={() => { setToolsOpen(false); fileInputRef.current?.click(); }}>导入 ComfyUI 工作流</button>
              {onOpenMigration && <button type="button" role="menuitem" className="ds-menu-item" onClick={() => { setToolsOpen(false); onOpenMigration(); }}>旧画布迁移预览</button>}
              <button type="button" role="menuitem" className="ds-menu-item" disabled={!hasWorkflow} onClick={() => { setToolsOpen(false); onExportWorkflow?.(); }}>导出 ComfyUI 工作流</button>
              <button type="button" role="menuitem" className="ds-menu-item" disabled={!hasWorkflow} onClick={() => { setToolsOpen(false); onFoldIsland?.(); }}>折叠为封装节点</button>
              <button type="button" role="menuitem" className="ds-menu-item is-danger" disabled={!canDelete || busy} onClick={() => { setToolsOpen(false); onDelete(); }}>删除选中节点</button>
              {onArchive && <button type="button" role="menuitem" className="ds-menu-item" onClick={() => { setToolsOpen(false); onArchive(); }}>归档当前项目</button>}
            </div>}
          </div>
        </div>
        {batchCount >= 2 && onBatchRun && (
          <Button className="batch-run" size="sm" icon="play" disabled={busy} onClick={onBatchRun} title={`批量运行选中的 ${batchCount} 个节点`}>
            批量运行 ({batchCount})
          </Button>
        )}

        <Button className="top-run-btn" variant="primary" size="sm" disabled={busy} onClick={() => onRun("manual")} title="检查当前画布的连接与输入；生成请运行具体节点">检查画布</Button>
      </div>
    </header>
  );
}
