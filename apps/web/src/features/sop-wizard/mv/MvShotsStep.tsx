import { CardGrid } from "../../../design-system/index.ts";
import { Card, Inline, Alert, Button, Checkbox, StatusChip, cx, usePagedItems, Pagination } from "../../../design-system/index.ts";

import React, { useState } from "react";

import { VideoPlayer } from "../../../design-system/MediaPlayer.tsx";
import { MediaInfoBadge } from "../../../MediaInfoBadge.tsx";
import { formatApiError, materialDownloadUrl, materialPosterUrl } from "../../../api.ts";
import { putMvStoryboardEdits } from "./mv-edits-client.ts";
import { UsageLine } from "../../workbench/UsageLine.tsx";
import { stageNotes, type MvSampleView } from "../../mv/mv-model.ts";
import { defaultMvClient } from "../../mv/mv-client.ts";
import { SampleCard } from "../../mv/MvDecisionCards.tsx";
import { MvTimeline } from "./MvTimeline.tsx";
import { AgentCommand, type MvStepProps } from "./MvStepShared.tsx";
import { offlineMode, MV_SHOT_RUN_LABELS, effectiveToggles, shotKind, shotProgress, shotProgressTally, shotSeconds, shotSpan, type MvShotRunState } from "./mv-wizard-model.ts";
import "./mv-wizard.css";

const TONES: Record<MvShotRunState, "done" | "run" | "neutral" | "decide"> = { done: "done", running: "run", made: "decide", queued: "neutral" };
const SITE_LABELS = { international: "国际站", cn: "国内站" } as const;

/**
 * Step 5 (镜头视频, mockup 14): one card per shot with where it is (已完成 / 进行中 / 已出待登记 / 排队), the successful versions used against the cap, the site it runs on, and the
 * lip-sync note (the page never claims a SyncNet pass the Runtime did not report). Finished shots show their own sample clip. The CI job rows of the step are drawn by the wizard frame
 * (mvStepJobs). The page submits regeneration requests; the Runtime owns execution, budgets and confirmation gates.
 */
