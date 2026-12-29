import { Card, Select, Button, Input, Pagination, Switch, Table, Th, Td, WarnGlyph, cx, usePagedItems } from "../../../design-system/index.ts";
import React, { useState } from "react";
import { MvRenderStrategy, AVS_TEMPLATE_IDS, type AvsTemplateId, type MvShotWarning, type MvStoryboardShot, type MvStoryboardView } from "@acp/contract/video";

import { formatCoins } from "../../mv/mv-model.ts";
import { offlineMode, shotStrategy, shotCoins, shotHasVocal, shotKind, shotSeconds, shotSpan, type AvsShotTemplateDraft } from "./mv-wizard-model.ts";
import "./mv-wizard.css";

export interface MvShotTableProps {
  storyboard: MvStoryboardView;
  toggles: Record<string, boolean>;
  strategies?: Record<string, MvRenderStrategy>;
  warnings: MvShotWarning[];
  onToggle?: (shotId: string, lipSync: boolean) => void;
  readOnly?: boolean;
  /** Added: the note per shot (saved ones merged with the unsaved draft) and its setter; without the setter notes are shown, not edited. */
  notes?: Record<string, string>;
  onNote?: (shotId: string, text: string) => void;
  /** AVS code-motion template / seed / params rework drafts and handler. */
  templateDrafts?: Record<string, AvsShotTemplateDraft>;
  onTemplateEdit?: (shotId: string, patch: AvsShotTemplateDraft) => void;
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
export function MvShotTable({ storyboard, strategies, toggles, warnings, onToggle, readOnly, notes = {}, onNote, templateDrafts = {}, onTemplateEdit }: MvShotTableProps): JSX.Element {
  const paged = usePagedItems(storyboard.shots, storyboard.storyboard_id);
  const warned = new Map<string, MvShotWarning[]>();
  for (const warning of warnings) warned.set(warning.shot_id, [...(warned.get(warning.shot_id) ?? []), warning]);
  const changeable = Boolean(onToggle) && !readOnly, editableNotes = Boolean(onNote) && !readOnly;
  const isOffline = Boolean(offlineMode(storyboard));
  const editableTemplates = isOffline && Boolean(onTemplateEdit) && !readOnly;
  const reworkSet = new Set((storyboard.qa_summary?.rework_shots ?? []).map(item => item.shot_id));
  const total = storyboard.estimate.total.expected_coins, singer = storyboard.singer?.name ?? null;
  return <Card as="section" variant="block" className="ds-stack mvw-card mvw-shot-list" aria-label="镜头清单">
    <header className="ds-inline is-between mvw-card-head">
      <h4 className="mvw-title">镜头清单</h4>
      <p className="mvw-hint">{isOffline
        ? `${storyboard.shots.length} 镜 · 共 ${Number(storyboard.shots.reduce((sum, shot) => sum + shotSeconds(shot), 0).toFixed(1))} 秒 · 本地合成 · 0 金币`
        : `${storyboard.shots.length} 镜 · 共 ${Number(storyboard.shots.reduce((sum, shot) => sum + shotSeconds(shot), 0).toFixed(1))} 秒 · 每镜最多 ${storyboard.estimate.versions_cap} 个成功版本，不达标自动择优 · 对应歌词按时间段自动带出`}</p>
    </header>
    <Table aria-label="分镜镜头" wrapperClassName="mvw-table-wrap">
      <thead><tr><Th>#</Th><Th>时间段</Th><Th>类型</Th><Th>{isOffline ? "画面与来源" : "画面描述"}</Th><Th>人物</Th><Th>对口型</Th><Th>对应歌词</Th><Th numeric>{isOffline ? "费用" : "预计币"}</Th></tr></thead>
      <tbody>{paged.items.map(shot => {
        const kind = shotKind(shot), on = toggles[shot.id] ?? shot.lip_sync, problems = warned.get(shot.id) ?? [], vocal = shotHasVocal(shot, storyboard.vocal_segments);
        const coins = shotCoins(storyboard, shot.id);
        const original = shotStrategy(shot);
        const strategy = strategies?.[shot.id] ?? original;
        const tplDraft = templateDrafts[shot.id];
        const tplId = tplDraft?.template_id ?? shot.template_id ?? AVS_TEMPLATE_IDS[0];
        const seedVal = tplDraft?.seed ?? shot.seed ?? 0;
        const paramsText = tplDraft?.template_params_text ?? JSON.stringify(shot.template_params ?? { palette: ["#101830"], seed: seedVal, grain: 0 });
        const needsRework = reworkSet.has(shot.id);
        return <tr key={shot.id} className={cx((problems.length > 0 || needsRework) && "mvw-row-warn")}>
          <Td><b className="mvw-mono">{shot.id}</b>{needsRework && <small className="mvw-sub">待返修</small>}</Td>
          <Td><span className="mvw-span">{shotSpan(shot)}</span><small className="mvw-sub">{Number(shotSeconds(shot).toFixed(1))} 秒</small></Td>
          <Td><span className={cx("mvw-kind", `is-${kind.key}`)}>{isOffline ? (shot.section_label ?? "视觉") : kind.label}</span></Td>
          <Td className="mvw-desc">
            <span>{shot.goal_text.trim() || "（没有描述）"}</span>
            {isOffline && <>
              <span className="mvw-sub">{original === "ai_video" ? "AI 片段 · prerendered_clip" : "代码模板 · template"} · {shot.asset_id ?? shot.template_id ?? "未指定"}</span>
              {editableTemplates && <Select aria-label={`镜头 ${shot.id} 生成来源`} value={strategy}
                onValueChange={value => onTemplateEdit?.(shot.id, { render_strategy: MvRenderStrategy.parse(value) })}>
                <option value="ai_video">AI 片段</option>
                <option value="code_motion">代码模板</option>
              </Select>}
              {strategy !== original && <span className="mvw-sub">重排后改用{strategy === "ai_video" ? "离线 AI 片段" : "代码模板"}</span>}
            </>}
            {isOffline && strategy === "code_motion" && original === "code_motion" && <div className="mvw-template-editor" aria-label={`镜头 ${shot.id} 模板返修`}>
              <label className="mvw-sub">模板：
                <Select aria-label={`镜头 ${shot.id} 模板 ID`} value={tplId} disabled={!editableTemplates}
                  onValueChange={value => onTemplateEdit?.(shot.id, { template_id: value as AvsTemplateId })}>
                  {AVS_TEMPLATE_IDS.map(id => <option key={id} value={id}>{id}</option>)}
                </Select>
              </label>
              <label className="mvw-sub">种子：
                <Input aria-label={`镜头 ${shot.id} 种子`} type="number" min={0} step={1} value={String(seedVal)} disabled={!editableTemplates}
                  onChange={event => {
                    const num = Number(event.target.value);
                    if (event.target.value !== "" && Number.isFinite(num)) onTemplateEdit?.(shot.id, { seed: Math.max(0, Math.floor(num)) });
                  }} />
              </label>
              <label className="mvw-sub">参数 JSON：
                <Input aria-label={`镜头 ${shot.id} 模板参数 JSON`} value={paramsText} disabled={!editableTemplates}
                  placeholder='{"palette":["#101830"],"seed":0,"grain":0}'
                  onChange={event => onTemplateEdit?.(shot.id, { template_params_text: event.target.value })} />
              </label>
            </div>}
            <NoteCell shotId={shot.id} value={notes[shot.id] ?? ""} editable={editableNotes} {...(onNote ? { onNote } : {})} />
          </Td>
          <Td className={cx(shot.has_person === false && "mvw-noperson")}>{isOffline ? "免口型视觉" : personText(shot, singer)}</Td>
          <Td><span className="mvw-lip-cell">
            {isOffline || shot.has_person === false ? "—" : <Switch label={on ? "开" : "关"} aria-label={`镜头 ${shot.id} 对口型`} checked={on} disabled={!changeable} onCheckedChange={value => onToggle?.(shot.id, value)} />}
            {problems.length > 0 && <span className="mvw-warn-mark" title={problems.map(item => item.message).join("；")}><WarnGlyph /><span className="ds-sr-only">{problems.map(item => item.message).join("；")}</span></span>}
          </span></Td>
          <Td className="mvw-lyric-cell">{shot.lyrics.length ? shot.lyrics.map(line => `「${line}」`).join(" ") : !vocal ? <em className="mvw-gap-text">间奏，无人声</em> : "—"}</Td>
          <Td numeric>{isOffline ? "0" : coins === null ? "—" : Number(coins.toFixed(2))}</Td>
        </tr>;
      })}</tbody>
    </Table>
    <Pagination {...paged} label="分镜镜头分页" total={storyboard.shots.length} />
    <p className="mvw-total">{isOffline
      ? <>合计 <b>0 金币</b><span className="mvw-estimate-mark">零付费离线渲染</span></>
      : <>合计 <b>{total === null ? "暂无估算" : formatCoins(total)}</b><span className="mvw-estimate-mark">估算，不是报价</span></>}</p>
  </Card>;
}
