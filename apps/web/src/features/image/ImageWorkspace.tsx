import React, { useEffect, useRef, useState } from 'react';
import { Stack, CardGrid, Inline, Alert, Button, Card, Dialog, EmptyState, Field, Input, Loading, MediaFrame, Page, PageHeader, Pagination, Steps, Textarea, Radio, RadioGroup, ToggleTag, usePagedItems } from '../../design-system/index.ts';
import { ImagePreview, type PreviewItem } from '../../ImagePreview.tsx';
import { ImageRefineActions } from '../../ImageRefineActions.tsx';
import { MediaInfoBadge } from '../../MediaInfoBadge.tsx';
import { imageApi, imageReferenceApi } from './image-api.ts';
import { LazySuspense } from '../../lazy-recovery.tsx';
import { PlatformError } from '@acp/contract/errors';
import type { ImageAspect, ImageBindingCatalog, ImageWorkspaceView } from '@acp/contract/image';
import { formatApiError, materialPosterUrl } from '../../runtime-api.ts';
import { ProjectTasks } from '../tasks/ProjectTasks.tsx';
import { submitGenerationCopies } from '../workbench/generation-copies-client.ts';
import { submitImageCandidate } from './image-candidate-client.ts';
import { subscribeRuntimeRefresh } from '../workbench/runtime-event-refresh.ts';
import { UsageLine } from '../workbench/UsageLine.tsx';
import { useWorkbenchCapabilities } from '../workbench/useWorkbenchCapabilities.ts';
import { candidateNumber, imageUrl, referenceLabel, sourceProblem, sourceText } from './image-compare.ts';
import { ImageCompare, ImageSourcePicker } from './ImageCompare.tsx';
const ImageRegionEdit = React.lazy(() => import('./ImageRegionEdit.tsx').then(module => ({ default: module.ImageRegionEdit })));
import { ImagePromptEnhancer } from './ImagePromptEnhancer.tsx';
const PromptAssetLibrary = React.lazy(() => import('../prompts/PromptAssetLibrary.tsx').then(module => ({ default: module.PromptAssetLibrary })));
import { promptSourceFromUrl, readImagePrompt } from '../prompts/prompt-reuse.ts';
import { PromptEnhancementDetails } from '../workbench/PromptEnhancementDetails.tsx';
import { GeneratedOutputButton } from '../assets/GeneratedOutputButton.tsx';
import {
  ASPECT_LABEL, IMAGE_MODE_LABEL, aspectChoices, capReached, chooseSite, generateFailure, heldRequest, imageCandidateRequest, imageInitialStep, imageFrame, imageToolAvailability, imageUsage, latestReads, reusedImageParameters, type HeldRequest, type ImageCreationStep,
} from './image-workspace-state.ts';
import { loadReferences, uploadFailure, uploadLanding, uploadProblem, uploadReference, withReference, type ReferenceList } from './image-reference.ts';
import '../workbench/usage-line.css';
import './image-workbench.css';
import { ImageCandidateCard } from './ImageCandidateCard.tsx';
type WorkspaceSummary = Awaited<ReturnType<typeof imageApi.list>>['workspaces'][number];
const message = formatApiError;
const browserKeys = () => { try { return localStorage; } catch { return null; } };

