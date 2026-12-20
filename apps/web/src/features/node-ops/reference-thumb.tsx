import { useEffect, useState } from "react";
import { UiIcon } from "../../UiIcon.tsx";
import { materialThumbUrl, type UnifiedMaterialItem } from "../../api.ts";
import { resolveMaterialThumb } from "../../materialThumb.ts";

export type MaterialCategory = "image" | "video" | "audio" | "text" | "other";

/** The same category the asset pickers group by: text by kind, MIME or file name, otherwise image/video/audio, else other. */
export function materialCategory(item: UnifiedMaterialItem): MaterialCategory {
  const kind = String(item.kind ?? "").replace(/^material\./, "");
  const mime = String(item.raw?.mime_type ?? item.raw?.mime ?? "");
  if (kind === "text" || kind === "scalar.text" || mime.startsWith("text/") || /\.(txt|md|json)$/i.test(item.filename ?? item.label)) return "text";
  return kind === "image" || kind === "video" || kind === "audio" ? kind : "other";
}

/** First-frame thumbnail of a material: videos resolve their first frame, images use the thumbnail route. */
function useMaterialThumbnail(materialId: string | undefined, kind: string, mime: string): string | undefined {
  const cleanId = materialId?.trim();
  const initial = kind === "image" && cleanId ? (/^(?:https?:|data:|blob:|\/)/.test(cleanId) ? cleanId : mime ? materialThumbUrl(cleanId, mime) : undefined) : undefined;
  const source = JSON.stringify([cleanId, kind, initial]);
  const [resolved, setResolved] = useState({ source, thumbnail: initial });
  useEffect(() => {
    let active = true;
    const set = (thumbnail: string | undefined) => setResolved({ source, thumbnail });
    set(initial);
    if (cleanId && (kind === "video" || kind === "image") && !/^(?:https?:|data:|blob:|\/)/.test(cleanId)) {
      void resolveMaterialThumb({ material_id: cleanId, kind, mime_type: mime }).then((url) => { if (active) set(url || initial); }).catch(() => { if (active) set(initial); });
    }
    return () => { active = false; };
  }, [cleanId, kind, mime, initial, source]);
  return resolved.source === source ? resolved.thumbnail : initial;
}

export function ReferenceThumb({ material }: { material: UnifiedMaterialItem }): JSX.Element {
  const kind = materialCategory(material);
  const thumbnail = useMaterialThumbnail(material.material_id, kind, String(material.raw?.mime_type ?? material.raw?.mime ?? ""));
  const [broken, setBroken] = useState<string | undefined>();
  return thumbnail && broken !== thumbnail ? <img src={thumbnail} alt="" onError={() => setBroken(thumbnail)} />
    : <UiIcon name={kind === "video" ? "video" : kind === "audio" ? "audio" : kind === "text" ? "fileText" : kind === "image" ? "image" : "folderOpen"} size={17} />;
}
