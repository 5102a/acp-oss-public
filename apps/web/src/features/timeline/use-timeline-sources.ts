import { useEffect, useState } from 'react';
import { materialDownloadUrl } from '../../api.ts';
import type { TimelineTrack, TimelineSources } from '@acp/contract/timeline-edit';

/** Read at most two media headers concurrently, without downloading or decoding the entire source. */
export function useTimelineSources(tracks: TimelineTrack[], ports: Record<string, string>) {
  const [sources, setSources] = useState<TimelineSources>({}), [error, setError] = useState('');
  const entries = tracks.flatMap(track => track.clips.map(clip => ({ id: clip.source_port ? ports[clip.source_port] : clip.material_id, kind: track.kind }))).filter(entry => entry.id && entry.kind !== 'subtitle');
  const key = JSON.stringify([...new Map(entries.map(entry => [entry.id, entry])).values()]);
  useEffect(() => {
    let disposed = false, offset = 0;
    const pending = JSON.parse(key) as Array<{ id: string; kind: 'video' | 'audio' }>, cleanups = new Set<() => void>();
    setError('');
    async function worker() {
      while (!disposed && offset < pending.length) {
        const { id, kind } = pending[offset++]!;
        await new Promise<void>(done => {
          const media = document.createElement(kind), url = materialDownloadUrl(id);
          let timer: ReturnType<typeof setTimeout>;
          const cleanup = () => { clearTimeout(timer); media.onloadedmetadata = null; media.onerror = null; media.removeAttribute('src'); media.load(); cleanups.delete(cleanup); done(); };
          cleanups.add(cleanup);
          media.preload = 'metadata';
          media.onloadedmetadata = () => {
            if (!disposed && Number.isFinite(media.duration) && media.duration > 0) {
              const video = media as HTMLVideoElement;
              setSources(current => ({ ...current, [id]: { id, url, label: id, duration: media.duration, ...(kind === 'video' ? { width: video.videoWidth, height: video.videoHeight } : {}) } }));
            } else if (!disposed) setError('素材时长无法读取，请检查源文件。');
            cleanup();
          };
          media.onerror = () => { if (!disposed) setError('素材加载失败，编辑已保留；请重新打开或检查源文件。'); cleanup(); };
          timer = setTimeout(() => { if (!disposed) setError('素材读取超时，编辑已保留；请重新打开重试。'); cleanup(); }, 20000);
          media.src = url;
        });
      }
    }
    void worker(); void worker();
    return () => { disposed = true; for (const cleanup of [...cleanups]) cleanup(); };
  }, [key]);
  return { sources, error };
}
