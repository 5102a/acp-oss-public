import React, { createContext, useCallback, useContext, useEffect, useId, useRef, useState } from "react";
import { Dialog as BaseDialog } from "@base-ui/react/dialog";
import { Button, IconButton } from "./Button.tsx";
import { cx } from "./cx.ts";

export interface DrawerProps extends Omit<React.HTMLAttributes<HTMLElement>, "style" | "title"> {
  open: boolean; onClose: () => void; title?: React.ReactNode; head?: React.ReactNode; footer?: React.ReactNode;
  closeOnOverlay?: boolean; static?: boolean; closeLabel?: string;
}

export function Drawer({ open, onClose, title, head, footer, closeOnOverlay = true, static: isStatic = false, closeLabel = "关闭", className, children, ...rest }: DrawerProps): JSX.Element | null {
  if (!open && !isStatic) return null;
  const titleText = title ?? rest["aria-label"] ?? "详情";
  const content = <>
    <div className={cx("ds-drawer-head", head != null && "is-deck")}>
      {head ?? (isStatic ? <h2 className="ds-drawer-title">{titleText}</h2> : <BaseDialog.Title className="ds-drawer-title">{titleText}</BaseDialog.Title>)}
      {head != null && !isStatic && <BaseDialog.Title className="ds-sr-only">{titleText}</BaseDialog.Title>}
      {isStatic ? <IconButton aria-label={closeLabel} icon="x" variant="quiet" size="sm" onClick={onClose} /> : <BaseDialog.Close render={<IconButton className="ds-drawer-close" aria-label={closeLabel} icon="x" variant="quiet" size="sm" />} />}
    </div>
    <div className="ds-drawer-body">{children}</div>
    {footer != null && <div className="ds-drawer-foot">{footer}</div>}
  </>;
  if (isStatic) return <aside {...rest} className={cx("ds-drawer", "is-static", className)}>{content}</aside>;
  return <BaseDialog.Root open={open} disablePointerDismissal={!closeOnOverlay} onOpenChange={next => { if (!next) onClose(); }}>
    <BaseDialog.Portal><BaseDialog.Backdrop className="ds-backdrop" /><BaseDialog.Viewport className="ds-overlay is-drawer"><BaseDialog.Popup {...rest} className={cx("ds-drawer", className)}>{content}</BaseDialog.Popup></BaseDialog.Viewport></BaseDialog.Portal>
  </BaseDialog.Root>;
}

export function DrawerSection({ title, aside, className, children, ...rest }: Omit<React.HTMLAttributes<HTMLElement>, "style" | "title"> & { title?: React.ReactNode; aside?: React.ReactNode }): JSX.Element {
  return <section {...rest} className={cx("ds-drawer-sec", className)}>{title != null && <div className="ds-drawer-sec-head"><h3 className="ds-drawer-sec-title">{title}</h3>{aside != null && <span className="ds-drawer-sec-aside">{aside}</span>}</div>}{children}</section>;
}

export interface DialogProps extends Omit<React.HTMLAttributes<HTMLElement>, "style" | "title"> {
  open: boolean; onClose: () => void; title: React.ReactNode; head?: React.ReactNode; description?: React.ReactNode; footer?: React.ReactNode;
  size?: "md" | "wide" | "large"; role?: "dialog" | "alertdialog"; closeOnOverlay?: boolean; closeOnEscape?: boolean; static?: boolean; closeLabel?: string;
}

export function Dialog({ open, onClose, title, head, description, footer, size = "md", role = "dialog", closeOnOverlay = false, closeOnEscape = true, static: isStatic = false, closeLabel = "关闭", className, children, ...rest }: DialogProps): JSX.Element | null {
  const id = useId();
  if (!open && !isStatic) return null;
  const content = <>
    <div className={cx("ds-dialog-head", head != null && "is-deck")}>
      {head}
      {isStatic ? <h2 className={head != null ? "ds-sr-only" : "ds-dialog-title"}>{title}</h2> : <BaseDialog.Title className={head != null ? "ds-sr-only" : "ds-dialog-title"}>{title}</BaseDialog.Title>}
      {description != null && (isStatic ? <p className="ds-dialog-desc">{description}</p> : <BaseDialog.Description className="ds-dialog-desc">{description}</BaseDialog.Description>)}
      {!isStatic && <BaseDialog.Close render={<IconButton className="ds-dialog-close" aria-label={closeLabel} icon="x" variant="quiet" size="sm" />} />}
    </div>
    {children != null && <div className="ds-dialog-body">{children}</div>}
    {footer != null && <div className="ds-dialog-foot">{footer}</div>}
  </>;
  const classes = cx("ds-dialog", size !== "md" && `is-${size}`, isStatic && "is-static", className);
  if (isStatic) return <section {...rest} className={classes}>{content}</section>;
  return <BaseDialog.Root open={open} disablePointerDismissal={!closeOnOverlay} onOpenChange={(next, details) => { if (!closeOnEscape && details.reason === "escape-key") { details.cancel(); return; } if (!next) onClose(); }}>
    <BaseDialog.Portal><BaseDialog.Backdrop className="ds-backdrop" /><BaseDialog.Viewport className="ds-overlay is-dialog"><BaseDialog.Popup {...rest} id={rest.id ?? id} role={role} className={classes}>{content}</BaseDialog.Popup></BaseDialog.Viewport></BaseDialog.Portal>
  </BaseDialog.Root>;
}