export function ImageWorkspace(): JSX.Element {
  const [preview, setPreview] = useState<number | null>(null), [resultPreview, setResultPreview] = useState<PreviewItem | null>(null);
  const [step, setStep] = useState<ImageCreationStep>('idea'), [comparing, setComparing] = useState(false);
  const stageRef = useRef<HTMLDivElement>(null), focusStep = useRef(false), openedStep = useRef<string | null>(null);
  const [list, setList] = useState<WorkspaceSummary[] | null>(null), [bindings, setBindings] = useState<ImageBindingCatalog['bindings']>([]);
  const listSequence = useRef(0);
  const [workspace, setWorkspace] = useState<ImageWorkspaceView | null>(null), [projectId, setProjectId] = useState(() => typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('image_project'));
  const [title, setTitle] = useState('新的图片作品'), [prompt, setPrompt] = useState(''), [aspect, setAspect] = useState<ImageAspect | null>(null), [source, setSource] = useState<string | null>(null);
  const [copiesInput, setCopiesInput] = useState('1');
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [supported, setSupported] = useState(true);
  const [catalogReady, setCatalogReady] = useState(false);
  const projectPage = usePagedItems(list ?? [], 'images');
  const candidatePage = usePagedItems(workspace?.candidates ?? [], projectId ?? '');
  const [promptAssetsOpen, setPromptAssetsOpen] = useState(false), [creating, setCreating] = useState(false);
  const [promptSource, setPromptSource] = useState(() => promptSourceFromUrl(typeof location === 'undefined' ? '' : location.search));
  const [reuseNotice, setReuseNotice] = useState(''), promptRef = useRef<HTMLTextAreaElement>(null);
  const [operation, setOperation] = useState<'normal' | 'native_region' | 'local_edit' | 'upscale'>('normal'), [mask, setMask] = useState<string | null>(null);
  const requestRef = useRef<HeldRequest | null>(null), createRef = useRef<{ name: string; key: string } | null>(null);
  const [references, setReferences] = useState<ReferenceList | null>(null), [referenceError, setReferenceError] = useState('');
  const [uploading, setUploading] = useState(false), [uploadError, setUploadError] = useState('');
  const projectRef = useRef(projectId), sourceRef = useRef(source), maskRef = useRef(mask);
  projectRef.current = projectId; sourceRef.current = source; maskRef.current = mask;
  const [show] = useState(() => latestReads<ImageWorkspaceView>(() => projectRef.current, setWorkspace));
  const [showReferences] = useState(() => latestReads<ReferenceList>(() => projectRef.current, setReferences));
  // Which entries have a ready route right now (read once, cached; entries without one are hidden, their history stays).
  const capabilities = useWorkbenchCapabilities();
  const canGenerate = capabilities.available('text_to_image'), canEdit = capabilities.available('image_edit');
  const { publicLocalEdit: canPublicRegion, nativeLocalEdit: canNativeRegion, upscale: canUpscale } = imageToolAvailability(catalogReady ? bindings : null,
    capabilities.bindingIds('image_local_edit'), capabilities.bindingIds('upscale'));
  const mode = operation === 'local_edit' || operation === 'upscale' ? operation : source ? 'edit' : 'generate';
  const entryReady = mode === 'local_edit' ? canPublicRegion : mode === 'upscale' ? canUpscale : mode === 'edit' ? canEdit : canGenerate;
  const blockedSource = sourceProblem(workspace, projectId, source, references) ?? (mode !== 'generate' && !source ? '先选择源图' : null);
  const blockedMask = mode === 'local_edit' ? mask ? sourceProblem(workspace, projectId, mask, references) : '先选择与源图同尺寸的黑白 PNG 蒙版' : null;
  const sourceCandidate = workspace?.candidates.find(c => c.material_id === source) ?? null;
  const sourceReference = !sourceCandidate && references?.project_id === projectId ? references.images.find(image => image.material_id === source) ?? null : null;
  // An edit keeps its source image's frame; a source whose frame was recorded locks the choice to it.
  const lockedAspect = source ? sourceCandidate?.aspect ?? null : null, frame = imageFrame(aspect, source, lockedAspect);
  const site = chooseSite(bindings, mode, frame), choices = aspectChoices(bindings, mode, lockedAspect);
  const copies = Number(copiesInput), copiesValid = Number.isInteger(copies) && copies >= 1 && copies <= Math.min(12, workspace?.generation.remaining ?? 12);
  const capMessage = workspace ? capReached(workspace.generation) : null;
  const ideaReady = operation === 'native_region' || operation === 'upscale' || Boolean(prompt.trim());
  const go = (next: ImageCreationStep) => { focusStep.current = true; setStep(next); };
  useEffect(() => {
    if (focusStep.current) { focusStep.current = false; stageRef.current?.focus(); }
  }, [step]);
  useEffect(() => {
    if (workspace?.project_id === projectId && openedStep.current !== projectId) {
      openedStep.current = projectId; setStep(imageInitialStep(workspace));
    }
  }, [workspace, projectId]);
  useEffect(() => {
    if (!projectId || !promptSource) return;
    let active = true; setBusy(true);
    void readImagePrompt(imageReferenceApi, promptSource).then(text => {
      if (!active) return;
      setPrompt(text); setReuseNotice('已带入提示词。可直接使用或继续调整；核对画幅与参考后提交生成。'); setStep('idea'); setBusy(false); setPromptSource(null);
      const url = new URL(location.href); for (const key of ['prompt_asset', 'prompt_project', 'prompt_enhancement']) url.searchParams.delete(key); history.replaceState(null, '', url);
    }).catch(cause => { if (active) setError(message(cause) + '；原提示词保留，可重新打开来源链接重试。'); }).finally(() => { if (active) setBusy(false); });
    return () => { active = false; setBusy(false); };
  }, [projectId, promptSource]);
  const loadList = async () => {
    const request = ++listSequence.current, result = await imageApi.list();
    if (request === listSequence.current) setList(result.workspaces);
  };
  const refresh = async (id = projectRef.current) => {
    await Promise.all([loadList(), id ? show(id, () => imageApi.get(id)) : undefined]);
    setSupported(true);
  };
  // This project's and public images; a failed read is shown in the picker and never blocks candidates or text generation.
  const refreshReferences = (id: string) => showReferences(id, () => loadReferences(imageReferenceApi, id))
    .then(() => { if (projectRef.current === id) setReferenceError(''); }, e => { if (projectRef.current === id) setReferenceError(message(e)); });
  useEffect(() => {
    let alive = true;
    const failed = (e: unknown) => { if (alive) { setSupported(!(e instanceof PlatformError && [404, 405].includes(e.httpStatus))); setError(message(e)); } };
    if (!projectRef.current) void loadList().catch(failed);
    void imageApi.bindings().then(catalog => { if (alive) { setBindings(catalog.bindings); setCatalogReady(true); } }).catch(failed);
    return () => { alive = false; listSequence.current++; };
  }, []);
  useEffect(() => {
    setPreview(null); setWorkspace(null); setSource(null); setMask(null); setAspect(null); setReuseNotice(''); setOperation('normal'); requestRef.current = null;
    setStep('idea'); setComparing(false); openedStep.current = null;
    setReferences(null); setReferenceError(''); setUploading(false); setUploadError('');
    if (!projectId) return;
    void refreshReferences(projectId);
  }, [projectId]);
  useEffect(() => {
    if (!projectId) return;
    const update = async () => {
        try {
          await Promise.all([show(projectId, () => imageApi.get(projectId)), loadList()]);
        } catch (e) { if (projectRef.current === projectId) { setSupported(!(e instanceof PlatformError && [404, 405].includes(e.httpStatus))); setError(message(e)); } }
    };
    const dispose = subscribeRuntimeRefresh(update, { projectId, focusTarget: window, initialRead: true });
    return dispose;
  }, [projectId]);
  const open = (id: string | null) => { const url = new URL(location.href);
    setPromptSource(null); for (const key of ['prompt_asset', 'prompt_project', 'prompt_enhancement']) url.searchParams.delete(key);
    if (id) url.searchParams.set('image_project', id); else url.searchParams.delete('image_project'); history.replaceState(null, '', url); projectRef.current = id; setProjectId(id); };
  const action = async (run: () => Promise<void>) => { if (busy) return; setBusy(true); setError(''); try { await run(); } catch (e) { setError(message(e)); } finally { setBusy(false); } };
  const create = () => action(async () => {
    if (!createRef.current || createRef.current.name !== title) createRef.current = { name: title, key: crypto.randomUUID() };
    const created = await imageApi.create({ name: title, idempotency_key: createRef.current.key }); createRef.current = null;
    setCreating(false); setWorkspace(created); open(created.project_id); await refresh(created.project_id);
  });
  const generate = () => action(async () => {
    if (!projectId || !frame || blockedSource || blockedMask || capMessage || !copiesValid) return;
    const target = projectId, catalog = await imageApi.bindings();
    setBindings(catalog.bindings);
    const currentSite = chooseSite(catalog.bindings, mode, frame);
    if (!currentSite.binding) throw new Error(currentSite.detail);
    const body = imageCandidateRequest(currentSite.binding, { prompt, aspect: frame, source, mask, siteReason: currentSite.reason }), value = JSON.stringify({ ...body, copies });
    const storageKey = `acp-image-prepare:${target}`;
    let saved: string | null = null;
    if (!requestRef.current) try { saved = localStorage.getItem(storageKey); } catch { /* limited browser storage */ }
    requestRef.current = heldRequest(requestRef.current, saved, value, () => crypto.randomUUID());
    try { localStorage.setItem(storageKey, JSON.stringify(requestRef.current)); } catch { /* current tab retains the same key */ }
    try {
      const prepared = await imageApi.prepare(target, { ...body, idempotency_key: requestRef.current.key });
      const { sdk } = await import('../../api.ts');
      if (copies > 1) await submitGenerationCopies(sdk, target, prepared.node_id, copies, requestRef.current.key);
      else await submitImageCandidate(sdk, target, prepared.node_id);
    } catch (e) { throw new Error(generateFailure(e)); }
    requestRef.current = null;
    try { localStorage.removeItem(storageKey); } catch { /* no side effect on remote job */ }
    await refresh(target);
    if (projectRef.current === target) go('results');
  });
  const edit = (materialId: string) => { sourceRef.current = materialId; setSource(materialId); setMask(null); setPrompt(''); setOperation('normal'); go('idea'); };
  const reuse = (candidate: ImageWorkspaceView['candidates'][number]) => {
    const parameters = reusedImageParameters(candidate);
    const previousMode = bindings.find(item => item.binding_id === candidate.binding_id)?.mode;
    setOperation(candidate.mask_material_id ? 'local_edit' : previousMode === 'upscale' ? 'upscale' : 'normal'); setMask(candidate.mask_material_id ?? null);
    sourceRef.current = parameters.source; setSource(parameters.source); setAspect(parameters.aspect); setPrompt(parameters.prompt); setReuseNotice(parameters.notice); go('idea');
  };
  // Choosing a source keeps the prompt; the site is picked again for the mode (generate or edit) at submit time.
  const pickSource = (materialId: string | null) => { sourceRef.current = materialId; setSource(materialId); maskRef.current = null; setMask(null); };
  // The upload registers the file in this project; it becomes the source only if the same work is open and no other source was chosen meanwhile.
  const upload = (file: File, purpose: 'source' | 'mask' = 'source') => {
    const target = projectRef.current, sourceBefore = sourceRef.current, before = purpose === 'mask' ? maskRef.current : sourceBefore, problem = uploadProblem(file);
    if (!target || uploading) return;
    if (problem) { setUploadError(problem); return; }
    setUploading(true); setUploadError('');
    void import('../../api.ts').then(({ sdk }) => uploadReference(sdk, target, file, browserKeys())).then(image => {
      const landing = uploadLanding(target, projectRef.current, before, purpose === 'mask' ? maskRef.current : sourceRef.current);
      if (landing === 'drop') return;
      setReferences(current => withReference(current, target, image));
      if (landing === 'select') {
        if (purpose === 'source') pickSource(image.material_id);
        else if (sourceRef.current === sourceBefore) { maskRef.current = image.material_id; setMask(image.material_id); }
      }
      void refreshReferences(target);
    }, e => { if (projectRef.current === target) setUploadError(uploadFailure(e)); }).finally(() => { if (projectRef.current === target) setUploading(false); });
  };
  const select = (materialId: string) => action(async () => {
    if (!workspace) return;
    const target = workspace.project_id;
    await show(target, () => imageApi.select(target, { material_id: materialId, expected_revision: workspace.graph_revision })); await refresh(target);
  });
  const observe = () => action(async () => { capabilities.reload(); const id = projectRef.current; await Promise.all([refresh(id), id ? refreshReferences(id) : undefined, imageApi.bindings().then(catalog => { setBindings(catalog.bindings); setCatalogReady(true); })]); });
  const showRegionEdit = operation === 'native_region' && canNativeRegion;
  const submitHint = !frame ? '先选画幅（9:16 / 16:9 / 1:1），才能生成' : !site.binding ? site.detail : '';
  const nothingAvailable = !capabilities.pending && catalogReady && !canGenerate && !canEdit && !canNativeRegion && !canPublicRegion && !canUpscale;
  const applyPromptAsset = (text: string) => { if (text.length > 12000) { setError('图片提示词超过12000字，请先在提示词生成器缩短内容。'); return; } setPrompt(text); setPromptAssetsOpen(false); setReuseNotice('已应用提示词资产，原资产保留；生成前会按当前模型增强。'); };
  return <Page className="image-workspace" aria-label="图片创作工作区"><Stack>
    {promptSource && busy && <Loading label="正在带入提示词…" />}
    {promptAssetsOpen && <Dialog open closeOnOverlay size="large" title="选择图片提示词资产" onClose={() => setPromptAssetsOpen(false)}><LazySuspense fallback={<Loading label="正在读取提示词资产…" />}><PromptAssetLibrary mediaType="image" onApply={applyPromptAsset} onRefine={applyPromptAsset} /></LazySuspense></Dialog>}
    <PageHeader title="图片创作" subtitle="生成候选，保留每次修改，再选出当前工作版。" actions={<><Button variant="primary" icon="plus" onClick={() => setCreating(true)}>新建图片作品</Button><Button onClick={observe} disabled={busy}>刷新任务与作品</Button></>} />
    {error && <Alert tone="danger">{error}</Alert>}
    {!supported && <p>当前 Runtime 尚未提供图片工作区接口。现有画布与音乐功能可继续使用。</p>}
    <div className="iw-layout"><section className="ds-card is-block iw-library"><h2 className="ds-section-title is-h3">我的图片作品</h2>

      {list === null && !error && <Loading label="正在读取图片作品列表…" />}
      <CardGrid className="iw-work-list">{projectPage.items.map(item => <Card as="button" key={item.project_id} disabled={busy} selected={item.project_id === projectId} onClick={() => open(item.project_id)}><strong>{item.name}</strong><span>{item.candidate_count} 张候选</span></Card>)}</CardGrid>
      {list?.length === 0 && !error && <EmptyState title="还没有图片作品" hint="点击右上角“新建图片作品”开始创作。" />}
      <Pagination {...projectPage} label="图片作品分页" />
    </section>{creating && <Dialog open title="新建图片作品" closeOnEscape={false} onClose={() => { if (!busy) setCreating(false); }} footer={<Button variant="primary" onClick={create} disabled={busy || !title.trim() || !supported}>新建作品</Button>}>
      <Field label="作品名称"><Input value={title} onChange={e => setTitle(e.target.value)} maxLength={160} disabled={busy} /></Field>
      {error && <Alert tone="danger">{error}</Alert>}
    </Dialog>}{projectId && <Dialog open closeOnOverlay={step === 'results'} size="large" title={workspace?.project_id === projectId ? workspace.name : '图片作品'} onClose={() => open(null)} footer={<>
      <Button onClick={observe} disabled={busy}>刷新任务与作品</Button>
      {step !== 'idea' && <Button disabled={busy} onClick={() => go(step === 'results' ? 'parameters' : 'idea')}>上一步</Button>}
      {step === 'idea' && <Button variant="primary" disabled={busy || !workspace || !ideaReady} onClick={() => go('parameters')}>下一步：参数与参考</Button>}
      {step === 'parameters' && <Button disabled={busy} onClick={() => go('results')}>查看候选与保存</Button>}
      {step === 'results' && <Button variant="primary" disabled={busy} onClick={() => go('idea')}>继续创作</Button>}
    </>}><div className="iw-main">
      {error && <Alert tone="danger">{error}</Alert>}
      {!workspace || workspace.project_id !== projectId ? <Loading label="正在读取图片作品…" /> : <>
        <Steps aria-label="图片制作步骤" current={step} onSelect={value => go(value as ImageCreationStep)} items={[
          { value: 'idea', label: '想法与方式', disabled: busy },
          { value: 'parameters', label: '参数与参考', disabled: busy },
          { value: 'results', label: '候选与保存', summary: `${workspace.candidates.length} 张候选`, disabled: busy },
        ]} />
        <div className="iw-work-title"><a href={`/tasks?project_id=${encodeURIComponent(workspace.project_id)}`}>查看作品任务</a><a href={`/projects/${encodeURIComponent(workspace.project_id)}/canvas`}>在高级画布中打开 ↗</a></div>
        <div className="iw-status-row"><UsageLine {...imageUsage(workspace.generation, site.binding)} /><ProjectTasks key={workspace.project_id} projectId={workspace.project_id} /></div>
        {capMessage && <Alert tone="warn" role="alert">{capMessage}</Alert>}
        <div className="iw-stage" ref={stageRef} tabIndex={-1} aria-label={step === 'idea' ? '想法与方式' : step === 'parameters' ? '参数与参考' : '候选与保存'}>
        <aside className="iw-inputs" hidden={step === 'results'} aria-label="图片创作设置">
        <div className="iw-mode" role="group" aria-label="图片创作方式" hidden={step !== 'idea'}>
          {(canGenerate || canEdit) && <ToggleTag pressed={operation === 'normal'} disabled={busy} onClick={() => setOperation('normal')}>普通生成与编辑</ToggleTag>}
          {canPublicRegion && <ToggleTag pressed={operation === 'local_edit'} disabled={busy} onClick={() => setOperation('local_edit')}>局部编辑（蒙版）</ToggleTag>}
          {canUpscale && <ToggleTag pressed={operation === 'upscale'} disabled={busy} onClick={() => setOperation('upscale')}>超清放大</ToggleTag>}
          {canNativeRegion && <ToggleTag pressed={showRegionEdit} disabled={busy} onClick={() => setOperation('native_region')}>区域替换（参考图）</ToggleTag>}
        </div>
        {(capabilities.pending || !catalogReady && !error) && <Loading label="正在读取可用的生成入口…" />}
        {nothingAvailable && <p className="iw-hint" role="status">当前没有可用的生成资源，请检查生成额度或稍后重试。已有的候选仍可查看、比较和选为工作版。</p>}
        {showRegionEdit ? <>
          {step === 'idea' && <Card><h3 className="ds-section-title is-h3">区域替换（参考图）</h3><p className="iw-hint">下一步指定 PNG 底图、黑白蒙版、有序替换参考和修改要求；核验并冻结输入后，再明确提交生成。</p></Card>}
          <div hidden={step !== 'parameters'}><LazySuspense fallback={<Loading label="正在读取区域替换…" />}><ImageRegionEdit key={workspace.project_id} view={workspace} references={references} referenceError={referenceError} initialSource={source}
          onUploaded={image => setReferences(current => withReference(current, workspace.project_id, image))} onRefresh={observe} /></LazySuspense></div>
        </> : operation !== 'native_region' && (canGenerate || canEdit || canPublicRegion || canUpscale) && <form className="ds-card is-block iw-composer" onSubmit={e => { e.preventDefault(); if (step === 'parameters') void generate(); }}>
          <div hidden={step !== 'idea'}>
          <div className="iw-mode"><strong>{mode === 'upscale' ? '把源图放大为新候选' : mode === 'local_edit' ? '只修改蒙版标记的区域' : source ? '编辑这一版' : '生成新的候选'}</strong>{source && canGenerate && operation === 'normal' && <Button type="button" disabled={busy} onClick={() => pickSource(null)}>返回文生图</Button>}</div>
          {mode === 'upscale' ? <p className="iw-hint">下一步选择源图。沿用源图画幅生成放大候选，不修改原图；输出仍需检查细节。</p> : <Field label={source ? '你想如何修改？' : '描述你想要的图片'}><Textarea ref={promptRef} disabled={busy} maxLength={12000} value={prompt} onChange={e => setPrompt(e.target.value)} rows={4} placeholder={source ? '例如：把背景改成浅蓝色，保留主体造型。' : '描述主体、环境、构图和光线。'} /></Field>}
          {mode !== 'upscale' && <Button type="button" size="sm" disabled={busy} onClick={() => setPromptAssetsOpen(true)}>选择提示词资产</Button>}
          {reuseNotice && <small role="status">{reuseNotice}</small>}
          </div>
          {step !== 'results' && mode !== 'upscale' && <ImagePromptEnhancer key={workspace.project_id} projectId={workspace.project_id} disabled={busy || uploading || !site.binding} onApply={setPrompt}
            input={{ binding_id: site.binding?.binding_id ?? '', prompt, aspect: frame, source_material_id: source, mask_material_id: mode === 'local_edit' ? mask : null, replacement_material_ids: [] }} />}
          <div id="iw-parameters" hidden={step !== 'parameters'}>
          <div className="iw-parameter-summary"><h3 className="ds-section-title is-h3">参数与参考</h3><p className="iw-hint">{mode === 'upscale' ? '选择要放大的源图。' : prompt || '先回到上一步填写图片描述或修改要求。'}</p><Button type="button" size="sm" disabled={busy} onClick={() => go('idea')}>修改想法与方式</Button></div>
          {(canEdit || mode === 'local_edit' || mode === 'upscale') && <ImageSourcePicker view={workspace} value={source} onChange={pickSource} disabled={busy} references={references} referenceError={referenceError}
            purpose={mode === 'local_edit' ? 'base' : mode === 'upscale' ? 'upscale' : 'source'}
            upload={{ busy: uploading, error: uploadError, onFile: upload }} />}
          {source && !blockedSource && (sourceCandidate || sourceReference) && <img className="iw-source" src={imageUrl(source)}
            alt={`本次编辑的固定源图：${sourceCandidate ? `候选 #${candidateNumber(workspace, sourceCandidate.node_run_id)}` : referenceLabel(sourceReference!)}`} />}
          {entryReady ? <>
            {mode === 'local_edit' && <><ImageSourcePicker view={workspace} value={mask} onChange={id => { maskRef.current = id; setMask(id); }} disabled={busy} references={references} referenceError={referenceError}
              purpose="mask" upload={{ busy: uploading, error: uploadError, onFile: file => upload(file, 'mask') }} /><p className="iw-hint">公开工作流会重新生成候选，未编辑区域也可能变化；请与源图比较后再选工作版。</p></>}
            <Field label="生成份数" hint="同一份最终提示词，每份使用不同种子并独立排队、计费。">
              <Input type="number" min={1} max={Math.min(12, workspace?.generation.remaining ?? 12)} step={1} value={copiesInput} disabled={busy} onChange={event => setCopiesInput(event.target.value)} />
              {!copiesValid && <small role="alert">填写正整数，不能超过本作品剩余次数。</small>}
            </Field>
            <fieldset className="iw-aspect" aria-label="画幅（必选）"><legend>画幅（必选）</legend>
              <RadioGroup className="iw-aspect-options" aria-label="选择画幅" value={frame ?? ''} onValueChange={value => setAspect(value as ImageAspect)}>{choices.map(choice => <Radio key={choice.value} value={choice.value} label={choice.label} title={choice.reason || undefined} disabled={busy || choice.disabled} />)}</RadioGroup>
              {lockedAspect && <small>编辑沿用源图画幅 {ASPECT_LABEL[lockedAspect]}。</small>}
              {source && !lockedAspect && <small>这张源图没有记录画幅：请选和它一致的画幅，否则服务端会拒绝。</small>}
            </fieldset>
            <div className="iw-composer-bottom"><p className="iw-site" aria-label="生成资源状态">{site.detail}</p>
              <Button type="submit" variant="primary" className="iw-primary" disabled={busy || !copiesValid || (mode !== 'upscale' && !prompt.trim()) || !frame || !site.binding || Boolean(blockedSource) || Boolean(blockedMask) || Boolean(capMessage)}>{busy ? '正在提交…' : mode === 'upscale' ? '生成放大候选' : mode === 'local_edit' ? '生成局部编辑候选' : copies > 1 ? `生成 ${copies} 份候选` : source ? '生成编辑候选' : '生成候选'}</Button></div>
            {submitHint && (prompt.trim() || mode === 'upscale') && <small role="note">{submitHint}</small>}
            {blockedSource && <small role="alert">{blockedSource}</small>}
            {blockedMask && <small role="alert">{blockedMask}</small>}
            {catalogReady && bindings.length === 0 && <small>尚未配置通过资格核验的生成与编辑方案；不会使用占位结果代替生成。</small>}
          </> : <p className="iw-hint" role="status">{IMAGE_MODE_LABEL[mode]}当前没有可用的生成资源，请检查生成额度或稍后重试。{canEdit && mode === 'generate' ? '可以选一张已有的图片继续编辑。' : ''}</p>}
          </div>
        </form>}
        </aside><section className="iw-preview" id="iw-candidates" aria-label="图片预览与比较" hidden={step !== 'results'}>
        <div className="iw-results-head"><h3 className="ds-section-title is-h3">候选与保存</h3><Inline className="iw-actions">
          {workspace.candidates.length >= 2 && <Button onClick={() => setComparing(true)}>并排比较</Button>}
          {workspace.candidates.length > 0 && <GeneratedOutputButton materialIds={workspace.candidates.map(candidate => candidate.material_id)} />}
        </Inline></div>
        {workspace.candidates.length === 0 && <EmptyState title="还没有候选图片" hint="新提交的图片会在生成完成后出现在这里。上方可查看原任务进展；失败时保留输入和原请求，先核对再恢复。" />}
        <CardGrid className="iw-candidates" role="region" aria-label="候选图片">{candidatePage.items.map(candidate => <ImageCandidateCard key={candidate.node_run_id} label={"候选 #" + candidateNumber(workspace, candidate.node_run_id)} selected={workspace.selected_material_id === candidate.material_id}
          status={<span>{candidate.source_material_id ? '编辑版本' : '生成版本'}{candidate.aspect ? ' · ' + candidate.aspect : ''}{workspace.selected_material_id === candidate.material_id ? ' · 当前工作版' : ''}</span>}
          media={<Button type="button" variant="quiet" className="iw-preview-button" aria-label={`预览候选 #${candidateNumber(workspace, candidate.node_run_id)}`} onClick={() => setPreview(workspace.candidates.indexOf(candidate))}><MediaFrame variant="print" ratio={candidate.aspect === '16:9' ? 'wide' : candidate.aspect === '9:16' ? 'tall' : 'square'}><img src={materialPosterUrl(candidate.material_id)} alt={`候选 #${candidateNumber(workspace, candidate.node_run_id)}：${candidate.prompt}`} loading="lazy" decoding="async" /></MediaFrame></Button>}
          info={<MediaInfoBadge materialId={candidate.material_id} kind="image" />}
          actions={<>{canEdit && <Button size="sm" disabled={busy} onClick={() => edit(candidate.material_id)}>继续编辑</Button>}<Button size="sm" disabled={busy || workspace.selected_material_id === candidate.material_id} onClick={() => void select(candidate.material_id)}>设为工作版</Button><a href={imageUrl(candidate.material_id)} download>下载</a></>}
          moreItems={[{ key: 'reuse', label: '复用提示词与画幅', disabled: busy, onSelect: () => reuse(candidate) }]}
          details={<div className="ws-stack">
            <ImageRefineActions collapsed materialId={candidate.material_id} label={`候选 #${candidateNumber(workspace, candidate.node_run_id)}`} onOpenResult={(id, caption) => setResultPreview({ url: imageUrl(id), kind: 'image', caption, materialId: id })} />
            <PromptEnhancementDetails projectId={workspace.project_id} original={candidate.original_prompt} prompt={candidate.prompt} enhancementId={candidate.prompt_enhancement_id} />
            <div className="ws-stack"><p>{candidate.prompt}</p><small>素材：{candidate.material_id}<br/>来源：{sourceText(workspace, candidate, references)}<br/>画幅：{candidate.aspect ?? '未记录'}{candidate.size ? ` · ${candidate.size.width}×${candidate.size.height}` : ''}<br/>站点：{candidate.site_reason ?? '未记录'}<br/>区域：{candidate.region}<br/>SHA：{candidate.sha256}</small></div>
            </div>} />)}</CardGrid>
        <Pagination {...candidatePage} label="图片候选分页" />
        </section></div>
      </>}
    </div>{workspace && preview !== null && <ImagePreview items={workspace.candidates.map(candidate => ({ url: imageUrl(candidate.material_id), kind: 'image' as const, caption: `候选 #${candidateNumber(workspace, candidate.node_run_id)}` }))} index={preview} onClose={() => setPreview(null)} />}
    {workspace && comparing && <Dialog open closeOnOverlay size="large" title="并排比较" onClose={() => setComparing(false)}><ImageCompare view={workspace} references={references} /></Dialog>}
    {resultPreview && <ImagePreview items={[resultPreview]} onClose={() => setResultPreview(null)} />}</Dialog>}</div>
  </Stack></Page>;
}
