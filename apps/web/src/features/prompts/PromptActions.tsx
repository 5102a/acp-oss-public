import { useRef, useState, type ReactNode } from 'react';
import type { PromptAsset } from '@acp/contract/assets';
import { formatApiError } from '../../runtime-api.ts';
import { Inline, Alert, Button, Dialog, Field, Input, Menu, Textarea, useToast } from '../../design-system/index.ts';
import { adjustedPrompt, promptImageUrl, type PromptSource } from './prompt-reuse.ts';
export function PromptActions({ source, saveSource, isAsset = false, prompt, name, mediaType, disabled, onUse, onSaved, maxLength = 30000, showImageGeneration = true, children, details }: {
  children?: ReactNode; details?: ReactNode; source: PromptSource; isAsset?: boolean; saveSource?: { projectId: string; enhancementId: string }; prompt: string; name: string; mediaType: PromptAsset['media_type']; disabled?: boolean;
  onUse?: (prompt: string, media: PromptAsset['media_type']) => void; onSaved?: () => void; maxLength?: number; showImageGeneration?: boolean;
}) {
  const [dialog, setDialog] = useState<'save' | 'adjust' | 'details' | null>(null), [assetName, setAssetName] = useState(name.slice(0, 120)), [adjustment, setAdjustment] = useState('');
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [saved, setSaved] = useState(false), [savedAsset, setSavedAsset] = useState<string | null>(null);
  const generateAfterSave = useRef(false), flight = useRef(false), imageKey = useRef(crypto.randomUUID()), toast = useToast();
  const receipt = saveSource ?? ('projectId' in source ? source : null);
  const assetId = savedAsset ?? (isAsset && 'materialId' in source ? source.materialId : null);
  const createImage = async (materialId: string) => {
    const { sdk } = await import('../../api.ts');
    const work = await sdk.image.create({ name: name.slice(0, 160), idempotency_key: imageKey.current });
    location.assign(promptImageUrl(work.project_id, { materialId }));
  };
  const updated = adjustedPrompt(prompt, adjustment), tooLong = updated.length > maxLength;
  const run = async (work: () => Promise<void>) => {
    if (flight.current) return; flight.current = true; setBusy(true); setError('');
    try { await work(); } catch (cause) { setError(formatApiError(cause)); } finally { flight.current = false; setBusy(false); }
  };
  const longPrompt = prompt.length > 120;
  const items = [
      ...(details && !longPrompt ? [{ key: 'details', label: '完整提示词与来源', onSelect: () => setDialog('details') }] : []),
      ...(showImageGeneration && mediaType === 'image' && (assetId || receipt) ? [{ key: 'image', label: assetId ? '前往图片创作' : '保存资产并前往图片创作', disabled: disabled || busy, onSelect: () => { if (assetId) void run(() => createImage(assetId)); else { generateAfterSave.current = true; setError(''); setDialog('save'); } } }] : []),
      ...(receipt ? [{ key: 'save', label: saved ? '已保存提示词资产' : '保存提示词资产', disabled: disabled || busy || saved, onSelect: () => { generateAfterSave.current = false; setError(''); setDialog('save'); } }] : []),
      ...(onUse ? [{ key: 'adjust', label: '追加调整', disabled: disabled || busy, onSelect: () => { setError(''); setAdjustment(''); setDialog('adjust'); } }] : []),
      ...(saved ? [{ key: 'library', label: '查看提示词资产', onSelect: () => location.assign('/library?view=prompts') }] : []),
  ];
  return <div className="pg-prompt-actions">
    <Inline className="pg-actions">{children}{details && longPrompt && <Button variant="quiet" onClick={() => setDialog('details')}>查看详情</Button>}{items.length > 0 && <Menu label={busy ? '正在处理…' : '更多'} aria-label={name + '的更多操作'} items={items} />}</Inline>
    {dialog === 'details' && <Dialog open closeOnOverlay size="wide" title={name + ' · 提示词与来源'} onClose={() => setDialog(null)}>{details}</Dialog>}
    {error && <Alert tone="danger">{error}</Alert>}
    {(dialog === 'save' || dialog === 'adjust') && <Dialog open size="wide" title={dialog === 'save' ? '保存提示词资产' : '追加调整提示词'} onClose={() => { if (!busy) setDialog(null); }}
      description={dialog === 'save' ? '将增强后的文字、原始输入和来源记录永久保存到资产库，供其他创作引用。只有点击保存才会资产化；保存本身不调用模型。' : '追加要求将与原提示词一起作为新输入；原结果和已保存资产保留。'}
      footer={<><Button type="button" disabled={busy} onClick={() => setDialog(null)}>取消</Button><Button type="button" variant="primary" busy={busy} disabled={busy || (dialog === 'save' ? !assetName.trim() : !adjustment.trim() || tooLong)} onClick={() => {
        if (dialog === 'save' && receipt) void run(async () => { const { sdk } = await import('../../api.ts'); const asset = await sdk.system.savePromptAsset(receipt.projectId, receipt.enhancementId, { name: assetName.trim() }); setSaved(true); setSavedAsset(asset.material_id); setDialog(null); onSaved?.(); toast.ok('已保存到提示词资产。'); if (generateAfterSave.current) await createImage(asset.material_id); });
        else if (dialog === 'adjust' && !tooLong) { onUse?.(updated, mediaType); setDialog(null); }
      }}>{dialog === 'save' ? generateAfterSave.current ? '保存资产并前往图片创作' : '保存资产' : '作为新输入'}</Button></>}>
      {dialog === 'save' && <Field label="提示词资产名称"><Input value={assetName} maxLength={120} disabled={busy} onChange={event => setAssetName(event.target.value)} /></Field>}
      <Field label="原提示词"><Textarea readOnly rows={8} value={prompt} /></Field>
      {dialog === 'adjust' && <><Field label="追加调整" hint="例如：衣服改成酒红丝缎，保持人数、动作和画风。"><Textarea rows={4} maxLength={6000} value={adjustment} onChange={event => setAdjustment(event.target.value)} /></Field>
        {tooLong && <Alert tone="warn">合并后超过{maxLength}字，请缩短追加要求或先编辑原文。</Alert>}</>}
      {error && <Alert tone="danger">{error}</Alert>}
    </Dialog>}
  </div>;
}
