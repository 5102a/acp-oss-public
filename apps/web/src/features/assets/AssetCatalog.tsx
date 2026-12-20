import { lazy, memo, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ASSET_CATEGORY_LABELS, AssetCategory, type AssetCatalogItem, type MaterialLibraryItem } from '@acp/contract/assets/material-library';
import { materialDownloadUrl, materialPosterUrl, formatApiError } from '../../runtime-api.ts';
import { materialLibraryApi } from '../../material-library-api.ts';
import { ImagePreview } from '../../ImagePreview.tsx';
import { useMaterialGalleryPreview } from './use-material-gallery-preview.ts';
import { MediaInfoBadge } from '../../MediaInfoBadge.tsx';
import { UiIcon } from '../../UiIcon.tsx';
import { Stack, ContentCard, Toolbar, CardGrid, Inline, Alert, Button, Checkbox, EmptyState, Loading, MediaFrame, Menu, Page, PageHeader, Pagination, StatusChip, Tabs, useConfirm, useListPreferences, useListPage } from '../../design-system/index.ts';
import { LazySuspense } from '../../lazy-recovery.tsx';
import { AssetClassificationDialog } from './AssetClassificationDialog.tsx';
import type { AssetFilterKey } from './AssetsLibrary.tsx';
import { PromptMaterialPreview } from './TextMaterialPreview.tsx';
import './assets-library.css';
import { promptAssetOf } from '../prompts/prompt-reuse.ts';
const AssetGenerationDialog = lazy(() => import('./AssetGenerationDialog.tsx').then(module => ({ default: module.AssetGenerationDialog })));
const StyleLibrary = lazy(() => import('./StyleLibrary.tsx').then(module => ({ default: module.StyleLibrary })));
const PromptAssetLibrary = lazy(() => import('../prompts/PromptAssetLibrary.tsx').then(module => ({ default: module.PromptAssetLibrary })));

type CatalogProps = {
  search: string; assetFilter: AssetFilterKey; setAssetFilter: (value: AssetFilterKey) => void; initialCategory?: string; revision: number;
  onEditProfile: (item: AssetCatalogItem) => void; onPlaceProfile?: (id: string) => void;
};

/** The asset library has two views: the assets themselves, and the 风格库 (风格预设 management, docs/plans/style-preset-library-20261108.md 7.4). */
export function AssetCatalog(props: CatalogProps) {
  const [view, setView] = useState<'assets' | 'style' | 'prompts'>(() => { const value = new URLSearchParams(location.search).get('view'); return value === 'style' || value === 'prompts' ? value : 'assets'; });
  const viewTabs = <Tabs aria-label="资产库视图" className="assets-filters" value={view} onChange={value => { setView(value as typeof view); history.replaceState(history.state, '', '/library?view=' + value); }} items={[{ value: 'assets', label: '资产' }, { value: 'style', label: '风格库' }, { value: 'prompts', label: '提示词' }]} />;
  if (view === 'prompts') return <Page className="assets-library"><Stack><PageHeader title="资产库" />{viewTabs}<LazySuspense fallback={<Loading block label="正在读取提示词资产…" />}><PromptAssetLibrary /></LazySuspense></Stack></Page>;
  return view === 'style' ? <LazySuspense fallback={<Page className="assets-library"><Stack><PageHeader title="资产库" />{viewTabs}<Loading block label="正在读取风格库…" /></Stack></Page>}><StyleLibrary viewTabs={viewTabs} /></LazySuspense> : <AssetCatalogBody {...props} viewTabs={viewTabs} />;
}

