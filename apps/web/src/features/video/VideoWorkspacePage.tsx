import { Inline, CardGrid, Alert, Button, Card, DetailDisclosure, Dialog, Field, Input, Loading, Page, PageHeader, Pagination, usePagedItems } from "../../design-system/index.ts";
import React, { useCallback, useEffect, useRef, useState } from 'react';

import type { VideoWorkspaceList, VideoWorkspaceView } from '@acp/contract/video';
import { materialDownloadUrl, formatApiError } from '../../runtime-api.ts';
import { videoApi } from './video-api.ts';
import { LazySuspense } from '../../lazy-recovery.tsx';
import { ProjectTasks } from '../tasks/ProjectTasks.tsx';
import { uploadReference, type ReferenceImage } from '../image/image-reference.ts';
import { subscribeRuntimeRefresh } from '../workbench/runtime-event-refresh.ts';
import { UsageLine } from '../workbench/UsageLine.tsx';
import { useWorkbenchCapabilities } from '../workbench/useWorkbenchCapabilities.ts';
import { APPROVE_ALL, ShotBoard, type ApproveError } from './VideoWorkspaceParts.tsx';
import { VideoPipeline } from './VideoPipeline.tsx';
const VideoTimelines = React.lazy(() => import('./VideoTimelines.tsx').then(module => ({ default: module.VideoTimelines })));
const GenerationCopiesForm = React.lazy(() => import('../workbench/GenerationCopiesForm.tsx').then(module => ({ default: module.GenerationCopiesForm })));
const VideoAttempts = React.lazy(() => import('./VideoAttempts.tsx').then(module => ({ default: module.VideoAttempts })));
const VideoMotion = React.lazy(() => import('./VideoMotion.tsx').then(module => ({ default: module.VideoMotion })));
const VideoReferenceInput = React.lazy(() => import('./VideoReferenceInput.tsx').then(module => ({ default: module.VideoReferenceInput })));
import {
  approvalFailure, canvasHref, FIRST_FRAME_MIME, firstFrameProblem, latestReads, MAX_FIRST_FRAME_BYTES, selectionFor, tasksHref, videoUsageOf, type VideoCandidate,
} from './video-request.ts';

const message = formatApiError;
const initialProject = () => typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get('video_project');
type Upload = { busy: boolean; error: string; material: ReferenceImage | null };
const NO_UPLOAD: Upload = { busy: false, error: '', material: null };

