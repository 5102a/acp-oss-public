import React, { useCallback, useEffect, useRef, useState } from 'react';
import { SCREENWRITING_KINDS, SCREENWRITING_STAGES, SCREENWRITING_FILE_LIMIT, SCREENWRITING_TEXT_LIMIT, type ScreenwritingWorkspace as Workspace, type ScreenwritingDocument, type ScreenwritingKind } from '@acp/contract/system/screenwriting';
import { formatApiError, materialDownloadUrl } from '../../runtime-api.ts';
import { materialLibraryApi } from '../../material-library-api.ts';
import { screenwritingApi as api } from './screenwriting-api.ts';
import { Page, PageHeader, Section, Stack, Inline, Button, Card, Field, Input, Textarea, Select, Steps, Table, Th, Td, Alert, StatusChip, Loading, EmptyState, Dialog } from '../../design-system/index.ts';
import { AssetClassificationDialog } from '../assets/AssetClassificationDialog.tsx';
import { ScreenwritingReuseDialog } from './ScreenwritingReuseDialog.tsx';
import './screenwriting.css';

type Stage = ScreenwritingDocument['stage'];
const originLabels: Record<string, string> = { manual: '手动保存', generate: '生成', revise: '改稿', continue: '续写', production: '制作生成' };
const label = (stage: Stage) => SCREENWRITING_STAGES.find(s => s.value === stage)!.label;

