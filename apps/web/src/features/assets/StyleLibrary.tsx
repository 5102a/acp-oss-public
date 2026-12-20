import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { ASSET_CATEGORY_LABELS, REALISM_PRESET_ID, STYLE_DIMENSIONS, type AssetCategory, type StylePresetExample, type StylePresetHistory, type StylePresetSummary, type StylePresetView, type StyleStackView } from '@acp/contract/assets';
import { formatApiError, materialDownloadUrl, materialPosterUrl } from '../../api.ts';
import { ImagePreview } from '../../ImagePreview.tsx';
import { MediaInfoBadge } from '../../MediaInfoBadge.tsx';
import { Stack, ContentCard, Toolbar, CardGrid, Inline, Alert, Button, Dialog, EmptyState, Field, Input, Loading, MediaFrame, Menu, Page, PageHeader, Pagination, Select, StatusChip, Tabs, useConfirm, usePagedItems, useToast } from '../../design-system/index.ts';
import { StyleDraftDialog } from './StyleDraftDialog.tsx';
import { StylePresetEditor, type EditorTarget } from './StylePresetEditor.tsx';
import { BLANK_FILTER, SOURCE_FILTERS, cardFacts, filterLibrary, isGlamour, isInactive, libraryTree, sourceTag, type LibraryFilter, type SourceFilter } from './style-library-model.ts';
import { defaultStyleLibrary, type StyleLibraryActions } from './style-library-actions.ts';
import { postPassBadge } from './style-picker-model.ts';
import './style-library.css';

const dimensionLabel = (id: string) => STYLE_DIMENSIONS[id as keyof typeof STYLE_DIMENSIONS]?.label ?? id;

/**
 * 风格库 (docs/plans/style-preset-library-20261108.md 7.4), the management page of the 风格预设 inside the asset library: every built-in and custom preset by group and dimension,
 * with filters, and the actions that belong to a library (write one, copy a built-in as your own, switch off, archive, read the versions, AI draft). The 常用组合 are managed on
 * the second tab; they are saved from the generation panel's current selection.
 */