/** 视频工作区：作品列表与新建、按镜头看样片、认可其中一条样片（认可后它直接定为成片，不再重新生成）并选工作版。准备、执行和成片都是 Agent 的步骤，页面不提交生成、不付费。 */
export function VideoWorkspace(): JSX.Element {
  const [works, setWorks] = useState<VideoWorkspaceList['workspaces'] | null>(null);
  const [loadError, setLoadError] = useState('');
  const [projectId, setProjectId] = useState<string | null>(initialProject);
  const [workspace, setWorkspace] = useState<VideoWorkspaceView | null>(null);
  const [viewError, setViewError] = useState('');
  const [createOpen, setCreateOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [title, setTitle] = useState('新的视频作品'), [creating, setCreating] = useState(false), [createError, setCreateError] = useState('');
  const [selecting, setSelecting] = useState(false), [selectError, setSelectError] = useState('');
  const projectPage = usePagedItems(works ?? [], 'videos');
  const [approving, setApproving] = useState<string | null>(null), [approveError, setApproveError] = useState<ApproveError>(null);
  const [upload, setUpload] = useState<Upload>(NO_UPLOAD);
  const [uploadKeys] = useState(() => { try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; } });
  const projectRef = useRef(projectId), createRef = useRef<{ name: string; key: string } | null>(null);
  projectRef.current = projectId;
  const [show] = useState(() => latestReads<VideoWorkspaceView>(() => projectRef.current, setWorkspace));
  // Which creation entries have a ready route right now (read once, cached); entries without one are hidden, their history stays.
  const capabilities = useWorkbenchCapabilities();

  const loadWorks = useCallback(async () => {
    try {
      const list = await videoApi.list();
      setWorks(list.workspaces); setLoadError('');
    } catch (error) { setLoadError(message(error)); }
  }, []);
  useEffect(() => { void loadWorks(); }, [loadWorks]);

  // Switching works carries nothing over: no candidates, selection or approval error, upload of the previous work.
  const readWork = useCallback((target: string) => show(target, () => videoApi.get(target))
    .then(() => { if (projectRef.current === target) setViewError(''); }, error => { if (projectRef.current === target) setViewError(message(error)); }), [show]);
  useEffect(() => {
    setWorkspace(null); setViewError(''); setSelecting(false); setSelectError(''); setApproving(null); setApproveError(null); setUpload(NO_UPLOAD);
    if (!projectId) return;
    const dispose = subscribeRuntimeRefresh(() => readWork(projectId), { projectId, initialRead: true, focusTarget: window });
    return () => { dispose(); };
  }, [projectId, readWork]);

  const chooseProject = (next: string | null) => {
    const url = new URL(window.location.href); if (next) url.searchParams.set('video_project', next); else url.searchParams.delete('video_project'); window.history.replaceState(null, '', url);
    projectRef.current = next; setProjectId(next);
  };
  const create = async () => {
    if (creating || !title.trim()) return;
    if (!createRef.current || createRef.current.name !== title) createRef.current = { name: title, key: crypto.randomUUID() };
    setCreating(true); setCreateError('');
    try {
      const created = await videoApi.create({ name: title, idempotency_key: createRef.current.key });
      createRef.current = null; setCreateOpen(false); await loadWorks(); chooseProject(created.project_id);
    } catch (error) { setCreateError(`${message(error)}。再次点击会沿用同一创建请求键，不会重复建立作品。`); }
    finally { setCreating(false); }
  };
  const select = async (candidate: VideoCandidate) => {
    if (!workspace || selecting) return;
    const target = workspace.project_id, body = selectionFor(workspace, candidate);
    setSelecting(true); setSelectError('');
    try { await show(target, () => videoApi.select(target, body)); }
    catch (error) {
      if (projectRef.current === target) { setSelectError(`${message(error)}。已重新读取作品；工作版以重新读取的结果为准。`); void readWork(target); }
    } finally { if (projectRef.current === target) setSelecting(false); }
  };
  // The local web proxy adds the decision credential; a refusal (HUMAN_ONLY) stays visible.
  const approve = async (candidate: VideoCandidate, note?: string) => {
    if (!workspace || approving) return;
    const target = workspace.project_id;
    setApproving(candidate.node_run_id); setApproveError(null);
    try { await videoApi.approveSample(target, candidate.node_run_id, note ? { note } : {}); await readWork(target); }
    catch (error) {
      if (projectRef.current === target) { setApproveError({ id: candidate.node_run_id, message: approvalFailure(error) }); void readWork(target); }
    } finally { if (projectRef.current === target) setApproving(null); }
  };
  // One decision for several shots: each sample goes through the same page route in order; the first refusal stops the rest and stays visible.
  const approveAll = async (candidates: VideoCandidate[]) => {
    if (!workspace || approving) return;
    const target = workspace.project_id;
    setApproveError(null);
    try {
      for (const candidate of candidates) {
        if (projectRef.current !== target) return;
        setApproving(candidate.node_run_id);
        try { await videoApi.approveSample(target, candidate.node_run_id, {}); }
        catch (error) { if (projectRef.current === target) setApproveError({ id: APPROVE_ALL, message: `${candidate.shot_title}：${approvalFailure(error)}` }); return; }
      }
    } finally { if (projectRef.current === target) { setApproving(null); void readWork(target); } }
  };
  const uploadFrame = async (file: File | undefined) => {
    const target = projectRef.current;
    if (!file || !target || upload.busy) return;
    const problem = firstFrameProblem(file);
    if (problem) { setUpload({ ...NO_UPLOAD, error: problem }); return; }
    setUpload({ ...NO_UPLOAD, busy: true });
    try { const { sdk } = await import('../../api.ts'); const material = await uploadReference(sdk, target, file, uploadKeys); if (projectRef.current === target) setUpload({ ...NO_UPLOAD, material }); }
    catch (error) { if (projectRef.current === target) setUpload({ ...NO_UPLOAD, error: `上传失败或结果未知：${message(error)}。请先核对已登记素材；重试会尽可能续传。` }); }
  };
  const showReferenceInput = capabilities.available('motion_transfer');
  const showFrameUpload = capabilities.available('first_frame_video') || showReferenceInput;
  const usage = workspace?.project_id === projectId && workspace ? videoUsageOf(workspace) : null;

  return (
    <Page className="video-workspace" aria-label="视频创作工作区">
      <PageHeader title="视频创作" subtitle="按镜头看样片，认可后直接定为成片，不再额外生成或付费。" actions={
        <><Button variant="primary" icon="plus" onClick={() => setCreateOpen(true)}>新建视频作品</Button><Button onClick={() => { void loadWorks(); if (projectId) void readWork(projectId); }}>刷新作品与任务</Button></>
      } />
      {loadError && <Alert tone="danger">{loadError}</Alert>}
      <div className="vw-layout">
        <Card as="section" variant="block" className="ds-stack vw-library" aria-labelledby="vw-library-title">
          <h2 id="vw-library-title">我的视频作品</h2>

          <CardGrid className="vw-work-list">
            {works === null ? <p className="vw-muted">正在读取作品…</p> : works.length === 0 ? <p className="vw-muted">还没有视频作品</p> : projectPage.items.map(item =>
              <Card as="button" variant="block" key={item.project_id} selected={item.project_id === projectId} onClick={() => chooseProject(item.project_id)}>
                <strong>{item.name}</strong><span>{`${item.shot_count} 个镜头 · ${item.candidate_count} 条候选`}</span></Card>)}
          </CardGrid>
          <Pagination {...projectPage} total={works?.length ?? 0} label="视频作品分页" />
        </Card>
        {createOpen && <Dialog open title="新建视频作品" closeOnEscape={false} onClose={() => { if (!creating) setCreateOpen(false); }} footer={<Button variant="primary" disabled={creating || !title.trim()} onClick={() => void create()}>{creating ? '正在新建…' : '新建作品'}</Button>}>
          <Field label="作品名称"><Input value={title} onChange={event => setTitle(event.target.value)} maxLength={160} disabled={creating} /></Field>
          {createError && <Alert tone="danger">{createError}</Alert>}
        </Dialog>}
        {projectId && <Dialog open closeOnOverlay size="large" title={workspace?.project_id === projectId ? workspace.name : '视频作品'} onClose={() => chooseProject(null)} footer={<Button onClick={() => { void loadWorks(); void readWork(projectId); }}>刷新作品与任务</Button>}><div className="vw-main">
          <div><Button onClick={() => setSettingsOpen(true)}>创作设置与参考</Button></div>
          <>
            <Inline className="vw-work-title"><h2>{workspace?.project_id === projectId ? workspace.name : '正在读取作品…'}</h2>
              {workspace?.project_id===projectId&&<a href={`/evaluations?work=${encodeURIComponent(workspace.name)}`}>查看发布评测</a>}
              <a href={tasksHref(projectId)}>查看作品任务</a><a href={canvasHref(projectId)}>在高级画布中打开 ↗</a></Inline>
            {viewError && <Alert tone="danger">{viewError}</Alert>}
            {usage && <UsageLine used={usage.used} detail={usage.detail} coinsTotal={usage.coinsTotal} />}
            <ProjectTasks key={projectId} projectId={projectId} />
            {workspace?.project_id === projectId && <DetailDisclosure label="制作流水线与执行记录" title="视频制作流水线"><VideoPipeline workspace={workspace} /></DetailDisclosure>}
            <section className="vw-preview" aria-label="视频预览与比较"><Card as="section" variant="block" className="ds-stack vw-block" aria-labelledby="vw-shots-title">
              <h3 id="vw-shots-title">镜头、样片与成片</h3>
              {capabilities.pending && <p className="vw-muted" role="status">正在读取可用的生成入口…</p>}
              {!capabilities.pending && !showFrameUpload && <p className="vw-hint" role="note">首帧视频当前没有可用的云端方案：{capabilities.reason('first_frame_video') || '云端方案还没有就绪'}。已有的样片与成片仍可查看。</p>}
              {selectError && <Alert tone="danger">{selectError}</Alert>}
              {workspace?.project_id === projectId ? <ShotBoard view={workspace} busy={selecting} onSelect={candidate => void select(candidate)}
                onApprove={(candidate, note) => approve(candidate, note)} onApproveAll={candidates => approveAll(candidates)} approving={approving} approveError={approveError} />
                : !viewError && <p className="vw-muted">正在读取镜头…</p>}
            </Card>
            </section>
            {settingsOpen && <Dialog open size="large" title="创作设置与参考" closeOnEscape={false} onClose={() => { if (!upload.busy) setSettingsOpen(false); }}><LazySuspense fallback={<Loading label="正在读取创作设置与参考…" />}><CardGrid className="vw-settings-grid">
            {showFrameUpload && <Card as="section" variant="block" className="ds-stack vw-block" aria-labelledby="vw-frame-title">
              <h3 id="vw-frame-title">首帧素材（可选）</h3>
              <p className="vw-hint">首帧方案和图片加参考视频方案需要图片；纯文本方案不使用参考图，不用上传。</p>
              <Field label="上传首帧" hint={`PNG、JPEG 或 WebP，不超过 ${MAX_FIRST_FRAME_BYTES / 1024 / 1024} MB`}>
                <Input type="file" accept={FIRST_FRAME_MIME.join(',')} disabled={upload.busy} onChange={event => { void uploadFrame(event.target.files?.[0]); event.target.value = ''; }} /></Field>
              {upload.busy && <p role="status" className="vw-muted">正在上传并核对 SHA-256…</p>}
              {upload.error && <Alert tone="danger">{upload.error}</Alert>}
              {upload.material && <div role="status" className="vw-uploaded">
                <img className="vw-thumb" src={materialDownloadUrl(upload.material.material_id)} alt="刚登记的首帧" />
                <pre className="vw-mono">{JSON.stringify({ material_id: upload.material.material_id, sha256: upload.material.sha256 }, null, 2)}</pre>
                <p className="vw-hint">把这段身份交给 Agent 写进样片的 source。</p></div>}
            </Card>}
            {showReferenceInput && <VideoReferenceInput key={projectId} projectId={projectId} sourceId={upload.material?.material_id} />}
                        {workspace?.project_id === projectId && <GenerationCopiesForm key={projectId} projectId={projectId} mediaLabel="视频" nodes={workspace.prepared.filter(node => node.stage === 'sample').map(node => ({ node_id: node.node_id, label: node.shot_title + ' · ' + node.prompt.slice(0, 60) }))} onQueued={() => void readWork(projectId)} />}
            <VideoTimelines key={`timelines:${projectId}`} projectId={projectId} />
            {workspace?.project_id === projectId && <VideoAttempts key={`attempts:${projectId}`} projectId={projectId} revision={workspace.graph_revision} onPrepared={() => void readWork(projectId)} />}
            {workspace?.project_id === projectId && <VideoMotion key={`motion:${projectId}`} projectId={projectId} revision={workspace.graph_revision} entryAvailable={showReferenceInput} />}
            </CardGrid></LazySuspense></Dialog>}
          </>
        </div></Dialog>}
      </div>
    </Page>
  );
}
