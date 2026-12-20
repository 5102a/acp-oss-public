import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { CreativeSkill, SkillCategory } from '@acp/contract/agent';
import { formatApiError } from '../../runtime-api.ts';
import { getSkills } from '../../skills-list-api.ts';
import { LazySuspense } from '../../lazy-recovery.tsx';
import { FormGrid, FormSection, CardGrid, Stack, Alert, Button, Card, Checkbox, Dialog, EmptyState, Field, Input, Loading, PageHeader, Pagination, Select, Tabs, Textarea, useConfirm, usePagedItems, useToast } from '../../design-system/index.ts';
import { LOCAL_ROUTING_CATALOG, type RoutingCatalog } from '../../capability-routing.ts';
import { copySkillCommand } from '../workbench/copy-command.ts';
import { isPausedSkill, newSkillDraft, skillDraftInput, SKILL_CATEGORIES } from './skills-panel-model.ts';
import '../workbench/workspace-parts.css';
import './skills-panel.css';
import { SkillCard } from './SkillCard.tsx';

const SkillRoutingEditor = React.lazy(() => import('../chat/SkillRoutingEditor.tsx').then(module => ({ default: module.SkillRoutingEditor })));
const loadAgent = () => import('../../api.ts').then(({ api }) => api.agent);

export function SkillsPanel({ onSkillsChanged }: { onSkillsChanged?: () => void }): JSX.Element {
  const toast = useToast();
  const confirm = useConfirm();
  const [skills, setSkills] = useState<CreativeSkill[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [category, setCategory] = useState<'all' | SkillCategory>('all');
  const [draft, setDraft] = useState<CreativeSkill | null>(null);
  const [creating, setCreating] = useState(false);
  const [catalog, setCatalog] = useState<RoutingCatalog>(LOCAL_ROUTING_CATALOG);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const mutationPending = useRef(false);
  const catalogLoaded = useRef(false);
  const editingCustomSkill = Boolean(draft && !draft.is_builtin);

  const reload = useCallback(async () => {
    setLoading(true);
    try { setSkills((await getSkills()).skills); setError(null); }
    catch (cause) { setError(formatApiError(cause)); }
    finally { setLoading(false); }
  }, []);

  useEffect(() => { void reload(); }, [reload]);

  useEffect(() => {
    if (!editingCustomSkill || catalogLoaded.current) return;
    let active = true;
    void import('../../capabilities-api.ts').then(({ getCapabilities }) => getCapabilities()).then(value => {
      if (active) { setCatalog(value); setCatalogError(null); catalogLoaded.current = true; }
    }).catch(cause => { if (active) setCatalogError(formatApiError(cause)); });
    return () => { active = false; };
  }, [editingCustomSkill]);

  async function change(action: () => Promise<unknown>, message: string) {
    if (mutationPending.current) return;
    mutationPending.current = true;
    setBusy(true); setError(null);
    try { await action(); await reload(); onSkillsChanged?.(); toast.ok(message); }
    catch (cause) { setError(formatApiError(cause)); }
    finally { mutationPending.current = false; setBusy(false); }
  }

  function inspect(skill: CreativeSkill) { setDraft(skill); setCreating(false); setError(null); }
  function copy(skill: CreativeSkill) {
    void change(async () => {
      const agent = await loadAgent();
      inspect((await agent.copySkill(skill.skill_id)).skill);
    }, '已另存为自定义副本，可以改写。');
  }
  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (!draft || draft.is_builtin) return;
    const input = skillDraftInput(draft);
    if (!draft.skill_id.trim() || !input.name || !input.slash_cmd) { setError('技能标识、名称与口令不能为空。'); return; }
    await change(async () => {
      const agent = await loadAgent();
      if (creating) {
        const { updated_at, source_ref, copy_of, ...newSkill } = draft;
        await agent.createSkill({ ...newSkill, ...input, is_builtin: false,
          task_types: draft.category === 'image' ? ['text_to_image'] : draft.category === 'video' ? ['video_gen'] : [],
        });
      } else await agent.updateSkill(draft.skill_id, input);
      setDraft(null);
    }, '技能已保存。');
  }
  async function remove(skill: CreativeSkill) {
    if (skill.is_builtin) return;
    const confirmed = await confirm({
      title: `删除「${skill.name}」${skill.copy_of ? '的副本？' : '？'}`,
      message: skill.copy_of ? '原内置技能会保留。' : undefined,
      confirmLabel: skill.copy_of ? '删除副本' : '删除', tone: 'danger',
    });
    if (!confirmed) return;
    void change(async () => (await loadAgent()).deleteSkill(skill.skill_id), skill.copy_of ? '副本已删除，原内置技能已保留。' : '技能已删除。');
  }
  async function restore(skill: CreativeSkill) {
    if (!skill.is_builtin) return;
    const confirmed = await confirm({ title: `将「${skill.name}」恢复为平台默认内容？`, message: '启停状态会保留，自定义副本不受影响。', confirmLabel: '恢复默认' });
    if (!confirmed) return;
    void change(async () => (await loadAgent()).restoreSkillDefault(skill.skill_id), '已恢复平台默认内容。');
  }

  const card = (skill: CreativeSkill) => <SkillCard key={skill.skill_id} skill={skill} busy={busy}
    sourceName={skills.find(source => source.skill_id === skill.copy_of)?.name}
    onCopyCommand={() => void copySkillCommand(skill).then(result => toast.show(result.message, { tone: result.ok ? 'ok' : 'warn' }))}
    onInspect={() => inspect(skill)} onToggle={() => void change(async () => (await loadAgent()).setSkillEnabled(skill.skill_id, !skill.enabled), skill.enabled ? '技能已停用。' : '技能已启用。')}
    onCopy={() => copy(skill)} onRestore={() => void restore(skill)} onDelete={() => void remove(skill)} />;

  const active = skills.filter(skill => !isPausedSkill(skill) && (category === 'all' || skill.category === category));
  const paused = skills.filter(isPausedSkill);
  const activePage = usePagedItems(active, category), pausedPage = usePagedItems(paused, 'paused');
  const editorTitle = draft ? `${draft.is_builtin ? '查看内置技能' : creating ? '新建自定义技能' : '编辑自定义技能'} · ${draft.name}` : '';
  return <section aria-label="创作技能管理" aria-busy={busy || loading}><Stack>
    <PageHeader title="创作技能" subtitle={`${skills.length} 项`}
      actions={<Button variant="primary" icon="plus" disabled={busy || loading} onClick={() => { setDraft(newSkillDraft()); setCreating(true); setError(null); }}>新建自定义技能</Button>}>
      <p className="ds-hint">内置技能可启停；需要改写时另存副本。复制口令后发给外部 Agent 使用。</p>
    </PageHeader>
    {error && !draft && <Alert tone="danger">{error} <Button size="sm" disabled={busy} onClick={() => void reload()}>刷新技能</Button></Alert>}
    {loading && !skills.length ? <Loading block label="正在读取技能…" /> : null}
    <Tabs aria-label="技能分类筛选" className="skills-filters" value={category} onChange={value => setCategory(value as 'all' | SkillCategory)}
      items={[{ value: 'all', label: '全部' }, ...SKILL_CATEGORIES]} />
    <CardGrid className="skills-grid">{activePage.items.map(card)}</CardGrid>
    <Pagination {...activePage} label="技能分页" />
    {!loading && !error && !active.length && <EmptyState title="这个分类还没有技能。" />}
    {paused.length > 0 && <details className="ws-disclosure skills-paused"><summary>漫剧 / 短剧 · {paused.length} 项</summary><p className="ds-hint">漫剧与短剧的技能；一步一步做、看进展请到「漫剧与 MV」页面。</p><CardGrid className="skills-grid">{pausedPage.items.map(card)}</CardGrid><Pagination {...pausedPage} label="暂停技能分页" /></details>}
    {draft && <Dialog open closeOnOverlay={draft.is_builtin} size="wide" onClose={() => setDraft(null)} title={editorTitle}
      footer={draft.is_builtin ? <>
        <Button disabled={busy} onClick={() => setDraft(null)}>返回技能列表</Button>
        <Button variant="primary" disabled={busy} onClick={() => copy(draft)}>另存为自定义副本</Button>
      </> : <>
        <Button onClick={() => setDraft(null)}>取消</Button>
        <Button type="submit" form="skill-form" variant="primary" busy={busy}>{busy ? '保存中…' : '保存技能与路由草案'}</Button>
      </>}>
      {error && <Alert tone="danger">{error}</Alert>}
      {draft.is_builtin ? <Stack >
        <p>{draft.description || draft.blurb}</p>
        <p>口令：/{draft.slash_cmd}{draft.slash_aliases.length ? `；别名：${draft.slash_aliases.map(alias => `/${alias}`).join('、')}` : ''}</p>
        {draft.source_ref && <p className="ds-hint">内容来自平台内置文档，改写请先另存副本。</p>}
        <pre className="ds-textarea ws-pre">{draft.prompt_template || '该技能没有单独的提示词模板。'}</pre>
      </Stack> : <form id="skill-form" onSubmit={event => void save(event)}>
        <FormSection title="技能内容" disabled={busy}><FormGrid>
          <Field label="技能标识"><Input value={draft.skill_id} disabled={!creating} required onChange={event => setDraft({ ...draft, skill_id: event.target.value })} /></Field>
          <Field label="技能名称"><Input value={draft.name} required onChange={event => setDraft({ ...draft, name: event.target.value })} /></Field>
          <Field label="口令"><Input value={draft.slash_cmd} required onChange={event => setDraft({ ...draft, slash_cmd: event.target.value })} /></Field>
          <Field label="口令别名（逗号分隔）"><Input value={draft.slash_aliases.join(', ')} onChange={event => setDraft({ ...draft, slash_aliases: event.target.value.split(/[,，]/) })} /></Field>
          <Field label="分类"><Select value={draft.category} aria-label="技能分类" onValueChange={event => setDraft({ ...draft, category: event as SkillCategory })}>
            {SKILL_CATEGORIES.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}
            {draft.category === 'drama' && <option value="drama">漫剧 / 短剧</option>}
          </Select></Field>
          <Field label="一句话介绍"><Input value={draft.blurb} onChange={event => setDraft({ ...draft, blurb: event.target.value })} /></Field>
          <Field className="is-full" label="详细说明"><Textarea aria-label="详细说明" rows={3} value={draft.description} onChange={event => setDraft({ ...draft, description: event.target.value })} /></Field>
          <Field className="is-full" label="指令正文"><Textarea aria-label="指令正文" rows={8} value={draft.prompt_template} onChange={event => setDraft({ ...draft, prompt_template: event.target.value })} /></Field>
          {draft.source_ref && <p className="ds-hint">当前仍使用内置文档；修改指令正文后，副本会使用这里保存的内容。</p>}
          {catalogError && <Alert tone="warn">能力目录暂不可用：{catalogError}。当前显示随平台提供的目录。</Alert>}
          <details className="ws-disclosure is-full"><summary>能力与工作流配置</summary>
          <Stack >
          <LazySuspense fallback={<Loading label="正在读取能力配置…" />}><SkillRoutingEditor catalog={catalog} value={draft} onChange={value => setDraft({ ...draft, ...value })} /></LazySuspense>
          {Object.entries(draft.default_workflow_ids).map(([task, workflow]) => <Field key={task} label={task}><Select value={workflow} aria-label={`${task} 工作流`} onValueChange={event => setDraft({ ...draft, default_workflow_ids: { ...draft.default_workflow_ids, [task]: event } })}>
            <option value="">不设默认工作流</option>
            {!catalog.implementations.some(item => item.workflow_id === workflow) && workflow && <option value={workflow}>{workflow}（当前目录未列出）</option>}
            {catalog.implementations.filter(item => !item.workspace_route).map(item => <option key={item.workflow_id} value={item.workflow_id}>{item.name}</option>)}
          </Select></Field>)}
          </Stack>
          </details>
          <Checkbox label="启用技能" checked={draft.enabled} onCheckedChange={event => setDraft({ ...draft, enabled: event })} />
        </FormGrid></FormSection>
      </form>}
    </Dialog>}
  </Stack></section>;
}