export function StyleLibrary({ viewTabs, actions = defaultStyleLibrary() }: { viewTabs: ReactNode; actions?: StyleLibraryActions }) {
  const [rules, setRules] = useState<StylePresetSummary[] | null>(null), [error, setError] = useState(''), [refresh, setRefresh] = useState(0);
  const [examples, setExamples] = useState<StylePresetExample[]>([]), [exampleError, setExampleError] = useState('');
  const [filter, setFilter] = useState<LibraryFilter>(BLANK_FILTER), [mode, setMode] = useState<'presets' | 'stacks'>('presets');
  const [editor, setEditor] = useState<EditorTarget | null>(null), [drafting, setDrafting] = useState(false), [historyOf, setHistory] = useState<StylePresetSummary | null>(null);
  const [busy, setBusy] = useState<string | null>(null), toast = useToast(), ask = useConfirm();
  useEffect(() => { history.replaceState(history.state, '', '/library?view=style'); }, []);
  useEffect(() => {
    let live = true;
    actions.listStylePresets({ include_disabled: 'true' }).then(list => { if (live) { setRules(list.presets); setError(''); } })
      .catch(cause => { if (live) setError(formatApiError(cause)); });
    return () => { live = false; };
  }, [actions, refresh]);
  useEffect(() => {
    let live = true;
    actions.listStylePresetExamples().then(list => { if (live) { setExamples(list.examples); setExampleError(''); } })
      .catch(cause => { if (live) setExampleError(formatApiError(cause)); });
    return () => { live = false; };
  }, [actions, refresh]);
  const reload = useCallback(() => setRefresh(value => value + 1), []);
  const patch = (next: Partial<LibraryFilter>) => setFilter(current => ({ ...current, ...next }));
  const shown = useMemo(() => rules ? filterLibrary(rules, filter) : [], [rules, filter]);
  const tree = useMemo(() => rules ? libraryTree(rules, filter) : [], [rules, filter]);
  const paged = usePagedItems(shown, JSON.stringify(filter));
  const counts = useMemo(() => Object.fromEntries(SOURCE_FILTERS.map(item => [item.value, rules ? filterLibrary(rules, { ...BLANK_FILTER, source: item.value, search: filter.search, category: filter.category }).length : 0])) as Record<SourceFilter, number>, [rules, filter.search, filter.category]);
  const act = async (rule: StylePresetSummary, key: string, work: () => Promise<unknown>, done: string) => {
    if (busy) return;
    setBusy(`${rule.preset_id}:${key}`); setError('');
    try { await work(); toast.show(done, { tone: 'ok' }); reload(); } catch (cause) { setError(formatApiError(cause)); } finally { setBusy(null); }
  };
  const copy = (rule: StylePresetSummary) => act(rule, 'copy', async () => {
    const result = await actions.copyStylePreset(rule.preset_id);
    reload();
    if (result.preset) setEditor({ mode: 'edit', presetId: result.preset.preset_id });
  }, `已复制为自己的预设，可以直接修改`);
  const toggleDisabled = async (rule: StylePresetSummary) => {
    if (!rule.disabled && !isInactive(rule) && !await ask({ title: `停用「${rule.name}」`, message: '停用后新批次不能再选它，已开始的批次不受影响；随时可以重新启用。', confirmLabel: '停用', cancelLabel: '取消' })) return;
    await act(rule, 'toggle', () => rule.disabled || rule.status === 'disabled' ? actions.enableStylePreset(rule.preset_id) : actions.disableStylePreset(rule.preset_id), rule.disabled || rule.status === 'disabled' ? `已启用「${rule.name}」` : `已停用「${rule.name}」`);
  };
  const archive = async (rule: StylePresetSummary) => {
    if (!rule.archived && !await ask({ title: `归档「${rule.name}」`, message: '归档后它从选择器和列表里隐藏，名称可以被新的预设使用；已开始的批次不受影响，之后可以恢复。', confirmLabel: '归档', cancelLabel: '取消' })) return;
    await act(rule, 'archive', () => rule.archived ? actions.restoreStylePreset(rule.preset_id) : actions.archiveStylePreset(rule.preset_id), rule.archived ? `已恢复「${rule.name}」` : `已归档「${rule.name}」`);
  };
  const saved = (message: string) => { setEditor(null); setDrafting(false); toast.show(message, { tone: 'ok' }); reload(); };
  const sections = [{ value: 'presets', label: '风格预设', count: rules?.length }, { value: 'stacks', label: '常用组合' }];
  return <Page className="assets-library is-curated style-library"><Stack>
    <PageHeader title="资产库" actions={<>
      <Button icon="plus" onClick={() => setEditor({ mode: 'create' })}>新建预设</Button>
      <Button icon="sparkles" onClick={() => setDrafting(true)}>AI 起草</Button>
    </>}><p className="ds-hint">风格预设是可叠加的风格层，在生成候选形象时选用。内置预设只读，可以复制成自己的再改；自己的预设每次修改都会留下新版本。</p></PageHeader>
    <Stack>
{viewTabs}
    <Tabs aria-label="风格库内容" className="assets-filters" value={mode} onChange={value => setMode(value as typeof mode)} items={sections} />
</Stack>
    {error && <Alert tone="danger">{error}<Button size="sm" onClick={reload}>重试</Button></Alert>}
    {exampleError && <Alert tone="warn">示例图读取失败：{exampleError}<Button size="sm" onClick={reload}>重试</Button></Alert>}
    {!rules && !error && <Loading label="正在读取风格库…" />}
    {rules && mode === 'presets' && <>
      <Stack>
<Tabs aria-label="风格预设来源" value={filter.source} onChange={value => patch({ source: value as SourceFilter })} items={SOURCE_FILTERS.map(item => ({ value: item.value, label: item.label, count: counts[item.value] }))} />
      <Toolbar className="sl-toolbar">
        <Field label="搜索风格预设"><Input type="search" value={filter.search} placeholder="名称、概述或方面" onChange={event => patch({ search: event.target.value })} /></Field>
        <Field label="适用类别"><Select value={filter.category} onValueChange={value => patch({ category: value as AssetCategory | 'all' })}>
          <option value="all">全部类别</option>{(Object.keys(ASSET_CATEGORY_LABELS) as AssetCategory[]).map(item => <option key={item} value={item}>{ASSET_CATEGORY_LABELS[item]}</option>)}</Select></Field>
        <span className="ds-hint" role="status">当前显示 {shown.length} 项</span>
      </Toolbar>
</Stack>
      <div className="sl-layout">
        <nav className="sl-tree" aria-label="风格分类">
          <Button size="sm" variant="quiet" aria-pressed={filter.group === 'all' && filter.dimension === 'all'} onClick={() => patch({ group: 'all', dimension: 'all' })}>全部方面</Button>
          {tree.map(node => <div key={node.group} className="sl-tree-group" role="group" aria-label={node.label}>
            <Button size="sm" variant="quiet" className="sl-tree-head" aria-pressed={filter.group === node.group && filter.dimension === 'all'} onClick={() => patch({ group: node.group, dimension: 'all' })}>{node.label} · {node.count}</Button>
            {node.dimensions.map(item => <Button key={item.id} size="sm" variant="quiet" className="sl-tree-item" aria-pressed={filter.dimension === item.id} disabled={!item.count && filter.dimension !== item.id}
              onClick={() => patch({ group: node.group, dimension: item.id })}>{item.label} · {item.count}</Button>)}
          </div>)}
        </nav>
        <div className="sl-list">
          {shown.length === 0 && <EmptyState title={filter.source === 'inactive' ? '没有已停用或已归档的预设' : '没有符合条件的风格预设'} hint={filter.source === 'mine' || filter.source === 'ai' ? '可以新建，或用 AI 起草一份；也可以先复制一个内置预设再修改。' : '换一个筛选条件试试。'} />}
          <CardGrid className="sl-cards">{paged.items.map(rule => <PresetCard key={rule.preset_id} rule={rule} busy={busy?.startsWith(`${rule.preset_id}:`) ?? false} disabled={busy !== null}
            examples={examples.filter(item => item.preset_id === rule.preset_id)} category={filter.category}
            onOpen={() => setEditor({ mode: rule.origin === 'builtin' ? 'view' : 'edit', presetId: rule.preset_id })} onCopy={() => void copy(rule)} onToggle={() => void toggleDisabled(rule)}
            onArchive={() => void archive(rule)} onHistory={() => setHistory(rule)} />)}</CardGrid>
          <Pagination page={paged.page} pages={paged.pages} setPage={paged.setPage} label="风格预设分页" total={shown.length} />
        </div>
      </div>
    </>}
    {rules && mode === 'stacks' && <StacksView actions={actions} rules={rules} />}
    {editor && <StylePresetEditor target={editor} actions={actions} onClose={() => setEditor(null)} onSaved={saved}
      onCopy={editor.mode === 'view' ? presetId => { const rule = rules?.find(item => item.preset_id === presetId); setEditor(null); if (rule) void copy(rule); } : undefined} />}
    {drafting && <StyleDraftDialog actions={actions} onClose={() => setDrafting(false)} onSaved={saved} onChanged={reload} />}
    {historyOf && <HistoryDialog rule={historyOf} actions={actions} onClose={() => setHistory(null)} />}
  </Stack></Page>;
}

