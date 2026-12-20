import React, { useEffect, useState } from "react";
import type { AutopilotProductionView } from "@acp/contract/autopilot";
import { Card, PageHeader } from "../../../design-system/index.ts";
import { CommandDisclosure } from "../CommandDisclosure.tsx";
import { AutopilotPanel } from "./AutopilotPanel.tsx";
import { AutopilotClient, defaultAutopilotClient } from "./autopilot-client.ts";
import { autopilotCommand, runHrefOf } from "./autopilot-model.ts";

const SITE_WORDS: Record<string, string> = { auto: "云端优先", international: "国际站", cn: "国内站" };
const SINGER_WORDS: Record<string, string> = { auto: "自动匹配", fixed: "指定歌手", scene_only: "纯场景（不出歌手）" };

/** What the user asked for, in the words of the form (read only; a started production never changes its brief). */
export function briefLines(view: Pick<AutopilotProductionView, "brief">): Array<[string, string]> {
  const brief = view.brief, styles = brief.styles.length ? brief.styles.map(item => item.name).join("、") : "不指定";
  if (brief.kind === "mv") {
    if (brief.flow_version === "script_first") return [["画幅", brief.aspect]];
    return [["类型", brief.type === "singing" ? "演唱 MV" : "故事 MV"], ["画幅", brief.aspect], ["长度", brief.length === "full" ? "整首歌 MV" : "推荐片段 MV"], ["歌手", SINGER_WORDS[brief.singer.mode] ?? brief.singer.mode], ["画风预设", styles],
      ...(brief.notes ? [["给导演的话", brief.notes] as [string, string]] : [])];
  }
  return [["题材", brief.idea], ["集数与时长", `1 集 · ${brief.episode_seconds} 秒`], ["画幅", brief.aspect], ["画风预设", styles], ["执行站点", SITE_WORDS[brief.site] ?? brief.site], ["本集预算上限", `${brief.budget_coins} 币`],
    ["分镜先让我看", brief.storyboard_review_stop ? "是" : "否"]];
}

export interface AutopilotEarlyPageProps {
  productionId: string;
  /** Opens a page (a path with its query); the early page replaces itself with the run page once the run exists. */
  onNavigate: (href: string, replace?: boolean) => void;
  client?: AutopilotClient;
}

/**
 * The page of a production whose run is not built yet (a draft waiting for 「确认费用并开工」, an MV still being cast and planned, a drama whose run is being set up): the autopilot panel with
 * the same steps as the run pages, and what the user asked for. As soon as the run exists the page moves on to the existing MV / drama run page, which carries the same panel on top.
 */
export function AutopilotEarlyPage({ productionId, onNavigate, client = defaultAutopilotClient }: AutopilotEarlyPageProps): JSX.Element {
  const [view, setView] = useState<AutopilotProductionView | null>(null);
  const runHref = view ? runHrefOf(view) : null;
  useEffect(() => { if (runHref) onNavigate(runHref, true); }, [runHref, onNavigate]);
  return <div className="sw-page ap-early" data-kind={view?.kind ?? "autopilot"}>
    <PageHeader title={view?.title ?? "自动制作"} subtitle={view ? `${view.kind === "mv" ? "MV" : "漫剧 / 短剧"} · 立项到交付自动跑` : undefined} />
    <AutopilotPanel productionId={productionId} client={client} onNavigate={href => onNavigate(href)} onView={setView} />
    {view && <Card as="section" variant="block" className="ap-brief" aria-label="你的要求">
      <strong>你的要求</strong>
      <dl className="ap-brief-list">{briefLines(view).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    </Card>}
    {view && <CommandDisclosure always command={autopilotCommand(view.production_id)} lead="想让 Agent 看这次制作的进展，把这条命令交给它；页面上的步骤和它读到的是同一份。" />}
  </div>;
}
