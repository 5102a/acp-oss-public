import { UiIcon } from "../../UiIcon.tsx";
import React, { useState, useEffect, useRef, useMemo, type RefObject } from "react";
import {
  api,
  sdk,
  materialPosterUrl,
  registerLocalMaterialFile,
  type UnifiedMaterialItem,
  type SubjectView,
  materialDownloadUrl,
} from "../../api.ts";
import {
  NODE_CATALOG,
  type NodeTemplate,
} from "../../node-catalog.ts";
import { ImagePreview, type PreviewItem } from "../../ImagePreview.tsx";
import { CardGrid, CardFooter, Alert, Button, Card, EmptyState, IconButton, Input, Loading, MediaFrame, Pagination, StatusChip, Tabs, usePagedItems, type MediaFrameVariant } from "../../design-system/index.ts";
import "../../toolbar.css";
import "./asset-drawer.css";

/**
 * The canvas shell (LeftRail) draws the veil behind this browser and the browser itself stays where the shell puts it. While a card is dragged out,
 * the veil must let the drop through to the canvas and the composer, and a finished copy closes the browser. The shell used to find the card by class name;
 * the browser now reports its own drags to the veil that sits just before it.
 */
function useResourceDrag(root: RefObject<HTMLElement | null>, onClose: () => void) {
  const veil = () => { const node = root.current?.previousElementSibling; return node instanceof HTMLElement && node.classList.contains("tb-browser-backdrop") ? node : null; };
  useEffect(() => () => veil()?.classList.remove("is-resource-dragging"), []);
  return {
    onDragStart: () => veil()?.classList.add("is-resource-dragging"),
    onDragEnd: (event: React.DragEvent) => { veil()?.classList.remove("is-resource-dragging"); if (event.dataTransfer.dropEffect === "copy") onClose(); },
  };
}

const KIND_FRAMES: Record<string, MediaFrameVariant> = { image: "print", video: "film", audio: "record" };
const KIND_LABELS: Record<string, string> = { image: "图片", video: "视频", audio: "音频", text: "文本" };
// --------------------------------------------------------------------------
// 1. AssetDrawer (公共素材库)
// --------------------------------------------------------------------------
export interface AssetDrawerProps {
  onClose: () => void;
  onSwitchSection?: (section: "materials" | "subject") => void;
  onAddNode?: (t: NodeTemplate) => void | Promise<void>;
  onQuoteMaterial?: (material: UnifiedMaterialItem) => void;
  onShowToast?: (msg: string) => void;
  projectId?: string;
}

