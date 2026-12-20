import { Card, Button, Input, Pagination, Switch, Table, Th, Td, WarnGlyph, cx, usePagedItems } from "../../../design-system/index.ts";
import React, { useState } from "react";
import type { MvShotWarning, MvStoryboardShot, MvStoryboardView } from "@acp/contract/video";

import { formatCoins } from "../../mv/mv-model.ts";
import { shotCoins, shotHasVocal, shotKind, shotSeconds, shotSpan } from "./mv-wizard-model.ts";
import "./mv-wizard.css";

export interface MvShotTableProps {
  storyboard: MvStoryboardView;
  toggles: Record<string, boolean>;
  warnings: MvShotWarning[];
  onToggle?: (shotId: string, lipSync: boolean) => void;
  readOnly?: boolean;
  /** Added: the note per shot (saved ones merged with the unsaved draft) and its setter; without the setter notes are shown, not edited. */
  notes?: Record<string, string>;
  onNote?: (shotId: string, text: string) => void;
}

/** What the table says about the person on screen. */
export function personText(shot: Pick<MvStoryboardShot, "has_person">, singerName: string | null): string {
  if (shot.has_person === false) return "无人物";
  if (shot.has_person === true) return singerName ?? "有人物";
  return "—";
}

function NoteCell({ shotId, value, editable, onNote }: { shotId: string; value: string; editable: boolean; onNote?: (shotId: string, text: string) => void }): JSX.Element {
  const [open, setOpen] = useState(false);
  if (!editable) return <>{value ? <span className="mvw-note">给 Agent：{value}</span> : null}</>;
  if (open || value) return <Input className="mvw-note-input" aria-label={`镜头 ${shotId} 给 Agent 的修改说明`} value={value} maxLength={500} placeholder="写给 Agent 的修改说明，保存后按它重排" onChange={event => onNote?.(shotId, event.target.value)} />;
  return <Button size="sm" variant="quiet" icon="pencil" aria-label={`给镜头 ${shotId} 写修改说明`} onClick={() => setOpen(true)}>写说明</Button>;
}

/**
 * The shot list of mockup 13: time span, kind, picture description (goal text), person, the 对口型 switch with its warning mark, the lyric the shot carries
 * (「间奏，无人声」 where no vocal overlaps it) and the estimated coins of one attempt (an estimate, never a quote). Warning rows are marked and sorted nowhere:
 * the list keeps the storyboard's order. Pages of 50 by default like every long list.
 */
export function MvShotTable({ storyboard, toggles, warnings, onToggle, readOnly, notes = {}, onNote }: MvShotTableProps): JSX.Element {
  const paged = usePagedItems(storyboard.shots, storyboard.storyboard_id);
  const warned = new Map<string, MvShotWarning[]>();
  for (const warning of warnings) warned.set(warning.shot_id, [...(warned.get(warning.shot_id) ?? []), warning]);
  const changeable = Boolean(onToggle) && !readOnly, editableNotes = Boolean(onNote) && !readOnly;
  const total = storyboard.estimate.total.expected_coins, singer = storyboard.singer?.name ?? null;
  return <Card as="section" variant="block" className="ds-stack mvw-card mvw-shot-list" aria-label="镜头清单">
    <header className="ds-inline is-between mvw-card-head">
      <h4 className="mvw-title">镜头清单</h4>
      <p className="mvw-hint">{storyboard.shots.length} 镜 · 共 {Number(storyboard.shots.reduce((sum, shot) => sum + shotSeconds(shot), 0).toFixed(1))} 秒 · 每镜最多 {storyboard.estimate.versions_cap} 个成功版本，不达标自动择优 · 对应歌词按时间段自动带出</p>
    </header>
    <Table aria-label="分镜镜头" wrapperClassName="mvw-table-wrap">
      <thead><tr><Th>#</Th><Th>时间段</Th><Th>类型</Th><Th>画面描述</Th><Th>人物</Th><Th>对口型</Th><Th>对应歌词</Th><Th numeric>预计币</Th></tr></thead>
      <tbody>{paged.items.map(shot => {
        const kind = shotKind(shot), on = toggles[shot.id] ?? shot.lip_sync, problems = warned.get(shot.id) ?? [], vocal = shotHasVocal(shot, storyboard.vocal_segments);
        const coins = shotCoins(storyboard, shot.id);
        return <tr key={shot.id} className={cx(problems.length > 0 && "mvw-row-warn")}>
          <Td><b className="mvw-mono">{shot.id}</b></Td>
          <Td><span className="mvw-span">{shotSpan(shot)}</span><small className="mvw-sub">{Number(shotSeconds(shot).toFixed(1))} 秒</small></Td>
          <Td><span className={cx("mvw-kind", `is-${kind.key}`)}>{kind.label}</span></Td>
          <Td className="mvw-desc"><span>{shot.goal_text.trim() || "（没有描述）"}</span><NoteCell shotId={shot.id} value={notes[shot.id] ?? ""} editable={editableNotes} {...(onNote ? { onNote } : {})} /></Td>
          <Td className={cx(shot.has_person === false && "mvw-noperson")}>{personText(shot, singer)}</Td>
          <Td><span className="mvw-lip-cell">
            {shot.has_person === false ? "—" : <Switch label={on ? "开" : "关"} aria-label={`镜头 ${shot.id} 对口型`} checked={on} disabled={!changeable} onCheckedChange={value => onToggle?.(shot.id, value)} />}
            {problems.length > 0 && <span className="mvw-warn-mark" title={problems.map(item => item.message).join("；")}><WarnGlyph /><span className="ds-sr-only">{problems.map(item => item.message).join("；")}</span></span>}
          </span></Td>
          <Td className="mvw-lyric-cell">{shot.lyrics.length ? shot.lyrics.map(line => `「${line}」`).join(" ") : !vocal ? <em className="mvw-gap-text">间奏，无人声</em> : "—"}</Td>
          <Td numeric>{coins === null ? "—" : Number(coins.toFixed(2))}</Td>
        </tr>;
      })}</tbody>
    </Table>
    <Pagination {...paged} label="分镜镜头分页" total={storyboard.shots.length} />
    <p className="mvw-total">合计 <b>{total === null ? "暂无估算" : formatCoins(total)}</b><span className="mvw-estimate-mark">估算，不是报价</span></p>
  </Card>;
}
