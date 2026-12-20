import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { IconButton } from "./Button.tsx";
import { ConfirmProvider } from "./Overlays.tsx";
import { ListPreferencesProvider } from './ListPreferences.tsx';
import { cx } from "./cx.ts";
import { ToneGlyph, type AlertTone } from "./Feedback.tsx";

/** Spec: 3 seconds, then gone; an error stays until closed; at most three at a time. */
export const TOAST_DURATION_MS = 3000;
export const TOAST_MAX = 3;

export interface ToastOptions {
  tone?: AlertTone;
  /** Override the auto-dismiss time; `null` keeps it until closed. Errors default to `null`. */
  durationMs?: number | null;
}

interface ToastItem { id: number; message: React.ReactNode; tone: AlertTone }

export interface ToastApi {
  show: (message: React.ReactNode, options?: ToastOptions) => number;
  info: (message: React.ReactNode) => number;
  ok: (message: React.ReactNode) => number;
  warn: (message: React.ReactNode) => number;
  /** Error toast: stays until the user closes it. */
  error: (message: React.ReactNode) => number;
  dismiss: (id: number) => void;
}

const ToastContext = createContext<ToastApi | null>(null);

/** Hosts the bottom-centre toast stack. Needed once, near the root (DesignSystemProvider includes it). */
export function ToastProvider({ children }: { children?: React.ReactNode }): JSX.Element {
  const items = useRef<ToastItem[]>([]);
  const timers = useRef(new Map<number, ReturnType<typeof setTimeout>>());
  const lastId = useRef(0);
  const [shown, setShown] = useState<ToastItem[]>([]);
  const publish = () => setShown(items.current.slice());
  const dismiss = useCallback((id: number) => {
    const timer = timers.current.get(id);
    if (timer !== undefined) { clearTimeout(timer); timers.current.delete(id); }
    if (!items.current.some((item) => item.id === id)) return;
    items.current = items.current.filter((item) => item.id !== id);
    setShown(items.current.slice());
  }, []);
  const show = useCallback((message: React.ReactNode, options: ToastOptions = {}) => {
    const tone = options.tone ?? "info";
    const id = ++lastId.current;
    items.current = [...items.current, { id, message, tone }];
    while (items.current.length > TOAST_MAX) {
      const oldest = items.current[0]!;
      const timer = timers.current.get(oldest.id);
      if (timer !== undefined) { clearTimeout(timer); timers.current.delete(oldest.id); }
      items.current = items.current.slice(1);
    }
    const duration = options.durationMs === undefined ? (tone === "danger" ? null : TOAST_DURATION_MS) : options.durationMs;
    if (duration !== null) timers.current.set(id, setTimeout(() => dismiss(id), duration));
    publish();
    return id;
  }, [dismiss]);
  useEffect(() => () => { for (const timer of timers.current.values()) clearTimeout(timer); timers.current.clear(); }, []);
  const api = useMemo<ToastApi>(() => ({
    show,
    info: (message) => show(message, { tone: "info" }),
    ok: (message) => show(message, { tone: "ok" }),
    warn: (message) => show(message, { tone: "warn" }),
    error: (message) => show(message, { tone: "danger" }),
    dismiss,
  }), [show, dismiss]);
  return (
    <ToastContext.Provider value={api}>
      {children}
      {shown.length > 0 && typeof document !== "undefined" && createPortal(<ToastStack items={shown} onDismiss={dismiss} />, document.body)}
    </ToastContext.Provider>
  );
}

function ToastStack({ items, onDismiss }: { items: readonly ToastItem[]; onDismiss: (id: number) => void }): JSX.Element {
  return (
    <div className="ds-toast-stack" aria-live="polite">
      {items.map((item) => (
        <div key={item.id} role={item.tone === "danger" ? "alert" : "status"} className={cx("ds-toast", item.tone !== "info" && `is-${item.tone}`)}>
          <ToneGlyph tone={item.tone} />
          <span className="ds-toast-text">{item.message}</span>
          {item.tone === "danger" && <IconButton className="ds-toast-close" aria-label="关闭提示" icon="x" variant="quiet" size="sm" onClick={() => onDismiss(item.id)} />}
        </div>
      ))}
    </div>
  );
}

/** `const toast = useToast(); toast.ok("已保存")`. Throws without a provider so a missing one is found at once. */
export function useToast(): ToastApi {
  const api = useContext(ToastContext);
  if (!api) throw new Error("useToast needs a <ToastProvider> (or <DesignSystemProvider>) above it");
  return api;
}

/** Toasts and confirmation dialogs for the whole app. Put it once around <App />. */
export function DesignSystemProvider({ children }: { children?: React.ReactNode }): JSX.Element {
  return <ListPreferencesProvider><ToastProvider><ConfirmProvider>{children}</ConfirmProvider></ToastProvider></ListPreferencesProvider>;
}
