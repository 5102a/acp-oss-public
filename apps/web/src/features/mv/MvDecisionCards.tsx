import { mvEditingTracks } from "../timeline/timeline-adapters.ts";
import { VideoEditAction } from "../timeline/VideoEditAction.tsx";
import { Card, ActionBar, Button, Checkbox, Pagination, usePagedItems } from "../../design-system/index.ts";

import { ImagePreview, MaterialPreview } from "../../ImagePreview.tsx";
import { MediaInfoBadge } from "../../MediaInfoBadge.tsx";

import { VideoPlayer } from "../../design-system/MediaPlayer.tsx";
import { useEffect, useState } from "react";
import { UiIcon } from "../../UiIcon.tsx";
import { materialDownloadUrl, materialPosterUrl } from "../../api.ts";
import type { MvClient } from "./mv-client.ts";
import { MvRejectForm, type MvRejectShotOption } from "./MvRejectForm.tsx";
import {
  DRAFTS_NOTE, ESTIMATE_MARK, aspectLabel, clipRows, clipSelectionLabel, clipSelectionProblem, confirmVersionId, draftRows, estimateRows, estimateSummary, failureText,
  formatCoins, formatSeconds, lipSyncNotes, lipSyncStatus, lipSyncText, mvConfirmBlocker, relativeTime, safeHttpUrl, sampleDecisionGate, shotDescription, shotRows,
  storyboardConfirmGate, toggle, PERFORMANCE_LABELS,
  type MVAspectRatio, type MvAspectView, type MvClipSetView, type MvProposalRef, type MvSampleView, type MvStoryboardView, type RejectFormState,
} from "./mv-model.ts";

type Tone = "ok" | "warn" | "danger";
interface Outcome { tone: Tone; text: string }

/** One user action at a time: shows the result (or the Chinese error) under the buttons and tells the panel to reload on success. */
export function useAction(onDone: () => void) {
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const run = async (failed: string, success: string, action: () => Promise<unknown>): Promise<boolean> => {
    if (busy) return false;
    setBusy(true); setOutcome(null);
    try { await action(); setOutcome({ tone: "ok", text: success }); onDone(); return true; }
    catch (error) { setOutcome({ tone: "danger", text: failureText(failed, error) }); return false; }
    finally { setBusy(false); }
  };
  return { busy, outcome, run, clear: () => setOutcome(null) };
}
export const OutcomeLine = ({ outcome }: { outcome: Outcome | null }): JSX.Element | null => outcome ? <p className={`mv-alert is-${outcome.tone}`} role={outcome.tone === "danger" ? "alert" : "status"}>{outcome.text}</p> : null;

const MvVideo = ({ materialId, label, storyboard }: { materialId: string; label: string; storyboard?: MvStoryboardView | null }): JSX.Element => <>
  <VideoPlayer key={materialId} className="mv-video"  preload="metadata" aria-label={label} src={materialDownloadUrl(materialId)} />
  <MediaInfoBadge materialId={materialId} kind="video" />
  <VideoEditAction key={materialId} materialId={materialId} label={label} tracks={mvEditingTracks(materialId, storyboard)} />
</>;

/** Shot id -> one line (kind and description) shown beside the checkboxes. */
function shotOptions(storyboard: MvStoryboardView | null, fallbackIds: readonly string[]): MvRejectShotOption[] {
  if (storyboard) return storyboard.shots.map(shot => ({ id: shot.id, hint: `${PERFORMANCE_LABELS[shot.performance]} · ${shotDescription(shot)}` }));
  return fallbackIds.map(id => ({ id, hint: "" }));
}

