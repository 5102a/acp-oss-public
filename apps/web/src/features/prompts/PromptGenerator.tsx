import { useCallback, useEffect, useRef, useState } from 'react';
import type { GeneratedPrompts, PromptGeneratorCatalog, PromptMediaType } from '@acp/contract/system';
import { formatApiError } from '../../runtime-api.ts';
import { promptsApi } from './prompts-api.ts';
import { ContentCard, Stack, Inline, CardGrid, Alert, Button, CopyText, Dialog, Field, Input, Loading, Page, PageHeader, Section, StatusChip, Textarea, ToggleTag, useToast } from '../../design-system/index.ts';
import { PromptReverse } from './PromptReverse.tsx';
import { PromptActions } from './PromptActions.tsx';
import { PromptAssetLibrary } from './PromptAssetLibrary.tsx';
import { PromptBatchSave } from './PromptBatchSave.tsx';
import './prompt-generator.css';

const GROUPS = { person: '人物', scene: '场景', object: '物品', extra: '补充' } as const;
type Group = keyof typeof GROUPS;
const toggle = (values: string[], id: string) => values.includes(id) ? values.filter(value => value !== id) : [...values, id];

export function PromptGenerator() {
  const [catalog, setCatalog] = useState<PromptGeneratorCatalog | null>(null), [loadError, setLoadError] = useState('');
  const [media, setMedia] = useState<PromptMediaType>('image'), [group, setGroup] = useState<Group>('person');
  const [idea, setIdea] = useState(''), [seriesIds, setSeriesIds] = useState<string[]>([]), [tagIds, setTagIds] = useState<string[]>([]), [search, setSearch] = useState('');
  const [randomStyles, setRandomStyles] = useState(false), [count, setCount] = useState('4');
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [result, setResult] = useState<{ fingerprint: string; idea: string; media: PromptMediaType; value: GeneratedPrompts } | null>(null);
  const [reversing, setReversing] = useState(() => new URLSearchParams(location.search).get('view') === 'reverse');
  const [creating, setCreating] = useState(false), [assetPicker, setAssetPicker] = useState(false), [historyRevision, setHistoryRevision] = useState(0);
  const [savedMaterials, setSavedMaterials] = useState<Set<string>>(() => new Set());
  const inFlight = useRef(false), request = useRef({ fingerprint: '', key: '', completed: false }), toast = useToast();
  const saved = useCallback((ids: string[]) => { setSavedMaterials(current => new Set([...current, ...ids])); setHistoryRevision(value => value + 1); }, []);
  const applyPrompt = useCallback((text: string, type: PromptMediaType) => { setIdea(text); setMedia(type); setSeriesIds([]); setTagIds([]); setRandomStyles(false); setCount('1'); setAssetPicker(false); setCreating(true); toast.ok('提示词已作为新输入，可继续修改后生成。'); }, [toast]);
  const fingerprint = JSON.stringify({ media_type: media, idea: idea.trim(), series_ids: [...seriesIds].sort(), tag_ids: [...tagIds].sort(), random_styles: randomStyles, count: randomStyles ? Number(count) : 1 });
  const load = async () => {
    setLoadError('');
    try { setCatalog(await promptsApi.getPromptGeneratorCatalog()); }
    catch (cause) { setLoadError(formatApiError(cause)); }
  };
  useEffect(() => { void load(); }, []);
  const generate = async (newBatch = false) => {
    if (inFlight.current || !idea.trim()) return;
    inFlight.current = true; setBusy(true); setError('');
    if (request.current.fingerprint !== fingerprint || randomStyles && (newBatch || request.current.completed)) request.current = { fingerprint, key: crypto.randomUUID(), completed: false };
    try {
      const value = await promptsApi.generatePrompts({ media_type: media, idea: idea.trim(), series_ids: seriesIds, tag_ids: tagIds, random_styles: randomStyles, count: randomStyles ? Number(count) : 1, idempotency_key: request.current.key });
      request.current.completed = value.state === 'succeeded';
      setResult({ fingerprint, idea: idea.trim(), media, value }); setHistoryRevision(value => value + 1);
    } catch (cause) { setError(formatApiError(cause)); }
    finally { inFlight.current = false; setBusy(false); }
  };
  const tags = catalog?.tags.filter(tag => tag.media_types.includes(media)) ?? [];
  const visibleTags = tags.filter(tag => !tag.id.startsWith('reference.') && tag.group === group && (!seriesIds.length || !tag.series_ids.length || randomStyles && catalog?.random_style_ids.includes(tag.id) || tag.series_ids.some(id => seriesIds.includes(id)))
    && (!search.trim() || `${tag.name} ${tag.dimension} ${tag.description}`.includes(search.trim())));
  const dimensions = [...new Set(visibleTags.map(tag => tag.dimension))];
  const selectedTags = tags.filter(tag => tagIds.includes(tag.id));
  const allStyles = tags.filter(tag => catalog?.random_style_ids.includes(tag.id));
  const selectedStyles = allStyles.filter(tag => tagIds.includes(tag.id)), stylePool = selectedStyles.length ? selectedStyles : allStyles;
  const referenceStyles = tags.filter(tag => tag.id.startsWith('reference.')), selectedReferences = referenceStyles.filter(tag => tagIds.includes(tag.id));
  const styleValid = randomStyles || selectedReferences.length <= 1 && !(selectedReferences.length && selectedStyles.some(tag => tag.id.startsWith('style:')));
  const countValid = !randomStyles || Number.isInteger(Number(count)) && Number(count) >= 1 && Number(count) <= Math.min(12, stylePool.length);
  const total = (seriesIds.length || 1) * (randomStyles ? Number(count) || 0 : 1);
  const stale = result && result.fingerprint !== fingerprint;

  return <Page className="pg-page"><Stack>
    <PageHeader title="提示词生成器" actions={<><Button variant="primary" icon="plus" onClick={() => setCreating(true)}>新建提示词</Button><Button disabled={busy} onClick={() => setReversing(true)}>提示词反推</Button><Button disabled={busy} onClick={() => setAssetPicker(true)}>选择提示词资产</Button></>} />
    <PromptAssetLibrary history revision={historyRevision} onApply={applyPrompt} onRefine={applyPrompt} onSaved={saved} />
    {reversing && <PromptReverse onClose={() => setReversing(false)} onCompleted={() => setHistoryRevision(value => value + 1)} />}
    {creating && <Dialog open size="large" className="pg-create" title="生成提示词" closeOnEscape={false} onClose={() => { if (!busy) setCreating(false); }}>
    {loadError && <Alert tone="danger">{loadError} <Button onClick={() => void load()}>重新读取词库</Button></Alert>}
    {!catalog && !loadError && <Loading block label="正在读取词库…" />}
    {catalog && <>
      <Section title="创作方向" description="选择类型、系列与生成方式。随机风格可为每个系列生成多套；未选系列时自由创作。">
        <Inline className="pg-tags" role="group" aria-label="生成类型">{catalog.models.map(model => <ToggleTag key={model.media_type} pressed={media === model.media_type} disabled={busy}
          onPressedChange={pressed => { if (pressed) { setMedia(model.media_type); setTagIds([]); setSearch(''); setGroup('person'); } }}>{model.label}</ToggleTag>)}</Inline>
        <Field label="一句想法" required hint={media === 'music' ? '写清主题和听感方向，生成时会把声线、节奏、配器和段落发展写具体；这里只生成风格描述。' : '写清你想表现的人、事或物。默认人物为年轻好看的成年人；生成时会把外貌、动作、材质和光线写具体。'}>
          <Textarea rows={4} maxLength={30000} value={idea} disabled={busy} onChange={event => setIdea(event.target.value)} placeholder={media === 'music' ? '例如：写一首关于下班后独自散步的温暖流行歌' : '例如：一位年轻成年女性在傍晚的街角等朋友，微风吹动发梢'} />
        </Field>
        <Inline className="pg-tags" role="group" aria-label="创作系列">{catalog.series.map(series => <ToggleTag key={series.id} pressed={seriesIds.includes(series.id)} disabled={busy || !seriesIds.includes(series.id) && seriesIds.length >= 20}
          title={series.description} onPressedChange={() => setSeriesIds(toggle(seriesIds, series.id))}>{series.name}</ToggleTag>)}</Inline>
        {seriesIds.length >= 20 && <p>每批最多选择20个系列，可分批覆盖其余系列。</p>}
        {seriesIds.length > 0 && <Button size="sm" variant="quiet" disabled={busy} onClick={() => setSeriesIds([])}>清除系列</Button>}
        <Inline className="pg-tags" role="group" aria-label="提示词生成方式">
          <ToggleTag pressed={!randomStyles} disabled={busy} onPressedChange={() => setRandomStyles(false)}>按所选词条</ToggleTag>
          <ToggleTag pressed={randomStyles} disabled={busy} onPressedChange={() => setRandomStyles(true)}>随机风格</ToggleTag>
        </Inline>
        {randomStyles && <><Inline className="pg-actions"><Field label="每个系列套数" hint={`可选 1–${Math.min(12, stylePool.length)} 套，每套对应一种不重复的风格。`}>
          <Input type="number" min={1} max={Math.min(12, stylePool.length)} step={1} value={count} disabled={busy} onChange={event => setCount(event.target.value)} />
        </Field></Inline><p>勾选画风（含参考图预设）或曲风词条可限定随机范围；未勾选时从全部可用风格中抽取。其他所选词条用于每套提示词。</p>
          <p>当前随机范围：{stylePool.map(style => style.name).join("、") || "暂无可用风格"}。共生成 {countValid ? total : "—"} 套。</p></>}
      </Section>
      {referenceStyles.length > 0 && <Section title="参考图画风" description="这8套预设保存参考图的成像特点：媒介、体积、肤质呈现、光照、色彩与透视。服装和场景另外在词库选择。">
        <Inline className="pg-tags" role="group" aria-label="参考图画风">{referenceStyles.map((tag, index) => <ToggleTag key={tag.id} pressed={tagIds.includes(tag.id)} disabled={busy || !tagIds.includes(tag.id) && tagIds.length >= 32}
          title={tag.description} onPressedChange={() => setTagIds(toggle(tagIds, tag.id))}>{`图${index + 1} · ${tag.name}`}</ToggleTag>)}</Inline>
        <p>单套选一种画风；多选后开启“随机风格”，每套分别使用一种。选中全部8种并设8套可逐套覆盖参考画风。可组合妆发、服装、场景和布光词条。</p>
        {!styleValid && <Alert tone="warn">参考画风自带媒介：请单选一种并取消其他媒介预设，或开启随机风格分别生成。</Alert>}
        <details><summary>查看8张参考图的画风拆解</summary>{referenceStyles.map((tag, index) => <p key={tag.id}><strong>{`图${index + 1} · ${tag.name}：`}</strong>{tag.description}</p>)}</details>
      </Section>}
      <Section title="词库" description={media === 'music' ? '人物声线 → 乐器 → 曲风与律动。词条可跨分类组合。' : '人物 → 场景 → 物品 → 补充。词条可跨分类组合，选中系列后优先显示相关词条。'}>
        <Inline className="pg-tags" role="group" aria-label="词库分类">{(Object.entries(GROUPS) as [Group, string][]).filter(([id]) => tags.some(tag => tag.group === id)).map(([id, label]) => <ToggleTag key={id} pressed={group === id}
          disabled={busy} onPressedChange={() => setGroup(id)}>{media === 'music' && id === 'person' ? '人物声线' : media === 'music' && id === 'object' ? '乐器' : label}</ToggleTag>)}</Inline>
        <Field label="搜索词条"><Input value={search} disabled={busy} onChange={event => setSearch(event.target.value)} placeholder={media === 'music' ? '搜索声线、乐器、曲风、节奏…' : '搜索外貌、发型、穿搭、动作、材质…'} /></Field>
        <div className="pg-library">{dimensions.map(dimension => <div key={dimension} className="pg-dimension"><h3>{dimension}</h3>
          <Inline className="pg-tags">{visibleTags.filter(tag => tag.dimension === dimension).map(tag => <ToggleTag key={tag.id} pressed={tagIds.includes(tag.id)} title={tag.description}
            disabled={busy || !tagIds.includes(tag.id) && tagIds.length >= 32} onPressedChange={() => setTagIds(toggle(tagIds, tag.id))}>{tag.name}</ToggleTag>)}</Inline></div>)}
          {!visibleTags.length && <p>此分类暂无匹配词条，可以切换分类或清除搜索。</p>}</div>
        {selectedTags.length > 0 && <div className="pg-selection"><h3>已选词条 · {selectedTags.length}</h3><Inline className="pg-tags" aria-label="已选词条">{selectedTags.map(tag => <ToggleTag key={tag.id} pressed disabled={busy}
          aria-label={`移除${tag.name}`} title={tag.description} onPressedChange={() => setTagIds(tagIds.filter(id => id !== tag.id))}>{tag.name}</ToggleTag>)}
          <Button size="sm" variant="quiet" disabled={busy} onClick={() => setTagIds([])}>清除词条</Button></Inline>
          <details><summary>查看所选词条的具体描述</summary>{selectedTags.map(tag => <p key={tag.id}><strong>{tag.name}：</strong>{tag.description}</p>)}</details></div>}
      </Section>
      <Inline className="pg-actions"><Button variant="primary" busy={busy} disabled={busy || !idea.trim() || !countValid || !styleValid} onClick={() => void generate()}>{randomStyles ? "随机生成" : "生成"} {countValid ? total : "—"} 套提示词</Button>
        {randomStyles && result?.value.state === 'failed' && <Button disabled={busy || !idea.trim() || !countValid || !styleValid} onClick={() => void generate(true)}>重新随机一批</Button>}
        <p>每套均经过去重、重排、润色和细节增强，有 LLM 用量。这里只生成文字。</p></Inline>
      {busy && <p role="status">正在按系列构思并增强提示词，请保留页面…</p>}
      {error && <Alert tone="danger">{error}；输入已保留。再次提交相同输入会核对原请求。</Alert>}
      {stale && <Alert tone="warn">想法、类型、套数或选词已变化，下面保留的是上次结果。</Alert>}
      {result && <Section title="最终提示词" description={`${result.value.results.filter(item => item.enhancement).length} 套完成 · ${result.value.results.filter(item => item.error).length} 套失败`}>
        <PromptBatchSave materialIds={result.value.results.flatMap(item => item.enhancement && item.material_id && !savedMaterials.has(item.material_id) ? [item.material_id] : [])} label="保存本批成功结果为资产" disabled={busy} onSaved={saved} />
        <CardGrid className="pg-results">{result.value.results.map(item => <ContentCard key={`${item.series_id ?? 'general'}:${item.variant_index}`} className="pg-result" title={<>{item.series_name}{item.style && ` · ${item.style.name} · 第${item.variant_index}套`}</>} badges={<StatusChip tone={item.enhancement ? 'done' : 'fail'}>{item.enhancement?.model ?? '生成失败'}</StatusChip>} actions={item.enhancement && <><Inline className="pg-actions"><CopyText text={item.enhancement.prompt} onCopyFailed={() => toast.error('复制失败，请选择文本手动复制。')}>复制提示词</CopyText>
              <span>{item.enhancement.cache_hit ? '复用增强结果 · 本次未新增调用' : '已完成模型适配与增强'}</span></Inline>
<PromptActions key={item.enhancement.enhancement_id} isAsset={Boolean(item.material_id && savedMaterials.has(item.material_id))}
              source={item.material_id && savedMaterials.has(item.material_id) ? { materialId: item.material_id } : { projectId: result.value.project_id, enhancementId: item.enhancement.enhancement_id }}
              prompt={item.enhancement.prompt} name={[item.series_name, item.style?.name].filter(Boolean).join(' · ')} mediaType={result.media} disabled={busy} onUse={applyPrompt} onSaved={() => saved(item.material_id ? [item.material_id] : [])} /></>}>


          {item.error && <Alert tone="danger">{item.error.message}。{item.error.fix}</Alert>}
          {item.enhancement && <Field label={`${item.series_name}${item.style ? ` · ${item.style.name}` : ""}最终提示词`}><Textarea readOnly rows={10} value={item.enhancement.prompt} /></Field>}
          <details><summary>原始想法与增强记录</summary><p>{item.enhancement?.original_prompt ?? result.idea}</p>
            <p>增强编号：{item.enhancement?.enhancement_id ?? item.error?.enhancement_id ?? '未创建增强调用'}</p>
            {item.enhancement && <p>文本模型：{item.enhancement.text_model ?? '回执未报告'} · 本次调用 {item.enhancement.model_calls} 次 · {item.enhancement.actual_cost === null ? '实际费用未回传' : `实际费用 ${item.enhancement.actual_cost}`}</p>}</details>

</ContentCard>)}</CardGrid>
      </Section>}
    </>}
    </Dialog>}
    {assetPicker && <Dialog open closeOnOverlay size="large" title="选择提示词资产" onClose={() => setAssetPicker(false)}><PromptAssetLibrary onApply={applyPrompt} onRefine={applyPrompt} /></Dialog>}
  </Stack></Page>;
}
