import React, { useContext } from "react";
import { CopyText } from "../../design-system/index.ts";
import { AutopilotOwnsRun } from "./autopilot/autopilot-context.ts";

/**
 * The command the user can hand to the Agent, collapsed under 「给 Agent 的命令」 (apps/web/AGENTS.md: logs and commands are closed by default; the user view leads with progress
 * and what is theirs to do). Used by the drama wait note and the MV step bodies. Below a run that an autopilot production drives it is not shown at all (the page does the work);
 * `always` is for the autopilot's own cards.
 */
export function CommandDisclosure({ command, lead, always = false }: { command: string | null; lead?: string; always?: boolean }): JSX.Element | null {
  const owned = useContext(AutopilotOwnsRun);
  if (!command || (owned && !always)) return null;
  return <details className="sw-command">
    <summary>给 Agent 的命令</summary>
    {lead && <p className="ds-hint sw-command-lead">{lead}</p>}
    <CopyText text={command} aria-label="复制给 Agent 的命令" />
  </details>;
}
