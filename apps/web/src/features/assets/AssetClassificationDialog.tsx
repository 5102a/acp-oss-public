import { useState } from 'react';
import { ASSET_CATEGORY_LABELS, type AssetCategory } from '@acp/contract/assets/material-library';
import { formatApiError } from '../../runtime-api.ts';
import { materialLibraryApi } from '../../material-library-api.ts';
import { Alert, Button, Dialog, Field, Select } from '../../design-system/index.ts';

export function AssetClassificationDialog({ ids, initialCategory = 'general', onClose, onDone }: {
  ids: string[]; initialCategory?: AssetCategory; onClose: () => void; onDone: (category: AssetCategory) => void;
}) {
  const [category, setCategory] = useState<AssetCategory>(initialCategory), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const save = async () => {
    if (busy) return; setBusy(true); setError('');
    try { await materialLibraryApi.setMaterialAssets({ material_ids: ids, selected: true, category }); onDone(category); }
    catch (cause) { setError(formatApiError(cause)); } finally { setBusy(false); }
  };
  return <Dialog open title="选入资产库" description={`为这 ${ids.length} 项素材选择资产分类，原文件及生成来源保留。`} onClose={() => { if (!busy) onClose(); }} footer={<><Button disabled={busy} onClick={onClose}>取消</Button><Button variant="primary" busy={busy} onClick={() => void save()}>确认分类并选入</Button></>}>
    <Field label="资产分类"><Select value={category} disabled={busy} onValueChange={value => setCategory(value as AssetCategory)}>{Object.entries(ASSET_CATEGORY_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</Select></Field>
    {error && <Alert tone="danger">{error}</Alert>}
  </Dialog>;
}
