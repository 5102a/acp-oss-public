import { useEffect, useMemo, useRef, useState } from 'react';
import { ASSET_GENERATION_CONFIG, SINGER_CANDIDATE_MIN, SINGER_CANDIDATE_SIZES, describeStyleConflicts, type AssetGenerationView, type GenerateAssetCandidatesInput, type CandidatePreferenceInput, type CandidatePreferenceResult, type CandidateTag, type StylePresetListQuery, type StylePresetListResponse, type StyleResolution, type StyleResolveInput, type StyleStackView, type StylePresetExampleList } from '@acp/contract/assets';
import { ExecutionProgressTasks } from '../tasks/ExecutionProgress.tsx';
import { CandidateReview } from './CandidateReview.tsx';
import { Toolbar, Alert, Button, Card, Field, Input, Section, Select, Steps, Tabs, Textarea, ToggleTag, useConfirm } from '../../design-system/index.ts';
import { StylePresetPicker } from './StylePresetPicker.tsx';
import { StyleDraftDialog } from './StyleDraftDialog.tsx';
import { knownVariantPicks, recordedVariantPicks, type VariantPicks } from './candidate-variant-picks.ts';
import { carriedNotices, carriedSelection, castingReplaced, confirmationLines, costText, droppedText, enhancementLabel, resolveSelection, selectionOf, updatedText } from './style-picker-model.ts';
import type { StylePanelActions } from './style-library-actions.ts';
import { failureText } from '../mv/mv-model.ts';
import '../singers/singers.css';

type WizardStep = 'spec' | 'style' | 'brief' | 'confirm';
const WIZARD_STEPS: ReadonlyArray<{ value: WizardStep; label: string; lead: string; missing: string }> = [
  { value: 'spec', label: '规格', lead: '先定出什么形状、出几张。', missing: '先选画幅并填好数量' },
  { value: 'style', label: '风格', lead: '可选：叠加风格预设，不选也能生成。', missing: '先解决风格冲突' },
  { value: 'brief', label: '描述', lead: '写下想要的感觉，可加偏好特征和补充说明。', missing: '先写想要的风格与感觉' },
  { value: 'confirm', label: '确认生成', lead: '核对本次设置，确认后才提交生成。', missing: '' },
];
const ASPECT_TEXT = { '9:16': '9:16 竖版', '1:1': '1:1 方形', '16:9': '16:9 横版' } as const;

