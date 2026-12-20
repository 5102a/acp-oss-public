import { VideoEditAction } from "./features/timeline/VideoEditAction.tsx";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { materialDownloadUrl, materialPosterUrl, materialIdFromUrl, formatApiError } from "./runtime-api.ts";
import { materialLibraryApi } from "./material-library-api.ts";
import { MediaInfoBadge } from "./MediaInfoBadge.tsx";
import { ImageRefineActions } from "./ImageRefineActions.tsx";
import { detectMediaKind } from "./materialThumb.ts";
import { AudioPlayer, VideoPlayer, Button, Dialog, Skeleton, Alert, useConfirm } from "./design-system/index.ts";
import { copyPreviewDrag, previewImageFile } from './preview-transfer.ts';
import type { ImagePreviewProps, PreviewItem } from './ImagePreview.tsx';

/**
 * True when an open dialog sits above the preview. Dialogs are portalled in the order they open, so the last one in the document is the topmost; the preview
 * itself (`.ds-media-preview`) being the last means nothing is above it. Parent dialogs the preview was opened from are below it and do not count.
 */
function dialogAbovePreview(): boolean {
  const open = document.querySelectorAll('[role="dialog"],[role="alertdialog"]'), top = open[open.length - 1];
  return top !== undefined && !top.classList.contains('ds-media-preview');
}

