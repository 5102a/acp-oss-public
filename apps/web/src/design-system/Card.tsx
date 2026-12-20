import React from "react";
import { cx } from "./cx.ts";
import { CardFooter } from "./Composition.tsx";

export type CardVariant = "sleeve" | "row" | "block";
export type CardElement = "div" | "article" | "section" | "li" | "button" | "a";

export interface CardProps extends Omit<React.HTMLAttributes<HTMLElement>, "style"> {
  /** sleeve = large card with a gradient, row = list row, block = small block. */
  variant?: CardVariant;
  /** decide = orange glow (sleeve), stall = dashed edge for a possibly stalled item. */
  tone?: "decide" | "stall";
  /** Use `button` or `a` for a clickable card; the plain tags are for static cards. */
  as?: CardElement;
  selected?: boolean;
  href?: string;
  target?: string;
  rel?: string;
  disabled?: boolean;
  type?: "button" | "submit" | "reset";
}

/** Surface for one thing: a song, a task, a candidate. Layout (grid columns, width) belongs to the page via `className`. */
export function Card({ variant = "block", tone, as = "div", selected, className, type, ...rest }: CardProps): JSX.Element {
  const props: Record<string, unknown> = {
    ...rest,
    className: cx("ds-card", `is-${variant}`, tone && `is-${tone}`, selected && "is-selected", className),
  };
  if (as === "button") { props.type = type ?? "button"; if (selected !== undefined) props["aria-pressed"] = selected; }
  return React.createElement(as, props);
}

export interface ContentCardProps extends Omit<CardProps, "as" | "variant" | "title" | "children"> {
  title: React.ReactNode;
  media?: React.ReactNode;
  badges?: React.ReactNode;
  summary?: React.ReactNode;
  metadata?: React.ReactNode;
  actions?: React.ReactNode;
  children?: React.ReactNode;
}
/** One shared card composition; optional media and variable content never move the footer off the common baseline. */
export function ContentCard({ title, media, badges, summary, metadata, actions, children, className, ...rest }: ContentCardProps): JSX.Element {
  const hasMedia = media !== null && media !== undefined && media !== false;
  return <Card {...rest} as="article" variant="sleeve" className={cx("ds-content-card", !hasMedia && "is-text", className)}>
    {hasMedia && <div className="ds-content-media">{media}</div>}
    <div className="ds-content-main">
      {badges != null && <div className="ds-content-badges">{badges}</div>}
      <h3 className="ds-section-title is-h3">{title}</h3>
      {summary != null && <div className="ds-content-summary">{summary}</div>}
      {children}
      {metadata != null && <div className="ds-content-meta">{metadata}</div>}
    </div>
    {actions != null && <CardFooter className="ds-content-actions">{actions}</CardFooter>}
  </Card>;
}
