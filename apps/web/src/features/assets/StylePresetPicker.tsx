import { useEffect, useMemo, useState } from 'react';
import { STYLE_PRESETS_PER_BATCH_MAX, toggleStylePreset, type AssetCategory, type StylePresetExample, type StylePresetSummary, type StyleResolution, type StyleStackView } from '@acp/contract/assets';
import { Inline, Toolbar, Alert, Button, Card, Dialog, Field, Input, MediaFrame, Switch, Tabs, ToggleTag, useConfirm } from '../../design-system/index.ts';

import { applyStack, costText, effectLines, pickerGroups, presetBadges, resolveSelection, type PickerContext } from './style-picker-model.ts';
import { formatApiError, materialPosterUrl } from '../../api.ts';

export type StylePresetPickerProps = {
  category: AssetCategory; rules: StylePresetSummary[] | null; loadError: string | null; selected: string[]; onChange: (ids: string[]) => void;
  disabled: boolean; context: PickerContext; preview: StyleResolution['preview'] | null; carried: boolean;
  /** One sentence per preset of the last batch that could not be carried over (switched off, archived, gone), and per one that changed since. */
  dropped: string[]; updated?: string[];
  /** Which of a rotating preset's styles are used (absent = all of them). */
  variants?: Record<string, string[]>; onVariantsChange?: (next: Record<string, string[]>) => void;
  /** 常用组合: the saved stacks, and the save of the current selection as a new one (absent = no stack row). */
  stacks?: StyleStackView[] | null; onSaveStack?: (name: string) => Promise<unknown>;
  /** 风格示例图 of this category (absent or empty = the presets show as text tags). */
  examples?: StylePresetExample[] | null;
};

/**
 * 风格预设 card of the generation panel (docs/plans/style-preset-library-20261108.md 7.1): the selected presets on top, the presets by group below, and the expandable
 * "叠加效果" with what each preset acts on, the shot, the styles the first candidates would wear, the reminders and the cost. Replaces the old 真人质感 checkbox:
 * 真人质感 is the skin preset now. Choosing needs no network call; the rules are the contract's own functions.
 */
