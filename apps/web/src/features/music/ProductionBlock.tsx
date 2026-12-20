import { Stack, Alert, Button, DrawerSection, StatusChip } from "../../design-system/index.ts";
import React from "react";

import type { PipelineProduction, PipelineProductionVersion } from "./music-pipeline-client.ts";
import { CopyLineButton } from "../../CopyLineButton.tsx";
export { CopyLineButton } from "../../CopyLineButton.tsx";
import { UsageLine } from "../workbench/UsageLine.tsx";
import {
  agentHandoff,
  checkText,
  formatCoins,
  formatMatchRate,
  HANDOVER_BADGE,
  OWNER_CHIP_TONE,
  OWNER_LABEL,
  PRODUCTION_STATE_WORDS,
  rejectReasonLabels,
  roundVersions,
  siteText,
} from "./production-model.ts";

/** After the user's decision: the agent is next, and this is the line the user pastes to it. */
export function AgentHandoffNotice({ text, line }: { text: string; line: string }): JSX.Element {
  return (
    <Alert tone="ok" role="note" aria-label={text}>
      <span className="mp-handoff">
        <strong>{text}</strong>
        <span>把这句话发给 Agent，它会接着做：</span>
        <code className="ds-mono">{line}</code>
        <CopyLineButton text={line} />
      </span>
    </Alert>
  );
}

function VersionRow({ version, index, view, label }: { version: PipelineProductionVersion; index: number; view: PipelineProduction; label: string | null }): JSX.Element {
  const handover = view.handover && view.handover.version_id === version.version_id ? view.handover : null;
  const weak = version.check?.weak_lines ?? [];
  return (
    <li className="mp-row">
      <strong>第 {index + 1} 次渲染</strong>
      {label && <span className="ds-hint">{label}</span>}
      {handover && <StatusChip tone={handover.kind === "pass" ? "done" : "decide"} title={handover.reason}>{view.freeze?.brief.kind === 'instrumental' ? '器乐试听版' : HANDOVER_BADGE[handover.kind]}</StatusChip>}
      {handover && view.freeze?.brief.kind !== 'instrumental' && <span className="ds-hint">匹配 {formatMatchRate(version.check?.match_rate ?? handover.match_rate)}</span>}
      <span className="ds-hint">{siteText(version)}</span>
      {version.coins !== null && <span className="ds-hint ds-num">{formatCoins(version.coins)} 币</span>}
      <span className="mp-row-note">{checkText(version.check)}</span>
      {version.duration_accepted === false && <StatusChip tone="fail">实际时长 {version.duration_sec === null ? '未核实' : `${version.duration_sec?.toFixed(1)}秒`}，未满足2–5分钟</StatusChip>}
      {weak.length > 0 && (
        <details className="mp-fold mp-row-fold">
          <summary>低分句 {weak.length}</summary>
          <ul className="mp-lines">
            {weak.map((line, position) => (
              <li key={line.line_id ?? position}>
                <span title="冻结歌词里写的">写的：{line.text}</span>
                <span className="mp-heard" title="本机语音识别听到的">唱的：{line.heard ? line.heard : "（没听到）"}</span>
                {line.match_rate !== null && <span className="ds-hint ds-num">{formatMatchRate(line.match_rate)}</span>}
              </li>
            ))}
          </ul>
        </details>
      )}
    </li>
  );
}

/**
 * 本轮制作 (spec 1.6 / 1.9 / 5.2): the round, the renders used and the coins, who is next, and every render of this round with its site, local
 * pronunciation match, verdict and low-scoring lines; the version handed to the user is marked. Nothing here writes.
 */
export function ProductionBlock({ production, error, title, versionLabels }: {
  production: PipelineProduction | null; error: string | null; title: string; versionLabels?: ReadonlyMap<string, string>;
}): JSX.Element | null {
  if (!production && !error) return null;
  if (!production) return <DrawerSection aria-label="本轮制作"><Alert tone="danger">读取制作进度失败：{error}</Alert></DrawerSection>;
  if (production.round < 1) return null;
  const versions = roundVersions(production), handoff = agentHandoff(production, title), opened = production.round_opened;
  const showAction = production.state !== "awaiting_user" && production.state !== "finalized" && production.next.action.length > 0;
  return (
    <DrawerSection aria-labelledby="mp-production-title" title={<span id="mp-production-title">本轮制作</span>}>
      <Stack className="mp-stack">
        <div className="mp-kv"><span className="ds-hint">轮次</span><strong>第 {production.round} 轮</strong>
          {opened && ["user_reject", "user_request"].includes(opened.by) && <span className="ds-hint" title={opened.note ?? undefined}>{opened.by === "user_request" ? "由你的对话重生成指令开启" : "由你的不认可开启"}{opened.by === "user_reject" && opened.reasons.length ? `：${rejectReasonLabels(opened.reasons)}` : ""}</span>}</div>
        <UsageLine prefix="本轮" used={production.renders_in_round} cap={production.render_cap} inFlight={production.renders_in_flight} coinsTotal={production.coins_total}
          estimate={production.estimate ? { coins: production.estimate.per_render_coins, basis: production.estimate.basis, label: "下次渲染" } : null} />
        <div className="mp-kv"><span className="ds-hint">状态</span><span>{production.freeze?.brief.kind === 'instrumental' ? production.next.action : PRODUCTION_STATE_WORDS[production.state]} <StatusChip tone={OWNER_CHIP_TONE[production.next.owner]} title="下一步由谁做">{OWNER_LABEL[production.next.owner]}</StatusChip></span></div>
        {showAction && <p className="ds-hint">下一步：{production.next.action}</p>}
        {opened && ["user_reject", "user_request"].includes(opened.by) && opened.note && <p className="ds-hint">你的话：{opened.note}</p>}
        {error && <Alert tone="danger">刷新制作进度失败：{error}</Alert>}
        {handoff && <AgentHandoffNotice text={handoff.text} line={handoff.line} />}
        {versions.length > 0 ? (
          <ul className="mp-rows" aria-label="本轮的渲染">
            {versions.map((version, index) => <VersionRow key={version.version_id} version={version} index={index} view={production} label={versionLabels?.get(version.version_id) ?? versionLabels?.get(version.master_version_id ?? "") ?? null} />)}
          </ul>
        ) : <p className="ds-hint">本轮还没有渲染出版本</p>}
      </Stack>
    </DrawerSection>
  );
}