export function ScreenwritingWorkspace() {
  const [items, setItems] = useState<Workspace[]>([]), [work, setWork] = useState<Workspace | null>(null);
  const [view, setView] = useState<'overview'|'editor'|'new'|'review'|'sources'>('overview');
  const [loading, setLoading] = useState(true), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [documentId, setDocumentId] = useState(''), [content, setContent] = useState(''), [savedContent, setSavedContent] = useState('');
  const [savedTitle, setSavedTitle] = useState('创作简报');
  const [version, setVersion] = useState<number | null>(null), [stage, setStage] = useState<Stage>('brief'), [title, setTitle] = useState('创作简报'), [instruction, setInstruction] = useState('');
  const [name, setName] = useState(''), [kind, setKind] = useState<ScreenwritingKind>('short_film'), [idea, setIdea] = useState(''), [target, setTarget] = useState('');
  const [reuse, setReuse] = useState(false);
  const [assets, setAssets] = useState<string[] | null>(null), [calls, setCalls] = useState<Awaited<ReturnType<typeof api.calls>> | null>(null);
  const [file, setFile] = useState<File | null>(null), [importText, setImportText] = useState('');
  const [sourceAssets, setSourceAssets] = useState<Awaited<ReturnType<typeof materialLibraryApi.listMaterialLibrary>>['items']>([]), [sourceAsset, setSourceAsset] = useState('');
  const flight = useRef(false), readSequence = useRef(0), key = useRef(crypto.randomUUID()), uploaded = useRef<{ file: File; material_id: string } | null>(null);
  const doc = work?.documents.find(d => d.document_id === documentId), selectedVersion = doc?.versions.find(v => v.version === version) ?? doc?.versions.at(-1);
  const dirty = content !== savedContent || title !== savedTitle;
  const historical = Boolean(doc && version !== doc.versions.at(-1)?.version);
  const refresh = useCallback(async () => { const list = await api.list(); setItems(list.items); return list.items; }, []);
  const open = (next: Workspace) => {
    setFile(null); setImportText(''); uploaded.current = null; key.current = crypto.randomUUID();
    setWork(next); setStage('brief'); setTitle('创作简报'); setSavedTitle('创作简报'); setSourceAsset(''); setDocumentId(''); setContent(''); setSavedContent(''); setVersion(null); setView('overview'); setError('');
    const url = new URL(location.href); url.searchParams.set('project', next.project_id); history.replaceState(null, '', url);
  };
  useEffect(() => { let alive = true; void refresh().then(list => { if (!alive) return; const id = new URLSearchParams(location.search).get('project'); const found = list.find(w => w.project_id === id); if (found) open(found); }).catch(e => { if (alive) setError(formatApiError(e)); }).finally(() => { if (alive) setLoading(false); }); return () => { alive = false; }; }, [refresh]);
  useEffect(() => { if (view !== 'sources' || !work) return; let alive = true;
    void (async () => { const all: typeof sourceAssets = []; let offset = 0;
      for (;;) { const page = await materialLibraryApi.listMaterialLibrary({ collection: 'assets', kind: 'text', limit: 1000, offset }); all.push(...page.items); offset += page.items.length; if (offset >= page.total || !page.items.length) break; }
      if (alive) setSourceAssets(all);
    })().catch(e => { if (alive) setError(formatApiError(e)); }); return () => { alive = false; };
  }, [view, work?.project_id]);
  useEffect(() => { const before = (event: BeforeUnloadEvent) => { if (dirty) event.preventDefault(); }; window.addEventListener('beforeunload', before); return () => window.removeEventListener('beforeunload', before); }, [dirty]);
  useEffect(() => { if (!dirty) return;
    const guard = (event: MouseEvent) => { const anchor = event.target instanceof Element ? event.target.closest('a[href]') : null;
      if (anchor && !(anchor as HTMLAnchorElement).download && (anchor as HTMLAnchorElement).target !== '_blank' && !event.ctrlKey && !event.metaKey) { event.preventDefault(); setError('请先保存或放弃未保存修改，再离开编剧正文。'); }
    };
    document.addEventListener('click', guard, true); return () => document.removeEventListener('click', guard, true);
  }, [dirty]);
  const run = async (action: () => Promise<void>) => { if (flight.current) return; flight.current = true; setBusy(true); setError(''); try { await action(); key.current = crypto.randomUUID(); } catch (e) { setError(formatApiError(e)); } finally { flight.current = false; setBusy(false); } };
  const update = async (next: Workspace) => { setWork(next); await refresh(); };
  const read = async (id: string, wanted?: number) => {
    if (flight.current) return;
    if (!work || dirty) { if (dirty) setError('请先保存或放弃当前修改，再切换正文。'); return; }
    const sequence = ++readSequence.current;
    await run(async () => { const result = await api.read(work.project_id, { document_id: id, ...(wanted ? { version: wanted } : {}) }); if (sequence !== readSequence.current) return;
      setDocumentId(id); setContent(result.content); setSavedContent(result.content); setStage(result.document.stage); setTitle(result.document.title); setSavedTitle(result.document.title); setVersion(result.version.version); setView('editor'); });
  };
  const create = () => run(async () => { const next = await api.create({ name, kind, idea, target, idempotency_key: key.current }); open(next); await refresh(); setView('sources'); });
  const save = () => { if (!work) return; void run(async () => { const next = await api.save(work.project_id, { expected_revision: work.revision, ...(documentId && version === doc?.versions.at(-1)?.version ? { document_id: documentId } : {}), title, stage, content, idempotency_key: key.current }); await update(next); setSavedContent(content); setSavedTitle(title); const changed = next.documents.find(d => d.versions.length !== work.documents.find(o => o.document_id === d.document_id)?.versions.length); if (changed) { setDocumentId(changed.document_id); setVersion(changed.versions.at(-1)!.version); } }); };
  const generate = (action: 'generate'|'revise'|'continue') => { if (historical) { setError('请先将历史稿另存为文档，或切换到最新版本后生成。'); return; } if (!work || dirty) { setError('请先保存正文修改，再生成或续写。'); return; } void run(async () => { const next = await api.generate(work.project_id, { expected_revision: work.revision, stage, title: action === 'continue' ? title + ' · 续篇' : title, action, ...(documentId ? { document_id: documentId } : {}), instruction, idempotency_key: key.current }); await update(next); setView('overview'); }); };
  const importFile = () => { if (!work || !file) return; void run(async () => { if (file.size > SCREENWRITING_FILE_LIMIT) throw Error('文件不能超过20MB'); const { sdk, registerLocalMaterialFile } = await import('../../api.ts'); const material = uploaded.current?.file === file ? uploaded.current : await registerLocalMaterialFile(file, work.project_id); uploaded.current = { file, material_id: material.material_id };
    const next = await api.importSource(work.project_id, { expected_revision: work.revision, material_id: material.material_id, name: file.name, idempotency_key: key.current }); await update(next); setImportText(await sdk.getMaterialV2(next.sources.at(-1)!.parsed_material_id).then(() => fetch(materialDownloadUrl(next.sources.at(-1)!.parsed_material_id)).then(r => { if (!r.ok) throw Error('解析预览读取失败'); return r.text(); }))); }); };
  const review = () => { if (!work || !doc || dirty || historical) return; void run(async () => { await update(await api.review(work.project_id, { expected_revision: work.revision, document_id: doc.document_id, idempotency_key: key.current })); setView('review'); }); };
  const report = work?.reviews.filter(r => !documentId || r.document_id === documentId).at(-1);
  const latestReport = work?.reviews.at(-1);
  const stale = Boolean(report && (!report.current || selectedVersion && report.source_sha256 !== selectedVersion.sha256));

  if (loading) return <Page><PageHeader title="编剧工作台" /><Loading label="正在读取编剧项目…" /></Page>;
  return <Page className="sw-page">
    <PageHeader title="编剧工作台" subtitle={work ? `${work.name} · ${SCREENWRITING_KINDS[work.kind]}` : '统一编剧与大纲生成'} actions={<>
      <Button disabled={busy || dirty} onClick={() => { setWork(null); setView('overview'); const url = new URL(location.href); url.searchParams.delete('project'); history.replaceState(null, '', url); }}>项目列表</Button>
      <Button variant={!work ? 'primary' : 'quiet'} disabled={busy || dirty} onClick={() => setView('new')}>新建／导入</Button>
    </>} />
    {error && <Alert tone="danger">{error}</Alert>}
    {busy && <Loading label="正在处理编剧任务，请保留当前页面；已有正文和版本保持可读…" />}
    {view === 'new' ? <Stack>
      <Steps items={[{ value: 'brief', label: '创作简报' }, { value: 'import', label: '导入与预览' }, { value: 'write', label: '分阶段创作' }]} current="brief" aria-label="新建编剧流程" />
      <Section title="先确定你要讲的故事"><div className="sw-form">
        <Field label="项目名称" required><Input disabled={busy} value={name} maxLength={160} onChange={e => { setName(e.target.value); key.current = crypto.randomUUID(); }} /></Field>
        <Field label="作品类型"><Select disabled={busy} value={kind} onValueChange={v => { setKind(v as ScreenwritingKind); key.current = crypto.randomUUID(); }}>{Object.entries(SCREENWRITING_KINDS).map(([v, l]) => <option key={v} value={v}>{l}</option>)}</Select></Field>
        <Field label="目标长度与制作约束" hint="例如：12章小说、8分钟短片、单集90秒漫剧；写作范围与下游制作能力分别核对。"><Input disabled={busy} value={target} maxLength={1000} onChange={e => { setTarget(e.target.value); key.current = crypto.randomUUID(); }} /></Field>
        <Field label="一句话灵感／已有想法"><Textarea disabled={busy} rows={6} value={idea} maxLength={SCREENWRITING_TEXT_LIMIT} onChange={e => { setIdea(e.target.value); key.current = crypto.randomUUID(); }} /></Field>
      </div><Inline><Button variant="primary" disabled={busy || !name.trim()} onClick={() => void create()}>创建编剧项目</Button><span className="ds-hint">项目及全部写作产物长期保留；创建本身不调用模型。</span></Inline></Section>
    </Stack> : !work ? <Section title="我的编剧项目" description="素材自动长期保存；项目可编辑、改稿和继续生成。">
      {!items.length ? <EmptyState title="从一个想法开始" hint="新建编剧项目，或导入已有文档。" /> : <Table><thead><tr><Th>项目</Th><Th>类型</Th><Th>当前产物</Th><Th>操作</Th></tr></thead><tbody>{items.map(w => <tr key={w.project_id}><Td>{w.name}</Td><Td>{SCREENWRITING_KINDS[w.kind]}</Td><Td>{w.documents.length} 份文档 · 长期保留</Td><Td><Button onClick={() => open(w)}>继续创作</Button></Td></tr>)}</tbody></Table>}
    </Section> : <Stack>
      <Inline justify="between"><Inline><StatusChip tone="done">长期保留</StatusChip><span className="ds-hint">自动入素材库 · 保留所有版本</span></Inline><Inline>
        {(['overview','editor','sources','review'] as const).map(v => <Button key={v} variant={view === v ? 'ivory' : 'quiet'} disabled={busy || dirty && v !== 'editor'} onClick={() => setView(v)}>{({ overview: '项目总览', editor: '正文编辑', sources: '灵感与导入', review: '评测记录' })[v]}</Button>)}
      </Inline></Inline>
      <Steps items={SCREENWRITING_STAGES.map(s => ({ value: s.value, label: s.label }))} current={stage} done={SCREENWRITING_STAGES.filter(s => work.documents.some(d => d.stage === s.value)).map(s => s.value)} aria-label="工业化编剧阶段" onSelect={v => { if (flight.current) return; if (dirty) { setError('请先保存当前修改。'); return; } const next = v as Stage; setStage(next); setTitle(label(next)); setSavedTitle(label(next)); setDocumentId(''); setContent(''); setSavedContent(''); setVersion(null); setView('editor'); }} />
      {view === 'overview' && <>
        <div className="sw-columns"><Card variant="sleeve"><Stack><Section title="创作简报" actions={<Button disabled={busy} onClick={() => setView('sources')}>导入灵感／文件</Button>}><p>{work.idea || '尚未填写灵感，可从文档导入后开始创作。'}</p><p className="ds-hint">{work.target}</p></Section>
        <Section title="项目文档" description="按阶段创作，正文可逐章／逐集续写。"><Table><thead><tr><Th>文档</Th><Th>阶段</Th><Th>版本与评测</Th><Th>操作</Th></tr></thead><tbody>{work.documents.map(d => <tr key={d.document_id}><Td>{d.title}</Td><Td>{label(d.stage)}</Td><Td>v{d.versions.at(-1)!.version} · {work.reviews.some(r => r.document_id === d.document_id && r.source_sha256 === d.versions.at(-1)!.sha256 && r.passed && r.current) ? '已有通过报告' : '待评测／修订'}</Td><Td><Button disabled={busy} onClick={() => void read(d.document_id)}>继续编辑</Button></Td></tr>)}</tbody></Table>
          {!work.documents.length && <EmptyState title="还没有生成正文" hint="先完成创作简报，再按人物设定、大纲、分章或分场、正文生成。" />}
        </Section><Inline><Button variant="primary" disabled={busy} onClick={() => { const next = SCREENWRITING_STAGES.find(s => !work.documents.some(d => d.stage === s.value)) ?? SCREENWRITING_STAGES.at(-1)!; setStage(next.value); setTitle(next.label); setSavedTitle(next.label); setDocumentId(''); setContent(''); setSavedContent(''); setView('editor'); }}>继续当前阶段</Button><Button onClick={() => void run(async () => setCalls(await api.calls(work.project_id)))}>生成与失败记录</Button></Inline></Stack></Card>
          <Card variant="sleeve"><ReviewPanel report={latestReport} stale={Boolean(latestReport && !latestReport.current)} onLocate={() => { if (latestReport) void read(latestReport.document_id); }} /></Card>
        </div>
        <Card variant="sleeve"><Section title="文稿与复用" description="全部文稿与导入来源自动进入素材库，长期保留。">
          {work.bindings.length ? <Table><thead><tr><Th>已引用文稿</Th><Th>固定版本</Th><Th>引用时间</Th></tr></thead><tbody>{work.bindings.map(b => <tr key={b.target_project_id + b.document_id}><Td>{work.documents.find(d => d.document_id === b.document_id)?.title ?? '编剧文稿'}</Td><Td>v{b.version} · 等待目标确认</Td><Td>{new Date(b.created_at).toLocaleString()}</Td></tr>)}</tbody></Table> : <p className="ds-hint">尚未引用到其他模块。打开文稿，选入资产库后可引用指定版本。</p>}
        </Section></Card>
      </>}
      {view === 'sources' && <Section title="灵感与资料" description="原文件保留；解析预览可编辑并保存为创作简报。">
        <div className="sw-columns"><Stack>
          <Field label="已有文字资产"><Select value={sourceAsset} disabled={busy} onValueChange={setSourceAsset}><option value="">选择已有灵感或剧本文字</option>{sourceAssets.map(a => <option key={a.material_id} value={a.material_id}>{a.label}</option>)}</Select></Field>
          <Button disabled={busy || !sourceAsset} onClick={() => void run(async () => { const asset = sourceAssets.find(a => a.material_id === sourceAsset); if (!asset) return;
            const next = await api.importSource(work.project_id, { expected_revision: work.revision, material_id: asset.material_id, name: String(asset.metadata_json.filename ?? asset.label + '.md'), idempotency_key: key.current }); await update(next);
            const response = await fetch(materialDownloadUrl(next.sources.at(-1)!.parsed_material_id)); if (!response.ok) throw Error('解析预览读取失败'); setImportText(await response.text());
          })}>导入所选资产并预览</Button>
          <Field label="导入文件" hint="TXT、Markdown、DOCX、PDF；20MB以内。扫描PDF需先提供可选中文字。"><Input type="file" accept=".txt,.md,.markdown,.docx,.pdf" disabled={busy} onChange={e => { setFile(e.target.files?.[0] ?? null); uploaded.current = null; key.current = crypto.randomUUID(); }} /></Field><Inline><Button disabled={busy || !file} onClick={importFile}>解析并预览</Button></Inline>
          <Field label="预览／补充灵感"><Textarea disabled={busy} rows={12} value={importText} maxLength={SCREENWRITING_TEXT_LIMIT} onChange={e => setImportText(e.target.value)} /></Field><Button disabled={busy || !importText.trim()} onClick={() => { setStage('brief'); setTitle('创作简报'); setSavedTitle('创作简报'); setDocumentId(''); setContent(importText); setSavedContent(''); setVersion(null); setView('editor'); }}>用于创作简报</Button>
        </Stack><Stack><Section title="已导入来源" level={3}>{work.sources.length ? work.sources.map(s => <p key={s.parsed_material_id}>{s.name} · 原件与解析文稿已长期保存</p>) : <p className="ds-hint">暂未导入文件。也可以直接在正文编辑中写入灵感。</p>}</Section><Section title="后续评测" level={3}><p>发展编辑与连续性复核分别实读正文，按作品类型检查结构、人物、因果、表达、伏笔，以及音乐对齐／长篇一致性／可拍性。</p></Section></Stack></div>
      </Section>}
      {view === 'editor' && <div className="sw-editor">
        <Card variant="sleeve"><nav className="sw-documents" aria-label="编剧项目文档"><h3 className="ds-section-title is-h3">项目文档</h3>{work.documents.map(d => <Button key={d.document_id} variant={documentId === d.document_id ? 'ivory' : 'quiet'} disabled={busy || dirty} onClick={() => void read(d.document_id)}>{d.title}</Button>)}</nav></Card>
        <Card variant="sleeve"><Stack><Inline justify="between"><h2 className="ds-section-title">{title}</h2>{doc && <Select aria-label="正文版本" value={version ?? doc.versions.at(-1)!.version} disabled={busy || dirty} onValueChange={v => void read(doc.document_id, Number(v))}>{doc.versions.map(v => <option key={v.version} value={v.version}>v{v.version} · {originLabels[v.origin] ?? v.origin}</option>)}</Select>}</Inline>
          <Field label="文档标题"><Input disabled={busy} value={title} maxLength={160} onChange={e => { setTitle(e.target.value); key.current = crypto.randomUUID(); }} /></Field>
          <Field label={label(stage)} hint={version && version !== doc?.versions.at(-1)?.version ? '正在查看历史稿；修改保存时会另存文档，再继续生成或评测。' : '修改保存为新版本，原稿和评测记录保留。'}><Textarea className="sw-manuscript" rows={18} value={content} maxLength={SCREENWRITING_TEXT_LIMIT} disabled={busy} onChange={e => { setContent(e.target.value); key.current = crypto.randomUUID(); }} /></Field>
          <Inline><Button variant="primary" disabled={busy || !content.trim() || !dirty} onClick={save}>保存修改</Button><Button disabled={busy || !dirty} onClick={() => { setContent(savedContent); setTitle(savedTitle); }}>放弃未保存修改</Button><Button disabled={busy || !selectedVersion || dirty} onClick={() => setAssets([selectedVersion!.material_id])}>选入资产库</Button><Button disabled={busy || !selectedVersion || dirty} onClick={() => setReuse(true)}>跨模块引用</Button></Inline>
          <Field label="改稿／续写要求" hint="生成与双评测会调用已配置的文本模型并产生用量；失败先核对原调用，不自动重投。"><Textarea rows={3} value={instruction} maxLength={6000} onChange={e => { setInstruction(e.target.value); key.current = crypto.randomUUID(); }} /></Field>
          <Inline><Button disabled={busy || dirty || historical} onClick={() => generate('generate')}>生成本阶段</Button><Button disabled={busy || dirty || historical || !doc} onClick={() => generate('revise')}>定向改稿</Button><Button disabled={busy || dirty || historical || !doc} onClick={() => generate('continue')}>继续生成下一单元</Button><Button disabled={busy || dirty || historical || !doc} onClick={review}>多维评测</Button></Inline>
        </Stack></Card>
        <aside><Card variant="sleeve"><ReviewPanel report={report} stale={stale} onLocate={() => { if (report) void read(report.document_id); }} /></Card></aside>
      </div>}
      {view === 'review' && <ReviewPanel report={report} stale={stale} onLocate={() => { if (report) void read(report.document_id); }} />}
      <p className="ds-hint">其他模块可引用资产的指定版本，或按目标上下文调用统一编剧能力；更新版本后仍须在目标制作中核对和确认。</p>
    </Stack>}
    {reuse && work && doc && selectedVersion && <ScreenwritingReuseDialog projectId={work.project_id} documentId={doc.document_id} version={selectedVersion} onClose={() => setReuse(false)} onDone={async () => update(await api.get(work.project_id))} />}
    {assets && <AssetClassificationDialog ids={assets} onClose={() => setAssets(null)} onDone={() => setAssets(null)} />}
    {calls && <Dialog open size="wide" title="编剧生成与失败记录" onClose={() => setCalls(null)}><Stack>{calls.items.map(c => <Card key={c.request_id}><Inline><StatusChip tone={c.state === 'succeeded' ? 'done' : c.state === 'failed' ? 'fail' : 'run'}>{c.state === 'succeeded' ? '完成' : c.state === 'failed' ? '失败' : '进行中'}</StatusChip><span>{c.created_at}</span></Inline>{c.error && <Alert tone="danger">{c.error}</Alert>}<details><summary>原请求与模型回执</summary><pre className="sw-receipt">{JSON.stringify({ request: c.request, response: c.response }, null, 2)}</pre></details></Card>)}</Stack></Dialog>}
  </Page>;
}

