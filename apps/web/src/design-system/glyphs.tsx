import React from "react";
import { cx } from "./cx.ts";

/** The five fixed state words (spec 4.8). Chips, tallies and grooves use exactly these. */
export type StateTone = "decide" | "run" | "stall" | "done" | "fail";
export const STATE_LABELS: Record<StateTone, string> = {
  decide: "等你",
  run: "进行中",
  stall: "可能停滞",
  done: "已完成",
  fail: "失败",
};

const svgProps = { viewBox: "0 0 12 12", "aria-hidden": true, focusable: false } as const;

/**
 * The state's shape: decide = solid dot, run = turning record, stall = record laid at a slant, done = tick, fail = cross.
 * Colour comes from the surrounding text colour, so the shape still tells the state apart without it.
 */
export function StateGlyph({ tone, className }: { tone: StateTone; className?: string }): JSX.Element {
  const cls = cx("ds-glyph", `is-${tone}`, className);
  switch (tone) {
    case "decide":
      return <svg className={cls} {...svgProps}><circle cx="6" cy="6" r="3.6" fill="currentColor" /></svg>;
    case "run":
      // HTML transforms can run on the compositor; rotating the SVG itself updates style every frame.
      return <span className={cls} aria-hidden="true"><svg {...svgProps}>
        <circle cx="6" cy="6" r="4.9" fill="none" stroke="currentColor" strokeWidth="1.2" />
        <circle cx="6" cy="6" r="1.5" fill="currentColor" />
        <path d="M6 2.3A3.7 3.7 0 0 1 9.7 6" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
      </svg></span>;
    case "stall":
      return <svg className={cls} {...svgProps}>
        <g transform="rotate(-24 6 6)">
          <ellipse cx="6" cy="6" rx="5" ry="3.2" fill="none" stroke="currentColor" strokeWidth="1.2" />
          <ellipse cx="6" cy="6" rx="1.5" ry="1" fill="currentColor" />
        </g>
      </svg>;
    case "done":
      return <svg className={cls} {...svgProps}><path d="M2 6.5l2.6 2.6L10 3.4" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" /></svg>;
    case "fail":
      return <svg className={cls} {...svgProps}><path d="M3 3l6 6M9 3l-6 6" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" /></svg>;
  }
}

/** Small "i" in a circle, for informational alerts and toasts. */
export function InfoGlyph({ className }: { className?: string }): JSX.Element {
  return <svg className={cx("ds-glyph", className)} viewBox="0 0 12 12" aria-hidden="true" focusable="false">
    <circle cx="6" cy="6" r="5" fill="none" stroke="currentColor" strokeWidth="1.2" />
    <path d="M6 5.4v3M6 3.5v.01" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
  </svg>;
}

/** Warning triangle for the warn tone. */
export function WarnGlyph({ className }: { className?: string }): JSX.Element {
  return <svg className={cx("ds-glyph", className)} viewBox="0 0 12 12" aria-hidden="true" focusable="false">
    <path d="M6 1.4L11 10.2H1z" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
    <path d="M6 4.8v2.4M6 8.6v.01" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
  </svg>;
}

/** Padlock for the "only you" note. */
export function LockGlyph({ className }: { className?: string }): JSX.Element {
  return <svg className={cx("ds-glyph", className)} viewBox="0 0 12 12" aria-hidden="true" focusable="false">
    <rect x="2.4" y="5.4" width="7.2" height="5" rx="1.2" fill="currentColor" />
    <path d="M4 5.4V4a2 2 0 0 1 4 0v1.4" fill="none" stroke="currentColor" strokeWidth="1.4" />
  </svg>;
}
