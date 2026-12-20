import { useMemo, useRef, useState } from 'react';
import { AI_DRAFT_MAX, ASSET_CATEGORY_LABELS, STYLE_DIMENSIONS, type AssetCategory, type StyleDimensionId, type StyleDraftResult } from '@acp/contract/assets';
import { formatApiError } from '../../api.ts';
import { Inline, Stack, FormGrid, Alert, Button, Checkbox, Dialog, Field, Select, Tabs, Textarea, ToggleTag } from '../../design-system/index.ts';
import { StylePresetForm } from './StylePresetForm.tsx';
import { checkDraft, draftOf, type DefinitionDraft } from './style-library-model.ts';
import type { StylePanelActions } from './style-library-actions.ts';

export type DraftFeature = { dimension: string; value: string };


/**
 * AI draft of 风格预设 (docs/plans/style-preset-library-20261108.md 5.4): a sentence or the feature points picked from the last batch go in; up to three single-dimension drafts and
 * a suggested stack come back and are reviewed here, each in the same form (and with the same live check) as a hand-written preset. Nothing is saved until the user presses save:
 * the drafts are saved one by one as 「AI 起草」 presets with the draft's provenance, and the stack, when asked for, is saved last from the presets that were saved.
 * Drafting calls the text model of the Agent settings (no image is made); a failure keeps what was typed.
 */
