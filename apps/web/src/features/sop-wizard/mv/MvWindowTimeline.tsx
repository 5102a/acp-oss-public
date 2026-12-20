import React from "react";
import type { MvStoryboardView } from "@acp/contract/video";
import { TimelineTrack, TimelineRange, cx } from "../../../design-system/index.ts";
import { frameTime, timelineWindow, windowSegments } from "./mv-timeline-model.ts";
import "./mv-wizard.css";

export function MvWindowTimeline({ storyboard }: { storyboard: Pick<MvStoryboardView, "window" | "shots" | "vocal_segments" | "lyric_cues"> }): JSX.Element | null {
  const window = timelineWindow(storyboard);
  if (!window) return null;
  const segments = windowSegments(storyboard), known = storyboard.vocal_segments !== undefined;
  const label = (kind: "vocal" | "gap" | "unknown") => !known || kind === "unknown" ? "人声数据未提供" : kind === "gap" ? "间奏 / 无人声" : "有人声";
  return <>
    <div role="group" aria-label="选段歌词与人声时间轴">
      <div className="mvw-window-row mvw-window-heading" aria-hidden="true">
        <span>声音、歌词与起止时间</span><div className="mvw-window-axis"><span>{frameTime(window.start)}</span><span>歌曲原始时间</span><span>{frameTime(window.end)}</span></div>
      </div>
      <ol className="mvw-window-segments" aria-label="选段分段与歌词">{segments.map(segment => <li key={segment.start} className="mvw-card mvw-window-row">
        <div className="mvw-window-caption"><strong>{label(segment.kind)}</strong><span>{segment.lyrics.join(" / ") || (segment.kind === "gap" ? "无歌词" : "没有已对齐歌词")}</span><small>开始 {frameTime(segment.start)} · 结束 {frameTime(segment.end)}</small></div>
        <TimelineTrack className="mvw-window-range" aria-hidden="true"><TimelineRange className={cx("mvw-window-bar", segment.kind === "gap" && "is-gap", segment.kind === "unknown" && "is-unknown")} left={segment.left} width={segment.width} /></TimelineTrack>
      </li>)}</ol>
    </div>
    {!storyboard.lyric_cues && <p className="mvw-hint">暂无经核验的逐句歌词时间，不能用镜头切点推算歌词时间。</p>}
    {!known && <p className="mvw-hint">暂无实测人声分段，未将未知区段标为间奏或静音。</p>}
    <p className="mvw-hint">时间均为歌曲原始时间，精确到视频帧；无人声可能仍有伴奏，不代表整段静音。</p>
  </>;
}
