import React, { useRef } from "react";
import { Button as BaseButton } from "@base-ui/react/button";
import { UiIcon, type UiIconName } from "../UiIcon.tsx";
import { cx } from "./cx.ts";

export type ButtonVariant = "default" | "primary" | "ivory" | "quiet" | "danger";
export type ButtonSize = "sm" | "md" | "lg";

export interface ButtonProps extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, "style"> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** Request in flight: shows the turning record, disables the button and keeps its width. Say what is happening in the label ("正在保存…"). */
  busy?: boolean;
  icon?: UiIconName;
}

const variantClass: Record<ButtonVariant, string | false> = { default: false, primary: "is-primary", ivory: "is-ivory", quiet: "is-quiet", danger: "is-danger" };
const sizeClass: Record<ButtonSize, string | false> = { sm: "is-sm", md: false, lg: "is-lg" };

function useHeldWidth(busy: boolean, onClick: React.MouseEventHandler<HTMLButtonElement> | undefined) {
  const width = useRef<number | null>(null);
  const handleClick: React.MouseEventHandler<HTMLButtonElement> = (event) => {
    width.current = event.currentTarget.offsetWidth; // the width before the label turns into "正在…"
    onClick?.(event);
  };
  return { handleClick, minWidth: busy && width.current ? width.current : undefined };
}

/** Pill button. At most one `primary` per page area. Pass native props through; `className` is for layout only. */
export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = "default", size = "md", busy = false, icon, className, children, disabled, type = "button", onClick, ...rest }, ref,
) {
  const { handleClick, minWidth } = useHeldWidth(busy, onClick);
  return (
    <BaseButton
      {...rest}
      ref={ref}
      type={type}
      className={cx("ds-btn", variantClass[variant], sizeClass[size], busy && "is-busy", className)}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      style={minWidth ? { minWidth } : undefined}
      onClick={handleClick}
    >
      {busy ? <span className="ds-spin" aria-hidden="true" /> : icon ? <UiIcon name={icon} size={size === "sm" ? 14 : 16} /> : null}
      {children}
    </BaseButton>
  );
});

export type IconButtonVariant = "default" | "primary" | "quiet" | "danger";

export interface IconButtonProps extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, "style" | "children" | "aria-label"> {
  /** Required: an icon-only button has no other accessible name. */
  "aria-label": string;
  icon: UiIconName;
  variant?: IconButtonVariant;
  size?: "sm" | "md";
  busy?: boolean;
}

/** Round icon button (34, small 28). */
export const IconButton = React.forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { icon, variant = "default", size = "md", busy = false, className, disabled, type = "button", ...rest }, ref,
) {
  return (
    <BaseButton
      {...rest}
      ref={ref}
      type={type}
      className={cx("ds-icon-btn", variantClass[variant], size === "sm" && "is-sm", busy && "is-busy", className)}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
    >
      {busy ? <span className="ds-spin" aria-hidden="true" /> : <UiIcon name={icon} size={size === "sm" ? 14 : 16} />}
    </BaseButton>
  );
});