function PresetCard({ rule, examples, category, busy, disabled, onOpen, onCopy, onToggle, onArchive, onHistory }: {
  examples: StylePresetExample[]; category: AssetCategory | 'all';
  rule: StylePresetSummary; busy: boolean; disabled: boolean; onOpen: () => void; onCopy: () => void; onToggle: () => void; onArchive: () => void; onHistory: () => void;
}) {
  // 真人质感 is what the old realism switch points at: the Runtime refuses to switch it off, so the page does not offer it.
  const builtin = rule.origin === 'builtin', off = rule.disabled || rule.status === 'disabled', pinned = rule.preset_id === REALISM_PRESET_ID && !off;
  return <ContentCard className={`sl-card${isInactive(rule) ? ' is-inactive' : ''}`} aria-label={`风格预设 ${rule.name}`} title={<>{rule.name}</>} actions={<Inline>
      {rule.archived
        // An archived preset is not edited (the Runtime refuses it): the way forward is to restore it, or to copy it.
        ? <Button size="sm" busy={busy} disabled={disabled} onClick={onArchive}>恢复</Button>
        : <>
          <Button size="sm" disabled={disabled} onClick={onOpen}>{builtin ? '查看' : '编辑'}</Button>
          <Button size="sm" busy={busy} disabled={disabled || pinned} title={pinned ? '真人质感一直可用，不能停用' : undefined} onClick={onToggle}>{off ? '启用' : '停用'}</Button>
        </>}
      <Menu aria-label={`${rule.name} 的更多操作`} label="更多" size="sm" align="end" items={[
        rule.post_pass?.accent ? { key: 'copy', label: '不能复制（靠生成后编辑添加）', onSelect: onCopy, disabled: true } : { key: 'copy', label: builtin ? '复制为我的' : '复制一份', onSelect: onCopy, disabled },
        { key: 'history', label: '版本历史', onSelect: onHistory },
        ...(!builtin && !rule.archived ? [{ key: 'archive', label: '归档', onSelect: onArchive, disabled }] : []),
      ]} />
    </Inline>}>


    <PresetExamples rule={rule} examples={examples} category={category} />
    <Inline className="sl-badges">
      <StatusChip tone="neutral">{sourceTag(rule)}</StatusChip>
      {isGlamour(rule) && <StatusChip tone="neutral">性感</StatusChip>}
      {rule.archived ? <StatusChip tone="neutral">已归档</StatusChip> : off ? <StatusChip tone="neutral">已停用</StatusChip> : null}
      {!rule.verified_at && builtin && <StatusChip tone="neutral">实验性</StatusChip>}
      {!builtin && <StatusChip tone="neutral">第 {rule.version} 版</StatusChip>}
      {rule.post_pass && <StatusChip tone="neutral">{postPassBadge(rule.post_pass)}</StatusChip>}
    </Inline>
    <p className="ds-hint">{dimensionLabel(rule.dimension)} · {cardFacts(rule, ASSET_CATEGORY_LABELS)}</p>
    <p className="subjects-desc">{rule.summary}</p>
    {pinned && <p className="ds-hint">真人质感一直可用，不能停用。</p>}


</ContentCard>;
}

