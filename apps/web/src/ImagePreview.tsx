import React, { useState } from 'react';
import { materialDownloadUrl, materialPosterUrl, formatApiError } from './runtime-api.ts';
import { detectMediaKind } from './materialThumb.ts';
import { Button, Loading } from './design-system/index.ts';
import { PlatformError } from '@acp/contract/errors';
import { LazySuspense } from './lazy-recovery.tsx';

/** `materialId` is optional: a Runtime media URL (/api/materials/<id>/download) carries it, so callers rarely need to pass it. */
export type PreviewItem = { url: string; kind?: "image" | "video" | "audio"; caption?: string; poster?: string; materialId?: string };
export interface ImagePreviewProps { items: PreviewItem[]; index?: number; galleryStatus?: string; onClose: () => void; onAssetSaved?: (id: string) => void }

const PreviewDialog = React.lazy(() => import('./ImagePreviewDialog.tsx'));

export function ImagePreview(props: ImagePreviewProps): JSX.Element {
  return <LazySuspense fallback={<Loading label="正在打开预览…" />}><PreviewDialog {...props} /></LazySuspense>;
}
export default ImagePreview;

export function previewKind(mime: string): PreviewItem["kind"] {
  const [kind, subtype] = mime.split("/");
  return subtype && (kind === "image" || kind === "video" || kind === "audio") ? kind : undefined;
}

/** Inspect MIME only when opened; neighbouring image files remain lazy. */
export async function materialImagePreviews(refs: Array<{ id: string; label?: string }>): Promise<PreviewItem[]> {
  const unique = refs.filter((ref, index) => refs.findIndex(other => other.id === ref.id) === index);
  const { sdk } = await import("./api.ts");
  const results = await Promise.allSettled(unique.map(async ref => {
    const material = await sdk.getMaterialV2(ref.id);
    return material.mime_type.startsWith('image/') ? { url: materialDownloadUrl(ref.id), kind: 'image' as const, caption: ref.label ?? ref.id } : null;
  }));
  return results.flatMap(result => result.status === 'fulfilled' && result.value ? [result.value] : []);
}

export function MaterialPreview({ id, label = id, gallery = [], galleryLoader }: { id: string; label?: string; gallery?: PreviewItem[]; galleryLoader?: () => Promise<PreviewItem[]> }): JSX.Element {
  const [item, setItem] = useState<PreviewItem | null>(null);
  const [resolvedGallery, setResolvedGallery] = useState<PreviewItem[] | null>(null);
  const [message, setMessage] = useState("");
  const [loading, setLoading] = useState(false);
  const url = materialDownloadUrl(id);
  const open = async () => {
    setLoading(true); setMessage("");
    try {
      const { sdk } = await import('./api.ts');
      let kind: PreviewItem['kind'];
      try { kind = previewKind((await sdk.getMaterialV2(id)).mime_type); }
      catch (failure) {
        if (!(failure instanceof PlatformError) || failure.httpStatus !== 404) throw failure;
        const legacyKind = detectMediaKind({ kind: (await sdk.getMaterial(id)).kind });
        kind = legacyKind === 'unknown' ? undefined : legacyKind;
      }
      if (kind) { setResolvedGallery((kind === 'image' || kind === 'video') && galleryLoader ? await galleryLoader() : null); setItem({ url, kind, caption: label, ...(kind === 'video' ? { poster: materialPosterUrl(id) } : {}) }); }
      else setMessage("此素材不支持预览，请下载查看。");
    } catch (error) { setMessage(`读取素材类型失败：${formatApiError(error)}。可尝试下载。`); }
    finally { setLoading(false); }
  };
  const peers = resolvedGallery ?? gallery, galleryIndex = peers.findIndex(value => value.url === url);
  return <span><Button size="sm" aria-label={label} disabled={loading} onClick={() => void open()}>{loading ? "读取中…" : "预览"}</Button>{" "}<a href={url} download>下载</a>{message && <span role="status"> {message}</span>}{item && <ImagePreview items={galleryIndex < 0 ? [item] : peers.map((value, index) => index === galleryIndex ? item : value)} index={Math.max(0, galleryIndex)} onClose={() => setItem(null)} />}</span>;
}
