import { useEffect, useRef, type KeyboardEvent, type RefObject } from "react";
export function menuFocusIndex(key: string, current: number, count: number): number {
 if (!count) return -1;
 if (key === "Home") return 0;
 if (key === "End") return count - 1;
 if (current < 0) return key === "ArrowUp" ? count - 1 : 0;
 return (current + (key === "ArrowUp" ? -1 : 1) + count) % count;
}
/** Roving focus for the canvas menus, including nested menus; action semantics stay with their callers. */
export function useMenuKeyboard(ref: RefObject<HTMLElement>, onClose: () => void): (event: KeyboardEvent<HTMLElement>) => void {
 const close = useRef(onClose); close.current = onClose;
 useEffect(() => {
  const menu = ref.current, previous = document.activeElement;
  menu?.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')?.focus();
  return () => { if (previous instanceof HTMLElement && (document.activeElement === document.body || menu?.contains(document.activeElement))) previous.focus(); };
 }, [ref]);
 return event => {
  if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close.current(); return; }
  if (event.key === "Tab") { close.current(); return; }
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
  const target = event.target as HTMLElement, menu = target.closest('[role="menu"]');
  if (!menu) return;
  const items = [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)')].filter(item => item.closest('[role="menu"]') === menu);
  if (!items.length) return;
  event.preventDefault(); event.stopPropagation();
  const next = menuFocusIndex(event.key, items.indexOf(target), items.length);
  items[next]?.focus();
 };
}
