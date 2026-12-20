import React from "react";
import { StatusIllustration } from "./StatusIllustration.tsx";
import { IconButton } from "./Button.tsx";
import { cx } from "./cx.ts";
import { InfoGlyph, StateGlyph, WarnGlyph } from "./glyphs.tsx";

export type AlertTone = "info" | "ok" | "warn" | "danger";

export function ToneGlyph({ tone, className }: { tone: AlertTone; className?: string }): JSX.Element {
  switch (tone) {
    case "ok": return <StateGlyph tone="done" className={className} />;
    case "warn": return <WarnGlyph className={className} />;
    case "danger": return <StateGlyph tone="fail" className={className} />;
    default: return <InfoGlyph className={className} />;
  }
}

export interface AlertProps extends Omit<React.HTMLAttributes<HTMLDivElement>, "style" | "title"> {
  tone?: AlertTone;
  /** Bold first line. */
  title?: React.ReactNode;
  /** Shows a close button that calls this. */
  onDismiss?: () => void;
}

/** In-place result or notice for the block it sits in. `danger` is announced as an alert, the others politely. */
export function Alert({ tone = "info", title, onDismiss, className, children, ...rest }: AlertProps): JSX.Element {
  return (
    <div role={tone === "danger" ? "alert" : "status"} {...rest} className={cx("ds-alert", `is-${tone}`, className)}>
      <ToneGlyph tone={tone} className="ds-alert-icon" />
      <div className="ds-alert-body">
        {title != null && <strong className="ds-alert-title">{title}</strong>}
        {children}
      </div>
      {onDismiss && <IconButton className="ds-alert-close" aria-label="关闭提示" icon="x" variant="quiet" size="sm" onClick={onDismiss} />}
    </div>
  );
}

export type DiscState = "idle" | "run" | "stall";

export interface DiscProps extends Omit<React.HTMLAttributes<HTMLSpanElement>, "style"> {
  /** run = turns, stall = lies at a slant and fades, idle = still. */
  state?: DiscState;
  size?: "sm" | "md" | "lg";
  /** Cover art for the label, normally an <img>. */
  children?: React.ReactNode;
}

/** A small record: the lead mark of a task row, or the picture of an empty state. */
export function Disc({ state = "idle", size = "md", className, children, ...rest }: DiscProps): JSX.Element {
  return (
    <span aria-hidden="true" {...rest} className={cx("ds-disc", size !== "md" && `is-${size}`, state !== "idle" && `is-${state}`, className)}>
      <span className="ds-disc-label">{children}</span>
    </span>
  );
}

export interface EmptyStateProps extends Omit<React.HTMLAttributes<HTMLDivElement>, "style" | "title"> {
  /** One kai sentence: what is missing. */
  title: React.ReactNode;
  /** One mute sentence: what to do about it. */
  hint?: React.ReactNode;
  /** Optional button. */
  action?: React.ReactNode;
}

/** The single empty state for the whole platform: a still record, a sentence, a hint, an optional action. */
export function EmptyState({ title, hint, action, className, ...rest }: EmptyStateProps): JSX.Element {
  return (
    <div {...rest} className={cx("ds-empty", className)}>
      <StatusIllustration />
      <p className="ds-empty-title">{title}</p>
      {hint != null && <p className="ds-empty-hint">{hint}</p>}
      {action != null && <div className="ds-empty-action">{action}</div>}
    </div>
  );
}

export interface LoadingProps extends Omit<React.HTMLAttributes<HTMLDivElement>, "style" | "children"> {
  label?: React.ReactNode;
  /** Centre it in a roomy block (a whole panel that is loading). */
  block?: boolean;
}

/** Turning record plus text. Replaces the bare `<p role="status">`. */
export function Loading({ label = "正在加载…", block = false, className, ...rest }: LoadingProps): JSX.Element {
  return (
    <div role="status" {...rest} className={cx("ds-loading", block && "is-block", className)}>
      <span className={cx("ds-spin", block && "is-lg")} aria-hidden="true" />
      <span>{label}</span>
    </div>
  );
}

export interface SkeletonProps extends Omit<React.HTMLAttributes<HTMLDivElement>, "style" | "children"> {
  variant?: "line" | "block" | "disc";
  /** Number of text lines (variant `line` only); the last one is shorter. */
  lines?: number;
}

/** Groove-textured placeholder while content loads. Decorative: name the loading area with aria-busy on its container. */
export function Skeleton({ variant = "line", lines = 1, className, ...rest }: SkeletonProps): JSX.Element {
  if (variant === "line" && lines > 1) {
    return (
      <div aria-hidden="true" {...rest} className={cx("ds-skeleton-lines", className)}>
        {Array.from({ length: lines }, (_, index) => <span key={index} className="ds-skeleton" />)}
      </div>
    );
  }
  return <div aria-hidden="true" {...rest} className={cx("ds-skeleton", variant !== "line" && `is-${variant}`, className)} />;
}