// ---- 确认分镜 -----------------------------------------------------------------------------------------------------------------------------------
export function StoryboardCard({ songId, aspect, storyboard, client, onDone }: {
  songId: string; aspect: MVAspectRatio; storyboard: MvStoryboardView | null; client: MvClient; onDone: () => void;
}): JSX.Element {
  const action = useAction(onDone);
  const [ack, setAck] = useState(false);
  const [cover, setCover] = useState<string | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const singerId = storyboard?.singer?.subject_id ?? null;
  useEffect(() => {
    let alive = true;
    setCover(null);
    if (singerId) void client.singerCover(singerId).then(id => { if (alive) setCover(id); });
    return () => { alive = false; };
  }, [client, singerId]);
  useEffect(() => { setAck(false); setPreview(null); }, [storyboard?.storyboard_id, storyboard?.estimate_digest]);
  const rows = storyboard ? shotRows(storyboard.shots) : [];
  const paged = usePagedItems(rows, storyboard?.storyboard_id ?? '');
  if (!storyboard) return <Card as="section" variant="block" className="ds-stack mv-card" aria-label="确认分镜"><p className="mv-hint">还没有分镜方案：等 Agent 提交分镜和费用估算。</p></Card>;
  const gate = storyboardConfirmGate(storyboard), lip = storyboard.lip_sync, status = lipSyncStatus(lip);
  const estimate = estimateSummary(storyboard.estimate), estimateLines = estimateRows(storyboard.estimate);
  const frames = rows.filter(row => row.keyframe), sceneOnly = !storyboard.singer && storyboard.shots.every(shot => shot.performance === "act" && !shot.lip_sync);
  const notes = sceneOnly ? lip.warnings : lipSyncNotes(lip);
  const disabled = action.busy || !gate.allowed || (gate.needsAck && !ack);
  const reason = gate.reason ?? (gate.needsAck && !ack ? "先勾选上面的提示：费用暂时无法估算" : null);
  return <Card as="section" variant="block" className="ds-stack mv-card" aria-label="确认分镜">
    <header className="ds-inline is-between mv-card-head">
      <h5>确认分镜和费用 · {aspectLabel(aspect)}</h5>
      <span className="mv-meta">{storyboard.scope === "full" ? "整曲" : "节选"} · {formatSeconds(storyboard.duration_seconds)} · {storyboard.shots.length} 个镜头 · 样片 {storyboard.sample.width}x{storyboard.sample.height}，成片 {storyboard.final.width}x{storyboard.final.height}</span>
    </header>

    {!sceneOnly && <div className="mv-singer" aria-label="匹配的歌手">
      <span className={`mv-disc ${cover ? "" : "is-empty"}`}>{cover ? <img src={materialPosterUrl(cover)} alt="" loading="lazy" decoding="async" onError={event => { event.currentTarget.style.display = "none"; }} /> : <UiIcon name="user" size={18} />}</span>
      <div>
        <strong>{storyboard.singer ? storyboard.singer.name : "没有匹配歌手"}</strong>
        <small className="mv-hint">{storyboard.singer ? `人物规范卡 第 ${storyboard.singer.card_version} 版：所有唱歌镜头都用这位歌手` : "这份分镜没有指定歌手"}</small>
      </div>
    </div>}

    <div className={`mv-lip is-${status}`}>
      <strong>{sceneOnly ? "不出歌手 · 全部镜头不对口型" : lipSyncText(lip)}</strong>
      {notes.map(note => <p key={note} className="mv-warn-line"><UiIcon name="circleAlert" size={13} />{note}</p>)}
    </div>

    <div className="mv-table-wrap">
      <table className={`mv-table${sceneOnly ? " is-scene-only" : ""}`} aria-label="分镜列表">
        <thead><tr><th>镜头</th>{frames.length > 0 && <th>首帧</th>}{!sceneOnly && <><th>类型</th><th>口型</th></>}<th>内容</th><th>时长</th></tr></thead>
        <tbody>{paged.items.map(row => <tr key={row.id} className={row.lipSync ? "is-lip" : ""}>
          <td className="mv-mono">{row.id}</td>{frames.length > 0 && <td>{row.keyframe ? <Button variant="quiet" size="sm" className="mv-keyframe" aria-label={`预览 ${row.id} 首帧`} onClick={() => setPreview(row.id)}><img loading="lazy" decoding="async" src={materialPosterUrl(row.keyframe.material_id)} alt={`${row.id} 首帧`} /></Button> : "—"}</td>}{!sceneOnly && <><td>{row.performance} · {row.picture}</td><td>{row.lipSync ? "对口型" : "—"}</td></>}<td className="mv-desc">{row.description}</td><td>{row.duration}</td>
        </tr>)}</tbody>
      </table>
    </div>
    <Pagination {...paged} label="分镜分页" />
    {preview && <ImagePreview items={frames.map(row => ({ url: materialDownloadUrl(row.keyframe!.material_id), kind: "image", caption: `${row.id} · ${row.description}` }))} index={frames.findIndex(row => row.id === preview)} onClose={() => setPreview(null)} />}

    <div className="mv-estimate" aria-label="费用估算">
      <div className="ds-inline mv-estimate-head"><h6>预计花费</h6><span className="mv-tag is-estimate">{ESTIMATE_MARK}</span></div>
      <div className="mv-table-wrap">
        <table className="mv-table" aria-label="每个镜头的费用估算">
          <thead><tr><th>镜头</th><th>版本上限</th><th>每次</th><th>样片最多</th><th>成片</th></tr></thead>
          <tbody>{estimateLines.filter(row => paged.items.some(shot => shot.id === row.shotId)).map(row => <tr key={row.shotId}><td className="mv-mono">{row.shotId}</td><td>{row.versionsCap} 个</td><td>{row.perAttempt}</td><td>{row.sampleMax}</td><td>{row.final}</td></tr>)}</tbody>
        </table>
      </div>
      <Pagination {...paged} label="分镜费用分页" />
      <dl className="mv-kv">
        {estimate.stages.map(stage => <div key={stage.label}><dt>{stage.label}</dt><dd>{stage.text}</dd></div>)}
        <div className="is-total"><dt>合计（{ESTIMATE_MARK}）</dt><dd>预计 {estimate.totalExpected}，最多 {estimate.totalMax}</dd></div>
      </dl>
      <p className="mv-hint">{estimate.basis}。确认后将按此方案生成样片，到下一处需要你确认时停止。</p>
    </div>

    {gate.needsAck && gate.allowed && <Checkbox className="mv-ack" label={gate.ackText} checked={ack} disabled={action.busy} onCheckedChange={setAck} />}
    <ActionBar className="mv-actions">
      {reason && <span className="mv-hint is-warn">{reason}</span>}
      <Button variant="primary" disabled={disabled} onClick={() => void action.run("确认分镜没有记录成功", "已确认分镜和费用估算，接下来处理样片", () => client.confirmStoryboard(songId, aspect, storyboard))}>
        <UiIcon name="check" size={14} />{action.busy ? "正在提交…" : "确认分镜"}
      </Button>
    </ActionBar>
    <OutcomeLine outcome={action.outcome} />
  </Card>;
}

