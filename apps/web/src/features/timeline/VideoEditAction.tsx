import React, { lazy, Suspense, useRef, useState } from 'react';
import type { TimelineTrack } from '@acp/contract';
import { bindTimelinePorts } from '@acp/contract/timeline-edit';
import { formatApiError } from '../../runtime-api.ts';
import { Alert, Button, Dialog, Loading, Inline } from '../../design-system/index.ts';

const Editor = lazy(() => import('../../TimelineEditor.tsx').then(module => ({ default: module.TimelineEditor })));
export interface VideoEditActionProps { materialId: string; label?: string; timeline?: { projectId: string; nodeId: string }; tracks?: TimelineTrack[]; fps?: number }

/** An independent cut keeps the source and its approvals intact; opening never runs a media task. */
export function VideoEditAction({ materialId, label = '视频', timeline, tracks, fps = 24 }: VideoEditActionProps): JSX.Element {
  const [open, setOpen] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [draft, setDraft] = useState<{ projectId: string; nodeId: string; params: Record<string, unknown> } | null>(null);
  const creating = useRef(false), recoveredProject = useRef<string | null>(null), recoveredNode = useRef('cut_' + crypto.randomUUID());
  const create = async () => {
    if (creating.current) return;
    creating.current = true; setBusy(true); setError('');
    try {
      const { api, sdk } = await import('../../api.ts');
      const source = await sdk.getMaterialV2(materialId);
      if (!source.mime_type.startsWith('video/')) throw new Error('剪辑源必须是已登记的视频素材。');
      let params: Record<string, unknown> = { type_id: 'creative.timeline', fps, tracks: tracks ?? [{ id: 'video', kind: 'video', clips: [{ id: 'source', name: label.slice(0,120), material_id: materialId }] }] };
      // Prefer the producing timeline so its independent sound/subtitle tracks remain editable.
      let sourceTimeline = timeline;
      if (!sourceTimeline && source.project_id && !tracks) {
        const runs = await api.listProjectNodeRuns(source.project_id);
        const run = runs.runs.find(item => item.status === 'succeeded' && item.outputs.video === materialId);
        if (run) { const graph = await api.getGraph(source.project_id), latest = await api.getLatestNodeRun(source.project_id, run.node_id); if (latest && !latest.stale && latest.outputs.video === materialId && graph.nodes.find(node => node.id === run.node_id)?.params.type_id === 'creative.timeline') sourceTimeline = { projectId: source.project_id, nodeId: run.node_id }; }
      }
      if (sourceTimeline) {
        const graph = await api.getGraph(sourceTimeline.projectId), node = graph.nodes.find(item => item.id === sourceTimeline.nodeId);
        if (!node || node.params.type_id !== 'creative.timeline') throw new Error('原时间线不存在，请刷新后再试。');
        const ports: Record<string, string> = {};
        const names = [...new Set((node.params.tracks as TimelineTrack[]).flatMap(track => track.clips.flatMap(clip => clip.source_port ? [clip.source_port] : [])))];
        for (const name of names) {
          const edges = graph.edges.filter(edge => edge.to_node === node.id && edge.to_port === name);
          if (edges.length !== 1) throw new Error('时间线输入 ' + name + ' 缺少唯一素材连线。');
          const edge = edges[0]!, sourceNode = graph.nodes.find(entry => entry.id === edge.from_node);
          const direct = sourceNode?.material_id ?? (sourceNode?.params.mode === 'import' ? sourceNode.params.material_id : undefined);
          const latest = direct ? null : await api.getLatestNodeRun(sourceTimeline.projectId, edge.from_node);
          const id = direct || (latest && !latest.stale ? latest.outputs[edge.from_port] : null);
          if (!id) throw new Error('时间线输入 ' + name + ' 没有当前可核验的产物。');
          ports[name] = String(id);
        }
        params = { type_id: 'creative.timeline', ...Object.fromEntries(['tracks', 'width', 'height', 'fps', 'audio_mode', 'original_song'].filter(key => node.params[key] !== undefined).map(key => [key, node.params[key]])), tracks: bindTimelinePorts(node.params.tracks as TimelineTrack[], ports) };
      }
      if (!recoveredProject.current) recoveredProject.current = (await api.createProject({ name: ('剪辑 · ' + label).slice(0, 120) })).project_id;
      const projectId = recoveredProject.current, nodeId = recoveredNode.current, graph = await api.getGraph(projectId);
      const existing = graph.nodes.find(node => node.id === nodeId);
      if (!existing) {
        const ids = [...new Set((params.tracks as TimelineTrack[]).flatMap(track=>track.clips.flatMap(clip=>clip.material_id?[clip.material_id]:[])))];
        const originalSong = params.original_song as {material_id:string} | undefined;
        if (originalSong && !ids.includes(originalSong.material_id)) ids.push(originalSong.material_id);
        const copies = new Map<string,string>();
        for (const id of ids) copies.set(id,(await sdk.copyMaterialToProject(id,projectId)).material_id);
        params = {...params,tracks:(params.tracks as TimelineTrack[]).map(track=>({...track,clips:track.clips.map(clip=>clip.material_id?{...clip,material_id:copies.get(clip.material_id)!}:clip)})),...(originalSong?{original_song:{...originalSong,material_id:copies.get(originalSong.material_id)!}}:{})};
      }
      if (!existing) await api.patchGraph(projectId, { base_revision: graph.revision, note: '另存独立剪辑，保留原片', ops: [{ op: 'add_node', node: { id: nodeId, kind: 'assembly', title: label.slice(0, 120), params, ports: [
        { name: 'video', kind: 'material.video', direction: 'out', required: false }, { name: 'timeline', kind: 'material.timeline', direction: 'out', required: false },
      ] } }] });
      setDraft({ projectId, nodeId, params: existing?.params ?? params });
    } catch (cause) { setError(formatApiError(cause)); }
    finally { creating.current = false; setBusy(false); }
  };
  const edit = async (nodeId: string, key: string, value: unknown) => {
    if (!draft) throw new Error('请先创建剪辑副本。');
    const { api } = await import('../../api.ts');
    const graph = await api.getGraph(draft.projectId);
    const updated = await api.patchGraph(draft.projectId, { base_revision: graph.revision, note: '保存剪辑', ops: [{ op: 'bind_param', node_id: nodeId, param: key, value }] });
    const node = updated.nodes.find(item => item.id === nodeId)!;
    setDraft(current => current?.projectId === draft.projectId ? { ...current, params: node.params } : current);
  };
  return <>
    <Button size="sm" variant="quiet" aria-haspopup="dialog" onClick={() => { setOpen(true); setError(''); }}>剪辑时间轴</Button>
    <Dialog open={open} size="wide" title={'剪辑时间轴 · ' + label} onClose={() => { if (!busy) setOpen(false); }} footer={<Button disabled={busy} onClick={() => setOpen(false)}>关闭剪辑</Button>}>
      {!draft ? <><p>将原视频或分镜另存为独立剪辑，可调整片段、音轨、字幕和转场，再渲染新成片。</p><Button busy={busy} disabled={busy} onClick={() => void create()}>创建剪辑副本</Button></> : <>
        <Inline><a href={'/projects/' + encodeURIComponent(draft.projectId) + '/canvas'}>在画布继续编辑</a><span className="ds-hint">剪辑自动保存到独立项目；原片与原业务确认记录保留。</span></Inline>
        <Suspense fallback={<Loading label="正在加载剪辑器" />}><Editor key={draft.projectId} projectId={draft.projectId} nodeId={draft.nodeId} params={draft.params} onEditParam={edit} onRunNode={async () => { await (await import('../../api.ts')).api.runGraphNode(draft.projectId, draft.nodeId); }} /></Suspense>
      </>}
      {error && <Alert tone="danger">{error}</Alert>}
      {error && recoveredProject.current && <a href={'/projects/' + encodeURIComponent(recoveredProject.current) + '/canvas'}>打开已创建的剪辑项目</a>}
    </Dialog>
  </>;
}
