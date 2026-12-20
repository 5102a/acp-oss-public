import { Inline, Alert, Button, Field, Input, Select, Textarea } from '../../design-system/index.ts';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { HttpCreativePlatformApi } from '@acp/sdk/client';
import type { WorkbenchTaskSummary } from '@acp/contract/tasks';
import type { InlineCapabilityCatalog } from '@acp/contract';
import type { ImageRegionEditBindingCatalog, ImageWorkspaceView } from '@acp/contract/image';
import { formatApiError } from '../../api.ts';
import { ImageSourcePicker, type ImageSourcePurpose } from './ImageCompare.tsx';
import { ImagePromptEnhancer } from './ImagePromptEnhancer.tsx';
import { GenerationCopiesForm } from '../workbench/GenerationCopiesForm.tsx';
import { submitImageCandidate } from './image-candidate-client.ts';
import { imageUrl } from './image-compare.ts';
import { uploadReference, uploadFailure, type ReferenceImage, type ReferenceList } from './image-reference.ts';
import { regionChoices, regionDraftCanChange, regionEditRequest, regionPrepared, regionRequestRefused, regionSiteLabel, restoreRegionDraft, type RegionDraft, type RegionFields } from './image-region-edit.ts';

const sdk = new HttpCreativePlatformApi('/api');
const emptyFields: RegionFields = { source: null, mask: null, replacements: [null, null], prompt: '', seed: '0', crop: '1024' };