// ---- 确认样片 -----------------------------------------------------------------------------------------------------------------------------------
export function SampleCard({ songId, aspect, sample, storyboard, client, onDone, processing, rejectOnly = false }: {
  songId: string; aspect: MVAspectRatio; sample: MvSampleView | null; storyboard: MvStoryboardView | null; client: MvClient; onDone: () => void; processing?: boolean; rejectOnly?: boolean;
}): JSX.Element {
  const action = useAction(onDone);
  const [rejecting, setRejecting] = useState(false);
  useEffect(() => { setRejecting(false); }, [sample?.sample_id]);
  const paged = usePagedItems(sample?.shots ?? [], sample?.sample_id ?? '');
  if (!sample) return <Card as="section" variant="block" className="ds-stack mv-card" aria-label="确认样片"><p className="mv-hint">样片还未登记。</p></Card>;
  const gate = processing ? { ...sampleDecisionGate(sample, rejectOnly), allowed: false, reason: '字幕正在重新合成，请稍候观看新样片后再确认' } : sampleDecisionGate(sample, rejectOnly), options = shotOptions(storyboard, sample.shots.map(shot => shot.shot_id)), knownShots = options.map(option => option.id);
  const hints = new Map(options.map(option => [option.id, option.hint]));
  const final = sample.final_estimate;
  return <Card as="section" variant="block" className="ds-stack mv-card" aria-label="确认样片">
    <header className="ds-inline is-between mv-card-head">
      <h5>{rejectOnly ? "上版样片返修" : "观看样片"} · {aspectLabel(aspect)}</h5>
      <span className="mv-meta">第 {sample.assembly} 次合成 · {formatSeconds(sample.duration_seconds)} · {sample.shots.length} 个镜头</span>
    </header>
    <MvVideo storyboard={storyboard} materialId={sample.mv_material_id} label="待确认的样片 MV" />
    {sample.qc_notes.length > 0 && <ul className="mv-notes" aria-label="技术检查">{sample.qc_notes.map(note => <li key={note}>{note}</li>)}</ul>}
    <ul className="mv-shot-list" aria-label="样片镜头">{paged.items.map(shot => <li key={shot.shot_id}>
      <span className="mv-mono">{shot.shot_id}</span><span>{hints.get(shot.shot_id) || "—"}</span><small>第 {shot.version} 个版本 · 第 {shot.attempt} 次尝试</small>
    </li>)}</ul>
    <Pagination {...paged} label="MV 样片镜头分页" />
    {!rejectOnly && <div className="mv-estimate" aria-label="成片估算">
      <div className="ds-inline mv-estimate-head"><h6>确认样片后的成片花费</h6><span className="mv-tag is-estimate">{ESTIMATE_MARK}</span></div>
      <p className="mv-text">选中的 {final.shots} 个镜头的样片直接定为成片，不再重新生成：预计 {formatCoins(final.expected_coins)}，最多 {formatCoins(final.max_coins)}（不额外付费）。</p>
      {final.note && <p className="mv-hint">{final.note}</p>}
    </div>}
    {gate.reason && <p className="mv-hint is-warn">{gate.reason}</p>}
    {!rejecting && <ActionBar className="mv-actions">
      <Button disabled={action.busy || !gate.allowed} onClick={() => { action.clear(); setRejecting(true); }}><UiIcon name="x" size={14} />不认可</Button>
      {!rejectOnly && <Button variant="primary" disabled={action.busy || !gate.allowed}
        onClick={() => void action.run("确认样片没有记录成功", "已确认样片，将沿用样片合成成片", () => client.decideSample(songId, aspect, sample, "approve"))}>
        <UiIcon name="check" size={14} />{action.busy ? "正在提交…" : "确认样片"}
      </Button>}
    </ActionBar>}
    {rejecting && gate.allowed && <MvRejectForm idPrefix={`mv-sample-${sample.sample_id}`} shots={options} busy={action.busy} submitLabel="提交不认可"
      onCancel={() => setRejecting(false)}
      onSubmit={(form: RejectFormState) => void action.run("不认可样片没有记录成功", "已记录不认可：Agent 会按你点名的镜头返修样片", () => client.decideSample(songId, aspect, sample, "reject", form, knownShots)).then(done => { if (done) setRejecting(false); })} />}
    <OutcomeLine outcome={action.outcome} />
  </Card>;
}

