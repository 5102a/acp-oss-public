import { ASSET_CATEGORY_LABELS, STYLE_DIMENSIONS, STYLE_DIMENSION_IDS, STYLE_TRAITS, type AssetCategory, type StyleDimensionId, type StyleTrait } from '@acp/contract/assets';
import { FormSection, Stack, FormGrid, Inline, Alert, Button, Checkbox, Field, Input, Select, Textarea, ToggleTag } from '../../design-system/index.ts';
import { TRAIT_LABELS, nextVariantId, withDimension, type DefinitionDraft, type FormCheck } from './style-library-model.ts';

type TraitField = 'provides' | 'excludes' | 'claims' | 'needs_visible';
const TRAIT_FIELDS: ReadonlyArray<{ key: TraitField; label: string; hint: string }> = [
  { key: 'provides', label: '本预设带来的特征', hint: '别的预设据此判断能不能叠加，例如写实摄影、暖调。' },
  { key: 'excludes', label: '不能和这些特征同用', hint: '选中后，带这些特征的预设不能和本预设一起选。' },
  { key: 'claims', label: '占用的细节', hint: '例如痣、雀斑：别的预设会自动避开已被占用的细节。' },
  { key: 'needs_visible', label: '画面里需要看得见', hint: '例如耳朵、全身：系统会据此提醒构图。' },
];
const MAX_VARIANTS = 8;

/**
 * The fields of one custom 风格预设, controlled: five plain fields first (name, one-line summary, dimension with its categories, the two texts, the hint), the rotating styles and
 * the trait lists under 高级. The findings of the contract's check (schema, named references, platform rules, advice) sit under the fields, live, so a refusal is read before the
 * save button is pressed.
 */
