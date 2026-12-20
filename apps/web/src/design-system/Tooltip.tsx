import React from "react";
import { Tooltip as BaseTooltip } from "@base-ui/react/tooltip";
import { cx } from "./cx.ts";

export interface TooltipProps {
  /** The tip text. Keep it short: it is a label, not a place for actions. */
  text: React.ReactNode;
  /** A single focusable element (button, link, input); it gets `aria-describedby`. */
  children: React.ReactElement;
  className?: string;
}

/** Hover and keyboard focus share the same accessible tooltip. */
export function Tooltip({ text, children, className }: TooltipProps): JSX.Element {
  return <BaseTooltip.Provider><BaseTooltip.Root><BaseTooltip.Trigger render={children} /><BaseTooltip.Portal><BaseTooltip.Positioner className="ds-popup-positioner" sideOffset={6}><BaseTooltip.Popup role="tooltip" className={cx("ds-tooltip", className)}>{text}</BaseTooltip.Popup></BaseTooltip.Positioner></BaseTooltip.Portal></BaseTooltip.Root></BaseTooltip.Provider>;
}
