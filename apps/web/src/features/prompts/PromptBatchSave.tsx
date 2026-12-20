import { useRef, useState } from 'react';
import { formatApiError } from '../../runtime-api.ts';
import { materialLibraryApi } from '../../material-library-api.ts';
import { Alert, Button, useConfirm, useToast } from '../../design-system/index.ts';

export function PromptBatchSave({ materialIds, label, disabled, onSaved }: {
  materialIds: string[]; label: string; disabled?: boolean; onSaved: (ids: string[]) => void;
}) {
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const flight = useRef(false), confirm = useConfirm(), toast = useToast();
  const save = async () => {
    if (flight.current || !materialIds.length) return;
    const ids = [...new Set(materialIds)]; flight.current = true;
    try {
      if (!await confirm({ title: `保存 ${ids.length} 条提示词资产`, message: '保留每条提示词的现有名称、完整文字和来源，长期保存在资产库；保存不调用模型，也不生成图片。', confirmLabel: '全部保存为资产' })) return;
      setBusy(true); setError('');
      await materialLibraryApi.setMaterialAssets({ material_ids: ids, selected: true });
      onSaved(ids); toast.ok(`已保存 ${ids.length} 条提示词资产。`);
    } catch (cause) { setError(formatApiError(cause)); }
    finally { flight.current = false; setBusy(false); }
  };
  return <div className="pg-batch-save"><Button type="button" size="sm" disabled={disabled || busy || !materialIds.length} busy={busy} onClick={() => void save()}>{label}（{materialIds.length}）</Button>
    {error && <Alert tone="danger">{error}；请核对后重试，重复保存不会新增副本。</Alert>}</div>;
}