export function MvShotsStep({ aspect, storyboard, songId, onChanged, readOnly, allowRework, client = defaultMvClient }: MvStepProps): JSX.Element {
  const [selected, setSelected] = useState<string[]>([]), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [priorSample, setPriorSample] = useState<MvSampleView | null>(null);
  const rows = shotProgress(aspect, storyboard), tally = shotProgressTally(rows);
  const paged = usePagedItems(rows, storyboard?.storyboard_id ?? "");
  const stage = aspect.stages.find(item => item.key === "sample_generation");
  if (!storyboard) return <div className="mvw-body"><p className="mvw-empty">还没有分镜，镜头视频要等你确认分镜后开始。</p></div>;
  const toggles = effectiveToggles(storyboard, null, {}), site = offlineMode(storyboard) ? "本地离线" : storyboard.site ? SITE_LABELS[storyboard.site] : "云端";
  const confirmed = Boolean(storyboard.confirmation), usage = offlineMode(storyboard) ? null : aspect.usage;
  const disabled = Boolean(readOnly || busy || !confirmed || storyboard.edits?.status === "pending");
  const capped = usage?.shots.some(shot => shot.used >= shot.cap) && !usage.in_flight && stage?.state === "blocked";
  const loadPriorSample = async () => {
    setBusy(true); setError("");
    try {
      const sample = await client.sample(songId, aspect.aspect);
      if (sample.song_id !== songId || sample.aspect !== aspect.aspect || sample.version_id !== storyboard.version_id) throw new Error("上版样片不属于当前歌曲、画幅或定稿版本，不能返修");
      setPriorSample(sample);
    } catch (failure) { setError(formatApiError(failure)); }
    finally { setBusy(false); }
  };
  const regenerate = async (ids: string[]) => {
    setBusy(true); setError("");
    try { await putMvStoryboardEdits(songId, aspect.aspect, { storyboard_id: storyboard.storyboard_id, plan_digest: storyboard.plan_digest, shots: ids.map(shot_id => ({ shot_id, regenerate_video: true })) }); setSelected([]); onChanged(); }
    catch (failure) { setError(formatApiError(failure)); onChanged(); }
    finally { setBusy(false); }
  };
  return <div className="mvw-body">
    <Card as="section" variant="block" className="ds-stack mvw-card" aria-label="镜头视频进度">
      <header className="ds-inline is-between mvw-card-head">
        <h4 className="mvw-title">已完成 {tally.done}/{tally.total} 镜</h4>
        <span className="mvw-hint">{site}{usage ? ` · 每镜最多 ${usage.shots[0]?.cap ?? storyboard.estimate.versions_cap} 个成功版本，失败不计次数` : ""}</span>
      </header>
      <div className="mvw-progress" role="progressbar" aria-label="镜头完成进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={tally.percent}><span style={{ width: `${tally.percent}%` }} /></div>
      <ul className="mvw-mix" aria-label="镜头状态统计">
        <li>已完成 {tally.done}</li><li>进行中 {tally.running}</li>{tally.made > 0 && <li>已出待登记 {tally.made}</li>}<li>排队 {tally.queued}</li>
      </ul>
      {usage && <UsageLine prefix="镜头版本" used={usage.used} cap={usage.cap} inFlight={usage.in_flight} coinsTotal={usage.coins_total}
        estimate={usage.estimate ? { coins: usage.estimate.expected_coins, basis: usage.estimate.note, label: "整支 MV" } : null} />}
      {stage && stageNotes(stage).map(note => <p key={note.text} className={cx("mvw-hint", note.tone === "warn" && "is-warn")} role="status">{note.text}</p>)}
      {!confirmed && <p className="mvw-hint is-warn">你还没有确认分镜，这一步还没开始。</p>}
      {stage && stage.state !== "done" && <AgentCommand command={aspect.resume_command} />}
    </Card>
    {(!readOnly || allowRework) && capped && <Card as="section" variant="block" className="ds-stack mvw-card" aria-label="上版样片返修">
      <p className="mvw-hint">历史成功版本已到上限。可观看上版样片后点名不认可；仅点名镜头重开 3 次，原费用、版本和其他镜头保留。新建制作不会清空次数。</p>
      {!priorSample ? <Button disabled={busy} onClick={() => void loadPriorSample()}>{busy ? "正在读取…" : "查看上版样片并返修"}</Button>
        : <SampleCard songId={songId} aspect={aspect.aspect} sample={priorSample} storyboard={null} client={client} rejectOnly processing={aspect.subtitle_style_pending}
          onDone={() => { setPriorSample(null); onChanged(); }} />}
      {error && <Alert tone="danger" title="上版样片读取失败">{error}</Alert>}
    </Card>}
    {storyboard.preparation && <Card as="section" variant="block" className="ds-stack mvw-card" aria-label="重新生成镜头视频">
      <p className="mvw-hint">选中的镜头将生成新视频版本，原视频和未选镜头保留。先回到分镜确认本轮费用，再并行生成；沿用每镜成功版本上限。</p>
      <Button disabled={disabled || !selected.length} onClick={() => void regenerate(selected)}>{busy ? "正在保存…" : `重新生成选中视频（${selected.length}）`}</Button>
      {error && <Alert tone="danger" title="视频重新生成未开始">{error}</Alert>}
    </Card>}
    <MvTimeline storyboard={storyboard} toggles={toggles} warnings={[]} readOnly compact />
    <CardGrid as="ul" className="mvw-shot-grid" aria-label="镜头">{paged.items.map(row => {
      const shot = storyboard.shots.find(item => item.id === row.id)!, kind = shotKind(shot);
      return <li key={row.id} className={cx("mvw-shot", `is-${row.state}`)}>
        <div className="mvw-shot-frame">
          {row.sample_material_id
            ? <><VideoPlayer key={row.sample_material_id} className="mv-video" preload="none" aria-label={`镜头 ${row.id} 样片`} src={materialDownloadUrl(row.sample_material_id)}
              {...(shot.keyframe ? { poster: materialPosterUrl(shot.keyframe.material_id) } : {})} /><MediaInfoBadge materialId={row.sample_material_id} kind="video" /></>
            : shot.keyframe ? <><img loading="lazy" decoding="async" src={materialPosterUrl(shot.keyframe.material_id)} alt={`镜头 ${row.id} 首帧`} /><MediaInfoBadge materialId={shot.keyframe.material_id} kind="image" /></>
            : <span className="mvw-hint">还没有画面</span>}
        </div>
        <div className="mvw-shot-head"><b className="mvw-mono">镜头 {row.id}</b><small>{Number(shotSeconds(shot).toFixed(1))} 秒 · {shotSpan(shot)}</small></div>
        <Inline className="mvw-row">
          <StatusChip tone={TONES[row.state]}>{MV_SHOT_RUN_LABELS[row.state]}</StatusChip>
          <span className={cx("mvw-kind", `is-${kind.key}`)}>{kind.label}</span>
          {toggles[row.id] && <StatusChip tone="neutral">对口型</StatusChip>}
        </Inline>
        <p className="mvw-hint">{row.cap ? `成功版本 ${row.used}/${row.cap}` : `成功版本 ${row.used}`}{row.in_flight > 0 ? ` · 在生成 ${row.in_flight}` : ""} · {site}{row.version ? ` · 采用第 ${row.version} 个版本` : ""}</p>
        <p className="mvw-hint">{row.syncnet}</p>
        {storyboard.preparation && <Inline className="mvw-decide-row" justify="between"><Checkbox label={`选择视频 ${row.id}`} checked={selected.includes(row.id)} disabled={disabled || !(row.sample_material_id || row.used) || row.in_flight > 0 || Boolean(row.cap && row.used >= row.cap)} onCheckedChange={checked => setSelected(ids => checked ? [...ids, row.id] : ids.filter(id => id !== row.id))} />
          <Button disabled={disabled || !(row.sample_material_id || row.used) || row.in_flight > 0 || Boolean(row.cap && row.used >= row.cap)} onClick={() => void regenerate([row.id])}>重新生成 {row.id} 视频</Button></Inline>}
      </li>;
    })}</CardGrid>
    <Pagination {...paged} label="镜头分页" total={rows.length} />
  </div>;
}
