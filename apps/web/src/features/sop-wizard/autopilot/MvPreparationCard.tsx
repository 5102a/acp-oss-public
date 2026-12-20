import { CardFooter, Alert, Button, Card, Field, HumanOnly, Textarea } from "../../../design-system/index.ts";

import { MvPreflightForm } from "../mv/MvPreflightForm.tsx";
import { mvOutlineTextDigest, type MvPreflightReview } from "@acp/contract/video";
import React, { useMemo, useState } from "react";
import type { AutopilotProductionView, MvOutline } from "@acp/contract/autopilot";

import { formatApiError } from "../../../api.ts";
import type { AutopilotClient } from "./autopilot-client.ts";
import { ScreenwritingPicker } from "../../screenwriting/ScreenwritingPicker.tsx";
import { MvOutline as MvOutlineSchema } from "@acp/contract/autopilot";
import { MvOutlineEditor } from "./MvOutlineEditor.tsx";
import { analyzeOutline, carriedEvidence, keyframeRate, outlineConfirmBlock, outlineContextOf, outlineQuotaLine, outlineRedo, outlineRedoLine, outlineSubmission, preflightItems, settleDraft, storyboardOutline, storyboardShots } from "./mv-outline-editor-model.ts";

export function MvPreparationCard({ view, client, onChanged }: { view: AutopilotProductionView; client: AutopilotClient; onChanged: () => void }): JSX.Element | null {
  const prep = view.mv_preparation;
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [review, setReview] = useState<MvPreflightReview>();
  const [editing, setEditing] = useState(false);
  const ctx = useMemo(() => outlineContextOf(view), [view.brief, prep?.window, prep?.vocal_envelope, prep?.song_context, prep?.limits]);
  const [draft, setDraft] = useState<MvOutline | null>(() => settleDraft(prep?.outline, ctx));
  // What the last structural edit's normalization changed (shown in the editor) and the boundaries the user has picked while editing this outline (pinned in every edit and the live check).
  const [edit, setEdit] = useState<{ notes: readonly string[]; pinned: readonly number[] }>({ notes: [], pinned: [] });
  const [digest, setDigest] = useState(prep?.outline_digest ?? null);
  // A new outline from the Runtime replaces the draft. A structured outline's preflight form keeps or clears its own evidence group by group (MvPreflightForm), so only the old form is reset here.
  if (digest !== (prep?.outline_digest ?? null)) { setDigest(prep?.outline_digest ?? null); setDraft(settleDraft(prep?.outline, ctx)); setEdit({ notes: [], pinned: [] }); if (!prep?.outline?.structure) setReview(undefined); }
  const structure = draft?.structure, analysis = useMemo(() => structure ? analyzeOutline(structure, ctx, edit.pinned) : null, [structure, ctx, edit.pinned]);
  // With a storyboard on the page, an outline edit redoes only the segments that differ from the outline that storyboard was planned from (the Runtime compares the same two).
  const boardOutline = storyboardOutline(prep), confirmedOutline = prep?.confirmed ? prep.outline?.structure ?? null : null;
  // The storyboard's shots with the person and scene pictures each was made from: a shot whose person or scene the confirmation describes anew, drops or gives another picture is redone too.
  const shots = useMemo(() => storyboardShots(view), [view.mv_pipeline, prep?.storyboard_outline_version_id]);
  // New person and scene pictures are counted against the production's assets, matched by text as the Runtime matches them; the assets follow the confirmed outline until the edit is confirmed.
  const redo = useMemo(() => outlineRedo(boardOutline, analysis?.normalized ?? null, prep?.assets ?? [], { current: confirmedOutline, shots }), [boardOutline, analysis?.normalized, prep?.assets, confirmedOutline, shots]);
  const confirmedRedo = prep?.confirmed && prep.storyboard_outline_version_id && prep.storyboard_outline_version_id !== prep.outline_version_id ? outlineRedo(boardOutline, confirmedOutline, prep.assets ?? [], { current: confirmedOutline, shots }) : null;
  if (!prep || (prep.scope && !prep.outline) || (prep.confirmed && !["waiting_user", "delivered"].includes(view.state))) return null;
  const block = analysis ? outlineConfirmBlock({ analysis, preflight: Boolean(prep.preflight_policy), review }) : null;
  const submit = async (kind: "excerpt" | "full" | "outline" | "regenerate_outline") => {
    setBusy(true); setError("");
    try {
      if (kind === "outline" && draft && prep.source_digest && prep.outline_digest) {
        // A structured outline goes as the contract normalizes it, with the four older fields derived from that structure (the Runtime checks they agree).
        const outline = analysis ? outlineSubmission(analysis) : { ...draft, sections: lines(draft.sections.join("\n")), characters: lines(draft.characters.join("\n")), scenes: lines(draft.scenes.join("\n")) };
        if (outline) await client.decideMvPreparation(view.production_id, { kind: "outline", expected_revision: view.revision, version_id: prep.version_id, source_digest: prep.source_digest, outline_digest: prep.outline_digest,
          ...(prep.preflight_policy ? { review } : {}), outline });
      }
      else if (kind === "regenerate_outline" && prep.source_digest && prep.outline_digest)
        await client.decideMvPreparation(view.production_id, { kind, expected_revision: view.revision, version_id: prep.version_id, source_digest: prep.source_digest, outline_digest: prep.outline_digest });
      else if (kind === "excerpt" || kind === "full") await client.decideMvPreparation(view.production_id, { kind: "scope", expected_revision: view.revision, version_id: prep.version_id, scope: kind });
      // a confirmed or regenerated outline starts a new editing: no pinned boundaries, no note of an edit before it (also when the outline digest did not change)
      setEditing(false); setEdit({ notes: [], pinned: [] });
      onChanged();
    } catch (failure) { setError(formatApiError(failure)); onChanged(); }
    finally { setBusy(false); }
  };
  const lines = (text: string) => text.split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
  return <Card as="section" variant="block" className="ap-card" aria-label={prep.scope ? "确认大纲剧本" : "选择 MV 范围"}>
    {prep.song_context?.style && <details><summary>原曲演唱与编曲设定</summary><p>{prep.song_context.style}</p><p>大纲和演唱人物须匹配原曲设定；叙事角色可不同。未核实演唱设定时不生成对口型。</p></details>}
    {!prep.scope ? <><strong>选择 MV 范围</strong><p>推荐片段会选取完整歌词窗口；整首歌覆盖完整原音。选择后查看费用并开工。</p>
      <CardFooter className="ap-card-actions"><Button disabled={busy} onClick={() => void submit("excerpt")}>推荐片段</Button><Button disabled={busy} onClick={() => void submit("full")}>整首歌</Button><HumanOnly /></CardFooter></>
      : prep.confirmed && !editing ? <><strong>大纲剧本已确认</strong>
        {confirmedRedo && <p className="ds-hint ap-outline-redo" role="status" aria-label="会重做的镜头">{outlineRedoLine(confirmedRedo, "confirmed")}确认人物与场景后按这样重排分镜。</p>}
        {confirmedRedo && confirmedOutline && <p className="ds-hint ap-outline-quota">{outlineQuotaLine(confirmedOutline, view.spend.keyframes, confirmedRedo, keyframeRate(view.estimate), "confirmed")}</p>}
        <CardFooter className="ap-card-actions"><Button disabled={busy} onClick={() => { setEdit({ notes: [], pinned: [] }); setEditing(true); }}>修改大纲</Button><Button disabled={busy} onClick={() => void submit("regenerate_outline")}>重新生成大纲</Button><HumanOnly /></CardFooter></>
      : draft && <><strong>大纲剧本</strong>
        {view.refs.project_id && <details><summary>使用编剧工作台已有大纲</summary><ScreenwritingPicker targetProjectId={view.refs.project_id} kind="mv" onUse={content => {
          try { const imported = settleDraft(MvOutlineSchema.parse(JSON.parse(content)), ctx); if (!imported) throw Error('invalid'); setDraft(imported); setEdit({ notes: [], pinned: [] }); setReview(undefined); }
          catch { setError('已绑定此编剧参考。当前文字稿不是MV结构化大纲；请点击重新生成大纲，由编剧工作台适配本次歌曲与范围。'); }
        }} /></details>}
        {draft.structure && analysis ? <><p>可以修改主线、人物、场景和每个段落；段落、人物和场景不能在这里增删，段数不对请重新生成大纲。</p>
          <MvOutlineEditor value={draft.structure} analysis={analysis} keyframes={view.spend.keyframes} rate={keyframeRate(view.estimate)} notes={edit.notes} redo={prep.confirmed ? redo : null} disabled={busy}
            onChange={(next, change) => { setDraft({ ...draft, structure: next }); if (change) setEdit({ notes: change.notes, pinned: change.pinned }); }} /></>
        : <><p>可以修改主题、推进段落、人物和场景；人物可留空，至少保留一个场景。</p>
        <Field label="主题"><Textarea rows={2} value={draft.theme} onChange={event => { setReview(undefined); setDraft({ ...draft, theme: event.target.value }); }} /></Field>
        <Field label="推进段落" hint="每行一段"><Textarea rows={4} value={draft.sections.join("\n")} onChange={event => { setReview(undefined); setDraft({ ...draft, sections: event.target.value.split("\n") }); }} /></Field>
        <Field label="人物（可空）" hint="每行一位"><Textarea rows={2} value={draft.characters.join("\n")} onChange={event => { setReview(undefined); setDraft({ ...draft, characters: event.target.value.split("\n") }); }} /></Field>
        <Field label="场景" hint="每行一个，至少一个"><Textarea rows={2} value={draft.scenes.join("\n")} onChange={event => { setReview(undefined); setDraft({ ...draft, scenes: event.target.value.split("\n") }); }} /></Field></>}
        {prep.preflight_policy && (analysis ? <MvPreflightForm stage="outline" items={preflightItems(analysis.groups)} disabled={busy} onChange={setReview} checksKey={analysis.normalized ? mvOutlineTextDigest(JSON.stringify(analysis.normalized)) : ""}
          {...(prep.confirmed ? { initialRows: carriedEvidence(prep.outline?.structure, prep.outline_review, analysis.groups) } : {})} />
          : <MvPreflightForm key={JSON.stringify(draft)} stage="outline" items={lines(draft.sections.join("\n")).map((s, i) => ({ id: `section_${i + 1}`, label: `段落${i + 1}：${s}` }))} disabled={busy} onChange={setReview} />)}
        <CardFooter className="ap-card-actions"><Button variant="primary" disabled={busy || (analysis ? Boolean(block) : Boolean(prep.preflight_policy && !review) || !draft.theme.trim() || !lines(draft.sections.join("\n")).length || !lines(draft.scenes.join("\n")).length)} onClick={() => void submit("outline")}>确认大纲剧本</Button>{!prep.confirmed && <Button disabled={busy} onClick={() => void submit("regenerate_outline")}>重新生成大纲</Button>}<HumanOnly /></CardFooter>
        {block && <p className="ds-hint ap-outline-block" role="status">现在不能确认：{block}</p>}</>}
    {Boolean(prep.outline_versions?.length) && <details><summary>已确认的大纲版本</summary><ol>{prep.outline_versions!.map(version => <li key={version.outline_version_id}>{version.confirmed_at}：{version.outline.theme}</li>)}</ol></details>}
    {error && <Alert tone="danger">{error}</Alert>}
  </Card>;
}
