import { useEffect, useState } from 'react';
import type { TimelineMediaPreview } from '@acp/contract';
import { sdk, materialPosterUrl } from '../../api.ts';
const previews = new Map<string, Promise<TimelineMediaPreview>>();
function load(id: string) { let request = previews.get(id); if (!request) { request = sdk.getTimelineMediaPreview(id).catch(error => { previews.delete(id); throw error; }); if (previews.size >= 64) previews.delete(previews.keys().next().value!); previews.set(id, request); } return request; }
export function TimelineClipVisual({ id, kind, sourceStart, sourceEnd }: { id?: string; kind: string; sourceStart: number; sourceEnd: number }) {
  const [preview, setPreview] = useState<TimelineMediaPreview | null>(null), [failed, setFailed] = useState(false);
  useEffect(() => { let active = true; setPreview(null); setFailed(false); if (id && kind !== 'subtitle') void load(id).then(value => { if (active) setPreview(value); }).catch(() => { if (active) setFailed(true); }); return () => { active = false; }; }, [id, kind]);
  if (!id || kind === 'subtitle') return null;
  if (kind === 'audio') return preview?.waveform_png_base64 ? <span className="edit-waveform" aria-label="真实音频波形" style={{ maskImage: 'url(data:image/png;base64,' + preview.waveform_png_base64 + ')', maskSize: (preview.duration_seconds / Math.max(.01, sourceEnd - sourceStart) * 100) + '% 100%', maskPosition: (sourceStart / Math.max(.01, preview.duration_seconds - (sourceEnd - sourceStart)) * 100) + '% center' }} /> : <span className="edit-visual-loading">{failed ? '波形读取失败' : '读取真实波形…'}</span>;
  const frames = preview?.frames.filter(frame => frame.seconds >= sourceStart && frame.seconds < sourceEnd);
  const shown = frames?.length ? frames : preview?.frames.slice(0, 1);
  return <span className="edit-filmstrip" aria-hidden="true">{shown?.length ? shown.map((frame, index) => <img key={index} src={'data:image/jpeg;base64,' + frame.jpeg_base64} alt="" />) : <img src={materialPosterUrl(id)} alt="" />}</span>;
}
