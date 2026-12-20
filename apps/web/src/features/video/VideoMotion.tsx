import { Card, Button, Pagination, usePagedItems } from "../../design-system/index.ts";
import React, { useCallback, useEffect, useRef, useState } from 'react';

import type { VideoMotionWorkspace } from '@acp/contract/video';
import { sdk, formatApiError } from '../../api.ts';

const labels = { rgb: 'RGB 参考', depth: '深度参考', skeleton: '骨骼参考' };

export function VideoMotionRecords({ view }: { view: VideoMotionWorkspace }): JSX.Element {
  const paged = usePagedItems(view.links, view.project_id);
  return <div>
    {view.routes.map(route => <div key={route.reference_kind}><h4>{labels[route.reference_kind]}</h4>
      <p>{route.first_frame === 'required' ? '需要首帧' : '禁止首帧'} · 保留来源原音 · 本入口未开放生成</p>
      <p>输入：{route.input_roles.join('、')}</p><p>{route.reason}</p>
    </div>)}
    {view.links.length === 0 && <p className="vw-muted">当前没有已关联的动作迁移运行。</p>}
    {paged.items.map(link => <details key={link.node_id}><summary>{link.shot_title} · {link.references_verified ? '参考字节已核验' : '参考需要复核'}</summary>
      <p>{link.reason}</p><p>原运行：{link.run_id} · 关联时修订 {link.linked_run_revision}</p>
      <p>{link.current_run ? `当前 ${link.current_run.current_stage} · ${link.current_run.status} · 修订 ${link.current_run.revision}` : '原运行暂不可读，不能推断已完成'}</p>
      <p className="vw-mono">绑定：{link.binding_id}<br />绑定 SHA：{link.binding_sha256}<br />输入 SHA：{link.input_config_sha256}</p>
      {link.sources.map(source => <p key={`${source.role}:${source.path}`} className="vw-mono">{source.role} · {source.path}<br />SHA-256 {source.sha256}</p>)}
    </details>)}
    <Pagination {...paged} label="动作迁移记录分页" />
  </div>;
}

/**
 * `entryAvailable` is whether the Runtime has a ready motion-transfer route (docs/product-spec.md 4.3). Without one the block stays hidden, unless this work
 * already has linked runs: then they remain readable (history is never hidden).
 */
export function VideoMotion({ projectId, revision, entryAvailable = true }: { projectId: string; revision: number; entryAvailable?: boolean }): JSX.Element | null {
  const [view, setView] = useState<VideoMotionWorkspace | null>(null), [error, setError] = useState('');
  const seq = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++seq.current;
    try {
      const next = await sdk.video.getMotion(projectId);
      if (next.project_id !== projectId) throw new Error('动作迁移记录不属于当前作品。');
      if (request === seq.current) { setView(next); setError(''); }
    } catch (failure) { if (request === seq.current) setError(formatApiError(failure)); }
  }, [projectId]);
  useEffect(() => { void refresh(); return () => { seq.current++; }; }, [refresh, revision]);
  if (!entryAvailable && !(view && view.links.length > 0)) return null;
  return <Card as="section" variant="block" className="ds-stack vw-block" aria-label="动作迁移参考与资格"><h3>动作迁移参考与资格</h3>
    <p className="vw-hint">查看各分支限制和已关联运行；关联已有资格记录与生成新视频分别处理。</p>
    <Button onClick={() => void refresh()}>刷新动作关联</Button>
    {error && <p role="alert" className="vw-error">{error}</p>}{view && <VideoMotionRecords view={view} />}
  </Card>;
}