export function PresetExamples({ rule, examples, category }: { rule: Pick<StylePresetSummary, 'name' | 'revision' | 'variants'>; examples: StylePresetExample[]; category: AssetCategory | 'all' }) {
  const [selected, setSelected] = useState(''), [preview, setPreview] = useState<number | null>(null);
  const matching = category === 'all' ? examples : examples.filter(item => item.category === category);
  const choices = matching.length ? matching : examples;
  const keyOf = (item: StylePresetExample) => `${item.category}:${item.variant_id ?? ''}`;
  const example = choices.find(item => keyOf(item) === selected) ?? choices.find(item => item.variant_id === null) ?? choices[0];
  if (!example) return <p className="ds-hint">暂无示例图</p>;
  const label = (item: StylePresetExample) => `${ASSET_CATEGORY_LABELS[item.category]}示例${item.variant_id ? ` · ${rule.variants.find(variant => variant.id === item.variant_id)?.label ?? item.variant_id}` : ''}`;
  const pictures = [...(example.baseline_material_id ? [{ id: example.baseline_material_id, label: '基准图' }] : []), { id: example.material_id, label: '应用效果' }];
  const items = pictures.map(picture => ({ url: materialDownloadUrl(picture.id), caption: `${rule.name} · ${label(example)} · ${picture.label}` }));
  return <div className="sl-examples">
    <div className="sl-example-pair">{pictures.map((picture, index) => <div key={picture.id}>
      <span className="ds-hint">{picture.label}</span>
      <Button variant="quiet" className="is-media sl-example-open" aria-label={`放大${rule.name}${picture.label}`} onClick={() => setPreview(index)}>
        <MediaFrame variant="print" ratio={example.width && example.height && example.width > example.height ? 'wide' : example.width === example.height ? 'square' : 'tall'}>
          <img src={materialPosterUrl(picture.id)} alt={`${rule.name}${picture.label}`} loading="lazy" decoding="async" />
        </MediaFrame>
      </Button>
    </div>)}</div>
    <MediaInfoBadge materialId={example.material_id} variant="compact" />
    {choices.length > 1 ? <Field label={`${rule.name}示例类别与款式`}><Select value={keyOf(example)} onValueChange={setSelected}>
      {choices.map(item => <option key={keyOf(item)} value={keyOf(item)}>{label(item)}</option>)}
    </Select></Field> : <span className="ds-hint">{label(example)}</span>}
    {category !== 'all' && example.category !== category && <span className="ds-hint">当前类别暂无示例，展示{ASSET_CATEGORY_LABELS[example.category]}效果供参考。</span>}
    {example.preset_revision && example.preset_revision !== rule.revision ? <span className="ds-hint">示例为第 {example.preset_revision} 版，当前第 {rule.revision} 版。</span> : null}
    {!example.baseline_material_id && <span className="ds-hint">此历史示例尚缺基准图。</span>}
    {preview !== null && <ImagePreview items={items} index={preview} onClose={() => setPreview(null)} />}
  </div>;
}