function AssetCatalogBody({ search, assetFilter, setAssetFilter, initialCategory, revision, onEditProfile, onPlaceProfile, viewTabs }: CatalogProps & { viewTabs: ReactNode }) {
  const [category, setCategory] = useState(AssetCategory.safeParse(initialCategory).success ? initialCategory! : 'all');
  const [deleted, setDeleted] = useState(false), [items, setItems] = useState<AssetCatalogItem[]>([]), [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true), [busy, setBusy] = useState(false), [error, setError] = useState(''), [refresh, setRefresh] = useState(0);
  const [selected, setSelected] = useState<Map<string, AssetCatalogItem>>(() => new Map()), confirm = useConfirm();
  const [classify, setClassify] = useState<{ids: string[]; category: AssetCategory} | null>(null);
  const { preview, open: openGallery, close: closeGallery } = useMaterialGalleryPreview();
  const [generation, setGeneration] = useState<{ id?: string; category: AssetCategory } | null>(() => { const id = new URLSearchParams(location.search).get('asset'); return id ? { id, category: AssetCategory.safeParse(initialCategory).success ? initialCategory as AssetCategory : 'general' } : null; });
  const [textPreview,setTextPreview]=useState<MaterialLibraryItem|null>(null);
  const upload = useRef<HTMLInputElement>(null);
  const { pageSize } = useListPreferences();
  const [page, setPage] = useListPage(JSON.stringify([category, assetFilter, search, deleted, pageSize]));
  useEffect(() => { history.replaceState(history.state, '', category === 'all' ? '/library' : `/library?category=${category}`); }, [category]);
  useEffect(() => { setSelected(new Map()); }, [category, assetFilter, search, deleted, pageSize]);
  useEffect(() => {
    const controller = new AbortController(), { signal } = controller; setLoading(true); setError('');
    void materialLibraryApi.listAssetCatalog({ search, deleted: String(deleted) as 'true' | 'false', offset: (page - 1) * pageSize, limit: pageSize,
      ...(category === 'all' ? {} : { category: category as AssetCategory }), ...(assetFilter === 'all' ? {} : { kind: assetFilter as 'image' | 'video' | 'audio' | 'text' | 'other' }),
    }, { signal }).then(result => { if (!signal.aborted) { setItems(result.items); setTotal(result.total); setPage(value => Math.min(value, Math.max(1, Math.ceil(result.total / pageSize)))); } })
      .catch(cause => { if (!signal.aborted) setError(formatApiError(cause)); }).finally(() => { if (!signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [category, assetFilter, search, deleted, page, pageSize, refresh, revision]);
  const changed = useCallback(() => { setClassify(null); setSelected(new Map()); setRefresh(value => value + 1); }, []);
  const mutate = useCallback(async (work: () => Promise<unknown>) => {
    if (busy) return; setBusy(true); setError('');
    try { await work(); changed(); } catch (cause) { setError(formatApiError(cause)); } finally { setBusy(false); }
  }, [busy, changed]);
  const trash = useCallback(async (entries: AssetCatalogItem[]) => {
    if (busy || !await confirm({ title: `${deleted ? '恢复' : '删除'} ${entries.length} 项资源`, message: deleted ? '恢复所选资源及原分类。' : '所选资源将移入回收站，可随时恢复。素材会从素材库和资产库隐藏；档案的候选原图、已有作品及原文件保留。', confirmLabel: deleted ? '确认恢复' : '确认删除', tone: deleted ? 'default' : 'danger' })) return;
    const materials = entries.filter(item => item.entry_type === 'material').map(item => item.material_id!);
    const profiles = entries.filter(item => item.entry_type !== 'material').map(item => item.asset_id);
    await mutate(() => materialLibraryApi.setLibraryDeleted({ ...(materials.length ? { material_ids: materials } : {}), ...(profiles.length ? { asset_ids: profiles } : {}), deleted: !deleted }));
  }, [busy, confirm, deleted, mutate]);
  const importFiles = async (files: FileList | null) => {
    if (!files?.length || busy) return; setBusy(true); setError('');
    const ids: string[] = [];
    try {
      const { registerLocalMaterialFile } = await import('../../api.ts');
      for (const file of files) ids.push((await registerLocalMaterialFile(file)).material_id);
    }
    catch (cause) { setError(`已上传的文件保留在素材库。${formatApiError(cause)}`); }
    finally { setBusy(false); if (upload.current) upload.current.value = ''; if (ids.length) setClassify({ ids, category: category === 'all' ? 'general' : category as AssetCategory }); }
  };
  const pick = useCallback((item: AssetCatalogItem, checked: boolean) => setSelected(current => { const next = new Map(current); if (checked) next.set(item.asset_id, item); else next.delete(item.asset_id); return next; }), []);
  const open = useCallback(async (item: AssetCatalogItem) => {
    if (item.entry_type === 'generation') setGeneration({ id: item.asset_id, category: item.category });
    else if (item.entry_type === 'profile') onEditProfile(item);
    else if (item.kind === 'text' && item.material_id && !busy) {
      setBusy(true); setError('');
      try { const result=await materialLibraryApi.listMaterialLibrary({collection:'assets',material_ids:[item.material_id]});
        if (!result.items[0]) throw Error('素材已删除或不可用，请刷新。');
        promptAssetOf(result.items[0]);setTextPreview(result.items[0]);
      } catch(cause){setError(formatApiError(cause));}finally{setBusy(false);}
    }
    else if ((item.kind === 'image' || item.kind === 'video' || item.kind === 'audio') && item.material_id && !busy) {
      setError('');
      await openGallery({ material_id: item.material_id, kind: item.kind, label: item.label }, {
        collection: 'assets', search,
        ...(category === 'all' ? {} : { category: category as AssetCategory }),
        ...(assetFilter === 'all' ? {} : { kind: assetFilter as 'image' | 'video' | 'audio' | 'text' | 'other' }),
      });
    }
  }, [busy, onEditProfile, openGallery, search, category, assetFilter]);
  return <Page className="assets-library is-curated"><Stack>
    <PageHeader title="资产库" actions={<>
      <Button disabled={busy} icon="upload" onClick={() => upload.current?.click()}>添加素材</Button>
      <Menu label="新建资产档案" icon="plus" items={AssetCategory.options.map(value => ({ key: value, label: `${ASSET_CATEGORY_LABELS[value]}档案`, onSelect: () => setGeneration({ category: value }) }))} />
      <Button icon="trash" aria-pressed={deleted} disabled={busy} onClick={() => setDeleted(value => !value)}>{deleted ? '返回资产' : '回收站'}</Button>
    </>}><p className="ds-hint">长期复用的素材与档案统一管理。人物、动物、物品、场景和通用资产统一分类；生成过程与未选候选保留在素材库。</p></PageHeader>
    <input ref={upload} type="file" multiple hidden onChange={event => void importFiles(event.target.files)} />
    <Stack>
{viewTabs}
    <Tabs aria-label="资产分类" className="assets-filters" value={category} onChange={setCategory} items={[{ value: 'all', label: '全部资产' }, ...Object.entries(ASSET_CATEGORY_LABELS).map(([value, label]) => ({ value, label }))]} />
    <Tabs aria-label="素材类型" value={assetFilter} onChange={value => setAssetFilter(value as AssetFilterKey)} items={['all','image','video','audio','text','other'].map(value => ({ value, label: ({ all: '全部类型', image: '图片', video: '视频', audio: '音频', text: '文本', other: '其他' } as Record<string,string>)[value] }))} />
    <Toolbar className="assets-toolbar"><span className="ds-hint">共 {total} 项{selected.size ? ` · 已选 ${selected.size} 项` : ''}{busy ? ' · 正在处理…' : ''}</span>
      <Button size="sm" disabled={busy || loading || !items.length} onClick={() => setSelected(current => new Map([...current, ...items.map(item => [item.asset_id, item] as const)]))}>全选本页</Button>
      {selected.size > 0 && <Button size="sm" disabled={busy} onClick={() => setSelected(new Map())}>取消选择</Button>}
      <Button size="sm" variant={deleted ? 'default' : 'danger'} disabled={busy || loading || !selected.size} onClick={() => void trash([...selected.values()])}>{deleted ? '恢复所选' : '删除所选'}</Button>
    </Toolbar>
</Stack>
    {error && <Alert tone="danger">{error}<Button size="sm" disabled={loading} onClick={() => setRefresh(value => value + 1)}>重试读取资产</Button></Alert>}{loading && <Loading label="正在读取资产…" />}
    <CardGrid className="assets-grid is-curated">{items.map(item => <AssetCatalogCard key={item.asset_id} item={item} selected={selected.has(item.asset_id)} busy={busy} loading={loading} deleted={deleted} open={open} pick={pick} trash={trash} mutate={mutate} setClassify={setClassify} setGeneration={setGeneration} onPlaceProfile={onPlaceProfile} />)}</CardGrid>
    <Pagination page={page} pages={Math.max(1, Math.ceil(total / pageSize))} setPage={setPage} label="资产分页" />
    {!loading && !error && total === 0 && <EmptyState title={deleted ? '回收站暂无资源' : '暂无匹配的资产'} hint={deleted ? '删除的资产和档案可在此恢复，原分类和引用保留。' : '已有档案会显示在对应分类；在素材库选入素材，或点击“添加素材”上传并选择分类。'} />}
    {generation && <LazySuspense fallback={<Loading label="正在打开资产档案…" />}><AssetGenerationDialog assetId={generation.id} initialCategory={generation.category} onClose={() => setGeneration(null)} onChanged={value => { setCategory(value); setDeleted(false); changed(); }} /></LazySuspense>}
    {classify && <AssetClassificationDialog ids={classify.ids} initialCategory={classify.category} onClose={() => setClassify(null)} onDone={category => { setCategory(category); changed(); }} />}
    {textPreview && <PromptMaterialPreview item={textPreview} onClose={() => setTextPreview(null)} />}
    {preview && <ImagePreview {...preview} onClose={closeGallery} />}
  </Stack></Page>;
}

const AssetCatalogCard = memo(function AssetCatalogCard({ item, selected, busy, loading, deleted, open, pick, trash, mutate, setClassify, setGeneration, onPlaceProfile }: {
  item: AssetCatalogItem; selected: boolean; busy: boolean; loading: boolean; deleted: boolean;
  open: (item: AssetCatalogItem) => Promise<void>; pick: (item: AssetCatalogItem, checked: boolean) => void;
  trash: (items: AssetCatalogItem[]) => Promise<void>; mutate: (work: () => Promise<unknown>) => Promise<void>;
  setClassify: (value: { ids: string[]; category: AssetCategory }) => void; setGeneration: (value: { id?: string; category: AssetCategory }) => void;
  onPlaceProfile?: (id: string) => void;
}) {
  return (
    <ContentCard className="assets-card is-previewable" selected={selected} onClick={() => { if (!deleted) void open(item); }} title={<>{item.label}</>} media={<Button variant="quiet" className="is-media assets-card-open" disabled={deleted || item.entry_type === 'material' && !['image','video','audio','text'].includes(item.kind)} aria-label={`${item.entry_type !== 'material' ? '查看资产' : '预览'} ${item.label}`} onClick={event => { event.stopPropagation(); void open(item); }}>
        <MediaFrame variant={item.kind === 'video' ? 'film' : item.kind === 'audio' ? 'record' : 'print'} ratio="square">
          {item.material_id && ['image','video'].includes(item.kind) ? <img src={materialPosterUrl(item.material_id)} alt={item.label} loading="lazy" decoding="async" onError={event => { if (item.kind === 'image' && event.currentTarget.src.endsWith('/poster')) event.currentTarget.src = materialDownloadUrl(item.material_id!); }} /> : <div className="assets-placeholder"><UiIcon name={item.entry_type !== 'material' ? 'user' : item.kind === 'audio' ? 'audio' : 'box'} size={28} /></div>}
        </MediaFrame>
      </Button>} actions={<Inline onClick={event => event.stopPropagation()}>
        <Checkbox label="选择" aria-label={`选择 ${item.label}`} checked={selected} disabled={busy} onCheckedChange={checked => pick(item, Boolean(checked))} />
        {deleted ? <Button size="sm" disabled={busy || loading} onClick={() => void trash([item])}>{item.entry_type === 'material' ? '恢复' : '恢复资产档案'}</Button> : <>{item.entry_type !== 'material'
        ? <><Button size="sm" onClick={() => open(item)}>查看与编辑</Button><Button size="sm" icon="sparkles" onClick={() => setGeneration({ id: item.asset_id, category: item.category })}>生成候选</Button></>
        : <a className="ds-btn is-quiet is-sm" href={materialDownloadUrl(item.material_id!)} download aria-label={`下载 ${item.label}`}><UiIcon name="download" size={16} /></a>}
        <Menu label="更多" size="sm" aria-label={`${item.label} 的更多操作`} items={[
          ...(item.entry_type === 'material' ? [
            { key: 'classify', label: '调整分类', disabled: busy, onSelect: () => setClassify({ ids: [item.material_id!], category: item.category }) },
            { key: 'remove', label: '移出资产', disabled: busy, onSelect: () => void mutate(() => materialLibraryApi.setMaterialAssets({ material_ids: [item.material_id!], selected: false })) },
          ] : onPlaceProfile && item.entry_type === 'profile' ? [{ key: 'place', label: '放入画布', disabled: busy, onSelect: () => onPlaceProfile(item.profile_id!) }] : []),
          { key: 'delete', label: '删除', tone: 'danger', disabled: busy || loading, onSelect: () => void trash([item]) },
        ]} /></>}
      </Inline>}>

      <Inline className="assets-meta"><StatusChip>{ASSET_CATEGORY_LABELS[item.category]}</StatusChip><span className="ds-hint">{item.entry_type !== 'material' ? '资产档案' : ({ image: '图片', video: '视频', audio: '音频', text: '文本' } as Record<string,string>)[item.kind] ?? '素材'}</span></Inline>
      {item.material_id && ['image', 'video'].includes(item.kind) && <MediaInfoBadge materialId={item.material_id} kind={item.kind === 'video' ? 'video' : 'image'} variant="compact" lazy />}
      <p className="subjects-desc ds-hint">{item.description}</p>

    </ContentCard>
  );
});
