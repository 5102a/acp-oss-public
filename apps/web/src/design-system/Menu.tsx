import React from "react";
import { Menu as BaseMenu } from "@base-ui/react/menu";
import { UiIcon, type UiIconName } from "../UiIcon.tsx";
import { Button, IconButton, type ButtonSize, type ButtonVariant } from "./Button.tsx";
import { cx } from "./cx.ts";

export interface MenuItemDef {
  key: string;
  label: React.ReactNode;
  icon?: UiIconName;
  onSelect: () => void;
  disabled?: boolean;
  /** `danger` colours the item with the failure colour (delete, discard). */
  tone?: "danger";
}

export interface MenuProps {
  items: readonly MenuItemDef[];
  /** Text of the trigger button. For an icon-only trigger set `icon` and `aria-label` instead. */
  label?: React.ReactNode;
  icon?: UiIconName;
  "aria-label"?: string;
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** Which edge of the trigger the menu lines up with. */
  align?: "start" | "end";
  /** Start open (galleries and tests). Focus is not moved. */
  defaultOpen?: boolean;
  className?: string;
}

/** Portaled menu keeps keyboard navigation and focus return consistent inside drawers. */
export function Menu({ items, label, icon, "aria-label": ariaLabel, variant = "default", size = "md", align = "start", defaultOpen = false, className }: MenuProps): JSX.Element | null {
  if (!items.length) return null;
  if (items.length === 1) {
    const item = items[0]!;
    return <Button className={className} variant={item.tone === "danger" ? "danger" : variant} size={size} icon={item.icon} disabled={item.disabled} onClick={item.onSelect}>{item.label}</Button>;
  }
  return <div className={cx("ds-menu-wrap", className)}><BaseMenu.Root defaultOpen={defaultOpen}>
    <BaseMenu.Trigger render={label == null && icon
      ? <IconButton aria-label={ariaLabel ?? "更多操作"} icon={icon} variant={variant === "ivory" ? "default" : variant} size={size === "sm" ? "sm" : "md"} />
      : <Button aria-label={ariaLabel} variant={variant} size={size} icon={icon}>{label}</Button>} />
    <BaseMenu.Portal><BaseMenu.Positioner className="ds-popup-positioner" sideOffset={6} align={align}><BaseMenu.Popup aria-label={ariaLabel} className="ds-menu">
      {items.map(item => <BaseMenu.Item key={item.key} disabled={item.disabled} className={cx("ds-menu-item", item.tone === "danger" && "is-danger")} onClick={item.onSelect}>{item.icon && <UiIcon name={item.icon} size={16} />}{item.label}</BaseMenu.Item>)}
    </BaseMenu.Popup></BaseMenu.Positioner></BaseMenu.Portal>
  </BaseMenu.Root></div>;
}
