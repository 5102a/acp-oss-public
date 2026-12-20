import { useCallback, useEffect, useRef, useState } from 'react';
import { materialDownloadUrl, materialPosterUrl, formatApiError } from '../../runtime-api.ts';
import { materialLibraryApi } from '../../material-library-api.ts';
import type { PreviewItem } from '../../ImagePreview.tsx';

type Material = { material_id: string; kind: NonNullable<PreviewItem['kind']>; label: string };
type Preview = { items: PreviewItem[]; index: number; galleryStatus?: string };

function entry({ material_id, kind, label }: Material): PreviewItem {
  return {
    url: materialDownloadUrl(material_id), caption: label, kind,
    ...(kind === 'video' ? { poster: materialPosterUrl(material_id) } : {}),
  };
}

export function useMaterialGalleryPreview() {
  const [preview, setPreview] = useState<Preview | null>(null);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const close = useCallback(() => { request.current?.abort(); setPreview(null); }, []);
  const open = useCallback(async (material: Material, query: Parameters<typeof materialLibraryApi.materialGallery>[0]) => {
    request.current?.abort();
    const controller = new AbortController(), { signal } = controller;
    request.current = controller;
    const item = entry(material);
    setPreview({ items: [item], index: 0, galleryStatus: '正在读取同组素材…' });
    try {
      const gallery = await materialLibraryApi.materialGallery(query, { signal });
      if (signal.aborted) return;
      const index = gallery.items.findIndex(row => row.material_id === material.material_id);
      if (index < 0) {
        setPreview({ items: [item], index: 0, galleryStatus: '同组素材已变化，请刷新列表后重试。' });
        return;
      }
      const items = gallery.items.map(row => entry({ ...row, kind: row.kind as Material['kind'] }));
      setPreview({ items, index });
    } catch (cause) {
      if (!signal.aborted) setPreview({ items: [item], index: 0, galleryStatus: formatApiError(cause) });
    }
  }, []);
  return { preview, open, close };
}
