import React, { useEffect, useState } from "react";
import { ImagePreview, type PreviewItem } from "./ImagePreview.tsx";
import { resolveMaterialThumb, type MaterialThumbSource } from "./materialThumb.ts";
import { listUnifiedMaterials, type UnifiedMaterialItem } from "./api.ts";

export interface CaseImagesStripProps {
  caseImages?: MaterialThumbSource[];
  previewNodes?: string[];
  projectId?: string;
  className?: string;
}

interface ResolvedThumbItem {
  thumbUrl: string;
  previewItem: PreviewItem;
}

export const CaseImagesStrip: React.FC<CaseImagesStripProps> = ({
  caseImages,
  previewNodes,
  projectId,
  className = "",
}) => {
  const [resolvedItems, setResolvedItems] = useState<ResolvedThumbItem[]>([]);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewIndex, setPreviewIndex] = useState(0);

  useEffect(() => {
    let canceled = false;

    async function loadCases() {
      // 1. Static case_images chain
      if (Array.isArray(caseImages) && caseImages.length > 0) {
        const items: ResolvedThumbItem[] = [];
        for (const src of caseImages) {
          if (!src) continue;
          let url: string | undefined;
          let caption: string | undefined;
          let kind: "image" | "video" | "audio" = "image";

          if (typeof src === "string") {
            url = src.startsWith("mat_") || src.startsWith("asset_")
              ? await resolveMaterialThumb(src)
              : src;
            caption = "案例预览";
          } else {
            caption = (src.title || src.label || src.caption || "案例预览") as string;
            url = (src.url || src.thumb_url) as string | undefined;
            if (!url && src.material_id) {
              url = await resolveMaterialThumb(src.material_id);
            }
            if (src.kind === "video" || src.mime_type?.includes("video")) kind = "video";
            else if (src.kind === "audio" || src.mime_type?.includes("audio")) kind = "audio";
          }

          if (url) {
            items.push({
              thumbUrl: url,
              previewItem: { url, kind, caption },
            });
          }
        }

        if (!canceled && items.length > 0) {
          setResolvedItems(items);
          return;
        }
      }

      // 2. Fallback chain: preview_nodes
      if (Array.isArray(previewNodes) && previewNodes.length > 0 && projectId) {
        try {
          const materials = await listUnifiedMaterials(projectId);
          const matched = materials.filter((m: UnifiedMaterialItem) => {
            const raw = m.raw || {};
            const producedBy = raw.produced_by || raw.node_id || raw.metadata?.produced_by_node_id;
            return previewNodes.includes(String(producedBy)) && m.kind === "image";
          });

          const items: ResolvedThumbItem[] = [];
          for (const m of matched) {
            const url = await resolveMaterialThumb(m.material_id);
            if (url) {
              items.push({
                thumbUrl: url,
                previewItem: {
                  url,
                  kind: "image",
                  caption: m.label || "生成案例",
                },
              });
            }
          }

          if (!canceled && items.length > 0) {
            setResolvedItems(items);
            return;
          }
        } catch {
          // Fallback failed gracefully
        }
      }

      // 3. Graceful empty
      if (!canceled) {
        setResolvedItems([]);
      }
    }

    void loadCases();
    return () => {
      canceled = true;
    };
  }, [caseImages, previewNodes, projectId]);

  if (resolvedItems.length === 0) {
    return null;
  }

  // At most 3 thumbnails displayed in the strip
  const displayItems = resolvedItems.slice(0, 3);
  const allPreviewItems = resolvedItems.map((it) => it.previewItem);

  return (
    <>
      <div
        className={`capsule-case-strip ${className}`}
        onClick={(e) => {
          e.stopPropagation();
        }}
      >
        <span className="capsule-case-strip-label">生成案例</span>
        <div className="capsule-case-strip-thumbs">
          {displayItems.map((item, idx) => (
            <div
              key={`${item.thumbUrl}-${idx}`}
              className="capsule-case-thumb-wrap"
              onClick={(e) => {
                e.stopPropagation();
                setPreviewIndex(idx);
                setPreviewOpen(true);
              }}
              title={item.previewItem.caption || "点击查看案例原图"}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.stopPropagation();
                  setPreviewIndex(idx);
                  setPreviewOpen(true);
                }
              }}
            >
              <img
                src={item.thumbUrl}
                alt={item.previewItem.caption || `案例 ${idx + 1}`}
                className="capsule-case-thumb-img"
                loading="lazy"
              />
            </div>
          ))}
        </div>
      </div>

      {previewOpen && (
        <ImagePreview
          items={allPreviewItems}
          index={previewIndex}
          onClose={() => setPreviewOpen(false)}
        />
      )}
    </>
  );
};
export default CaseImagesStrip;