// ---- 确认 MV ------------------------------------------------------------------------------------------------------------------------------------
export function MvConfirmCard({ songId, versionId, aspect, storyboard, sample, proposal, client, onDone, processing }: {
  songId: string; versionId: string | null; aspect: MVAspectRatio; storyboard: MvStoryboardView | null; sample: MvSampleView | null;
  proposal: MvProposalRef | null; client: MvClient; onDone: () => void; processing?: boolean;
}): JSX.Element {
  const action = useAction(onDone);
  const [rejecting, setRejecting] = useState(false);
  useEffect(() => { setRejecting(false); }, [proposal?.mv_sha256]);
  const blocker = processing ? '所选字幕尚未合成完成，请完成字幕处理后再确认新成片' : mvConfirmBlocker(proposal, aspect, versionId), version = confirmVersionId(proposal, versionId);
  const options = shotOptions(storyboard, sample?.shots.map(shot => shot.shot_id) ?? []), knownShots = options.map(option => option.id);
  const canDecide = !blocker && proposal !== null && version !== null;
  // An MV made before the storyboard flow has no shot list: it can be confirmed here, but the page cannot name shots to reject.
  const canReject = canDecide && knownShots.length > 0;
  const decide = (decision: "approve" | "reject", form?: RejectFormState) => {
    if (!proposal || !version) return Promise.resolve(false);
    return action.run(decision === "approve" ? "确认 MV 没有记录成功" : "不认可 MV 没有记录成功",
      decision === "approve" ? "已确认这版 MV，接下来剪辑短视频" : "已记录不认可：Agent 会按你点名的镜头返修并重新组装",
      () => client.decideMv(songId, version, proposal, decision, form, knownShots));
  };
  return <Card as="section" variant="block" className="ds-stack mv-card" aria-label="确认 MV">
    <header className="ds-inline is-between mv-card-head"><h5>观看成片 · {aspectLabel(aspect)}</h5>{proposal && <span className="mv-meta">技术检查：{proposal.qc_verdict ?? "未给出"}</span>}</header>
    {proposal && <MvVideo storyboard={storyboard} materialId={proposal.mv_material_id} label="待确认的 MV" />}
    {proposal && proposal.best_of && <p className="mv-alert is-warn">这版 MV 有镜头没有全部通过检查，已取各镜头里最好的一版。</p>}
    {proposal && proposal.qc_notes.length > 0 && <ul className="mv-notes" aria-label="技术检查说明">{proposal.qc_notes.map(note => <li key={note}>{note}</li>)}</ul>}
    {proposal && proposal.review_notes.length > 0 && <ul className="mv-notes" aria-label="模型审查说明">{proposal.review_notes.map(note => <li key={note}>{note}</li>)}</ul>}
    {blocker && <p className="mv-alert is-warn" role="status">{blocker}</p>}
    {canDecide && !canReject && <p className="mv-hint is-warn" role="status">这个 MV 是旧流程做的，没有分镜记录，页面不能点名镜头；要返修请直接告诉 Agent。</p>}
    {!rejecting && <ActionBar className="mv-actions">
      <Button disabled={action.busy || !canReject} onClick={() => { action.clear(); setRejecting(true); }}><UiIcon name="x" size={14} />不认可</Button>
      <Button variant="primary" disabled={action.busy || !canDecide} onClick={() => void decide("approve")}><UiIcon name="check" size={14} />{action.busy ? "正在提交…" : "确认 MV"}</Button>
    </ActionBar>}
    {rejecting && canReject && <MvRejectForm idPrefix={`mv-final-${aspect === "9:16" ? "9x16" : "16x9"}`} shots={options} busy={action.busy} submitLabel="提交不认可"
      onCancel={() => setRejecting(false)} onSubmit={form => void decide("reject", form).then(done => { if (done) setRejecting(false); })} />}
    <OutcomeLine outcome={action.outcome} />
  </Card>;
}

