import { Card, Inline, Button, StatusChip, WarnGlyph } from "../../../design-system/index.ts";

import React from "react";
import type { MvShotWarning, MvShotWarningCode } from "@acp/contract/video";

import "./mv-wizard.css";

export interface MvStoryboardCheckProps {
  warnings: MvShotWarning[];
  /** Switch 对口型 off for the shot (a draft change: nothing is saved until 「保存修改，交给 Agent 重排」). */
  onTurnOff: (shotId: string) => void;
  /** What passed (only facts the page can state; see passedChecks). */
  passed: string[];
  /** Added: 「请 Agent 加上人物」 for a shot with nobody on screen: puts a note on the shot that goes to the agent with the saved edits. Without it the button is not shown. */
  onAskAgent?: (shotId: string) => void;
  /** Added: nothing can be changed (a read-only look at a finished step). */
  readOnly?: boolean;
}

/** One sentence under each warning: what it means and what the two ways out are. */
export const WARNING_HELP: Record<MvShotWarningCode, string> = {
  instrumental: "这一镜对应的时段没有人声，没有歌词可对。关掉对口型后，它是一段不联动的镜头，整段音乐照常播放。",
  no_person: "对口型要有人物的嘴型可对。请先关掉对口型；添加人物需要先确认人物素材。",
};
export const WARNING_TITLES: Record<MvShotWarningCode, string> = { instrumental: "开在间奏上", no_person: "画面里没有人物" };

/**
 * 分镜检查 (mockup 13): every lip-sync warning of the toggles in effect with its way out, then what passed. The storyboard cannot be confirmed while a warning is open. Turning
 * a toggle off is a change on the page; adding a person is a request to the agent (a note), because the page cannot draw people.
 */
export function MvStoryboardCheck({ warnings, onTurnOff, passed, onAskAgent, readOnly }: MvStoryboardCheckProps): JSX.Element {
  return <Card as="section" variant="block" className="ds-stack mvw-card mvw-check" aria-label="分镜检查">
    <header className="ds-inline is-between mvw-card-head">
      <h4 className="mvw-title">分镜检查</h4>
      {warnings.length > 0 ? <StatusChip tone="decide">{warnings.length} 条待处理</StatusChip> : <StatusChip tone="done">没有待处理的提示</StatusChip>}
    </header>
    <p className="mvw-hint">{warnings.length > 0 ? "处理完这些提示，才能确认分镜。" : "对口型的设置没有问题，可以确认分镜。"}</p>
    {warnings.length > 0 && <ul className="mvw-warnings" aria-label="待处理的提示">{warnings.map(warning => <li key={`${warning.shot_id}:${warning.code}`} className="mvw-warning" data-code={warning.code}>
      <p className="mvw-warning-title"><WarnGlyph /><strong>{warning.message}</strong></p>
      <p className="mvw-hint">{WARNING_HELP[warning.code]}</p>
      {!readOnly && <Inline className="mvw-row">
        <Button size="sm" icon="slash" aria-label={`关掉镜头 ${warning.shot_id} 的对口型`} onClick={() => onTurnOff(warning.shot_id)}>关掉对口型</Button>
        {warning.code === "no_person" && onAskAgent && <Button size="sm" icon="user" aria-label={`请 Agent 给镜头 ${warning.shot_id} 加上人物`} onClick={() => onAskAgent(warning.shot_id)}>请 Agent 加上人物</Button>}
      </Inline>}
    </li>)}</ul>}
    {passed.length > 0 && <div className="mvw-passed">
      <h5 className="mvw-sub-title">已通过 {passed.length} 项</h5>
      <ul className="mvw-passed-list">{passed.map(text => <li key={text}>{text}</li>)}</ul>
    </div>}
  </Card>;
}
