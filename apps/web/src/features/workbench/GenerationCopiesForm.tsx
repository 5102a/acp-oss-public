import React, { useRef, useState } from 'react';
import { ActionBar, Card, FormGrid, Stack, Alert, Button, Field, Input, Select } from '../../design-system/index.ts';
import { sdk, formatApiError } from '../../api.ts';
import { submitGenerationCopies } from './generation-copies-client.ts';

export function GenerationCopiesForm({ projectId, nodes, mediaLabel, onQueued }: { projectId: string; nodes: Array<{ node_id: string; label: string }>; mediaLabel: string; onQueued: () => void }) {
  const [selected, setSelected] = useState(''), [count, setCount] = useState('1'), [busy, setBusy] = useState(false), [notice, setNotice] = useState('');
  const held = useRef<{ value: string; key: string } | null>(null);
  const nodeId = nodes.some(node => node.node_id === selected) ? selected : nodes[0]?.node_id ?? '';
  const number = Number(count), valid = Number.isInteger(number) && number >= 1 && number <= 12;
  if (!nodes.length) return null;
  const generate = async () => {
    if (busy || !valid || !nodeId) return;
    const value = JSON.stringify({ nodeId, count: number }), storageKey = 'acp:video-copies:' + projectId;
    if (!held.current) try { held.current = JSON.parse(localStorage.getItem(storageKey) ?? 'null'); } catch { /* current tab retains the key */ }
    if (!held.current || held.current.value !== value) held.current = { value, key: crypto.randomUUID() };
    try { localStorage.setItem(storageKey, JSON.stringify(held.current)); } catch { /* current tab retains the key */ }
    setBusy(true); setNotice('');
    try {
      await submitGenerationCopies(sdk, projectId, nodeId, number, held.current.key);
      held.current = null;
      try { localStorage.removeItem(storageKey); } catch { /* no remote effect */ }
      setNotice('已将 ' + number + ' 份' + mediaLabel + '加入生成队列，每份使用不同种子。'); onQueued();
    } catch (error) { setNotice(formatApiError(error) + '；再次点击沿用原批次，不会重复创建已提交任务。'); }
    finally { setBusy(false); }
  };
  return <Card as="section" variant="block" aria-label={`同提示词多份${mediaLabel}`}><Stack><h3 className="ds-section-title is-h3">同提示词多份生成</h3>
    <FormGrid>
    <Field label="沿用的提示词与参数"><Select value={nodeId} disabled={busy} onValueChange={setSelected}>{nodes.map(node => <option key={node.node_id} value={node.node_id}>{node.label}</option>)}</Select></Field>
    <Field label="生成份数" hint="沿用已经准备的最终提示词、参考素材和生成参数，只改变种子；每份独立排队、计费。"><Input type="number" min={1} max={12} step={1} value={count} disabled={busy} onChange={event => setCount(event.target.value)} /></Field>
    </FormGrid>
    <ActionBar><Button disabled={busy || !valid} busy={busy} onClick={() => void generate()}>生成 {valid ? number : '—'} 份{mediaLabel}</Button></ActionBar>
    {notice && <Alert>{notice}</Alert>}
  </Stack></Card>;
}
