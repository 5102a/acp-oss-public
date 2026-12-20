import React from "react";
import { cx } from "./cx.ts";

type DivProps = Omit<React.HTMLAttributes<HTMLDivElement>, "style">;
export interface TimelineProps extends DivProps { label: string; minUnits?: number }
/** Scrolling and geometry only: seconds, frames, clips, lyrics and editing belong to the feature. */
export function Timeline({ label, minUnits = 0, className, children, ...rest }: TimelineProps): JSX.Element {
  return <div {...rest} className={cx("ds-timeline", className)} role="group" aria-label={label} tabIndex={0}>
    <div className="ds-timeline-content" style={{ "--ds-timeline-units": Number.isFinite(minUnits) ? Math.max(0, minUnits) : 0 } as React.CSSProperties}>{children}</div>
  </div>;
}
export function TimelineTrack({ as: Element = "div", className, ...rest }: Omit<React.HTMLAttributes<HTMLElement>, "style"> & { as?: "div" | "ol" }): JSX.Element {
  return <Element {...rest} className={cx("ds-timeline-track", className)} />;
}
export interface TimelineRangeProps extends Omit<React.HTMLAttributes<HTMLElement>, "style"> {
  as?: "span" | "li";
  left: number;
  width: number;
  separated?: boolean;
}
export function timelineRange(left: number, width: number): { left: string; width: string } {
  const start = Number.isFinite(left) ? Math.max(0, Math.min(100, left)) : 0;
  const size = Number.isFinite(width) ? Math.max(0, Math.min(100 - start, width)) : 0;
  return { left: start + "%", width: size + "%" };
}
export function TimelineRange({ as: Element = "span", left, width, separated, className, ...rest }: TimelineRangeProps): JSX.Element {
  const range = timelineRange(left, width);
  if (separated) range.width = "max(0px, calc(" + range.width + " - var(--c-s-4)))";
  return <Element {...rest} className={cx("ds-timeline-range", className)} style={range} />;
}
export interface TimelineTick { id: string | number; left: number; label: React.ReactNode }
export function TimelineRuler({ ticks, className }: { ticks: readonly TimelineTick[]; className?: string }): JSX.Element {
  return <div className={cx("ds-timeline-track", "ds-timeline-ruler", className)} aria-hidden="true">{ticks.map(tick => <span key={tick.id} className="ds-timeline-tick" style={{ left: timelineRange(tick.left, 0).left }}>{tick.label}</span>)}</div>;
}
