export function previewImageFile(blob: Blob, name: string): File {
  const extension = blob.type.split('/')[1]?.split(/[+;]/)[0]?.replace('jpeg', 'jpg') || 'png';
  const base = name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '').trim() || 'image';
  return new File([blob], /\.(png|jpe?g|webp|gif|avif|svg|bmp)$/i.test(base) ? base : `${base}.${extension}`, { type: blob.type });
}

export function copyPreviewDrag(transfer: DataTransfer, file: File, url: string): void {
  transfer.effectAllowed = 'copy';
  transfer.setData('text/uri-list', url);
  transfer.setData('text/plain', url);
  transfer.setData('DownloadURL', `${file.type}:${file.name}:${url}`);
  transfer.items.add(file);
}
