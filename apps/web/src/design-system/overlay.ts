import { useEffect, useRef, type RefObject } from "react";

/** Open overlays, innermost last. Esc and Tab belong only to the last one (spec 4.6: Esc closes the topmost layer first). */
const stack: number[] = [];
let counter = 0;

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function focusableIn(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((node) => !node.hasAttribute("hidden") && node.getAttribute("aria-hidden") !== "true");
}

export interface OverlayOptions {
  open: boolean;
  container: RefObject<HTMLElement | null>;
  onClose: () => void;
  /** Esc closes the overlay (default true). */
  closeOnEscape?: boolean;
}

/**
 * Focus handling shared by Drawer and Dialog: on open focus the first focusable element (or the container), keep Tab inside
 * (wrapping at the ends), Esc closes the topmost overlay, and on close put the focus back where it was.
 */
export function useOverlay({ open, container, onClose, closeOnEscape = true }: OverlayOptions): void {
  const close = useRef(onClose);
  close.current = onClose;
  const escape = useRef(closeOnEscape);
  escape.current = closeOnEscape;
  useEffect(() => {
    if (!open) return;
    const node = container.current;
    if (!node) return;
    const id = ++counter;
    stack.push(id);
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    (focusableIn(node)[0] ?? node).focus({ preventScroll: true });
    const onKeyDown = (event: KeyboardEvent) => {
      if (stack[stack.length - 1] !== id) return;
      if (event.key === "Escape" && escape.current) {
        event.preventDefault();
        event.stopPropagation();
        close.current();
        return;
      }
      if (event.key !== "Tab") return;
      const items = focusableIn(node);
      if (items.length === 0) { event.preventDefault(); node.focus(); return; }
      const first = items[0]!, last = items[items.length - 1]!;
      const active = document.activeElement;
      if (event.shiftKey && (active === first || !node.contains(active))) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && (active === last || !node.contains(active))) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      const at = stack.indexOf(id);
      if (at >= 0) stack.splice(at, 1);
      if (previous && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, [open, container]);
}
