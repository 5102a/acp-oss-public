import { Card, Button, Pagination, usePagedItems } from "../../design-system/index.ts";
import React, { useCallback, useEffect, useRef, useState } from 'react';

import type { VideoWorkspaceAttempts } from '@acp/contract/video';
import { sdk, formatApiError } from '../../api.ts';
import { subscribeRuntimeRefresh } from '../workbench/runtime-event-refresh.ts';
import { canvasHref, tasksHref } from './video-request.ts';
import { prepareFailedVideo, videoRetryRequest, type VideoAttempt } from './video-retry.ts';

export function VideoAttempts({ projectId, revision, onPrepared }: { projectId: string; revision: number; onPrepared: () => void }): JSX.Element {
  const [view, setView] = useState<VideoWorkspaceAttempts | null>(null), [error, setError] = useState('');
  const [busy, setBusy] = useState<string | null>(null), [notice, setNotice] = useState('');
  const requests = useRef(new Map<string, string>()), seq = useRef(0), alive = useRef(true);
  const paged = usePagedItems(view?.attempts ?? [], projectId);
  const refresh = useCallback(async () => {
    const request = ++seq.current;
    try {
      const next = await sdk.video.attempts(projectId);
      if (next.project_id !== projectId) throw new Error('任务记录不属于当前作品。');
      if (request === seq.current) { setView(next); setError(''); }
    } catch (failure) { if (request === seq.current) setError(formatApiError(failure)); }
  }, [projectId]);
  useEffect(() => {
    alive.current = true;
    const dispose = subscribeRuntimeRefresh(refresh, { projectId, initialRead: true, focusTarget: window });
    return () => { alive.current = false; seq.current++; dispose(); };
  }, [projectId, refresh]);
  const prepare = async (attempt: VideoAttempt) => {
    if (busy || !attempt.retry.allowed) return;
    const key = `acp-video-retry:${projectId}:${attempt.job_id}`;
    let saved = requests.current.get(key) ?? null;
    if (!saved) try { saved = localStorage.getItem(key); } catch { /* Current page retains the key. */ }
    const request = videoRetryRequest(saved, attempt.job_id, revision, () => crypto.randomUUID()), serialized = JSON.stringify(request);
    requests.current.set(key, serialized);
    try { localStorage.setItem(key, serialized); } catch { /* Current page retains the key. */ }
    setBusy(attempt.job_id); setNotice('');
    const outcome = await prepareFailedVideo(sdk.video, projectId, attempt, request);
    if (!alive.current) return;
    setBusy(null);
    if (outcome.kind === 'prepared') { setNotice(`已准备镜头「${attempt.shot_title}」的节点 ${outcome.result.node_id}；尚未提交生成。重复点击取回同一准备结果。`); onPrepared(); }
    else {
      setNotice(outcome.message);
      if (outcome.kind === 'refused') { requests.current.delete(key); try { localStorage.removeItem(key); } catch { /* No remote change. */ } onPrepared(); }
    }
    void refresh();
  };
  return <Card as="section" variant="block" className="ds-stack vw-block" aria-label="镜头执行与重做"><h3>镜头执行与重做</h3>
    <p className="vw-hint">技术恢复请展开“作品任务与恢复”。这里仅为明确失败的镜头准备新候选；生成另走原报价和授权，可能再次计费。</p>
    {error && <p className="vw-error" role="alert">{error}</p>}
    {notice && <p className="vw-warn" role="status">{notice} <a href={canvasHref(projectId)}>打开画布 ↗</a></p>}
    {paged.items.map(attempt => <details key={attempt.job_id} className="vw-details"><summary>{attempt.shot_title} · {attempt.task.task.status_text}</summary>
      <p className="vw-mono">{attempt.job_id} · 图修订 {attempt.graph_revision}</p>
      {attempt.task.task.error && <p className="vw-error">{attempt.task.task.error.message}{attempt.task.task.error.fix && `。处理建议：${attempt.task.task.error.fix}`}</p>}
      <p className="vw-hint">{attempt.retry.reason}</p>
      <Button disabled={Boolean(busy) || !attempt.retry.allowed} onClick={() => void prepare(attempt)}>{busy === attempt.job_id ? '正在准备…' : '仅准备此失败镜头的新候选'}</Button>{' '}<a href={tasksHref(projectId)}>查看原任务 ↗</a>
      <details><summary>冻结输入与来源</summary><pre className="vw-mono">{attempt.generation_input ? JSON.stringify(attempt.generation_input, null, 2) : '历史冻结输入不完整，不能据当前参数重做'}</pre>
        <p className="vw-mono">绑定修订：{attempt.binding_revision ?? '未登记'}<br />绑定 SHA：{attempt.binding_definition_sha256 ?? '未登记'}<br />云图 SHA：{attempt.provider_prompt_sha256 ?? '未登记'}<br />原失败任务：{attempt.retry_of_job_id ?? '无'}</p></details>
    </details>)}
    <Pagination {...paged} total={view?.attempts.length ?? 0} label="镜头执行记录分页" />
    {view?.attempts.length === 0 && <p className="vw-muted">尚无镜头执行记录。</p>}
  </Card>;
}
