import React, { useEffect, useRef, useState } from "react";
import { UiIcon } from "../UiIcon.tsx";
import { copyText } from "../copy-text.ts";
import { cx } from "./cx.ts";

export interface CopyTextProps extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, "style" | "children" | "onClick"> {
  /** What goes on the clipboard (and what is shown unless `children` is given). */
  text: string;
  /** Shown instead of the text, for example a short name for a long command. */
  children?: React.ReactNode;
  onCopied?: (text: string) => void;
  onCopyFailed?: (text: string) => void;
}

/** Monospace chip that copies on click; the border turns done-green for a moment. Uses the shared copyText (never throws). */
export function CopyText({ text, children, onCopied, onCopyFailed, className, type = "button", title, ...rest }: CopyTextProps): JSX.Element {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  const copy = async () => {
    const ok = await copyText(text);
    if (!ok) { onCopyFailed?.(text); return; }
    setCopied(true);
    onCopied?.(text);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 1500);
  };
  return (
    <button {...rest} type={type} title={copied ? "已复制" : title ?? "点击复制"} className={cx("ds-copy", copied && "is-copied", className)} onClick={() => { void copy(); }}>
      <span className="ds-copy-text">{children ?? text}</span>
      <UiIcon name={copied ? "check" : "copy"} size={14} />
    </button>
  );
}