function ReviewPanel({ report, stale, onLocate }: { report: Workspace['reviews'][number] | undefined; stale: boolean; onLocate: () => void }) {
  return <Section title="多维评测" level={3}>{!report ? <EmptyState title="当前文稿尚未评测" hint="保存正文后运行评测，报告绑定真实原文和上下文。" /> : <Stack>
    <Inline><StatusChip tone={stale ? 'stall' : report.passed ? 'done' : 'decide'}>{stale ? '旧版本报告，须复评' : report.passed ? '评测通过，仍待目标确认' : '需要修订或补充资料'}</StatusChip></Inline>
    <p className="ds-hint">{report.rubric_version} · 保留原评测回执</p>
    {[...new Set(report.findings.map(f => f.dimension))].map(dimension => { const group = report.findings.filter(f => f.dimension === dimension), passed = group.every(f => f.verdict === 'pass'); return <details key={dimension}><summary>{dimension} · {passed ? '通过' : '需修改／补充'}</summary>{group.map((f, i) => <div key={i}><p>{f.reason}</p><p className="ds-hint">{f.location}</p>{f.quote && <blockquote>{f.quote}</blockquote>}{f.suggestion && <p>{f.suggestion}</p>}</div>)}</details>; })}
    <Button onClick={onLocate}>定位正文并改稿</Button>
  </Stack>}</Section>;
}
