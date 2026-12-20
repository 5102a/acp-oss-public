import React, { useEffect, useRef, useState } from 'react';
import { Button } from './design-system/index.ts';
import { copyText } from './copy-text.ts';

/** A copy button that reports what happened ("已复制" / "复制失败，请手动选中上面的文字") for a moment. */
export function CopyLineButton({ text, copy = copyText }: { text: string; copy?: (text: string) => Promise<boolean> }): JSX.Element {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  const click = async () => {
    setState((await copy(text)) ? "copied" : "failed");
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setState("idle"), 3000);
  };
  return (
    <Button size="sm" icon={state === "copied" ? "check" : "copy"} onClick={() => void click()} aria-label={`复制：${text}`}>
      {state === "copied" ? "已复制" : state === "failed" ? "复制失败，请手动选中" : "复制"}
    </Button>
  );
}
