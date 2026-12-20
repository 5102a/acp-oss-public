import { createReadCoordinator, type ReadCoordinator } from "../sop-wizard/read-coordinator.ts";
import {AssetImageVersions} from '../assets/AssetImageVersions.tsx';
import { useCallback, useEffect, useRef, useState } from "react";
import type { Subject } from "@acp/contract/assets";
import { CandidateGenerator } from '../assets/CandidateGenerator.tsx';
import { ImagePreview, type PreviewItem } from "../../ImagePreview.tsx";
import { UiIcon } from "../../UiIcon.tsx";
import { materialDownloadUrl, materialPosterUrl } from "../../api.ts";
import { Stack, ActionBar, Inline, DescriptionList, FormGrid, CardFooter,
  Alert, Button, Card, Dialog, EmptyState, Field, IconButton, Input, Loading, MediaFrame, Page, PageHeader, Pagination, Section, StatusChip, Tabs, Textarea, useConfirm, usePagedItems, useToast,
  type ChipTone,
} from "../../design-system/index.ts";
import { failureText, mvErrorText } from "../mv/mv-model.ts";
import { defaultSingersClient, type SingerLibrary, type SingersClient } from "./singers-client.ts";
import {
  SINGERS_POLL_MS, SINGER_LIMITS, SINGER_STATE_OWNERS, canPickImage, cardImages, cardRows, colorSwatch, deletedAtText, emptySingerForm, otherDeletedSubjects,
  singerStateText, sortSingers, validateSingerForm, voiceSummary,
  type SingerFormState, type SingerState, type SingerView,
} from "./singers-model.ts";
import "./singers.css";

type Tone = "ok" | "warn" | "danger";

/** The chip tone of each singer state: who is next, in the five fixed state shapes. */
const STATE_TONE: Record<SingerState, ChipTone> = { awaiting_pick: "decide", picked: "run", draft: "neutral", ready: "done" };

/**
 * 人物资产 (docs/product-spec.md 3.2): the virtual singers every song is matched to. Krea 2 generates candidate portraits, the user picks one here (the human-only
 * 「确认人物形象」), the Agent completes the 人物规范卡. Singers are soft-deleted (「移入回收」) and come back from the 已删除 tab.
 * Read-only polling every 15 s; every write happens only on an explicit click and is followed by an immediate reload.
 */
