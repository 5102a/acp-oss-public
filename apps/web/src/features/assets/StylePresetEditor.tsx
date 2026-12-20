import { useEffect, useMemo, useRef, useState } from 'react';
import { ASSET_CATEGORY_LABELS, STYLE_DIMENSIONS, type StylePresetProvenance, type StylePresetView } from '@acp/contract/assets';
import { formatApiError } from '../../api.ts';
import { Alert, Button, Dialog, Loading, StatusChip } from '../../design-system/index.ts';
import { StylePresetForm } from './StylePresetForm.tsx';
import { TRAIT_LABELS, blankDefinition, checkDraft, draftOf, sourceTag, type DefinitionDraft } from './style-library-model.ts';
import type { StyleLibraryActions } from './style-library-actions.ts';

export type EditorTarget =
  | { mode: 'create'; initial?: DefinitionDraft; source?: 'manual' | 'ai_draft'; provenance?: StylePresetProvenance }
  | { mode: 'edit'; presetId: string }
  | { mode: 'view'; presetId: string };

/**
 * Create, edit or read a 风格预设. Create and edit share the form; saving an edit appends a new version (the dialog says which). A built-in preset opens read-only
 * with the one way forward written on it: copy it as your own.
 */
export function StylePresetEditor({ target, actions, onClose, onSaved, onCopy }: {
  target: EditorTarget; actions: Pick<StyleLibraryActions, 'getStylePreset' | 'createStylePreset' | 'updateStylePreset'>; onClose: () => void;
  onSaved: (message: string) => void; onCopy?: (presetId: string) => void;
}) {
  const loadsPreset = target.mode !== 'create';
  const [view, setView] = useState<StylePresetView | null>(null), [loadError, setLoadError] = useState('');
  const [draft, setDraft] = useState<DefinitionDraft>(() => target.mode === 'create' ? target.initial ?? blankDefinition() : blankDefinition());
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [touched, setTouched] = useState(false);
  const requestKey = useRef(crypto.randomUUID());
  useEffect(() => {
    if (target.mode === 'create') return;
    let live = true;
    actions.getStylePreset(target.presetId).then(result => { if (live) { setView(result); setDraft(draftOf(result.definition)); } })
      .catch(cause => { if (live) setLoadError(formatApiError(cause)); });
    return () => { live = false; };
  // The target never changes while the dialog is open.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const check = useMemo(() => checkDraft(draft), [draft]);
  const editing = target.mode === 'edit', readOnly = target.mode === 'view';
  const change = (next: DefinitionDraft) => {
    // The aspect of an existing preset is fixed (the Runtime refuses to change it): the select snaps back and says why, the other edits stay.
    const kept = editing && next.dimension !== draft.dimension;
    setDraft(kept ? { ...next, dimension: draft.dimension, applies_to: draft.applies_to } : next);
    setError(kept ? '预设的方面创建后不能修改；需要另一个方面时请新建一个预设，原来的可以归档。' : ''); requestKey.current = crypto.randomUUID();
  };
  const save = async () => {
    setTouched(true);
    if (busy || !check.ok || !check.definition) return;
    setBusy(true); setError('');
    try {
      if (target.mode === 'create') {
        const result = await actions.createStylePreset({ definition: check.definition, source: target.source ?? 'manual', idempotency_key: requestKey.current, ...(target.provenance ? { provenance: target.provenance } : {}) });
        onSaved(`已保存「${result.preset?.name ?? draft.name}」（第 ${result.preset?.version ?? 1} 版）`);
      } else if (target.mode === 'edit' && view) {
        const result = await actions.updateStylePreset(view.preset_id, { base_revision: view.revision, definition: check.definition });
        onSaved(result.saved ? `「${result.preset?.name ?? draft.name}」已保存为第 ${result.preset?.version} 版` : '内容没有变化，没有产生新版本');
      }
    } catch (cause) { setError(formatApiError(cause)); } finally { setBusy(false); }
  };
  const title = target.mode === 'create' ? '新建风格预设' : readOnly ? `${view?.name ?? '风格预设'} · 内置` : `编辑「${view?.name ?? ''}」`;
  const waiting = loadsPreset && !view && !loadError;
  return <Dialog open closeOnOverlay={readOnly} size="wide" title={title} onClose={() => { if (!busy) onClose(); }}
    description={target.mode === 'create' ? '写好后立刻可以在生成面板里选用。保存前会先检查：不能点名画师、作品、角色、真人、品牌，也不能违反平台的画面规则。'
      : readOnly ? '内置预设只读。需要改动时先复制成自己的预设，再修改副本。' : view ? `现在是第 ${view.version} 版；保存后成为第 ${view.version + 1} 版，已开始的批次不受影响，旧版本可在版本历史里查看。` : undefined}
    footer={<>
      <Button onClick={onClose} disabled={busy}>{readOnly ? '关闭' : '取消'}</Button>
      {readOnly && view && onCopy && (view.post_pass?.accent
        ? <Button variant="primary" disabled title="这个预设靠生成后的图片编辑添加，复制出来不会有效果">不能复制</Button>
        : <Button variant="primary" onClick={() => onCopy(view.preset_id)}>复制为我的</Button>)}
      {!readOnly && <Button variant="primary" busy={busy} disabled={waiting || Boolean(loadError) || (touched && !check.ok)} onClick={() => void save()}>{editing ? '保存为新版本' : '保存预设'}</Button>}
    </>}>
    {loadError && <Alert tone="danger">{loadError}</Alert>}{waiting && <Loading label="正在读取预设…" />}
    {error && <Alert tone="danger">{error}</Alert>}
    {readOnly && view ? <ReadOnlyPreset view={view} /> : !waiting && !loadError && <StylePresetForm draft={draft} onChange={change} check={check} disabled={busy} showSchema={touched || editing} />}
  </Dialog>;
}

function ReadOnlyPreset({ view }: { view: StylePresetView }) {
  const definition = view.definition;
  return <div className="sl-readonly">
    <p className="sl-badges"><StatusChip tone="neutral">{sourceTag(view)}</StatusChip><StatusChip tone="neutral">{STYLE_DIMENSIONS[view.dimension as keyof typeof STYLE_DIMENSIONS]?.label ?? view.dimension}</StatusChip>
      <span className="ds-hint">适用：{view.applies_to.map(item => ASSET_CATEGORY_LABELS[item]).join('、')} · 第 {view.version} 版</span></p>
    <p>{view.summary}</p><p className="ds-hint">{view.ui.hint}</p>
    <dl className="sg-kv">
      <div><dt>英文片段</dt><dd>{definition.prompt.en}</dd></div>
      <div><dt>中文片段</dt><dd>{definition.prompt.zh}</dd></div>
      {definition.variants.length > 0 && <div><dt>轮换款式</dt><dd><ul className="sl-findings">{definition.variants.map(item => <li key={item.id}><strong>{item.label}</strong>　{item.zh}</li>)}</ul></dd></div>}
      {definition.provides.length > 0 && <div><dt>带来的特征</dt><dd>{definition.provides.map(item => TRAIT_LABELS[item]).join('、')}</dd></div>}
      {definition.excludes.length > 0 && <div><dt>不能同用的特征</dt><dd>{definition.excludes.map(item => TRAIT_LABELS[item]).join('、')}</dd></div>}
      {view.post_pass && <div><dt>后处理</dt><dd>{view.post_pass.label_zh}（每张另提交一次云端图片编辑{view.post_pass.accent ? '，和同批其他带编辑的预设合并为一次' : ''}）</dd></div>}
    </dl>
  </div>;
}