/** Card details live outside the grid so opening one never changes its neighbours. */
export function DetailDisclosure({label,title=label,children}:{label:string;title?:string;children:React.ReactNode}):JSX.Element {
  const [open,setOpen]=useState(false);
  return <><Button variant="quiet" aria-haspopup="dialog" aria-expanded={open} onClick={()=>setOpen(true)}>{label}</Button>
    {open&&<Dialog open closeOnOverlay size="wide" title={title} onClose={()=>setOpen(false)}>{children}</Dialog>}</>;
}

export interface ConfirmOptions {
  title: React.ReactNode;
  /** Say what will happen and what it costs. */
  message?: React.ReactNode;
  /** Verb first: "确认定稿", "删除". Default "确认". */
  confirmLabel?: string;
  cancelLabel?: string;
  /** `danger` makes the confirm button the danger variant (destructive or irreversible actions). */
  tone?: "default" | "danger";
}

export type ConfirmFn = (options: ConfirmOptions) => Promise<boolean>;
const ConfirmContext = createContext<ConfirmFn | null>(null);

interface PendingConfirm { id: number; options: ConfirmOptions; resolve: (answer: boolean) => void }

/** Hosts the confirmation dialog for `useConfirm`. Requests made while one is open wait their turn. */
export function ConfirmProvider({ children }: { children?: React.ReactNode }): JSX.Element {
  const current = useRef<PendingConfirm | null>(null);
  const queue = useRef<PendingConfirm[]>([]);
  const lastId = useRef(0);
  const [shown, setShown] = useState<PendingConfirm | null>(null);
  const confirm = useCallback<ConfirmFn>((options) => new Promise<boolean>((resolve) => {
    const pending = { id: ++lastId.current, options, resolve };
    if (current.current) { queue.current.push(pending); return; }
    current.current = pending;
    setShown(pending);
  }), []);
  const settle = useCallback((answer: boolean) => {
    const pending = current.current;
    if (!pending) return;
    pending.resolve(answer);
    const next = queue.current.shift() ?? null;
    current.current = next;
    setShown(next);
  }, []);
  useEffect(() => () => {
    current.current?.resolve(false);
    for (const pending of queue.current) pending.resolve(false);
    current.current = null;
    queue.current = [];
  }, []);
  const options = shown?.options;
  return (
    <ConfirmContext.Provider value={confirm}>
      {children}
      {options && (
        <Dialog
          key={shown?.id}
          open
          role="alertdialog"
          title={options.title}
          onClose={() => settle(false)}
          footer={<>
            <Button onClick={() => settle(false)}>{options.cancelLabel ?? "取消"}</Button>
            <Button variant={options.tone === "danger" ? "danger" : "primary"} onClick={() => settle(true)}>{options.confirmLabel ?? "确认"}</Button>
          </>}
        >
          {options.message}
        </Dialog>
      )}
    </ConfirmContext.Provider>
  );
}

/**
 * Promise-based confirmation that replaces `window.confirm` and the ad-hoc "soft confirm" boxes:
 * `if (await confirm({ title: "仍要定稿吗？", message: "…", confirmLabel: "确认定稿" })) …`. Resolves false on cancel, Esc or unmount.
 */
export function useConfirm(): ConfirmFn {
  const confirm = useContext(ConfirmContext);
  if (!confirm) throw new Error("useConfirm needs a <ConfirmProvider> (or <DesignSystemProvider>) above it");
  return confirm;
}