// ---- 勾选短视频 ---------------------------------------------------------------------------------------------------------------------------------
export function ClipsCard({ songId, aspect, clipSet, client, onDone }: {
  songId: string; aspect: MVAspectRatio; clipSet: MvClipSetView | null; client: MvClient; onDone: () => void;
}): JSX.Element {
  const action = useAction(onDone);
  const [selected, setSelected] = useState<string[]>([]);
  useEffect(() => { setSelected([]); }, [clipSet?.clip_set_id]);
  if (!clipSet) return <Card as="section" variant="block" className="ds-stack mv-card" aria-label="勾选短视频"><p className="mv-hint">短视频尚未剪出。</p></Card>;
  const rows = clipRows(clipSet), problem = clipSelectionProblem(selected, clipSet);
  return <Card as="section" variant="block" className="ds-stack mv-card" aria-label="勾选短视频">
    <header className="ds-inline is-between mv-card-head"><h5>勾选要发布的短视频 · {aspectLabel(aspect)}</h5><span className="mv-meta">共 {rows.length} 条（15–60 秒，带字幕），可以都不选</span></header>
    <ul className="mv-clips">{rows.map(row => <li key={row.id} className={selected.includes(row.id) ? "is-on" : ""}>
      <VideoPlayer className="mv-video is-clip" preload="none" aria-label={`短视频预览 ${row.label}`} src={materialDownloadUrl(row.materialId)}
        {...(row.coverMaterialId ? { poster: materialPosterUrl(row.coverMaterialId) } : {})} />
      <MediaInfoBadge materialId={row.materialId} kind="video" />
      <Checkbox className="mv-check" label={<><strong>{row.label}</strong><small>{row.range} · {row.duration}</small></>} checked={selected.includes(row.id)} disabled={action.busy || Boolean(clipSet.selection)} onCheckedChange={() => setSelected(current => toggle(current, row.id))} />
      {row.lines.length > 0 && <p className="mv-hint mv-clip-lines">{row.lines.join(" / ")}</p>}
    </li>)}</ul>
    {problem && <p className="mv-hint is-warn">{problem}</p>}
    <ActionBar className="mv-actions">
      <Button variant="primary" disabled={action.busy || problem !== null}
        onClick={() => void action.run("勾选短视频没有记录成功", selected.length ? "已记录你勾选的短视频，接下来保存平台草稿" : "已记录你的选择，接下来保存完整 MV 草稿", () => client.selectClips(songId, aspect, clipSet, selected))}>
        <UiIcon name="check" size={14} />{action.busy ? "正在提交…" : clipSelectionLabel(selected.length)}
      </Button>
    </ActionBar>
    <OutcomeLine outcome={action.outcome} />
  </Card>;
}

