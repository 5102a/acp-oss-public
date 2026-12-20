import { CardGrid } from "../../../design-system/index.ts";
import { DescriptionList, Alert, Card, StatusChip, cx } from "../../../design-system/index.ts";
import React, { useEffect, useState } from "react";
import { MV_SUPPORTED_TYPES, MV_TYPES, MV_TYPE_DEFAULTS, MV_TYPE_LABELS, type MvType } from "@acp/contract/video";
import type { SingerView } from "@acp/contract/assets";

import { sdk, materialPosterUrl } from "../../../api.ts";
import { MediaInfoBadge } from "../../../MediaInfoBadge.tsx";
import { UiIcon } from "../../../UiIcon.tsx";
import { MV_ASPECT_LABELS, formatSeconds } from "../../mv/mv-model.ts";
import { mvTypeOf, noSingerText, windowRange } from "./mv-wizard-model.ts";
import { AgentCommand, type MvStepProps } from "./MvStepShared.tsx";
import "./mv-wizard.css";
import { MvCastReview } from "./MvCastReview.tsx";
import { MvWindowTimeline } from "./MvWindowTimeline.tsx";

// ---- 1 选歌与类型 (read only: the page cannot start a run) ---------------------------------------------------------------------------------------------
export interface MvSongStepProps extends MvStepProps {
  /** Added: the song's title and its version label (「第 2 版」), when the page knows them. */
  songTitle?: string;
  versionLabel?: string;
}

/** The three type cards; the chosen one is marked, dance reads 即将支持 (the pipeline cannot make it yet). */
export function MvTypeCards({ chosen }: { chosen: MvType }): JSX.Element {
  return <CardGrid as="ul" className="mvw-types" aria-label="MV 类型">{MV_TYPES.map(type => {
    const supported = MV_SUPPORTED_TYPES.includes(type);
    return <li key={type}><Card as="div" variant="row" selected={type === chosen} className={cx("mvw-type", !supported && "is-soon")} aria-label={`${MV_TYPE_LABELS[type]}${type === chosen ? "，这一支用的类型" : ""}${supported ? "" : "，即将支持"}`}>
      <span className="mvw-type-head"><strong className="mvw-type-name">{MV_TYPE_LABELS[type]}</strong>{type === chosen && <StatusChip tone="done">已选</StatusChip>}{!supported && <StatusChip tone="neutral">即将支持</StatusChip>}</span>
      <span className="mvw-hint">{MV_TYPE_DEFAULTS[type]}</span>
    </Card></li>;
  })}</CardGrid>;
}

export function MvSongStep({ aspect, storyboard, songId, songTitle, versionLabel }: MvSongStepProps): JSX.Element {
  const type = mvTypeOf(aspect, storyboard);
  return <div className="mvw-body">
    <Card as="section" variant="block" className="ds-stack mvw-card" aria-label="已选的歌">
      <header className="ds-inline is-between mvw-card-head"><h4 className="mvw-title">已选的歌</h4><span className="mvw-hint">选歌和类型在新建制作时定下，这里只读</span></header>
      <DescriptionList className="mvw-kv" rows={[
        ['歌曲', <>{songTitle ? `《${songTitle}》` : <span className="mvw-mono">{songId}</span>}{versionLabel ? ` · ${versionLabel}` : aspect.version_id ? <> · 版本 <span className="mvw-mono">{aspect.version_id}</span></> : null}</>],
        ['MV 类型', MV_TYPE_LABELS[type]], ['画幅', MV_ASPECT_LABELS[aspect.aspect]],
        ['长度', storyboard ? (storyboard.scope === "full" ? `整曲 · ${formatSeconds(storyboard.duration_seconds)}` : `短视频版 · ${formatSeconds(storyboard.duration_seconds)}`) : "等选段后确定"],
        ...(storyboard ? [['执行站点', storyboard.site === "international" ? "国际站" : "国内站"]] as const : []),
      ]} />
      <p className="mvw-hint">MV 只基于音乐库里已定稿的歌曲版本制作；做 MV 时整段音乐始终连续播放，每个镜头单独决定是否对口型。</p>
    </Card>
    <Card as="section" variant="block" className="ds-stack mvw-card" aria-label="MV 类型">
      <header className="ds-inline is-between mvw-card-head"><h4 className="mvw-title">MV 类型</h4></header>
      <MvTypeCards chosen={type} />
      <p className="mvw-hint">类型只决定分镜的默认构成；每一镜是否对口型，在「分镜」一步逐镜设定。</p>
    </Card>
  </div>;
}

// ---- 2 选段 ---------------------------------------------------------------------------------------------------------------------------------------------
/** Read-only audio segments with full captions and aligned song-time ranges. */
export function MvWindowBand({ storyboard }: { storyboard: NonNullable<MvStepProps["storyboard"]> }): JSX.Element | null {
  return <MvWindowTimeline storyboard={storyboard} />;
}

