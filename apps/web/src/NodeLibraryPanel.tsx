import { UiIcon } from "./UiIcon.tsx";
import React, { useState, useMemo } from "react";
import {
  NODE_CATALOG,
  DND_MIME,
  type NodeTemplate,
  type CatalogCategory,
} from "./node-catalog.ts";
import { renderNodeIcon } from "./ToolbarMenu.tsx";
import { Inline, Button, Card, Drawer, IconButton, Input, StatusChip, Tabs } from "./design-system/index.ts";
import "./toolbar.css";

export interface NodeLibraryPanelProps {
  onAddNode: (t: NodeTemplate) => void;
  onClose: () => void;
  categories?: CatalogCategory[];
}

export function NodeLibraryPanel({
  onAddNode,
  onClose,
  categories,
}: NodeLibraryPanelProps): JSX.Element {
  const [search, setSearch] = useState("");
  const [activeTab, setActiveTab] = useState<string>("all");

  const catalog = categories || NODE_CATALOG;

  // Total templates count
  const totalCount = useMemo(() => {
    return catalog.reduce((sum, cat) => sum + cat.items.length, 0);
  }, [catalog]);
  const productTypeCount = useMemo(() => catalog.reduce((sum, cat) =>
    sum + cat.items.filter((item) => item.kind !== "workflow" || item.key === "workflow.new").length, 0), [catalog]);
  const workflowInstanceCount = totalCount - productTypeCount;

  // Filter templates by tab and search
  const filteredCatalog = useMemo(() => {
    const q = search.trim().toLowerCase();

    return catalog
      .filter((cat) => (activeTab === "all" ? true : cat.key === activeTab))
      .map((cat) => {
        if (!q) return cat;
        const matchedItems = cat.items.filter((item) => {
          const keyMatch = item.key.toLowerCase().includes(q);
          const titleMatch = item.title.toLowerCase().includes(q);
          const descMatch = item.description.toLowerCase().includes(q);
          const pipelineMatch = item.pipelineId?.toLowerCase().includes(q);
          return keyMatch || titleMatch || descMatch || pipelineMatch;
        });
        return {
          ...cat,
          items: matchedItems,
        };
      })
      .filter((cat) => cat.items.length > 0);
  }, [catalog, activeTab, search]);

  const matchedTotal = useMemo(() => {
    return filteredCatalog.reduce((sum, cat) => sum + cat.items.length, 0);
  }, [filteredCatalog]);

  const kindLabel = (item: NodeTemplate): string => {
    if (item.pipelineId) return item.pipelineId;
    if (item.kind === "agent") return "Agent";
    if (item.kind === "workflow") return "工作流";
    if (item.kind === "stage_gate") return "门禁";
    if (item.kind === "material") return "素材";
    return item.kind;
  };

  return (
    <Drawer
      static
      open
      onClose={onClose}
      closeLabel="关闭面板"
      className="side-panel nd-panel"
      aria-label="节点管理面板"
      title={<>节点管理 <span className="nd-count ds-hint">
        {search ? `${matchedTotal} / ${totalCount}` : `${productTypeCount} 种${workflowInstanceCount ? ` · ${workflowInstanceCount} 个工作流` : ""}`}
      </span></>}
    >
      {/* RunningHub category tabs */}
      <Tabs
        className="nd-tabs"
        aria-label="节点分类"
        value={activeTab}
        onChange={setActiveTab}
        items={[{ value: "all", label: "全部", count: totalCount }, ...catalog.map((cat) => ({ value: cat.key, label: cat.label, count: cat.items.length }))]}
      />

      {/* Search box */}
      <div className="nd-search">
        <UiIcon name="search" size={14} />
        <Input
          type="text"
          aria-label="搜索节点"
          placeholder="搜索节点名称、描述、引擎或 Key..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        {search && (
          <IconButton
            className="nd-search-clear"
            icon="x"
            variant="quiet"
            size="sm"
            onClick={() => setSearch("")}
            title="清除搜索"
            aria-label="清除搜索"
          />
        )}
      </div>

      {/* Single-scroll node list */}
      <div className="nd-list">
        {filteredCatalog.length === 0 ? (
          <div className="ds-empty">
            <p className="ds-empty-title">未找到匹配「{search}」的节点</p>
            <Button
              size="sm"
              onClick={() => {
                setSearch("");
                setActiveTab("all");
              }}
            >
              重置筛选条件
            </Button>
          </div>
        ) : (
          filteredCatalog.map((cat) => (
            <div key={cat.key} className="nd-group">
              {activeTab === "all" && (
                <Inline className="nd-group-header" justify="between">
                  <span>{cat.label}</span>
                  <span>{cat.items.length}</span>
                </Inline>
              )}
              {cat.items.map((item) => (
                <Card
                  key={item.key}
                  variant="row"
                  className="nd-item"
                  draggable
                  onDragStart={(e) => {
                    e.dataTransfer.setData(DND_MIME, JSON.stringify(item));
                    e.currentTarget.classList.add("is-dragging");
                  }}
                  onDragEnd={(e) => {
                    e.currentTarget.classList.remove("is-dragging");
                  }}
                  onClick={(event) => { if (event.detail <= 1) onAddNode(item); }}
                  title="点击或拖拽添加至画布"
                >
                  <div className="nd-item-icon">
                    {renderNodeIcon(item.kind)}
                  </div>
                  <div className="nd-item-body">
                    <Inline className="nd-item-row-top" justify="between">
                      <span className="nd-item-title">{item.title}</span>
                      <StatusChip>{kindLabel(item)}</StatusChip>
                    </Inline>
                    <div className="nd-item-desc" title={item.description}>
                      {item.description}
                    </div>
                  </div>
                  <IconButton
                    icon="plus"
                    size="sm"
                    title="添加此节点至画布"
                    aria-label={"添加节点 " + item.title}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (e.detail <= 1) onAddNode(item);
                    }}
                  />
                </Card>
              ))}
            </div>
          ))
        )}
      </div>
    </Drawer>
  );
}