export function StylePresetForm({ draft, onChange, check, disabled = false, showSchema }: {
  draft: DefinitionDraft; onChange: (next: DefinitionDraft) => void; check: FormCheck; disabled?: boolean; showSchema: boolean;
}) {
  const allowed = STYLE_DIMENSIONS[draft.dimension].applies_to as readonly AssetCategory[];
  const patch = (next: Partial<DefinitionDraft>) => onChange({ ...draft, ...next });
  const toggleTrait = (key: TraitField, trait: StyleTrait, on: boolean) => patch({ [key]: on ? [...draft[key], trait] : draft[key].filter(item => item !== trait) } as Partial<DefinitionDraft>);
  const setVariant = (index: number, next: Partial<DefinitionDraft['variants'][number]>) => patch({ variants: draft.variants.map((item, at) => at === index ? { ...item, ...next } : item) });
  const schema = showSchema ? check.schema : [];
  return <Stack className="sl-form">
    <FormGrid className="sl-form-grid">
      <Field label="名称" hint="最多 24 个字；候选图的标签会用这个名字，不能和别的预设重名。" required><Input maxLength={24} value={draft.name} disabled={disabled} onChange={event => patch({ name: event.target.value })} /></Field>
      <Field label="方面" hint={`${STYLE_DIMENSIONS[draft.dimension].mode === 'single' ? '这一方面单选' : `这一方面最多叠加 ${STYLE_DIMENSIONS[draft.dimension].max} 个`}。`}>
        <Select value={draft.dimension} disabled={disabled} onValueChange={value => onChange(withDimension(draft, value as StyleDimensionId))}>
          {STYLE_DIMENSION_IDS.map(id => <option key={id} value={id}>{STYLE_DIMENSIONS[id].label}</option>)}
        </Select></Field>
    </FormGrid>
    <Field label="一句话概述" hint="最多 80 个字，列表和卡片上显示这一句。" required><Input maxLength={80} value={draft.summary} disabled={disabled} onChange={event => patch({ summary: event.target.value })} /></Field>
    <FormSection title="适用类别" disabled={disabled}>
      {(Object.keys(ASSET_CATEGORY_LABELS) as AssetCategory[]).map(category => <Checkbox key={category} label={ASSET_CATEGORY_LABELS[category]} checked={draft.applies_to.includes(category)} disabled={disabled || !allowed.includes(category)}
        onCheckedChange={checked => patch({ applies_to: checked ? [...draft.applies_to, category] : draft.applies_to.filter(item => item !== category) })} />)}
    </FormSection>
    <FormGrid className="sl-form-grid"><Field label="英文片段（给文生图）" hint="用正面、可观察的描述：颜色、材质、光线方向、构图。不写权重语法，不点名画师、作品、角色、真人、品牌或工作室。" required>
      <Textarea maxLength={600} value={draft.prompt.en} disabled={disabled} onChange={event => patch({ prompt: { ...draft.prompt, en: event.target.value } })} /></Field>
    <Field label="中文片段（给设计与编辑）" hint="和英文片段说同一件事，最多 300 个字。" required>
      <Textarea maxLength={300} value={draft.prompt.zh} disabled={disabled} onChange={event => patch({ prompt: { ...draft.prompt, zh: event.target.value } })} /></Field></FormGrid>
    <Field label="选择器里的提示" hint="选中这个预设时，在生成面板里显示的一句话，最多 160 个字。" required><Input maxLength={160} value={draft.ui.hint} disabled={disabled} onChange={event => patch({ ui: { ...draft.ui, hint: event.target.value } })} /></Field>

    <details className="sl-advanced"><summary>高级：每张轮换的款式与特征标签</summary>
      <Stack className="sl-advanced-body">
        <Inline className="sl-section-head"><strong>轮换款式 · {draft.variants.length}/{MAX_VARIANTS}</strong>
          <Button size="sm" disabled={disabled || draft.variants.length >= MAX_VARIANTS} onClick={() => patch({ variants: [...draft.variants, { id: nextVariantId(draft.variants), label: '', en: '', zh: '' }] })}>添加款式</Button></Inline>
        <p className="ds-hint">有款式时，每张候选只拿到其中一款，同一批里尽量不重复；没有款式时整批用上面的片段。</p>
        {draft.variants.map((variant, index) => <div key={variant.id} className="sl-variant" role="group" aria-label={`款式 ${index + 1}`}>
          <Field label="款式名"><Input maxLength={24} value={variant.label} disabled={disabled} onChange={event => setVariant(index, { label: event.target.value })} /></Field>
          <Field label="英文（含上面片段的方向）"><Textarea maxLength={240} value={variant.en} disabled={disabled} onChange={event => setVariant(index, { en: event.target.value })} /></Field>
          <Field label="中文"><Textarea maxLength={160} value={variant.zh} disabled={disabled} onChange={event => setVariant(index, { zh: event.target.value })} /></Field>
          <Button size="sm" variant="quiet" disabled={disabled} onClick={() => patch({ variants: draft.variants.filter((_, at) => at !== index) })}>删除这一款</Button>
        </div>)}
        {TRAIT_FIELDS.map(field => <Stack key={field.key} className="sl-traits" role="group" aria-label={field.label}>
          <strong>{field.label}</strong><span className="ds-hint">{field.hint}</span>
          <Inline className="sl-trait-options">{STYLE_TRAITS.map(trait => <ToggleTag key={trait} pressed={draft[field.key].includes(trait)} disabled={disabled} onPressedChange={on => toggleTrait(field.key, trait, on)}>{TRAIT_LABELS[trait]}</ToggleTag>)}</Inline>
        </Stack>)}
      </Stack>
    </details>

    {(schema.length > 0 || check.errors.length > 0) && <Alert tone="danger" title="暂时不能保存" role="alert">
      <ul className="sl-findings">{schema.map(item => <li key={item}>{item}</li>)}{check.errors.map(item => <li key={item.code + item.path + item.message}>{item.message}<span className="ds-hint">　{item.fix}</span></li>)}</ul>
    </Alert>}
    {check.warnings.length > 0 && <Alert tone="warn" title="建议修改（不影响保存）">
      <ul className="sl-findings">{check.warnings.map(item => <li key={item.code + item.path + item.message}>{item.message}<span className="ds-hint">　{item.fix}</span></li>)}</ul>
    </Alert>}
  </Stack>;
}