export function AssetDrawer({
  onClose,
  onSwitchSection,
  onAddNode,
  onQuoteMaterial,
  onShowToast,
  projectId,
}: AssetDrawerProps): JSX.Element {
  const drawerRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [materials, setMaterials] = useState<UnifiedMaterialItem[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState<string>("");
  const [activeTab, setActiveTab] = useState<string>("image");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [sortOldestFirst, setSortOldestFirst] = useState(false);
  const [selectedOnly, setSelectedOnly] = useState(false);
  const [uploading, setUploading] = useState<boolean>(false);

  // 灯箱预览状态
  const [previewItems, setPreviewItems] = useState<PreviewItem[]>([]);
  const [previewIndex, setPreviewIndex] = useState<number>(0);
  const [previewOpen, setPreviewOpen] = useState<boolean>(false);

  const loadMaterials = async () => {
    setLoading(true);
    setError(null);
    try {
      const items = await api.listGlobalMaterials();
      setMaterials(Array.isArray(items) ? items : []);
    } catch (err: any) {
      console.error("Failed to load materials", err);
      setError(err?.message || "加载素材列表失败");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadMaterials();
  }, [projectId]);
  // Click outside & Escape key listeners
  useEffect(() => {
    const handlePointerDown = (e: PointerEvent) => {
      if (drawerRef.current && !drawerRef.current.contains(e.target as Node)) {
        const target = e.target as HTMLElement;
        if (previewOpen || target.closest(".ds-media-preview")) return;
        if (target.closest(".tb-btn")) return;
        onClose();
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (previewOpen) return;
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
  }, [onClose, previewOpen]);

  // File upload trigger
  const handleUploadFiles = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    setUploading(true);
    let successCount = 0;
    try {
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        const material = await registerLocalMaterialFile(file, projectId);
        await sdk.assets.setMaterialAssets({ material_ids: [material.material_id], selected: true });
        successCount++;
      }
      onShowToast?.(`已上传并选入资产库 ${successCount} 个文件`);
      await loadMaterials();
    } catch (err: any) {
      console.error("Upload error", err);
      onShowToast?.(`上传失败: ${err?.message || String(err)}`);
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  // Add material node to canvas
  const handleAddToCanvas = async (item: UnifiedMaterialItem): Promise<void> => {
    if (!onAddNode) return;
    const materialCat = NODE_CATALOG.find((c) => c.key === "material");
    let templateKey = "material.image";
    if (item.kind === "video") templateKey = "material.video";
    else if (item.kind === "audio") templateKey = "material.audio";
    else if (item.kind === "other" || item.kind === "text") templateKey = "material.text";

    const baseTemplate =
      materialCat?.items.find((t) => t.key === templateKey) ||
      materialCat?.items[0];

    if (!baseTemplate) {
      onShowToast?.("未找到物料节点模板");
      return;
    }

    const configuredTemplate: NodeTemplate = {
      ...baseTemplate,
      title: item.label || baseTemplate.title,
      defaultParams: {
        ...baseTemplate.defaultParams,
        material_id: item.material_id,
        label: item.label,
      },
    };

    await onAddNode(configuredTemplate);
  };

  // Quote material
  const handleQuote = (item: UnifiedMaterialItem) => {
    if (onQuoteMaterial) {
      onQuoteMaterial(item);
    }
    const quoteText = `![${item.label}](material://${item.material_id})`;
    navigator.clipboard.writeText(quoteText);
    onShowToast?.(`已复制素材引用代码至剪贴板`);
  };

  // Filter materials
  const filteredMaterials = useMemo(() => {
    let list = materials;
    if (activeTab !== "all") {
      list = list.filter((m) => activeTab === "other"
        ? !["image", "video", "audio"].includes(m.kind)
        : m.kind === activeTab);
    }
    if (selectedOnly) list = list.filter((item) => selectedIds.has(item.material_id));
    if (search.trim()) {
      const q = search.trim().toLowerCase();
      list = list.filter((m) =>
        m.label.toLowerCase().includes(q) ||
        m.material_id.toLowerCase().includes(q) ||
        m.kind.toLowerCase().includes(q)
      );
    }
    return [...list].sort((a, b) => {
      const aTime = Date.parse(String(a.raw?.created_at || a.raw?.createdAt || "")) || 0;
      const bTime = Date.parse(String(b.raw?.created_at || b.raw?.createdAt || "")) || 0;
      return sortOldestFirst ? aTime - bTime : bTime - aTime;
    });
  }, [materials, activeTab, search, selectedOnly, selectedIds, sortOldestFirst]);

  const toggleSelected = (materialId: string) => {
    setSelectedIds((previous) => {
      const next = new Set(previous);
      if (next.has(materialId)) next.delete(materialId);
      else next.add(materialId);
      return next;
    });
  };

  const confirmSelected = async () => {
    if (!onAddNode) return;
    for (const item of materials.filter((entry) => selectedIds.has(entry.material_id))) {
      await handleAddToCanvas(item);
    }
    onClose();
  };

  const formatSize = (bytes?: number) => {
    if (!bytes || bytes <= 0) return "";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  };

  // 点击卡片：图片/视频/音频打开 ImagePreview 灯箱，同批匹配素材多图浏览
  const handleCardClick = (item: UnifiedMaterialItem) => {
    if (item.kind === "image" || item.kind === "video" || item.kind === "audio") {
      // 构造同批可预览素材列表
      const previewableItems = filteredMaterials.filter(
        (m) => m.kind === "image" || m.kind === "video" || m.kind === "audio"
      );
      const items: PreviewItem[] = previewableItems.map((m) => ({
        url: materialDownloadUrl(m.material_id),
        kind: (m.kind as "image" | "video" | "audio") || "image",
        caption: `${m.label} (${m.kind})`,
        ...(m.kind === "video" ? { poster: materialPosterUrl(m.material_id) } : {}),
      }));
      const targetIndex = previewableItems.findIndex((m) => m.material_id === item.material_id);
      setPreviewItems(items);
      setPreviewIndex(Math.max(0, targetIndex));
      setPreviewOpen(true);
    } else {
      // 其他类型保留选中→详情/插入/引用行为（默认复制引用）
      handleQuote(item);
    }
  };
  const paged = usePagedItems(filteredMaterials, `${activeTab}:${search}:${selectedOnly}:${sortOldestFirst}`);
  const drag = useResourceDrag(drawerRef, onClose);
  const [brokenThumbs, setBrokenThumbs] = useState<Set<string>>(() => new Set());
  const emptyText = selectedOnly ? "暂无已选素材" : search ? "没有找到相关素材" : activeTab === "all" ? "暂无素材" : `暂无${({image:"图片",video:"视频",audio:"音频",text:"文本",other:"文档"} as Record<string,string>)[activeTab]}素材`;
  return (
    <div ref={drawerRef} className="tb-drawer tb-asset-browser ad-frame" role="dialog" aria-modal="true" aria-label="资产库">
      <input
        ref={fileInputRef}
        type="file"
        multiple
        hidden
        onChange={handleUploadFiles}
      />

      <div className="ds-dialog-head ad-head">
        <Tabs aria-label="资产类型" value="materials" onChange={(value) => { if (value === "subject") onSwitchSection?.("subject"); }}
          items={[{ value: "materials", label: "资产" }, { value: "subject", label: "资产档案" }]} />
        <IconButton icon="x" variant="quiet" size="sm" aria-label="关闭面板" title="关闭面板 (Esc)" onClick={onClose} />
      </div>

      <div className="ad-controls">
        <Tabs aria-label="素材类型" value={activeTab} onChange={setActiveTab}
          items={[{ value: "image", label: "图片" }, { value: "video", label: "视频" }, { value: "audio", label: "音频" }, { value: "text", label: "文本" }, { value: "other", label: "文档" }, { value: "all", label: "全部" }]} />
        <div className="ad-search">
          <Input
            type="text"
            aria-label="搜索素材"
            placeholder="搜索素材"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          {search && <IconButton className="ad-search-clear" icon="x" variant="quiet" size="sm" aria-label="清除搜索" title="清除" onClick={() => setSearch("")} />}
        </div>
        <div className="ad-tools">
          <IconButton icon="sort" variant="quiet" size="sm" title={sortOldestFirst ? "按最新时间排序" : "按最早时间排序"} aria-label="切换时间排序" onClick={() => setSortOldestFirst((value) => !value)} />
          <IconButton icon="filter" variant={selectedOnly ? "default" : "quiet"} size="sm" title={selectedOnly ? "显示全部素材" : "只看已选素材"} aria-label="只看已选素材" aria-pressed={selectedOnly} onClick={() => setSelectedOnly((value) => !value)} />
          <IconButton icon="upload" variant="quiet" size="sm" title="上传本地文件" aria-label="上传本地文件" disabled={uploading} onClick={() => fileInputRef.current?.click()} />
          <IconButton icon="rotateCw" variant="quiet" size="sm" title="刷新素材列表" aria-label="刷新素材列表" onClick={loadMaterials} />
        </div>
      </div>

      <div className="ds-dialog-body ad-body">
        {loading ? (
          <Loading block label="正在加载素材库..." />
        ) : error ? (
          <Alert tone="danger">{error}</Alert>
        ) : filteredMaterials.length === 0 ? (
          <EmptyState title={emptyText} />
        ) : (
          <CardGrid className="ad-grid">
            {paged.items.map((item) => {
              const thumbUrl = item.kind === "image" || item.kind === "video" ? materialPosterUrl(item.material_id) : undefined;
              const isMedia = item.kind === "image" || item.kind === "video";
              const isSelected = selectedIds.has(item.material_id);
              return (
                <Card
                  key={item.material_id}
                  variant="block"
                  className="ad-card"
                  selected={isSelected}
                  draggable
                  onDragStart={(e) => {
                    drag.onDragStart();
                    const mime =
                      item.raw?.mime ||
                      item.raw?.mime_type ||
                      (item.kind === "image"
                        ? "image/png"
                        : item.kind === "video"
                        ? "video/mp4"
                        : item.kind === "audio"
                        ? "audio/mp3"
                        : "application/octet-stream");
                    e.dataTransfer.setData(
                      "application/acp-material",
                      JSON.stringify({
                        material_id: item.material_id,
                        name: item.label,
                        mime,
                      })
                    );
                    e.dataTransfer.effectAllowed = "copy";
                  }}
                  onDragEnd={drag.onDragEnd}
                  onClick={() => isMedia ? handleCardClick(item) : toggleSelected(item.material_id)}
                  title={isMedia ? `点击预览「${item.label}」，勾选按钮选择素材` : item.label}
                >
                  <div className="ad-thumb">
                    <Button variant="quiet" className="is-media ad-preview" aria-label={`预览 ${item.label}`} onClick={event => { event.stopPropagation(); handleCardClick(item); }}>
                    <MediaFrame variant={KIND_FRAMES[item.kind] ?? "print"} peek="side">
                      {thumbUrl && !brokenThumbs.has(item.material_id) ? (
                        <img
                          src={thumbUrl}
                          alt={item.label}
                          loading="lazy"
                          decoding="async"
                          onError={event => { if (item.kind === 'image' && event.currentTarget.src.endsWith('/poster')) event.currentTarget.src = materialDownloadUrl(item.material_id); else setBrokenThumbs(previous => new Set(previous).add(item.material_id)); }}
                        />
                      ) : (
                        <div className="ad-thumb-icon">
                          {item.kind === "video" ? (
                            <UiIcon name="video" size={14} />
                          ) : item.kind === "audio" ? (
                            <UiIcon name="music" size={14} />
                          ) : item.kind === "image" ? (
                            <UiIcon name="image" size={14} />
                          ) : (
                            <UiIcon name="fileText" size={14} />
                          )}
                        </div>
                      )}
                    </MediaFrame>
                    </Button>
                    <button type="button" className={`ds-icon-btn is-sm ad-card-select${isSelected ? " is-primary" : ""}`} aria-label={`${isSelected ? "取消选择" : "选择"}${item.label}`} aria-pressed={isSelected} onClick={(e) => { e.stopPropagation(); toggleSelected(item.material_id); }}>{isSelected && <UiIcon name="check" size={14} />}</button>
                  </div>

                  <div className="ad-info">
                    <span className="ad-label" title={item.label}>
                      {item.label}
                    </span>
                    <StatusChip>{KIND_LABELS[item.kind] ?? "文档"}</StatusChip>
                  </div>

                  <CardFooter className="ad-actions" onClick={(e) => e.stopPropagation()}>
                    <Button
                      size="sm"
                      icon="plus"
                      disabled={!onAddNode}
                      onClick={() => { void handleAddToCanvas(item); }}
                      title="作为素材节点添加至画布"
                    >
                      画布
                    </Button>
                    <Button
                      size="sm"
                      onClick={() => handleQuote(item)}
                      title="复制引用并通知 Agent"
                    >
                      引用
                    </Button>
                  </CardFooter>
                </Card>
              );
            })}
          </CardGrid>
        )}
      </div>

      <Pagination page={paged.page} pages={paged.pages} setPage={paged.setPage} label="资产选择分页" />
      <div className="ds-dialog-foot ad-foot">
        <span>已选择 {selectedIds.size} 个素材</span>
        <Button variant="primary" disabled={!onAddNode || selectedIds.size === 0} onClick={confirmSelected}>确认</Button>
      </div>

      {previewOpen && previewItems.length > 0 && (
        <ImagePreview
          items={previewItems}
          index={previewIndex}
          onClose={() => setPreviewOpen(false)}
        />
      )}
    </div>
  );
}

// --------------------------------------------------------------------------
// 2. SubjectDrawer (主体资产速览抽屉)
// --------------------------------------------------------------------------
export interface SubjectDrawerProps {
  onClose: () => void;
  onSwitchSection?: (section: "materials" | "subject") => void;
  onQuoteSubject?: (subject: SubjectView) => void;
  onAddNode?: (t: NodeTemplate) => void | Promise<void>;
  onShowToast?: (msg: string) => void;
}

export function SubjectDrawer({
  onClose,
  onSwitchSection,
  onQuoteSubject,
  onAddNode,
  onShowToast,
}: SubjectDrawerProps): JSX.Element {
  const drawerRef = useRef<HTMLDivElement>(null);
  const [subjects, setSubjects] = useState<SubjectView[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState<string>("");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());

  const loadSubjects = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.assets.listSubjects();
      setSubjects(Array.isArray(res?.subjects) ? res.subjects : []);
    } catch (err: any) {
      console.error("Failed to load subjects", err);
      setError(err?.message || "加载主体列表失败");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadSubjects();
  }, []);

  // Click outside & Escape
  useEffect(() => {
    const handlePointerDown = (e: PointerEvent) => {
      if (drawerRef.current && !drawerRef.current.contains(e.target as Node)) {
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

  const handleCopyName = (subject: SubjectView) => {
    navigator.clipboard.writeText(subject.name);
    onShowToast?.(`已复制主体名称「${subject.name}」至剪贴板`);
  };

  const handleQuote = (subject: SubjectView) => {
    if (onQuoteSubject) {
      onQuoteSubject(subject);
    }
    const mention = `@${subject.name}`;
    navigator.clipboard.writeText(mention);
    onShowToast?.(`已复制主体提及「${mention}」，可在 Agent 对话中直接引用`);
  };

  const handleAddToCanvas = async (subject: SubjectView): Promise<void> => {
    if (!onAddNode) return;
    const subjectTemplate = NODE_CATALOG.find((c) => c.key === "material")?.items.find((t) => t.key === "subject.profile");
    if (subjectTemplate) {
      const configured: NodeTemplate = {
        ...subjectTemplate,
        title: subject.name,
        defaultParams: {
          ...subjectTemplate.defaultParams,
          subject_id: subject.subject_id,
          subject_kind: subject.kind,
          subject_version: subject.version,
        },
      };
      await onAddNode(configured);
    }
  };

  const filteredSubjects = useMemo(() => {
    if (!search.trim()) return subjects;
    const q = search.trim().toLowerCase();
    return subjects.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        (s.description || "").toLowerCase().includes(q) ||
        (s.traits || []).some((t) => t.toLowerCase().includes(q))
    );
  }, [subjects, search]);

  const kindZh = (kind: string) => {
    if (kind === "person") return "人物角色";
    if (kind === "animal") return "动物伙伴";
    if (kind === "object") return "关键道具";
    return kind;
  };

  const toggleSelected = (subjectId: string) => {
    setSelectedIds((previous) => {
      const next = new Set(previous);
      if (next.has(subjectId)) next.delete(subjectId);
      else next.add(subjectId);
      return next;
    });
  };

  const confirmSelected = async () => {
    if (!onAddNode) return;
    for (const subject of subjects.filter((entry) => selectedIds.has(entry.subject_id))) {
      await handleAddToCanvas(subject);
    }
    onClose();
  };

  const drag = useResourceDrag(drawerRef, onClose);
  return (
    <div ref={drawerRef} className="tb-drawer tb-subject-browser ad-frame" role="dialog" aria-modal="true" aria-label="资产档案">
      <div className="ds-dialog-head ad-head">
        <Tabs aria-label="资产类型" value="subject" onChange={(value) => { if (value === "materials") onSwitchSection?.("materials"); }}
          items={[{ value: "materials", label: "资产" }, { value: "subject", label: "资产档案" }]} />
        <IconButton icon="x" variant="quiet" size="sm" aria-label="关闭面板" title="关闭面板 (Esc)" onClick={onClose} />
      </div>

      <div className="ad-controls">
        <Tabs aria-label="主体分类" value="all" onChange={() => undefined} items={[{ value: "all", label: "全部" }]} />
        <div className="ad-search">
          <Input
            type="text"
            aria-label="搜索主体"
            placeholder="搜索主体"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          {search && <IconButton className="ad-search-clear" icon="x" variant="quiet" size="sm" aria-label="清除搜索" title="清除" onClick={() => setSearch("")} />}
        </div>
        <div className="ad-tools">
          <IconButton icon="rotateCw" variant="quiet" size="sm" title="刷新主体列表" aria-label="刷新主体列表" onClick={loadSubjects} />
        </div>
      </div>

      <div className="ds-dialog-body ad-body">
        {loading ? (
          <Loading block label="正在加载主体设定..." />
        ) : error ? (
          <Alert tone="danger">{error}</Alert>
        ) : filteredSubjects.length === 0 ? (
          <EmptyState title={search ? "没有找到相关主体" : "没有可用主体"} />
        ) : (
          <CardGrid className="ad-grid">
          {filteredSubjects.map((s) => {
            const isSelected = selectedIds.has(s.subject_id);
            return (
            <Card
              key={s.subject_id}
              variant="block"
              className="ad-card"
              selected={isSelected}
              draggable
              onClick={() => toggleSelected(s.subject_id)}
              onDragStart={(e) => {
                drag.onDragStart();
                e.dataTransfer.setData(
                  "application/acp-subject",
                  JSON.stringify({ subject_id: s.subject_id, name: s.name })
                );
                e.dataTransfer.effectAllowed = "copy";
              }}
              onDragEnd={drag.onDragEnd}
            >
              <div className="ad-thumb">
                <MediaFrame variant="print">
                  {s.cover_material_id ? <img src={materialPosterUrl(s.cover_material_id)} alt="" loading="lazy" /> : <div className="ad-thumb-icon"><span>{s.name.slice(0, 1)}</span></div>}
                </MediaFrame>
                <button type="button" className={`ds-icon-btn is-sm ad-card-select${isSelected ? " is-primary" : ""}`} aria-label={`${isSelected ? "取消选择" : "选择"}${s.name}`} aria-pressed={isSelected} onClick={(e) => { e.stopPropagation(); toggleSelected(s.subject_id); }}>{isSelected && <UiIcon name="check" size={14} />}</button>
              </div>
              <div className="ad-info">
                <span className="ad-label">{s.name}</span>
                <StatusChip>{kindZh(s.kind)}</StatusChip>
              </div>

              {s.description && (
                <div className="ad-desc ds-hint" title={s.description}>
                  {s.description}
                </div>
              )}

              {s.traits && s.traits.length > 0 && (
                <div className="ad-traits">
                  {s.traits.map((t, idx) => (
                    <StatusChip key={idx}>
                      {t}
                    </StatusChip>
                  ))}
                </div>
              )}

              <CardFooter className="ad-actions" onClick={(e) => e.stopPropagation()}>
                <Button
                  size="sm"
                  onClick={() => handleCopyName(s)}
                  title="复制主体名称"
                >
                  复制名称
                </Button>
                <Button
                  size="sm"
                  onClick={() => handleQuote(s)}
                  title="在对话中引用此主体"
                >
                  对话引用
                </Button>
                <Button
                  size="sm"
                  icon="plus"
                  disabled={!onAddNode}
                  onClick={() => { void handleAddToCanvas(s); }}
                  title="添加主体节点"
                >
                  画布
                </Button>
              </CardFooter>
            </Card>
            );
          })}
          </CardGrid>
        )}
      </div>
      <div className="ds-dialog-foot ad-foot">
        <span>已选择 {selectedIds.size} 个主体</span>
        <Button variant="primary" disabled={!onAddNode || selectedIds.size === 0} onClick={confirmSelected}>确认</Button>
      </div>
    </div>
  );
}