export function MvWindowStep({ aspect, storyboard }: MvStepProps): JSX.Element {
  if (!storyboard) return <div className="mvw-body"><Card as="section" variant="block" className="ds-stack mvw-card" aria-label="选段"><h4 className="mvw-title">选段</h4>
    <p className="mvw-text">Agent 正在从歌里选约 30 秒的窗口（整曲则用整首）。选好后会连同分镜方案一起出现在这里。</p>
    <AgentCommand command={aspect.resume_command} /></Card></div>;
  const range = windowRange(storyboard);
  return <div className="mvw-body">
    <Card as="section" variant="block" className="ds-stack mvw-card" aria-label="选段">
      <header className="ds-inline is-between mvw-card-head"><h4 className="mvw-title">选段</h4><span className="mvw-hint">选段由 Agent 在整句歌词的空隙处切开，不会切断一句歌词</span></header>
      <DescriptionList className="mvw-kv" rows={[["范围", <>{storyboard.scope === "full" ? "整首歌" : "节选"}{range ? ` · 歌曲 ${range}` : ""} · {formatSeconds(storyboard.duration_seconds)}</>]]} />
      <MvWindowBand storyboard={storyboard} />
    </Card>
  </div>;
}

// ---- 3 人物与场景 ------------------------------------------------------------------------------------------------------------------------------------
export interface MvCastStepProps extends MvStepProps {
  /** Test seam: reads the singer (the page uses the assets SDK). */
  loadSinger?: (subjectId: string) => Promise<SingerView>;
}
type SingerRead = { status: "loading" } | { status: "ready"; singer: SingerView } | { status: "failed" };

export function MvCastStep(props: MvCastStepProps): JSX.Element {
  return <><MvCastInfo {...props} /><MvCastReview {...props} /></>;
}

function MvCastInfo({ aspect, storyboard, loadSinger }: MvCastStepProps): JSX.Element {
  const subject = storyboard?.singer?.subject_id ?? aspect.singer?.subject_id ?? null, name = storyboard?.singer?.name ?? aspect.singer?.name ?? null;
  const [read, setRead] = useState<SingerRead>({ status: "loading" });
  useEffect(() => {
    if (!subject) return;
    let alive = true;
    setRead({ status: "loading" });
    void (loadSinger ? loadSinger(subject) : sdk.assets.getSinger(subject)).then(singer => { if (alive) setRead({ status: "ready", singer }); }).catch(() => { if (alive) setRead({ status: "failed" }); });
    return () => { alive = false; };
  }, [subject, loadSinger]);
  if (!subject) return <div className="mvw-body"><Card as="section" variant="block" className="ds-stack mvw-card" aria-label="人物与场景">
    <h4 className="mvw-title">人物与场景</h4>
    <p className="mvw-text">{storyboard ? noSingerText(storyboard) : "Agent 正在按歌词准备人物与场景，准备好后会和分镜方案一起出现在这里。"}</p>
    <p className="mvw-hint">下方展示本次人物与场景，检查图片和描述后由你确认，再进入分镜。</p>
  </Card></div>;
  const singer = read.status === "ready" ? read.singer : null, confirmed = Boolean(singer?.image_confirmation);
  return <div className="mvw-body">
    <Card as="section" variant="block" className="ds-stack mvw-card mvw-singer" aria-label="匹配的歌手">
      <header className="ds-inline is-between mvw-card-head"><h4 className="mvw-title">固定歌手</h4>
        {singer && (confirmed ? <StatusChip tone="done">形象已确认</StatusChip> : <StatusChip tone="decide">形象还没确认</StatusChip>)}</header>
      <div className="mvw-singer-body">
        <span className="mvw-disc">{singer?.cover_material_id ? <img src={materialPosterUrl(singer.cover_material_id)} alt={`${name ?? "歌手"}的形象`} loading="lazy" decoding="async" /> : <UiIcon name="user" size={28} />}</span>
        <div className="mvw-singer-text">
          <strong>{name}</strong>
          <span className="mvw-hint">{storyboard?.singer ? `人物规范卡第 ${storyboard.singer.card_version} 版：所有唱歌镜头都用这位歌手` : "固定歌手"}</span>
          {singer?.appearance_brief && <span className="mvw-text">{singer.appearance_brief}</span>}
        </div>
      </div>
      {singer?.cover_material_id && <MediaInfoBadge materialId={singer.cover_material_id} kind="image" variant="compact" />}
      {read.status === "failed" && <p className="mvw-hint is-warn">读不到歌手资料，歌手形象是否已确认暂时看不到：到「资产库」的人物页看。</p>}
      {singer && !confirmed && <Alert tone="warn" title="歌手形象还没确认">形象要你本人在资产库的人物页确认，确认后 Agent 才能用这位歌手做分镜。<a className="mvw-link" href="/singers">去人物页确认</a></Alert>}
    </Card>
    <p className="mvw-hint">下方展示本次人物与场景，检查图片和描述后由你确认，再进入分镜。</p>
  </div>;
}