export function StylePresetPicker({ category, rules, loadError, selected, onChange, disabled, context, preview, carried, dropped, updated = [], variants = {}, onVariantsChange, stacks = null, onSaveStack, examples = null }: StylePresetPickerProps) {
  const askConfirm = useConfirm();
  const [group, setGroup] = useState('');
  const [undo, setUndo] = useState<{ previous: string[]; previousVariants: Record<string, string[]>; text: string } | null>(null);
  const [stackNote, setStackNote] = useState(''), [saving, setSaving] = useState(false), [stackName, setStackName] = useState(''), [stackBusy, setStackBusy] = useState(false), [stackError, setStackError] = useState('');
  const groups = useMemo(() => rules ? pickerGroups(rules, category) : [], [rules, category]);
  useEffect(() => { if (groups.length && !groups.some(item => item.id === group)) setGroup(groups[0]!.id); }, [groups, group]);
  const byId = useMemo(() => new Map((rules ?? []).map(rule => [rule.preset_id, rule])), [rules]);
  const resolution = useMemo(() => rules ? resolveSelection(rules, selected, context) : null, [rules, selected, context]);
  // 风格示例图: the preset's own example first, else the example of its first style; all are made on one baseline, which the compare switch shows instead.
  const [compare, setCompare] = useState(false);
  const exampleIndex = useMemo(() => {
    const index = new Map<string, StylePresetExample>();
    for (const item of examples ?? []) if (item.category === category && (!index.has(item.preset_id) || item.variant_id === null)) index.set(item.preset_id, item);
    return index;
  }, [examples, category]);
  const exampleOf = (rule: StylePresetSummary) => exampleIndex.get(rule.preset_id);
  const hasExamples = exampleIndex.size > 0, firstExample = exampleIndex.values().next().value as StylePresetExample | undefined;
  const baseline = firstExample?.baseline_material_id ?? null;
  const ratio = firstExample?.width && firstExample.height ? (firstExample.width > firstExample.height ? 'wide' : firstExample.width < firstExample.height ? 'tall' : 'square') : 'tall';
  if (loadError) return <Card variant="block" aria-label="风格预设"><Alert tone="warn">{loadError}不选预设也能照常生成。</Alert></Card>;
  if (!rules) return <Card variant="block" aria-label="风格预设"><p className="ds-hint" role="status">正在读取风格预设…</p></Card>;
  if (!groups.length) return null;
  const active = groups.find(item => item.id === group) ?? groups[0]!;
  const change = (next: string[], note?: string, nextVariants?: Record<string, string[]>) => {
    setUndo(note ? { previous: selected, previousVariants: variants, text: note } : null); setStackNote(''); onChange(next);
    const kept = Object.fromEntries(Object.entries(nextVariants ?? variants).filter(([id]) => next.includes(id)));
    if (onVariantsChange && (nextVariants || Object.keys(kept).length !== Object.keys(variants).length)) onVariantsChange(kept);
  };
  const setStyles = (id: string, styles: string[]) => onVariantsChange?.(styles.length ? { ...variants, [id]: styles } : Object.fromEntries(Object.entries(variants).filter(([key]) => key !== id)));
  const applyOne = (stack: StyleStackView) => {
    const result = applyStack(rules, stack, context);
    if (!result.ok) { setStackNote(result.message); return; }
    change(result.ids, `已套用常用组合「${stack.name}」${result.skipped.length ? `（${result.skipped.length} 项现在用不了，已跳过）` : ''}`, result.variants);
  };
  const saveStack = async () => {
    if (!onSaveStack || stackBusy || !stackName.trim()) return;
    setStackBusy(true); setStackError('');
    try { await onSaveStack(stackName.trim()); setSaving(false); setStackName(''); } catch (cause) { setStackError(formatApiError(cause)); } finally { setStackBusy(false); }
  };
  const choose = async (rule: StylePresetSummary) => {
    if (selected.includes(rule.preset_id)) { change(selected.filter(item => item !== rule.preset_id)); return; }
    const result = toggleStylePreset(rules, selected, rule.preset_id, { category: context.category, count: Math.max(1, context.count), reference: context.reference });
    if (result.kind === 'blocked') return;
    if (result.kind === 'replace' && !await askConfirm({ title: '替换已选的风格预设', message: `${result.reason}\n${rule.name}与已选的预设不能一起用，替换后可以撤销。`, confirmLabel: '替换', cancelLabel: '取消' })) return;
    const removed = result.remove.map(id => byId.get(id)?.name ?? id);
    change([...selected.filter(item => !result.remove.includes(item)), rule.preset_id], removed.length ? `已用「${rule.name}」替换「${removed.join('」「')}」` : undefined);
  };
  const clearDimension = (dimension: string) => change(selected.filter(item => byId.get(item)?.dimension !== dimension));
  const reasonFor = (rule: StylePresetSummary) => {
    if (selected.includes(rule.preset_id)) return null;
    const result = toggleStylePreset(rules, selected, rule.preset_id, { category: context.category, count: Math.max(1, context.count), reference: context.reference });
    return result.kind === 'free' ? null : { kind: result.kind, text: result.reason ?? '' };
  };
  const slots = preview?.slots ?? [];
  return <Card variant="block" aria-label="风格预设" className="sg-style-presets">
    <Toolbar className="sg-review-toolbar"><strong>风格预设 · 已选 {selected.length}/{STYLE_PRESETS_PER_BATCH_MAX}</strong>
      <Button size="sm" disabled={disabled || !selected.length} onClick={() => change([])}>清空预设</Button></Toolbar>
    {selected.length > 0 && <div className="sg-style-selected" role="group" aria-label="已选风格预设">{selected.map(id => {
      const rule = byId.get(id);
      return rule ? <Button key={id} size="sm" disabled={disabled} aria-label={`去掉 ${rule.name}`} onClick={() => change(selected.filter(item => item !== id))}>{rule.name} · {groups.flatMap(item => item.dimensions).find(item => item.id === rule.dimension)?.label ?? rule.dimension} ×</Button> : null;
    })}</div>}
    {onVariantsChange && selected.map(id => byId.get(id)).filter((rule): rule is StylePresetSummary => Boolean(rule) && rule!.variants.length > 1).filter(rule => rule.variants.length > 1).map(rule => <details key={rule.preset_id} className="sg-style-variants">
          <summary>{rule.name}的款式 · {variants[rule.preset_id]?.length ? `只用 ${variants[rule.preset_id]!.length} 款` : `全部 ${rule.variants.length} 款轮换`}</summary>
          <div className="sg-guide-options" role="group" aria-label={`${rule.name} 的款式`}>
            {rule.variants.map(style => <ToggleTag key={style.id} pressed={variants[rule.preset_id]?.includes(style.id) ?? false} disabled={disabled} onPressedChange={on => setStyles(rule.preset_id, on ? [...variants[rule.preset_id] ?? [], style.id] : (variants[rule.preset_id] ?? []).filter(item => item !== style.id))}>{style.label}</ToggleTag>)}
            <Button size="sm" variant="quiet" disabled={disabled || !variants[rule.preset_id]?.length} onClick={() => setStyles(rule.preset_id, [])}>全部轮换</Button>
          </div>
          <p className="ds-hint">不选就是全部款式轮换；只点选几款时，每张候选只在这几款里换。</p>
        </details>)}
    {carried && selected.length > 0 && <p className="ds-hint">已带入上一批的选择。</p>}
    {dropped.map(text => <Alert key={text} tone="info">{text}</Alert>)}
    {updated.map(text => <p key={text} className="ds-hint" role="status">{text}</p>)}
    {undo && <p className="ds-hint" role="status">{undo.text}。<Button size="sm" variant="quiet" onClick={() => { onChange(undo.previous); onVariantsChange?.(undo.previousVariants); setUndo(null); }}>撤销</Button></p>}
    {(onSaveStack || (stacks?.length ?? 0) > 0) && <div className="sg-style-stacks" role="group" aria-label="常用组合"><strong>常用组合</strong>
      {stacks?.map(stack => <Button key={stack.stack_id} size="sm" disabled={disabled || stack.unavailable.length >= stack.items.length} title={stack.unavailable.length ? '组合里有预设现在用不了，套用时会跳过' : `套用「${stack.name}」，替换当前选择`} onClick={() => applyOne(stack)}>{stack.name}{stack.unavailable.length ? '（部分不可用）' : ''}</Button>)}
      {!stacks?.length && <span className="ds-hint">还没有常用组合。</span>}
      {onSaveStack && <Button size="sm" variant="quiet" disabled={disabled || !selected.length} onClick={() => { setSaving(true); setStackError(''); }}>存为常用组合</Button>}
    </div>}
    {stackNote && <Alert tone="warn" onDismiss={() => setStackNote('')}>{stackNote}</Alert>}
    {hasExamples && <div className="sg-style-compare">
      <Switch checked={compare} onCheckedChange={setCompare} label="显示基准图（不加风格的同一张）" />
      <span className="ds-hint">每张示例都在同一张基准图上只加这一个风格；打开开关看加之前的样子。</span>
    </div>}
    <Tabs aria-label="风格预设分组" items={groups.map(item => ({ value: item.id, label: item.label, count: item.dimensions.reduce((sum, dimension) => sum + selected.filter(id => byId.get(id)?.dimension === dimension.id).length, 0) || undefined }))} value={active.id} onChange={setGroup} />
    {active.dimensions.map(dimension => {
      const chosen = selected.filter(id => byId.get(id)?.dimension === dimension.id);
      return <div key={dimension.id} className="sg-style-dimension" role="group" aria-label={dimension.label}>
        <Inline className="sg-style-dimension-head"><strong>{dimension.label}</strong><span className="ds-hint">{dimension.mode === 'single' ? '单选' : `多选 ${chosen.length}/${dimension.max}`}</span></Inline>
        {dimension.presets.some(rule => exampleOf(rule)) ? <div className="sg-style-cards">
          {dimension.mode === 'single' && <Card as="button" variant="block" selected={!chosen.length} disabled={disabled} className="sg-style-card" onClick={() => clearDimension(dimension.id)}>
            <MediaFrame variant="print" ratio={ratio} className="sg-style-shot">{baseline ? <img src={materialPosterUrl(baseline)} alt="" loading="lazy" decoding="async" /> : null}</MediaFrame>
            <span className="sg-style-card-name">无<span className="sg-style-badge">不加这一项</span></span>
          </Card>}
          {dimension.presets.map(rule => {
            const reason = reasonFor(rule), blocked = reason?.kind === 'blocked', example = exampleOf(rule), shown = compare ? example?.baseline_material_id ?? example?.material_id : example?.material_id;
            return <Card key={rule.preset_id} as="button" variant="block" selected={selected.includes(rule.preset_id)} disabled={disabled || blocked} title={reason?.text || rule.summary}
              data-conflict={reason?.kind === 'replace' ? 'true' : undefined} className="sg-style-card" aria-label={`${rule.name}${presetBadges(rule).length ? `（${presetBadges(rule).join('、')}）` : ''}`} onClick={() => void choose(rule)}>
              <MediaFrame variant="print" ratio={ratio} className="sg-style-shot">{shown ? <img src={materialPosterUrl(shown)} alt="" loading="lazy" decoding="async" /> : <span className="sg-style-noimage">暂无示例图</span>}</MediaFrame>
              <span className="sg-style-card-name">{rule.name}{presetBadges(rule).map(badge => <span key={badge} className="sg-style-badge">{badge}</span>)}</span>
              {example?.preset_revision && example.preset_revision !== rule.revision ? <span className="sg-style-badge">示例图是第 {example.preset_revision} 版，现为第 {rule.revision} 版</span> : null}
              <span className="sg-style-card-summary">{rule.summary}</span>
            </Card>;
          })}
        </div> : <div className="sg-guide-options">
          {dimension.mode === 'single' && <ToggleTag pressed={!chosen.length} disabled={disabled} onPressedChange={() => clearDimension(dimension.id)}>无</ToggleTag>}
          {dimension.presets.map(rule => {
            const reason = reasonFor(rule), blocked = reason?.kind === 'blocked';
            return <ToggleTag key={rule.preset_id} pressed={selected.includes(rule.preset_id)} disabled={disabled || blocked} title={reason?.text || rule.summary} data-conflict={reason?.kind === 'replace' ? 'true' : undefined}
              onPressedChange={() => void choose(rule)}>{rule.name}{presetBadges(rule).map(badge => <span key={badge} className="sg-style-badge">{badge}</span>)}</ToggleTag>;
          })}
        </div>}
        {chosen.length > 0 && <p className="ds-hint">{chosen.map(id => byId.get(id)!.ui.hint).join(' ')}</p>}
      </div>;
    })}
    {resolution && selected.length > 0 && <details className="sg-variation-summary"><summary>叠加效果 · {selected.length} 项</summary>
      <div className="sg-style-effects">
        <p className="ds-hint">作用范围：{effectLines(rules, resolution).join('　')}</p>
        {resolution.framing && <p className="ds-hint">{resolution.framing.zh}</p>}
        {slots.length > 0 && <p className="ds-hint">{slots.map(slot => `第 ${slot.index} 张：${slot.styles.map(style => `${style.preset}·${style.variant}`).join('｜')}`).join('　')}（示意，提交时固定）</p>}
        {resolution.conflicts.map(item => <Alert key={item.code + item.preset_ids.join()} tone="danger">{item.message}。{item.fix}</Alert>)}
        {resolution.warnings.map(item => <p key={item.code + item.message} className="ds-hint">提醒：{item.message}</p>)}
        <p className="ds-hint">费用：{costText(rules, resolution)}</p>
      </div>
    </details>}
    {saving && <Dialog open size="md" title="存为常用组合" description={`把当前的 ${selected.length} 个预设（含挑选的款式）存起来，之后一键套用。`} onClose={() => { if (!stackBusy) setSaving(false); }}
      footer={<><Button onClick={() => setSaving(false)} disabled={stackBusy}>取消</Button><Button variant="primary" busy={stackBusy} disabled={!stackName.trim()} onClick={() => void saveStack()}>保存组合</Button></>}>
      {stackError && <Alert tone="danger">{stackError}</Alert>}
      <Field label="组合名称" hint="最多 24 个字，同一类别里不能重名。"><Input maxLength={24} value={stackName} disabled={stackBusy} onChange={event => setStackName(event.target.value)} /></Field>
    </Dialog>}
  </Card>;
}
