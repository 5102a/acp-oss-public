import { useCallback, useEffect, useRef, useState } from 'react';
import type { VoiceAudition, VoiceAuditionView } from '@acp/contract/assets';
import { sdk, formatApiError, materialDownloadUrl } from '../../api.ts';
import { Inline, Button, useConfirm } from '../../design-system/index.ts';
import { AudioPlayer } from '../../design-system/MediaPlayer.tsx';

const STATE_LABEL: Record<VoiceAudition['state'], string> = { submitted: '已提交，排队中', running: '生成中', succeeded: '已生成', failed: '失败', unknown: '结果未知' };
const active = (item: VoiceAudition) => item.state === 'submitted' || item.state === 'running';

/** The cost line a confirmation shows: the median of past runs, or that it is billed by run time (no invented number). */
export function auditionCostText(view: Pick<VoiceAuditionView, 'estimate_coins' | 'estimate_samples' | 'model_label'>): string {
  return view.estimate_coins !== null
    ? `${view.model_label}，按以往 ${view.estimate_samples} 次的中位数约 ${view.estimate_coins} 币（按实际运行时长计费）`
    : `${view.model_label}，按实际运行时长计费（还没有以往记录可以估算）`;
}

/** 音色试听: the latest clip of this person's designed voice, earlier ones folded, and one more on request (paid, confirmed first). */
export function VoiceAuditionPanel({ assetId }: { assetId: string }) {
  const [view, setView] = useState<VoiceAuditionView | null>(null), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const ask = useConfirm(), sequence = useRef(0);
  const load = useCallback(async () => {
    const mine = ++sequence.current;
    try { const next = await sdk.assets.listVoiceAuditions(assetId); if (mine === sequence.current) { setView(next); setError(''); } }
    catch (cause) { if (mine === sequence.current) setError(formatApiError(cause)); }
  }, [assetId]);
  const working = Boolean(view?.auditions.some(active));
  useEffect(() => {
    void load();
    const timer = setInterval(() => { if (!document.hidden) void load(); }, working ? 3000 : 20000);
    return () => { clearInterval(timer); sequence.current++; };
  }, [load, working]);
  const start = async () => {
    if (!view || busy) return;
    if (!await ask({ title: '生成声音试听', message: `按这个人物的声音设定朗读一句试听句：${auditionCostText(view)}。每次换新的随机种子，听起来可能略有不同。`, confirmLabel: '生成试听' })) return;
    setBusy(true); setError('');
    try { await sdk.assets.startVoiceAudition(assetId, { idempotency_key: `web:${assetId}:${crypto.randomUUID()}` }); }
    catch (cause) { setError(formatApiError(cause)); }
    finally { setBusy(false); void load(); }
  };
  if (!view) return error ? <p className="ds-error" role="alert">{error}</p> : null;
  const latest = view.auditions[0], ready = view.auditions.find(item => item.state === 'succeeded');
  return <section className="sg-voice-audition" aria-label="声音试听">
    <Inline justify="end" className="sg-actions"><strong>声音试听</strong>
      <Button size="sm" busy={busy} disabled={!view.available || working || busy} onClick={() => void start()}>{view.auditions.length ? '再生成一段试听' : '生成试听'}</Button></Inline>
    {!view.available && view.reason && <p className="ds-hint">{view.reason}</p>}
    {ready?.audio_material_id && <AudioPlayer src={materialDownloadUrl(ready.audio_material_id)} aria-label="声音试听播放" />}
    {latest && latest !== ready && <p className={latest.state === 'failed' || latest.state === 'unknown' ? 'ds-error' : 'ds-hint'} role={latest.state === 'failed' || latest.state === 'unknown' ? 'alert' : undefined}>
      最新一段：{STATE_LABEL[latest.state]}{latest.error ? `：${latest.error}` : ''}</p>}
    {ready && <p className="ds-hint">朗读：{ready.script}</p>}
    {!view.auditions.length && view.available && <p className="ds-hint">还没有试听。{auditionCostText(view)}。</p>}
    {error && <p className="ds-error" role="alert">{error}</p>}
  </section>;
}
