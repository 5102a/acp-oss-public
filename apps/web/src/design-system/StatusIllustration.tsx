import React from "react";
import { cx } from "./cx.ts";

/** Neutral inline illustration for empty and error states. */
export function StatusIllustration({ kind = "empty", className }: { kind?: "empty" | "error"; className?: string }): JSX.Element {
  const isError = kind === "error";
  return (
    <svg className={cx("ds-status-illustration", className)} viewBox="0 0 320 220" role="img" aria-label={isError ? "Error" : "Empty"}>
      <rect x="20" y="20" width="280" height="180" rx="28" fill="currentColor" opacity="0.06" />
      <circle cx="160" cy="96" r="44" fill="none" stroke="currentColor" strokeWidth="8" opacity="0.55" />
      {isError ? (
        <path d="M142 78l36 36M178 78l-36 36" fill="none" stroke="currentColor" strokeWidth="8" strokeLinecap="round" />
      ) : (
        <path d="M142 100l12 12 25-28" fill="none" stroke="currentColor" strokeWidth="8" strokeLinecap="round" strokeLinejoin="round" />
      )}
      <path d="M105 158h110" stroke="currentColor" strokeWidth="8" strokeLinecap="round" opacity="0.35" />
    </svg>
  );
}
