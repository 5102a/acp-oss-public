import React from "react";
import { Tabs as BaseTabs } from "@base-ui/react/tabs";
import { cx } from "./cx.ts";
import { Button } from "./Button.tsx";

export interface TabItem {
  value: string;
  label: React.ReactNode;
  /** Shown in brackets with the tabular number font. */
  count?: number | string;
  disabled?: boolean;
  id?: string;
  /** id of the panel this tab controls. */
  controls?: string;
}

export interface TabsProps extends Omit<React.HTMLAttributes<HTMLDivElement>, "style" | "onChange" | "role"> {
  items: readonly TabItem[];
  value: string;
  onChange: (value: string) => void;
  /** Required: the tablist needs a name ("音乐视图"). */
  "aria-label": string;
}

/** A panel-linked tablist uses Base UI; filters are a group of pressed buttons. */
export function Tabs({ items, value, onChange, className, "aria-label": label, ...rest }: TabsProps): JSX.Element {
  if (!items.length || !items.every(item => item.id && item.controls)) return <div {...rest} role="group" aria-label={label} className={cx("ds-tabs", className)}>
    {items.map(item => <Button key={item.value} aria-pressed={item.value === value} disabled={item.disabled} className="ds-tab" onClick={() => onChange(item.value)}>{item.label}{item.count !== undefined && <span className="ds-tab-count">({item.count})</span>}</Button>)}
  </div>;
  return <BaseTabs.Root className="ds-tabs-root" value={value} onValueChange={next => onChange(String(next))}>
    <BaseTabs.List {...rest} aria-label={label} className={cx("ds-tabs", className)}>
      {items.map(item => <BaseTabs.Tab key={item.value} value={item.value} id={item.id} aria-controls={item.controls} disabled={item.disabled} className="ds-tab">{item.label}{item.count !== undefined && <span className="ds-tab-count">({item.count})</span>}</BaseTabs.Tab>)}
    </BaseTabs.List>
  </BaseTabs.Root>;
}