export function SingersPage({ client = defaultSingersClient, assetId, onAssetClose, onAssetChanged, onEditProfile }: { client?: SingersClient; assetId?: string | null; onAssetClose?: () => void; onAssetChanged?: () => void; onEditProfile?: (id: string) => void }): JSX.Element {
  const toast = useToast();
  const [library, setLibrary] = useState<SingerLibrary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<"singers" | "deleted">("singers");
  const [selectedId, setSelectedId] = useState<string | null>(assetId ?? null);
  const [creating, setCreating] = useState(assetId === null);
  const reader = useRef<ReadCoordinator | null>(null);
  const pollMs = library?.singers.some(singer => ['preparing', 'running'].includes(singer.generation?.status ?? '')) ? 3000 : SINGERS_POLL_MS;
  const load = useCallback(() => reader.current?.reload() ?? Promise.resolve(), []);
  useEffect(() => {
    setLibrary(null); setError(null); setSelectedId(assetId ?? null); setCreating(assetId === null);
    const mine = createReadCoordinator({
      read: () => typeof assetId === 'string'
        ? client.get(assetId).then(singer => ({ singers: [singer], deleted: [], deletedSubjects: [], errors: { singers: null, deleted: null, deletedSubjects: null } }))
        : client.load(),
      onData: next => { setLibrary(next); setError(next.errors.singers ? failureText("读取人物失败", next.errors.singers) : null); },
      onError: failure => setError(failureText("读取人物失败", failure)),
    });
    reader.current = mine;
    if (!document.hidden) void mine.run();
    return () => { mine.dispose(); if (reader.current === mine) reader.current = null; };
  }, [client, assetId]);
  useEffect(() => {
    const poll = () => { if (!document.hidden) void reader.current?.run(); };
    const timer = setInterval(poll, pollMs);
    document.addEventListener('visibilitychange', poll); window.addEventListener('focus', poll);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', poll); window.removeEventListener('focus', poll); };
  }, [pollMs]);

  const singers = sortSingers(library?.singers ?? []);
  const selected = singers.find(singer => singer.subject_id === selectedId) ?? null;
  const waiting = singers.filter(singer => canPickImage(singer)).length;
  const paged = usePagedItems(singers, tab);
  const deletedCount = (library?.deleted.length ?? 0) + otherDeletedSubjects(library?.deletedSubjects ?? []).length;
  const say = (tone: Tone, text: string) => { toast.show(text, { tone }); };
  if (assetId !== undefined) return <Dialog open closeOnOverlay={!creating} size="wide" title={creating ? '新建人物资产' : `${selected?.name ?? '人物'} · 资产档案`} onClose={() => onAssetClose?.()}>
    {error && <Alert tone="danger">{error}</Alert>}
    {creating ? <CreateSingerForm client={client} onCancel={() => onAssetClose?.()} onCreated={singer => { setCreating(false); setSelectedId(singer.subject_id); onAssetChanged?.(); void load(); }} />
      : selected ? <SingerDetail key={selected.subject_id} singer={selected} client={client} onChanged={() => { onAssetChanged?.(); void load(); }} onNotice={say} onGone={() => onAssetClose?.()} onEditProfile={onEditProfile} />
      : <Loading label="正在读取人物资产…" />}
  </Dialog>;

  return <Page className="sg-page"><Stack>
    <PageHeader
      title="人物资产"
      actions={<>
        <IconButton icon="rotateCw" aria-label="刷新人物资产" title="立即刷新" onClick={() => void load()} />
        {tab === "singers" && <Button variant="primary" icon="plus" onClick={() => setCreating(open => !open)}>新建人物</Button>}
      </>}
    >
      <p className="ds-hint sg-lead">填写共同特征，用 Krea 2 生成不同人物与画风的候选。不满意可以换一批；选定形象后，再补全人物规范卡。</p>
    </PageHeader>
    <Tabs
      className="sg-tabs"
      aria-label="人物资产分类"
      value={tab}
      onChange={next => setTab(next as "singers" | "deleted")}
      items={[
        { value: "singers", label: <>人物{waiting > 0 && <span className="sg-dot" title={`${waiting} 位人物等你挑形象`} aria-label="等你决定" />}</>, count: singers.length },
        { value: "deleted", label: "已删除", count: deletedCount },
      ]}
    />

    {error && <Alert tone="danger" className="sg-notice">{error}</Alert>}

    {tab === "singers" && <>
      {creating && <Dialog open title="新建人物" closeOnEscape={false} onClose={() => setCreating(false)}><CreateSingerForm client={client} onCancel={() => setCreating(false)} onCreated={singer => {
        setCreating(false); setSelectedId(singer.subject_id); say("ok", `已创建人物「${singer.name}」：选择画幅后即可生成候选形象`); void load();
      }} /></Dialog>}
      {!library && !error && <Loading block label="正在读取人物资产…" />}
      {library && singers.length === 0 && !creating && <EmptyState title="人物资产还是空的" hint="点右上角「新建人物」，或让 Agent 来建。" />}
      {singers.length > 0 && <div className="sg-layout">
        <div><ul className="sg-grid" aria-label="人物列表">{paged.items.map(singer => <li key={singer.subject_id}>
          <SingerTile singer={singer} selected={singer.subject_id === selectedId} onSelect={() => setSelectedId(singer.subject_id)} />
        </li>)}</ul>
        <Pagination {...paged} label="人物分页" /></div>
        {selected && <Dialog open closeOnOverlay title={`${selected.name} · 人物资料`} size="wide" onClose={() => setSelectedId(null)}>
          {error && <Alert tone="danger">{error}</Alert>}
          <SingerDetail key={selected.subject_id} singer={selected} client={client} onChanged={() => void load()} onNotice={say} onGone={() => setSelectedId(null)} />
        </Dialog>}
      </div>}
    </>}

    {tab === "deleted" && <DeletedPanel library={library} client={client} onChanged={() => void load()} onNotice={say} />}
  </Stack></Page>;
}

// ---- pieces ---------------------------------------------------------------------------------------------------------------------------------------
/** A singer's portrait in a photo-paper frame (an empty frame with a person mark while there is no portrait yet). */
function Portrait({ materialId, className, alt = "" }: { materialId: string | null; className?: string; alt?: string }): JSX.Element {
  return <MediaFrame variant="print" className={className} aria-hidden={alt ? undefined : true}>
    {materialId ? <img src={materialPosterUrl(materialId)} alt={alt} loading="lazy" decoding="async" onError={event => { event.currentTarget.style.display = "none"; }} /> : <span className="sg-noimage"><UiIcon name="user" size={28} /></span>}
  </MediaFrame>;
}
function Swatch({ color }: { color: string }): JSX.Element {
  const hex = colorSwatch(color);
  return <span className="sg-swatch" title={color}>{hex && <i style={{ background: hex }} />}{color}</span>;
}

