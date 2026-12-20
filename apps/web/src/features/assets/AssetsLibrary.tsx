import { PromptMaterialPreview, TextMaterialPreview } from './TextMaterialPreview.tsx';
import { memo, useCallback, useEffect, useRef, useState } from 'react';
import type { MaterialLibraryItem, MaterialPack } from '@acp/contract/assets';
import { UiIcon } from '../../UiIcon.tsx';
import { ImagePreview } from '../../ImagePreview.tsx';
import { useMaterialGalleryPreview } from './use-material-gallery-preview.ts';
import { MediaInfoBadge } from '../../MediaInfoBadge.tsx';
import { materialDownloadUrl, materialPosterUrl, formatApiError } from '../../runtime-api.ts';
import { materialLibraryApi } from '../../material-library-api.ts';
import { Stack, ContentCard, Toolbar, CardGrid, Inline, Alert, Button, Checkbox, Dialog, EmptyState, Field, Input, Loading, MediaFrame, Menu, Page, PageHeader, Pagination, StatusChip, Tabs, useConfirm, useListPreferences, useListPage } from '../../design-system/index.ts';
import './assets-library.css';
import { promptAssetOf } from '../prompts/prompt-reuse.ts';
import { AssetClassificationDialog } from './AssetClassificationDialog.tsx';

export type AssetFilterKey = 'all' | 'image' | 'audio' | 'video' | 'text' | 'canvas' | 'workflow' | 'other';
type Query = { collection: 'materials' | 'assets'; kind?: 'image' | 'video' | 'audio' | 'text' | 'other'; search: string; pack_id?: string; deleted: 'true' | 'false'; temporary?: 'true' | 'false'; material_ids?: string[] };
const labels: Record<string, string> = { image: '图片', video: '视频', audio: '音频', text: '文本', other: '其他', lora: '工作流', reference: '图片' };
const date = (value: string) => new Date(value).toLocaleDateString('zh-CN');
const visual = (kind: string) => kind === 'image' || kind === 'video';

export function GeneratedResults() {
  const [filter, setFilter] = useState<AssetFilterKey>('all');
  return <AssetsLibrary generatedOnly assetFilter={filter} setAssetFilter={setFilter} />;
}

export function AssetsLibrary({ assetFilter, setAssetFilter, search = '', curated = false, generatedOnly = false }: {
  assetFilter: AssetFilterKey; setAssetFilter: (value: AssetFilterKey) => void; search?: string; curated?: boolean; generatedOnly?: boolean;
}): JSX.Element {
  const [view, setView] = useState<'packs' | 'items'>('packs'), [opened, setOpened] = useState<MaterialPack | null>(null), [refresh, setRefresh] = useState(0);
  const [deleted, setDeleted] = useState(false), [retention, setRetention] = useState('all');
  const query: Query = { ...(generatedOnly || !curated && retention === 'temporary' ? { temporary: 'true' as const } : !curated && retention === 'saved' ? { temporary: 'false' as const } : {}), collection: curated ? 'assets' : 'materials', search, deleted: deleted ? 'true' : 'false', ...(assetFilter !== 'all' ? { kind: ['image', 'video', 'audio', 'text'].includes(assetFilter) ? assetFilter as 'image' | 'video' | 'audio' : 'other' } : {}) };
  const key = JSON.stringify(query);
  const changed = useCallback(() => setRefresh(value => value + 1), []);
  const created = (pack: MaterialPack) => { setRefresh(value => value + 1); setOpened(pack); };
  return <Page className={`assets-library ${curated ? 'is-curated' : 'is-process'}`}><Stack>
    <PageHeader title={generatedOnly ? '待保存的生成结果' : curated ? '资产库' : '素材库'} actions={<Button icon="trash" aria-pressed={deleted} onClick={() => { setOpened(null); setDeleted(value => !value); }}>{deleted ? '返回资源列表' : '回收站'}</Button>}><p className="ds-hint">{deleted ? '已删除的资源可单项、多选或整包恢复，原文件与已有作品引用保留。' : curated ? '你明确选入的长期复用素材。其他页面的全局素材选择器从这里取用。' : '生产过程产物默认保留 7 天，到期自动清理。可手动长期保存，仍属于素材；选入资产库后永久持有，供其他创作直接引用。'}</p></PageHeader>
    <Stack>
<Tabs aria-label="素材类型" className="assets-filters" value={assetFilter} onChange={value => setAssetFilter(value as AssetFilterKey)} items={['all', 'image', 'video', 'audio', 'text', 'other'].map(value => ({ value, label: value === 'all' ? '全部' : labels[value] }))} />
    {!curated && !generatedOnly && <Tabs aria-label="素材保存期限" value={retention} onChange={value => { setOpened(null); setRetention(value); }} items={[{ value: 'all', label: '全部期限' }, { value: 'temporary', label: '临时素材（7天）' }, { value: 'saved', label: '长期素材' }]} />}
    {!curated && <Tabs aria-label="素材浏览方式" value={view} onChange={value => setView(value as typeof view)} items={[{ value: 'packs', label: '素材包' }, { value: 'items', label: '全部素材' }]} />}
</Stack>
    {!curated && view === 'packs' ? <PackGrid key={key} query={query} refresh={refresh} onOpen={setOpened} onChanged={changed} /> : <MaterialGrid key={key} query={query} onPackCreated={created} />}
    {opened && <Dialog open closeOnOverlay size="large" title={opened.name} description={deleted ? '恢复所选素材后，原分类和来源会一并保留。' : '查看这一组的全部过程素材；选入资产库后可跨项目复用。'} onClose={() => setOpened(null)}>
      <MaterialGrid key={opened.pack_id + key} query={{ ...query, collection: 'materials', pack_id: opened.pack_id, ...(opened.manual ? { temporary: undefined } : {}) }} onPackCreated={created} onChanged={changed} />
    </Dialog>}
  </Stack></Page>;
}