/** One in-page preview for all media, using the shared dialog focus/escape behavior. */
export function ImagePreview({ items: given = [], index = 0, galleryStatus, onClose, onAssetSaved }: ImagePreviewProps): JSX.Element | null {
  // Refinement results opened from the 精修 block join the gallery after the caller's own images.
  const [extras, setExtras] = useState<PreviewItem[]>([]);
  const items = useMemo(() => extras.length ? [...given, ...extras.filter(extra => !given.some(item => item.url === extra.url))] : given, [given, extras]);
  const [current, setCurrent] = useState(Math.max(0, Math.min(index, given.length - 1)));
  const [initial, setInitial] = useState({ index, length: given.length });
  // Apply a new gallery before committing any media from the previous index.
  if (initial.index !== index || initial.length !== given.length) {
    setInitial({ index, length: given.length });
    setCurrent(Math.max(0, Math.min(index, given.length - 1)));
  }
  const [view, setView] = useState({ zoom: 1, x: 0, y: 0 }), [loadedUrl, setLoadedUrl] = useState(''), [failedUrl, setFailedUrl] = useState('');
  // The decoded size of the shown image: a fallback for the media info line when the Runtime has no measurement.
  const [decoded, setDecoded] = useState<{ url: string; width: number; height: number } | null>(null);
  const [dragFile, setDragFile] = useState<{ url: string; file: File } | null>(null), [transferError, setTransferError] = useState('');
  const [savedAssets, setSavedAssets] = useState<Set<string>>(() => new Set()), [savingAsset, setSavingAsset] = useState(false), [assetError, setAssetError] = useState<{ id: string; message: string } | null>(null);
  const assetFlight = useRef(false), confirm = useConfirm();
  const { zoom } = view;
  const stage = useRef<HTMLDivElement | null>(null);
  const drag = useRef<{ x: number; y: number; left: number; top: number } | null>(null);
  const changeZoom = useCallback((next: number | ((value: number) => number)) => setView(current => {
    const value = Math.max(0.5, Math.min(4, typeof next === 'function' ? next(current.zoom) : next));
    const element = stage.current, image = element?.querySelector('img');
    const fit = image?.naturalWidth && element ? Math.min(element.clientWidth / image.naturalWidth, element.clientHeight / image.naturalHeight) : 1;
    const maxX = element ? Math.max(0, ((image?.naturalWidth ?? element.clientWidth) * fit * value - element.clientWidth) / 2) : 0;
    const maxY = element ? Math.max(0, ((image?.naturalHeight ?? element.clientHeight) * fit * value - element.clientHeight) / 2) : 0;
    return { zoom: value, x: value <= 1 ? 0 : Math.max(-maxX, Math.min(maxX, current.x * value / current.zoom)), y: value <= 1 ? 0 : Math.max(-maxY, Math.min(maxY, current.y * value / current.zoom)) };
  }), []);
  const pointerStart = useRef<[number, number] | null>(null);
  const move = useCallback((step: number) => setCurrent(value => (value + step + items.length) % items.length), [items.length]);
  const openResult = useCallback((outputMaterialId: string, caption: string) => {
    const url = materialDownloadUrl(outputMaterialId), at = items.findIndex(candidate => candidate.url === url);
    if (at >= 0) { setCurrent(at); return; }
    setExtras(list => [...list, { url, kind: 'image', caption, materialId: outputMaterialId }]);
    setCurrent(items.length);
  }, [items]);
  const item = items[current];
  const guessed = detectMediaKind(item?.url ?? "");
  const kind = item?.kind ?? (guessed === "video" || guessed === "audio" ? guessed : "image");
  const materialId = item?.materialId ?? materialIdFromUrl(item?.url ?? '');
  useEffect(() => {
    let active = true; setDragFile(null); setTransferError(''); setAssetError(null);
    if (kind === 'image' && item) void fetch(item.url).then(async response => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const blob = await response.blob();
      if (!blob.type.startsWith('image/')) throw new Error('文件不是图片');
      if (active) setDragFile({ url: item.url, file: previewImageFile(blob, item.caption ?? materialId ?? 'image') });
    }).catch(() => { if (active) setTransferError('原图拖拽暂不可用，请使用下载。'); });
    return () => { active = false; };
  }, [item?.url, kind]);
  const saveAsset = async () => {
    if (!materialId || assetFlight.current) return;
    const id = materialId; assetFlight.current = true;
    try {
      if (!await confirm({ title: '选入资产库', message: '将当前原文件及其来源长期保存在资产库，素材库和作品中的引用保留。', confirmLabel: '选入资产库' })) return;
      setSavingAsset(true); setAssetError(null);
      await materialLibraryApi.setMaterialAssets({ material_ids: [id], selected: true });
      setSavedAssets(current => new Set([...current, id])); onAssetSaved?.(id);
    } catch (cause) { setAssetError({ id, message: formatApiError(cause) }); }
    finally { assetFlight.current = false; setSavingAsset(false); }
  };
  useEffect(() => { if (kind !== 'image') setView({ zoom: 1, x: 0, y: 0 }); drag.current = null; }, [current, item?.url, kind]);
  useEffect(() => {
    if (kind !== 'image' || !item) return;
    let canceled = false;
    const image = new Image(); image.src = item.url;
    // Keep the previous decoded frame until the replacement can actually be painted.
    void image.decode().then(() => { if (!canceled) { setLoadedUrl(item.url); setFailedUrl(''); setView({ zoom: 1, x: 0, y: 0 }); setDecoded({ url: item.url, width: image.naturalWidth, height: image.naturalHeight }); } }, () => { if (!canceled) setFailedUrl(item.url); });
    for (const step of [-1, 1]) {
      const peer = items[(current + step + items.length) % items.length];
      if (peer && (peer.kind ?? detectMediaKind(peer.url)) === 'image') { const preload = new Image(); preload.src = peer.url; }
    }
    return () => { canceled = true; };
  }, [current, item?.url, kind, items]);
  const wheel = useCallback((event: WheelEvent) => {
    const element = stage.current;
    if (!element) return;
    event.preventDefault();
    const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? element.clientHeight : 1);
    changeZoom(value => value * Math.exp(-Math.max(-300, Math.min(300, delta)) / 600));
  }, [changeZoom]);
  const bindStage = useCallback((element: HTMLDivElement | null) => {
    stage.current?.removeEventListener('wheel', wheel);
    stage.current = element;
    element?.addEventListener('wheel', wheel, { passive: false });
  }, [wheel]);
  useEffect(() => {
    if (items.length < 2 || kind !== 'image') return;
    const navigate = (event: KeyboardEvent) => {
      if (event.altKey || event.ctrlKey || event.metaKey || (event.target instanceof Element && event.target.closest('.ds-media-preview') && event.target.closest('input,textarea,select,[contenteditable="true"],[role="slider"]'))) return;
      // A dialog opened above the preview (the 精修 confirmation) owns the keys: the image behind it must not change, which would also close it.
      if (dialogAbovePreview()) return;
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') { event.preventDefault(); event.stopImmediatePropagation(); move(event.key === 'ArrowLeft' ? -1 : 1); }
    };
    // Canvas thumbnails may not take focus; intercept before the canvas handles its shortcuts.
    window.addEventListener('keydown', navigate, true);
    return () => window.removeEventListener('keydown', navigate, true);
  }, [items.length, kind, move]);
  if (!item) return null;
  const failed = failedUrl === item.url, loading = kind === 'image' && loadedUrl !== item.url;
  const refineId = kind === 'image' ? item.materialId ?? materialIdFromUrl(item.url) : null;
  const exportDrag = (event: React.DragEvent) => {
    if (!dragFile || dragFile.url !== item.url) { event.preventDefault(); return; }
    pointerStart.current = null; drag.current = null;
    copyPreviewDrag(event.dataTransfer, dragFile.file, new URL(item.url, location.href).href);
  };
  const clickStage = (event: React.MouseEvent<HTMLDivElement>) => {
    if (!pointerStart.current || Math.hypot(event.clientX - pointerStart.current[0], event.clientY - pointerStart.current[1]) >= 6) return;
    const image = event.currentTarget.querySelector('img');
    if (kind === 'image' && image?.naturalWidth) {
      const box = image.getBoundingClientRect(), scale = Math.min(box.width / image.naturalWidth, box.height / image.naturalHeight);
      // A contain-fit image's DOM box includes its empty letterbox margins.
      if (Math.abs(event.clientX - box.left - box.width / 2) <= image.naturalWidth * scale / 2 && Math.abs(event.clientY - box.top - box.height / 2) <= image.naturalHeight * scale / 2) { return; }
    } else if ((event.target as Element).closest('.ds-media-player')) return;
    onClose();
  };
  return <Dialog open onClose={onClose} closeOnOverlay size="wide" title={item.caption ?? "媒体预览"} className={`ds-media-preview is-${kind}`} onClick={event => event.stopPropagation()} onDoubleClick={event => event.stopPropagation()} footer={<>
    {items.length > 1 && <><Button onClick={() => move(-1)} aria-label={kind === 'image' ? '上一张' : '上一项'}>{kind === 'image' ? '上一张' : '上一项'}</Button><span className="ds-hint" aria-live="polite">{current + 1} / {items.length}</span><Button onClick={() => move(1)} aria-label={kind === 'image' ? '下一张' : '下一项'}>{kind === 'image' ? '下一张' : '下一项'}</Button></>}
    {(kind === "image" || kind === 'video') && <><Button disabled={zoom <= 0.5} onClick={() => changeZoom(value => value - 0.25)}>缩小</Button><Button onClick={() => changeZoom(1)}>适应窗口</Button><Button disabled={zoom >= 4} onClick={() => changeZoom(value => value + 0.25)}>放大</Button><span aria-live="polite">{Math.round(zoom * 100)}%</span></>}
    <a className="ds-btn is-quiet" href={item.url} download>下载原文件</a>
    {kind === 'image' && <a className="ds-btn is-quiet" href={item.url} download draggable={dragFile?.url === item.url} onDragStart={exportDrag} title="拖到支持文件拖放的应用，复制原图">拖拽复制原图</a>}
    {materialId && <Button disabled={savingAsset || savedAssets.has(materialId)} busy={savingAsset} onClick={() => void saveAsset()}>{savedAssets.has(materialId) ? '已选入资产库' : '选入资产库'}</Button>}
    {galleryStatus && <span className="ds-hint" role="status">{galleryStatus}</span>}
    <Button onClick={onClose}>关闭预览</Button>
  </>}>
    {assetError?.id === materialId && <Alert tone="danger">{assetError.message}</Alert>}
    {transferError && <Alert tone="warn">{transferError}</Alert>}
    {failed && <p role="alert">媒体预览不可用，请检查素材是否仍可访问。</p>}
    {(kind === 'image' || kind === 'video') && <div ref={bindStage} className="ds-preview-pan" aria-busy={loading && !failed}
      style={{ cursor: zoom > 1 ? 'grab' : undefined, touchAction: zoom > 1 ? 'none' : 'auto' }}
      onPointerDown={event => {
        if (event.button !== 0) return;
        pointerStart.current = [event.clientX, event.clientY];
        if (zoom > 1 && !(event.target as Element).closest('button,input,video,[role="slider"]')) {
          drag.current = { x: event.clientX, y: event.clientY, left: view.x, top: view.y };
          event.currentTarget.setPointerCapture(event.pointerId);
        }
      }}
      onPointerMove={event => {
        const origin = drag.current;
        if (!origin) return;
        const element = event.currentTarget, image = element.querySelector('img');
        const fit = image?.naturalWidth ? Math.min(element.clientWidth / image.naturalWidth, element.clientHeight / image.naturalHeight) : 1;
        const maxX = Math.max(0, ((image?.naturalWidth ?? element.clientWidth) * fit * zoom - element.clientWidth) / 2);
        const maxY = Math.max(0, ((image?.naturalHeight ?? element.clientHeight) * fit * zoom - element.clientHeight) / 2);
        setView(value => ({ ...value, x: Math.max(-maxX, Math.min(maxX, origin.left + event.clientX - origin.x)), y: Math.max(-maxY, Math.min(maxY, origin.top + event.clientY - origin.y)) }));
      }}
      onPointerUp={() => { drag.current = null; }} onPointerCancel={() => { drag.current = null; pointerStart.current = null; }}
      onClick={clickStage}>
      {loading && !failed && !loadedUrl && <Skeleton variant="block" />}
      <div className="ds-preview-image-space" style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${zoom})` }}>
        {kind === 'image' ? loadedUrl && <img src={loadedUrl} alt={item.caption ?? "预览图片"} draggable={zoom <= 1 && loadedUrl === item.url && dragFile?.url === item.url} onDragStart={exportDrag} decoding="sync" /> : <VideoPlayer key={item.url} src={item.url} poster={item.poster} preload="metadata" aria-label={item.caption ?? "预览视频"} onError={() => setFailedUrl(item.url)} />}
      </div>
    </div>}
    {(kind === 'image' || kind === 'video') && <MediaInfoBadge className="ds-preview-info" materialId={item.materialId} url={item.url} kind={kind} browserSize={kind === 'image' && decoded?.url === item.url && decoded.width > 0 ? decoded : null} />}
    {kind === "video" && (item.materialId ?? materialIdFromUrl(item.url)) && <VideoEditAction key={item.url} materialId={(item.materialId ?? materialIdFromUrl(item.url))!} label={item.caption} />}
    {refineId && <ImageRefineActions key={refineId} materialId={refineId} variant="compact" collapsed label={item.caption} onOpenResult={openResult} />}
    {kind === 'image' && <p className="ds-hint">滚轮居中缩放，放大后拖拽查看；适应窗口时可直接拖出原图，也可拖动“拖拽复制原图”。{items.length > 1 && '使用上／下一张按钮或键盘 ← → 切换。'}{loading && !failed && ' 正在载入下一张…'}</p>}
    {kind === "audio" && <AudioPlayer key={item.url} src={item.url} aria-label={item.caption ?? "预览音频"} onError={() => setFailedUrl(item.url)} />}
  </Dialog>;
}
export default ImagePreview;
