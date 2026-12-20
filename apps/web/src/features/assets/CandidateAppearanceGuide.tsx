import { useEffect, useRef, useState } from 'react';
import type { SingerAppearanceGuide as Guide, SingerAppearanceGuideInput, SingerVariation } from '@acp/contract/assets';
import { ActionBar, Inline, DescriptionList, Toolbar, Alert, Button, Card, Checkbox, Dialog, Field, Input, StatusChip, Textarea, ToggleTag } from '../../design-system/index.ts';
import { failureText } from '../mv/mv-model.ts';
import { ASSET_GENERATION_CONFIG, type AssetCategory } from '@acp/contract/assets';

type Answer = { selected: string[]; custom: string };
type Dimension = SingerVariation & { enabled: boolean; selected: string[]; custom: string };
const customValues = (text: string) => text.split(/[、，,\n]/).map(value => value.trim()).filter(Boolean);

export function CandidateAppearanceGuide({ onClose, brief, category, requestGuide, onApply, initialVariations }: {
  onClose: () => void; brief: string; category: AssetCategory; requestGuide: (input: SingerAppearanceGuideInput) => Promise<Guide>;
  onApply: (brief: string, variations: SingerVariation[]) => void;
  initialVariations?: SingerVariation[];
}): JSX.Element {
  const [source, setSource] = useState(brief), [result, setResult] = useState<Guide | null>(null);
  const [history, setHistory] = useState<SingerAppearanceGuideInput['history']>([]), [answers, setAnswers] = useState<Answer[]>([]);
  const [phase, setPhase] = useState<'start' | 'questions' | 'review'>(initialVariations ? 'review' : 'start');
  const [draft, setDraft] = useState(initialVariations ? brief : ''), [dimensions, setDimensions] = useState<Dimension[]>(() => (initialVariations ?? []).map(item => ({ ...item, enabled: true, selected: item.values, custom: '' })));
  const [customDimension, setCustomDimension] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const content = useRef<HTMLDivElement>(null);
  useEffect(() => { content.current?.closest('.ds-dialog-body')?.scrollTo({ top: 0 }); }, [phase, result]);
  const currentHistory = () => [...history, ...(result?.questions ?? []).map((item, index) => ({ question: item.question,
    answer: [...(answers[index]?.selected ?? []), answers[index]?.custom.trim()].filter(Boolean).join('；') || '暂不确定，请推荐方向' }))];
  const ask = async (action: 'next' | 'finish', shuffle = false) => {
    if (busy || !source.trim()) return;
    const nextHistory = shuffle ? history : currentHistory();
    if (nextHistory.length > 12) { setError('这轮选择已足够，请整理最终描述。'); return; }
    setBusy(true); setError('');
    try {
      const next = await requestGuide({ appearance_brief: source.trim(), action, history: nextHistory });
      setResult(next); setHistory(nextHistory); setAnswers(next.questions.map(() => ({ selected: [], custom: '' })));
      setDraft(next.draft); setDimensions(next.variation_dimensions.map(item => ({ ...item, enabled: false, selected: item.values, custom: '' })));
      setPhase(action === 'finish' ? 'review' : 'questions');
    } catch (cause) { setError(failureText('AI 润色暂未完成', cause)); }
    finally { setBusy(false); }
  };
  const answer = (index: number, patch: Partial<Answer>) => setAnswers(rows => rows.map((row, i) => i === index ? { ...row, ...patch } : row));
  const dimension = (index: number, patch: Partial<Dimension>) => setDimensions(rows => rows.map((row, i) => i === index ? { ...row, ...patch } : row));
  const apply = () => {
    const variations = dimensions.filter(item => item.enabled).map(item => ({ dimension: item.dimension,
      values: [...new Set([...item.selected, ...customValues(item.custom)])] }));
    if (!draft.trim()) { setError('请先填写最终共同特征。'); return; }
    if (variations.some(item => item.values.length < 1 || item.values.length > 6 || item.values.some(value => value.length > 120))) {
      setError('每个已勾选的差异维度需要 1–6 个不同选项，每项不超过 120 字；一个选项表示锁定。'); return;
    }
    onApply(draft.trim(), variations);
  };
  return <Dialog open title={initialVariations ? '调整候选差分' : `AI 润色 · 共创${ASSET_GENERATION_CONFIG[category].label}形象`} size="wide" onClose={onClose}
    description={initialVariations ? '修改候选之间允许变化的属性与选项。应用后，由你决定何时生图。' : '先聊清楚共同特征，再选择候选可以变化的地方。应用描述后，由你决定何时生图。'}
    footer={<ActionBar  className="sg-actions">
      <Button onClick={onClose} disabled={busy}>取消</Button>
      {phase === 'start' && <Button variant="primary" icon="sparkles" busy={busy} disabled={!source.trim()} onClick={() => void ask('next')}>AI 给我几个方向</Button>}
      {phase === 'questions' && <>
        <Button disabled={busy} onClick={() => void ask('next', true)}>换一组建议</Button>
        <Button busy={busy} disabled={currentHistory().length >= 12} onClick={() => void ask('next')}>继续细化</Button>
        <Button variant="primary" disabled={busy} onClick={() => void ask('finish')}>整理描述并设置差异</Button>
      </>}
      {phase === 'review' && <Button variant="primary" onClick={apply}>应用到共同特征</Button>}
    </ActionBar>}>
    <div className="sg-guide" ref={content}>
      {!initialVariations && <div className="sg-guide-steps" aria-label="共创步骤">
        {['描述想法', '问答细化', '描述与差异'].map((label, index) => <StatusChip key={label} tone={index === ['start', 'questions', 'review'].indexOf(phase) ? 'decide' : 'neutral'}>{index + 1} · {label}</StatusChip>)}
      </div>}
      {phase === 'start' && <Field label="先修改你的形象想法" hint="不确定的地方可以直接写‘还没想好’。想更换原设定，也在这里说明。">
        <Textarea value={source} maxLength={1000} disabled={busy} onChange={event => setSource(event.target.value)} />
      </Field>}
      {result && <p className="sg-text" role="status">{result.message}</p>}
      {history.length > 0 && <details><summary>已选方向（{history.length} 项）</summary><DescriptionList rows={history.map(item => [item.question, item.answer] as const)} /></details>}
      {phase === 'questions' && result?.questions.map((item, index) => <fieldset key={`${history.length}-${item.question}`} className="sg-guide-question" disabled={busy}>
        <legend>{item.question}</legend>
        <div className="sg-guide-options">{item.options.map(option => <ToggleTag key={option} pressed={answers[index]?.selected.includes(option) ?? false}
          onPressedChange={checked => answer(index, { selected: checked ? [...answers[index]!.selected, option] : answers[index]!.selected.filter(value => value !== option) })}>{option}</ToggleTag>)}</div>
        <Field label={`${index + 1}. 自定义补充`} hint="可多选，也可以只填写自己的想法；留空则让 AI 推荐。"><Textarea maxLength={700} value={answers[index]?.custom ?? ''} onChange={event => answer(index, { custom: event.target.value })} /></Field>
      </fieldset>)}
      {phase === 'review' && <>
        <Field label="最终共同特征" hint="仍可修改。下方勾选维度会替换共同描述中的同类旧设定；其余明确特征保留。"><Textarea maxLength={1000} value={draft} onChange={event => setDraft(event.target.value)} /></Field>
        <div><h3 className="ds-section-title is-h3">候选之间，哪些可以不同？</h3><p className="ds-hint">勾选允许变化的维度，再多选具体取值。未勾选的维度遵循共同描述；需要变化的属性请单列差分。</p></div>
        {dimensions.map((item, index) => <Card key={item.dimension} variant="block" className="sg-guide-question">
          <Inline className="sg-guide-dimension-head"><Checkbox label={item.dimension} checked={item.enabled} onCheckedChange={checked => dimension(index, { enabled: Boolean(checked) })} />
            <Button size="sm" onClick={() => setDimensions(rows => rows.filter((_, i) => i !== index))}>移除此维度</Button></Inline>
          {item.enabled && <><div className="sg-guide-options">{item.values.map(value => <ToggleTag key={value} pressed={item.selected.includes(value)} onPressedChange={checked => dimension(index, { selected: checked ? [...item.selected, value] : item.selected.filter(option => option !== value) })}>{value}</ToggleTag>)}</div>
            <Field label={`${item.dimension} · 自定义选项`} hint="多个选项用逗号或换行分隔，合计 1–6 个；一个选项表示锁定。"><Textarea maxLength={720} value={item.custom} onChange={event => dimension(index, { custom: event.target.value })} /></Field></>}
        </Card>)}
        {dimensions.length < 6 && <Toolbar className="sg-generation-actions"><Field label="添加自定义差异维度"><Input maxLength={40} value={customDimension} placeholder="例如：舞台配饰" onChange={event => setCustomDimension(event.target.value)} /></Field>
          <Button disabled={!customDimension.trim() || dimensions.some(item => item.dimension === customDimension.trim())} onClick={() => { setDimensions(rows => [...rows, { dimension: customDimension.trim(), values: [], enabled: true, selected: [], custom: '' }]); setCustomDimension(''); }}>添加维度</Button></Toolbar>}
        <p className="ds-hint">按生成数量均衡分配所选差分，组合用尽前不重复。希望五官不同，可添加“脸型与五官”；数量超过可选组合时会复用组合。</p>
      </>}
      {busy && <p role="status" className="ds-hint">AI 正在整理方向，你的描述和选择已保留…</p>}
      {error && <Alert tone="danger">{error}</Alert>}
    </div>
  </Dialog>;
}