function useBusy() {
  const [busy, setBusy] = useState(false);
  const run = async <T,>(action: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> => {
    if (busy) return { ok: false, error: new Error("上一个操作还在进行") };
    setBusy(true);
    try { return { ok: true, value: await action() }; } catch (error) { return { ok: false, error }; } finally { setBusy(false); }
  };
  return { busy, run };
}

function CreateSingerForm({ client, onCreated, onCancel }: { client: SingersClient; onCreated: (singer: SingerView) => void; onCancel: () => void }): JSX.Element {
  const [form, setForm] = useState<SingerFormState>(emptySingerForm);
  const [error, setError] = useState<string | null>(null);
  const { busy, run } = useBusy();
  const checked = validateSingerForm(form);
  const set = (patch: Partial<SingerFormState>) => setForm(current => ({ ...current, ...patch }));
  const submit = async () => {
    if (!checked.body) return;
    setError(null);
    const result = await run(() => client.create(checked.body!));
    if (result.ok) onCreated(result.value); else setError(failureText("创建人物失败", result.error));
  };
  return <Card as="section" variant="sleeve" className="sg-form-card">
    <form className="sg-form" aria-label="新建人物" onSubmit={event => { event.preventDefault(); void submit(); }}>
      <FormGrid className="sg-form-grid">
        <Field label="名字（必填）"><Input value={form.name} maxLength={SINGER_LIMITS.name} disabled={busy} onChange={event => set({ name: event.target.value })} placeholder="例如：示例歌手" /></Field>
        <Field label="风格标签（必填，用逗号分隔）"><Input value={form.tags} disabled={busy} onChange={event => set({ tags: event.target.value })} placeholder="民谣、抒情、治愈" /></Field>
        <Field label="音色（必填）"><Input value={form.timbre} maxLength={SINGER_LIMITS.voiceText} disabled={busy} onChange={event => set({ timbre: event.target.value })} placeholder="清亮的女中音，带一点气声" /></Field>
        <Field label="音域（必填）"><Input value={form.range} maxLength={SINGER_LIMITS.voiceText} disabled={busy} onChange={event => set({ range: event.target.value })} placeholder="A3 到 E5" /></Field>
      </FormGrid>
      <Field label="形象设想（必填，所有候选保留这些共同特征）">
        <Textarea value={form.appearance_brief} maxLength={SINGER_LIMITS.appearance} disabled={busy} onChange={event => set({ appearance_brief: event.target.value })} placeholder="例如：二十出头，短发，素色针织外套，安静又有一点倔强" />
      </Field>
      <Field label="简介（可选）"><Textarea value={form.description} maxLength={SINGER_LIMITS.description} disabled={busy} onChange={event => set({ description: event.target.value })} /></Field>
      {checked.problems.length > 0 && <Alert tone="warn" role="status">{checked.problems.join("；")}</Alert>}
      {error && <Alert tone="danger">{error}</Alert>}
      <ActionBar  className="sg-actions">
        <Button disabled={busy} onClick={onCancel}>取消</Button>
        <Button type="submit" variant="primary" icon="plus" busy={busy} disabled={!checked.body}>{busy ? "正在创建…" : "创建人物"}</Button>
      </ActionBar>
    </form>
  </Card>;
}

function SingerDetail({ singer, client, onChanged, onNotice, onGone, onEditProfile }: {
  singer: SingerView; client: SingersClient; onChanged: () => void; onNotice: (tone: Tone, text: string) => void; onGone: () => void; onEditProfile?: (id: string) => void;
}): JSX.Element {
  const askConfirm = useConfirm();
  const { busy, run } = useBusy();
  const [copied, setCopied] = useState(false), [generationOpen, setGenerationOpen] = useState(false);
  const [preview, setPreview] = useState<{ items: PreviewItem[]; index: number } | null>(null);
  const owner = SINGER_STATE_OWNERS[singer.state], generating = ['preparing','running'].includes(singer.generation?.status ?? '');
  const remove = async () => {
    const sure = await askConfirm({
      title: "确认移入回收",
      message: "移入回收后，这位人物不再出现在人物资产，也不能匹配新歌；已有歌曲和素材都保留，可在「已删除」里恢复。",
      confirmLabel: "确认移入回收", cancelLabel: "取消", tone: "danger",
    });
    if (!sure) return;
    const result = await run(() => client.remove(singer.subject_id));
    if (result.ok) { onNotice("ok", `「${singer.name}」已移入回收，可在「已删除」里恢复`); onGone(); onChanged(); }
    else onNotice("danger", failureText("移入回收失败", result.error));
  };
  const copyPrompt = async (text: string) => { try { await navigator.clipboard.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 2000); } catch { setCopied(false); } };
  return <Card as="article" variant="sleeve" className="sg-detail" aria-label={`${singer.name} 的资料`}>
    {onEditProfile && <div><Button size="sm" onClick={() => onEditProfile(singer.subject_id)}>编辑资料与参考图</Button></div>}
    <header className="sg-detail-head">
      {singer.cover_material_id ? <Button variant="quiet" className="is-media" aria-label={`预览 ${singer.name} 定妆照`} onClick={() => setPreview({ items: [{ url: materialDownloadUrl(singer.cover_material_id!), kind: 'image', caption: `${singer.name} 定妆照` }], index: 0 })}><Portrait materialId={singer.cover_material_id} className="sg-portrait" alt={`${singer.name} 定妆照`} /></Button> : <Portrait materialId={null} className="sg-portrait" />}
      <div className="sg-detail-title">
        <h3 className="ds-section-title is-h2">{singer.name}</h3>
        <StatusChip tone={generating ? 'run' : STATE_TONE[singer.state]}>{generating ? `候选生成中 ${singer.generation?.completed}/${singer.generation?.total}` : singerStateText(singer)}</StatusChip>
        <p className="ds-hint">{voiceSummary(singer.voice)}</p>
      </div>
    </header>
    {singer.description && <p className="sg-text">{singer.description}</p>}
    {singer.image_confirmation && <DescriptionList rows={[["形象设想", singer.appearance_brief || "—"]]} />}
    {singer.missing.length > 0 && !generating && <Alert tone={singer.state === "awaiting_pick" ? "warn" : "info"} title={owner ? `${owner}要做：` : "还差："}>
      <ul className="sg-missing">{singer.missing.map(item => <li key={item}>{item}</li>)}</ul>
    </Alert>}

    <AssetImageVersions assetId={singer.subject_id} onChanged={onChanged}/>
    <div><Button onClick={() => setGenerationOpen(true)}>选角候选与生成设置</Button></div>
    {generationOpen && <Dialog open size="large" title={`${singer.name} · 选角候选与生成设置`} closeOnEscape={false} onClose={() => setGenerationOpen(false)}>
    <CandidateGenerator asset={{ asset_id: singer.subject_id, category: 'person', name: singer.name, description: singer.description, appearance_brief: singer.appearance_brief, voice: singer.voice, candidate_set: singer.candidate_set, generation: singer.generation ?? null, picked_material_id: ['picked','ready'].includes(singer.state) ? singer.picked_material_id??singer.cover_material_id : null }}
      onGenerate={input => client.generate(singer.subject_id, input)}
      onAnalyze={input => client.inferPreferences(singer.subject_id, input)} onListStylePresets={client.listStylePresets} onResolveStylePresets={client.resolveStylePresets} onListStylePresetExamples={client.listStylePresetExamples} styleActions={client.styleActions}
      onPick={id => client.confirmImage(singer, id)} onChanged={onChanged} onNotice={onNotice} />
    </Dialog>}

    {singer.card && <Section level={3} className="sg-section" aria-label="人物规范卡" title="人物规范卡" description={`（第 ${singer.card.version} 版）`}>
      <ul className="sg-card-images">{cardImages(singer.card).map(image => <li key={image.materialId}>
        <button type="button" className="ds-btn is-quiet sg-preview-button" onClick={() => setPreview({ items: cardImages(singer.card!).map(item => ({ url: materialDownloadUrl(item.materialId), kind: 'image', caption: item.label })), index: cardImages(singer.card!).findIndex(item => item.materialId === image.materialId) })}><MediaFrame variant="print" className="sg-shot" caption={image.label}><img src={materialPosterUrl(image.materialId)} alt={image.label} loading="lazy" decoding="async" /></MediaFrame></button>
      </li>)}</ul>
      <DescriptionList rows={cardRows(singer.card).map(row => [row.label, row.value] as const)} />
      <div className="sg-swatches">{singer.card.main_colors.map(color => <Swatch key={color} color={color} />)}</div>
      <div className="sg-prompt">
        <Inline className="sg-prompt-head"><strong>可复用提示词</strong><Button size="sm" icon={copied ? "check" : "copy"} onClick={() => void copyPrompt(singer.card!.reusable_prompt)}>{copied ? "已复制" : "复制"}</Button></Inline>
        <pre>{singer.card.reusable_prompt}</pre>
      </div>
    </Section>}

    {preview && <ImagePreview items={preview.items} index={preview.index} onClose={() => setPreview(null)} />}
    <CardFooter className="sg-detail-foot">
      <Button icon="trash" busy={busy} onClick={() => void remove()}>移入回收</Button>
    </CardFooter>
  </Card>;
}