export function StyleDraftDialog({ actions, category, features = [], onClose, onSaved, onChanged }: {
  actions: StylePanelActions; category?: AssetCategory; features?: readonly DraftFeature[]; onClose: () => void; onSaved: (message: string) => void; onChanged?: () => void;
}) {
  const [description, setDescription] = useState(''), [scope, setScope] = useState<AssetCategory | ''>(category ?? ''), [dimensions, setDimensions] = useState<StyleDimensionId[]>([]);
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [result, setResult] = useState<StyleDraftResult | null>(null), [drafts, setDrafts] = useState<DefinitionDraft[]>([]), [include, setInclude] = useState<boolean[]>([]), [active, setActive] = useState('0');
  const [saved, setSaved] = useState<Record<number, string>>({}), [saveStack, setSaveStack] = useState(true), [failures, setFailures] = useState<Record<number, string>>({});
  const keys = useRef<string[]>([crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()]);
  const checks = useMemo(() => drafts.map(item => checkDraft(item)), [drafts]);
  const canDraft = Boolean(description.trim()) || features.length > 0;
  const draft = async () => {
    if (busy || !canDraft) return;
    setBusy(true); setError('');
    try {
      const reply = await actions.draftStylePresets({ ...(description.trim() ? { description: description.trim() } : {}), ...(features.length ? { preference_features: features.map(({ dimension, value }) => ({ dimension, value })) } : {}),
        ...(scope ? { category: scope } : {}), ...(dimensions.length ? { dimensions } : {}) });
      setResult(reply); setDrafts(reply.drafts.map(item => draftOf(item.definition))); setInclude(reply.drafts.map(() => true)); setActive('0'); setSaved({}); setFailures({});
      keys.current = reply.drafts.map(() => crypto.randomUUID());
    } catch (cause) { setError(formatApiError(cause)); } finally { setBusy(false); }
  };
  const edit = (index: number, next: DefinitionDraft) => { setDrafts(items => items.map((item, at) => at === index ? next : item)); keys.current[index] = crypto.randomUUID(); setFailures(items => { const rest = { ...items }; delete rest[index]; return rest; }); };
  const chosen = drafts.map((_, index) => index).filter(index => include[index] && !saved[index]);
  const blocked = chosen.some(index => !checks[index]?.ok);
  const stack = result?.suggested_stack ?? null;
  const stackIndexes = stack ? stack.draft_indexes.filter(index => index < drafts.length) : [];
  const stackCategory = stackIndexes.length ? (scope || drafts[stackIndexes[0]!]?.applies_to[0]) as AssetCategory | undefined : undefined;
  const save = async () => {
    if (!result || busy || blocked) return;
    setBusy(true); setError('');
    const ids: Record<number, string> = { ...saved }, problems: Record<number, string> = {};
    for (const index of chosen) {
      try {
        const written = await actions.createStylePreset({ definition: checks[index]!.definition!, source: 'ai_draft', idempotency_key: keys.current[index]!, provenance: result.source });
        if (written.preset) ids[index] = written.preset.preset_id;
      } catch (cause) { problems[index] = formatApiError(cause); }
    }
    setSaved(ids); setFailures(problems);
    const savedNow = chosen.filter(index => ids[index]);
    let message = savedNow.length ? `已保存 ${savedNow.length} 个 AI 起草的风格预设` : '', stackFailed = false;
    if (savedNow.length) onChanged?.();
    if (!Object.keys(problems).length && stack && saveStack && stackCategory && stackIndexes.length > 1 && stackIndexes.every(index => ids[index] && drafts[index]!.applies_to.includes(stackCategory))) {
      try {
        await actions.saveStyleStack({ name: stack.name, category: stackCategory, items: stackIndexes.map(index => ({ preset_id: ids[index]! })) });
        message += `，并存为常用组合「${stack.name}」`;
      } catch (cause) { stackFailed = true; setError(`预设已保存，但常用组合没有保存：${formatApiError(cause)}`); }
    }
    setBusy(false);
    if (savedNow.length && !Object.keys(problems).length && !stackFailed) onSaved(message);
    else if (Object.keys(problems).length) setError('有预设没有保存成功，改好后可以再次保存；已保存的不会重复保存。');
  };
  return <Dialog open size="large" title="AI 起草风格预设" onClose={() => { if (!busy) onClose(); }}
    description="用一句话，或从上一批挑出的特征点，起草最多 3 个单一方面的预设和一个建议组合。草稿不会自动保存，你检查、修改后再保存；这一步调用文本模型，不会生成图片。"
    footer={<>
      <Button onClick={onClose} disabled={busy}>关闭</Button>
      {result ? <Button variant="primary" busy={busy} disabled={!chosen.length || blocked} onClick={() => void save()}>保存所选草稿（{chosen.length}）</Button>
        : <Button variant="primary" busy={busy} disabled={!canDraft} onClick={() => void draft()}>起草</Button>}
    </>}>
    {error && <Alert tone="danger">{error}</Alert>}
    {!result ? <Stack className="sl-form">
      {features.length > 0 && <div role="group" aria-label="用来起草的特征点"><strong>已选特征点 · {features.length}</strong>
        <p className="sl-badges">{features.map(item => <span key={item.dimension + item.value} className="sl-fact">{item.dimension}：{item.value}</span>)}</p></div>}
      <Field label="想要的风格（一句话）" hint={features.length ? '可以留空，只按特征点起草。' : '例如：冷调胶片感的夜景，带一点雾。不要写画师、作品、角色、真人或品牌的名字，请描述画面。'}>
        <Textarea maxLength={500} value={description} disabled={busy} onChange={event => setDescription(event.target.value)} /></Field>
      <FormGrid className="sl-form-grid">
        <Field label="适用类别"><Select value={scope} disabled={busy} onValueChange={value => setScope(value as AssetCategory | '')}>
          <option value="">不限制</option>{(Object.keys(ASSET_CATEGORY_LABELS) as AssetCategory[]).map(item => <option key={item} value={item}>{ASSET_CATEGORY_LABELS[item]}</option>)}</Select></Field>
      </FormGrid>
      <div role="group" aria-label="只起草这些方面"><strong>只起草这些方面（可选，最多 {AI_DRAFT_MAX} 个）</strong>
        <Inline className="sl-trait-options">{(Object.keys(STYLE_DIMENSIONS) as StyleDimensionId[]).filter(id => id !== 'custom' && (!scope || (STYLE_DIMENSIONS[id].applies_to as readonly AssetCategory[]).includes(scope))).map(id =>
          <ToggleTag key={id} pressed={dimensions.includes(id)} disabled={busy || (!dimensions.includes(id) && dimensions.length >= AI_DRAFT_MAX)} onPressedChange={on => setDimensions(items => on ? [...items, id] : items.filter(item => item !== id))}>{STYLE_DIMENSIONS[id].label}</ToggleTag>)}</Inline></div>
    </Stack> : <Stack className="sl-form">
      <p className="ds-hint">{result.rationale}</p>
      {!result.savable && <Alert tone="warn">有草稿含有不能保存的内容（通常是点名了画师、作品或品牌）。请按下面的提示改写成对画面的描述后再保存。</Alert>}
      <Tabs aria-label="草稿" value={active} onChange={setActive} items={drafts.map((item, index) => ({ value: String(index), label: `${saved[index] ? '已保存 · ' : ''}${item.name || `草稿 ${index + 1}`}` }))} />
      {drafts.map((item, index) => String(index) === active && <div key={index} className="sl-draft" role="group" aria-label={`草稿 ${index + 1}`}>
        {result.drafts[index]?.rationale && <p className="ds-hint">起草思路：{result.drafts[index]!.rationale}</p>}
        <Checkbox label={saved[index] ? '已保存' : '保存这一个'} checked={include[index] ?? false} disabled={busy || Boolean(saved[index])} onCheckedChange={checked => setInclude(items => items.map((value, at) => at === index ? Boolean(checked) : value))} />
        {failures[index] && <Alert tone="danger">{failures[index]}</Alert>}
        <StylePresetForm draft={item} onChange={next => edit(index, next)} check={checks[index]!} disabled={busy || Boolean(saved[index])} showSchema />
      </div>)}
      {stack && stackIndexes.length > 1 && stackCategory && <div className="sl-suggested" role="group" aria-label="建议组合">
        <Checkbox label={`同时存为常用组合「${stack.name}」`} checked={saveStack} disabled={busy} onCheckedChange={checked => setSaveStack(Boolean(checked))} />
        <p className="ds-hint">{stack.note}（包含：{stackIndexes.map(index => drafts[index]!.name || `草稿 ${index + 1}`).join('、')}；以上草稿都保存后才会存组合）</p>
      </div>}
    </Stack>}
  </Dialog>;
}
