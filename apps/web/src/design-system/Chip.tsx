import React from "react";
import { UiIcon } from "../UiIcon.tsx";
import { cx } from "./cx.ts";
import { STATE_LABELS, StateGlyph, type StateTone } from "./glyphs.tsx";

export type ChipTone = StateTone | "neutral";

export interface StatusChipProps extends Omit<React.HTMLAttributes<HTMLSpanElement>, "style"> {
  /** One of the five states, or `neutral` for a plain tag. */
  tone?: ChipTone;
  /** Defaults to the fixed state word (等你 / 进行中 / 可能停滞 / 已完成 / 失败); `neutral` needs its own text. */
  children?: React.ReactNode;
}

/** State tag: shape icon + colour + border style. `stall` is dashed. */
export function StatusChip({ tone = "neutral", className, children, ...rest }: StatusChipProps): JSX.Element {
  return (
    <span {...rest} className={cx("ds-chip", `is-${tone}`, className)}>
      {tone !== "neutral" && <StateGlyph tone={tone} />}
      <span>{children ?? (tone === "neutral" ? null : STATE_LABELS[tone])}</span>
    </span>
  );
}

export interface ToggleTagProps extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, "style" | "aria-pressed"> {
  pressed: boolean;
  onPressedChange?: (pressed: boolean) => void;
}

/** Filter / multi-select tag. Selected = ivory fill with a tick, so the state is not colour-only. */
export function ToggleTag({ pressed, onPressedChange, className, children, onClick, type = "button", ...rest }: ToggleTagProps): JSX.Element {
  return (
    <button
      {...rest}
      type={type}
      className={cx("ds-tag", className)}
      aria-pressed={pressed}
      onClick={(event) => { onClick?.(event); if (!event.defaultPrevented) onPressedChange?.(!pressed); }}
    >
      <UiIcon className="ds-tag-check" name="check" size={14} strokeWidth={2.5} />
      {children}
    </button>
  );
}
