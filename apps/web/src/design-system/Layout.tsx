import React from "react";
import { cx } from "./cx.ts";
import { DescriptionList } from "./Composition.tsx";
import { LockGlyph, StateGlyph, type StateTone } from "./glyphs.tsx";

type DivProps = Omit<React.HTMLAttributes<HTMLDivElement>, "style">;

/** Page content fills its container with equal padding: 16px (14px on narrow screens). */
export function Page({ className, ...rest }: DivProps): JSX.Element {
  return <div {...rest} className={cx("ds-page", className)} />;
}

export interface PageHeaderProps extends Omit<React.HTMLAttributes<HTMLElement>, "style" | "title"> {
  title: React.ReactNode;
  /** Small mute text after the title (a date, a count). */
  subtitle?: React.ReactNode;
  /** Page-level actions and the balance, on the right. */
  actions?: React.ReactNode;
  /** Anything below the title row, normally a `TallyRow`. */
  children?: React.ReactNode;
}

/** The one page title (kai 34) of a page. */
export function PageHeader({ title, subtitle, actions, children, className, ...rest }: PageHeaderProps): JSX.Element {
  return (
    <header {...rest} className={cx("ds-page-head", className)}>
      <div className="ds-page-head-row">
        <h1 className="ds-page-title">{title}{subtitle != null && <span className="ds-page-sub">{subtitle}</span>}</h1>
        {actions != null && <div className="ds-page-head-actions">{actions}</div>}
      </div>
      {children}
    </header>
  );
}

export interface SectionProps extends Omit<React.HTMLAttributes<HTMLElement>, "style" | "title"> {
  title: React.ReactNode;
  /** Mute small text on the title's baseline. */
  description?: React.ReactNode;
  /** Right-aligned controls of the group. */
  actions?: React.ReactNode;
  /** Heading level: 2 (kai 25), 3 (21) or 4 (17). */
  level?: 2 | 3 | 4;
  /** Dashed rule above the group instead of just the 30px gap. */
  divided?: boolean;
}

/** A titled group inside a page. */
export function Section({ title, description, actions, level = 2, divided, className, children, ...rest }: SectionProps): JSX.Element {
  const Heading = `h${level}` as "h2" | "h3" | "h4";
  return (
    <section {...rest} className={cx("ds-section", divided && "is-divided", className)}>
      <div className="ds-section-head">
        <Heading className={cx("ds-section-title", `is-h${level}`)}>{title}</Heading>
        {description != null && <p className="ds-section-desc">{description}</p>}
        {actions != null && <div className="ds-section-actions">{actions}</div>}
      </div>
      {children}
    </section>
  );
}

export type TallyTone = StateTone | "neutral";

export interface TallyProps extends Omit<React.HTMLAttributes<HTMLDivElement>, "style"> {
  tone?: TallyTone;
  /** The figure in the sunken well. */
  count: number | string;
  /** The caption beside the well. */
  label: React.ReactNode;
}

/** Sunken counter well (num 25, state colour) with a caption. Put several in a `TallyRow`. */
export function Tally({ tone = "neutral", count, label, className, ...rest }: TallyProps): JSX.Element {
  return (
    <div {...rest} className={cx("ds-tally", tone !== "neutral" && `is-${tone}`, className)}>
      <b className="ds-tally-n">{count}</b>
      <span className="ds-tally-l">{tone !== "neutral" && <StateGlyph tone={tone} />}{label}</span>
    </div>
  );
}

export function TallyRow({ className, ...rest }: DivProps): JSX.Element {
  return <div {...rest} className={cx("ds-tally-row", className)} />;
}

/** Paper sheet for formal documents: release summary, release pack, proof of production. */
export function Paper({ title, stamp, className, children, ...rest }: Omit<React.HTMLAttributes<HTMLElement>, "style" | "title"> & { title?: React.ReactNode; stamp?: React.ReactNode }): JSX.Element {
  return (
    <section {...rest} className={cx("ds-paper", className)}>
      {(title != null || stamp != null) && <header className="ds-paper-head">{title != null && <h3 className="ds-paper-title">{title}</h3>}{stamp != null && <div className="ds-paper-stamp">{stamp}</div>}</header>}
      {children}
    </section>
  );
}

/** Label/value rows on a paper sheet. */
export function PaperRows({ rows, className }: { rows: ReadonlyArray<readonly [React.ReactNode, React.ReactNode]>; className?: string }): JSX.Element {
  return (
    <DescriptionList className={cx("ds-paper-rows", className)} rows={rows} />
  );
}

/** Marks a button only the user may press (定稿, 授权发行, 确认 MV ...). Put it next to that button. */
export function HumanOnly({ className, children = "只供你本人", ...rest }: Omit<React.HTMLAttributes<HTMLSpanElement>, "style">): JSX.Element {
  return <span {...rest} className={cx("ds-lock", className)}><LockGlyph />{children}</span>;
}
