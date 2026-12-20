import { useEffect, useState } from 'react';
import type { Project } from '@acp/contract/projects';
import { formatApiError } from '../../runtime-api.ts';
import { listProjects } from '../../project-list-api.ts';
import { screenwritingApi } from './screenwriting-api.ts';
import { Alert, Button, Dialog, Field, Inline, Select, Stack } from '../../design-system/index.ts';

export function ScreenwritingReuseDialog({ projectId, documentId, version, onClose, onDone }: { projectId: string; documentId: string; version: { version: number; material_id: string; sha256: string }; onClose: () => void; onDone: () => Promise<void> }) {
  const [projects, setProjects] = useState<Project[]>([]);
  const [target, setTarget] = useState(''), [error, setError] = useState(''), [busy, setBusy] = useState(false), [done, setDone] = useState(false);
  useEffect(() => { let alive = true; void listProjects().then(items => { if (alive) setProjects(items.filter(p => p.project_id !== projectId && p.status === 'active')); }).catch(e => { if (alive) setError(formatApiError(e)); }); return () => { alive = false; }; }, [projectId]);
  const apply = async () => { if (busy || !target) return; setBusy(true); setError('');
    try { await screenwritingApi.reuse(projectId, { target_project_id: target, document_id: documentId, version: version.version, expected_sha256: version.sha256, mode: 'reference' }); await onDone(); setDone(true); }
    catch (e) { setError(formatApiError(e)); } finally { setBusy(false); }
  };
  return <Dialog open title="跨模块引用编剧资产" onClose={busy ? () => {} : onClose}><Stack>
    <p>将 v{version.version} 固定到目标项目。请先把此版本选入资产库；后续改稿不会替换已引用版本。</p>
    <Field label="目标制作项目"><Select value={target} disabled={busy || done} onValueChange={setTarget}><option value="">请选择目标项目</option>{projects.map(p => <option key={p.project_id} value={p.project_id}>{p.name}</option>)}</Select></Field>
    <p className="ds-hint">下次生成大纲或剧本时，统一编剧能力会结合目标要求适配；目标模块仍需核对和确认。</p>
    {error && <Alert tone="danger">{error}</Alert>}{done && <Alert tone="ok">已引用到目标项目，可回到对应模块继续生成或改稿。</Alert>}
    <Inline><Button variant="primary" busy={busy} disabled={!target || busy || done} onClick={() => void apply()}>引用此版本</Button><Button disabled={busy} onClick={onClose}>关闭</Button></Inline>
  </Stack></Dialog>;
}