// ---- 平台草稿（只读）-----------------------------------------------------------------------------------------------------------------------------
export function DraftsCard({ aspect, clipSet, now }: { aspect: MvAspectView; clipSet: MvClipSetView | null; now: number }): JSX.Element {
  const labels = Object.fromEntries((clipSet?.clips ?? []).map(item => [item.clip_id, item.label])), rows = draftRows(aspect.drafts, labels);
  const paged = usePagedItems(rows, aspect.aspect);
  const note = aspect.drafts_note ?? (rows.length > 0 && rows.every(row => row.saved) ? DRAFTS_NOTE : null);
  return <Card as="section" variant="block" className="ds-stack mv-card is-readonly" aria-label="平台草稿">
    <header className="ds-inline is-between mv-card-head"><h5>平台发布记录 · {aspectLabel(aspect.aspect)}</h5><span className="mv-meta">只读：依据平台回执更新</span></header>
    {rows.length === 0 && <p className="mv-hint">尚未保存平台草稿。</p>}
    {rows.length > 0 && <ul className="mv-drafts">{paged.items.map(row => <li key={row.key} className={`is-${row.state}`}>
      <div className="mv-draft-main"><strong>{row.platform} · {row.itemLabel}</strong><span className={`mv-state is-${row.saved ? "done" : row.state === "skipped" ? "pending" : "blocked"}`}>{row.stateLabel}</span><small>{relativeTime(row.savedAt, now)}</small></div>
      {row.draftId && <small className="mv-hint">草稿编号 <span className="mv-mono">{row.draftId}</span></small>}
      <span className="mv-draft-links">
        {row.draftUrl && safeHttpUrl(row.draftUrl) && <a href={row.draftUrl} target="_blank" rel="noreferrer noopener">{row.state === "published" ? "打开平台" : "打开草稿"}</a>}
        {row.screenshotMaterialId && <MaterialPreview id={row.screenshotMaterialId} label="查看截图" />}
      </span>
      {row.reason && !row.saved && <p className="mv-warn-line"><UiIcon name="circleAlert" size={13} />{row.reason}</p>}
    </li>)}</ul>}
    <Pagination {...paged} label="MV 平台草稿分页" />
    {note && <p className="mv-alert is-ok" role="status">{note}</p>}
  </Card>;
}
