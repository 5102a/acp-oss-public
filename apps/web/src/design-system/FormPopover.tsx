import React from "react";
import { Popover as BasePopover } from "@base-ui/react/popover";
import { cx } from "./cx.ts";
export interface FormPopoverProps extends Omit<React.HTMLAttributes<HTMLDivElement>, "style" | "onClose"> {
  anchorRef: React.RefObject<HTMLElement>;
  width: number;
  onClose: () => void;
}
/** Input stays open on outside clicks; Base UI owns positioning and focus. */
export const FormPopover = React.forwardRef<HTMLDivElement, FormPopoverProps>(function FormPopover({ className, anchorRef, width, onClose, children, ...rest }, ref) {
  return <BasePopover.Root open modal onOpenChange={(next, details) => {
    if (next) return;
    if (details.reason === "outside-press" || details.reason === "focus-out") details.cancel();
    else onClose();
  }}>
    <BasePopover.Portal><BasePopover.Positioner anchor={anchorRef} side="top" align="start" sideOffset={8} collisionPadding={12} positionMethod="fixed" className="ds-popup-positioner">
      <BasePopover.Popup {...rest} ref={ref} className={cx("ds-form-popover", "ds-stack", className)} style={{ width }} finalFocus={() => anchorRef.current?.querySelector<HTMLElement>('button:not(:disabled), [tabindex="0"]') ?? false}>
        <BasePopover.Close className="ds-sr-only" tabIndex={-1}>关闭参数表单</BasePopover.Close>{children}
      </BasePopover.Popup>
    </BasePopover.Positioner></BasePopover.Portal>
  </BasePopover.Root>;
});
