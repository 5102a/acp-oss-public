import React from "react";
import { cx } from "./cx.ts";
import { STATE_LABELS } from "./glyphs.tsx";

export type GrooveState = "done" | "run" | "stall" | "pending";
export interface GrooveStage { id?: string; label: string; state: GrooveState; description?: string }

const GROOVE_WORDS: Record<GrooveState, string> = { done: STATE_LABELS.done, run: STATE_LABELS.run, stall: STATE_LABELS.stall, pending: "未开始" };

/** Plain-language summary of the stages, used as the groove's accessible name. */
export function grooveSummary(stages: readonly GrooveStage[]): string {
  return stages.map((stage) => `${stage.label}${GROOVE_WORDS[stage.state]}`).join("，");
}

export interface GrooveProps extends Omit<React.HTMLAttributes<HTMLSpanElement>, "style" | "role" | "children"> {
  stages: readonly GrooveStage[];
}

/** Stage groove for every pipeline: done ivory, run teal with a glowing head, stall purple dashed, pending dotted. */
export function Groove({ stages, className, "aria-label": ariaLabel, ...rest }: GrooveProps): JSX.Element {
  return (
    <span {...rest} role="list" aria-label={ariaLabel ?? grooveSummary(stages)} className={cx("ds-groove", className)}>
      {stages.map((stage, index) => <span key={stage.id ?? index} role="listitem" className={`is-${stage.state}`} data-stage={stage.id} title={stage.description ?? `${stage.label}：${GROOVE_WORDS[stage.state]}`} aria-label={stage.description ?? `${stage.label}：${GROOVE_WORDS[stage.state]}`} />)}
    </span>
  );
}

export type MediaFrameVariant = "record" | "film" | "print";

export interface MediaFrameProps extends Omit<React.HTMLAttributes<HTMLDivElement>, "style"> {
  /** record = cover with a record behind (songs), film = sprocket frame (video, MV), print = photo-paper frame (images). */
  variant: MediaFrameVariant;
  /** Aspect of the picture; defaults to square (record, print) or 16:9 (film). */
  ratio?: "square" | "wide" | "tall";
  /** For `record`: the disc peeks above the cover (default, needs room above) or beside it. */
  peek?: "top" | "side";
  /** For `print`: a line of kai text in the white border. */
  caption?: string;
  /** The picture: an <img> or <video>. Empty shows a placeholder fill. */
  children?: React.ReactNode;
}

/** Thumbnail frame for works. One look per media kind, everywhere. */
export function MediaFrame({ variant, ratio, peek = "top", caption, className, children, ...rest }: MediaFrameProps): JSX.Element {
  return (
    <div {...rest} className={cx("ds-frame", `is-${variant}`, ratio && `is-ratio-${ratio}`, variant === "record" && peek === "side" && "is-peek-side", className)}>
      {variant === "record" && <span className="ds-frame-disc" aria-hidden="true" />}
      <div className="ds-frame-art">{children}</div>
      {variant === "print" && caption && <span className="ds-frame-caption">{caption}</span>}
    </div>
  );
}

export interface TurntableProps extends Omit<React.HTMLAttributes<HTMLDivElement>, "style"> {
  /** Turns the record and lowers the tonearm. */
  playing?: boolean;
  /** Cover art for the record label, normally an <img>. */
  children?: React.ReactNode;
}

/** The record deck of the listening drawer. Use it only where a song is listened to. */
export function Turntable({ playing = false, className, children, ...rest }: TurntableProps): JSX.Element {
  return (
    <div aria-hidden="true" {...rest} className={cx("ds-turntable", playing && "is-playing", className)}>
      <div className="ds-turntable-disc"><div className="ds-turntable-label">{children}</div></div>
      <svg className="ds-turntable-arm" viewBox="0 0 150 170" focusable="false">
        <circle className="ds-arm-hub" cx="123" cy="24" r="16" />
        <circle className="ds-arm-pin" cx="123" cy="24" r="6" />
        <path className="ds-arm-bar" d="M123 24L96 118M96 118L88 142" />
        <rect className="ds-arm-head" x="76" y="138" width="22" height="12" rx="3" transform="rotate(14 87 144)" />
      </svg>
    </div>
  );
}