function DeletedPanel({ library, client, onChanged, onNotice }: {
  library: SingerLibrary | null; client: SingersClient; onChanged: () => void; onNotice: (tone: Tone, text: string) => void;
}): JSX.Element {
  const { busy, run } = useBusy();
  const singers = library?.deleted ?? [], subjects: Subject[] = otherDeletedSubjects(library?.deletedSubjects ?? []);
  const restore = async (label: string, action: () => Promise<unknown>) => {
    const result = await run(action);
    if (result.ok) { onNotice("ok", `已恢复「${label}」`); onChanged(); } else onNotice("danger", failureText(`恢复「${label}」失败`, result.error));
  };
  return <div className="sg-deleted">
    {library?.errors.deleted ? <Alert tone="danger">{`读取已删除人物失败：${mvErrorText(library.errors.deleted)}`}</Alert> : null}
    <Section level={3} aria-label="已删除的人物" title="已删除的人物" description={`(${singers.length})`}>
      {singers.length === 0 && <EmptyState title="没有已删除的人物。" />}
      <ul className="sg-deleted-list">{singers.map(singer => <Card as="li" variant="row" key={singer.subject_id}>
        <Portrait materialId={singer.cover_material_id} className="sg-deleted-art" />
        <span className="sg-deleted-name"><strong className="ds-kai">{singer.name}</strong><small className="ds-hint">{voiceSummary(singer.voice)}{singer.deleted_at ? ` · 删除于 ${deletedAtText(singer.deleted_at)}` : ""}</small></span>
        <Button size="sm" icon="rotateCcw" disabled={busy} onClick={() => void restore(singer.name, () => client.restore(singer.subject_id))}>恢复</Button>
      </Card>)}</ul>
    </Section>
    <Section level={3} aria-label="已删除的其他主体" title="已删除的其他主体" description={`(${subjects.length})`}>
      {library?.errors.deletedSubjects ? <Alert tone="danger">{`读取已删除主体失败：${mvErrorText(library.errors.deletedSubjects)}`}</Alert> : null}
      {subjects.length === 0 && !library?.errors.deletedSubjects && <EmptyState title="没有已删除的主体（人物、动物、物品）。" />}
      <ul className="sg-deleted-list">{subjects.map(subject => <Card as="li" variant="row" key={subject.subject_id}>
        <Portrait materialId={subject.cover_material_id} className="sg-deleted-art" />
        <span className="sg-deleted-name"><strong className="ds-kai">{subject.name}</strong><small className="ds-hint">{subject.kind === "person" ? "人物" : subject.kind === "animal" ? "动物" : "物品"}{subject.deleted_at ? ` · 删除于 ${deletedAtText(subject.deleted_at)}` : ""}</small></span>
        <Button size="sm" icon="rotateCcw" disabled={busy} onClick={() => void restore(subject.name, () => client.restoreSubject(subject.subject_id))}>恢复</Button>
      </Card>)}</ul>
    </Section>
  </div>;
}

export function SingerTile({ singer, selected, onSelect }: { singer: SingerView; selected?: boolean; onSelect: () => void }): JSX.Element {
  return <Card as="button" variant="row" className={`sg-tile is-${singer.state}`} selected={selected} onClick={onSelect}>
            <Portrait materialId={singer.cover_material_id} className="sg-tile-art" />
            <span className="sg-tile-body">
              <strong className="sg-name ds-kai">{singer.name}</strong>
              <StatusChip tone={STATE_TONE[singer.state]}>{singerStateText(singer)}</StatusChip>
              <span className="ds-hint sg-tile-voice">{voiceSummary(singer.voice)}</span>
              {singer.card && <span className="sg-swatches">{singer.card.main_colors.slice(0, 5).map(color => <Swatch key={color} color={color} />)}</span>}
            </span>
          </Card>;
}