export function ImageRegionEdit({ view, references, referenceError, initialSource, onUploaded, onRefresh }: {
  view: ImageWorkspaceView; references: ReferenceList | null; referenceError: string; initialSource: string | null;
  onUploaded: (image: ReferenceImage) => void; onRefresh: () => Promise<void>;
}): JSX.Element {
  const [catalog, setCatalog] = useState<ImageRegionEditBindingCatalog | null>(null), [catalogError, setCatalogError] = useState(''), [local, setLocal] = useState<InlineCapabilityCatalog | null>(null);
  const [bindingId, setBindingId] = useState(''), [fields, setFields] = useState<RegionFields>(() => ({ ...emptyFields, source: initialSource }));
  const [draft, setDraft] = useState<RegionDraft | null>(null), [restored, setRestored] = useState(false), [task, setTask] = useState<WorkbenchTaskSummary | null>(null);
  const [busy, setBusy] = useState(false), [uploading, setUploading] = useState<ImageSourcePurpose | null>(null), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const alive = useRef(true), fieldsRef = useRef(fields), pending = useRef<RegionDraft | null>(null), inFlight = useRef(false);
  fieldsRef.current = fields;
  const storageKey = `acp-image-region-edit:${view.project_id}`, choices = regionChoices(catalog, local), binding = choices.find(item => item.binding_id === bindingId);
  const refreshCatalog = useCallback(async () => {
    try { const value = await sdk.image.regionEditBindings(); if (alive.current) { setCatalog(value); setCatalogError(''); } }
    catch (failure) { if (alive.current) { setCatalog(null); setCatalogError(formatApiError(failure)); } }
    // This machine is optional: when its entries cannot be read the page offers the sites' choices only; a local choice appears only for an entry that is ready.
    try { const value = await sdk.workflows.inlineCapabilities({ kind: 'region_edit', site: 'local' }); if (alive.current) setLocal(value); }
    catch { if (alive.current) setLocal(null); }
  }, []);
  useEffect(() => {
    alive.current = true;
    try { const saved = restoreRegionDraft(localStorage.getItem(storageKey), view.project_id); pending.current = saved; setDraft(saved); setRestored(true); }
    catch (failure) { setError(formatApiError(failure)); }
    void refreshCatalog();
    return () => { alive.current = false; };
  }, [storageKey, view.project_id, refreshCatalog]);
  const job = draft?.job_id ? view.jobs.find(item => item.job_id === draft.job_id) : undefined;
  useEffect(() => {
    let current = true; setTask(null);
    if (draft?.job_id) void sdk.tasks.getWorkbenchTask('graph_job', draft.job_id, view.project_id).then(detail => {
      if (current && detail.task.source_id === draft.job_id && detail.task.project_id === view.project_id) setTask(detail.task);
    }).catch(() => { /* Missing task facts keep the submitted request locked. */ });
    return () => { current = false; };
  }, [draft?.job_id, job?.updated_at, view.project_id]);
  const save = (value: RegionDraft) => {
    // A durable original key must exist before either prepare or paid submission can leave this tab.
    try { localStorage.setItem(storageKey, JSON.stringify(value)); }
    catch { throw new Error('浏览器无法保存原请求状态，已停止后续操作；若先前已提交，请在共用任务中核对，勿重提。'); }
    pending.current = value; if (alive.current) setDraft(value);
  };
  const run = async (action: () => Promise<void>) => {
    if (inFlight.current) return; inFlight.current = true; setBusy(true); setError(''); setNotice('');
    try { await action(); } catch (failure) { if (alive.current) setError(formatApiError(failure)); }
    finally { inFlight.current = false; if (alive.current) setBusy(false); }
  };
  const prepare = () => run(async () => {
    const intent = pending.current ?? { binding_id: bindingId, request: regionEditRequest(view, references, binding, fields, crypto.randomUUID()), prepared: null, submit_attempted: false, job_id: null };
    save(intent);
    let result;
    try {
      result = regionPrepared(await sdk.image.regionEdit(view.project_id, intent.request), view.project_id, intent);
    } catch (failure) {
      if (regionRequestRefused(failure)) {
        localStorage.removeItem(storageKey); pending.current = null; if (alive.current) setDraft(null);
        throw new Error(`${formatApiError(failure)}。准备已被拒绝，请修正输入后重新准备；尚未提交生成。`);
      }
      throw new Error(`${formatApiError(failure)}。原请求已保留，可重放同一准备；不会自动提交生成。`);
    }
    save({ ...intent, prepared: result });
    if (alive.current) { setNotice('已冻结输入并准备候选；尚未提交生成。'); await onRefresh(); }
  });
  const submit = () => run(async () => {
    const intent = pending.current;
    if (!intent?.prepared || intent.submit_attempted) return;
    save({ ...intent, submit_attempted: true });
    try {
      const result = await submitImageCandidate(sdk, view.project_id, intent.prepared.node_id);
      if (result.project_id !== view.project_id || result.node_id !== intent.prepared.node_id) throw new Error('提交返回的任务身份不符');
      save({ ...intent, submit_attempted: true, job_id: result.job_id });
      if (alive.current) setNotice(`已收到原任务 ${result.job_id}；以共用任务事实为准。`);
    } catch (failure) {
      if (regionRequestRefused(failure)) {
        save({ ...intent, submit_attempted: false });
        if (alive.current) setError(`提交被拒绝：${formatApiError(failure)}。原候选和原键保留，修复后可明确提交同一候选。`);
      } else if (alive.current) setError(`提交结果未知：${formatApiError(failure)}。原候选和请求键已保留，请观察原任务；此处不会付费重提。`);
    } finally { if (alive.current) await onRefresh(); }
  });
  const changeInput = () => {
    if (!draft || !regionDraftCanChange(draft, task)) return;
    try { localStorage.removeItem(storageKey); pending.current = null; setDraft(null); setTask(null); setError(''); setNotice('可以修改输入后重新准备；原候选与原任务仍保留。'); }
    catch (failure) { setError(formatApiError(failure)); }
  };
  const pick = (purpose: ImageSourcePurpose, id: string | null) => setFields(current => purpose === 'base' ? { ...current, source: id } : purpose === 'mask' ? { ...current, mask: id }
    : { ...current, replacements: purpose === 'replacement_1' ? [id, current.replacements[1]] : [current.replacements[0], id] });
  const valueOf = (purpose: ImageSourcePurpose, current = fieldsRef.current) => purpose === 'base' ? current.source : purpose === 'mask' ? current.mask : current.replacements[purpose === 'replacement_1' ? 0 : 1];
  const upload = async (purpose: ImageSourcePurpose, file: File) => {
    if (inFlight.current || pending.current) return;
    const before = valueOf(purpose); inFlight.current = true; setUploading(purpose); setError('');
    try {
      const image = await uploadReference(sdk, view.project_id, file, localStorage);
      if (alive.current) { onUploaded(image); if (valueOf(purpose) === before) pick(purpose, image.material_id); }
    } catch (failure) { if (alive.current) setError(uploadFailure(failure)); }
    finally { inFlight.current = false; if (alive.current) setUploading(null); }
  };
  let blocker = '';
  if (!draft) try { regionEditRequest(view, references, binding, fields, 'validation-only'); } catch (failure) { blocker = formatApiError(failure); }
  const picker = (purpose: ImageSourcePurpose) => <ImageSourcePicker key={purpose} purpose={purpose} view={view} value={valueOf(purpose, fields)} onChange={id => pick(purpose, id)}
    disabled={busy || Boolean(uploading)} references={references} referenceError={referenceError}
    upload={{ busy: Boolean(uploading), error: '', onFile: file => { void upload(purpose, file); } }} />;
  return <section className="ds-card is-block iw-composer iw-region-edit" aria-label="区域蒙版编辑">
    <h3 className="ds-section-title is-h3">区域蒙版编辑</h3><p className="iw-compare-note">指定底图、白色编辑区域及有序替换参考。先核验并冻结输入，再明确提交；不会改写原图或自动生成。</p>
    {error && <Alert tone="danger">{error}</Alert>}{notice && <Alert>{notice}</Alert>}
    {catalogError && <Alert tone="danger">区域方案读取失败：{catalogError}</Alert>}
    <Button type="button" disabled={busy} onClick={() => void refreshCatalog()}>刷新区域方案资格</Button>
    {catalog && !choices.some(item => item.ready) && <div role="status"><p>当前没有通过资格核验的区域方案。</p><ul>{catalog.bindings.map(item => <li key={item.binding_id}>{item.title}：{item.reason}</li>)}</ul></div>}
    {!draft ? <form onSubmit={event => { event.preventDefault(); if (restored && !blocker && !uploading) void prepare(); }}>
      <Field label="固定区域与方案"><Select value={bindingId} onValueChange={setBindingId} disabled={busy || Boolean(uploading)}>
        <option value="">明确选择区域及替换参考数量</option>{choices.map(item => <option key={item.binding_id} value={item.binding_id}>{item.title} · {regionSiteLabel(item.region)} · {item.replacement_count} 张替换参考{item.ready ? '' : '（不可用）'}</option>)}</Select></Field>
      {binding && <p role={binding.ready ? 'status' : 'alert'}>{binding.reason}{binding.missing_nodes.length > 0 && `；缺少节点：${binding.missing_nodes.join('、')}`}</p>}
      {catalog && choices.length === 0 && <p>当前未登记区域编辑资格，不能准备或提交。</p>}
      <div className="iw-region-input-grid">{picker('base')}{picker('mask')}{picker('replacement_1')}{binding?.replacement_count === 2 && picker('replacement_2')}</div>
      <Field label="区域修改要求"><Textarea value={fields.prompt} maxLength={12000} rows={3} disabled={busy} onChange={event => setFields({ ...fields, prompt: event.target.value })} /></Field>
      <ImagePromptEnhancer projectId={view.project_id} disabled={busy || Boolean(uploading) || !binding?.ready || fields.replacements.slice(0, binding?.replacement_count).some(id => !id)}
        input={{ binding_id: bindingId, prompt: fields.prompt, source_material_id: fields.source, mask_material_id: fields.mask, replacement_material_ids: fields.replacements.slice(0, binding?.replacement_count).filter((id): id is string => Boolean(id)) }}
        onApply={prompt => setFields(current => ({ ...current, prompt }))} />
      <div className="iw-region-parameters"><Field label="固定种子"><Input type="number" min={0} max={4294967295} step={1} required value={fields.seed} disabled={busy} onChange={event => setFields({ ...fields, seed: event.target.value })} /></Field>
        <Field label="裁剪尺寸（像素，32 的倍数）"><Input type="number" min={64} max={8192} step={32} required value={fields.crop} disabled={busy} onChange={event => setFields({ ...fields, crop: event.target.value })} /></Field></div>
      {blocker && <p className="iw-source-stale">{blocker}</p>}
      <Button className="iw-primary" variant="primary" type="submit" disabled={!restored || busy || Boolean(uploading) || Boolean(blocker)}>仅核验并准备区域编辑</Button>
    </form> : <>
      {draft.prepared && <GenerationCopiesForm projectId={view.project_id} mediaLabel="图片" nodes={[{ node_id: draft.prepared.node_id, label: "当前区域编辑提示词与参数" }]} onQueued={() => void onRefresh()} />}
      <p>已保存原请求；{regionSiteLabel(draft.request.region)} · {draft.request.replacement_refs.length} 张替换参考 · 种子 {draft.request.seed} · 裁剪 {draft.request.crop_size} 像素</p>
      <p>{draft.request.prompt}</p><div className="iw-region-sources">{[{ label: '底图', ref: draft.request.source }, { label: '白色区域蒙版', ref: draft.request.mask }, ...draft.request.replacement_refs.map((ref, i) => ({ label: `替换参考 ${i + 1}`, ref }))].map(item =>
        <figure key={item.label}><img src={imageUrl(item.ref.material_id)} alt={item.label} /><figcaption>{item.label}</figcaption></figure>)}</div>
      <details><summary>查看冻结输入与来源</summary><pre className="iw-region-frozen">{JSON.stringify({ binding_id: draft.binding_id, ...draft.request }, null, 2)}</pre></details>
      {draft.prepared ? <p>候选：{draft.prepared.node_id} · 图修订 {draft.prepared.graph_revision}{draft.job_id && <><br />原任务：{draft.job_id}</>}</p> : <p>准备结果尚未确认；只可重放以上原请求。</p>}
      {task && <p role="status">{task.status_text}</p>}
      <Inline className="iw-actions">{!draft.prepared && <Button type="button" disabled={busy} onClick={() => void prepare()}>重放原准备请求</Button>}
        {draft.prepared && !draft.submit_attempted && <Button type="button" disabled={busy} onClick={() => void submit()}>{draft.request.region === 'local' ? '提交此候选在本机生成（免费）' : '提交此候选生成（可能计费）'}</Button>}
        {draft.submit_attempted && <Button type="button" disabled={busy} onClick={() => void run(onRefresh)}>观察原任务</Button>}
        {regionDraftCanChange(draft, task) && <Button type="button" disabled={busy} onClick={changeInput}>修改输入并重新准备</Button>}
        <a href={`/tasks?project_id=${encodeURIComponent(view.project_id)}`}>查看共用任务与恢复</a></Inline>
      {draft.submit_attempted && !task && <p role="status">原提交尚未读到确定结果；不创建替代任务。</p>}
    </>}
  </section>;
}
