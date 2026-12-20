import React from "react";
import { cx } from "./cx.ts";
import { UiIcon } from "../UiIcon.tsx";
import { LockGlyph } from "./glyphs.tsx";

export interface StepItem {
  value: string;
  label: React.ReactNode;
  /** Content summary under the stage label; wraps with its stage instead of being squeezed or hidden. */
  summary?: React.ReactNode;
  /** A step that cannot be opened yet (an earlier step is not finished). */
  disabled?: boolean;
  /** The reason shown on hover when disabled. */
  title?: string;
  /** A finished step a rollback invalidated and that is not redone yet: dashed, with a redo mark ("需重做"). */
  redo?: boolean;
  /** A hard gate only the user can pass: a small lock after the label. */
  lock?: boolean;
}

export interface StepsProps extends Omit<React.HTMLAttributes<HTMLOListElement>, "style" | "onSelect"> {
  items: readonly StepItem[];
  /** The open step. */
  current: string;
  /**
   * The step the work is really on, when the open step is another (finished) one that is only being looked at: the live step keeps the accent disc,
   * the open one gets a dashed outline and an eye ("只读查看"). Omit it when the open step is the live one.
   */
  live?: string;
  /** Steps already finished: they show a tick. */
  done?: readonly string[];
  /** Opening a step by clicking it; without it the bar is read-only. */
  onSelect?: (value: string) => void;
  /** Required: the list needs a name ("生成步骤"). */
  "aria-label": string;
}

/**
 * Ordered step bar of a wizard: a numbered disc per step (a tick once finished, accent while open), the label and an optional summary of what was chosen.
 * The open step has aria-current="step"; finished and reachable steps are buttons that open them. `redo` steps are dashed, `lock` steps carry a lock, and with `live`
 * the bar tells the step being looked at from the step the work is on.
 */
export function Steps({ items, current, live, done = [], onSelect, className, "aria-label": label, ...rest }: StepsProps): JSX.Element {
  const viewing = live !== undefined && live !== current;
  return <ol {...rest} aria-label={label} className={cx("ds-steps", className)}>
    {items.map((item, index) => {
      const isCurrent = item.value === current, isLive = viewing && item.value === live;
      const isRedo = Boolean(item.redo) && !isCurrent && !isLive, isDone = done.includes(item.value) && !isCurrent && !isRedo && !isLive;
      const isViewing = isCurrent && viewing;
      const word = isViewing ? "（正在只读查看）" : isLive ? "（当前进度）" : isRedo ? "（需重做）" : isDone ? "（已完成）" : isCurrent ? "（当前步骤）" : "";
      const disc = isViewing ? <UiIcon name="eye" size={14} strokeWidth={2.25} /> : isRedo ? <UiIcon name="rotateCcw" size={13} strokeWidth={2.25} /> : isDone ? <UiIcon name="check" size={14} strokeWidth={2.5} /> : index + 1;
      const body = <>
        <span className="ds-step-disc" aria-hidden="true">{disc}</span>
        <span className="ds-step-text"><span className="ds-step-label">{item.label}{item.lock && <LockGlyph className="ds-step-lock" />}<span className="ds-sr-only">{item.lock ? "（需要你本人确认）" : ""}{word}</span></span>{item.summary !== undefined && item.summary !== null && item.summary !== '' && <span className="ds-step-summary">{item.summary}</span>}</span>
      </>;
      const state = isViewing ? "is-viewing" : isLive ? "is-live" : isCurrent ? "is-current" : isRedo ? "is-redo" : isDone ? "is-done" : "is-todo";
      return <li key={item.value} className={cx("ds-step-item", state)} aria-current={isCurrent ? "step" : undefined}>
        {onSelect ? <button type="button" className="ds-step" disabled={item.disabled && !isCurrent} title={item.disabled ? item.title : undefined}
          onClick={() => { if (!isCurrent) onSelect(item.value); }}>{body}</button> : <span className="ds-step">{body}</span>}
      </li>;
    })}
  </ol>;
}