function HistoryDialog({ rule, actions, onClose }: { rule: StylePresetSummary; actions: StyleLibraryActions; onClose: () => void }) {
  const [history, setHistory] = useState<StylePresetHistory | null>(null), [error, setError] = useState(''), [opened, setOpened] = useState<StylePresetView | null>(null);
  useEffect(() => {
    let live = true;
    actions.listStylePresetHistory(rule.preset_id).then(result => { if (live) setHistory(result); }).catch(cause => { if (live) setError(formatApiError(cause)); });
    return () => { live = false; };
  }, [actions, rule.preset_id]);
  const open = async (revision: number) => {
    setError('');
    try { setOpened(await actions.getStylePreset(rule.preset_id, { revision })); } catch (cause) { setError(formatApiError(cause)); }
  };
  return <Dialog open closeOnOverlay size="large" title={`「${rule.name}」的版本历史`} description="旧版本只读。已开始的批次用的是开始时冻结的那一版，不会随这里的修改变化。" onClose={onClose} footer={<Button onClick={onClose}>关闭</Button>}>
    {error && <Alert tone="danger">{error}</Alert>}{!history && !error && <Loading label="正在读取版本…" />}
    {history && <ul className="sl-history" aria-label="版本列表">{[...history.revisions].sort((a, b) => b.revision - a.revision).map(item => <li key={item.revision}>
      <Inline className="sl-card-head"><strong>第 {item.revision} 版</strong>{item.current && <StatusChip tone="done">当前</StatusChip>}
        <span className="ds-hint">{item.created_at ? new Date(item.created_at).toLocaleString('zh-CN') : '随平台发布'}</span>
        {history.source !== 'builtin' && <Button size="sm" variant="quiet" onClick={() => void open(item.revision)}>查看这一版</Button>}</Inline>
      <p className="ds-hint">{item.name} · {item.summary}</p>
      {opened?.revision === item.revision && <dl className="sg-kv"><div><dt>英文片段</dt><dd>{opened.definition.prompt.en}</dd></div><div><dt>中文片段</dt><dd>{opened.definition.prompt.zh}</dd></div></dl>}
    </li>)}</ul>}
  </Dialog>;
}

