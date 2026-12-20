import { memo, useEffect, useState } from 'react';
import type { MaterialLibraryItem, PromptAsset } from '@acp/contract/assets';
import { formatApiError } from '../../runtime-api.ts';
import { materialLibraryApi } from '../../material-library-api.ts';
import { Toolbar, CardGrid, Alert, Button, CopyText, EmptyState, Field, Input, Loading, Pagination, Section, Select, Textarea, useListPage, useListPreferences } from '../../design-system/index.ts';
import { PromptActions } from './PromptActions.tsx';
import { PromptBatchSave } from './PromptBatchSave.tsx';
import { promptAssetOf } from './prompt-reuse.ts';
import './prompt-generator.css';
import { PromptAssetCard } from './PromptAssetCard.tsx';
const labels = { image: '图片', video: '视频', music: '音乐' };
export const PromptAssetLibrary = memo(function PromptAssetLibrary({ mediaType, onApply, onRefine, onSaved, history = false, revision = 0 }: {
  history?: boolean; revision?: number; mediaType?: PromptAsset['media_type']; onApply?: (prompt: string, media: PromptAsset['media_type']) => void; onRefine?: (prompt: string, media: PromptAsset['media_type']) => void; onSaved?: (ids: string[]) => void;
}) {
  const [items, setItems] = useState<Array<{ item: MaterialLibraryItem; asset: PromptAsset }>>([]), [search, setSearch] = useState(''), [filter, setFilter] = useState('all');
  const [total, setTotal] = useState(0), [refresh, setRefresh] = useState(0), [loading, setLoading] = useState(true), [error, setError] = useState('');
  const { pageSize } = useListPreferences();
  const [page, setPage] = useListPage(JSON.stringify([search, filter, mediaType, history, pageSize]));
  useEffect(() => {
    let active = true; setLoading(true); setError('');
    void materialLibraryApi.listMaterialLibrary({ collection: history ? 'materials' : 'assets', ...(history ? { prompt_generator_only: 'true' as const } : {}), prompt_media_type: mediaType ?? filter as 'all' | PromptAsset['media_type'], search, offset: (page - 1) * pageSize, limit: pageSize })
      .then(result => { if (active) { setItems(result.items.map(item => ({ item, asset: promptAssetOf(item) }))); setTotal(result.total); setPage(value => Math.min(value, Math.max(1, Math.ceil(result.total / pageSize)))); } })
      .catch(cause => { if (active) setError(formatApiError(cause)); }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [search, filter, mediaType, page, pageSize, refresh, history, revision]);
  return <Section className="pg-asset-library" title={history ? '历史提示词' : '提示词资产'} actions={<details className="pg-library-help"><summary>保存与复用说明</summary><p>{history ? '生成成功后作为文本素材保留 7 天，转为资产后长期保留。' : '提示词资产可跨作品长期复用。'}只应用文字，参考图、画幅和模型按当前创作入口核对。</p></details>}>
    <Toolbar className="pg-library-filters"><Field label={history ? '搜索历史提示词' : '搜索提示词资产'}><Input value={search} onChange={event => setSearch(event.target.value)} /></Field>
      {!mediaType && <Field label="提示词类型"><Select value={filter} onValueChange={setFilter}><option value="all">全部类型</option>{Object.entries(labels).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</Select></Field>}
      <Button type="button" onClick={() => setRefresh(value => value + 1)}>{history ? '刷新历史提示词' : '刷新提示词资产'}</Button></Toolbar>
    {history && <PromptBatchSave materialIds={items.filter(({ item }) => !item.asset).map(({ item }) => item.material_id)} label="保存本页未保存提示词为资产" disabled={loading || Boolean(error)} onSaved={ids => {
      setItems(current => current.map(row => ids.includes(row.item.material_id) ? { ...row, item: { ...row.item, asset: true } } : row));
      setRefresh(value => value + 1); onSaved?.(ids);
    }} />}
    {error && <Alert tone="danger">{error}；已有资产保留。</Alert>}{loading && <Loading label="正在读取提示词资产…" />}
    {!loading && !error && !total && <EmptyState title={history ? '暂无匹配的历史提示词' : '暂无匹配的提示词资产'} hint={history ? '成功生成的提示词会自动出现在这里，刷新页面也会保留。' : '提示词素材不会自动成为资产。请在提示词生成器的历史记录或素材库中选择“保存提示词资产／选入资产库”，再回来刷新。'} />}
    {!loading && !error && <CardGrid className="pg-results pg-asset-grid">{items.map(({ item, asset }) => <PromptAssetCard key={item.material_id} asset={asset} retention={item.asset ? "已转为资产 · 长期保留" : item.expires_at ? new Date(item.expires_at).toLocaleString("zh-CN") + " 到期清理" : "已保存 · 长期保留"} actions={<PromptActions isAsset={item.asset} source={{ materialId: item.material_id }} saveSource={history && !item.asset ? { projectId: asset.source_project_id, enhancementId: asset.enhancement_id } : undefined} onSaved={() => { setRefresh(value => value + 1); onSaved?.([item.material_id]); }} prompt={asset.prompt} name={asset.name} mediaType={asset.media_type} onUse={onRefine} maxLength={mediaType === 'image' ? 12000 : 30000} details={<><Field label={asset.name + ' · 内容'}><Textarea readOnly rows={12} value={asset.prompt} /></Field><p>{asset.original_prompt}</p><p>增强记录：{asset.enhancement_id}</p></>}>
        <CopyText text={asset.prompt}>复制</CopyText>{onApply && <Button type="button" onClick={() => onApply(asset.prompt, asset.media_type)}>应用</Button>}
      </PromptActions>} />)}</CardGrid>}
    <Pagination page={page} pages={Math.max(1, Math.ceil(total / pageSize))} setPage={setPage} label="提示词资产分页" />
  </Section>;
});