function PackGrid({ query, refresh, onOpen, onChanged }: { query: Query; refresh: number; onOpen: (pack: MaterialPack) => void; onChanged: () => void }) {
  const { pageSize } = useListPreferences();
  const [packs, setPacks] = useState<MaterialPack[]>([]), [total, setTotal] = useState(0), [loading, setLoading] = useState(true), [error, setError] = useState('');
  const [selected, setSelected] = useState<Set<string>>(() => new Set()), [busy, setBusy] = useState(false), confirm = useConfirm();
  const deleted = query.deleted === 'true';
  const savePack = useCallback(async (pack: MaterialPack) => {
    if (busy) return; setBusy(true); setError('');
    try { await materialLibraryApi.createMaterialPack({ name: pack.name, source_pack_id: pack.pack_id, idempotency_key: crypto.randomUUID() }); onChanged(); }
    catch (cause) { setError(formatApiError(cause)); } finally { setBusy(false); }
  }, [busy, onChanged]);
  const [page, setPage] = useListPage(String(pageSize));
  const trash = useCallback(async (ids: string[]) => {
    if (busy || !await confirm({ title: `${deleted ? '恢复' : '删除'} ${ids.length} 个素材包`, message: deleted ? '将恢复这些包内已删除的全部素材，保留原分组和资产分类。' : '将删除这些包内当前所有类型的素材，并从素材库和资产库隐藏。可在回收站恢复，原文件与已有作品引用保留。', confirmLabel: deleted ? '确认恢复' : '确认删除', tone: deleted ? 'default' : 'danger' })) return;
    setBusy(true); setError('');
    try { await materialLibraryApi.setLibraryDeleted({ pack_ids: ids, deleted: !deleted }); setSelected(new Set()); onChanged(); }
    catch (cause) { setError(formatApiError(cause)); } finally { setBusy(false); }
  }, [busy, confirm, deleted, onChanged]);
  const pick = useCallback((id: string, checked: boolean) => setSelected(current => { const next = new Set(current); if (checked) next.add(id); else next.delete(id); return next; }), []);
  useEffect(() => {
    const controller = new AbortController(), { signal } = controller; setLoading(true); setError('');
    void materialLibraryApi.listMaterialPacks({ ...query, offset: (page - 1) * pageSize, limit: pageSize }, { signal }).then(result => {
      if (!signal.aborted) { setPacks(result.packs); setTotal(result.total); setPage(value => Math.min(value, Math.max(1, Math.ceil(result.total / pageSize)))); }
    }).catch(cause => { if (!signal.aborted) setError(formatApiError(cause)); }).finally(() => { if (!signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [query.collection, query.kind, query.search, query.deleted, query.temporary, page, pageSize, refresh]);
  return <>
    <Toolbar className="assets-toolbar"><span className="ds-hint">共 {total} 个素材包{selected.size ? ` · 已选 ${selected.size} 个` : ''}</span>
      <Button size="sm" disabled={busy || loading || !packs.length} onClick={() => setSelected(current => new Set([...current, ...packs.map(pack => pack.pack_id)]))}>全选本页</Button>
      {selected.size > 0 && <><Button size="sm" disabled={busy} onClick={() => setSelected(new Set())}>取消选择</Button><Button size="sm" variant={deleted ? 'default' : 'danger'} disabled={busy || loading} onClick={() => void trash([...selected])}>{deleted ? '恢复所选素材包' : '删除所选素材包'}</Button></>}
    </Toolbar>
    {error && <Alert tone="danger">{error}</Alert>}
    {loading && <Loading label="正在读取素材包…" />}
    <CardGrid className="assets-grid is-packs">{packs.map(pack => <PackItemCard key={pack.pack_id} pack={pack} selected={selected.has(pack.pack_id)} busy={busy} loading={loading} deleted={deleted} onOpen={onOpen} savePack={savePack} pick={pick} trash={trash} />)}</CardGrid>
    <Pagination page={page} pages={Math.max(1, Math.ceil(total / pageSize))} setPage={setPage} label="素材包分页" />
    {!loading && !error && total === 0 && <EmptyState title={deleted ? '回收站暂无素材包' : '暂无匹配的素材包'} hint={deleted ? '删除的素材会按原分组保留，可在此恢复。' : '生成或导入的素材会自动按来源归类，也可以在“全部素材”里选择后打包。'} />}
  </>;
}

const PackItemCard = memo(function PackItemCard({ pack, selected, busy, loading, deleted, onOpen, savePack, pick, trash }: {
  pack: MaterialPack; selected: boolean; busy: boolean; loading: boolean; deleted: boolean;
  onOpen: (pack: MaterialPack) => void; savePack: (pack: MaterialPack) => Promise<void>;
  pick: (id: string, checked: boolean) => void; trash: (ids: string[]) => Promise<void>;
}) {
  return (
    <ContentCard className="assets-card is-previewable" selected={selected} onClick={() => onOpen(pack)} title={<>{pack.name}</>} media={<Button variant="quiet" className="is-media assets-card-open" aria-label={`打开素材包 ${pack.name}`} onClick={event => { event.stopPropagation(); onOpen(pack); }}>
      <MediaFrame variant={pack.cover_kind === 'video' ? 'film' : 'print'} ratio="square">
        {visual(pack.cover_kind) ? <img src={materialPosterUrl(pack.cover_material_id)} alt={pack.name} loading="lazy" decoding="async" onError={event => { if (pack.cover_kind === 'image' && event.currentTarget.src.endsWith('/poster')) event.currentTarget.src = materialDownloadUrl(pack.cover_material_id); }} /> : <div className="assets-placeholder"><UiIcon name={pack.cover_kind === 'audio' ? 'audio' : 'box'} size={28} /></div>}
      </MediaFrame>
      </Button>} actions={<Inline onClick={event => event.stopPropagation()}>{!deleted && !pack.manual && <Button size="sm" disabled={busy || loading} onClick={() => void savePack(pack)}>保存素材包</Button>}<Checkbox label="选择" aria-label={`选择素材包 ${pack.name}`} checked={selected} disabled={busy} onCheckedChange={checked => pick(pack.pack_id, Boolean(checked))} />{deleted ? <Button size="sm" disabled={busy || loading} onClick={() => void trash([pack.pack_id])}>恢复素材包</Button> : <Menu label="更多" size="sm" aria-label={`${pack.name} 的更多操作`} items={[{ key: 'delete', label: '删除素材包', tone: 'danger', disabled: busy || loading, onSelect: () => void trash([pack.pack_id]) }]} />}</Inline>}>
<Inline className="assets-meta"><StatusChip>{pack.count} 项</StatusChip><span className="ds-hint">{pack.manual ? '已保存 · 长期保留' : pack.expires_at ? `自动归组 · 最早 ${date(pack.expires_at)} 到期` : '自动归类'} · {date(pack.created_at)}</span></Inline>
</ContentCard>
  );
});

export function MaterialGrid({ query, onPackCreated, onChanged }: { query: Query; onPackCreated: (pack: MaterialPack) => void; onChanged?: () => void }) {
  const curated = query.collection === 'assets', { pageSize: size } = useListPreferences();
  const deleted = query.deleted === 'true', confirm = useConfirm();
  const [items, setItems] = useState<MaterialLibraryItem[]>([]), [total, setTotal] = useState(0), [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(() => new Set()), [packName, setPackName] = useState<string | null>(null);
  const { preview, open: openGallery, close: closeGallery } = useMaterialGalleryPreview();
  const [textPreview, setTextPreview] = useState<MaterialLibraryItem | null>(null);
  const packKey = useRef('');
  const saveWholePack = async () => {
    if (busy || !query.pack_id) return; setBusy(true); setError('');
    packKey.current ||= crypto.randomUUID();
    try { const pack = await materialLibraryApi.createMaterialPack({ name: `生成素材包 · ${date(new Date().toISOString())}`, source_pack_id: query.pack_id, idempotency_key: packKey.current }); setRefresh(value => value + 1); onPackCreated(pack); onChanged?.(); }
    catch (cause) { setError(formatApiError(cause)); } finally { setBusy(false); }
  };
  const [classify, setClassify] = useState<string[] | null>(null);
  const [page, setPage] = useListPage(String(size));
  useEffect(() => {
    const controller = new AbortController(), { signal } = controller; setLoading(true); setError('');
    void materialLibraryApi.listMaterialLibrary({ ...query, offset: (page - 1) * size, limit: size }, false, { signal }).then(result => {
      if (!signal.aborted) { setItems(result.items); setTotal(result.total); setPage(value => Math.min(value, Math.max(1, Math.ceil(result.total / size)))); }
    }).catch(cause => { if (!signal.aborted) setError(formatApiError(cause)); }).finally(() => { if (!signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [query.collection, query.kind, query.search, query.pack_id, query.deleted, query.temporary, JSON.stringify(query.material_ids), page, size, refresh]);
  const trash = useCallback(async (ids: string[]) => {
    if (busy || !await confirm({ title: `${deleted ? '恢复' : '删除'} ${ids.length} 项素材`, message: deleted ? '恢复后会显示在原素材包，原资产分类也会保留。' : '所选资源会从素材库和资产库隐藏，可在回收站恢复。原文件及已有作品引用保留。', confirmLabel: deleted ? '确认恢复' : '确认删除', tone: deleted ? 'default' : 'danger' })) return;
    setBusy(true); setError('');
    try { await materialLibraryApi.setLibraryDeleted({ material_ids: ids, deleted: !deleted }); setSelected(new Set()); closeGallery(); setRefresh(value => value + 1); onChanged?.(); }
    catch (cause) { setError(formatApiError(cause)); } finally { setBusy(false); }
  }, [busy, confirm, deleted, closeGallery, onChanged]);
  const pick = useCallback((id: string, checked: boolean) => setSelected(current => { const next = new Set(current); if (checked) next.add(id); else next.delete(id); return next; }), []);
  const curate = useCallback(async (ids: string[], selected: boolean) => {
    if (busy) return; setBusy(true); setError('');
    try { await materialLibraryApi.setMaterialAssets({ material_ids: ids, selected }); setSelected(new Set()); setRefresh(value => value + 1); }
    catch (cause) { setError(formatApiError(cause)); } finally { setBusy(false); }
  }, [busy]);
  const open = useCallback(async (item: MaterialLibraryItem) => {
    if (item.kind === 'text') {
      try { if (item.metadata_json.prompt_asset) promptAssetOf(item); setTextPreview(item); } catch (cause) { setError(formatApiError(cause)); }
      return;
    }
    if (item.kind !== 'image' && item.kind !== 'video' && item.kind !== 'audio') return;
    setError('');
    await openGallery({ material_id: item.material_id, kind: item.kind, label: item.label }, query);
  }, [openGallery, query]);
  const createPack = async () => {
    if (busy || !packName?.trim() || !selected.size) return; setBusy(true); setError('');
    try {
      const pack = await materialLibraryApi.createMaterialPack({ name: packName.trim(), material_ids: [...selected], idempotency_key: packKey.current });
      setPackName(null); setSelected(new Set()); setRefresh(value => value + 1); onPackCreated(pack);
    } catch (cause) { setError(formatApiError(cause)); } finally { setBusy(false); }
  };
  return <>
    <Toolbar className="assets-toolbar"><span className="ds-hint">共 {total} 项{selected.size ? ` · 已选 ${selected.size} 项` : ''}</span>
      {!deleted && query.pack_id && <Button size="sm" disabled={busy || loading || !total} onClick={() => void saveWholePack()}>保存整批为素材包</Button>}
      <Button size="sm" disabled={busy || !items.length} onClick={() => setSelected(current => new Set([...current, ...items.map(item => item.material_id)]))}>全选本页</Button>
      {selected.size > 0 && <Button size="sm" disabled={busy} onClick={() => setSelected(new Set())}>取消选择</Button>}
      {!deleted && <Button size="sm" disabled={busy || selected.size === 0} onClick={() => curated ? void curate([...selected], false) : setClassify([...selected])}>{curated ? '移出资产库' : '选入资产库'}</Button>}
      {!curated && !deleted && <Button size="sm" icon="folderPlus" disabled={busy || selected.size === 0} onClick={() => { packKey.current = crypto.randomUUID(); setPackName('长期素材'); }}>长期保存所选</Button>}
      <Button size="sm" variant={deleted ? 'default' : 'danger'} disabled={busy || loading || selected.size === 0} onClick={() => void trash([...selected])}>{deleted ? '恢复所选' : '删除所选'}</Button>
    </Toolbar>
    {error && <Alert tone="danger">{error}</Alert>}{loading && <Loading label="正在读取素材…" />}
    <CardGrid className={`assets-grid ${curated ? 'is-curated' : 'is-dense'}`}>{items.map(item => <MaterialItemCard key={item.material_id} item={item} selected={selected.has(item.material_id)} busy={busy} loading={loading} deleted={deleted} open={open} pick={pick} curate={curate} setClassify={setClassify} trash={trash} />)}</CardGrid>
    <Pagination page={page} pages={Math.max(1, Math.ceil(total / size))} setPage={setPage} pageSize={size} label="素材分页" />
    {!loading && !error && total === 0 && <EmptyState title={deleted ? '回收站暂无素材' : curated ? '资产库还是空的' : '暂无匹配的素材'} hint={deleted ? '删除的素材可在这里单项或批量恢复。' : curated ? '在素材库选中适合长期复用的内容，点击“选入资产库”。过程候选不会自动入选。' : '生成和导入的素材会出现在这里。'} />}
    {textPreview && (textPreview.metadata_json.prompt_asset ? <PromptMaterialPreview item={textPreview} deleted={deleted} onClose={() => setTextPreview(null)} /> : <TextMaterialPreview item={textPreview} onClose={() => setTextPreview(null)} />)}
    {packName !== null && <Dialog open size="md" title="长期保存素材" description={`将选中的 ${selected.size} 项素材保存到素材包，长期保留原文件与来源，不再按 7 天清理。长期素材不会自动进入资产库。`} onClose={() => { if (!busy) setPackName(null); }} footer={<><Button disabled={busy} onClick={() => setPackName(null)}>取消</Button><Button variant="primary" busy={busy} disabled={!packName.trim()} onClick={() => void createPack()}>长期保存</Button></>}>
      <Field label="素材包名称"><Input value={packName} maxLength={120} disabled={busy} onChange={event => { setPackName(event.target.value); packKey.current = crypto.randomUUID(); }} /></Field>{error && <Alert tone="danger">{error}</Alert>}
    </Dialog>}
    {preview && <ImagePreview {...preview} onAssetSaved={() => { setRefresh(value => value + 1); onChanged?.(); }} onClose={closeGallery} />}
    {classify && <AssetClassificationDialog ids={classify} onClose={() => setClassify(null)} onDone={() => { setClassify(null); setSelected(new Set()); setRefresh(value => value + 1); }} />}
  </>;
}

const MaterialCardInfo = memo(MediaInfoBadge);
const MaterialThumbnail = memo(function MaterialThumbnail({ item }: { item: MaterialLibraryItem }) {
  return (
        <MediaFrame variant={item.kind === 'video' ? 'film' : item.kind === 'audio' ? 'record' : 'print'} ratio="square" peek="side">
          {visual(item.kind) ? <img src={materialPosterUrl(item.material_id)} alt={item.label} loading="lazy" decoding="async" onError={event => { if (item.kind === 'image' && event.currentTarget.src.endsWith('/poster')) event.currentTarget.src = materialDownloadUrl(item.material_id); }} /> : <div className="assets-placeholder"><UiIcon name={item.kind === 'audio' ? 'audio' : 'box'} size={24} /></div>}
        </MediaFrame>
  );
});

const MaterialItemCard = memo(function MaterialItemCard({ item, selected, busy, loading, deleted, open, pick, curate, setClassify, trash }: {
  item: MaterialLibraryItem; selected: boolean; busy: boolean; loading: boolean; deleted: boolean;
  open: (item: MaterialLibraryItem) => Promise<void>; pick: (id: string, checked: boolean) => void;
  curate: (ids: string[], selected: boolean) => Promise<void>; setClassify: (ids: string[]) => void; trash: (ids: string[]) => Promise<void>;
}) {
  return (
    <ContentCard className={`assets-card ${visual(item.kind) ? 'is-previewable' : ''}`} selected={selected} onClick={() => { if ((['image','video','audio'].includes(item.kind) || item.kind === 'text')) void open(item); }} title={<>{item.label}</>} media={<Button variant="quiet" className="is-media assets-card-open" aria-label={`预览 ${item.label}`} disabled={!(['image','video','audio'].includes(item.kind) || item.kind === 'text')} onClick={event => { event.stopPropagation(); void open(item); }}>
        <MaterialThumbnail item={item} />
      </Button>} actions={<Inline onClick={event => event.stopPropagation()}><Checkbox label="选择" aria-label={`选择 ${item.label}`} checked={selected} disabled={busy} onCheckedChange={checked => pick(item.material_id, Boolean(checked))} />
        {!deleted && <Button size="sm" variant="quiet" disabled={busy} onClick={() => item.asset ? void curate([item.material_id], false) : setClassify([item.material_id])}>{item.asset ? '移出资产' : '选入资产'}</Button>}
        {deleted ? <Button size="sm" disabled={busy || loading} onClick={() => void trash([item.material_id])}>恢复</Button> : <Menu label="更多" size="sm" aria-label={`${item.label} 的更多操作`} items={[{ key: 'delete', label: '删除', tone: 'danger', disabled: busy || loading, onSelect: () => void trash([item.material_id]) }]} />}
        <a className="ds-btn is-quiet is-sm" href={materialDownloadUrl(item.material_id)} download aria-label={`下载 ${item.label}`} title="下载原文件"><UiIcon name="download" size={16} /></a>
      </Inline>}>

      <Inline className="assets-meta"><StatusChip>{labels[item.kind] ?? '其他'}</StatusChip>{item.expires_at && <span className="ds-hint">{date(item.expires_at)} 到期清理</span>}{!item.expires_at && !item.asset && <StatusChip>长期素材</StatusChip>}{item.asset && <StatusChip tone="done">已入资产</StatusChip>}</Inline>
      {visual(item.kind) && <MaterialCardInfo materialId={item.material_id} kind={item.kind === 'video' ? 'video' : 'image'} variant="compact" lazy />}

    </ContentCard>
  );
});
