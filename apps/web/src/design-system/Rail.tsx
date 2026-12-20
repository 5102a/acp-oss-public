import React from "react";
import { cx } from "./cx.ts";
import { UiIcon, type UiIconName } from "../UiIcon.tsx";

export interface RailProps extends Omit<React.HTMLAttributes<HTMLElement>, "style"> {
  /** Required: the nav landmark needs a name ("工作台导航"). */
  "aria-label": string;
}

/** Left navigation rail (176 wide; a scrolling row below 1180). Children are `RailGroup`s or `RailItem`s. */
export function Rail({ className, ...rest }: RailProps): JSX.Element {
  return <nav {...rest} className={cx("ds-rail", className)} />;
}

export function RailGroup({ title, className, children, ...rest }: Omit<React.HTMLAttributes<HTMLDivElement>, "style" | "title"> & { title?: React.ReactNode }): JSX.Element {
  return (
    <div {...rest} className={cx("ds-rail-group", className)}>
      {title != null && <div className="ds-rail-heading">{title}</div>}
      {children}
    </div>
  );
}

export interface RailItemProps extends Omit<React.AnchorHTMLAttributes<HTMLAnchorElement>, "style"> {
  /** Marks the current page: sets aria-current="page", and the item gets the orange record core. */
  current?: boolean;
  icon?: UiIconName;
}

/** Navigation item with a small record in front. */
export function RailItem({ current, icon, className, children, ...rest }: RailItemProps): JSX.Element {
  return <a {...rest} aria-current={current ? "page" : undefined} className={cx("ds-rail-item", icon && "has-icon", className)}>{icon && <UiIcon name={icon} size={16} />}{children}</a>;
}
