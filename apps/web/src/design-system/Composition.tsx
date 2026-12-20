import React from "react";
import { cx } from "./cx.ts";

type Rows = ReadonlyArray<readonly [React.ReactNode, React.ReactNode]>;
export interface DescriptionListProps extends Omit<React.HTMLAttributes<HTMLDListElement>, "style" | "children"> { rows: Rows }
/** Values wrap in their own column; business formatting and unknown-value rules stay with the caller. */
export function DescriptionList({ rows, className, ...rest }: DescriptionListProps): JSX.Element {
  return <dl {...rest} className={cx("ds-info-list", className)}>{rows.map(([label, value], index) => <React.Fragment key={index}><dt>{label}</dt><dd>{value}</dd></React.Fragment>)}</dl>;
}
export interface ActionBarProps extends Omit<React.HTMLAttributes<HTMLElement>, "style" | "children"> {
  leading?: React.ReactNode;
  status?: React.ReactNode;
  children?: React.ReactNode;
}
/** A shared footer layout; enabled actions and decisions are owned by the feature. */
export function ActionBar({ leading, status, children, className, ...rest }: ActionBarProps): JSX.Element {
  return <footer {...rest} className={cx("ds-action-bar", className)}>
    <div className="ds-action-leading">{leading}</div>
    <div className="ds-action-status">{status}</div>
    <div className="ds-action-controls">{children}</div>
  </footer>;
}


type LayoutProps = Omit<React.HTMLAttributes<HTMLDivElement>, "style">;
export function Stack({ className, ...rest }: LayoutProps): JSX.Element {
  return <div {...rest} className={cx("ds-stack", className)} />;
}
export function Inline({ className, justify = "start", ...rest }: LayoutProps & { justify?: "start" | "between" | "end" }): JSX.Element {
  return <div {...rest} className={cx("ds-inline", justify !== "start" && "is-" + justify, className)} />;
}
export function Toolbar({ className, ...rest }: LayoutProps): JSX.Element {
  return <div {...rest} className={cx("ds-toolbar", className)} />;
}
export function FormGrid({ className, ...rest }: LayoutProps): JSX.Element {
  return <div {...rest} className={cx("ds-form-grid", className)} />;
}
export function CardGrid({ as: Element = "div", className, ...rest }: Omit<React.HTMLAttributes<HTMLElement>, "style"> & { as?: "div" | "ul" }): JSX.Element {
  return <Element {...rest} className={cx("ds-card-grid", className)} />;
}
export function CardFooter({ className, ...rest }: Omit<React.HTMLAttributes<HTMLElement>, "style">): JSX.Element {
  return <footer {...rest} className={cx("ds-card-footer", className)} />;
}
export interface FormSectionProps extends Omit<React.FieldsetHTMLAttributes<HTMLFieldSetElement>, "style" | "title"> {
  title: React.ReactNode;
  description?: React.ReactNode;
  error?: React.ReactNode;
}
export function FormSection({ title, description, error, children, className, "aria-describedby": describedBy, ...rest }: FormSectionProps): JSX.Element {
  const id = React.useId();
  const ids = [describedBy, description != null && id + "-description", error != null && id + "-error"].filter(Boolean).join(" ") || undefined;
  return <fieldset {...rest} className={cx("ds-form-section", className)} aria-describedby={ids}>
    <legend className="ds-form-section-title">{title}</legend>
    <Stack>
      {description != null && <p className="ds-hint" id={id + "-description"}>{description}</p>}
      {children}
      {error != null && <p className="ds-error" id={id + "-error"}>{error}</p>}
    </Stack>
  </fieldset>;
}
