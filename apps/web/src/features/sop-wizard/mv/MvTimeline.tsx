import React from "react";
import type { MvShotWarning, MvStoryboardView } from "@acp/contract/video";
import { Switch, WarnGlyph, Timeline, TimelineTrack, TimelineRange, TimelineRuler, cx } from "../../../design-system/index.ts";
import { materialPosterUrl } from "../../../api.ts";
import { formatClock } from "../../mv/mv-model.ts";
import { shotHasVocal, shotKind, shotSeconds } from "./mv-wizard-model.ts";
import { FRAMES_PER_SECOND, lipSummary, shotLyricText, timelineBands, timelineBlocks, timelineTicks, timelineWindow } from "./mv-timeline-model.ts";
import "./mv-wizard.css";

export interface MvTimelineProps {
  storyboard: MvStoryboardView;
  /** shot_id -> lip-sync in effect (the saved edits and the unsaved draft already applied). */
  toggles: Record<string, boolean>;
  warnings: MvShotWarning[];
  /** The 对口型 switch of a shot; without it (or with readOnly) the switches are shown but cannot be changed. */
  onToggle?: (shotId: string, lipSync: boolean) => void;
  readOnly?: boolean;
  /** Hide the heading and the legend (the compact strip under the final film). */
  compact?: boolean;
}

const secondsText = (seconds: number): string => `${Number(seconds.toFixed(1))} 秒`;

/** The legend line shared with the shot table. */
export function MvTimelineLegend(): JSX.Element {
  return <ul className="mvw-legend" aria-label="图例">
    <li><span className="mvw-key is-lip" aria-hidden="true" />对口型：人物嘴型对上这一镜的歌词和人声</li>
    <li><span className="mvw-key" aria-hidden="true" />不对口型：画面和人声不联动，音乐照常播放</li>
    <li><span className="mvw-key is-warn" aria-hidden="true" />有提示：处理后才能确认分镜</li>
    <li><span className="mvw-key is-vocal" aria-hidden="true" />绿条有人声，斜纹是间奏</li>
  </ul>;
}

/**
 * The top of mockup 13: the whole song window on one time axis. Rows from the top: the lyric of every shot, the vocal / instrumental bands, the shot blocks (width = duration,
 * each with its kind and its own 对口型 switch, and a warning mark where the toggle in effect has a problem), the time axis in song time. The music always plays through; a shot
 * only decides whether the mouth follows the voice. Scrolls sideways inside its own box when the window is long.
 */
export function MvTimeline({ storyboard, toggles, warnings, onToggle, readOnly, compact }: MvTimelineProps): JSX.Element {
  const window = timelineWindow(storyboard);
  if (!window) return <section className="mvw-tl" aria-label="音乐时间轴"><p className="mvw-hint">分镜里还没有镜头，没有时间轴可以画。</p></section>;
  const blocks = timelineBlocks(storyboard.shots, window), bands = timelineBands(storyboard.vocal_segments, window), ticks = timelineTicks(window);
  const warned = new Map<string, MvShotWarning[]>();
  for (const warning of warnings) warned.set(warning.shot_id, [...(warned.get(warning.shot_id) ?? []), warning]);
  const lip = lipSummary(storyboard.shots, toggles, new Set(warned.keys())), seconds = window.total / FRAMES_PER_SECOND;
  const changeable = Boolean(onToggle) && !readOnly;
  return <section className="mvw-tl" aria-label="音乐时间轴">
    {!compact && <header className="mvw-tl-head">
      <h4 className="mvw-title">音乐时间轴</h4>
      <p className="mvw-hint">整段音乐始终连续播放 · {formatClock(window.start / FRAMES_PER_SECOND)}–{formatClock(window.end / FRAMES_PER_SECOND)} · {secondsText(seconds)} · 每个镜头单独决定是否对口型</p>
      <MvTimelineLegend />
    </header>}
    <Timeline label="音乐时间轴，窗口较长时可左右滚动" minUnits={Math.max(8, Math.round(seconds), ...blocks.filter(block => block.width > 0).map(block => 600 / block.width))}>
        <TimelineTrack className="mvw-tl-lyrics" aria-label="歌词">
          {storyboard.shots.map((shot, index) => {
            const block = blocks[index]!, text = shotLyricText(shot, shotHasVocal(shot, storyboard.vocal_segments));
            return text ? <TimelineRange key={shot.id} className={cx("mvw-tl-lyric", !shotHasVocal(shot, storyboard.vocal_segments) && "is-gap")} left={block.left} width={block.width} title={text}>
              <small>{formatClock(block.start / FRAMES_PER_SECOND)}</small>{text}
            </TimelineRange> : null;
          })}
        </TimelineTrack>
        <TimelineTrack className="mvw-tl-bands" role="img" aria-label={bands.length ? "人声与间奏分段" : "没有人声分段数据"}>
          {bands.map(band => <TimelineRange key={band.start} className={cx("mvw-band", band.kind === "gap" ? "is-gap" : "is-vocal")} left={band.left} width={band.width}>
            {band.kind === "gap" ? <em>间奏 · 无人声</em> : null}
          </TimelineRange>)}
          {!bands.length && <TimelineRange left={0} width={100} className="mvw-band is-unknown"><em>Runtime 没有给出人声分段，不检查间奏</em></TimelineRange>}
        </TimelineTrack>
        <TimelineTrack as="ol" className="mvw-tl-shots" aria-label="镜头">
          {storyboard.shots.map((shot, index) => {
            const block = blocks[index]!, kind = shotKind(shot), on = toggles[shot.id] ?? shot.lip_sync, problems = warned.get(shot.id) ?? [];
            return <TimelineRange separated as="li" key={shot.id} className={cx("mvw-block", on && "is-lip", problems.length > 0 && "is-warn", `is-${kind.key}`)} left={block.left} width={block.width}
              aria-label={`镜头 ${shot.id}，${kind.label}，${secondsText(shotSeconds(shot))}，对口型${on ? "开" : "关"}${problems.length ? "，有提示" : ""}`}>
              {shot.keyframe && <img className="mvw-block-img" loading="lazy" decoding="async" src={materialPosterUrl(shot.keyframe.material_id)} alt="" />}
              <span className="mvw-block-top"><b className="mvw-block-id">{shot.id}</b><small>{secondsText(shotSeconds(shot))}</small></span>
              <span className="mvw-block-bottom">
                <span className="mvw-block-kind">
                  <span className={cx("mvw-kind", `is-${kind.key}`)}>{kind.label}</span>
                  {problems.length > 0 && <span className="mvw-block-warn" title={problems.map(item => item.message).join("；")}><WarnGlyph /></span>}
                </span>
                {shot.has_person !== false && <Switch className="mvw-lip" label={<span className="ds-sr-only">对口型</span>} aria-label={`镜头 ${shot.id} 对口型`} title={`镜头 ${shot.id} 对口型：${on ? "开" : "关"}`} checked={on} disabled={!changeable} onCheckedChange={value => onToggle?.(shot.id, value)} />}
              </span>
            </TimelineRange>;
          })}
        </TimelineTrack>
        <TimelineRuler ticks={ticks.map(tick => ({ id: tick.frame, left: tick.left, label: tick.label }))} />
    </Timeline>
    {!compact && <p className="mvw-hint mvw-tl-note">对口型的镜头：画面里的人物嘴型要对上这一镜的歌词和人声，生成后会自动校时；关的镜头：画面和人声不联动，音乐照常播放。当前 {lip.on + lip.warned} / {lip.total} 个镜头开着对口型。</p>}
  </section>;
}
