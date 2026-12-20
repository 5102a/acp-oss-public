import { useEffect, useState } from 'react';
import { SCREENWRITING_KINDS, type ScreenwritingKind, type ScreenwritingWorkspace } from '@acp/contract/system/screenwriting';
import { formatApiError } from '../../runtime-api.ts';
import { materialLibraryApi } from '../../material-library-api.ts';
import { screenwritingApi } from './screenwriting-api.ts';
import { Alert, Button, Field, Inline, Select, Stack } from '../../design-system/index.ts';

/** A reusable business picker: immutable script versions, never an approval or generation on selection. */
export function ScreenwritingPicker({ targetProjectId, kind, onUse }: { targetProjectId: string; kind: ScreenwritingKind; onUse: (content: string) => void }) {
  const [items, setItems] = useState<Array<{ work: ScreenwritingWorkspace; documentId: string; materialId: string; version: number; sha256: string; label: string }>>([]);
  const [choice, setChoice] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState('');
  useEffect(() => { let active = true; void Promise.all([screenwritingApi.list(), (async () => { const ids = new Set<string>(); let offset = 0; for (;;) { const page = await materialLibraryApi.listMaterialLibrary({ collection: 'assets', kind: 'text', limit: 1000, offset }); page.items.forEach(a => ids.add(a.material_id)); offset += page.items.length; if (offset >= page.total || !page.items.length) return ids; } })()]).then(([list, assets]) => {
    if (!active) return; const ids = assets;
    setItems(list.items.flatMap(work => work.documents.filter(d => d.stage === 'outline' || d.stage === 'script').flatMap(d => d.versions.filter(v => ids.has(v.material_id)).map(v => ({ work, documentId: d.document_id, materialId: v.material_id, version: v.version, sha256: v.sha256, label: `${work.name} · ${SCREENWRITING_KINDS[work.kind]} · ${d.title} · v${v.version}` })))));
  }).catch(e => { if (active) setError(formatApiError(e)); }); return () => { active = false; }; }, [kind]);
  const apply = async () => { const picked = items.find(i => i.materialId === choice); if (!picked || busy) return; setBusy(true); setError('');
    try { const result = await screenwritingApi.reuse(picked.work.project_id, { target_project_id: targetProjectId, document_id: picked.documentId, version: picked.version, expected_sha256: picked.sha256, mode: 'reference' }); onUse(result.content); }
    catch (e) { setError(formatApiError(e)); } finally { setBusy(false); }
  };
  return <Stack><Field label="引用编剧工作台资产" hint={`固定版本带入${SCREENWRITING_KINDS[kind]}制作；仍需检查本次范围、格式并确认。普通文字稿会在重新生成时适配。`}><Select value={choice} onValueChange={setChoice} disabled={busy}><option value="">请选择已保存的编剧资产</option>{items.map(i => <option key={i.materialId} value={i.materialId}>{i.label}</option>)}</Select></Field>
    <Inline><Button disabled={!choice || busy} busy={busy} onClick={() => void apply()}>引用此版本</Button><a className="ds-btn is-quiet" href="/screenwriting" target="_blank" rel="noreferrer">前往编剧工作台</a></Inline>{error && <Alert tone="danger">{error}</Alert>}</Stack>;
}
