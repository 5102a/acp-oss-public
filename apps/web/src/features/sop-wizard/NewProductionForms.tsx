import React, { useEffect, useState } from "react";
import type { MvType } from "@acp/contract/video";
import { Alert, Field, Input, Loading, Select, Textarea } from "../../design-system/index.ts";
import { IDEA_MAX, type AspectChoice, type SiteChoice, type StyleChoice } from "./sop-wizard-model.ts";
import { AspectField, BudgetField, EpisodesField, SecondsField, SiteField, StoryboardStopField, StyleField } from "./NewProductionFields.tsx";
import { TITLE_MAX, dramaImportNeedsTitleConfirm, dramaImportNotice, importExcerpt, titleFromIdea, titleFromImport, type MvSongChoice, type SingerMode } from "./new-production-model.ts";
import { formatApiError, sdk } from "../../api.ts";

/** What the user has chosen for a new MV (the dialog owns it, so switching tabs does not lose it). */
export interface MvFormState { songId: string; type: MvType | null; aspect: AspectChoice | null; length: "short" | "full"; singerMode: SingerMode; singerId: string | null; styles: StyleChoice[]; notes: string }
export const EMPTY_MV_FORM: MvFormState = { songId: "", type: null, aspect: null, length: "short", singerMode: "auto", singerId: null, styles: [], notes: "" };
export interface DramaFormState { title: string; idea: string; seconds: number | null; aspect: AspectChoice | null; site: SiteChoice | null; budget: string; styles: StyleChoice[]; review: boolean }
export const EMPTY_DRAMA_FORM: DramaFormState = { title: "", idea: "", seconds: 90, aspect: "9:16", site: null, budget: "", styles: [], review: false };
export interface MvFormProps { value: MvFormState; onChange: (next: MvFormState) => void; songs: MvSongChoice[] | null; songsError: string }

export function MvForm({ value, onChange, songs, songsError }: MvFormProps): JSX.Element {
  const set = (patch: Partial<MvFormState>) => onChange({ ...value, ...patch });
  return <div className="sw-new-form">
    <Field label="选一首已定稿的歌" required hint="MV 只基于你已经定稿的歌来做。还没有的话，先去「音乐创作」做歌并定稿。">
      {songs === null && !songsError ? <Loading label="正在读取音乐库…" /> : <Select value={value.songId} onValueChange={songId => set({ songId })}>
        <option value="">{songs?.length ? "请选择" : "音乐库里还没有定稿的歌"}</option>
        {songs?.map(item => <option key={item.songId} value={item.songId}>{item.title}</option>)}
      </Select>}
    </Field>
    {songsError && <Alert tone="danger">{songsError}</Alert>}
    <AspectField value={value.aspect} onChange={aspect => set({ aspect })} />
  </div>;
}

