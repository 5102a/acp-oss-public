import React from "react";
import { Select, type SelectProps } from "./Form.tsx";
import { cx } from "./cx.ts";
export interface QuickSelectProps extends Omit<SelectProps, "children" | "value" | "onChange" | "onValueChange" | "aria-label"> {
  label: string;
  value: string;
  choices: ReadonlyArray<readonly [string, string]>;
  onChange: (value: string) => void;
}
export function QuickSelect({ label, choices, onChange, className, wrapperClassName, ...rest }: QuickSelectProps): JSX.Element {
  return <Select {...rest} aria-label={label} wrapperClassName={cx("ds-quick-select", wrapperClassName)} className={cx("ds-quick-select-trigger", className)} onValueChange={onChange}>
    {choices.map(([value, text]) => <option key={value} value={value}>{text}</option>)}
  </Select>;
}
