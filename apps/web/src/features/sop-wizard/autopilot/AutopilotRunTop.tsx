import React from "react";
import { usePolledRead } from "../use-polled-read.ts";
import { AutopilotPanel } from "./AutopilotPanel.tsx";
import { AutopilotClient, defaultAutopilotClient } from "./autopilot-client.ts";
import { AutopilotOwnsRun } from "./autopilot-context.ts";
import { productionOfRun } from "./autopilot-model.ts";

export type RunLink = { kind: "drama"; projectId: string; runId: string } | { kind: "mv"; songId: string; aspect: "9:16" | "16:9" };

/**
 * The autopilot of the run a page shows (docs/plans/production-autopilot-20261111.md section 12): the panel above the run page, and the run page below it told that it is driven (so its
 * copy-to-Agent commands are not shown). A run no production drives (one an Agent started by hand) shows exactly what it showed before. The production is found once per run, by the song
 * and aspect or the project and run the production names.
 */
export function AutopilotRunTop({ link, onNavigate, client = defaultAutopilotClient, children }: { link: RunLink; onNavigate: (href: string) => void; client?: AutopilotClient; children: React.ReactNode }): JSX.Element {
  const key = link.kind === "drama" ? `ap-of:drama:${link.projectId}:${link.runId}` : `ap-of:mv:${link.songId}:${link.aspect}`;
  const found = usePolledRead(key, async signal => productionOfRun((await client.list(signal)).productions, link), null);
  const productionId = found.data ?? null;
  return <AutopilotOwnsRun.Provider value={productionId !== null}>
    {productionId && <AutopilotPanel productionId={productionId} client={client} onNavigate={onNavigate} />}
    {children}
  </AutopilotOwnsRun.Provider>;
}