export function DramaForm({ value, onChange }: { value: DramaFormState; onChange: (next: DramaFormState) => void }): JSX.Element {
  const set = (patch: Partial<DramaFormState>) => onChange({ ...value, ...patch });
  const proposed = titleFromIdea(value.idea);
  const [manuscripts, setManuscripts] = useState<ReadonlyArray<{ projectId: string; documentId: string; version: number; label: string }> | null>(null);
  const [importChoice, setImportChoice] = useState(""), [busy, setBusy] = useState(false), [importError, setImportError] = useState(""), [importNotice, setImportNotice] = useState("");
  const [pending, setPending] = useState<{ title: string; text: string; truncated: boolean; sourceLength: number } | null>(null);
  useEffect(() => { let live = true; void sdk.screenwriting.list().then(list => { if (live) setManuscripts(list.items.flatMap(work => work.documents.flatMap(document => {
    const latest = document.versions.at(-1);
    return latest ? [{ projectId: work.project_id, documentId: document.document_id, version: latest.version, label: `${work.name} · ${document.title} · v${latest.version}` }] : [];
  }))); }, cause => { if (live) { setManuscripts([]); setImportError(`编剧工作台暂时读取不到：${formatApiError(cause)}`); } }); return () => { live = false; }; }, []);
  const fill = (next: { title: string; text: string; truncated: boolean; sourceLength: number }) => { onChange({ ...value, title: next.title, idea: next.text }); setImportNotice(dramaImportNotice(next.title, next)); setPending(null); };
  const importScript = async () => {
    const picked = manuscripts?.find(item => item.documentId === importChoice);
    if (!picked || busy) return;
    setBusy(true); setImportError(""); setImportNotice(""); setPending(null);
    try {
      const read = await sdk.screenwriting.read(picked.projectId, { document_id: picked.documentId, version: picked.version });
      const title = titleFromImport(read.document.title), excerpt = importExcerpt(read.content), next = { title, text: excerpt.text, truncated: excerpt.truncated, sourceLength: excerpt.sourceLength };
      if (!title) { setImportError("这份文稿没有可用的标题，请先在编剧工作台给它起个名字。"); return; }
      if (!excerpt.text) { setImportError("这份文稿还是空的，先在编剧工作台写上内容再导入。"); return; }
      if (!dramaImportNeedsTitleConfirm(value.title, value.idea)) fill(next); else setPending(next);
    } catch (cause) { setImportError(formatApiError(cause)); } finally { setBusy(false); }
  };
  return <div className="sw-new-form">
    <details className="sw-import">
      <summary>从编剧工作台导入</summary>
      <div className="sw-import-body">
        <label className="ds-label" htmlFor="sw-import-choice">引用编剧工作台文稿</label>
        <select id="sw-import-choice" className="ds-select sw-import-select" value={importChoice} disabled={busy} onChange={event => setImportChoice(event.target.value)}>
          <option value="">{manuscripts === null ? "正在读取编剧工作台…" : manuscripts.length ? "请选择文稿" : "编剧工作台里还没有已保存的文稿"}</option>
          {manuscripts?.map(item => <option key={`${item.projectId}:${item.documentId}`} value={item.documentId}>{item.label}</option>)}
        </select>
        <p className="ds-hint">选一份已保存的文稿，把它的标题和正文开头填进下面的剧名和题材；只填这两项，其他选择不动。</p>
        <div className="sw-import-actions">
          <button type="button" className="ds-btn" disabled={!importChoice || busy || manuscripts === null} onClick={() => void importScript()}>{busy ? "正在导入…" : "导入到剧名和题材"}</button>
          <a className="ds-btn is-quiet" href="/screenwriting" target="_blank" rel="noreferrer">前往编剧工作台</a>
        </div>
        {pending && <div className="sw-import-confirm">
          <p className="ds-hint">剧名现在是「{value.title.trim()}」，导入的文稿标题是「{pending.title}」。继续会用导入的标题替换，题材也会换成导入的梗概。</p>
          <div className="sw-import-actions"><button type="button" className="ds-btn is-danger" onClick={() => fill(pending)}>覆盖并导入</button><button type="button" className="ds-btn is-quiet" onClick={() => { setPending(null); setImportError(""); }}>保留现在的剧名</button></div>
        </div>}
        {importNotice && <p className="ds-hint sw-import-note" role="status">{importNotice}</p>}
        {importError && <p className="ds-error" role="alert">{importError}</p>}
      </div>
    </details>
    <Field label="一句话题材" required hint={`说清谁、在哪、遇到什么事；不用写分镜和台词，后面会由 Agent 写（${value.idea.trim().length} / ${IDEA_MAX} 字）`}>
      <Textarea value={value.idea} maxLength={IDEA_MAX + 50} rows={3} placeholder="例如：书店女孩在旧书里发现一封十年前没寄出的信，循着信找到夜班渡轮上的水手。" onChange={event => set({ idea: event.target.value })} />
    </Field>
    <Field label="剧名" hint={`不填就用题材的开头${proposed ? `：「${proposed}」` : ""}；最多 ${TITLE_MAX} 字`}>
      <Input value={value.title} maxLength={TITLE_MAX + 10} placeholder={proposed || "给这部剧起个名字"} onChange={event => set({ title: event.target.value })} />
    </Field>
    <EpisodesField />
    <SecondsField value={value.seconds} onChange={seconds => set({ seconds })} />
    <AspectField value={value.aspect} onChange={aspect => set({ aspect })} />
    <StyleField value={value.styles} onChange={styles => set({ styles })} />
    <SiteField value={value.site} onChange={site => set({ site })} />
    <BudgetField value={value.budget} onChange={budget => set({ budget })} />
    <StoryboardStopField checked={value.review} onChange={review => set({ review })} />
  </div>;
}