export type CandidateGeneratorActions = {
  onGenerate: (input: typeof GenerateAssetCandidatesInput._input) => Promise<unknown>;
  onAnalyze: (input: CandidatePreferenceInput) => Promise<CandidatePreferenceResult>;
  onPick: (materialId: string) => Promise<unknown>;
  /** 风格预设库 (read-only). Without them the panel generates exactly as before, with no preset card. */
  onListStylePresets?: (query: { category: AssetGenerationView['category']; include_disabled?: StylePresetListQuery['include_disabled'] }) => Promise<StylePresetListResponse>;
  onResolveStylePresets?: (input: StyleResolveInput) => Promise<StyleResolution>;
  /** 风格示例图 (read-only); without it, or with none set, the presets show as text tags. */
  onListStylePresetExamples?: (query: { category: AssetGenerationView['category'] }) => Promise<StylePresetExampleList>;
  /** The write side (phase 2): saving a preset, the AI draft, the 常用组合. Without it the preset card has no stack row and no 「存为风格预设」. */
  styleActions?: StylePanelActions;
};
export function CandidateGenerator({ asset, onGenerate, onAnalyze, onPick, onListStylePresets, onResolveStylePresets, onListStylePresetExamples, styleActions, onChanged, onNotice }: CandidateGeneratorActions & {
  asset: AssetGenerationView; onChanged: () => void; onNotice: (tone: 'ok', text: string) => void;
}) {
  const config = ASSET_GENERATION_CONFIG[asset.category], askConfirm = useConfirm();
  const [busy, setBusy] = useState(false), [pickError, setPickError] = useState<string | null>(null);
  const run = async (action: () => Promise<unknown>) => {
    if (busy) return { ok: false as const, error: new Error('上一个操作还在进行') };
    setBusy(true);
    try { await action(); return { ok: true as const }; }
    catch (error) { return { ok: false as const, error }; }
    finally { setBusy(false); }
  };
  const [brief, setBrief] = useState(asset.generation?.output_purpose === 'debug' ? asset.appearance_brief : asset.generation?.appearance_brief ?? asset.appearance_brief);
  const [aspect, setAspect] = useState<'' | '9:16' | '16:9' | '1:1'>(asset.generation?.aspect ?? '');
  const previousCount = (asset.generation?.total ?? 4) / (asset.generation?.copies_per_prompt ?? 1);
  const [copiesInput, setCopiesInput] = useState(String(asset.generation?.copies_per_prompt ?? 1));
  const [countInput, setCountInput] = useState(String(previousCount));
  const [customCount, setCustomCount] = useState(previousCount > 10);
  const count = Number(countInput), copies = Number(copiesInput), validCount = Number.isSafeInteger(count) && count >= SINGER_CANDIDATE_MIN && Number.isInteger(copies) && copies >= 1 && copies <= 12 && Number.isSafeInteger(count * copies);
  const size = aspect ? SINGER_CANDIDATE_SIZES[aspect] : null;
  const requestKey = useRef<string | null>(null);
  const requestSignature = useRef('');
  const generating = ['preparing', 'running'].includes(asset.generation?.status ?? '');
  const rows = asset.candidate_set?.candidates ?? [];
  const [features, setFeatures] = useState<CandidateTag[]>(asset.generation?.preference_features ?? []);
  const [featureOptions, setFeatureOptions] = useState<CandidateTag[]>(asset.generation?.preference_features ?? []);
  const [guidance, setGuidance] = useState(asset.generation?.guidance_note ?? '');
  // 风格预设 (replaces the old 真人质感 checkbox, which is now the skin preset): the last batch's choice is kept for the next one.
  const person = asset.category === 'person', [styleIds, setStyleIds] = useState<string[]>(() => carriedSelection(asset.generation, asset.category)), carried = useRef(styleIds.length > 0);
  const [styleRules, setStyleRules] = useState<StylePresetListResponse['presets'] | null>(onListStylePresets ? null : []), [styleError, setStyleError] = useState<string | null>(null), [styleDropped, setStyleDropped] = useState<string[]>([]), [styleUpdated, setStyleUpdated] = useState<string[]>([]);
  // The style subsets of the last batch start as recorded, then follow the preset list once it is read (the list drops what a newer version of a preset no longer has).
  const [variantPicks, setVariantPicks] = useState<VariantPicks>(() => recordedVariantPicks(asset.generation)), variantsSeeded = useRef(false);
  const [stacks, setStacks] = useState<StyleStackView[] | null>(null), [libraryRevision, setLibraryRevision] = useState(0), [drafting, setDrafting] = useState(false);
  const [stylePreview, setStylePreview] = useState<StyleResolution['preview'] | null>(null);
  const enhancement = asset.generation?.enhancement, enhancingText = generating && enhancement && asset.generation?.completed === asset.generation?.total ? `${enhancementLabel(asset.generation)} ${enhancement.completed}/${enhancement.total}` : null;
  const [extracting, setExtracting] = useState(false), [extractError, setExtractError] = useState('');
  const [step, setStep] = useState<WizardStep>('spec'), [visited, setVisited] = useState<WizardStep[]>(['spec']), [editing, setEditing] = useState(false);
  const wizardTop = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!onListStylePresets) return;
    let live = true;
    // The list includes the switched-off and archived presets so the notice can name what the last batch used; the picker itself only offers the active ones.
    onListStylePresets({ category: asset.category, include_disabled: 'true' }).then(list => {
      if (!live) return;
      const notices = carriedNotices(asset.generation, asset.category, list.presets), usable = new Set(notices.kept);
      setStyleRules(list.presets.filter(rule => rule.status === 'active' && !rule.disabled && !rule.archived)); setStyleError(null);
      setStyleDropped(droppedText(notices.dropped)); setStyleUpdated(updatedText(notices.updated));
      if (notices.dropped.length) { setStyleIds(ids => ids.filter(id => usable.has(id) || !notices.dropped.some(item => item.id === id))); requestKey.current = null; }
      // The first read replaces the recorded subsets with the ones that still exist; a later read (after the library changed) only drops what the list no longer has. The request signature follows the picks.
      const seeded = variantsSeeded.current; variantsSeeded.current = true;
      setVariantPicks(current => seeded ? knownVariantPicks(current, list.presets) : notices.variants);
    }).catch(cause => { if (live) { setStyleRules([]); setStyleError(failureText('风格预设暂时读取不到', cause)); } });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [asset.category, libraryRevision]);
  useEffect(() => {
    if (!styleActions) return;
    let live = true;
    styleActions.listStyleStacks({ category: asset.category }).then(result => { if (live) setStacks(result.stacks); }).catch(() => { if (live) setStacks([]); });
    return () => { live = false; };
  }, [styleActions, asset.category, libraryRevision]);
  const [examples, setExamples] = useState<StylePresetExampleList['examples'] | null>(null);
  useEffect(() => {
    if (!onListStylePresetExamples) return;
    let live = true;
    // A failed read only hides the pictures: the presets still show as text tags.
    onListStylePresetExamples({ category: asset.category }).then(result => { if (live) setExamples(result.examples); }).catch(() => { if (live) setExamples([]); });
    return () => { live = false; };
  }, [onListStylePresetExamples, asset.category]);
  const extraction = useRef(0);
  useEffect(() => { extraction.current++; setExtracting(false); setExtractError(''); return () => { extraction.current++; }; }, [asset.candidate_set?.set_id]);
  const selected = (tag: CandidateTag) => features.some(item => item.dimension === tag.dimension && item.value === tag.value);
  const extract = async () => {
    if (!rows.length || busy || generating || extracting) return;
    const ticket = ++extraction.current;
    setExtracting(true); setExtractError('');
    const sample = rows.length <= 8 ? rows : Array.from({ length: 8 }, (_, i) => rows[Math.round(i * (rows.length - 1) / 7)]!);
    try {
      const result = await onAnalyze({ set_id: asset.candidate_set!.set_id, material_ids: sample.map(item => item.material_id) });
      if (ticket !== extraction.current) return;
      const options = [...features, ...result.features.map(({ dimension, value }) => ({ dimension, value }))];
      setFeatureOptions(options.filter((item, index) => options.findIndex(other => other.dimension === item.dimension && other.value === item.value) === index));
    } catch (cause) { if (ticket === extraction.current) setExtractError(failureText('特征提取暂未完成', cause)); }
    finally { if (ticket === extraction.current) setExtracting(false); }
  };
  const generate = async (references?: CandidatePreferenceInput, extra = '') => {
    if (!brief.trim() || generating || extracting || !validCount) return;
    const prompt = brief.trim(), requestedCount = count, requestedTotal = count * copies, requestedAspect = references ? asset.candidate_set!.aspect : aspect;
    if (!requestedAspect) return;
    // The continuation's 补充提示词 joins this round's guidance (the newest wish last); the guidance field above keeps what the user set there.
    const roundGuidance = [guidance.trim(), extra.trim()].filter(Boolean).join('\n').slice(0, 1000);
    const rules = styleRules ?? [], context = { category: asset.category, count: requestedCount, reference: Boolean(references), guidance: roundGuidance, features, variants: variantPicks };
    const resolution = resolveSelection(rules, styleIds, context);
    // Without the preset list (still loading, or it failed) a carried selection cannot be judged here: the Runtime checks it and refuses a bad one with a 422 (review 2026-11-08).
    if (!resolution.ok && styleRules !== null && !styleError) { const { message, fix } = describeStyleConflicts(resolution); setPickError(`${message}。${fix}`); return; }
    const signature = JSON.stringify({ prompt, requestedCount, copies, requestedAspect, references, features, guidance: roundGuidance, styles: selectionOf(styleIds, variantPicks) });
    if (signature !== requestSignature.current) { requestKey.current = null; requestSignature.current = signature; }
    const sure = await askConfirm({ title: references ? '沿所选图片继续设计' : '生成候选形象',
      message: `${references ? `使用 Krea 2 文生图，按所选 ${references.material_ids.length} 张图片的整体风格方向重新生成（设计模型实际读取这些图片，写成新的提示词）；每张换新的种子和不同的人物形象，不在原图上编辑，约 200 万像素（${SINGER_CANDIDATE_SIZES[requestedAspect].width}×${SINGER_CANDIDATE_SIZES[requestedAspect].height}）。` : `使用 Krea 2 在同一风格内设计完整形象，默认约 200 万像素（${size!.width}×${size!.height}）。`}\n本次生成 ${requestedCount} 个设计 × ${copies} 份，共 ${requestedTotal} 张 ${requestedAspect} ${config.label}候选。每个设计的各份保持同一最终提示词，仅改变种子。\n你的方向：${prompt}\n特征点：${features.length ? features.map(item => `${item.dimension}：${item.value}`).join('；') : '未选择'}\n补充说明：${roundGuidance || '未填写'}\n${confirmationLines(rules, resolution).map(line => `${line}\n`).join('')}${(styleRules === null || styleError) && styleIds.length ? `风格预设：沿用上一批的 ${styleIds.length} 个（预设列表暂时读取不到，提交时由服务端核对）。\n` : ''}${person && !castingReplaced(rules, styleIds) ? '强调个体辨识度和协调感，允许微瑕与轻微不对称；保持所选画风，避免磨皮、模板脸和僵硬表情。\n' : ''}整体设计使用 Agent 设置中的模型，会产生 API 用量。将提交 ${requestedTotal} 张云端图片请求，费用以实际账单为准；原候选保留到新批次全部成功。`,
      confirmLabel: `确认生成 ${requestedTotal} 张`, cancelLabel: '取消' });
    if (!sure) return;
    requestKey.current ??= crypto.randomUUID();
    setPickError(null);
    const result = await run(() => onGenerate({ appearance_brief: prompt, aspect: requestedAspect, idempotency_key: requestKey.current!, count: requestedCount, copies_per_prompt: copies, creative_mode: 'style', preference_features: features, guidance_note: roundGuidance, ...(styleIds.length ? { style_presets: selectionOf(styleIds, variantPicks) } : {}), ...(references ? { reference_selection: references } : {}) }));
    if (result.ok) { requestKey.current = null; setEditing(false); setStep('spec'); onNotice('ok', '候选生成已开始，可以离开页面，进度会自动更新'); onChanged(); }
    else setPickError(failureText('候选生成未能开始', result.error));
  };
  const pick = async (materialId: string, label: string) => {
    setPickError(null);
    const result = await run(() => onPick(materialId));
    if (result.ok) { onNotice("ok", `已确认「${asset.name}」的形象（${label}）：已选入资产库`); onChanged(); } else setPickError(failureText("确认资产形象没有记录成功", result.error));
  };
  const stylePickerContext = useMemo(() => ({ category: asset.category, count: validCount ? count : 1, reference: false, guidance: guidance.trim(), features, variants: variantPicks }), [asset.category, validCount, count, guidance, features, variantPicks]);
  useEffect(() => {
    // The Runtime's text preview (which styles the first candidates would wear); it never calls a model, so a short delay is enough. A failed preview only hides the preview.
    if (!onResolveStylePresets || !styleRules?.length || !styleIds.length) { setStylePreview(null); return; }
    let live = true;
    const timer = setTimeout(() => {
      onResolveStylePresets({ category: asset.category, count: validCount ? count : 1, style_presets: selectionOf(styleIds, variantPicks), mode: 'style', reference: false })
        .then(result => { if (live) setStylePreview(result.preview ?? null); }).catch(() => { if (live) setStylePreview(null); });
    }, 300);
    return () => { live = false; clearTimeout(timer); };
  }, [onResolveStylePresets, styleRules, styleIds, variantPicks, asset.category, validCount, count]);
  // 分步生成（用户 2026-11-08）：规格 → 风格 → 描述 → 确认，一屏一步，可上一步／下一步，也能点步骤条回到做完的步骤。
  const rulesNow = styleRules ?? [];
  const resolutionNow = useMemo(() => styleRules && styleIds.length ? resolveSelection(styleRules, styleIds, stylePickerContext) : null, [styleRules, styleIds, stylePickerContext]);
  const specReady = Boolean(aspect) && validCount, styleReady = !resolutionNow || resolutionNow.ok || styleRules === null || Boolean(styleError), briefReady = Boolean(brief.trim());
  const ready: Record<WizardStep, boolean> = { spec: specReady, style: styleReady, brief: briefReady, confirm: specReady && styleReady && briefReady };
  const blockedBy = (target: WizardStep) => WIZARD_STEPS.slice(0, WIZARD_STEPS.findIndex(item => item.value === target)).find(item => !ready[item.value]);
  const go = (target: WizardStep) => { if (blockedBy(target)) return; goStep(target); setVisited(items => items.includes(target) ? items : [...items, target]); };
  // Focus follows the user's own moves only (a step change, opening or folding the steps), never the first render of the page (review 2026-11-08).
  const focusTarget = useRef<'wizard' | 'again' | null>(null), againButton = useRef<HTMLButtonElement>(null);
  const goStep = (target: WizardStep) => { focusTarget.current = 'wizard'; setStep(target); };
  useEffect(() => {
    const target = focusTarget.current; focusTarget.current = null;
    if (target === 'wizard') { wizardTop.current?.scrollIntoView?.({ block: 'nearest' }); wizardTop.current?.focus({ preventScroll: true }); }
    else if (target === 'again') againButton.current?.focus();
  }, [step, editing]);
  const stepIndex = WIZARD_STEPS.findIndex(item => item.value === step), next = WIZARD_STEPS[stepIndex + 1], previous = WIZARD_STEPS[stepIndex - 1];
  const styleNames = styleIds.map(id => rulesNow.find(rule => rule.preset_id === id)?.name ?? id);
  const specText = `${aspect ? ASPECT_TEXT[aspect] : '未选画幅'} · ${validCount ? `${count} 个设计 × ${copies} 份` : '数量待填'}`;
  const summaries: Record<WizardStep, string> = { spec: specText, style: styleNames.length ? styleNames.join('、') : '不加风格', brief: brief.trim() ? brief.trim().slice(0, 18) + (brief.trim().length > 18 ? '…' : '') : '', confirm: '' };
  const showWizard = !asset.picked_material_id && !generating && (editing || rows.length === 0);
  return <>
    {!asset.picked_material_id && !showWizard && <Section level={3} title="生成候选形象" className="sg-section">
      {generating && <p className="ds-hint" role="status">{asset.generation?.status === 'preparing' ? '正在设计完整形象并准备候选' : `正在生成 ${asset.generation?.total} 张候选`}{enhancingText ? `（${enhancingText}）` : ''}；完成后自动更新，无需重复提交，可以离开页面。</p>}
      {!generating && <div className="sg-wizard-again"><p className="ds-hint">上一批：{specText} · {summaries.style}。</p>
        <Button ref={againButton} icon="rotateCw" onClick={() => { focusTarget.current = 'wizard'; setEditing(true); setStep('spec'); }}>调整设置，再生成一批</Button></div>}
      {asset.generation?.error && <Alert tone="warn">{asset.generation.error} 原候选仍保留。</Alert>}
    </Section>}
    {showWizard && <Section level={3} title="生成候选形象" className="sg-section sg-wizard">
      <Steps aria-label="生成步骤" current={step} done={WIZARD_STEPS.filter(item => item.value !== step && visited.includes(item.value) && ready[item.value]).map(item => item.value)}
        onSelect={value => go(value as WizardStep)}
        items={WIZARD_STEPS.map(item => { const blocker = blockedBy(item.value); return { value: item.value, label: item.label, summary: visited.includes(item.value) && item.value !== step ? summaries[item.value] : undefined,
          disabled: Boolean(blocker), title: blocker ? `先完成「${blocker.label}」` : undefined }; })} />
      <div ref={wizardTop} tabIndex={-1} className="sg-wizard-body" role="group" aria-label={`第 ${stepIndex + 1} 步：${WIZARD_STEPS[stepIndex]!.label}`}>
      <p className="sg-wizard-lead">{WIZARD_STEPS[stepIndex]!.lead}</p>
      {step === 'spec' && <>
        <Field label="候选画幅" hint="决定每张图的形状；同一批统一画幅。">
          <Tabs aria-label="候选画幅" value={aspect} onChange={value => { setAspect(value as typeof aspect); requestKey.current = null; }}
            items={(['9:16', '1:1', '16:9'] as const).map(value => ({ value, label: <><span className={`sg-aspect-shape is-${value.replace(':', '-')}`} aria-hidden="true" />{ASPECT_TEXT[value]}</> }))} />
        </Field>
        <Toolbar className="sg-generation-actions">
          <Field label="设计数量"><Select value={customCount ? 'custom' : countInput} disabled={busy} onValueChange={value => { setCustomCount(value === 'custom'); if (value !== 'custom') setCountInput(String(value)); requestKey.current = null; }}>
            {Array.from({ length: 10 }, (_, index) => index + 1).map(value => <option key={value} value={String(value)}>{value} 张</option>)}
            <option value="custom">自定义</option>
          </Select></Field>
          {customCount && <Field label="自定义数量" error={!validCount ? '请输入正整数' : undefined}>
            <Input type="number" min={SINGER_CANDIDATE_MIN} step={1} placeholder="正整数" value={countInput} disabled={busy} onChange={event => { setCountInput(event.target.value); requestKey.current = null; }} />
          </Field>}
        </Toolbar>
        <Field label="每个设计生成份数" hint={validCount ? '每份使用相同最终提示词、不同种子，共生成 ' + count * copies + ' 张图片。' : '填写1到12的整数。'}>
          <Input type="number" min={1} max={12} step={1} value={copiesInput} disabled={busy} onChange={event => { setCopiesInput(event.target.value); requestKey.current = null; }} />
        </Field>
        <Card variant="block" aria-label="清晰度与模型" className="sg-wizard-facts">
          <p><strong>清晰度</strong>　快速预览 1080P{size ? `（${size.width}×${size.height}）` : ''}</p>
          <p><strong>模型</strong>　Krea 2 文生图</p>
          <p className="ds-hint">1080P 快速预览；确认后可在预览里超分或生成 2K（另行确认费用）。超出并发的任务自动排队。</p>
        </Card>
      </>}
      {step === 'style' && <>
        {onListStylePresets ? <StylePresetPicker category={asset.category} rules={styleRules} loadError={styleError} selected={styleIds} disabled={busy || generating} preview={stylePreview} carried={carried.current} dropped={styleDropped}
        context={stylePickerContext} onChange={ids => { setStyleIds(ids); carried.current = false; requestKey.current = null; }} updated={styleUpdated}
        variants={variantPicks} onVariantsChange={next => { setVariantPicks(next); requestKey.current = null; }} stacks={styleActions ? stacks : null} examples={examples}
        onSaveStack={styleActions ? async name => {
          await styleActions.saveStyleStack({ name, category: asset.category, items: selectionOf(styleIds, variantPicks) });
          setLibraryRevision(value => value + 1); onNotice('ok', `已存为常用组合「${name}」`);
        } : undefined} /> : <p className="ds-hint">这里暂时没有风格预设，直接下一步即可。</p>}
      </>}
      {step === 'brief' && <>
      <Field label="想要的风格与感觉" hint={`${config.hint} 给大方向即可，具体外貌、妆发与搭配由系统整体设计；同批保持统一画风。`}>
        <Textarea value={brief} maxLength={1000} disabled={busy} onChange={event => { setBrief(event.target.value); requestKey.current = null; }} />
      </Field>
      <p className="ds-hint">{person && castingReplaced(rulesNow, styleIds) ? '每张是完整协调的原创人物，按所选皮肤质感生成。' : person ? '每张是完整协调的原创人物，追求辨识度，允许微瑕和自然的不对称；不强行添加痣、疤痕或疲惫感。' : '每张是完整协调的设计，保留具体风格与自然细节。'}先找方向，再勾选喜欢的图继续收敛，无需拆分特征。</p>
      <Card variant="block" aria-label="偏好特征（用于下一批）">
        <Toolbar className="sg-review-toolbar"><strong>偏好特征（用于下一批） · {features.length} 项</strong>
          {rows.length > 0 && <Button size="sm" busy={extracting} disabled={busy || generating || extracting} onClick={() => void extract()}>提取本批特征点</Button>}
          {styleActions && <Button size="sm" disabled={busy || generating || extracting || !features.length} title="把选中的特征点交给 AI，起草成可复用的风格预设" onClick={() => setDrafting(true)}>存为风格预设</Button>}
          <Button size="sm" disabled={busy || generating || extracting || !features.length} onClick={() => setFeatures([])}>清空特征选择</Button>
        </Toolbar>
        <p className="ds-hint">特征点可选零项、一项或多项，并与参考图和补充说明一起用于下一批。不选图片也能按这些预设生成。{rows.length > 8 ? `本批 ${rows.length} 张，均匀取 8 张代表图提取特征。` : rows.length ? `提取时实际读取本批 ${rows.length} 张图片。` : ''}提取使用设置中的模型，会产生 API 用量。</p>
        {featureOptions.length > 0 && <div className="sg-guide-options" role="group" aria-label="可选特征点">{featureOptions.map(tag => <ToggleTag key={JSON.stringify([tag.dimension, tag.value])} pressed={selected(tag)}
          disabled={busy || generating || extracting || (!selected(tag) && features.length >= 18)} onPressedChange={checked => setFeatures(items => checked ? [...items, tag] : items.filter(item => item.dimension !== tag.dimension || item.value !== tag.value))}>{tag.dimension} · {tag.value}</ToggleTag>)}</div>}
        {!featureOptions.length && <p className="ds-hint">可以先提取本批特征，也可以只填写补充说明。</p>}
        <Field label="补充说明 / 偏好引导（可选）" hint="例如：保留自然肤质和眼神，穿搭更日常，整体更有辨识度。已选特征和说明随生成记录保存，下一轮可继续使用。">
          <Textarea value={guidance} maxLength={1000} disabled={busy || generating} onChange={event => setGuidance(event.target.value)} />
        </Field>
        {extractError && <Alert tone="danger">{extractError}</Alert>}
      </Card>
      </>}
      {step === 'confirm' && <dl className="sg-wizard-summary" aria-label="本次生成">
        {([
          ['spec', '规格', `${specText} · 1080P${size ? `（${size.width}×${size.height}）` : ''}`],
          ['spec', '模型', resolutionNow?.cost.edit_images ? 'Krea 2 文生图，出图后每张再做一次千问编辑' : 'Krea 2 文生图'],
          ['style', '风格', styleNames.length ? styleNames.join('、') : '不加风格'],
          ['brief', '描述', brief.trim()],
          ['brief', '偏好特征', features.length ? features.map(item => `${item.dimension}：${item.value}`).join('；') : '未选择'],
          ['brief', '补充说明', guidance.trim() || '未填写'],
          ['style', '预计用量', resolutionNow && styleRules ? costText(styleRules, resolutionNow) + (copies > 1 ? `；每个设计 ${copies} 份，图片生成与后处理费用按 ${copies} 倍计` : '') : `${validCount ? count * copies : 0} 张 Krea 2 文生图 + 整体设计（API 用量）`],
        ] as Array<[WizardStep, string, string]>).map(([target, label, value]) => <div key={label} className="sg-wizard-row">
          <dt>{label}</dt><dd>{value}</dd>
          <dd className="sg-wizard-edit"><Button size="sm" variant="quiet" aria-label={`修改${label}`} onClick={() => goStep(target)}>修改</Button></dd>
        </div>)}
      </dl>}
      {step === 'confirm' && rows.length > 0 && <p className="ds-hint">新一批全部成功后才替换当前候选；之前的候选在新批次完成前一直保留。</p>}
      {asset.generation?.error && <Alert tone="warn">{asset.generation.error} 原候选仍保留。</Alert>}
      {pickError && (rows.length === 0 || step === 'confirm') && <Alert tone="danger">{pickError}</Alert>}
      </div>
      <div className="sg-wizard-foot">
        {previous ? <Button icon="chevronLeft" disabled={busy} onClick={() => goStep(previous.value)}>上一步</Button> : rows.length > 0 ? <Button disabled={busy} onClick={() => { focusTarget.current = 'again'; setEditing(false); }}>收起，看当前候选</Button> : <span />}
        {next ? <Button variant="primary" disabled={!ready[step]} title={!ready[step] ? WIZARD_STEPS[stepIndex]!.missing : undefined} onClick={() => go(next.value)}>下一步：{next.label}</Button>
          : <Button icon="rotateCw" variant="primary" busy={busy} disabled={extracting || !ready.confirm} onClick={() => void generate()}>{validCount ? `生成 ${count * copies} 张候选` : '生成候选'}</Button>}
      </div>
    </Section>}

    {rows.length > 0 && <CandidateReview key={asset.candidate_set!.set_id} asset={asset} busy={busy || generating || extracting} canContinue={validCount && !!brief.trim()} error={pickError} onPick={pick}
      onContinue={generate} />}

    {asset.generation&&<ExecutionProgressTasks key={asset.generation.generation_id} generationId={asset.generation.generation_id}/>}

    {drafting && styleActions && <StyleDraftDialog actions={styleActions} category={asset.category} features={features} onClose={() => setDrafting(false)} onChanged={() => setLibraryRevision(value => value + 1)}
      onSaved={message => { setDrafting(false); onNotice('ok', message); }} />}

  </>;
}
