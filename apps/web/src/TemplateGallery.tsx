import { UiIcon } from "./UiIcon.tsx";
import { useEffect, useId } from "react";
import type { CanvasTemplate } from "./templates/index.ts";
import { CaseImagesStrip } from "./CaseImagesStrip.tsx";
import { CardGrid, Inline, Button, Card, Dialog, IconButton, StatusChip } from "./design-system/index.ts";
import "./template-gallery.css";
export type TemplateGalleryProps = {
  open: boolean;
  templates: CanvasTemplate[];
  onUse: (template: CanvasTemplate) => void;
  onClose: () => void;
  /** 空态画布内联模式：无遮罩、点击穿透到底图/输入条（即梦式非模态） */
  inline?: boolean;
  onManageTemplates?: () => void;
};

const TITLE = "快速开始";
const SUBTITLE = "选择预制模板，或直接在下方跟 Agent 说你的想法";

function renderIcon(icon: CanvasTemplate["icon"]) {
  switch (icon) {
    case "spark":
      return <UiIcon name="sparkles" size={14} />;
    case "image":
      return <UiIcon name="image" size={14} />;
    case "video":
      return <UiIcon name="video" size={14} />;
    case "text":
      return <UiIcon name="type" size={14} />;
    case "audio":
      return <UiIcon name="music" size={14} />;
    case "agent":
      return <UiIcon name="user" size={14} />;
    default:
      return <UiIcon name="help" size={14} />;
  }
}

export function TemplateGrid({ templates, onUse }: { templates: CanvasTemplate[]; onUse: (template: CanvasTemplate) => void }) {
  return (
    <CardGrid className="tg-grid" role="list">
      {templates.map((tpl) => (
        <Card
          key={tpl.id}
          variant="block"
          className="tg-card"
          role="button"
          tabIndex={0}
          onClick={() => onUse(tpl)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              onUse(tpl);
            }
          }}
          aria-label={`使用模板：${tpl.title}`}
        >
          <Inline className="tg-card-head" justify="between">
            <span className="tg-card-icon">{renderIcon(tpl.icon)}</span>
            <StatusChip tone="neutral">{tpl.badge}</StatusChip>
          </Inline>
          <div className="tg-card-body">
            <h3 className="tg-card-title">{tpl.title}</h3>
            <p className="tg-card-blurb">{tpl.blurb}</p>
            {tpl.case_images && tpl.case_images.length > 0 && (
              <CaseImagesStrip caseImages={tpl.case_images} previewNodes={tpl.preview_nodes} />
            )}
          </div>
          <div className="tg-card-foot">
            <span className="tg-card-action">
              使用模板
              <UiIcon name="arrowRight" size={14} />
            </span>
          </div>
        </Card>
      ))}
    </CardGrid>
  );
}

export function TemplateGallery({ open, templates, onUse, onClose, inline, onManageTemplates }: TemplateGalleryProps) {
  const titleId = useId();

  // The modal is a ds Dialog and closes itself on Esc; the inline panel has no dialog, so Esc is listened for here.
  useEffect(() => {
    if (!open || !inline) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [open, inline, onClose]);

  if (!open) return null;

  if (inline) {
    return (
      <div className="tg-inline">
        <section className="tg-inline-panel" aria-labelledby={titleId}>
          <Inline className="tg-inline-head" justify="between">
            <div>
              <h2 id={titleId} className="tg-inline-title">{TITLE}</h2>
              <p className="tg-inline-sub">{SUBTITLE}</p>
            </div>
            <div className="tg-inline-tools">
              {onManageTemplates && (
                <Button size="sm" onClick={onManageTemplates}>模板管理</Button>
              )}
              <IconButton variant="quiet" size="sm" icon="x" aria-label="关闭模板选择" title="关闭 (Esc)" onClick={onClose} />
            </div>
          </Inline>
          <TemplateGrid templates={templates} onUse={onUse} />
        </section>
      </div>
    );
  }

  return (
    <Dialog
      open
      size="wide"
      title={TITLE}
      description={SUBTITLE}
      closeOnOverlay
      onClose={onClose}
      footer={<>
        {onManageTemplates && (
          <Button className="tg-foot-manage" onClick={onManageTemplates}>模板管理</Button>
        )}
        <Button aria-label="关闭模板选择" title="关闭 (Esc)" onClick={onClose}>关闭</Button>
      </>}
    >
      <TemplateGrid templates={templates} onUse={onUse} />
    </Dialog>
  );
}

export default TemplateGallery;