function StacksView({ actions, rules }: { actions: StyleLibraryActions; rules: readonly StylePresetSummary[] }) {
  const [stacks, setStacks] = useState<StyleStackView[] | null>(null), [error, setError] = useState(''), [refresh, setRefresh] = useState(0), [renaming, setRenaming] = useState<StyleStackView | null>(null);
  const [name, setName] = useState(''), [busy, setBusy] = useState(false), ask = useConfirm(), toast = useToast();
  useEffect(() => {
    let live = true;
    actions.listStyleStacks({}).then(result => { if (live) { setStacks(result.stacks); setError(''); } }).catch(cause => { if (live) setError(formatApiError(cause)); });
    return () => { live = false; };
  }, [actions, refresh]);
  const names = useMemo(() => new Map(rules.map(rule => [rule.preset_id, rule.name])), [rules]), archived = useMemo(() => new Set(rules.filter(rule => rule.archived).map(rule => rule.preset_id)), [rules]);
  const remove = async (stack: StyleStackView) => {
    if (busy || !await ask({ title: `删除常用组合「${stack.name}」`, message: '只删除这个组合，里面的预设不受影响。', confirmLabel: '删除', cancelLabel: '取消', tone: 'danger' })) return;
    setBusy(true); setError('');
    try { await actions.deleteStyleStack(stack.stack_id); toast.show(`已删除常用组合「${stack.name}」`, { tone: 'ok' }); setRefresh(value => value + 1); } catch (cause) { setError(formatApiError(cause)); } finally { setBusy(false); }
  };
  const rename = async () => {
    if (!renaming || busy || !name.trim()) return;
    setBusy(true); setError('');
    try {
      await actions.saveStyleStack({ stack_id: renaming.stack_id, name: name.trim(), category: renaming.category, items: renaming.items });
      toast.show('已重命名常用组合', { tone: 'ok' }); setRenaming(null); setRefresh(value => value + 1);
    } catch (cause) { setError(formatApiError(cause)); } finally { setBusy(false); }
  };
  // The Runtime reports an archived member as 'disabled' (it is switched off for new batches too); the preset list knows which of them were archived.
  const reasonOf = (gone: StyleStackView['unavailable'][number]) => gone.reason === 'disabled' && archived.has(gone.preset_id) ? '已归档' : ({ missing: '已不存在', disabled: '已停用', not_applicable: '不适用该类别' })[gone.reason];
  return <>
    <p className="ds-hint">常用组合是一键套用的一组预设。在生成面板里选好预设后，点「存为常用组合」即可保存；这里可以重命名和删除。</p>
    {error && <Alert tone="danger">{error}</Alert>}{!stacks && !error && <Loading label="正在读取常用组合…" />}
    {stacks && stacks.length === 0 && <EmptyState title="还没有常用组合" hint="在生成候选形象时选好预设，点「存为常用组合」。" />}
    <CardGrid className="sl-cards">{stacks?.map(stack => <ContentCard className="sl-card" key={stack.stack_id} aria-label={`常用组合 ${stack.name}`} title={<>{stack.name}</>} badges={<><StatusChip tone="neutral">{ASSET_CATEGORY_LABELS[stack.category]}</StatusChip></>} actions={<Inline><Button size="sm" disabled={busy} onClick={() => { setRenaming(stack); setName(stack.name); }}>重命名</Button><Button size="sm" variant="danger" disabled={busy} onClick={() => void remove(stack)}>删除</Button></Inline>}>


      <ul className="sl-stack-items">{stack.items.map(item => {
        const gone = stack.unavailable.find(entry => entry.preset_id === item.preset_id);
        return <li key={item.preset_id} className={gone ? 'is-gone' : undefined}>{names.get(item.preset_id) ?? item.preset_id}{item.variant_ids?.length ? `（${item.variant_ids.length} 款）` : ''}{gone ? `　${reasonOf(gone)}` : ''}</li>;
      })}</ul>
      {stack.unavailable.length > 0 && <p className="ds-hint">组合里有预设现在用不了，套用时会被跳过或提示。</p>}


</ContentCard>)}</CardGrid>
    {renaming && <Dialog open size="md" title="重命名常用组合" onClose={() => { if (!busy) setRenaming(null); }} footer={<><Button onClick={() => setRenaming(null)} disabled={busy}>取消</Button><Button variant="primary" busy={busy} disabled={!name.trim()} onClick={() => void rename()}>保存名称</Button></>}>
      <Field label="组合名称" hint="最多 24 个字。"><Input maxLength={24} value={name} disabled={busy} onChange={event => setName(event.target.value)} /></Field>
    </Dialog>}
  </>;
}
